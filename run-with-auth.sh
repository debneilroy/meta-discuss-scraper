#!/bin/bash
# Reads LEETCODE_SESSION / csrftoken straight out of Chrome's cookie store
# (same technique leetcode_to_github/auto_sync.py uses, via pycookiecheat)
# and runs one of the scrapers authenticated. Not strictly required anymore
# (the current discuss API works unauthenticated) but kept as a fallback in
# case LeetCode starts gating it.
#
# Usage:
#   ./run-with-auth.sh [threads|questions] [script args...]
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

MODE="scrape-meta-discuss.mjs"
if [[ "${1:-}" == "questions" ]]; then
  MODE="scrape-interview-questions.mjs"
  shift
elif [[ "${1:-}" == "threads" ]]; then
  shift
fi

read -r SESSION CSRF <<< "$(python3 -c "
from pycookiecheat import chrome_cookies
c = chrome_cookies('https://leetcode.com')
print(c.get('LEETCODE_SESSION', ''), c.get('csrftoken', ''))
")"

if [[ -z "$SESSION" || -z "$CSRF" ]]; then
  echo "Could not read LeetCode cookies from Chrome. Make sure you're logged in to leetcode.com in Chrome." >&2
  exit 1
fi

LEETCODE_SESSION="$SESSION" CSRFTOKEN="$CSRF" node "$DIR/$MODE" "$@"
