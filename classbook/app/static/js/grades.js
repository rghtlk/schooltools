// Grading: categories (exam, homework, …) with a weight, submissions with a
// maximum of points, points per student, a CSV import — and from all of it,
// together with participation, a final percentage and grade.
//
//   categories   {courseId, name, weight, position, kind?}   kind "participation": built in,
//                                                          id = course|participation
//   submissions  {courseId, categoryId, name, maxPoints, date, position, weight?}
//   scores       {courseId, submissionId, studentId, points, absent?, missing?}  id = submission|student
//
// A student without points for a submission is not graded on it: it does not
// count (enter 0 for zero points). Two such cases are told apart, and do not
// count either — the averages are over the submissions a student has points for:
//   absent   points null, absent true    not there (or not in the imported file)
//   missing  points null, missing true   in the imported file, but without points
//
//   participation %  = (● + ★) / (● + ★ + ✕), over the whole course
//   submission %     = 100 · points / max points
//   category %       = Σ w · submission % / Σ w, over the submissions graded, where
//                      w = the submission's weight, or its max points when it has
//                      none — so by default Σ points / Σ max points
//   final %          = Σ weight · category % / Σ weight, over the categories with a value
//   grade            = from the course's scale (default 87.5 / 75 / 62.5 / 50 % for 1–4)
//
// Two options change that, per course:
//   * a category with `adjust: {up, down}` (e.g. labs) has no weight: its
//     category % ≥ up makes the grade one better, < down one worse (1…5);
//   * participation with `thresholds: [t1, t2, t3, t4]` is graded by the net
//     count ● + ★ − ✕: ≥ t1 a 1, ≥ t2 a 2, ≥ t3 a 3, ≥ t4 a 4, else a 5 — a
//     whole number as it is, a fraction (0.6) times the course's days with
//     records (of all students, so the same bar for everyone); no mark at
//     all is a 5 (once the course has any records). Then
//     the final is an average of grades: every weighted category gets its
//     grade (from the scale; participation from the thresholds), and
//     Σ weight · grade / Σ weight, x.5 rounded to the worse grade (4.5 → 5),
//     is the grade before the adjustments.
// And a weighted category with `failsAll: true` (participation too): a 5 in
// it makes the final grade a 5, whatever the average and the adjustments.
//
//   #/course/:id/grades            categories, weights, submissions, scale, CSV import
//   #/course/:id/grades/:subId     points of one submission

import * as db from './db.js';
import * as m from './model.js';
import { h, toast, field, page, link, go, hooks, prefs } from './ui.js';
import { courseTabs } from './planviews.js';
import { teachingDays } from './plan.js';

export const DEFAULT_SCALE = [87.5, 75, 62.5, 50];
const partId = (courseId) => `${courseId}|participation`;
export const scoreId = (submissionId, studentId) => `${submissionId}|${studentId}`;
const byPosition = (a, b) => (a.position || 0) - (b.position || 0) || m.collator.compare(a.name || '', b.name || '');
const num = (v) => {
  const n = typeof v === 'number' ? v : parseFloat(String(v ?? '').replace(',', '.'));
  return Number.isFinite(n) ? n : null;
};
// Trailing zeros dropped: 6.50 → 6.5, 7.00 → 7.
const fmt = (v, digits = 1) => (v == null ? '–' : v.toFixed(digits).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, ''));

// --- the model ---------------------------------------------------------------

export function categories(course) {
  const part = db.get('categories', partId(course.id))
    || { id: partId(course.id), courseId: course.id, kind: 'participation', name: 'Participation', weight: 1, position: 0 };
  const rest = db.all('categories', (c) => c.courseId === course.id && c.kind !== 'participation').sort(byPosition);
  return [part, ...rest];
}

export const submissions = (categoryId) => db.all('submissions', (s) => s.categoryId === categoryId)
  .sort((a, b) => (a.date || '9999').localeCompare(b.date || '9999') || byPosition(a, b));

export const scoreOf = (submissionId, studentId) => num(db.get('scores', scoreId(submissionId, studentId))?.points);
export const absentFrom = (submissionId, studentId) => !!db.get('scores', scoreId(submissionId, studentId))?.absent;
export const missingFrom = (submissionId, studentId) => !!db.get('scores', scoreId(submissionId, studentId))?.missing;

export function setScore(sub, studentId, points) {
  const id = scoreId(sub.id, studentId);
  if (points == null) return db.get('scores', id) ? db.remove('scores', id) : Promise.resolve();
  return db.put('scores', { courseId: sub.courseId, submissionId: sub.id, studentId, points }, id);
}

// Absent replaces any points; present again means not graded (empty).
export function setAbsentFrom(sub, studentId, on) {
  const id = scoreId(sub.id, studentId);
  if (!on) return db.get('scores', id) ? db.remove('scores', id) : Promise.resolve();
  return db.put('scores', { courseId: sub.courseId, submissionId: sub.id, studentId, points: null, absent: true }, id);
}

// A submission's weight within its category: as set, else its max points.
export const subWeight = (sub) => num(sub.weight) ?? num(sub.maxPoints) ?? 0;
export const hasOwnWeight = (sub) => num(sub.weight) != null;
// null (an empty field) goes back to "by max points".
export const setSubWeight = (sub, weight) => db.patch('submissions', sub.id, { weight: weight == null ? null : Math.max(0, weight) });

export function setWeight(course, cat, weight) {
  if (cat.kind === 'participation') return patchParticipation(course, { weight });
  return db.patch('categories', cat.id, { weight });
}

// The participation record may not exist yet (built in): written whole, with
// what it already has kept.
export function patchParticipation(course, fields) {
  const { id: _, ...cur } = categories(course)[0];
  return db.put('categories', { ...cur, courseId: course.id, kind: 'participation', name: 'Participation', position: 0, ...fields }, partId(course.id));
}

// --- participation by thresholds, categories as a ±1 adjustment ---------------

export const DEFAULT_THRESHOLDS = [10, 6, 3, 0];
export const DEFAULT_ADJUST = { up: 75, down: 50 };
// [t1…t4] — each at most the one before — or null when not graded so.
export function thresholdsOf(course) {
  const t = categories(course)[0].thresholds;
  return Array.isArray(t) && t.length === 4 && t.every((v) => Number.isFinite(v)) ? t : null;
}
export const setThresholds = (course, t) => patchParticipation(course, { thresholds: t });
// A whole number is a count of its own; anything else (0.6) a fraction of the
// days with records in the course — the same for every student.
export const isFraction = (v) => !Number.isInteger(v);
export const effectiveThresholds = (t, days) => t.map((v) => (isFraction(v) ? v * days : v));
export const gradeByThresholds = (t, net) => { for (let g = 0; g < 4; g++) if (net >= t[g]) return g + 1; return 5; };

export function adjustOf(cat) {
  const a = cat?.adjust;
  return a && Number.isFinite(a.up) && Number.isFinite(a.down) ? a : null;
}
export const setAdjust = (cat, adjust) => db.patch('categories', cat.id, { adjust });
// The weight that counts: none for an adjustment.
export const catWeight = (c) => (adjustOf(c) ? 0 : num(c.weight) ?? 0);
// x.5 to the worse grade (4.5 → 5); the average rounded to two places first, as shown.
export const roundGrade = (avg) => Math.min(5, Math.max(1, Math.floor(Math.round(avg * 100) / 100 + 0.5)));
export const setFailsAll = (course, cat, on) => (cat.kind === 'participation'
  ? patchParticipation(course, { failsAll: !!on }) : db.patch('categories', cat.id, { failsAll: !!on }));
// Only a category in the average can fail the whole course.
export const failsAll = (c) => !!c.failsAll && !adjustOf(c);

export const scaleOf = (course) => (Array.isArray(course.gradeScale) && course.gradeScale.length === 4 ? course.gradeScale.map(Number) : DEFAULT_SCALE);
export function gradeFor(course, pct) {
  if (pct == null) return null;
  const scale = scaleOf(course);
  for (let g = 0; g < 4; g++) if (pct >= scale[g]) return g + 1;
  return 5;
}

// Over the whole course: the marks of each kind, the positive ones of all, and
// the days absent.
export function participationCounts(course, studentId) {
  const n = { plus: 0, star: 0, minus: 0 };
  for (const e of m.entries(course.id, (x) => x.studentId === studentId)) if (e.kind in n) n[e.kind]++;
  const absent = new Set(m.absences(course.id, (a) => a.studentId === studentId).map((a) => a.date)).size;
  return { ...n, absent, good: n.plus + n.star, all: n.plus + n.star + n.minus };
}
export function participationPct(course, studentId) {
  const { good, all } = participationCounts(course, studentId);
  return all ? (100 * good) / all : null;
}

// Every student's percentages: per submission, per category, final, grade —
// with participation by thresholds `avgGrade` instead of `final`; `base` the
// grade before the ±1 adjustments, `shift` their sum, `perCatGrade` each
// weighted category's grade, `net` ● + ★ − ✕ — and the points behind them (perSubPts: points; perCatPts: {got, max}, for
// participation the positive marks of all marks; marks: participation's counts
// of ● ★ ✕ and days absent), and `days`: the days with anything recorded.
export function computeGrades(course) {
  const cats = categories(course);
  const days = m.recordedDays(course).length;
  const thresholds = thresholdsOf(course);
  const eff = thresholds ? effectiveThresholds(thresholds, days) : null;
  const subs = new Map(cats.map((c) => [c.id, c.kind === 'participation' ? [] : submissions(c.id)]));
  const rows = m.students(course.classId).map((s) => {
    const perSub = {};
    const perCat = {};
    const perSubPts = {};
    const perCatPts = {};
    let marks = null;
    const absent = new Set();   // submission ids
    const missing = new Set();
    let acc = 0;
    let wsum = 0;
    let gacc = 0;
    let gsum = 0;
    let net = null;
    let shift = 0;
    const perCatGrade = {};
    const failedIn = [];   // categories with a 5 that make the final a 5
    const shifts = {};   // category id -> −1 (one better) | 0 | +1 (one worse)
    for (const c of cats) {
      let pct = null;
      if (c.kind === 'participation') {
        marks = participationCounts(course, s.id);
        const { good, all } = marks;
        pct = all ? (100 * good) / all : null;
        perCatPts[c.id] = all ? { got: good, max: all } : null;
      } else {
        let got = 0;
        let max = 0;
        let acc2 = 0;
        let w2 = 0;
        let any = false;
        for (const sub of subs.get(c.id)) {
          const p = scoreOf(sub.id, s.id);
          const mx = num(sub.maxPoints);
          if (absentFrom(sub.id, s.id)) absent.add(sub.id);
          if (missingFrom(sub.id, s.id)) missing.add(sub.id);
          perSubPts[sub.id] = p;
          if (p == null || !mx) { perSub[sub.id] = null; continue; }
          perSub[sub.id] = (100 * p) / mx;
          got += p;
          max += mx;
          any = true;
          const w = subWeight(sub);
          if (w > 0) { acc2 += w * perSub[sub.id]; w2 += w; }
        }
        pct = w2 ? acc2 / w2 : null;
        perCatPts[c.id] = any ? { got, max } : null;
      }
      perCat[c.id] = pct;
      const adj = adjustOf(c);
      if (adj) {
        if (pct != null) { shifts[c.id] = pct >= adj.up ? -1 : pct < adj.down ? 1 : 0; shift += shifts[c.id]; }
        continue;
      }
      // By thresholds, no mark at all is a 5 — once the course has any records
      // (before that, nobody is graded on participation).
      const unmarked = c.kind === 'participation' && thresholds && !marks.all && days > 0;
      if (c.kind === 'participation' && (marks.all || unmarked)) net = marks.plus + marks.star - marks.minus;
      const g = c.kind === 'participation' && thresholds ? (marks.all ? gradeByThresholds(eff, net) : unmarked ? 5 : null) : gradeFor(course, pct);
      perCatGrade[c.id] = g;
      const w = catWeight(c);
      if (pct != null && w > 0) { acc += w * pct; wsum += w; }
      if (g != null && w > 0) { gacc += w * g; gsum += w; }
      if (g === 5 && w > 0 && failsAll(c)) failedIn.push(c.id);
    }
    // Rounded once, as it is shown: the grade follows the number on screen.
    const final = !thresholds && wsum ? Math.round((acc / wsum) * 10) / 10 : null;
    const avgGrade = thresholds && gsum ? Math.round((gacc / gsum) * 100) / 100 : null;
    const base = thresholds ? (avgGrade == null ? null : roundGrade(avgGrade)) : gradeFor(course, final);
    const adjusted = base == null ? null : Math.min(5, Math.max(1, base + shift));
    const grade = failedIn.length ? 5 : adjusted;
    return { student: s, perSub, perCat, perSubPts, perCatPts, perCatGrade, marks, net, absent, missing, final, avgGrade, base, shift, shifts, adjusted, failedIn, grade };
  });
  return { cats, subs, rows, days, thresholds, effective: eff, byGrades: !!thresholds };
}

// Removing things together with what hangs off them.
export function gradeTombstones(courseId) {
  const dead = (tbl, pred) => db.all(tbl, pred).map((r) => ({ tbl, id: r.id, delete: true }));
  return [
    ...dead('scores', (x) => x.courseId === courseId),
    ...dead('submissions', (x) => x.courseId === courseId),
    ...dead('categories', (x) => x.courseId === courseId),
  ];
}
export const studentScoreTombstones = (studentId) => db.all('scores', (x) => x.studentId === studentId).map((r) => ({ tbl: 'scores', id: r.id, delete: true }));

function deleteSubmission(sub) {
  return db.write([
    ...db.all('scores', (x) => x.submissionId === sub.id).map((r) => ({ tbl: 'scores', id: r.id, delete: true })),
    { tbl: 'submissions', id: sub.id, delete: true },
  ]);
}

function deleteCategory(cat) {
  const subs = submissions(cat.id);
  const ids = new Set(subs.map((s) => s.id));
  return db.write([
    ...db.all('scores', (x) => ids.has(x.submissionId)).map((r) => ({ tbl: 'scores', id: r.id, delete: true })),
    ...subs.map((s) => ({ tbl: 'submissions', id: s.id, delete: true })),
    { tbl: 'categories', id: cat.id, delete: true },
  ]);
}

// --- CSV ---------------------------------------------------------------------

// RFC 4180, separated by , ; or tab. The header is the first line — or, when
// lines come before it (Moodle's attendance export starts with "Kurs …",
// "Gruppe …"), the first line with a surname and a first-name column.
export function parseCsv(text) {
  text = text.replace(/^﻿/, '');
  // Excel sometimes writes the separator into a first line of its own: "sep=;".
  let forced = null;
  const sep = text.match(/^sep=(.)\r?\n/i);
  if (sep) { forced = sep[1]; text = text.slice(sep[0].length); }
  // The separator: whichever of , ; tab occurs most in the first line —
  // counted outside quotes, so a quoted title with commas does not mislead.
  // Before that, though, one with which a line names both name columns.
  const firstLine = text.split(/\r?\n/, 1)[0] || '';
  const count = (ch) => { let n = 0; let q = false; for (const c of firstLine) { if (c === '"') q = !q; else if (!q && c === ch) n++; } return n; };
  const candidates = forced ? [forced] : [';', '\t', ','].sort((a, b) => count(b) - count(a));
  const cleanRow = (r) => r.map((c) => c.replace(/\u00a0/g, ' ').trim());
  const named = (r) => { const n = guessNameColumns(cleanRow(r)); return n.first >= 0 && n.last >= 0; };
  let best = null;
  for (const delim of candidates) {
    const kept = splitRows(text, delim).filter((r) => r.some((c) => c.trim() !== ''));
    const at = kept.slice(0, 30).findIndex(named);
    if (at >= 0) { best = { delim, kept, at }; break; }
    if (!best) best = { delim, kept, at: 0 };
  }
  const { delim, kept, at } = best;
  if (kept.length - at < 2) throw new Error('The file has no rows below its header.');
  return { delim, header: cleanRow(kept[at]), rows: kept.slice(at + 1) };
}

function splitRows(text, delim) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  let atStart = true;   // a quote only opens a quoted field at its very start
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { cell += '"'; i++; } else quoted = false;
      } else cell += ch;
    } else if (ch === '"' && atStart) { quoted = true; atStart = false; }
    else if (ch === delim) { row.push(cell); cell = ''; atStart = true; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = ''; atStart = true;
    } else { cell += ch; atStart = false; }
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

// "", "-" → no points; "9.5" / "9,5" → 9.5; with the maximum, "12,5 / 14" or
// as in Moodle's attendance "G (5,5/7)" → 12.5 and 5.5; anything else → NaN (an error).
const NUMBER = '[-+]?\\d+(?:[.,]\\d+)?';
const OUT_OF = new RegExp(`^(?:[A-Za-zÄÖÜäöü]{1,3}\\(?)?(${NUMBER})/(${NUMBER})\\)?$`);
const plainOf = (v) => String(v ?? '').replace(/\u00a0/g, ' ').trim();
export function parsePoints(v) {
  const s = plainOf(v);
  if (!s || /^[-–—]$/.test(s)) return null;
  const plain = s.replace(/\s/g, '');
  const outOf = plain.match(OUT_OF);
  if (outOf) return Number(outOf[1].replace(',', '.'));
  // Only plain numbers: "0x10" or "1e3" are not points someone typed.
  if (!/^[-+]?\d+(?:[.,]\d+)?$/.test(plain)) return NaN;
  return Number(plain.replace(',', '.'));
}
// The maximum a value gives with it ("12,5 / 14" → 14), else null.
export function maxOfPoints(v) {
  const outOf = plainOf(v).replace(/\s/g, '').match(OUT_OF);
  return outOf ? Number(outOf[2].replace(',', '.')) : null;
}

// "Aufgabe: Lab 1: Measurements … (Punkte)" → "Lab 1: Measurements …"
export const columnTitle = (header) => header.replace(/^(Aufgabe|Test|Assignment|Quiz|Forum|Workshop)\s*:\s*/i, '').replace(/\s*\((Punkte|Points|Real|Prozentsatz|Percentage)\)\s*$/i, '').trim();

const FIRST = /^(vorname|first ?name|given ?name|firstname)$/i;
const LAST = /^(nachname|surname|last ?name|lastname|family ?name|familienname)$/i;
export const guessNameColumns = (header) => ({ first: header.findIndex((x) => FIRST.test(x)), last: header.findIndex((x) => LAST.test(x)) });

// A line that is not a student: Moodle's "Overall average" at the end, a total,
// or no name at all. Only offered for ignoring — never dropped unasked.
const SUMMARY = /average|durchschnitt|mittelwert|^(overall|total|summe?|gesamt|mean|median)\b/i;
export const looksLikeSummary = (p) => { const name = `${p.firstName} ${p.lastName}`.trim(); return !name || SUMMARY.test(name); };

// --- matching names ----------------------------------------------------------
//
// Robust against accents and spelling variants (ä / ae / a, ß / ss), hyphens,
// extra first names ("Erika Maria" ↔ "Erika"), small typos (edit distance), and
// first and last name swapped. Each name is used at most once.

// Lenient, for finding each other: also "ue" = "u", so Müster / Muester / Muster meet.
export const normName = (s) => strictName(s).replace(/ae/g, 'a').replace(/oe/g, 'o').replace(/ue/g, 'u');
// Strict, for "exact": only accents, ß and punctuation are ignored — Beispiel ≠ Beispil.
function strictName(s) {
  return (s || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/ß/g, 'ss').replace(/[^a-z0-9]+/g, ' ').trim();
}
// An umlaut written out (ä → ae) is the same name too.
const spelledOut = (s) => strictName((s || '').replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue')
  .replace(/Ä/g, 'Ae').replace(/Ö/g, 'Oe').replace(/Ü/g, 'Ue'));
const sameName = (a, b) => strictName(a) === strictName(b) || spelledOut(a) === spelledOut(b);

function levenshtein(a, b) {
  if (a === b) return 0;
  if (!a.length || !b.length) return a.length + b.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}
const sim = (a, b) => (!a && !b ? 1 : 1 - levenshtein(a, b) / Math.max(a.length, b.length));
// Whole names, or the best pair of single words (one of several first names).
// Name particles and initials say nothing about who someone is: "Al Muster" and
// "Al Probe", "van Test" and "van Probe" must not meet on them.
const PARTICLES = new Set(['van', 'von', 'der', 'den', 'de', 'del', 'della', 'di', 'da', 'du', 'la', 'le', 'al', 'el', 'bin', 'ibn', 'ten', 'ter', 'zu', 'mc', 'mac']);
const telling = (w) => w.length > 2 && !PARTICLES.has(w);
const nameSim = (a, b) => {
  const wa = a.split(' ').filter(telling);
  const wb = b.split(' ').filter(telling);
  let best = sim(a, b);
  for (const x of wa) for (const y of wb) best = Math.max(best, 0.97 * sim(x, y));
  return best;
};

const ACCEPT = 0.8;      // overall, to count as the same person
const SURNAME = 0.75;    // the surname alone has to be at least this close
// Anything short of the same name (sameName, both parts) is shown as "please check".

export function matchNames(students, people) {
  const S = students.map((s) => ({ s, first: normName(s.firstName), last: normName(s.lastName), raw: s }));
  const P = people.map((p, i) => ({ i, first: normName(p.firstName), last: normName(p.lastName), raw: p }));
  const pairs = [];
  for (const a of S) {
    for (const b of P) {
      const direct = { last: nameSim(a.last, b.last), first: nameSim(a.first, b.first) };
      const swapped = { last: nameSim(a.last, b.first), first: nameSim(a.first, b.last) };
      for (const [cand, factor] of [[direct, 1], [swapped, 0.95]]) {
        const score = factor * (0.6 * cand.last + 0.4 * cand.first);
        if (cand.last < SURNAME || score < ACCEPT) continue;
        // The closer spelling wins a tie (a Beispiel and a Beispil in one class).
        const exact = factor === 1 && sameName(a.raw.lastName, b.raw.lastName) && sameName(a.raw.firstName, b.raw.firstName);
        const tie = 0.001 * sim(strictName(`${a.raw.lastName} ${a.raw.firstName}`), strictName(`${b.raw.lastName} ${b.raw.firstName}`));
        pairs.push({ student: a.s, row: b.i, score, exact, rank: score + tie + (exact ? 0.01 : 0) });
      }
    }
  }
  pairs.sort((x, y) => y.rank - x.rank);
  const usedS = new Set();
  const usedP = new Set();
  const matches = [];
  for (const p of pairs) {
    if (usedS.has(p.student.id) || usedP.has(p.row)) continue;
    usedS.add(p.student.id);
    usedP.add(p.row);
    matches.push({ student: p.student, row: p.row, score: p.score, sure: p.exact });
  }
  // The same name twice (in the class, or in the file): the pairing between
  // them is a guess — said, and those matches are marked to check.
  const dupKey = (p) => `${normName(p.lastName)}|${normName(p.firstName)}`;
  const twice = (list) => {
    const seen = new Map();
    for (const p of list) seen.set(dupKey(p), (seen.get(dupKey(p)) || 0) + 1);
    return new Set([...seen].filter(([, n]) => n > 1).map(([k]) => k));
  };
  const dupS = twice(students);
  const dupP = twice(people);
  for (const x of matches) if (dupS.has(dupKey(x.student)) || dupP.has(dupKey(people[x.row]))) x.sure = false;
  return {
    matches,
    missingInFile: students.filter((s) => !usedS.has(s.id)),
    missingInClass: people.filter((_, i) => !usedP.has(i)),
    duplicates: [...new Set([...dupS, ...dupP])].map((k) => k.split('|').reverse().join(' ')),
  };
}

// --- screens -----------------------------------------------------------------

const imp = { courseId: null, data: null };   // the CSV being imported (in memory only)

// Weight fields, shared by the Grades tab and the summary. Inside clickable
// rows, so a click into them does not open the row.
const stop = (e) => e.stopPropagation();
function catWeightInput(course, c, extra = {}) {
  return h('input', {
    type: 'number', min: 0, step: 'any', value: num(c.weight) ?? 0, class: 'weight-input', 'aria-label': `Weight of ${c.name}`,
    dataset: { focusKey: `w-${c.id}` }, onclick: stop, ...extra,
    onchange: (e) => { const w = Math.max(0, num(e.target.value) ?? 0); setWeight(course, c, w); },
  });
}
function subWeightInput(sub, extra = {}) {
  return h('input', {
    type: 'number', min: 0, step: 'any', value: hasOwnWeight(sub) ? num(sub.weight) : '', placeholder: fmt(num(sub.maxPoints), 2),
    class: 'weight-input', 'aria-label': `Weight of ${sub.name}`, title: 'Weight within the category — empty: its max points',
    dataset: { focusKey: `sw-${sub.id}` }, onclick: stop, ...extra,
    onchange: (e) => {
      const raw = e.target.value.trim();
      const w = raw === '' ? null : num(raw);
      if (raw !== '' && w == null) { e.target.value = hasOwnWeight(sub) ? num(sub.weight) : ''; return; }
      setSubWeight(sub, w);
    },
  });
}

export function gradesScreen(course) {
  const cls = db.get('classes', course.classId);
  const cats = categories(course);
  const weights = cats.map(catWeight);
  const wsum = weights.reduce((a, b) => a + b, 0);
  const studs = m.students(course.classId);
  const thresholds = thresholdsOf(course);
  const sym = m.symbols();

  const weightInput = (c) => (adjustOf(c) ? h('span', { class: 'muted', title: 'An adjustment: no weight — it makes the grade one better or one worse' }, '±1') : catWeightInput(course, c));

  const catRow = (c, i) => h('tr', {},
    h('td', c.kind === 'participation'
      ? [h('strong', 'Participation'), h('div', { class: 'muted small' }, thresholds
        ? `graded by ${sym.plus} + ${sym.star} − ${sym.minus}: thresholds below`
        : `${sym.plus} and ${sym.star} against ${sym.minus}: (${sym.plus}+${sym.star}) / all marks`)]
      : h('input', { value: c.name, 'aria-label': 'Category name', dataset: { focusKey: `n-${c.id}` }, onchange: (e) => e.target.value.trim() && db.patch('categories', c.id, { name: e.target.value.trim() }) })),
    h('td', { class: 'num' }, weightInput(c)),
    h('td', { class: 'num' }, adjustOf(c) ? '' : h('button', {
      type: 'button', class: 'share', title: 'Click to change the shares of all categories',
      onclick: () => openSharesDialog(course, null),
    }, wsum ? `${fmt((100 * weights[i]) / wsum, 1)} %` : '–')),
    h('td', { class: 'num muted' }, c.kind === 'participation' ? '' : `${submissions(c.id).length} submissions`),
    h('td', { class: 'num' }, adjustOf(c) ? null : h('input', {
      type: 'checkbox', checked: !!c.failsAll, 'aria-label': `A 5 in ${c.name} makes the final grade a 5`,
      title: `A 5 in ${c.name} makes the final grade a 5, whatever the average`,
      onchange: (e) => setFailsAll(course, c, e.target.checked),
    })),
    h('td', c.kind === 'participation' ? null : h('button', {
      class: 'mini danger',
      onclick: () => {
        const n = submissions(c.id).length;
        if (confirm(`Delete the category “${c.name}”${n ? ` with its ${n} submissions and all their points` : ''}?`)) deleteCategory(c);
      },
    }, 'Delete')));

  const newCat = h('input', { placeholder: 'e.g. Exams', required: true });
  const newWeight = h('input', { type: 'number', min: 0, step: 'any', value: 1, class: 'weight-input' });

  const subsCard = (c) => {
    const subs = submissions(c.id);
    const name = h('input', { placeholder: 'e.g. Test 1', required: true });
    const max = h('input', { type: 'number', min: 0, step: 'any', placeholder: 'max points', required: true, class: 'weight-input' });
    const date = h('input', { type: 'date' });
    const adj = adjustOf(c);
    const pctInput = (key, label) => h('input', {
      type: 'number', min: 0, max: 100, step: 'any', value: adj[key], class: 'weight-input', 'aria-label': label,
      dataset: { focusKey: `adj-${key}-${c.id}` },
      onchange: (e) => {
        const v = num(e.target.value);
        const next = { ...adj, [key]: v ?? adj[key] };
        if (v == null || next.down > next.up) { toast('“One worse below” must not be higher than “one better from”.'); e.target.value = adj[key]; return; }
        setAdjust(c, next);
      },
    });
    return h('div', { class: 'card' },
      h('h2', c.name, h('span', { class: 'muted small' }, adj ? '  · ±1 adjustment' : `  · weight ${fmt(num(c.weight) ?? 0, 2)}`)),
      h('div', { class: 'row-buttons adjust-row' },
        h('label', { class: 'size' }, 'Counts', h('select', {
          'aria-label': `How ${c.name} counts`,
          onchange: (e) => setAdjust(c, e.target.value === 'adjust' ? { ...DEFAULT_ADJUST } : null),
        }, h('option', { value: 'weight', selected: !adj }, 'in the weighted average'),
        h('option', { value: 'adjust', selected: !!adj }, 'as ±1 grade adjustment'))),
        adj ? [
          h('label', { class: 'size' }, 'one better from', pctInput('up', `${c.name}: one grade better from %`), '%'),
          h('label', { class: 'size' }, 'one worse below', pctInput('down', `${c.name}: one grade worse below %`), '%'),
        ] : null),
      adj ? h('p', { class: 'hint' }, `Not in the average: a student’s ${c.name} % (over the submissions graded) of at least ${fmt(adj.up, 2)} % makes the grade one better, below ${fmt(adj.down, 2)} % one worse — never better than 1 or worse than 5. Without any ${c.name} result: no change.`) : null,
      subs.length ? h('div', { class: 'table-wrap' }, h('table', { class: 'summary' },
        h('thead', h('tr', h('th', 'Submission'), h('th', 'Date'), h('th', { class: 'num' }, 'Max'),
          h('th', { class: 'num', title: 'Weight within the category; empty = by max points' }, 'Weight'), h('th', { class: 'num' }, 'Share'),
          h('th', { class: 'num' }, 'Graded'), h('th', { class: 'num' }, 'Average'))),
        h('tbody', subs.map((s) => {
          const wtotal = subs.reduce((a, x) => a + subWeight(x), 0);
          const pts = studs.map((st) => scoreOf(s.id, st.id)).filter((p) => p != null);
          const away = studs.filter((st) => absentFrom(s.id, st.id)).length;
          const lacking = studs.filter((st) => missingFrom(s.id, st.id)).length;
          const avg = pts.length && num(s.maxPoints) ? (100 * pts.reduce((a, b) => a + b, 0)) / (pts.length * num(s.maxPoints)) : null;
          return h('tr', { class: 'clickable', onclick: () => go(`/course/${course.id}/grades/${s.id}`) },
            h('td', link(`/course/${course.id}/grades/${s.id}`, s.name)),
            h('td', { class: 'muted' }, s.date ? m.formatDate(s.date, { day: 'numeric', month: 'short', year: 'numeric' }) : ''),
            h('td', { class: 'num' }, fmt(num(s.maxPoints), 2)),
            h('td', { class: 'num' }, subWeightInput(s)),
            h('td', { class: 'num' }, h('button', {
              type: 'button', class: 'share', title: `Click to change the shares within ${c.name}`,
              onclick: (e) => { e.stopPropagation(); openSharesDialog(course, c.id); },
            }, wtotal ? `${fmt((100 * subWeight(s)) / wtotal, 0)} %` : '–')),
            h('td', { class: 'num' }, `${pts.length} / ${studs.length}`, away ? h('span', { class: 'away small' }, ` · ${away} absent`) : null,
              lacking ? h('span', { class: 'missing small' }, ` · ${lacking} missing`) : null),
            h('td', { class: 'num' }, avg == null ? '–' : `${fmt(avg)} %`));
        })))) : h('p', { class: 'muted' }, 'No submissions yet.'),
      h('form', {
        class: 'inline-form',
        onsubmit: async (e) => {
          e.preventDefault();
          const mx = num(max.value);
          if (!mx || mx <= 0) return toast('Enter the maximum points.');
          const pos = subs.reduce((a, s) => Math.max(a, s.position || 0), 0) + 1;
          const id = await db.put('submissions', { courseId: course.id, categoryId: c.id, name: name.value.trim(), maxPoints: mx, date: date.value || '', position: pos });
          go(`/course/${course.id}/grades/${id}`);
        },
      }, name, max, date, h('button', { class: 'primary' }, 'Add submission')));
  };

  const scale = scaleOf(course);
  const scaleInput = (i) => h('input', {
    type: 'number', min: 0, max: 100, step: 'any', value: scale[i], class: 'weight-input', 'aria-label': `Lowest % for grade ${i + 1}`,
    dataset: { focusKey: `s-${i}` },
    onchange: (e) => {
      const next = [...scale];
      next[i] = num(e.target.value) ?? scale[i];
      if (next.some((v, k) => k && v > next[k - 1])) { toast('Each grade needs a lower threshold than the one before.'); e.target.value = scale[i]; e.target.blur(); return; }
      db.patch('courses', course.id, { gradeScale: next });
    },
  });

  return page(course.name, { href: `/class/${cls.id}/courses`, label: cls.name },
    courseTabs(course, 'grades'),
    h('div', { class: 'card' },
      h('h2', 'Categories and weights'),
      h('p', { class: 'hint' }, thresholds
        ? 'The final grade is the weighted average of the categories’ grades — each category’s % turned into a grade on the scale below, participation graded by its thresholds — x.5 rounded to the worse grade (4.5 → 5); then the ±1 adjustments. A weight of 0 leaves a category out. “5 → 5”: a 5 in that category makes the final grade a 5.'
        : 'The final grade is the weighted average of the categories a student has results in, then the ±1 adjustments if any. A weight of 0 leaves a category out. “5 → 5”: a 5 in that category (its % on the scale) makes the final grade a 5.'),
      h('div', { class: 'table-wrap' }, h('table', { class: 'summary' },
        h('thead', h('tr', h('th', 'Category'), h('th', { class: 'num' }, 'Weight'), h('th', { class: 'num' }, 'Share'), h('th', ''),
          h('th', { class: 'num', title: 'A 5 in this category makes the final grade a 5' }, '5 → 5'), h('th', ''))),
        h('tbody', cats.map(catRow)))),
      h('form', {
        class: 'inline-form',
        onsubmit: async (e) => {
          e.preventDefault();
          const pos = cats.reduce((a, c) => Math.max(a, c.position || 0), 0) + 1;
          await db.put('categories', { courseId: course.id, name: newCat.value.trim(), weight: Math.max(0, num(newWeight.value) ?? 1), position: pos });
          newCat.value = '';
        },
      }, newCat, newWeight, h('button', { class: 'primary' }, 'Add category'))),
    participationCard(course),
    cats.filter((c) => c.kind !== 'participation').map(subsCard),
    importCard(course, cats.filter((c) => c.kind !== 'participation')),
    h('div', { class: 'card' },
      h('h2', 'Grade scale'),
      h('p', { class: 'hint' }, 'The lowest final percentage for each grade; below the last one it is a 5.'),
      h('div', { class: 'row-buttons' }, [0, 1, 2, 3].map((i) => h('label', { class: 'size' }, `${i + 1}  from`, scaleInput(i), '%'))),
      h('button', { class: 'mini ghost', onclick: () => db.patch('courses', course.id, { gradeScale: DEFAULT_SCALE }) }, `Back to ${DEFAULT_SCALE.join(' / ')}`)),
    h('div', { class: 'row-buttons' }, link(`/course/${course.id}/summary?tab=grades`, 'All grades in the summary →')));
}

// Participation graded by thresholds on ● + ★ − ✕ — which also turns the final
// into an average of grades. The controls, for the Grades tab and the summary.
// A whole number is a count; a fraction (0.6) a share of the days with records.
export function thresholdControls(course, { compact = false } = {}) {
  const t = thresholdsOf(course);
  const sym = m.symbols();
  const days = m.recordedDays(course).length;
  const eff = t ? effectiveThresholds(t, days) : null;
  const input = (i) => h('input', {
    type: 'number', step: 'any', value: t[i], class: 'weight-input', 'aria-label': `Grade ${i + 1} from net`,
    title: isFraction(t[i]) ? `${t[i]} × ${days} days = ${fmt(eff[i], 2)}` : 'A whole number: the net count itself; a fraction like 0.6: that share of the days with records',
    dataset: { focusKey: `t-${compact ? 's' : 'g'}-${i}` },
    onclick: stop,
    onchange: (e) => {
      const v = num(e.target.value);
      const undo = (msg) => { toast(msg); e.target.value = t[i]; e.target.blur(); };
      if (v == null) return undo('Enter a number.');
      if (isFraction(v) && Math.abs(v) >= 1) return undo('A fraction must lie between 0 and 1 (e.g. 0.6 = 60 % of the days with records); whole numbers are counts.');
      const next = [...t];
      next[i] = v;
      const e2 = effectiveThresholds(next, days);
      if (e2.some((x, k) => k && x > e2[k - 1])) return undo(`Each grade needs a lower threshold than the one before${next.some(isFraction) ? ` (fractions counted on today’s ${days} days with records)` : ''}.`);
      setThresholds(course, next);
    },
  });
  const toggle = h('label', { class: 'switch' },
    h('input', { type: 'checkbox', checked: !!t, onchange: (e) => setThresholds(course, e.target.checked ? [...DEFAULT_THRESHOLDS] : null) }),
    h('span', compact ? `Participation by thresholds (${sym.plus} + ${sym.star} − ${sym.minus})` : `Grade by thresholds on ${sym.plus} + ${sym.star} − ${sym.minus}`));
  const fields = t ? [
    [0, 1, 2, 3].map((i) => h('label', { class: 'size' }, `${i + 1}  from`, input(i),
      isFraction(t[i]) ? h('span', { class: 'muted small' }, ` = ${fmt(eff[i], 1)}`) : null)),
    h('span', { class: 'muted' }, 'below: 5'),
  ] : null;
  const anyFraction = t?.some(isFraction);
  if (compact) {
    return h('div', { class: 'toolbar thresholds-bar' }, toggle, fields,
      anyFraction ? h('span', { class: 'muted small' }, `fractions × ${days} ${days === 1 ? 'day' : 'days'} with records`) : null);
  }
  return [
    toggle,
    t ? [
      h('div', { class: 'row-buttons' }, fields),
      h('p', { class: 'hint' }, `Every ${sym.plus} and ${sym.star} counts +1, every ${sym.minus} −1, over the whole course. A whole number is that net count; a fraction between 0 and 1 is a share of the days with records in this course (of all students, now ${days}) — 0.5 means at least half as many as there were such days. With this on, the final grade is an average of grades (see above). A student without any mark at all gets a 5 in participation (once the course has any records).`),
    ] : h('p', { class: 'hint' }, `Off: participation is the share of positive marks, (${sym.plus} + ${sym.star}) / all marks, as a percentage like the other categories.`),
  ];
}

function participationCard(course) {
  return h('div', { class: 'card' }, h('h2', 'Participation'), thresholdControls(course));
}

export function submissionScreen(course, sub) {
  const cls = db.get('classes', course.classId);
  const studs = m.students(course.classId);
  const max = num(sub.maxPoints);
  const cats = categories(course).filter((c) => c.kind !== 'participation');
  const ptsInput = (s, i) => h('input', {
    type: 'text', inputmode: 'decimal', class: 'points-input', value: scoreOf(sub.id, s.id) ?? '', placeholder: '–',
    disabled: absentFrom(sub.id, s.id),
    'aria-label': `Points for ${m.fullName(s)}`, dataset: { focusKey: `p-${s.id}`, row: i },
    onchange: (e) => {
      const v = parsePoints(e.target.value);
      if (Number.isNaN(v)) { toast('Points must be a number (or empty for “not graded”).'); e.target.value = scoreOf(sub.id, s.id) ?? ''; return; }
      if (v != null && max && v > max) toast(`More than the maximum of ${max} — kept as bonus points.`);
      setScore(sub, s.id, v);
    },
    onkeydown: (e) => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      e.target.blur();
      requestAnimationFrame(() => document.querySelector(`.points-input[data-row="${i + 1}"]`)?.focus());
    },
  });
  const absentBox = (s) => h('input', {
    type: 'checkbox', checked: absentFrom(sub.id, s.id), 'aria-label': `${m.fullName(s)} absent`,
    onchange: (e) => setAbsentFrom(sub, s.id, e.target.checked),
  });
  const pts = studs.map((s) => scoreOf(sub.id, s.id)).filter((p) => p != null);
  const away = studs.filter((s) => absentFrom(sub.id, s.id)).length;
  const lacking = studs.filter((s) => missingFrom(sub.id, s.id)).length;

  return page(sub.name, { href: `/course/${course.id}/grades`, label: `${course.name} · Grades` },
    courseTabs(course, 'grades'),
    h('div', { class: 'toolbar' },
      h('label', { class: 'size' }, 'Name', h('input', { value: sub.name, dataset: { focusKey: 'sub-name' }, onchange: (e) => e.target.value.trim() && db.patch('submissions', sub.id, { name: e.target.value.trim() }) })),
      h('label', { class: 'size' }, 'Category', h('select', { onchange: (e) => db.patch('submissions', sub.id, { categoryId: e.target.value }) },
        cats.map((c) => h('option', { value: c.id, selected: c.id === sub.categoryId }, c.name)))),
      h('label', { class: 'size' }, 'Max points', h('input', {
        type: 'number', min: 0, step: 'any', value: max ?? '', class: 'weight-input', dataset: { focusKey: 'sub-max' },
        onchange: (e) => { const v = num(e.target.value); if (v && v > 0) db.patch('submissions', sub.id, { maxPoints: v }); else { e.target.value = max ?? ''; e.target.blur(); } },
      })),
      h('label', { class: 'size' }, 'Date', h('input', { type: 'date', value: sub.date || '', onchange: (e) => db.patch('submissions', sub.id, { date: e.target.value }) }))),
    h('p', { class: 'hint' }, `${pts.length} of ${studs.length} graded${away ? `, ${away} absent` : ''}${lacking ? `, ${lacking} missing (no points in the imported file)` : ''}. Type the points and press Enter for the next student; empty means not graded (it does not count) — enter 0 for zero points. Absent and missing do not count either.`),
    h('div', { class: 'table-wrap' }, h('table', { class: 'summary points-table' },
      h('thead', h('tr', h('th', 'Student'), h('th', { class: 'num' }, `Points (of ${fmt(max, 2)})`), h('th', { class: 'num' }, '%'), h('th', { class: 'num' }, 'Absent'))),
      h('tbody', studs.map((s, i) => {
        const p = scoreOf(sub.id, s.id);
        const gone = absentFrom(sub.id, s.id);
        const lack = !gone && missingFrom(sub.id, s.id);
        return h('tr', { class: gone ? 'absent' : lack ? 'missing' : '' },
          h('td', s.lastName, ' ', h('span', { class: 'muted' }, s.firstName)),
          h('td', { class: 'num' }, ptsInput(s, i)),
          h('td', { class: 'num' }, gone ? h('span', { class: 'away' }, 'absent') : lack ? h('span', { class: 'missing' }, 'missing') : p == null || !max ? '–' : `${fmt((100 * p) / max)} %`),
          h('td', { class: 'num' }, absentBox(s)));
      })))),
    h('div', { class: 'danger-zone' },
      h('button', {
        class: 'danger',
        onclick: async () => {
          if (!confirm(`Delete “${sub.name}” with ${pts.length} points${away ? ` and ${away} absences` : ''}?`)) return;
          await deleteSubmission(sub);
          go(`/course/${course.id}/grades`);
        },
      }, 'Delete submission')));
}

// --- the CSV import ------------------------------------------------------------

function importCard(course, cats) {
  const d = imp.courseId === course.id ? imp.data : null;
  const pick = h('input', {
    type: 'file', accept: '.csv,.tsv,.txt,text/csv,text/tab-separated-values,text/plain', class: 'hidden',
    onchange: async (e) => {
      const file = e.target.files[0];
      if (!file) return;
      try {
        const parsed = parseCsv(await file.text());
        const names = guessNameColumns(parsed.header);
        imp.courseId = course.id;
        imp.data = { file: file.name, ...parsed, firstCol: names.first, lastCol: names.last, pointsCol: -1, target: '', subName: '', max: '', date: '', missingAbsent: false, allRows: parsed.rows, ignored: [] };
        hooks.render();
      } catch (err) { toast(err.message || 'That file could not be read.'); }
    },
  });
  const card = (...kids) => h('div', { class: 'card import-card' }, h('h2', 'Import points from a CSV file'), ...kids);
  if (!cats.length) return card(h('p', { class: 'muted' }, 'Add a category first (e.g. Exams); the points are imported into one of its submissions.'));
  if (!d) {
    return card(
      h('p', { class: 'hint' }, 'E.g. a grade or attendance export from Moodle — separated by commas, semicolons or tabs; lines above the header are skipped. You choose the column with the points; the names in the file are matched to the class. Students of the class not in the file can be marked absent, and an empty or “-” value is marked missing; a name in the file that is not in the class stops the import.'),
      pick, h('button', { class: 'primary', onclick: () => pick.click() }, 'Choose a CSV file…'));
  }

  const set = (fields) => { Object.assign(d, fields); hooks.render(); };
  const colSelect = (key, label, filter) => h('label', { class: 'size' }, label, h('select', {
    onchange: (e) => {
      const i = +e.target.value;
      const extra = key === 'pointsCol' && i >= 0 && !d.subName ? { subName: columnTitle(d.header[i]) } : {};
      // "12,5 / 14": the file gives the maximum — taken when it is the same throughout.
      if (key === 'pointsCol' && i >= 0) {
        const maxes = [...new Set(d.rows.map((r) => maxOfPoints(r[i])).filter((v) => v != null))];
        if (maxes.length === 1 && (!d.max || d.maxFromFile)) Object.assign(extra, { max: String(maxes[0]), maxFromFile: true });
      }
      set({ [key]: i, ...extra });
    },
  },
  h('option', { value: -1, selected: d[key] < 0 }, '— choose —'),
  d.header.map((name, i) => (filter && !filter(i) ? null : h('option', { value: i, selected: d[key] === i }, filter ? `${name} — ${filter(i)} values` : name)))));

  // Columns with numbers that can be points — not student numbers or
  // timestamps (Moodle's "ID-Nummer", "Zuletzt … geladen") — and how many.
  const pointsFilter = (i) => {
    if (i === d.firstCol || i === d.lastCol) return null;
    const vals = d.rows.map((r) => parsePoints(r[i])).filter((v) => v != null && !Number.isNaN(v));
    if (!vals.length) return null;
    if (Math.max(...vals) >= 100000) return null;
    return vals.length;
  };

  const parts = [h('p', { class: 'muted' }, `${d.file} — ${d.rows.length} rows, ${d.header.length} columns.`),
    h('div', { class: 'row-buttons' }, colSelect('lastCol', 'Surname'), colSelect('firstCol', 'First name')),
    h('div', { class: 'row-buttons' }, colSelect('pointsCol', 'Points', pointsFilter))];

  const ready = d.firstCol >= 0 && d.lastCol >= 0 && d.pointsCol >= 0;
  if (ready) {
    const subsAll = cats.flatMap((c) => submissions(c.id).map((s) => ({ s, c })));
    const values = d.rows.map((r) => parsePoints(r[d.pointsCol]));
    const bad = values.filter((v) => Number.isNaN(v)).length;
    const highest = Math.max(0, ...values.filter((v) => v != null && !Number.isNaN(v)));
    parts.push(h('div', { class: 'row-buttons' },
      h('label', { class: 'size' }, 'Into', h('select', { onchange: (e) => set({ target: e.target.value }) },
        h('option', { value: '', selected: !d.target }, 'a new submission…'),
        subsAll.map(({ s, c }) => h('option', { value: s.id, selected: d.target === s.id }, `${c.name}: ${s.name} (max ${fmt(num(s.maxPoints), 2)})`))))));
    if (!d.target) {
      if (!d.categoryId || !cats.some((c) => c.id === d.categoryId)) d.categoryId = cats[0].id;
      parts.push(h('div', { class: 'row-buttons' },
        h('label', { class: 'size' }, 'Category', h('select', { onchange: (e) => set({ categoryId: e.target.value }) }, cats.map((c) => h('option', { value: c.id, selected: c.id === d.categoryId }, c.name)))),
        h('label', { class: 'size' }, 'Name', h('input', { value: d.subName, dataset: { focusKey: 'imp-name' }, oninput: (e) => { d.subName = e.target.value; } })),
        h('label', { class: 'size' }, 'Max points', h('input', { type: 'number', min: 0, step: 'any', value: d.max, placeholder: `≥ ${fmt(highest, 2)}`, class: 'weight-input', dataset: { focusKey: 'imp-max' }, oninput: (e) => { d.max = e.target.value; d.maxFromFile = false; } })),
        h('label', { class: 'size' }, 'Date', h('input', { type: 'date', value: d.date, oninput: (e) => { d.date = e.target.value; } }))),
      h('p', { class: 'hint' }, d.maxFromFile && d.max ? `Max points as given in the file (“… / ${d.max}”); the highest value in this column is ${fmt(highest, 2)}.`
        : `The file has no maximum; its highest value in this column is ${fmt(highest, 2)}.`));
    }
    if (bad) parts.push(h('p', { class: 'error' }, `${bad} ${bad === 1 ? 'value is' : 'values are'} not a number in this column — choose another column.`));

    const people = d.rows.map((r) => ({ firstName: (r[d.firstCol] || '').trim(), lastName: (r[d.lastCol] || '').trim() }));
    const res = matchNames(m.students(course.classId), people);
    const nameOf = (p) => `${p.firstName} ${p.lastName}`.trim() || '(no name)';
    // Lines like "Overall average": left out only once confirmed, and the
    // names they stopped are listed, so it is plain what was skipped.
    const summaries = res.missingInClass.filter(looksLikeSummary);
    const ignoreSummaries = () => {
      const names = summaries.map(nameOf);
      const one = names.length === 1;
      if (!confirm(`Ignore ${one ? 'this line' : `these ${names.length} lines`} of the file? ${one ? 'It is' : 'They are'} not a student and will not be imported:\n\n${names.join('\n')}`)) return;
      const drop = new Set(summaries);
      set({ rows: d.rows.filter((_, i) => !drop.has(people[i])), ignored: [...d.ignored, ...names] });
    };
    if (d.ignored.length) {
      parts.push(h('p', { class: 'muted' }, `Ignored ${d.ignored.length === 1 ? 'line' : 'lines'} of the file: ${d.ignored.join(', ')}. `,
        h('button', { class: 'mini ghost', onclick: () => set({ rows: d.allRows, ignored: [] }) }, 'Undo')));
    }
    // Only students of the class can be absent: a name in the file that is not
    // in the class is a misspelling or the wrong file, and always stops it.
    const notInFile = res.missingInFile;
    const absentOk = !res.missingInClass.length && d.missingAbsent;
    if (res.missingInClass.length || (notInFile.length && !absentOk)) {
      parts.push(h('div', { class: 'import-warning' },
        h('strong', 'Not imported: the names do not match on both sides.'),
        notInFile.length ? h('p', `In the class, but not found in the file (${notInFile.length}): `, notInFile.map(m.fullName).join(', ')) : null,
        res.missingInClass.length ? h('p', `In the file, but not found in the class (${res.missingInClass.length}): `, res.missingInClass.map(nameOf).join(', ')) : null,
        summaries.length ? h('p', `${summaries.length === res.missingInClass.length ? '' : 'Of these, '}${summaries.map((p) => `“${nameOf(p)}”`).join(', ')} ${summaries.length === 1 ? 'looks like a summary line' : 'look like summary lines'}, not ${summaries.length === 1 ? 'a student' : 'students'} — ${summaries.length === 1 ? 'it' : 'they'} can be ignored.`) : null,
        h('p', { class: 'muted small' }, res.missingInClass.length
          ? 'Check the spelling in the class (Students tab) or in the file, or choose the right file for this class.'
          : `Check the spelling in the class (Students tab) or in the file — or, if ${notInFile.length === 1 ? 'this student was' : 'these students were'} not there, mark them absent: absent does not count towards the average.`)),
      h('div', { class: 'row-buttons' },
        summaries.length ? h('button', { class: 'primary', onclick: ignoreSummaries }, summaries.length === 1 ? `Ignore “${nameOf(summaries[0])}”…` : `Ignore these ${summaries.length} lines…`) : null,
        res.missingInClass.length ? null : h('button', { class: 'primary', onclick: () => set({ missingAbsent: true }) },
          `Mark ${notInFile.length === 1 ? m.fullName(notInFile[0]) : `these ${notInFile.length}`} absent and continue`),
        h('button', { onclick: () => { imp.data = null; hooks.render(); } }, 'Cancel')));
    } else if (!bad) {
      const unsure = res.matches.filter((x) => !x.sure).length;
      const graded = res.matches.filter((x) => values[x.row] != null).length;
      const target = d.target && db.get('submissions', d.target);
      const replacing = target ? m.students(course.classId).filter((s) => scoreOf(target.id, s.id) != null || absentFrom(target.id, s.id) || missingFrom(target.id, s.id)).length : 0;
      parts.push(
        res.duplicates.length ? h('p', { class: 'away' }, `The same name appears twice (${res.duplicates.join(', ')}) — check that the points went to the right person.`) : null,
        h('p', notInFile.length ? `${res.matches.length} names matched, ${notInFile.length} not in the file — marked absent.` : `All ${res.matches.length} names matched.`,
          ` ${graded} with points`, res.matches.length - graded
            ? h('span', { class: 'missing' }, `, ${res.matches.length - graded} missing (“-” or empty in the file — marked missing, does not count)`)
            : null, '.',
          unsure ? h('span', { class: 'away' }, ` ${unsure} ${unsure === 1 ? 'match is' : 'matches are'} not exact — please check the highlighted ${unsure === 1 ? 'row' : 'rows'}.`) : null),
        h('div', { class: 'table-wrap' }, h('table', { class: 'summary match-table' },
          h('thead', h('tr', h('th', 'In the class'), h('th', 'In the file'), h('th', { class: 'num' }, 'Points'))),
          h('tbody', [...res.matches, ...notInFile.map((s) => ({ student: s, row: -1, sure: true }))].sort((a, b) => m.byName(a.student, b.student)).map((x) => h('tr', { class: x.sure ? '' : 'unsure' },
            h('td', x.student.lastName, ' ', h('span', { class: 'muted' }, x.student.firstName)),
            x.row < 0 ? h('td', { class: 'muted' }, 'not in the file')
              : h('td', people[x.row].lastName, ' ', h('span', { class: 'muted' }, people[x.row].firstName), x.sure ? '' : h('span', { class: 'chip-mini' }, `${Math.round(x.score * 100)} %`)),
            h('td', { class: 'num' }, x.row < 0 ? h('span', { class: 'away' }, 'absent') : values[x.row] == null ? h('span', { class: 'missing' }, 'missing') : fmt(values[x.row], 2))))))),
        h('div', { class: 'row-buttons' },
          h('button', {
            class: 'primary',
            onclick: async (ev) => {
              const btn = ev.currentTarget;
              btn.disabled = true;   // a double tap imports once
              const stop = (msg) => { btn.disabled = false; if (msg) toast(msg); };
              let sub = target;
              if (!sub) {
                const mx = num(d.max);
                if (!d.subName.trim()) return stop('Give the submission a name.');
                if (!mx || mx <= 0) return stop('Enter the maximum points.');
                if (mx < highest) return stop(`The maximum is below the highest value in the file (${fmt(highest, 2)}).`);
                const pos = submissions(d.categoryId).reduce((a, s) => Math.max(a, s.position || 0), 0) + 1;
                const id = await db.put('submissions', { courseId: course.id, categoryId: d.categoryId, name: d.subName.trim(), maxPoints: mx, date: d.date || '', position: pos });
                sub = db.get('submissions', id);
              } else if (replacing && !confirm(`“${sub.name}” already has points for ${replacing} students. Replace them with the file’s?`)) return stop();
              const ops = res.matches.map((x) => {
                const id = scoreId(sub.id, x.student.id);
                const v = values[x.row];
                return { tbl: 'scores', id, data: v == null
                  ? { courseId: course.id, submissionId: sub.id, studentId: x.student.id, points: null, missing: true }
                  : { courseId: course.id, submissionId: sub.id, studentId: x.student.id, points: v } };
              });
              for (const s of notInFile) ops.push({ tbl: 'scores', id: scoreId(sub.id, s.id), data: { courseId: course.id, submissionId: sub.id, studentId: s.id, points: null, absent: true } });
              await db.write(ops);
              imp.data = null;
              const lacking = res.matches.length - graded;
              toast(`Imported ${graded} points into “${sub.name}”${lacking ? `, ${lacking} missing` : ''}${notInFile.length ? `, ${notInFile.length} absent` : ''}.`);
              go(`/course/${course.id}/grades/${sub.id}`);
            },
          }, target ? `Import into “${target.name}”` : 'Create the submission and import'),
          h('button', { onclick: () => { imp.data = null; hooks.render(); } }, 'Cancel')));
    }
  } else {
    parts.push(h('p', { class: 'hint' }, 'Choose the surname and first-name columns (recognised automatically where possible) and the column with the points.'),
      h('button', { onclick: () => { imp.data = null; hooks.render(); } }, 'Cancel'));
  }
  return card(...parts);
}

// --- the overview: everything as raw data, one row per student ----------------
//
// No calculation at all, only what was recorded:
//   * every date with a mark, comment or absence, and — when the course has a
//     school year and a timetable, and `planned` is on — every date a lesson
//     was or is planned; per date one column per chosen kind (Plus, Star,
//     Minus: the number of marks), Absent (1), Reasons (the texts given for
//     the marks — a minus's as it is, a plus's or star's as "Plus: …" /
//     "Star: …") and Comments — several of one day joined by " | ",
//     in the order they were written. A planned date
//     without anything recorded stays empty, so it can be told apart from a
//     day with zero marks;
//   * every chosen submission with its points as given or imported ("absent" /
//     "missing" where so marked).
// Dropped-out students and their marks are left out, as everywhere else.
const MARK_COLUMNS = [['plus', 'Plus'], ['star', 'Star'], ['minus', 'Minus'], ['absent', 'Absent'], ['reasons', 'Reasons'], ['comments', 'Comments']];
const TEXT_COLUMNS = new Set(['reasons', 'comments']);
export const OVERVIEW_DEFAULTS = { plus: true, star: false, minus: true, absent: false, reasons: true, comments: true, planned: true };

const overviewSubs = (course) => categories(course).filter((c) => c.kind !== 'participation')
  .map((c) => ({ cat: c, subs: submissions(c.id) }));

// opts: {plus, star, minus, absent, planned} as in OVERVIEW_DEFAULTS, and
// `submissions`: the ids to include (all when left out).
export function overviewRows(course, opts = {}) {
  const o = { ...OVERVIEW_DEFAULTS, ...opts };
  const cols = MARK_COLUMNS.filter(([k]) => o[k]);
  const studs = m.students(course.classId);
  const inClass = new Set(studs.map((s) => s.id));
  const recorded = new Set(m.recordedDays(course).map((d) => d.date));
  const dates = cols.length ? [...new Set([...recorded, ...(o.planned ? teachingDays(course) : [])])].sort() : [];
  const count = new Map();   // `${studentId}|${date}|${kind}` -> n
  const texts = new Map();   // `${studentId}|${date}|reasons|comments` -> [text…]
  const addText = (k, t) => { if (!texts.has(k)) texts.set(k, []); texts.get(k).push(t); };
  for (const e of m.entries(course.id)) {   // in the order written
    if (!inClass.has(e.studentId)) continue;
    const text = (e.text || '').trim();
    if (e.kind === 'comment') { if (text) addText(`${e.studentId}|${e.date}|comments`, text); continue; }
    if (!['plus', 'star', 'minus'].includes(e.kind)) continue;
    const k = `${e.studentId}|${e.date}|${e.kind}`;
    count.set(k, (count.get(k) || 0) + 1);
    if (text) addText(`${e.studentId}|${e.date}|reasons`, e.kind === 'minus' ? text : `${e.kind === 'plus' ? 'Plus' : 'Star'}: ${text}`);
  }
  for (const a of m.absences(course.id)) count.set(`${a.studentId}|${a.date}|absent`, 1);
  const chosen = o.submissions ? new Set(o.submissions) : null;
  const subs = overviewSubs(course).flatMap(({ cat, subs: list }) => list
    .filter((s) => !chosen || chosen.has(s.id)).map((sub) => ({ cat, sub })));
  const decimal = (v) => String(v).replace('.', ',');

  const head = ['Surname', 'First name'];
  for (const d of dates) for (const [, label] of cols) head.push(`${d} ${label}`);
  for (const { cat, sub } of subs) {
    const max = num(sub.maxPoints);
    head.push(`${cat.name}: ${sub.name}${sub.date ? ` (${sub.date})` : ''}${max != null ? ` [max ${decimal(max)}]` : ''}`);
  }
  const out = [head];
  for (const s of studs) {
    const line = [s.lastName, s.firstName];
    for (const d of dates) {
      for (const [k] of cols) {
        const n = count.get(`${s.id}|${d}|${k}`);
        line.push(!recorded.has(d) ? '' : TEXT_COLUMNS.has(k) ? (texts.get(`${s.id}|${d}|${k}`) || []).join(' | ')
          : k === 'absent' ? (n ? 1 : '') : n || 0);
      }
    }
    for (const { sub } of subs) {
      const p = scoreOf(sub.id, s.id);
      line.push(absentFrom(sub.id, s.id) ? 'absent' : missingFrom(sub.id, s.id) ? 'missing' : p == null ? '' : decimal(p));
    }
    out.push(line);
  }
  return out;
}

// A short dialog: which columns, then the download. Lives in #modal, outside
// the redraw cycle, so a sync redrawing the page beneath does not reset it.
function openOverviewDialog(course) {
  const root = document.getElementById('modal');
  const cls = db.get('classes', course.classId);
  const groups = overviewSubs(course).filter((g) => g.subs.length);
  const box = (checked, label, extra = {}) => {
    const input = h('input', { type: 'checkbox', checked, ...extra });
    return [input, h('label', { class: 'switch' }, input, h('span', label))];
  };
  const sym = m.symbols();
  const marks = Object.fromEntries(MARK_COLUMNS.map(([k, label]) => [k, box(OVERVIEW_DEFAULTS[k],
    k === 'reasons' ? `Reasons (${sym.plus} ${sym.star} ${sym.minus})` : sym[k] ? `${label} ${sym[k]}` : label)]));
  const [plannedInput, plannedLabel] = box(OVERVIEW_DEFAULTS.planned, 'Also planned lesson days without records (empty columns)');
  const subBoxes = groups.flatMap(({ cat, subs }) => subs.map((sub) => ({ sub, cat, b: box(true, `${sub.name}${sub.date ? ` · ${m.formatDate(sub.date, { day: 'numeric', month: 'numeric' })}` : ''}`) })));
  const setAll = (on) => subBoxes.forEach(({ b }) => { b[0].checked = on; });

  const close = () => {
    document.removeEventListener('keydown', onKey, true);
    document.body.classList.remove('sheet-open');
    root.replaceChildren();
  };
  const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); close(); } };
  const run = () => {
    const opts = Object.fromEntries(Object.entries(marks).map(([k, [input]]) => [k, input.checked]));
    opts.planned = plannedInput.checked;
    opts.submissions = subBoxes.filter(({ b }) => b[0].checked).map(({ sub }) => sub.id);
    const name = `${cls?.name || ''}-${course.name}-overview`.replace(/[^\p{L}\p{N}-]+/gu, '_');
    m.download(`${name}.csv`, m.csv(overviewRows(course, opts)));
    close();
  };

  document.body.classList.add('sheet-open');
  document.addEventListener('keydown', onKey, true);
  root.replaceChildren(
    h('div', { class: 'backdrop', onclick: close }),
    h('div', { class: 'sheet export-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Export overview' },
      h('div', { class: 'sheet-head' },
        h('strong', { class: 'grow' }, 'Export overview (CSV)'),
        h('button', { class: 'icon close', onclick: close, 'aria-label': 'Close' }, '✕')),
      h('p', { class: 'muted small' }, 'One row per student, raw data only. Per date: the number of marks of each chosen kind; reasons and comments as text.'),
      h('h3', 'Marks per date'),
      h('div', { class: 'export-options' }, MARK_COLUMNS.filter(([k]) => !TEXT_COLUMNS.has(k)).map(([k]) => marks[k][1])),
      h('div', { class: 'export-options' }, h('span', { class: 'muted small' }, 'Texts:'), marks.reasons[1], marks.comments[1]),
      h('div', { class: 'export-options' }, plannedLabel),
      h('h3', 'Grades'),
      groups.length
        ? [h('div', { class: 'row-buttons tight' },
          h('button', { class: 'mini', type: 'button', onclick: () => setAll(true) }, 'All'),
          h('button', { class: 'mini', type: 'button', onclick: () => setAll(false) }, 'None')),
        groups.map(({ cat }) => h('div', { class: 'export-group' },
          h('div', { class: 'muted small' }, cat.name),
          h('div', { class: 'export-options' }, subBoxes.filter((x) => x.cat === cat).map(({ b }) => b[1]))))]
        : h('p', { class: 'muted small' }, 'No submissions in this course yet.'),
      h('div', { class: 'row-buttons' },
        h('span', { class: 'grow' }),
        h('button', { type: 'button', onclick: close }, 'Cancel'),
        h('button', { type: 'button', class: 'primary', onclick: run }, 'Export'))));
  root.querySelector('.export-dialog .primary')?.focus();
}

export function overviewButton(course) {
  return h('button', {
    title: 'One row per student: marks per day, absences and grades as given — raw data, no calculations. Opens in LibreOffice or Excel.',
    onclick: () => openOverviewDialog(course),
  }, 'Export overview (CSV)…');
}

// --- in the summary ----------------------------------------------------------
//
// Per grade the percentage, the points (points / max), or both — a per-device
// choice, for all columns ("Show") and, overriding it, per column (the chip in
// the column head; keys 's-<submission id>', 'c-<category id>'). The shares in the table head (of a category in the final grade, of a
// submission in its category) are clicked to type a new one: that item's
// weight is set so it gets exactly that share, the others' weights stay.

export const SHOW_MODES = [['pct', 'Percent'], ['points', 'Points'], ['both', 'Points and percent']];
const validMode = (v) => SHOW_MODES.some(([k]) => k === v);
const showMode = () => { const v = prefs.get('gradesShow', 'pct'); return validMode(v) ? v : 'pct'; };
const columnModes = () => { const v = prefs.get('gradesShowCols', {}); return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; };
// Categories folded to their total (ids, per device): their submissions'
// columns are left out of the table and its CSV export.
const foldedCats = () => { const v = prefs.get('gradesFolded', []); return new Set(Array.isArray(v) ? v : []); };
const setFolded = (set) => { prefs.set('gradesFolded', [...set]); hooks.render(); };
// Participation has two views more: its marks counted (● ★ ✕, days absent),
// and those counts with its score next to them (the %, or with thresholds the
// net count and its grade).
const PART_MODES = [...SHOW_MODES, ['counts', 'Counts of marks and absences'], ['countsScore', 'Counts and score']];
const CHIP = { pct: '%', points: 'pts', both: 'pts + %', counts: '● ★ ✕ A', countsScore: '● ★ ✕ A + score' };

// --- the shares of one level, edited together ------------------------------
//
// The categories' shares of the final grade, or the submissions' shares
// within one category: all typed at once, nothing else moving meanwhile; Save
// once they add up to 100 %. Each weight is then its percentage. Categories
// counted as ±1 adjustment have no share and are not listed. In a category,
// "By max points" goes back to no weights of their own (a 20-point quiz counts
// twice a 10-point one).
export function openSharesDialog(course, categoryId = null) {
  const root = document.getElementById('modal');
  const cat = categoryId ? categories(course).find((c) => c.id === categoryId) : null;
  if (categoryId && !cat) return;
  const items = cat ? submissions(cat.id) : categories(course).filter((c) => !adjustOf(c));
  if (!items.length) return;
  const weightOf = (x) => (cat ? subWeight(x) : catWeight(x));
  const round2 = (v) => Math.round(v * 100) / 100;
  const sharesOf = (weights) => { const t = weights.reduce((a, b) => a + b, 0); return weights.map((w) => (t ? round2((100 * w) / t) : 0)); };
  // Percent: type the shares, Save at 100 %. Weights: type any numbers, the
  // shares follow from them (2 / 1 / 1 → 50 / 25 / 25 %).
  let entry = 'pct';
  let byMax = !!cat && items.every((x) => !hasOwnWeight(x));
  const pctOut = items.map(() => h('span', { class: 'muted small as-pct' }));
  const inputs = items.map((x) => h('input', {
    type: 'number', min: 0, step: 'any', class: 'weight-input share-value', placeholder: '0',
    'aria-label': `Share of ${x.name} in %`,
    oninput: () => { byMax = false; update(); },
    onkeydown: (e) => { if (e.key === 'Enter') { e.preventDefault(); save(); } },
  }));
  const unitOut = items.map(() => h('span', ' %'));
  const sumLine = h('span', { class: 'share-sum' });
  const maxNote = h('p', { class: 'muted small by-max-note' });
  const saveButton = h('button', { class: 'primary', type: 'button', onclick: () => save() }, 'Save');
  const maxButton = cat ? h('button', {
    type: 'button', 'aria-pressed': 'false', title: 'No weights of their own: each submission counts by its max points',
    onclick: () => { fill(entry === 'pct' ? sharesOf(items.map((x) => num(x.maxPoints) ?? 0)) : items.map((x) => num(x.maxPoints) ?? 0)); byMax = true; update(); },
  }, 'By max points') : null;
  const values = () => inputs.map((el) => Math.max(0, num(el.value) ?? 0));
  const sum = () => values().reduce((a, b) => a + b, 0);
  // What would be saved, as percentages.
  const shares = () => (entry === 'pct' ? values() : sharesOf(values()));
  const ok = () => (entry === 'pct' ? Math.abs(sum() - 100) <= 0.1 : sum() > 0);
  function update() {
    const t = sum();
    if (entry === 'pct') {
      const diff = round2(100 - t);
      sumLine.replaceChildren(`Total ${fmt(t, 2)} %`,
        h('span', { class: ok() ? 'ok' : 'off' }, ok() ? '  ✓' : diff > 0 ? `  — ${fmt(diff, 2)} % left` : `  — ${fmt(-diff, 2)} % too much`));
    } else {
      sumLine.replaceChildren(`Total weight ${fmt(t, 2)}`, h('span', { class: ok() ? 'ok' : 'off' }, ok() ? '  ✓' : '  — enter at least one weight'));
    }
    const sh = shares();
    pctOut.forEach((el, i) => { el.textContent = entry === 'weights' ? `= ${fmt(sh[i], 1)} %` : ''; });
    unitOut.forEach((el) => { el.textContent = entry === 'pct' ? ' %' : ''; });
    inputs.forEach((el, i) => el.setAttribute('aria-label', `${entry === 'pct' ? 'Share' : 'Weight'} of ${items[i].name}${entry === 'pct' ? ' in %' : ''}`));
    if (maxButton) {
      maxButton.classList.toggle('active', byMax);
      maxButton.setAttribute('aria-pressed', String(byMax));
      maxNote.textContent = byMax ? 'By max points: each submission counts with its max points — a 10-point quiz twice a 5-point one. Saved as no weights of their own.' : '';
    }
    modeButtons.forEach(([k, el]) => { el.classList.toggle('active', k === entry); el.setAttribute('aria-pressed', String(k === entry)); });
    saveButton.disabled = !ok();
  }
  const fill = (vals) => { vals.forEach((v, i) => { inputs[i].value = v; }); };
  // Switching keeps what is typed: weights become their shares, shares are weights already.
  const setEntry = (k) => {
    if (k === entry) return;
    if (k === 'pct') fill(sharesOf(values()));
    entry = k;
    update();
  };
  const modeButtons = [['pct', 'Percent'], ['weights', 'Weights']].map(([k, label]) => [k, h('button', {
    type: 'button', class: 'mini', onclick: () => setEntry(k),
    title: k === 'pct' ? 'Type the shares in %, adding up to 100' : 'Type any weights (e.g. 2, 1, 1) — they are turned into percentages',
  }, label)]);
  const close = () => {
    document.removeEventListener('keydown', onKey, true);
    document.body.classList.remove('sheet-open');
    root.replaceChildren();
  };
  const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); close(); } };
  async function save() {
    if (!ok()) return;
    const v = shares();
    if (cat) {
      await db.write(items.map((x, i) => {
        const { id, ...data } = x;
        return { tbl: 'submissions', id, data: { ...data, weight: byMax ? null : v[i] } };
      }));
    } else {
      await db.write(items.map((x, i) => {
        const { id, ...data } = x;
        return x.kind === 'participation'
          ? { tbl: 'categories', id: partId(course.id), data: { ...data, courseId: course.id, kind: 'participation', name: 'Participation', position: 0, weight: v[i] } }
          : { tbl: 'categories', id, data: { ...data, weight: v[i] } };
      }));
    }
    close();
    toast(cat ? `Shares within ${cat.name} saved.` : 'Shares of the final grade saved.');
  }

  document.body.classList.add('sheet-open');
  document.addEventListener('keydown', onKey, true);
  const adjusts = cat ? [] : categories(course).filter((c) => adjustOf(c));
  root.replaceChildren(
    h('div', { class: 'backdrop', onclick: close }),
    h('div', { class: 'sheet shares-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': cat ? `Shares within ${cat.name}` : 'Shares of the final grade' },
      h('div', { class: 'sheet-head' },
        h('strong', { class: 'grow' }, cat ? `Shares within ${cat.name}` : 'Shares of the final grade'),
        h('button', { class: 'icon close', onclick: close, 'aria-label': 'Close' }, '✕')),
      h('p', { class: 'muted small' }, cat
        ? 'How much each submission counts towards the category: type them all in %, adding up to 100 — or as weights (2, 1, 1 …), turned into percentages. 0 leaves a submission out.'
        : 'How much each category counts towards the final grade: type them all in %, adding up to 100 — or as weights (2, 1, 1 …), turned into percentages. 0 leaves a category out.'),
      h('div', { class: 'row-buttons tight entry-mode' }, h('span', { class: 'muted small' }, 'Enter as'), modeButtons.map(([, el]) => el)),
      h('table', { class: 'shares-table' }, h('tbody', items.map((x, i) => h('tr',
        h('td', x.name, cat ? h('span', { class: 'muted small' }, ` · max ${fmt(num(x.maxPoints), 2)}`) : null),
        h('td', { class: 'num' }, inputs[i], unitOut[i]),
        h('td', { class: 'num' }, pctOut[i]))))),
      maxNote,
      adjusts.length ? h('p', { class: 'muted small' }, `${adjusts.map((c) => c.name).join(', ')}: ±1 adjustment, no share.`) : null,
      h('div', { class: 'share-foot' }, sumLine),
      h('div', { class: 'row-buttons' },
        h('button', { type: 'button', onclick: () => { byMax = false; fill(entry === 'pct' ? sharesOf(items.map(() => 1)) : items.map(() => 1)); update(); } }, 'Equal'),
        maxButton,
        h('span', { class: 'grow' }),
        h('button', { type: 'button', onclick: close }, 'Cancel'),
        saveButton)));
  fill(sharesOf(items.map(weightOf)));
  update();
  requestAnimationFrame(() => { inputs[0].focus(); inputs[0].select(); });
}

// show: a filter on the students shown (the name search); the export is
// always of the whole class.
export function gradesTable(course, { show = null } = {}) {
  const { cats, subs, rows, days, byGrades } = computeGrades(course);
  const sorted = [...rows].sort((a, b) => m.byName(a.student, b.student));
  const shown = show ? sorted.filter((r) => show(r.student)) : sorted;
  const anyAdjust = cats.some((c) => adjustOf(c));
  const folded = foldedCats();
  const foldable = cats.filter((c) => c.kind !== 'participation' && subs.get(c.id).length);
  // The submissions shown: none for participation or a folded category.
  const shownSubs = (c) => (c.kind === 'participation' || folded.has(c.id) ? [] : subs.get(c.id));
  const columns = 3 + (anyAdjust ? 1 : 0) + cats.reduce((a, c) => a + 1 + shownSubs(c).length, 0);
  const weights = cats.map(catWeight);
  const wsum = weights.reduce((a, b) => a + b, 0);
  const mode = showMode();
  const overrides = columnModes();
  const partKey = `c-${partId(course.id)}`;
  const modesOf = (key) => (key === partKey ? PART_MODES : SHOW_MODES);
  const modeOf = (key) => (modesOf(key).some(([k]) => k === overrides[key]) ? overrides[key] : mode);
  const countsIn = (key) => modeOf(key) === 'counts' || modeOf(key) === 'countsScore';
  const scoreToo = (key) => modeOf(key) === 'countsScore';
  const ptsIn = (key) => modeOf(key) === 'points' || modeOf(key) === 'both';
  const pctIn = (key) => modeOf(key) === 'pct' || modeOf(key) === 'both';
  const sym = m.symbols();
  const anyPts = cats.some((c) => ptsIn(`c-${c.id}`) || shownSubs(c).some((s) => ptsIn(`s-${s.id}`)));
  // The column's display, clicked through % → pts → pts + %. Back at the
  // default of "Show", the column simply follows it again.
  const modeChip = (key) => {
    const cur = modeOf(key);
    const list = modesOf(key);
    const i = list.findIndex(([k]) => k === cur);
    const [next, nextLabel] = list[(i + 1) % list.length];
    return h('button', {
      type: 'button', class: `mode-chip${key in overrides ? ' own' : ''}`,
      title: `Shown: ${list[i][1]} — click for ${nextLabel}`, 'aria-label': `Show this column as ${nextLabel}`,
      onclick: (e) => {
        e.stopPropagation();
        const o = { ...columnModes() };
        if (next === mode) delete o[key]; else o[key] = next;
        prefs.set('gradesShowCols', o);
        hooks.render();
      },
    }, CHIP[cur]);
  };
  // A share in the head: clicked, all shares of that level open together.
  const shareButton = (pct, label, categoryId) => h('button', {
    type: 'button', class: 'share', title: `${label}: click to change the shares`,
    onclick: (e) => { e.stopPropagation(); openSharesDialog(course, categoryId); },
  }, pct == null ? '– %' : `${fmt(pct, 0)} %`);
  const catShare = (c, i) => (adjustOf(c)
    ? h('span', { class: 'share', title: `${c.name}: not in the average — one grade better from ${fmt(adjustOf(c).up, 2)} %, one worse below ${fmt(adjustOf(c).down, 2)} %` }, '±1')
    : shareButton(wsum ? (100 * weights[i]) / wsum : null, c.name, null));
  const subShare = (c, s) => {
    const total = subs.get(c.id).reduce((a, x) => a + subWeight(x), 0);
    return shareButton(total ? (100 * subWeight(s)) / total : null, s.name, c.id);
  };
  // pts: {got, max} or null; pct: number or null
  const countsCell = (n, cls = '') => h('td', { class: `num counts ${cls}` }, n == null ? '–' : [
    h('span', { class: 'plus', title: `${n.plus} × ${sym.plus}` }, `${sym.plus}${n.plus}`),
    h('span', { class: 'star', title: `${n.star} × ${sym.star}` }, `${sym.star}${n.star}`),
    h('span', { class: 'minus', title: `${n.minus} × ${sym.minus}` }, `${sym.minus}${n.minus}`),
    h('span', { class: n.absent ? 'away' : 'muted', title: `Absent on ${n.absent} of ${days} days with records` }, `A${n.absent}`),
  ]);
  const cell = (key, pts, pct, cls = '') => {
    const showPts = ptsIn(key);
    const showPct = pctIn(key);
    if (!showPts) return h('td', { class: `num ${cls}` }, pct == null ? '–' : fmt(pct, 0));
    if (pts == null || pts.got == null) return h('td', { class: `num ${cls}` }, '–');
    return h('td', { class: `num ${cls}` }, h('span', { class: 'pts' }, `${fmt(pts.got, 2)} / ${fmt(pts.max, 2)}`),
      showPct && pct != null ? h('span', { class: 'muted small pct' }, ` ${fmt(pct, 0)} %`) : null);
  };

  // A category's total: as chosen (%, points, counts) — participation by
  // thresholds as its net count and grade; with grades averaged, each weighted
  // category also shows its grade; an adjustment its ±1.
  const shiftLabel = (v) => (v < 0 ? '▲ better' : v > 0 ? '▼ worse' : '±0');
  const catCell = (c, r) => {
    const key = `c-${c.id}`;
    if (countsIn(key)) {
      const td = countsCell(r.marks, 'cat-total');
      if (scoreToo(key)) {
        td.append(byGrades
          ? h('span', { class: 'score' }, r.net == null ? '–' : [`${r.net > 0 ? '+' : r.net < 0 ? '−' : ''}${Math.abs(r.net)}`, h('span', { class: `small grade-of grade-${r.perCatGrade[c.id]}` }, ` → ${r.perCatGrade[c.id]}`)])
          : h('span', { class: 'score' }, r.perCat[c.id] == null ? '–' : `${fmt(r.perCat[c.id], 0)} %`));
      }
      return td;
    }
    if (c.kind === 'participation' && byGrades) {
      return h('td', { class: 'num cat-total', title: `${sym.plus} + ${sym.star} − ${sym.minus} over the course, and the grade it gives` },
        r.net == null ? '–' : [h('span', `${r.net > 0 ? '+' : r.net < 0 ? '−' : ''}${Math.abs(r.net)}`), h('span', { class: `small grade-of grade-${r.perCatGrade[c.id]}` }, ` → ${r.perCatGrade[c.id]}`)]);
    }
    const td = cell(key, r.perCatPts[c.id], r.perCat[c.id], 'cat-total');
    if (adjustOf(c) && r.shifts[c.id] != null) td.append(h('span', { class: `small shift shift-${r.shifts[c.id]}` }, ` ${shiftLabel(r.shifts[c.id])}`));
    else if (byGrades && !adjustOf(c) && r.perCatGrade[c.id] != null) td.append(h('span', { class: `small grade-of grade-${r.perCatGrade[c.id]}` }, ` → ${r.perCatGrade[c.id]}`));
    return td;
  };

  const exportCsv = () => {
    const head = ['Surname', 'First name'];
    for (const c of cats) {
      if (c.kind !== 'participation') {
        for (const s of shownSubs(c)) {
          if (ptsIn(`s-${s.id}`)) head.push(`${c.name}: ${s.name} points (max ${fmt(num(s.maxPoints), 2)})`);
          if (pctIn(`s-${s.id}`)) head.push(`${c.name}: ${s.name} %`);
        }
      }
      if (countsIn(`c-${c.id}`)) head.push(`${c.name} Plus`, `${c.name} Star`, `${c.name} Minus`, `${c.name} absent (of ${days} days with records)`);
      if (scoreToo(`c-${c.id}`) && !byGrades) head.push(`${c.name} %`);
      if (c.kind === 'participation' && byGrades) { head.push(`${c.name} net`, `${c.name} grade`); continue; }
      if (ptsIn(`c-${c.id}`)) head.push(...(c.kind === 'participation' ? [`${c.name} positive`, `${c.name} marks`] : [`${c.name} points`, `${c.name} max points`]));
      if (pctIn(`c-${c.id}`)) head.push(`${c.name} %`);
      if (adjustOf(c)) head.push(`${c.name} adjustment`);
      else if (byGrades) head.push(`${c.name} grade`);
    }
    head.push(byGrades ? 'Average grade' : 'Final %');
    if (anyAdjust) head.push('Grade before adjustment');
    const anyFail = cats.some(failsAll);
    if (anyFail) head.push('5 because of');
    head.push('Grade');
    const out = [head];
    for (const r of sorted) {
      const line = [r.student.lastName, r.student.firstName];
      for (const c of cats) {
        if (c.kind !== 'participation') {
          for (const s of shownSubs(c)) {
            const flag = r.absent.has(s.id) ? 'absent' : r.missing.has(s.id) ? 'missing' : null;
            if (ptsIn(`s-${s.id}`)) line.push(flag ?? (r.perSubPts[s.id] == null ? '' : r.perSubPts[s.id]));
            if (pctIn(`s-${s.id}`)) line.push(flag ?? (r.perSub[s.id] == null ? '' : r.perSub[s.id].toFixed(1)));
          }
        }
        if (countsIn(`c-${c.id}`)) { const n = r.marks; line.push(n.plus, n.star, n.minus, n.absent); }
        if (scoreToo(`c-${c.id}`) && !byGrades) line.push(r.perCat[c.id] == null ? '' : r.perCat[c.id].toFixed(1));
        if (c.kind === 'participation' && byGrades) { line.push(r.net ?? '', r.perCatGrade[c.id] ?? ''); continue; }
        if (ptsIn(`c-${c.id}`)) { const t = r.perCatPts[c.id]; line.push(t ? t.got : '', t ? t.max : ''); }
        if (pctIn(`c-${c.id}`)) line.push(r.perCat[c.id] == null ? '' : r.perCat[c.id].toFixed(1));
        if (adjustOf(c)) line.push(r.shifts[c.id] == null ? '' : r.shifts[c.id] < 0 ? 'better' : r.shifts[c.id] > 0 ? 'worse' : '0');
        else if (byGrades) line.push(r.perCatGrade[c.id] ?? '');
      }
      line.push(byGrades ? (r.avgGrade == null ? '' : r.avgGrade.toFixed(2)) : (r.final == null ? '' : r.final.toFixed(1)));
      if (anyAdjust) line.push(r.base ?? '');
      if (anyFail) line.push(cats.filter((c) => r.failedIn.includes(c.id)).map((c) => c.name).join(', '));
      line.push(r.grade ?? '');
      out.push(line);
    }
    const cls = db.get('classes', course.classId);
    m.download(`${`${cls?.name || ''}-${course.name}`.replace(/[^\p{L}\p{N}-]+/gu, '_')}-grades.csv`, m.csv(out));
  };

  const foldButton = (c) => {
    const n = subs.get(c.id).length;
    if (c.kind === 'participation' || !n) return null;
    const isFolded = folded.has(c.id);
    return h('button', {
      type: 'button', class: 'fold', 'aria-expanded': String(!isFolded),
      title: isFolded ? `Show the ${n} ${n === 1 ? 'submission' : 'submissions'} of ${c.name}` : `Fold ${c.name} to its total`,
      'aria-label': isFolded ? `Unfold ${c.name}` : `Fold ${c.name}`,
      onclick: (e) => { e.stopPropagation(); const next = foldedCats(); if (isFolded) next.delete(c.id); else next.add(c.id); setFolded(next); },
    }, isFolded ? `▸ ${n}` : '▾');
  };
  // "5 → 5": a 5 in this category makes the final grade a 5 (not for an adjustment).
  const failToggle = (c) => (adjustOf(c) ? null : h('button', {
    type: 'button', class: `fail-chip${c.failsAll ? ' on' : ''}`, 'aria-pressed': String(!!c.failsAll),
    'aria-label': `A 5 in ${c.name} makes the final grade a 5`,
    title: c.failsAll ? `On: a 5 in ${c.name} makes the final grade a 5 — click to switch off` : `Click so that a 5 in ${c.name} makes the final grade a 5`,
    onclick: (e) => { e.stopPropagation(); setFailsAll(course, c, !c.failsAll); },
  }, '5 → 5'));
  const catHead = (c, i) => h('th', { colSpan: shownSubs(c).length + 1, class: `cat-head${folded.has(c.id) ? ' folded' : ''}`, title: `Weight ${fmt(weights[i], 2)}` },
    foldButton(c), c.name, ' · ', catShare(c, i), ' ', failToggle(c));
  const subHead = (c, s) => h('th', { class: 'num sub-head', title: `${s.name} — max ${fmt(num(s.maxPoints), 2)}, weight ${fmt(subWeight(s), 2)}${hasOwnWeight(s) ? '' : ' (by max points)'}` },
    h('div', { class: 'sub-name' }, s.name),
    h('div', { class: 'small' }, ptsIn(`s-${s.id}`) ? h('span', { class: 'muted' }, `max ${fmt(num(s.maxPoints), 2)} · `) : null, subShare(c, s)),
    h('div', modeChip(`s-${s.id}`)));
  // What a category's total column holds, in words — its head, and its name in the export.
  const totalLabel = (c) => {
    const key = `c-${c.id}`;
    const score = c.kind === 'participation' && byGrades ? `${sym.plus}+${sym.star}−${sym.minus} → grade` : `% (${sym.plus}${sym.star}/all)`;
    if (countsIn(key)) return `${sym.plus} ${sym.star} ${sym.minus} A${scoreToo(key) ? ` · ${score}` : ''}`;
    if (c.kind === 'participation') return byGrades ? score : ptsIn(key) ? `${sym.plus}${sym.star} / all` : score;
    return (ptsIn(key) ? 'Σ' : 'Σ %') + (adjustOf(c) ? ' · ±1' : byGrades ? ' → grade' : '');
  };
  const totalHead = (c) => h('th', { class: 'num cat-total' },
    h('div', totalLabel(c)),
    countsIn(`c-${c.id}`) ? h('div', { class: 'muted small', title: 'Days with at least one mark, comment or absence' }, `${days} ${days === 1 ? 'day' : 'days'} recorded`) : null,
    h('div', modeChip(`c-${c.id}`)));

  // The table as it is shown — the columns shown (a folded category as its
  // total), the students shown (the search) — with one value per column: a
  // cell that shows several numbers (● ★ ✕ A and score, a % and its grade)
  // becomes several columns. Values rounded as on screen, decimal comma; the
  // grade a plain number (no "!").
  const exportShown = () => {
    const dec = (v, d) => (v == null ? '' : fmt(v, d).replace('.', ','));
    const flag = (r, sid) => (r.absent.has(sid) ? 'A' : r.missing.has(sid) ? 'M' : null);
    const shiftWord = (v) => (v == null ? '' : v < 0 ? 'better' : v > 0 ? 'worse' : '0');
    const cols = [['Surname', (r) => r.student.lastName], ['First name', (r) => r.student.firstName]];
    for (const c of cats) {
      for (const sub of shownSubs(c)) {
        const k = `s-${sub.id}`;
        if (ptsIn(k)) cols.push([`${c.name}: ${sub.name} points (max ${fmt(num(sub.maxPoints), 2)})`, (r) => flag(r, sub.id) ?? dec(r.perSubPts[sub.id], 2)]);
        if (pctIn(k)) cols.push([`${c.name}: ${sub.name} %`, (r) => flag(r, sub.id) ?? dec(r.perSub[sub.id], 0)]);
      }
      const k = `c-${c.id}`;
      if (c.kind === 'participation') {
        if (countsIn(k)) {
          cols.push([`${c.name} ${sym.plus} plus`, (r) => r.marks.plus], [`${c.name} ${sym.star} star`, (r) => r.marks.star],
            [`${c.name} ${sym.minus} minus`, (r) => r.marks.minus], [`${c.name} days absent`, (r) => r.marks.absent]);
        }
        if (byGrades && (!countsIn(k) || scoreToo(k))) {
          cols.push([`${c.name} sum (${sym.plus}+${sym.star}−${sym.minus})`, (r) => r.net ?? ''], [`${c.name} grade`, (r) => r.perCatGrade[c.id] ?? '']);
        } else if (!byGrades && (!countsIn(k) || scoreToo(k))) {
          if (ptsIn(k) && !countsIn(k)) cols.push([`${c.name} positive`, (r) => r.perCatPts[c.id]?.got ?? ''], [`${c.name} marks`, (r) => r.perCatPts[c.id]?.max ?? '']);
          if (pctIn(k) || scoreToo(k)) cols.push([`${c.name} %`, (r) => dec(r.perCat[c.id], 0)]);
        }
        continue;
      }
      if (ptsIn(k)) cols.push([`${c.name} points`, (r) => dec(r.perCatPts[c.id]?.got, 2)], [`${c.name} max points`, (r) => dec(r.perCatPts[c.id]?.max, 2)]);
      if (pctIn(k)) cols.push([`${c.name} %`, (r) => dec(r.perCat[c.id], 0)]);
      if (adjustOf(c)) cols.push([`${c.name} adjustment`, (r) => shiftWord(r.shifts[c.id])]);
      else if (byGrades) cols.push([`${c.name} grade`, (r) => r.perCatGrade[c.id] ?? '']);
    }
    cols.push(byGrades ? ['Ø grade', (r) => dec(r.avgGrade, 2)] : ['Final %', (r) => dec(r.final, 1)]);
    if (anyAdjust) cols.push(['Adj.', (r) => (r.base == null ? '' : shiftWord(Math.sign(r.shift)))]);
    cols.push(['Grade', (r) => r.grade ?? '']);
    const out = [cols.map(([head]) => head), ...shown.map((r) => cols.map(([, val]) => val(r)))];
    const cls = db.get('classes', course.classId);
    m.download(`${`${cls?.name || ''}-${course.name}`.replace(/[^\p{L}\p{N}-]+/gu, '_')}-grades-table.csv`, m.csv(out));
  };

  const modeSelect = h('label', { class: 'size' }, 'Show', h('select', {
    // For all columns: what was set per column gives way.
    onchange: (e) => { prefs.set('gradesShow', e.target.value); prefs.set('gradesShowCols', {}); hooks.render(); },
  }, SHOW_MODES.map(([k, label]) => h('option', { value: k, selected: k === mode }, label))));
  const ownCols = cats.flatMap((c) => [`c-${c.id}`, ...(c.kind === 'participation' ? [] : subs.get(c.id).map((s) => `s-${s.id}`))])
    .filter((k) => k in overrides).length;
  const resetCols = ownCols ? h('button', {
    class: 'mini ghost', title: 'Show every column as chosen in “Show”',
    onclick: () => {
      const o = { ...columnModes() };
      for (const c of cats) { delete o[`c-${c.id}`]; if (c.kind !== 'participation') for (const s of subs.get(c.id)) delete o[`s-${s.id}`]; }
      prefs.set('gradesShowCols', o);
      hooks.render();
    },
  }, `${ownCols} ${ownCols === 1 ? 'column' : 'columns'} set apart — reset`) : null;

  return [
    h('div', { class: 'toolbar' }, modeSelect, resetCols,
      foldable.length ? h('span', { class: 'row-buttons tight' },
        foldable.some((c) => !folded.has(c.id)) ? h('button', { class: 'mini ghost', title: 'Every category only as its total', onclick: () => setFolded(new Set([...folded, ...foldable.map((c) => c.id)])) }, 'Fold all') : null,
        foldable.some((c) => folded.has(c.id)) ? h('button', { class: 'mini ghost', title: 'Every submission as a column again', onclick: () => setFolded(new Set()) }, 'Unfold all') : null) : null),
    thresholdControls(course, { compact: true }),
    h('div', { class: 'table-wrap' }, h('table', { class: 'summary grades-table' },
      h('thead',
        h('tr',
          h('th', { rowSpan: 2 }, 'Student'),
          cats.map(catHead),
          h('th', { rowSpan: 2, class: 'num final', title: byGrades ? 'Weighted average of the categories’ grades' : null }, byGrades ? 'Ø grade' : 'Final %'),
          anyAdjust ? h('th', { rowSpan: 2, class: 'num final', title: 'The ±1 adjustments together' }, 'Adj.') : null,
          h('th', { rowSpan: 2, class: 'num final' }, 'Grade')),
        h('tr',
          cats.map((c) => [
            ...shownSubs(c).map((s) => subHead(c, s)),
            totalHead(c),
          ]))),
      h('tbody', !shown.length ? h('tr', h('td', { colSpan: columns, class: 'muted' }, 'No student matches the search.')) : shown.map((r) => h('tr', { dataset: { sid: r.student.id } },
        h('td', r.student.lastName, ' ', h('span', { class: 'muted' }, r.student.firstName)),
        cats.map((c) => [
          ...(shownSubs(c).map((s) => (r.absent.has(s.id)
            ? h('td', { class: 'num away', title: 'Absent — does not count' }, 'A')
            : r.missing.has(s.id) ? h('td', { class: 'num missing', title: 'Missing: no points in the imported file — does not count' }, 'M')
              : cell(`s-${s.id}`, r.perSubPts[s.id] == null ? null : { got: r.perSubPts[s.id], max: num(s.maxPoints) }, r.perSub[s.id])))),
          catCell(c, r),
        ]),
        h('td', { class: 'num final' }, byGrades
          ? (r.avgGrade == null ? '–' : h('strong', r.avgGrade.toFixed(2)))
          : (r.final == null ? '–' : h('strong', fmt(r.final, 1)))),
        anyAdjust ? h('td', { class: `num final shift shift-${Math.sign(r.shift)}`, title: r.base == null ? null : `${r.base} before the adjustments` },
          r.base == null || !r.shift ? '·' : shiftLabel(r.shift) + (Math.abs(r.shift) > 1 ? ` ×${Math.abs(r.shift)}` : '')) : null,
        h('td', { class: `num final grade grade-${r.grade ?? 'none'}${r.failedIn.length ? ' failed' : ''}`,
          title: r.failedIn.length
            ? `A 5 in ${cats.filter((c) => r.failedIn.includes(c.id)).map((c) => c.name).join(' and ')} — a 5 overall${r.adjusted != null && r.adjusted !== 5 ? ` (otherwise ${r.adjusted})` : ''}`
            : r.base != null && r.base !== r.grade ? `${r.base} before the adjustments` : null },
        r.grade ?? '–', r.failedIn.length ? h('span', { class: 'small' }, ' !') : null)))))),
    h('p', { class: 'hint' }, 'Percentages over the whole course. A = absent, M = missing (no points in the imported file). A submission without points — absent, missing or not graded — does not count; a category without any result is left out of that student’s final grade.',
      byGrades ? ` Participation is graded by its thresholds on ${sym.plus} + ${sym.star} − ${sym.minus}; each weighted category’s % gives a grade on the scale (→); Ø grade is their weighted average, x.5 to the worse grade (4.5 → 5).` : '',
      ' 5 → 5 in a category’s head: a 5 there makes the final grade a 5, whatever the average (highlighted when on).',
      cats.some(failsAll) ? ` Now on for ${cats.filter(failsAll).map((c) => c.name).join(' and ')}; such a grade is marked !.` : '',
      anyAdjust ? ' ±1: a category not in the average that makes the grade one better (▲) or one worse (▼), set in the Grades tab.' : '',
      ' ▾ in a category’s head folds it to its total (▸ shows its submissions again) — remembered on this device; the CSV export leaves folded submissions out too.',
      ' The chip under a column head switches that column between %, points and both — participation also to its counts of marks and days absent.',
      anyPts ? ' Σ: the points of the graded submissions, of their max points — the category % weighs them by the submission weights.' : '',
      ' Click a share in the head to change the shares of that level together — the categories’ shares of the final grade, or the submissions’ within their category (By max points: a 50-point exam counts five times a 10-point quiz); 0 % leaves one out. Submissions and the scale: the Grades tab of the course.'),
    h('div', { class: 'row-buttons' },
      link(`/course/${course.id}/grades`, 'Categories, weights and points →'),
      h('button', { onclick: exportCsv, title: 'One value per column: points and % apart, the counts of marks apart — of every student' }, 'Export grades (CSV)'),
      h('button', { onclick: exportShown, title: 'The table as it is shown now — these columns, these students — one value per column' }, 'Export table as shown (CSV)'),
      overviewButton(course)),
  ];
}
