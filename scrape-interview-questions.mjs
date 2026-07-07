#!/usr/bin/env node
// Scrapes Meta/Facebook interview discuss threads (via lib.mjs) and keeps
// only the ones that (a) genuinely look like a first-hand interview report
// and (b) reference a real LeetCode problem with high confidence, then
// extracts *which* problem(s) were mentioned.
//
// Two filters keep this to signal, not noise:
//
//   1. Source is restricted to LeetCode's official "facebook" company tag -
//      NOT a fuzzy keyword search. A broad "mentions Meta anywhere" search
//      pulls in unrelated threads (e.g. an OKX interview post that just
//      says "I'm also applying to Meta") - the company tag is what the
//      post's own author (or LeetCode) attached, so it's a real signal.
//
//   2. A post must also look like an actual interview report (checked via
//      tags like "Interview"/"Phone Screening" or first-hand phrases like
//      "phone screen", "onsite", "asked me") - this drops educational
//      "patterns" posts, roadmaps, and career-advice threads that just
//      happen to name-drop a problem in passing.
//
// Within qualifying posts, a problem is only counted if referenced via one
// of the two *strong* signals:
//   - leetcode.com/problems/<slug>  - a direct problem link
//   - "123. Some Title"             - LeetCode's own numbered-list
//     convention (the text after the number is checked against the real
//     title, so "1. Coding Patterns" can't be mistaken for problem #1)
// A bare title-phrase mention (no number, no link) is treated as too weak
// to count as "this was asked" and is dropped by default - pass
// --include-weak-matches to keep those too, labeled as such.
//
// Posts with zero qualifying problem matches are dropped. Also writes:
//   - a timestamped JSON/CSV with each kept post + its matched problems
//   - ./output/questions-viewer.html: a page with a "By Thread" view and a
//     "Most Frequently Asked" ranked view of problems across all threads

import { writeFile, mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  fetchArticles,
  attachContent,
  fetchProblemCatalog,
  timestampForFilename,
  escapeHtml,
  pruneOldOutputs,
} from "./lib.mjs";

const INTERVIEW_SIGNAL_TAGS = [
  "interview",
  "interview experience",
  "phone screening",
  "phone screen",
  "onsite",
  "virtual onsite",
  "technical screen",
  "team matching",
  "coding round",
];

const INTERVIEW_SIGNAL_PHRASES =
  /\b(phone screen|virtual onsite|onsite interview|technical screen|coding round|interview(ed)? (with|for|process)|interviewer asked|asked me|round\s*\d|team match(ing)?|hiring manager|recruiter)\b/i;

function isInterviewReport(post) {
  if (post.tags.some((t) => INTERVIEW_SIGNAL_TAGS.includes(t.toLowerCase()))) return true;
  return INTERVIEW_SIGNAL_PHRASES.test(post.title) || INTERVIEW_SIGNAL_PHRASES.test(post.content || "");
}

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const OUTPUT_DIR = join(SCRIPT_DIR, "output");
const CATALOG_CACHE_PATH = join(SCRIPT_DIR, "problem-catalog-cache.json");
const CATALOG_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // 1 week

async function loadProblemCatalog({ forceRefresh }) {
  if (!forceRefresh) {
    try {
      const cached = JSON.parse(await readFile(CATALOG_CACHE_PATH, "utf-8"));
      if (Date.now() - cached.fetchedAt < CATALOG_MAX_AGE_MS) {
        return cached.problems;
      }
    } catch {
      // no cache yet, fall through to fetch
    }
  }

  console.error("Fetching full LeetCode problem catalog (one-time, ~4000 problems)...");
  const problems = await fetchProblemCatalog();
  await writeFile(CATALOG_CACHE_PATH, JSON.stringify({ fetchedAt: Date.now(), problems }));
  return problems;
}

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildMatcher(problems) {
  const byNumber = new Map(problems.map((p) => [String(p.frontendQuestionId), p]));
  const bySlug = new Map(problems.map((p) => [p.titleSlug, p]));
  const byTitleLower = new Map(problems.map((p) => [p.title.toLowerCase(), p]));

  const multiWordTitles = problems.filter((p) => p.title.includes(" ")).sort((a, b) => b.title.length - a.title.length);
  const titlePattern = new RegExp(`\\b(${multiWordTitles.map((p) => escapeRegex(p.title)).join("|")})\\b`, "gi");

  // Captures the text after "123. " so it can be checked against the
  // known title - just matching "digits, period, capital letter" isn't
  // enough, since e.g. "1. Coding Patterns & Strategy" would otherwise be
  // mistaken for problem #1 ("Two Sum") on the number alone.
  const numberedPattern = /\b(\d{1,4})\.\s+([A-Z][^\n]{0,100})/g;
  const slugPattern = /leetcode\.com\/problems\/([a-z0-9-]+)/gi;

  const normalize = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const titleLooksLike = (knownTitle, candidateText) => {
    const known = normalize(knownTitle);
    const candidate = normalize(candidateText);
    return candidate.startsWith(known) || (known.startsWith(candidate) && candidate.length >= 3);
  };

  return function findQuestions(text) {
    if (!text) return [];
    const found = new Map();

    const addMatch = (problem, matchType) => {
      const key = problem.frontendQuestionId;
      if (!found.has(key)) {
        found.set(key, {
          id: problem.frontendQuestionId,
          title: problem.title,
          slug: problem.titleSlug,
          difficulty: problem.difficulty,
          url: `https://leetcode.com/problems/${problem.titleSlug}/`,
          matchTypes: new Set(),
        });
      }
      found.get(key).matchTypes.add(matchType);
    };

    let m;
    numberedPattern.lastIndex = 0;
    while ((m = numberedPattern.exec(text))) {
      const p = byNumber.get(m[1]);
      if (p && titleLooksLike(p.title, m[2])) addMatch(p, "numbered");
    }

    slugPattern.lastIndex = 0;
    while ((m = slugPattern.exec(text))) {
      const p = bySlug.get(m[1]);
      if (p) addMatch(p, "url");
    }

    titlePattern.lastIndex = 0;
    while ((m = titlePattern.exec(text))) {
      const p = byTitleLower.get(m[1].toLowerCase());
      if (p) addMatch(p, "title");
    }

    return [...found.values()].map((f) => ({ ...f, matchTypes: [...f.matchTypes] }));
  };
}

function toCsv(posts) {
  const header = ["id", "title", "author", "createdAt", "viewCount", "upvotes", "commentCount", "matchedQuestions", "url"];
  const escape = (v) => `"${String(v).replace(/"/g, '""')}"`;
  const rows = posts.map((p) => {
    const q = p.matchedQuestions.map((m) => `${m.id}. ${m.title}`).join("|");
    return [p.id, p.title, p.author, p.createdAt, p.viewCount, p.upvotes, p.commentCount, q, p.url].map(escape).join(",");
  });
  return [header.join(","), ...rows].join("\n");
}

function buildTopQuestions(posts) {
  const byId = new Map();
  for (const post of posts) {
    for (const q of post.matchedQuestions) {
      if (!byId.has(q.id)) {
        byId.set(q.id, { id: q.id, title: q.title, slug: q.slug, difficulty: q.difficulty, url: q.url, threads: [] });
      }
      byId.get(q.id).threads.push({ id: post.id, title: post.title, url: post.url, createdAt: post.createdAt });
    }
  }

  const questions = [...byId.values()].map((q) => {
    const threads = q.threads.slice().sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    return { ...q, threads, lastAskedAt: threads[0].createdAt };
  });

  // Most recently asked first - a question last seen yesterday outranks
  // one asked 30 times but not since last year.
  return questions.sort((a, b) => new Date(b.lastAskedAt) - new Date(a.lastAskedAt));
}

function toHtml(posts, topQuestions, generatedAt) {
  const postsJson = JSON.stringify(posts).replace(/</g, "\\u003c");
  const topJson = JSON.stringify(topQuestions).replace(/</g, "\\u003c");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Meta Interview Questions</title>
<style>
  :root {
    --bg: #f7f7f8; --surface: #ffffff; --text: #1c1e21; --text-dim: #65676b;
    --border: #e4e6eb; --accent: #1877f2; --chip-bg: #eef2ff; --chip-text: #3949ab;
    --easy: #2e7d32; --medium: #e6a700; --hard: #d32f2f;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #18191a; --surface: #242526; --text: #e4e6eb; --text-dim: #b0b3b8;
      --border: #3a3b3c; --accent: #4599ff; --chip-bg: #2a2f45; --chip-text: #9fb4ff;
      --easy: #4caf50; --medium: #ffb300; --hard: #ef5350;
    }
  }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif; background: var(--bg); color: var(--text); }
  header { position: sticky; top: 0; background: var(--bg); padding: 1.25rem 1.5rem 0.75rem; border-bottom: 1px solid var(--border); z-index: 10; }
  h1 { font-size: 1.25rem; margin: 0 0 0.75rem; }
  .meta-line { font-size: 0.8rem; color: var(--text-dim); margin-bottom: 0.75rem; }
  .tabs { display: flex; gap: 0.5rem; margin-bottom: 0.75rem; }
  .tab-btn { padding: 0.4rem 0.9rem; border-radius: 999px; border: 1px solid var(--border); background: var(--surface); color: var(--text); font-size: 0.85rem; cursor: pointer; }
  .tab-btn.active { background: var(--accent); color: #fff; border-color: var(--accent); }
  .controls { display: flex; gap: 0.5rem; flex-wrap: wrap; margin-bottom: 0.75rem; }
  input[type="search"] { padding: 0.5rem 0.75rem; border-radius: 8px; border: 1px solid var(--border); background: var(--surface); color: var(--text); font-size: 0.9rem; flex: 1; min-width: 200px; }
  main { max-width: 780px; margin: 0 auto; padding: 1rem 1.5rem 3rem; }
  .card { background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 1rem 1.25rem; margin-bottom: 1rem; }
  .card h2 { font-size: 1.05rem; margin: 0 0 0.35rem; }
  .card h2 a { color: var(--text); text-decoration: none; }
  .card h2 a:hover { color: var(--accent); text-decoration: underline; }
  .post-meta { font-size: 0.8rem; color: var(--text-dim); display: flex; gap: 0.75rem; flex-wrap: wrap; margin-bottom: 0.5rem; }
  .questions { display: flex; gap: 0.4rem; flex-wrap: wrap; }
  .q-chip { font-size: 0.75rem; background: var(--chip-bg); color: var(--chip-text); padding: 0.2rem 0.6rem; border-radius: 999px; text-decoration: none; display: inline-flex; align-items: center; gap: 0.3rem; }
  .diff { width: 0.5rem; height: 0.5rem; border-radius: 50%; display: inline-block; }
  .diff.Easy { background: var(--easy); }
  .diff.Medium { background: var(--medium); }
  .diff.Hard { background: var(--hard); }
  .rank { font-weight: 600; color: var(--text-dim); margin-right: 0.4rem; }
  .thread-list { font-size: 0.8rem; margin-top: 0.5rem; }
  .thread-list a { color: var(--text-dim); display: block; padding: 0.15rem 0; text-decoration: none; }
  .thread-list a:hover { color: var(--accent); text-decoration: underline; }
  .empty { text-align: center; color: var(--text-dim); padding: 3rem 1rem; }
  .count-badge { font-size: 0.75rem; color: var(--text-dim); }
</style>
</head>
<body>
<header>
  <h1>Meta Interview Questions</h1>
  <div class="meta-line" id="metaLine"></div>
  <div class="tabs">
    <button class="tab-btn active" data-tab="threads">By Thread</button>
    <button class="tab-btn" data-tab="questions">Most Recently Asked</button>
  </div>
  <div class="controls">
    <input type="search" id="search" placeholder="Search...">
  </div>
</header>
<main id="list"></main>

<script>
const POSTS = ${postsJson};
const TOP_QUESTIONS = ${topJson};
const GENERATED_AT = ${JSON.stringify(generatedAt)};
let tab = "threads";

function escapeHtml(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
function fmtDate(iso) {
  return new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

function renderThreads(q) {
  let items = POSTS.filter((p) => !q || p.title.toLowerCase().includes(q) || p.matchedQuestions.some((m) => m.title.toLowerCase().includes(q)));
  if (items.length === 0) return '<div class="empty">No matching threads.</div>';
  return items.map((p) => \`
    <article class="card">
      <h2><a href="\${p.url}" target="_blank" rel="noopener">\${escapeHtml(p.title)}</a></h2>
      <div class="post-meta">
        <span>\${escapeHtml(p.author)}</span>
        <span>\${fmtDate(p.createdAt)}</span>
        <span>\${p.viewCount} views</span>
        <span>\${p.upvotes} upvotes</span>
      </div>
      <div class="questions">\${p.matchedQuestions.map((m) => \`
        <a class="q-chip" href="\${m.url}" target="_blank" rel="noopener" title="\${m.matchTypes.join(', ')}">
          <span class="diff \${m.difficulty}"></span>\${m.id}. \${escapeHtml(m.title)}
        </a>
      \`).join("")}</div>
    </article>
  \`).join("");
}

function renderQuestions(q) {
  let items = TOP_QUESTIONS.filter((t) => !q || t.title.toLowerCase().includes(q));
  if (items.length === 0) return '<div class="empty">No matching questions.</div>';
  return items.map((t, i) => \`
    <article class="card">
      <h2><span class="rank">#\${i + 1}</span><a href="\${t.url}" target="_blank" rel="noopener"><span class="diff \${t.difficulty}"></span> \${t.id}. \${escapeHtml(t.title)}</a></h2>
      <div class="count-badge">Last asked \${fmtDate(t.lastAskedAt)} - mentioned in \${t.threads.length} thread(s)</div>
      <div class="thread-list">\${t.threads.map((th) => \`<a href="\${th.url}" target="_blank" rel="noopener">\${escapeHtml(th.title)} - \${fmtDate(th.createdAt)}</a>\`).join("")}</div>
    </article>
  \`).join("");
}

function render() {
  const q = document.getElementById("search").value.trim().toLowerCase();
  const list = document.getElementById("list");
  document.getElementById("metaLine").textContent =
    \`\${POSTS.length} thread(s) with matched questions, \${TOP_QUESTIONS.length} distinct question(s) - generated \${fmtDate(GENERATED_AT)}\`;
  list.innerHTML = tab === "threads" ? renderThreads(q) : renderQuestions(q);
}

document.querySelectorAll(".tab-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    tab = btn.dataset.tab;
    document.querySelectorAll(".tab-btn").forEach((b) => b.classList.toggle("active", b === btn));
    render();
  });
});
document.getElementById("search").addEventListener("input", render);
render();
</script>
</body>
</html>
`;
}

async function main() {
  const args = process.argv.slice(2);
  const limitArg = args.find((a) => a.startsWith("--limit="));
  const daysArg = args.find((a) => a.startsWith("--days="));
  const days = daysArg ? Number(daysArg.split("=")[1]) : null;
  const scanLimit = limitArg ? Number(limitArg.split("=")[1]) : 300;
  const format = args.includes("--csv") ? "csv" : "json";
  const toStdout = args.includes("--stdout");
  const refreshProblems = args.includes("--refresh-problems");
  const includeWeakMatches = args.includes("--include-weak-matches");
  const strongTypes = new Set(["numbered", "url"]);

  // --days=N scans every thread newer than N days ago (no thread-count cap);
  // otherwise falls back to the --limit thread-count cap.
  const fetchOpts = days
    ? { tagSlugs: ["facebook"], keywords: [""], sinceDate: new Date(Date.now() - days * 24 * 60 * 60 * 1000) }
    : { tagSlugs: ["facebook"], keywords: [""], limit: scanLimit };
  // "interview-questions-all-" (not just "interview-questions-") so this
  // prefix isn't a string-prefix of "interview-questions-30d-" etc - both
  // startsWith() matches, which would make the two windows prune each other.
  const outputPrefix = days ? `interview-questions-${days}d-` : "interview-questions-all-";
  const viewerName = days ? `questions-viewer-${days}d.html` : "questions-viewer.html";

  const [rawPosts, problems] = await Promise.all([
    fetchArticles(fetchOpts).then((posts) => attachContent(posts, 5)),
    loadProblemCatalog({ forceRefresh: refreshProblems }),
  ]);

  const findQuestions = buildMatcher(problems);
  const posts = rawPosts
    .filter(isInterviewReport)
    .map((post) => {
      const allMatches = findQuestions(`${post.title}\n${post.content}`);
      const matchedQuestions = includeWeakMatches
        ? allMatches
        : allMatches.filter((q) => q.matchTypes.some((t) => strongTypes.has(t)));
      return { ...post, matchedQuestions };
    })
    .filter((post) => post.matchedQuestions.length > 0);

  const topQuestions = buildTopQuestions(posts);

  const output = format === "csv" ? toCsv(posts) : JSON.stringify(posts, null, 2);

  if (toStdout) {
    console.log(output);
  } else {
    await mkdir(OUTPUT_DIR, { recursive: true });
    const filePath = join(OUTPUT_DIR, `${outputPrefix}${timestampForFilename()}.${format}`);
    await writeFile(filePath, output);
    console.error(`Saved to ${filePath}`);
    await pruneOldOutputs(OUTPUT_DIR, outputPrefix, 1);
  }

  if (!args.includes("--no-viewer")) {
    await mkdir(OUTPUT_DIR, { recursive: true });
    const viewerPath = join(OUTPUT_DIR, viewerName);
    await writeFile(viewerPath, toHtml(posts, topQuestions, new Date().toISOString()));
    console.error(`Viewer updated: ${viewerPath}`);
  }

  const reportCount = rawPosts.filter(isInterviewReport).length;
  console.error(
    `${rawPosts.length} thread(s) tagged Meta -> ${reportCount} look like real interview reports -> ${posts.length} have a high-confidence problem match (${topQuestions.length} distinct problem(s)).`
  );
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
