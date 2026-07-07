# Meta Discuss Scraper

Scrapes LeetCode's discuss forum for Meta/Facebook interview threads, using
the same GraphQL API the live `leetcode.com/discuss/topic/facebook/` page
calls client-side. No dependencies - plain Node.js `fetch`.

## Files

| File | Purpose |
|---|---|
| `lib.mjs` | Shared GraphQL helpers (fetch posts, fetch post content, fetch the full LeetCode problem catalog) |
| `scrape-meta-discuss.mjs` | Scrapes recent Meta/Facebook discuss threads |
| `scrape-interview-questions.mjs` | Same, but keeps only threads that reference a real LeetCode problem, and extracts which one(s) |
| `run-with-auth.sh` | Optional wrapper that reads your LeetCode session cookie out of Chrome and runs either script with it |
| `commands/` | Double-clickable `.command` files - see below |
| `output/` | Generated JSON/CSV files and HTML viewers (git-ignored, created on first run). Only the latest timestamped file per script is kept - each run deletes its own older ones automatically |
| `problem-catalog-cache.json` | Cached copy of LeetCode's ~4000 problem titles, refreshed weekly |

## Usage

For the one-click path, double-click any file in `commands/` - it scrapes,
then opens the matching viewer automatically:

Named with a numeric prefix (`0-`, `1-`, `2-`...) so they list in Finder in
logical order instead of alphabetical (which would otherwise put `1year`
and `2years` before `30days`):

| File | Window | Opens |
|---|---|---|
| `0-all.command` | Last 300 Meta-tagged threads (no time cutoff) | `questions-viewer.html` |
| `1-30days.command` | Last 30 days | `questions-viewer-30d.html` |
| `2-3months.command` | Last 90 days | `questions-viewer-90d.html` |
| `3-6months.command` | Last 180 days | `questions-viewer-180d.html` |
| `4-1year.command` | Last 365 days | `questions-viewer-365d.html` |
| `5-2years.command` | Last 730 days | `questions-viewer-730d.html` |

For anything else (raw threads, custom flags), run from the terminal:

```bash
# All recent Meta-related discuss threads
node scrape-meta-discuss.mjs --limit=50

# Only threads that mention a specific LeetCode problem, with those
# problems' titles/numbers extracted
node scrape-interview-questions.mjs --limit=150
```

Each run writes a timestamped file into `output/` and (re)generates an HTML
viewer you can just double-click open:

- `output/viewer.html` - all threads, with search/sort/tag-filter and
  expandable full post text
- `output/questions-viewer.html` - "By Thread" and "Most Recently Asked"
  (sorted by when each problem was last seen mentioned, not just how often)
  views of the question-filtered results

## Flags

| Flag | Default | Meaning |
|---|---|---|
| `--limit=N` | 50 (300 for questions) | Max number of threads to scan/return |
| `--csv` | off (json) | Output CSV instead of JSON |
| `--stdout` | off | Print to stdout instead of saving a file (e.g. for piping) |
| `--no-viewer` | off | Skip regenerating the HTML viewer |

`scrape-meta-discuss.mjs` also supports:
- `--keywords=A,B` (default `Meta,Facebook`) - full-text search terms, in
  addition to the `facebook` company tag
- `--no-content` - skip fetching each post's full body text (faster,
  metadata only)

`scrape-interview-questions.mjs` also supports:
- `--days=N` - scan every Meta-tagged thread newer than N days ago, with no
  thread-count cap (overrides `--limit`). Output/viewer files get a
  `-<N>d` suffix so different windows don't overwrite each other, e.g.
  `interview-questions-30d-<timestamp>.json` / `questions-viewer-30d.html`
- `--refresh-problems` - force re-fetching the problem catalog instead of
  using the week-old cache
- `--include-weak-matches` - also keep bare title-phrase mentions (see
  below); off by default because this is the noisiest signal

## Authenticated runs

The API works fine unauthenticated, but if LeetCode ever starts gating it,
`run-with-auth.sh` reads your `LEETCODE_SESSION`/`csrftoken` straight out of
Chrome (you must be logged in to leetcode.com there) and passes them through:

```bash
./run-with-auth.sh threads --limit=50      # -> scrape-meta-discuss.mjs
./run-with-auth.sh questions --limit=150   # -> scrape-interview-questions.mjs
```

## How `scrape-interview-questions.mjs` keeps signal over noise

Two filters run before anything is counted:

1. **Source is the official `facebook` company tag only** - not a fuzzy
   keyword search. Searching discuss for the word "Meta" anywhere in the
   text pulls in unrelated threads (e.g. an OKX interview post that just
   mentions "I'm also applying to Meta"). The company tag is attached by
   the post's own author, so it's a real signal that the thread is actually
   about Meta.
2. **The post must look like a first-hand interview report** - checked via
   tags (`Interview`, `Phone Screening`, `Onsite`, etc.) or phrases like
   "phone screen", "onsite", "asked me". This drops educational "patterns"
   posts, prep roadmaps, and career-advice threads that just happen to
   name-drop a problem in passing rather than report it being asked.

Within a qualifying post, a problem is matched against LeetCode's official
problem catalog using three signals, but only the first two count by
default:

1. A direct `leetcode.com/problems/<slug>` link **(counted)**
2. LeetCode's own `"123. Problem Title"` numbered-list convention **(counted)**
   - the text after the number is checked against the real title, so a
     post's "1. Coding Patterns" section header can't be mistaken for
     problem #1
3. The problem's title appearing as a standalone phrase, with no link or
   number **(dropped by default)** - this is the weakest signal (could be a
   passing "similar to X" reference); pass `--include-weak-matches` to keep
   it anyway

Posts with zero *counted* matches are dropped from the output. This trades
recall for precision on purpose - the goal is "questions confirmed asked in
a real interview," not "every problem mentioned anywhere near the word
Meta."
