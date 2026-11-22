#!/usr/bin/env bash
# Double-click in Finder to start classbook on a Mac: opens a Terminal window
# that runs start.sh. Close the window (or press Ctrl+C) to stop the server.

cd "$(dirname "$0")" || exit 1
./start.sh "$@"
status=$?

# Keep the window open when something went wrong, so the message can be read.
if [ "$status" -ne 0 ] && [ "$status" -ne 130 ]; then
  echo
  read -r -p "classbook stopped (exit code $status). Press Enter to close this window. " _
fi
exit "$status"
