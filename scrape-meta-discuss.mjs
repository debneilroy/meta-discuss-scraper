#!/usr/bin/env node
// Scrapes LeetCode discuss for Meta/Facebook interview threads via LeetCode's
// current GraphQL API - the same one leetcode.com/discuss/topic/facebook/
// itself calls client-side (found by capturing that page's network traffic
// with a real browser). The discuss HTML pages sit behind Cloudflare bot
// protection, but this GraphQL endpoint does not - it works from a plain
// unauthenticated request.
//
// Two search strategies, merged and deduped, both ordered MOST_RECENT:
//   1. tagSlugs: ["facebook"] - posts tagged with the Meta company tag
//   2. keywords: [...]        - full-text search across all of discuss,
//      regardless of tag, to catch posts the tag missed
//
// By default also fetches each post's full body text (one extra request per
// post, via the `ugcArticleDiscussionArticle(topicId)` query) - pass
// --no-content to skip that and get list metadata only.
//
// By default writes a timestamped output file into ./output next to this
// script - pass --stdout to print to stdout instead (e.g. for piping).
//
// Also (re)writes ./output/viewer.html each run - a self-contained page
// (search/sort/tag-filter, expandable post content) - open it in a browser
// to read the results. Pass --no-viewer to skip regenerating it.

import { writeFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { scrapeMetaDiscuss, attachContent, timestampForFilename, escapeHtml, pruneOldOutputs } from "./lib.mjs";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const OUTPUT_DIR = join(SCRIPT_DIR, "output");

function toCsv(posts, includeContent) {
  const header = ["id", "title", "author", "createdAt", "viewCount", "upvotes", "commentCount", "tags", "url"];
  if (includeContent) header.push("content");
  const escape = (v) => `"${String(v).replace(/"/g, '""')}"`;
  const rows = posts.map((p) => {
    const row = [p.id, p.title, p.author, p.createdAt, p.viewCount, p.upvotes, p.commentCount, p.tags.join("|"), p.url];
    if (includeContent) row.push(p.content);
    return row.map(escape).join(",");
  });
  return [header.join(","), ...rows].join("\n");
}

function toHtml(posts, generatedAt) {
  const dataJson = JSON.stringify(posts).replace(/</g, "\\u003c");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Meta Discuss Threads</title>
<style>
  :root {
    --bg: #f7f7f8; --surface: #ffffff; --text: #1c1e21; --text-dim: #65676b;
    --border: #e4e6eb; --accent: #1877f2; --chip-bg: #eef2ff; --chip-text: #3949ab;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #18191a; --surface: #242526; --text: #e4e6eb; --text-dim: #b0b3b8;
      --border: #3a3b3c; --accent: #4599ff; --chip-bg: #2a2f45; --chip-text: #9fb4ff;
    }
  }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif; background: var(--bg); color: var(--text); }
  header { position: sticky; top: 0; background: var(--bg); padding: 1.25rem 1.5rem 0.75rem; border-bottom: 1px solid var(--border); z-index: 10; }
  h1 { font-size: 1.25rem; margin: 0 0 0.75rem; }
  .meta-line { font-size: 0.8rem; color: var(--text-dim); margin-bottom: 0.75rem; }
  .controls { display: flex; gap: 0.5rem; flex-wrap: wrap; margin-bottom: 0.75rem; }
  input[type="search"], select { padding: 0.5rem 0.75rem; border-radius: 8px; border: 1px solid var(--border); background: var(--surface); color: var(--text); font-size: 0.9rem; }
  input[type="search"] { flex: 1; min-width: 200px; }
  main { max-width: 780px; margin: 0 auto; padding: 1rem 1.5rem 3rem; }
  .post { background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 1rem 1.25rem; margin-bottom: 1rem; }
  .post h2 { font-size: 1.05rem; margin: 0 0 0.35rem; }
  .post h2 a { color: var(--text); text-decoration: none; }
  .post h2 a:hover { color: var(--accent); text-decoration: underline; }
  .post-meta { font-size: 0.8rem; color: var(--text-dim); display: flex; gap: 0.75rem; flex-wrap: wrap; margin-bottom: 0.5rem; }
  .tags { display: flex; gap: 0.35rem; flex-wrap: wrap; margin-bottom: 0.5rem; }
  .tag { font-size: 0.75rem; background: var(--chip-bg); color: var(--chip-text); padding: 0.15rem 0.55rem; border-radius: 999px; cursor: pointer; user-select: none; }
  .tag.active { outline: 2px solid var(--accent); }
  .summary { font-size: 0.9rem; color: var(--text-dim); margin: 0; }
  .content { font-size: 0.9rem; white-space: pre-wrap; margin-top: 0.6rem; border-top: 1px solid var(--border); padding-top: 0.6rem; display: none; }
  .content.open { display: block; }
  .toggle { background: none; border: none; color: var(--accent); font-size: 0.85rem; cursor: pointer; padding: 0.35rem 0; }
  .empty { text-align: center; color: var(--text-dim); padding: 3rem 1rem; }
</style>
</head>
<body>
<header>
  <h1>Meta / Facebook Discuss Threads</h1>
  <div class="meta-line" id="metaLine"></div>
  <div class="controls">
    <input type="search" id="search" placeholder="Search title or content...">
    <select id="sort">
      <option value="newest">Newest first</option>
      <option value="views">Most viewed</option>
      <option value="upvotes">Most upvoted</option>
      <option value="comments">Most commented</option>
    </select>
  </div>
</header>
<main id="list"></main>

<script>
const POSTS = ${dataJson};
const GENERATED_AT = ${JSON.stringify(generatedAt)};

let activeTag = null;

function fmtDate(iso) {
  return new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

function render() {
  const q = document.getElementById("search").value.trim().toLowerCase();
  const sort = document.getElementById("sort").value;

  let items = POSTS.filter((p) => {
    if (activeTag && !p.tags.includes(activeTag)) return false;
    if (!q) return true;
    return p.title.toLowerCase().includes(q) || (p.content || "").toLowerCase().includes(q);
  });

  const sorters = {
    newest: (a, b) => new Date(b.createdAt) - new Date(a.createdAt),
    views: (a, b) => b.viewCount - a.viewCount,
    upvotes: (a, b) => b.upvotes - a.upvotes,
    comments: (a, b) => b.commentCount - a.commentCount,
  };
  items = items.slice().sort(sorters[sort]);

  const list = document.getElementById("list");
  document.getElementById("metaLine").textContent =
    \`\${items.length} of \${POSTS.length} thread(s) - generated \${fmtDate(GENERATED_AT)}\`;

  if (items.length === 0) {
    list.innerHTML = '<div class="empty">No matching threads.</div>';
    return;
  }

  list.innerHTML = items.map((p, i) => \`
    <article class="post">
      <h2><a href="\${p.url}" target="_blank" rel="noopener">\${escapeHtml(p.title)}</a></h2>
      <div class="post-meta">
        <span>\${escapeHtml(p.author)}</span>
        <span>\${fmtDate(p.createdAt)}</span>
        <span>\${p.viewCount} views</span>
        <span>\${p.upvotes} upvotes</span>
        <span>\${p.commentCount} comments</span>
      </div>
      <div class="tags">\${p.tags.map((t) => \`<span class="tag \${t === activeTag ? "active" : ""}" data-tag="\${escapeHtml(t)}">\${escapeHtml(t)}</span>\`).join("")}</div>
      \${p.content ? \`
        <button class="toggle" data-idx="\${i}">Show full post &#9662;</button>
        <div class="content" id="content-\${i}">\${escapeHtml(p.content)}</div>
      \` : \`<p class="summary">\${escapeHtml(p.summary || "")}</p>\`}
    </article>
  \`).join("");

  list.querySelectorAll(".tag").forEach((el) => {
    el.addEventListener("click", () => {
      const tag = el.dataset.tag;
      activeTag = activeTag === tag ? null : tag;
      render();
    });
  });

  list.querySelectorAll(".toggle").forEach((btn) => {
    btn.addEventListener("click", () => {
      const content = document.getElementById("content-" + btn.dataset.idx);
      const open = content.classList.toggle("open");
      btn.innerHTML = open ? "Hide full post &#9652;" : "Show full post &#9662;";
    });
  });
}

function escapeHtml(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

document.getElementById("search").addEventListener("input", render);
document.getElementById("sort").addEventListener("change", render);
render();
</script>
</body>
</html>
`;
}

async function main() {
  const args = process.argv.slice(2);
  const limitArg = args.find((a) => a.startsWith("--limit="));
  const limit = limitArg ? Number(limitArg.split("=")[1]) : 50;
  const format = args.includes("--csv") ? "csv" : "json";
  const keywordsArg = args.find((a) => a.startsWith("--keywords="));
  const keywords = keywordsArg ? keywordsArg.split("=")[1].split(",") : ["Meta", "Facebook"];
  const includeContent = !args.includes("--no-content");
  const toStdout = args.includes("--stdout");

  let posts = await scrapeMetaDiscuss({ limit, keywords, perSourceLimit: Math.max(limit, 100) });

  if (includeContent) {
    posts = await attachContent(posts, 5);
  }

  const output = format === "csv" ? toCsv(posts, includeContent) : JSON.stringify(posts, null, 2);

  if (toStdout) {
    console.log(output);
  } else {
    await mkdir(OUTPUT_DIR, { recursive: true });
    const filePath = join(OUTPUT_DIR, `meta-discuss-${timestampForFilename()}.${format}`);
    await writeFile(filePath, output);
    console.error(`Saved to ${filePath}`);
    await pruneOldOutputs(OUTPUT_DIR, "meta-discuss-", 1);
  }

  if (!args.includes("--no-viewer")) {
    await mkdir(OUTPUT_DIR, { recursive: true });
    const viewerPath = join(OUTPUT_DIR, "viewer.html");
    await writeFile(viewerPath, toHtml(posts, new Date().toISOString()));
    console.error(`Viewer updated: ${viewerPath}`);
  }

  const newest = posts[0]?.createdAt ?? "n/a";
  console.error(`Fetched ${posts.length} post(s) from ${1 + keywords.length} source queries. Newest: ${newest}`);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
