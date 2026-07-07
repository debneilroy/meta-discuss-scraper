// Shared LeetCode GraphQL helpers used by both scrape-meta-discuss.mjs and
// scrape-interview-questions.mjs.

export const GRAPHQL_URL = "https://leetcode.com/graphql";
export const PAGE_SIZE = 50;

const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";

const LIST_QUERY = `
query discussPostItems($orderBy: ArticleOrderByEnum, $keywords: [String]!, $tagSlugs: [String!], $skip: Int, $first: Int) {
  ugcArticleDiscussionArticles(orderBy: $orderBy, keywords: $keywords, tagSlugs: $tagSlugs, skip: $skip, first: $first) {
    totalNum
    edges {
      node {
        topicId
        title
        slug
        summary
        createdAt
        hitCount
        isAnonymous
        author { userName realName }
        tags { name slug }
        topic { topLevelCommentCount }
        reactions { count reactionType }
      }
    }
  }
}
`;

const CONTENT_QUERY = `
query articleContent($topicId: ID!) {
  ugcArticleDiscussionArticle(topicId: $topicId) {
    content
  }
}
`;

const PROBLEM_LIST_QUERY = `
query problemsetQuestionList($categorySlug: String, $limit: Int, $skip: Int, $filters: QuestionListFilterInput) {
  problemsetQuestionList: questionList(categorySlug: $categorySlug, limit: $limit, skip: $skip, filters: $filters) {
    total: totalNum
    questions: data {
      difficulty
      frontendQuestionId: questionFrontendId
      title
      titleSlug
    }
  }
}
`;

function authHeaders() {
  const headers = { "Content-Type": "application/json", "User-Agent": USER_AGENT };
  const session = process.env.LEETCODE_SESSION;
  const csrftoken = process.env.CSRFTOKEN;
  if (session && csrftoken) {
    headers["Cookie"] = `LEETCODE_SESSION=${session}; csrftoken=${csrftoken}`;
    headers["x-csrftoken"] = csrftoken;
  }
  return headers;
}

export async function graphql(query, variables) {
  const res = await fetch(GRAPHQL_URL, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ query, variables }),
  });

  if (!res.ok) {
    throw new Error(`GraphQL request failed: ${res.status} ${res.statusText}`);
  }

  const json = await res.json();
  if (json.errors) {
    throw new Error(`GraphQL errors: ${JSON.stringify(json.errors)}`);
  }
  return json.data;
}

function toPost(node) {
  const upvotes = node.reactions.find((r) => r.reactionType === "UPVOTE")?.count ?? 0;
  return {
    id: node.topicId,
    title: node.title,
    url: `https://leetcode.com/discuss/post/${node.topicId}/${node.slug}/`,
    commentCount: node.topic.topLevelCommentCount,
    viewCount: node.hitCount,
    upvotes,
    tags: node.tags.map((t) => t.name),
    author: node.isAnonymous ? "(anonymous)" : node.author.userName ?? node.author.realName ?? "(unknown)",
    createdAt: node.createdAt,
  };
}

// If `sinceDate` is given, pages through MOST_RECENT results and stops as
// soon as it reaches a post older than that date (everything is sorted
// newest-first, so once we're past the window there's nothing more to
// find). Otherwise stops once `limit` posts have been collected.
export async function fetchArticles({ tagSlugs, keywords, limit = Infinity, sinceDate = null }) {
  const posts = [];
  let skip = 0;

  while (posts.length < limit) {
    const first = Math.min(PAGE_SIZE, limit === Infinity ? PAGE_SIZE : limit - posts.length);
    const { ugcArticleDiscussionArticles } = await graphql(LIST_QUERY, {
      orderBy: "MOST_RECENT",
      keywords,
      tagSlugs,
      skip,
      first,
    });
    if (ugcArticleDiscussionArticles.edges.length === 0) break;

    for (const edge of ugcArticleDiscussionArticles.edges) {
      const post = toPost(edge.node);
      if (sinceDate && new Date(post.createdAt) < sinceDate) {
        return posts;
      }
      posts.push(post);
    }

    skip += ugcArticleDiscussionArticles.edges.length;
    if (skip >= ugcArticleDiscussionArticles.totalNum) break;
  }

  return posts;
}

export async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;

  async function worker() {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  }

  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

export async function fetchContent(id) {
  const { ugcArticleDiscussionArticle } = await graphql(CONTENT_QUERY, { topicId: Number(id) });
  return ugcArticleDiscussionArticle?.content ?? "";
}

export async function attachContent(posts, concurrency) {
  const contents = await mapWithConcurrency(posts, concurrency, (post) => fetchContent(post.id));
  return posts.map((post, i) => ({ ...post, content: contents[i] }));
}

export async function scrapeMetaDiscuss({ limit, keywords, perSourceLimit, sinceDate = null }) {
  const perSourceOpts = sinceDate ? { limit: Infinity, sinceDate } : { limit: perSourceLimit };
  const [tagResults, ...keywordResults] = await Promise.all([
    fetchArticles({ tagSlugs: ["facebook"], keywords: [""], ...perSourceOpts }),
    ...keywords.map((keyword) => fetchArticles({ tagSlugs: [], keywords: [keyword], ...perSourceOpts })),
  ]);

  const byId = new Map();
  for (const post of [tagResults, ...keywordResults].flat()) {
    byId.set(post.id, post);
  }

  const sorted = [...byId.values()].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  return sinceDate ? sorted : sorted.slice(0, limit);
}

// Fetches LeetCode's full official problem catalog (title/number/slug/difficulty)
// used as ground truth for detecting real problem mentions inside post text.
export async function fetchProblemCatalog() {
  const problems = [];
  let skip = 0;
  const limit = 1000;

  while (true) {
    const { problemsetQuestionList } = await graphql(PROBLEM_LIST_QUERY, {
      categorySlug: "",
      skip,
      limit,
      filters: {},
    });
    problems.push(...problemsetQuestionList.questions);
    skip += problemsetQuestionList.questions.length;
    if (problemsetQuestionList.questions.length === 0 || skip >= problemsetQuestionList.total) break;
  }

  return problems;
}

// Deletes older timestamped output files, keeping only the most recent
// `keep` per prefix (e.g. "meta-discuss-"), so output/ doesn't accumulate
// one file per run forever.
export async function pruneOldOutputs(dir, prefix, keep = 1) {
  const { readdir, unlink } = await import("node:fs/promises");
  const { join } = await import("node:path");

  let entries;
  try {
    entries = await readdir(dir);
  } catch {
    return;
  }

  const matches = entries.filter((f) => f.startsWith(prefix)).sort();
  const toDelete = matches.slice(0, Math.max(0, matches.length - keep));
  await Promise.all(toDelete.map((f) => unlink(join(dir, f)).catch(() => {})));
}

export function timestampForFilename() {
  return new Date().toISOString().replace(/:/g, "-").replace(/\..+/, "");
}

export function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
