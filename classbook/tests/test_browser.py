"""The browser half, in a real browser: the app served by the real server,
driven through headless Chromium (Playwright). Skipped where Chromium is not
installed (`pixi run postinstall`).

Covers what only exists in JavaScript: the sync loop, the teaching hours as the
browser computes them (which must equal app/planning.py), the CSV import and
its name matching, the grade computation, and the size check of a restore.
"""
import socket
import threading
import time

import pytest

pytest.importorskip("playwright.sync_api")
import uvicorn  # noqa: E402
from playwright.sync_api import sync_playwright  # noqa: E402

from app import planning  # noqa: E402
from app.main import create_app  # noqa: E402


@pytest.fixture(scope="module")
def server(tmp_path_factory):
    app = create_app(tmp_path_factory.mktemp("data"))
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    sock.close()
    srv = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=port, log_level="warning"))
    thread = threading.Thread(target=srv.run, daemon=True)
    thread.start()
    for _ in range(100):
        if srv.started:
            break
        time.sleep(0.05)
    yield f"http://127.0.0.1:{port}", app
    srv.should_exit = True
    thread.join(5)
    app.state.store.close()


@pytest.fixture(scope="module")
def browser():
    with sync_playwright() as p:
        try:
            b = p.chromium.launch()
        except Exception as exc:   # no Chromium installed
            pytest.skip(f"Chromium not available: {exc}")
        yield b
        b.close()


def open_app(browser, url):
    """A device of its own: a fresh browser context, the app started and paired."""
    ctx = browser.new_context()
    page = ctx.new_page()
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.goto(url)
    page.wait_for_function("window.__classbookStarted === true", timeout=15000)
    page.wait_for_function("(async () => { const db = await import('/js/db.js'); return !!(await db.getMeta('code')); })()", timeout=15000)
    return ctx, page, errors


def test_teaching_hours_match_the_server(server, browser):
    url, app = server
    ctx, page, errors = open_app(browser, url)
    course_id = page.evaluate("""async () => {
      const db = await import('/js/db.js');
      const classId = await db.put('classes', { name: 'H', rows: 1, cols: 1 });
      const yearId = await db.put('years', { name: 'Y', start: '2026-09-01', end: '2026-10-31' });
      await db.write([
        { tbl: 'holidays', data: { yearId, label: 'off', start: '2026-09-15', end: '2026-09-17' } },
        { tbl: 'holidays', data: { yearId, label: 'broken', start: 'x' } },              // must be ignored, not crash
      ]);
      const courseId = await db.put('courses', { classId, yearId, name: 'C', slots: [
        { weekday: 3, hours: '1.5', start: '' },                                           // fractional: 2 hours
        { weekday: 1, hours: 2, start: '08:00' }, { weekday: 1, hours: 1, start: '07:00' } ] });
      await db.write([
        { tbl: 'cancellations', data: { courseId, date: '2026-09-24', reason: 'trip' } },
        { tbl: 'extras', data: { courseId, date: '2026-09-08', hours: 2, start: '13:00', reason: 'lab' } },   // on a teaching day
        { tbl: 'extras', data: { courseId, date: '2026-09-19', hours: 1, start: '10:00', reason: 'a' } },
        { tbl: 'extras', data: { courseId, date: '2026-09-19', hours: 1, start: '09:00', reason: 'b' } },
      ]);
      await db.sync();
      return courseId;
    }""")
    js = page.evaluate("""async (id) => { const db = await import('/js/db.js'); const p = await import('/js/plan.js');
      return p.units(db.get('courses', id)).map(u => [u.date, u.hour, u.source, u.start]); }""", course_id)
    py = [[u.date.isoformat(), u.hour_in_day, u.source, u.start_time] for u in planning.load(app.state.store, course_id).units]
    assert js == py
    assert len({(d, h) for d, h, _, _ in js}) == len(js)                 # every hour its own key
    assert ["2026-09-08", 4, "extra", "13:00"] in js                       # after the 3 regular hours that day
    assert not errors
    ctx.close()


def test_csv_parsing_and_name_matching(server, browser):
    url, _ = server
    ctx, page, errors = open_app(browser, url)
    r = page.evaluate("""async () => {
      const g = await import('/js/grades.js');
      const out = {};
      out.sep = g.parseCsv('sep=;\\nVorname;Nachname;"Test, 1"\\nA;B;3,5\\n');
      out.quotesInside = g.parseCsv('Name,Note\\nO"Muster,5\\nX,6\\n').rows;
      out.points = ['9.5', '9,5', '-', '', '0x10', '1e3', ' 7 '].map(v => { const n = g.parsePoints(v); return Number.isNaN(n) ? 'NaN' : n; });
      const m = (a, f) => { const r = g.matchNames([{ id: 's', firstName: a[0], lastName: a[1] }], [{ firstName: f[0], lastName: f[1] }]);
        return r.matches.length ? (r.matches[0].sure ? 'exact' : 'check') : 'none'; };
      out.cases = [m(['Jörg', 'Müsterle'], ['Joerg', 'Muesterle']), m(['Erika', 'Testmaß'], ['Erika', 'Testmass']),
                   m(['Max', 'Beispil'], ['Max', 'Beispiel']), m(['Berta', 'Probe'], ['Probe', 'Berta']),
                   m(['Anna', 'Al Muster'], ['Anna', 'Al Probe']), m(['Tom', 'Tester'], ['Tim', 'Taster'])];
      const d = g.matchNames([{ id: 'a', firstName: 'Max', lastName: 'Muster' }, { id: 'b', firstName: 'Max', lastName: 'Muster' }],
                             [{ firstName: 'Max', lastName: 'Muster' }, { firstName: 'Max', lastName: 'Muster' }]);
      out.duplicates = { names: d.duplicates, anySure: d.matches.some(x => x.sure) };
      return out;
    }""")
    assert r["sep"]["delim"] == ";" and r["sep"]["header"] == ["Vorname", "Nachname", "Test, 1"] and r["sep"]["rows"] == [["A", "B", "3,5"]]
    assert r["quotesInside"] == [['O"Muster', "5"], ["X", "6"]]            # a quote inside a field does not swallow the file
    assert r["points"] == [9.5, 9.5, None, None, "NaN", "NaN", 7]
    assert r["cases"] == ["exact", "exact", "check", "check", "none", "none"]
    assert r["duplicates"]["names"] == ["max muster"] and r["duplicates"]["anySure"] is False
    assert not errors
    ctx.close()


def test_tab_separated_with_lines_above_the_header(server, browser):
    # As Moodle's attendance export: tabs, "Kurs"/"Gruppe" lines and an empty
    # line before the header, points as "12,5 / 14" and per date "G (5,5/7)".
    text = "\n".join([
        "Kurs\tKURS_1", "Gruppe\t2X", "",
        "Nachname\tVorname\tGruppen\tTeilnehmer-ID\t1. Okt.. 2026 10:45 2X\t\tV\tA\tPunkte\tProzentsatz",
        "MUSTER\tErika\t2X, Team_A\t1007\tG (5,5/7)\tbonus\t1\t0\t12,5 / 14\t89,3",
        "PROBE\tMax\t2X\t1689\tA (0/7)\t\t0\t1\t7 / 14\t50,0",
        "",
    ])
    url, _ = server
    ctx, page, errors = open_app(browser, url)
    r = page.evaluate("""async (t) => { const g = await import('/js/grades.js');
      const p = g.parseCsv(t);
      const col = (name) => p.header.indexOf(name);
      return { delim: p.delim, header: p.header.slice(0, 2), n: p.rows.length, names: g.guessNameColumns(p.header),
        points: p.rows.map(r => g.parsePoints(r[col('Punkte')])), max: p.rows.map(r => g.maxOfPoints(r[col('Punkte')])),
        day: p.rows.map(r => g.parsePoints(r[4])), dayMax: g.maxOfPoints(p.rows[0][4]),
        pct: p.rows.map(r => g.parsePoints(r[col('Prozentsatz')])),
        plain: [g.maxOfPoints('9,5'), ...['bonus', '1 / 2 / 3'].map(v => Number.isNaN(g.parsePoints(v)) ? 'NaN' : g.parsePoints(v))] }; }""", text)
    assert r["delim"] == "\t" and r["header"] == ["Nachname", "Vorname"] and r["n"] == 2
    assert r["names"] == {"first": 1, "last": 0}
    assert r["points"] == [12.5, 7] and r["max"] == [14, 14]
    assert r["day"] == [5.5, 0] and r["dayMax"] == 7
    assert r["pct"] == [89.3, 50]
    assert r["plain"] == [None, "NaN", "NaN"]   # a plain number has no max; text stays an error
    assert not errors
    ctx.close()


def test_grades_follow_the_rounded_percentage(server, browser):
    url, _ = server
    ctx, page, errors = open_app(browser, url)
    r = page.evaluate("""async () => {
      const db = await import('/js/db.js'); const g = await import('/js/grades.js');
      const classId = await db.put('classes', { name: 'G', rows: 1, cols: 2 });
      const [a, b] = await db.write([{ tbl: 'students', data: { classId, firstName: 'A', lastName: 'A', photo: null, seat: null } },
                                     { tbl: 'students', data: { classId, firstName: 'B', lastName: 'B', photo: null, seat: null } }]);
      const courseId = await db.put('courses', { classId, name: 'C', slots: [] });
      await g.setWeight(db.get('courses', courseId), g.categories(db.get('courses', courseId))[0], 0);   // participation out
      const catId = await db.put('categories', { courseId, name: 'Exams', weight: 1, position: 1 });
      const subId = await db.put('submissions', { courseId, categoryId: catId, name: 'T', maxPoints: 10000, date: '', position: 1 });
      const sub = db.get('submissions', subId);
      await g.setScore(sub, a, 8746);   // 87.46 % — shown as 87.5, so grade 1
      await g.setScore(sub, b, 4999);   // 49.99 % — shown as 50, so grade 4
      return g.computeGrades(db.get('courses', courseId)).rows.map(r => [r.student.firstName, r.final, r.grade]);
    }""")
    assert sorted(r) == [["A", 87.5, 1], ["B", 50, 4]]
    assert not errors
    ctx.close()


def test_submission_weights(server, browser):
    url, _ = server
    ctx, page, errors = open_app(browser, url)
    r = page.evaluate("""async () => {
      const db = await import('/js/db.js'); const g = await import('/js/grades.js');
      const classId = await db.put('classes', { name: 'W', rows: 1, cols: 1 });
      const [a] = await db.write([{ tbl: 'students', data: { classId, firstName: 'A', lastName: 'A', photo: null, seat: null } }]);
      const courseId = await db.put('courses', { classId, name: 'C', slots: [] });
      const course = db.get('courses', courseId);
      await g.setWeight(course, g.categories(course)[0], 0);   // participation out
      const catId = await db.put('categories', { courseId, name: 'Tests', weight: 1, position: 1 });
      const t1 = db.get('submissions', await db.put('submissions', { courseId, categoryId: catId, name: 'T1', maxPoints: 10, date: '', position: 1 }));
      const t2 = db.get('submissions', await db.put('submissions', { courseId, categoryId: catId, name: 'T2', maxPoints: 40, date: '', position: 2 }));
      await g.setScore(t1, a, 10);   // 100 %
      await g.setScore(t2, a, 20);   //  50 %
      const row = () => g.computeGrades(course).rows[0];
      const out = { byMax: row().perCat[catId], pts: row().perCatPts[catId], subPts: row().perSubPts[t2.id] };
      await g.setSubWeight(t1, 1); await g.setSubWeight(db.get('submissions', t2.id), 1);
      out.equal = row().perCat[catId];
      await g.setSubWeight(db.get('submissions', t1.id), 0);
      out.zero = row().perCat[catId];
      await g.setSubWeight(db.get('submissions', t1.id), null); await g.setSubWeight(db.get('submissions', t2.id), null);
      out.back = row().perCat[catId];
      return out;
    }""")
    assert r["byMax"] == 60 and r["pts"] == {"got": 30, "max": 50} and r["subPts"] == 20   # default: Σ points / Σ max
    assert r["equal"] == 75                                                               # equal weights: mean of %
    assert r["zero"] == 50                                                                # weight 0 leaves T1 out
    assert r["back"] == 60                                                                # empty: by max points again
    assert not errors
    ctx.close()


def test_summary_grades_points_and_weights(server, browser):
    url, _ = server
    ctx, page, errors = open_app(browser, url)
    ids = page.evaluate("""async () => {
      const db = await import('/js/db.js'); const g = await import('/js/grades.js');
      const classId = await db.put('classes', { name: 'S', rows: 1, cols: 1 });
      const [a] = await db.write([{ tbl: 'students', data: { classId, firstName: 'A', lastName: 'A', photo: null, seat: null } }]);
      const courseId = await db.put('courses', { classId, name: 'C', slots: [] });
      const catId = await db.put('categories', { courseId, name: 'Tests', weight: 1, position: 1 });
      const t1 = db.get('submissions', await db.put('submissions', { courseId, categoryId: catId, name: 'T1', maxPoints: 10, date: '', position: 1 }));
      await g.setScore(t1, a, 7);
      return { courseId, catId, t1: t1.id };
    }""")
    page.goto(f"{url}/#/course/{ids['courseId']}/summary?tab=grades")
    page.wait_for_selector(".grades-table")
    # per column: the submission's chip goes % → pts while the rest stays %
    page.click(".sub-head .mode-chip")
    page.wait_for_selector(".sub-head .mode-chip.own:has-text('pts')")
    body = page.inner_text(".grades-table tbody")
    assert "7 / 10" in body and "70 %" not in body
    assert page.inner_text(".grades-table thead .cat-total >> nth=-1").strip().startswith("Σ %")
    page.wait_for_selector("text=1 column set apart")
    # "Show" for all columns: the column's own choice gives way
    page.select_option(".toolbar select", "both")
    page.wait_for_selector(".grades-table .pts")
    assert "7 / 10" in page.inner_text(".grades-table tbody")
    assert page.locator(".mode-chip.own").count() == 0
    # The shares of all categories, edited together: participation 1, Tests 1 → 50 % each.
    page.click(".cat-head:has-text('Tests') .share")
    dialog = page.get_by_role("dialog", name="Shares of the final grade")
    tests, part = dialog.get_by_label("Share of Tests in %"), dialog.get_by_label("Share of Participation in %")
    assert [tests.input_value(), part.input_value()] == ["50", "50"]
    tests.fill("75")                                                        # nothing else moves
    assert part.input_value() == "50"
    dialog.get_by_text("25 % too much").wait_for()
    assert dialog.get_by_role("button", name="Save").is_disabled()
    part.fill("25")
    dialog.get_by_text("✓").wait_for()
    dialog.get_by_role("button", name="Save").click()
    page.wait_for_selector(".cat-head:has-text('Tests') .share:has-text('75 %')")
    # Within the category: By max points goes back to no weights of their own.
    page.click(".sub-head .share")
    dialog = page.get_by_role("dialog", name="Shares within Tests")
    dialog.get_by_label("Share of T1 in %").fill("40")
    dialog.get_by_text("60 % left").wait_for()
    dialog.get_by_role("button", name="By max points").click()
    assert dialog.get_by_label("Share of T1 in %").input_value() == "100"
    dialog.get_by_role("button", name="Save").click()
    page.wait_for_selector("[role=dialog]", state="detached")
    got = page.evaluate("""async (ids) => { const db = await import('/js/db.js'); const g = await import('/js/grades.js');
      return [db.get('categories', ids.catId).weight, g.categories(db.get('courses', ids.courseId))[0].weight, db.get('submissions', ids.t1).weight ?? null]; }""", ids)
    assert got == [75, 25, None]
    # Escape (or Cancel) leaves everything as it was.
    page.click(".cat-head:has-text('Tests') .share")
    dialog = page.get_by_role("dialog", name="Shares of the final grade")
    dialog.get_by_role("button", name="Equal").click()
    assert dialog.get_by_label("Share of Tests in %").input_value() == "50"
    page.keyboard.press("Escape")
    page.wait_for_selector("[role=dialog]", state="detached")
    assert page.evaluate("async (id) => (await import('/js/db.js')).get('categories', id).weight", ids["catId"]) == 75
    # Weights instead of %: 3 and 1 → 75 / 25 %, saved as percentages.
    page.click(".cat-head:has-text('Tests') .share")
    dialog = page.get_by_role("dialog", name="Shares of the final grade")
    dialog.get_by_role("button", name="Weights").click()
    dialog.get_by_label("Weight of Participation").fill("1")
    dialog.get_by_label("Weight of Tests").fill("3")
    dialog.get_by_text("= 75 %").wait_for()
    dialog.get_by_role("button", name="Percent").click()                 # switching shows them as %
    assert dialog.get_by_label("Share of Tests in %").input_value() == "75"
    dialog.get_by_role("button", name="Weights").click()
    dialog.get_by_label("Weight of Tests").fill("1")
    dialog.get_by_label("Weight of Participation").fill("1")
    dialog.get_by_role("button", name="Save").click()
    page.wait_for_selector("[role=dialog]", state="detached")
    assert page.evaluate("async (id) => (await import('/js/db.js')).get('categories', id).weight", ids["catId"]) == 50
    # By max points shows that it is chosen, also when the shares do not move.
    page.evaluate("""async (ids) => { const db = await import('/js/db.js');
      await db.put('submissions', { courseId: ids.courseId, categoryId: ids.catId, name: 'T2', maxPoints: 30, date: '', position: 2, weight: 1 });
      await db.patch('submissions', ids.t1, { weight: 1 }); }""", ids)
    page.locator(".sub-head .share").first.click()
    dialog = page.get_by_role("dialog", name="Shares within Tests")
    by_max = dialog.get_by_role("button", name="By max points")
    assert by_max.get_attribute("aria-pressed") == "false"
    by_max.click()
    assert by_max.get_attribute("aria-pressed") == "true"
    dialog.get_by_text("each submission counts with its max points").wait_for()
    assert [dialog.get_by_label(f"Share of {n} in %").input_value() for n in ("T1", "T2")] == ["25", "75"]
    dialog.get_by_role("button", name="Save").click()
    page.wait_for_selector("[role=dialog]", state="detached")
    assert page.evaluate("""async (ids) => { const db = await import('/js/db.js');
      return db.all('submissions', (x) => x.categoryId === ids.catId).map((x) => x.weight ?? null); }""", ids) == [None, None]
    page.locator(".sub-head .share").first.click()                          # reopened: still marked as by max points
    dialog = page.get_by_role("dialog", name="Shares within Tests")
    assert dialog.get_by_role("button", name="By max points").get_attribute("aria-pressed") == "true"
    page.keyboard.press("Escape")
    # The Grades tab's Share column opens the same panel.
    page.goto(f"{url}/#/course/{ids['courseId']}/grades")
    page.locator("td button.share").first.click()
    page.get_by_role("dialog", name="Shares of the final grade").wait_for()
    assert not errors
    ctx.close()


def test_participation_counts_in_summary(server, browser):
    url, _ = server
    ctx, page, errors = open_app(browser, url)
    cid = page.evaluate("""async () => {
      const db = await import('/js/db.js');
      const classId = await db.put('classes', { name: 'P', rows: 1, cols: 2 });
      const [a, b] = await db.write([{ tbl: 'students', data: { classId, firstName: 'A', lastName: 'A', photo: null, seat: null } },
                                     { tbl: 'students', data: { classId, firstName: 'B', lastName: 'B', photo: null, seat: null } }]);
      const courseId = await db.put('courses', { classId, name: 'C', slots: [] });
      const at = Date.now();
      await db.write([
        { tbl: 'entries', data: { courseId, studentId: a, date: '2026-09-07', kind: 'plus', at } },
        { tbl: 'entries', data: { courseId, studentId: a, date: '2026-09-08', kind: 'plus', at: at + 1 } },
        { tbl: 'entries', data: { courseId, studentId: a, date: '2026-09-08', kind: 'star', at: at + 2 } },
        { tbl: 'entries', data: { courseId, studentId: a, date: '2026-09-09', kind: 'minus', at: at + 3 } },
        { tbl: 'absences', data: { courseId, studentId: b, date: '2026-09-07' } },
        { tbl: 'absences', data: { courseId, studentId: b, date: '2026-09-10' } },
      ]);
      return courseId; }""")
    page.goto(f"{url}/#/course/{cid}/summary?tab=grades")
    page.wait_for_selector(".grades-table")
    chip = page.locator(".grades-table thead .cat-total .mode-chip").first
    for _ in range(3):   # % → pts → pts + % → counts
        chip.click()
        chip = page.locator(".grades-table thead .cat-total .mode-chip").first
    page.wait_for_selector(".grades-table td.counts")
    assert "4 days recorded" in page.inner_text(".grades-table thead")
    cells = [c.inner_text().replace(" ", "") for c in page.locator(".grades-table tbody td.counts").all()]
    sym = page.evaluate("async () => (await import('/js/model.js')).symbols()")
    assert cells[0] == f"{sym['plus']}2{sym['star']}1{sym['minus']}1A0"
    assert cells[1] == f"{sym['plus']}0{sym['star']}0{sym['minus']}0A2"
    chip.click()   # counts + score: the counts stay, the % joins them
    page.wait_for_selector(".grades-table td.counts .score")
    chip = page.locator(".grades-table thead .cat-total .mode-chip").first
    chip.click()   # and round again to %
    page.wait_for_selector(".grades-table td.counts", state="detached")
    assert not errors
    ctx.close()


def test_summary_name_search(server, browser):
    url, _ = server
    ctx, page, errors = open_app(browser, url)
    cid = page.evaluate("""async () => {
      const db = await import('/js/db.js');
      const classId = await db.put('classes', { name: 'Find', rows: 1, cols: 3 });
      const [a, b, c] = await db.write([
        { tbl: 'students', data: { classId, firstName: 'Erika', lastName: 'Müller', photo: null, seat: null } },
        { tbl: 'students', data: { classId, firstName: 'Max', lastName: 'Muster', photo: null, seat: null } },
        { tbl: 'students', data: { classId, firstName: 'Anna', lastName: 'Probe', photo: null, seat: null } }]);
      const courseId = await db.put('courses', { classId, name: 'C', slots: [] });
      await db.write([a, b, c].map((s, i) => ({ tbl: 'entries', data: { courseId, studentId: s, date: '2026-09-07', kind: 'plus', at: Date.now() + i } })));
      return courseId; }""")
    names = lambda: [t.split()[-2] if t.startswith("▸") else t.split()[0] for t in page.locator("main table tbody tr td:first-child").all_inner_texts()]
    page.goto(f"{url}/#/course/{cid}/summary?tab=totals")
    page.wait_for_selector(".search-input")
    page.fill(".search-input", "MU")                     # case aside: Müller (accent aside) and Muster
    page.wait_for_selector("text=2 of 3 students")
    assert set(names()) == {"Müller", "Muster"}
    page.fill(".search-input", "mul eri")                # every word, in first or last name
    page.wait_for_selector("text=1 of 3 students")
    assert names() == ["Müller"]
    page.click("text=By date")                           # the search stays over the tabs
    page.wait_for_selector("table.matrix")
    assert page.input_value(".search-input") == "mul eri"
    assert page.locator("table.matrix tbody tr").count() == 1
    page.click("nav.tabs a[href='#']:has-text('Grades')")   # the summary's tab, not the course's
    page.wait_for_selector(".grades-table")
    assert page.locator(".grades-table tbody tr").count() == 1
    page.fill(".search-input", "nobody")
    page.wait_for_selector("text=No student matches the search.")
    page.press(".search-input", "Escape")                # Escape: all again
    page.wait_for_selector("text=0 of 3 students", state="detached")
    assert page.locator(".grades-table tbody tr").count() == 3
    assert not errors
    ctx.close()


def test_absent_does_not_count(server, browser):
    url, _ = server
    ctx, page, errors = open_app(browser, url)
    r = page.evaluate("""async () => {
      const db = await import('/js/db.js'); const g = await import('/js/grades.js');
      const classId = await db.put('classes', { name: 'Abs', rows: 1, cols: 2 });
      const [a] = await db.write([{ tbl: 'students', data: { classId, firstName: 'A', lastName: 'A', photo: null, seat: null } }]);
      const courseId = await db.put('courses', { classId, name: 'C', slots: [] });
      const course = db.get('courses', courseId);
      await g.setWeight(course, g.categories(course)[0], 0);   // participation out
      const catId = await db.put('categories', { courseId, name: 'Tests', weight: 1, position: 1 });
      const t1 = db.get('submissions', await db.put('submissions', { courseId, categoryId: catId, name: 'T1', maxPoints: 10, date: '', position: 1 }));
      const t2 = db.get('submissions', await db.put('submissions', { courseId, categoryId: catId, name: 'T2', maxPoints: 10, date: '', position: 2 }));
      await g.setScore(t1, a, 8);
      await g.setScore(t2, a, 2);
      await g.setAbsentFrom(t2, a, true);   // replaces the 2 points
      const row = g.computeGrades(course).rows[0];
      const out = { final: row.final, absent: [...row.absent], points: g.scoreOf(t2.id, a), flag: g.absentFrom(t2.id, a) };
      await g.setAbsentFrom(t2, a, false);
      out.after = [g.absentFrom(t2.id, a), g.scoreOf(t2.id, a), g.computeGrades(course).rows[0].final];
      out.ids = [t2.id];
      return out;
    }""")
    assert r["final"] == 80 and r["absent"] == r["ids"]               # only T1 counts
    assert r["points"] is None and r["flag"] is True
    assert r["after"] == [False, None, 80]                              # present again: not graded
    assert not errors
    ctx.close()


def test_two_devices_converge_and_sync_waits(server, browser):
    url, _ = server
    ctx_a, a, errs_a = open_app(browser, url)
    ctx_b, b, errs_b = open_app(browser, url)
    sid = a.evaluate("""async () => { const db = await import('/js/db.js');
      const classId = await db.put('classes', { name: 'Sync', rows: 1, cols: 1 });
      const id = await db.put('students', { classId, firstName: 'Old', lastName: 'Name', photo: null, seat: null });
      await db.sync();   // resolves only once the server has it
      return id; }""")
    b.evaluate("async () => { const db = await import('/js/db.js'); await db.sync(); }")
    assert b.evaluate("async (id) => (await import('/js/db.js')).get('students', id).firstName", sid) == "Old"
    # both edit; the later edit wins on both
    b.evaluate("async (id) => { const db = await import('/js/db.js'); await db.patch('students', id, { firstName: 'FromB' }); }", sid)
    a.wait_for_timeout(20)
    a.evaluate("async (id) => { const db = await import('/js/db.js'); await db.patch('students', id, { firstName: 'FromA' }); }", sid)
    for _ in range(2):
        b.evaluate("async () => { await (await import('/js/db.js')).sync(); }")
        a.evaluate("async () => { await (await import('/js/db.js')).sync(); }")
    names = [p.evaluate("async (id) => (await import('/js/db.js')).get('students', id).firstName", sid) for p in (a, b)]
    assert names == ["FromA", "FromA"]
    # one sync at a time: asked twice at once, it is the same run
    assert a.evaluate("async () => { const db = await import('/js/db.js'); const x = db.sync(); const y = db.sync(); const same = x === y; await x; return same; }")
    assert a.evaluate("async () => (await import('/js/db.js')).status.pending") == 0
    assert not errs_a and not errs_b
    ctx_a.close()
    ctx_b.close()


def test_restore_counts_bytes_like_the_server(server, browser):
    url, _ = server
    ctx, page, errors = open_app(browser, url)
    r = page.evaluate("""async () => { const m = await import('/js/model.js');
      const plan = m.planRestore({ students: [
        { id: 'big', firstName: 'ä'.repeat(400000), lastName: 'X' },     // 400 000 characters, 800 000 bytes
        { id: 'ok', firstName: 'Erika', lastName: 'Musterfrau' } ] });
      return { invalid: plan.invalid, add: plan.add.map(x => x.id) }; }""")
    assert r == {"invalid": 1, "add": ["ok"]}
    assert not errors
    ctx.close()


def test_csv_import_marks_missing_students_absent(server, browser, tmp_path):
    url, _ = server
    ctx, page, errors = open_app(browser, url)
    ids = page.evaluate("""async () => {
      const db = await import('/js/db.js');
      const classId = await db.put('classes', { name: 'Imp', rows: 1, cols: 2 });
      const [a, b, c] = await db.write([{ tbl: 'students', data: { classId, firstName: 'Anna', lastName: 'Apfel', photo: null, seat: null } },
                                        { tbl: 'students', data: { classId, firstName: 'Ben', lastName: 'Birne', photo: null, seat: null } },
                                        { tbl: 'students', data: { classId, firstName: 'Cleo', lastName: 'Kirsche', photo: null, seat: null } }]);
      const courseId = await db.put('courses', { classId, name: 'C', slots: [] });
      await db.put('categories', { courseId, name: 'Tests', weight: 1, position: 1 });
      return { courseId, a, b, c };
    }""")
    csv = tmp_path / "t.csv"
    csv.write_text("Vorname;Nachname;Test 1\nAnna;Apfel;7\nCleo;Kirsche;-\nOverall average;;3,5\n", encoding="utf-8")
    page.goto(f"{url}/#/course/{ids['courseId']}/grades")
    page.locator(".import-card input[type=file]").set_input_files(str(csv))
    page.locator(".import-card select").nth(2).select_option(label="Test 1 — 2 values")
    page.get_by_text("In the file, but not found in the class (1)").wait_for()
    dialogs = []
    page.once("dialog", lambda d: (dialogs.append(d.message), d.dismiss()))
    page.get_by_role("button", name="Ignore “Overall average”…").click()
    assert "Overall average" in dialogs[0]
    page.get_by_text("In the file, but not found in the class (1)").wait_for()   # dismissed: still blocked
    page.once("dialog", lambda d: d.accept())
    page.get_by_role("button", name="Ignore “Overall average”…").click()
    page.get_by_text("Ignored line of the file: Overall average.").wait_for()
    page.get_by_text("In the class, but not found in the file (1)").wait_for()
    page.get_by_role("button", name="Mark Ben Birne absent and continue").click()
    page.locator(".import-card input[type=number]").fill("10")
    page.get_by_role("button", name="Create the submission and import").click()
    page.wait_for_url("**/grades/*")
    r = page.evaluate("""async (ids) => {
      const db = await import('/js/db.js'); const g = await import('/js/grades.js');
      const sub = db.all('submissions', (s) => s.courseId === ids.courseId)[0];
      const st = (id) => [g.scoreOf(sub.id, id), g.absentFrom(sub.id, id), g.missingFrom(sub.id, id)];
      return [st(ids.a), st(ids.b), st(ids.c), g.computeGrades(db.get('courses', ids.courseId)).rows.map((r) => [r.student.firstName, r.final])];
    }""", ids)
    assert r[:3] == [[7, False, False], [None, True, False], [None, False, True]]   # points, absent, missing
    assert sorted(r[3]) == [["Anna", 70], ["Ben", None], ["Cleo", None]]           # neither counts
    assert page.locator(".points-table tr.absent").count() == 1
    assert page.locator(".points-table tr.missing").count() == 1
    assert not errors
    ctx.close()


def test_overview_export_is_raw_data(server, browser):
    url, _ = server
    ctx, page, errors = open_app(browser, url)
    rows = page.evaluate("""async () => {
      const db = await import('/js/db.js'); const g = await import('/js/grades.js');
      const classId = await db.put('classes', { name: 'Ov', rows: 1, cols: 3 });
      const [a, b, gone] = await db.write([
        { tbl: 'students', data: { classId, firstName: 'Erika', lastName: 'Musterfrau', photo: null, seat: null } },
        { tbl: 'students', data: { classId, firstName: 'Max', lastName: 'Mustermann', photo: null, seat: null } },
        { tbl: 'students', data: { classId, firstName: 'Berta', lastName: 'Beispiel', photo: null, seat: null, droppedOut: '2026-09-20' } },
      ]);
      const yearId = await db.put('years', { name: 'Y', start: '2026-09-07', end: '2026-09-20' });
      const courseId = await db.put('courses', { classId, yearId, name: 'C', slots: [{ weekday: 0, hours: 1, start: '08:00' }] });  // Mondays
      const at = Date.now();
      await db.write([
        { tbl: 'entries', data: { courseId, studentId: a, date: '2026-09-07', kind: 'plus', at } },
        { tbl: 'entries', data: { courseId, studentId: a, date: '2026-09-07', kind: 'plus', text: 'good answer', at: at + 1 } },
        { tbl: 'entries', data: { courseId, studentId: a, date: '2026-09-07', kind: 'minus', text: 'no homework', at: at + 2 } },
        { tbl: 'entries', data: { courseId, studentId: a, date: '2026-09-07', kind: 'comment', text: 'asked; good', at: at + 5 } },
        { tbl: 'entries', data: { courseId, studentId: a, date: '2026-09-07', kind: 'comment', text: '=later', at: at + 6 } },
        { tbl: 'entries', data: { courseId, studentId: b, date: '2026-09-09', kind: 'star', at: at + 3 } },   // not a planned day
        { tbl: 'entries', data: { courseId, studentId: gone, date: '2026-09-07', kind: 'plus', at: at + 4 } },
        { tbl: 'absences', data: { courseId, studentId: b, date: '2026-09-07' } },
      ]);
      const catId = await db.put('categories', { courseId, name: 'Tests', weight: 1, position: 1 });
      const t1 = db.get('submissions', await db.put('submissions', { courseId, categoryId: catId, name: 'T1', maxPoints: 10, date: '2026-09-14', position: 1 }));
      await g.setScore(t1, a, 7.5);
      await g.setAbsentFrom(t1, b, true);
      const course = db.get('courses', courseId);
      const all = { plus: true, star: true, minus: true, absent: true, reasons: true, comments: true, planned: true };
      return { all: g.overviewRows(course, all), defaults: g.overviewRows(course),
               chosen: g.overviewRows(course, { plus: false, minus: false, absent: true, reasons: false, comments: false, planned: false, submissions: [] }), courseId };
    }""")
    head, *body = rows["all"]
    s = ["Plus", "Star", "Minus"]
    dates = ["2026-09-07", "2026-09-09", "2026-09-14"]                     # Mondays planned + the marked Wednesday
    assert head == ["Surname", "First name"] + [f"{d} {x}" for d in dates for x in s + ["Absent", "Reasons", "Comments"]] + ["Tests: T1 (2026-09-14) [max 10]"]
    assert [r[:2] for r in body] == [["Musterfrau", "Erika"], ["Mustermann", "Max"]]   # dropped out: not listed
    assert body[0][2:] == [2, 0, 1, "", "Plus: good answer | no homework", "asked; good | =later", 0, 0, 0, "", "", "", "", "", "", "", "", "", "7,5"]
    assert body[1][2:] == [0, 0, 0, 1, "", "", 0, 1, 0, "", "", "", "", "", "", "", "", "", "absent"]   # planned, nothing yet: empty
    # By default: no Star and no Absent columns, everything else.
    assert rows["defaults"][0] == ["Surname", "First name"] + [f"{d} {x}" for d in dates for x in ("Plus", "Minus", "Reasons", "Comments")] + [head[-1]]
    assert rows["defaults"][1][2:] == [2, 1, "Plus: good answer | no homework", "asked; good | =later", 0, 0, "", "", "", "", "", "", "7,5"]
    # Only absences of recorded days, no grades.
    assert rows["chosen"][0] == ["Surname", "First name", "2026-09-07 Absent", "2026-09-09 Absent"]
    assert rows["chosen"][2][2:] == [1, ""]

    # The dialog: defaults ticked as above; unticking the only submission drops its column.
    page.goto(f"{url}/#/course/{rows['courseId']}/summary")
    page.get_by_role("button", name="Export overview (CSV)…").click()
    dialog = page.get_by_role("dialog", name="Export overview")
    assert [dialog.get_by_label(x).is_checked() for x in ("Plus", "Star", "Minus", "Absent", "Reasons", "Comments")] == [True, False, True, False, True, True]
    dialog.get_by_role("button", name="None").click()
    with page.expect_download() as dl:
        dialog.get_by_role("button", name="Export").click()
    text = open(dl.value.path(), encoding="utf-8-sig").read()
    assert text.splitlines()[0] == ";".join(rows["defaults"][0][:-1])
    assert page.get_by_role("dialog").count() == 0
    assert not errors
    ctx.close()


def test_reason_panel_for_every_mark(server, browser):
    url, _ = server
    ctx, page, errors = open_app(browser, url)
    ids = page.evaluate("""async () => {
      const db = await import('/js/db.js');
      const classId = await db.put('classes', { name: 'Why', rows: 1, cols: 1 });
      const [a] = await db.write([{ tbl: 'students', data: { classId, firstName: 'Erika', lastName: 'Muster', photo: null, seat: null } }]);
      const courseId = await db.put('courses', { classId, name: 'C', slots: [] });
      return { a, courseId }; }""")
    entries = lambda kind: page.evaluate(
        "async ([c, k]) => { const m = await import('/js/model.js'); return m.entries(c).filter((e) => e.kind === k).map((e) => e.text || ''); }",
        [ids["courseId"], kind])
    page.goto(f"{url}/#/course/{ids['courseId']}")
    tile = page.locator("button.seat.mark")
    # A plus opens the panel with the plus presets; a chip saves the reason.
    page.click(".modes button[title='Plus']")
    tile.click()
    panel = page.get_by_role("dialog", name="Reason for the plus")
    panel.get_by_role("button", name="Good answer").click()
    page.wait_for_function(f"(async () => (await import('/js/model.js')).entries('{ids['courseId']}').some((e) => e.text === 'Good answer'))()")
    assert entries("plus") == ["Good answer"]
    # A star: its own presets, and Undo in the panel takes it back.
    page.click(".modes button[title='Super-plus']")
    tile.click()
    panel = page.get_by_role("dialog", name="Reason for the super-plus")
    panel.get_by_role("button", name="Presented at the board").wait_for()   # its own presets
    panel.get_by_role("button", name="Undo").click()
    page.wait_for_selector(".reason-panel", state="detached")
    assert entries("star") == []
    # Switched off for the plus (Settings): a plus is given with a toast only.
    page.evaluate("async () => (await import('/js/model.js')).setAsksReason('plus', false)")
    page.click(".modes button[title='Plus']")
    tile.click()
    page.wait_for_function(f"(async () => (await import('/js/model.js')).entries('{ids['courseId']}').filter((e) => e.kind === 'plus').length === 2)()")
    assert page.locator(".reason-panel").count() == 0
    # The minus still asks — the old preset list carries on.
    page.click(".modes button[title='Minus']")
    tile.click()
    page.get_by_role("dialog", name="Reason for the minus").get_by_role("button", name="Phone").click()
    page.wait_for_selector(".reason-panel", state="detached")
    assert entries("minus") == ["Phone"]
    # Settings: one list per kind, edited on its own.
    page.evaluate("async () => (await import('/js/model.js')).setReasons('star', ['Bonus'])")
    lists = page.evaluate("async () => { const m = await import('/js/model.js'); return m.MARK_KINDS.map((k) => m.reasonsFor(k)[0]); }")
    assert lists == ["Good answer", "Bonus", "No homework"]
    assert not errors
    ctx.close()


def test_import_marks_from_an_offline_phone(server, browser):
    """Marks exported on a phone that cannot sync, imported on the computer:
    same ids, so after both sync each mark exists once; one deleted on the
    phone after the export stays deleted; an old-format file works too."""
    url, _ = server
    ctx_p, phone, errs_p = open_app(browser, url)
    ctx_c, comp, errs_c = open_app(browser, url)
    ids = phone.evaluate("""async () => { const db = await import('/js/db.js');
      const classId = await db.put('classes', { name: 'Imp', rows: 1, cols: 2 });
      const [a, b] = await db.write([
        { tbl: 'students', data: { classId, firstName: 'Erika', lastName: 'A', photo: null, seat: null } },
        { tbl: 'students', data: { classId, firstName: 'Max', lastName: 'B', photo: null, seat: null } }]);
      const courseId = await db.put('courses', { classId, name: 'C', slots: [] });
      await db.sync();
      return { a, b, courseId }; }""")
    comp.evaluate("async () => { await (await import('/js/db.js')).sync(); }")
    phone.route("**/api/sync", lambda r: r.abort())          # the phone is offline from here
    doc = phone.evaluate("""async ({ a, b, courseId }) => { const db = await import('/js/db.js'); const m = await import('/js/model.js');
      const p1 = await m.addEntry(courseId, a, '2026-10-05', 'plus', 'Good answer');
      await m.addEntry(courseId, a, '2026-10-05', 'minus', 'Phone');
      await m.addEntry(courseId, b, '2026-10-05', 'comment', 'asked well');
      const gone = await m.addEntry(courseId, b, '2026-10-06', 'star');
      await m.setAbsent(courseId, b, '2026-10-05', true);
      const doc = m.courseScores(db.get('courses', courseId));
      await new Promise((r) => setTimeout(r, 5));
      await db.remove('entries', gone);                    // deleted on the phone after the export
      return { doc, day: m.dayScores(db.get('courses', courseId), '2026-10-05'), p1, gone }; }""", ids)
    plan = comp.evaluate("""async ({ doc, courseId }) => { const db = await import('/js/db.js'); const m = await import('/js/model.js');
      const course = db.get('courses', courseId);
      const plan = m.planScoresImport(course, doc);
      const n = await m.applyScoresImport(course, plan);
      const again = m.planScoresImport(course, doc);           // a second import adds nothing
      let wrong = ''; try { m.planScoresImport({ ...course, id: 'other' }, doc); } catch (e) { wrong = e.message; }
      return { counts: plan.counts, absences: plan.absences.length, n, againAdd: again.add.length + again.absences.length, againSame: again.same, wrong }; }""",
        {"doc": doc["doc"], "courseId": ids["courseId"]})
    assert plan["counts"] == {"plus": 1, "star": 1, "minus": 1, "comment": 1} and plan["absences"] == 1 and plan["n"] == 5
    assert plan["againAdd"] == 0 and plan["againSame"] == 5
    assert "not this one" in plan["wrong"]
    # Both sync: each mark once, the reasons kept, the one deleted on the phone gone.
    phone.unroute("**/api/sync")
    for _ in range(2):
        for p in (phone, comp):
            p.evaluate("async () => { await (await import('/js/db.js')).sync(); }")
    state = lambda p: p.evaluate("""async (courseId) => { const m = await import('/js/model.js');
      return { ents: m.entries(courseId).map((e) => `${e.kind}:${e.text || ''}`).sort(),
               abs: m.absences(courseId).length }; }""", ids["courseId"])
    want = {"ents": ["comment:asked well", "minus:Phone", "plus:Good answer"], "abs": 1}
    assert state(phone) == want and state(comp) == want
    # An older file (ids only, no records): nothing new, all known by id.
    old = {k: v for k, v in doc["day"].items() if k != "records"}
    r = comp.evaluate("""async ({ old, courseId }) => { const db = await import('/js/db.js'); const m = await import('/js/model.js');
      const p = m.planScoresImport(db.get('courses', courseId), old); return [p.add.length, p.same]; }""",
        {"old": old, "courseId": ids["courseId"]})
    assert r == [0, 3]                                      # + and − by id, and the absence
    # The marking page offers the import.
    comp.goto(f"{url}/#/course/{ids['courseId']}")
    comp.wait_for_selector("text=Import marks (JSON)…")
    assert not errs_p and not errs_c
    ctx_p.close()
    ctx_c.close()


def test_old_format_import_keeps_the_phones_reasons(server, browser):
    """A file from a phone still on the old version (ids only): the marks come
    in as stand-ins, and the phone's own versions — with reasons — win at sync."""
    url, _ = server
    ctx_p, phone, errs_p = open_app(browser, url)
    ctx_c, comp, errs_c = open_app(browser, url)
    ids = phone.evaluate("""async () => { const db = await import('/js/db.js');
      const classId = await db.put('classes', { name: 'Old', rows: 1, cols: 1 });
      const a = await db.put('students', { classId, firstName: 'Erika', lastName: 'A', photo: null, seat: null });
      const courseId = await db.put('courses', { classId, name: 'C', slots: [] });
      await db.sync();
      return { a, courseId }; }""")
    comp.evaluate("async () => { await (await import('/js/db.js')).sync(); }")
    phone.route("**/api/sync", lambda r: r.abort())
    doc = phone.evaluate("""async ({ a, courseId }) => { const db = await import('/js/db.js'); const m = await import('/js/model.js');
      await m.addEntry(courseId, a, '2026-10-05', 'minus', 'Phone');
      await m.setAbsent(courseId, a, '2026-10-05', true);
      const { records, ...old } = m.dayScores(db.get('courses', courseId), '2026-10-05');
      return old; }""", ids)
    n = comp.evaluate("""async ({ doc, courseId }) => { const db = await import('/js/db.js'); const m = await import('/js/model.js');
      const course = db.get('courses', courseId);
      return m.applyScoresImport(course, m.planScoresImport(course, doc)); }""", {"doc": doc, "courseId": ids["courseId"]})
    assert n == 2
    comp.evaluate("async () => { await (await import('/js/db.js')).sync(); }")
    phone.unroute("**/api/sync")
    for _ in range(2):
        for p in (phone, comp):
            p.evaluate("async () => { await (await import('/js/db.js')).sync(); }")
    for p in (phone, comp):
        assert p.evaluate("""async (c) => { const m = await import('/js/model.js');
          return [m.entries(c).map((e) => `${e.kind}:${e.text}`), m.absences(c).length]; }""", ids["courseId"]) == [["minus:Phone"], 1]
    assert not errs_p and not errs_c
    ctx_p.close()
    ctx_c.close()


def test_participation_thresholds_and_lab_adjustment(server, browser):
    """Participation graded by ● + ★ − ✕ thresholds turns the final into an
    average of grades (x.5 to the worse); a category set as ±1 adjustment
    (labs) is not averaged but moves the grade by one, within 1…5."""
    url, _ = server
    ctx, page, errors = open_app(browser, url)
    r = page.evaluate("""async () => {
      const db = await import('/js/db.js'); const g = await import('/js/grades.js'); const m = await import('/js/model.js');
      const classId = await db.put('classes', { name: 'Thr', rows: 1, cols: 4 });
      const [a, b, c, d] = await db.write(['A', 'B', 'C', 'D'].map((n) => ({ tbl: 'students', data: { classId, firstName: n, lastName: n, photo: null, seat: null } })));
      const courseId = await db.put('courses', { classId, name: 'Course', slots: [] });
      const course = () => db.get('courses', courseId);
      const tests = await db.put('categories', { courseId, name: 'Tests', weight: 1, position: 1 });
      const lab = await db.put('categories', { courseId, name: 'Lab', weight: 5, position: 2 });
      const t = db.get('submissions', await db.put('submissions', { courseId, categoryId: tests, name: 'T', maxPoints: 100, date: '', position: 1 }));
      const l = db.get('submissions', await db.put('submissions', { courseId, categoryId: lab, name: 'L', maxPoints: 100, date: '', position: 1 }));
      const give = (s, kind, n) => db.write(Array.from({ length: n }, (_, i) => ({ tbl: 'entries', data: { courseId, studentId: s, date: '2026-10-05', kind, text: '', at: i } })));
      await give(a, 'plus', 8); await give(a, 'star', 1); await give(a, 'minus', 2);   // net 7 → 2
      await give(b, 'plus', 3);                                                         // net 3 → 3
      await give(c, 'plus', 6);                                                         // net 6 → 2
      for (const [s, tp, lp] of [[a, 90, 80], [b, 70, 40], [c, 70, 80], [d, 50, null]]) {
        await g.setScore(t, s, tp); if (lp != null) await g.setScore(l, s, lp);
      }
      const row = (res, s) => res.rows.find((x) => x.student.id === s);
      const pick = (res) => [a, b, c, d].map((s) => { const x = row(res, s); return [x.student.firstName, x.final, x.avgGrade, x.base, x.shift, x.grade]; });
      // Lab as an adjustment only (percent mode): Lab's weight of 5 no longer counts.
      await g.setAdjust(db.get('categories', lab), { up: 75, down: 50 });
      await g.setWeight(course(), g.categories(course())[0], 0);                      // participation out
      const pctMode = pick(g.computeGrades(course()));
      // Participation by thresholds, weight 1 like the tests.
      await g.setThresholds(course(), [10, 6, 3, 0]);
      await g.setWeight(course(), g.categories(course())[0], 1);                      // must keep the thresholds
      const kept = g.thresholdsOf(course());
      const res = g.computeGrades(course());
      return { pctMode, gradeMode: pick(res), byGrades: res.byGrades, kept, net: row(res, a).net, partGrade: row(res, a).perCatGrade[g.categories(course())[0].id], courseId };
    }""")
    # percent mode: Tests only (90 → 1, 70 → 3, 50 → 4), then Lab ±1
    assert r["pctMode"] == [["A", 90, None, 1, -1, 1], ["B", 70, None, 3, 1, 4], ["C", 70, None, 3, -1, 2], ["D", 50, None, 4, 0, 4]]
    assert r["kept"] == [10, 6, 3, 0] and r["byGrades"] is True
    assert r["net"] == 7 and r["partGrade"] == 2
    # grades: A (1+2)/2 = 1.5 → 2, better → 1; B (3+3)/2 = 3, worse → 4;
    # C (3+2)/2 = 2.5 → 3, better → 2; D no marks at all: participation 5, (4+5)/2 = 4.5 → 5
    assert r["gradeMode"] == [["A", None, 1.5, 2, -1, 1], ["B", None, 3, 3, 1, 4], ["C", None, 2.5, 3, -1, 2], ["D", None, 4.5, 5, 0, 5]]
    # Both pages draw it.
    page.goto(f"{url}/#/course/{r['courseId']}/summary?tab=grades")
    page.wait_for_selector(".grades-table th:has-text('Ø grade')")
    assert page.locator(".grades-table th:has-text('Adj.')").count() == 1
    page.goto(f"{url}/#/course/{r['courseId']}/grades")
    page.wait_for_selector("text=Grade by thresholds on")
    assert page.get_by_label("How Lab counts").input_value() == "adjust"
    assert not errors
    ctx.close()


def test_fractional_thresholds_on_the_summary(server, browser):
    """A fraction is a share of the course's days with records (of all
    students); whole numbers are counts. Set right on Summary → Grades."""
    url, _ = server
    ctx, page, errors = open_app(browser, url)
    r = page.evaluate("""async () => {
      const db = await import('/js/db.js'); const g = await import('/js/grades.js');
      const classId = await db.put('classes', { name: 'Frac', rows: 1, cols: 2 });
      const [a, b] = await db.write(['A', 'B'].map((n) => ({ tbl: 'students', data: { classId, firstName: n, lastName: n, photo: null, seat: null } })));
      const courseId = await db.put('courses', { classId, name: 'C', slots: [] });
      const ops = [];
      for (let d = 1; d <= 10; d++) ops.push({ tbl: 'entries', data: { courseId, studentId: a, date: `2026-10-${String(d).padStart(2, '0')}`, kind: 'plus', text: '', at: d } });
      for (let d = 1; d <= 4; d++) ops.push({ tbl: 'entries', data: { courseId, studentId: b, date: `2026-10-${String(d).padStart(2, '0')}`, kind: 'plus', text: '', at: d } });
      await db.write(ops);                                                    // 10 days with records
      const course = () => db.get('courses', courseId);
      await g.setThresholds(course(), [0.8, 0.5, 3, 0]);                      // = 8, 5, 3, 0
      const res = g.computeGrades(course());
      return { courseId, days: res.days, eff: res.effective, grades: res.rows.map((x) => [x.student.firstName, x.net, x.perCatGrade[g.categories(course())[0].id]]) };
    }""")
    assert r["days"] == 10 and r["eff"] == [8, 5, 3, 0]
    assert sorted(r["grades"]) == [["A", 10, 1], ["B", 4, 3]]
    page.goto(f"{url}/#/course/{r['courseId']}/summary?tab=grades")
    two = page.get_by_label("Grade 2 from net")
    two.wait_for()
    assert two.input_value() == "0.5"
    two.fill("1.5")                                                        # neither a count nor a fraction
    two.press("Enter")
    page.wait_for_selector("text=A fraction must lie between 0 and 1")
    thr = lambda: page.evaluate("async (c) => (await import('/js/grades.js')).thresholdsOf((await import('/js/db.js')).get('courses', c))", r["courseId"])
    assert thr() == [0.8, 0.5, 3, 0]
    two = page.get_by_label("Grade 2 from net")
    two.fill("4")                                                          # a whole number: a count
    two.press("Enter")
    page.wait_for_function(f"(async () => (await import('/js/grades.js')).thresholdsOf((await import('/js/db.js')).get('courses', '{r['courseId']}'))[1] === 4)()")
    assert thr() == [0.8, 4, 3, 0]
    # B (net 4) now reaches the 2
    page.wait_for_selector(".grades-table td.grade-of.grade-2, .grades-table .grade-of.grade-2")
    assert not errors
    ctx.close()


def test_fold_categories_in_the_grades_table(server, browser):
    """A category folded to its total: its submissions' columns go, from the
    table and the CSV; remembered; Unfold all brings them back."""
    url, _ = server
    ctx, page, errors = open_app(browser, url)
    cid = page.evaluate("""async () => {
      const db = await import('/js/db.js'); const g = await import('/js/grades.js');
      const classId = await db.put('classes', { name: 'Fold', rows: 1, cols: 1 });
      const a = await db.put('students', { classId, firstName: 'A', lastName: 'A', photo: null, seat: null });
      const courseId = await db.put('courses', { classId, name: 'C', slots: [] });
      const quiz = await db.put('categories', { courseId, name: 'Quiz', weight: 1, position: 1 });
      for (const [i, n] of ['Quiz 1', 'Quiz 2', 'Quiz 3'].entries()) {
        const sub = db.get('submissions', await db.put('submissions', { courseId, categoryId: quiz, name: n, maxPoints: 10, date: '', position: i + 1 }));
        await g.setScore(sub, a, 5 + i);
      }
      return courseId; }""")
    page.goto(f"{url}/#/course/{cid}/summary?tab=grades")
    page.wait_for_selector(".grades-table .sub-name:has-text('Quiz 2')")
    page.get_by_role("button", name="Fold Quiz").click()
    page.wait_for_selector(".grades-table .sub-name", state="detached")
    assert page.locator(".grades-table thead th.cat-head:has-text('Quiz')").get_attribute("colspan") == "1"
    assert page.locator(".grades-table tbody td.cat-total").last.inner_text().startswith("60")    # Quiz's total stays
    with page.expect_download() as dl:
        page.get_by_role("button", name="Export grades (CSV)").click()
    head = open(dl.value.path(), encoding="utf-8-sig").read().splitlines()[0]
    assert "Quiz 1" not in head and "Quiz %" in head
    page.reload()                                                        # remembered on this device
    page.wait_for_selector(".grades-table")
    assert page.locator(".grades-table .sub-name").count() == 0
    page.get_by_role("button", name="Unfold all").click()
    page.wait_for_selector(".grades-table .sub-name:has-text('Quiz 3')")
    assert not errors
    ctx.close()


def test_four_and_a_half_fails_and_a_five_fails_all(server, browser):
    """4.5 rounds to 5; a category marked "5 → 5" with a 5 makes the final a 5,
    whatever the average and a lab bonus."""
    url, _ = server
    ctx, page, errors = open_app(browser, url)
    r = page.evaluate("""async () => {
      const db = await import('/js/db.js'); const g = await import('/js/grades.js');
      const classId = await db.put('classes', { name: 'Fail', rows: 1, cols: 3 });
      const [a, b, c] = await db.write(['A', 'B', 'C'].map((n) => ({ tbl: 'students', data: { classId, firstName: n, lastName: n, photo: null, seat: null } })));
      const courseId = await db.put('courses', { classId, name: 'C', slots: [] });
      const course = () => db.get('courses', courseId);
      const quiz = await db.put('categories', { courseId, name: 'Quiz', weight: 1, position: 1 });
      const hw = await db.put('categories', { courseId, name: 'HW', weight: 1, position: 2 });
      const lab = await db.put('categories', { courseId, name: 'Lab', weight: 1, position: 3, adjust: { up: 75, down: 50 } });
      const sub = async (cat) => db.get('submissions', await db.put('submissions', { courseId, categoryId: cat, name: 'x', maxPoints: 100, date: '', position: 1 }));
      const [l, w, x] = [await sub(quiz), await sub(hw), await sub(lab)];
      const give = (s, kind, n) => db.write(Array.from({ length: n }, (_, i) => ({ tbl: 'entries', data: { courseId, studentId: s, date: '2026-10-05', kind, text: '', at: i } })));
      await give(a, 'plus', 1); await give(b, 'plus', 10); await give(c, 'plus', 10);
      await g.setThresholds(course(), [10, 6, 3, 1]);                 // A: net 1 → 4; B, C: net 10 → 1
      await g.setWeight(course(), g.categories(course())[0], 0);      // participation out of the average for now
      // A: Quiz 40 → 5, HW 55 → 4: (5+4)/2 = 4.5 → 5
      // B: Quiz 40 → 5, HW 100 → 1: 3 → 3, Lab 90 → better → 2
      // C: Quiz 100 → 1, HW 100 → 1: 1
      for (const [s, lp, hp, xp] of [[a, 40, 55, null], [b, 40, 100, 90], [c, 100, 100, null]]) {
        await g.setScore(l, s, lp); await g.setScore(w, s, hp); if (xp != null) await g.setScore(x, s, xp);
      }
      const pick = () => g.computeGrades(course()).rows.map((row) => [row.student.firstName, row.avgGrade, row.base, row.grade, row.failedIn.length]);
      const before = pick();
      await g.setFailsAll(course(), db.get('categories', quiz), true);
      const lzkFails = pick();
      await g.setFailsAll(course(), db.get('categories', quiz), false);
      await g.setWeight(course(), g.categories(course())[0], 1);
      await g.setFailsAll(course(), g.categories(course())[0], true);   // participation: C keeps 1, A gets a 4, no 5 there
      const partFails = pick();
      await g.setThresholds(course(), [10, 6, 3, 2]);                 // A: net 1 → 5 in participation
      const partFive = pick();
      return { before, lzkFails, partFails, partFive, kept: g.thresholdsOf(course()), failsAll: !!g.categories(course())[0].failsAll, courseId };
    }""")
    assert r["before"] == [["A", 4.5, 5, 5, 0], ["B", 3, 3, 2, 0], ["C", 1, 1, 1, 0]]
    assert r["lzkFails"] == [["A", 4.5, 5, 5, 1], ["B", 3, 3, 5, 1], ["C", 1, 1, 1, 0]]   # B: the lab bonus does not lift it
    assert r["failsAll"] is True and r["kept"] == [10, 6, 3, 2]                         # the participation record kept both
    # participation in the average (A 4, B and C 1), no 5 in it: A (4+5+4)/3 = 4.33 → 4; B 7/3 → 2, lab → 1
    assert [x[3] for x in r["partFails"]] == [4, 1, 1]
    assert r["partFive"][0][3] == 5 and r["partFive"][0][4] == 1
    page.goto(f"{url}/#/course/{r['courseId']}/summary?tab=grades")
    page.wait_for_selector(".grades-table td.grade.failed")
    page.goto(f"{url}/#/course/{r['courseId']}/grades")
    assert page.get_by_label("A 5 in Participation makes the final grade a 5").is_checked()
    assert not errors
    ctx.close()


def test_summary_opens_on_grades_with_five_toggle(server, browser):
    url, _ = server
    ctx, page, errors = open_app(browser, url)
    cid = page.evaluate("""async () => {
      const db = await import('/js/db.js'); const g = await import('/js/grades.js');
      const classId = await db.put('classes', { name: 'Five', rows: 1, cols: 1 });
      const a = await db.put('students', { classId, firstName: 'A', lastName: 'A', photo: null, seat: null });
      const courseId = await db.put('courses', { classId, name: 'C', slots: [] });
      await g.setWeight(db.get('courses', courseId), g.categories(db.get('courses', courseId))[0], 0);
      const quiz = await db.put('categories', { courseId, name: 'Quiz', weight: 1, position: 1 });
      const hw = await db.put('categories', { courseId, name: 'HW', weight: 3, position: 2 });
      for (const [cat, p] of [[quiz, 30], [hw, 100]]) {
        const sub = db.get('submissions', await db.put('submissions', { courseId, categoryId: cat, name: 'x', maxPoints: 100, date: '', position: 1 }));
        await g.setScore(sub, a, p);
      }
      return courseId; }""")
    page.goto(f"{url}/#/course/{cid}")
    page.locator("a.button:has-text('Summary')").click()               # the marking screen's link
    page.wait_for_selector(".grades-table")                             # opens on Grades
    grade = lambda: page.locator(".grades-table tbody td.grade").inner_text().strip()
    assert grade() == "2"                                               # (30 % · 1 + 100 % · 3) / 4 = 82.5 % → 2
    toggle = page.get_by_role("button", name="A 5 in Quiz makes the final grade a 5")
    assert toggle.get_attribute("aria-pressed") == "false"
    toggle.click()
    page.wait_for_selector(".grades-table td.grade.failed")
    assert grade().startswith("5")
    page.get_by_role("button", name="A 5 in Quiz makes the final grade a 5").click()   # and off again
    page.wait_for_selector(".grades-table td.grade.failed", state="detached")
    assert grade() == "2"
    assert page.get_by_role("button", name="A 5 in Participation makes the final grade a 5").count() == 1
    assert not errors
    ctx.close()


def test_counts_with_score_and_export_as_shown(server, browser):
    """Participation as counts + score; the as-shown export follows the
    columns (folded: total only), the search, and the cells' text."""
    url, _ = server
    ctx, page, errors = open_app(browser, url)
    cid = page.evaluate("""async () => {
      const db = await import('/js/db.js'); const g = await import('/js/grades.js');
      const classId = await db.put('classes', { name: 'Shown', rows: 1, cols: 2 });
      const [a, b] = await db.write([
        { tbl: 'students', data: { classId, firstName: 'Erika', lastName: 'Muster', photo: null, seat: null } },
        { tbl: 'students', data: { classId, firstName: 'Max', lastName: 'Probe', photo: null, seat: null } }]);
      const courseId = await db.put('courses', { classId, name: 'C', slots: [] });
      const quiz = await db.put('categories', { courseId, name: 'Quiz', weight: 1, position: 1 });
      for (const [i, n] of ['L1', 'L2'].entries()) {
        const sub = db.get('submissions', await db.put('submissions', { courseId, categoryId: quiz, name: n, maxPoints: 10, date: '', position: i + 1 }));
        await g.setScore(sub, a, 7.5); await g.setScore(sub, b, 5);
      }
      await db.write([['plus', 3], ['star', 1], ['minus', 1]].flatMap(([kind, n]) => Array.from({ length: n }, (_, i) => ({ tbl: 'entries', data: { courseId, studentId: a, date: '2026-10-05', kind, text: '', at: i } }))));
      return courseId; }""")
    page.goto(f"{url}/#/course/{cid}/summary?tab=grades")
    chip = page.locator(".grades-table th.cat-total .mode-chip").first          # participation's chip
    for _ in range(4):                                                            # % → pts → pts+% → counts → counts+score
        chip.click()
        chip = page.locator(".grades-table th.cat-total .mode-chip").first
    assert chip.inner_text() == "● ★ ✕ A + score"
    cell = page.locator(".grades-table tbody tr").first.locator("td.cat-total").first
    assert " ".join(cell.inner_text().split()) .replace(" ", "") == "●3★1✕1A080%"
    page.get_by_role("button", name="Fold Quiz").click()
    page.wait_for_selector(".grades-table .sub-name", state="detached")
    page.fill(".search-input", "erika")
    page.wait_for_selector("text=1 of 2 students")
    with page.expect_download() as dl:
        page.get_by_role("button", name="Export table as shown (CSV)").click()
    lines = open(dl.value.path(), encoding="utf-8-sig").read().splitlines()
    head, *rows = [l.split(";") for l in lines]
    assert head == ["Surname", "First name", "Participation ● plus", "Participation ★ star", "Participation ✕ minus",
                    "Participation days absent", "Participation %", "Quiz %", "Final %", "Grade"]
    assert rows == [["Muster", "Erika", "3", "1", "1", "0", "80", "75", "77,5", "2"]]   # only the student shown; decimal comma
    # With thresholds and "5 → 5": sum and grade apart, each category's % and
    # grade apart, the final grade a plain 5 (no "!").
    page.evaluate("""async (c) => { const db = await import('/js/db.js'); const g = await import('/js/grades.js');
      const course = db.get('courses', c);
      await g.setThresholds(course, [10, 6, 4, 0]);                       // Erika: net 3 → 4
      await g.setFailsAll(course, g.categories(course).find((x) => x.name === 'Quiz'), true);
      await g.setScore(g.submissions(g.categories(course).find((x) => x.name === 'Quiz').id)[0], db.all('students', (s) => s.firstName === 'Erika' && s.classId === course.classId)[0].id, 0); }""", cid)
    page.wait_for_selector(".grades-table td.grade.failed")
    with page.expect_download() as dl:
        page.get_by_role("button", name="Export table as shown (CSV)").click()
    head, *rows = [l.split(";") for l in open(dl.value.path(), encoding="utf-8-sig").read().splitlines()]
    assert head == ["Surname", "First name", "Participation ● plus", "Participation ★ star", "Participation ✕ minus",
                    "Participation days absent", "Participation sum (●+★−✕)", "Participation grade", "Quiz %", "Quiz grade", "Ø grade", "Grade"]
    assert rows == [["Muster", "Erika", "3", "1", "1", "0", "3", "4", "38", "5", "4,5", "5"]]   # Quiz (0 + 7.5)/20 = 37.5 → 38 shown
    assert not errors
    ctx.close()


def test_grades_table_sticky_names_and_row_hover(server, browser):
    url, _ = server
    ctx, page, errors = open_app(browser, url)
    cid = page.evaluate("""async () => {
      const db = await import('/js/db.js'); const g = await import('/js/grades.js');
      const classId = await db.put('classes', { name: 'Wide', rows: 1, cols: 2 });
      const [a] = await db.write(['A', 'B'].map((n) => ({ tbl: 'students', data: { classId, firstName: n, lastName: `Student ${n}`, photo: null, seat: null } })));
      const courseId = await db.put('courses', { classId, name: 'C', slots: [] });
      const cat = await db.put('categories', { courseId, name: 'Many', weight: 1, position: 1 });
      for (let i = 0; i < 30; i++) {
        const sub = db.get('submissions', await db.put('submissions', { courseId, categoryId: cat, name: `Submission number ${i}`, maxPoints: 10, date: '', position: i }));
        await g.setScore(sub, a, 5);
      }
      return courseId; }""")
    page.set_viewport_size({"width": 700, "height": 800})
    page.goto(f"{url}/#/course/{cid}/summary?tab=grades")
    page.wait_for_selector(".grades-table")
    name = page.locator(".grades-table tbody tr").first.locator("td").first
    x0 = name.bounding_box()["x"]
    page.eval_on_selector(".grades-table", "t => t.closest('.table-wrap').scrollLeft = 2000")
    page.wait_for_timeout(100)
    assert abs(name.bounding_box()["x"] - x0) < 1                       # still in the same place
    assert page.eval_on_selector(".grades-table thead th", "th => getComputedStyle(th).position") == "sticky"
    row = page.locator(".grades-table tbody tr").first
    before = row.locator("td").nth(1).evaluate("td => getComputedStyle(td).backgroundImage")
    row.locator("td").nth(1).hover()
    after = row.locator("td").nth(1).evaluate("td => getComputedStyle(td).backgroundImage")
    assert before == "none" and after.startswith("linear-gradient")
    assert not errors
    ctx.close()


def test_no_marks_is_a_five_by_thresholds(server, browser):
    """By thresholds, a student without any mark gets a 5 in participation —
    but not while the course has no records at all."""
    url, _ = server
    ctx, page, errors = open_app(browser, url)
    r = page.evaluate("""async () => {
      const db = await import('/js/db.js'); const g = await import('/js/grades.js');
      const classId = await db.put('classes', { name: 'None', rows: 1, cols: 2 });
      const [a, b] = await db.write(['A', 'B'].map((n) => ({ tbl: 'students', data: { classId, firstName: n, lastName: n, photo: null, seat: null } })));
      const courseId = await db.put('courses', { classId, name: 'C', slots: [] });
      const course = () => db.get('courses', courseId);
      await g.setThresholds(course(), [0.7, 0.6, 0.5, 0.4]);
      const part = () => g.computeGrades(course()).rows.map((x) => [x.student.firstName, x.net, x.perCatGrade[g.categories(course())[0].id], x.grade]);
      const empty = part();                                                  // no records in the course yet
      await db.put('entries', { courseId, studentId: a, date: '2026-10-05', kind: 'plus', text: '', at: 1 });
      return { empty, after: part() }; }""")
    assert r["empty"] == [["A", None, None, None], ["B", None, None, None]]
    assert r["after"] == [["A", 1, 1, 1], ["B", 0, 5, 5]]                    # 1 day: A net 1 ≥ 0.7 → 1; B nothing → 5
    assert not errors
    ctx.close()
