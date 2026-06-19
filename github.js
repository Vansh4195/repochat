// github.js — fetch a public repo's tree and key file contents via the GitHub API.
// All calls go directly from the browser to api.github.com.

const API = "https://api.github.com";

// Files we never want to load into context (binaries, lockfiles, vendored deps, etc.)
const SKIP_DIRS = [
  "node_modules/", "vendor/", "dist/", "build/", ".git/", "bower_components/",
  "__pycache__/", ".next/", ".nuxt/", "target/", "out/", "coverage/",
  ".venv/", "venv/", "site-packages/", ".idea/", ".vscode/",
];

const SKIP_FILE_RX = /\.(png|jpe?g|gif|svg|ico|webp|bmp|tiff?|mp4|webm|mov|avi|mp3|wav|ogg|flac|woff2?|ttf|eot|otf|pdf|zip|gz|tar|tgz|rar|7z|jar|war|class|wasm|so|dll|dylib|exe|bin|dat|db|sqlite|lock|map|min\.js|min\.css|snap)$/i;

const LOCKFILES = new Set([
  "package-lock.json", "yarn.lock", "pnpm-lock.yaml", "poetry.lock",
  "Pipfile.lock", "composer.lock", "Gemfile.lock", "Cargo.lock", "go.sum",
]);

// Files that strongly describe a repo — pulled first regardless of size budget.
const PRIORITY_RX = /^(readme|contributing|architecture|design|docs?\/|license)/i;

export class GitHubError extends Error {
  constructor(message, status) {
    super(message);
    this.name = "GitHubError";
    this.status = status;
  }
}

// Accepts a full URL, owner/repo, or git URL. Returns { owner, repo }.
export function parseRepo(input) {
  const s = (input || "").trim();
  if (!s) return null;

  // owner/repo shorthand
  const short = s.match(/^([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/);
  if (short && !s.includes("://") && !s.includes("github.com")) {
    return { owner: short[1], repo: short[2] };
  }

  // Any URL containing github.com/owner/repo
  const m = s.match(/github\.com[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:[/#?].*)?$/i);
  if (m) return { owner: m[1], repo: m[2] };

  return null;
}

function headers(token) {
  const h = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (token) h.Authorization = `Bearer ${token}`;
  return h;
}

async function ghFetch(path, token) {
  let res;
  try {
    res = await fetch(`${API}${path}`, { headers: headers(token) });
  } catch (e) {
    throw new GitHubError("Network error reaching GitHub. Check your connection.", 0);
  }

  if (res.status === 403 || res.status === 429) {
    const remaining = res.headers.get("x-ratelimit-remaining");
    if (remaining === "0") {
      throw new GitHubError(
        token
          ? "GitHub rate limit reached even with a token. Wait a bit and retry."
          : "GitHub rate limit reached (60/hour without a token). Add a GitHub token in Settings to raise it to 5,000/hour.",
        res.status
      );
    }
    throw new GitHubError("GitHub denied the request (403). The repo may be private or the token invalid.", res.status);
  }
  if (res.status === 404) {
    throw new GitHubError("Repository not found. Check the owner/name and that it's public.", 404);
  }
  if (!res.ok) {
    throw new GitHubError(`GitHub API error (${res.status}).`, res.status);
  }
  return res;
}

export async function getRepoMeta(owner, repo, token) {
  const res = await ghFetch(`/repos/${owner}/${repo}`, token);
  const data = await res.json();
  return {
    owner,
    repo,
    fullName: data.full_name,
    description: data.description || "",
    defaultBranch: data.default_branch || "main",
    htmlUrl: data.html_url,
    language: data.language,
    stars: data.stargazers_count,
  };
}

// Returns the full recursive tree of blobs (files), filtered to source-like files.
async function getTree(owner, repo, branch, token) {
  const res = await ghFetch(`/repos/${owner}/${repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`, token);
  const data = await res.json();
  const truncated = data.truncated === true;
  const blobs = (data.tree || []).filter((n) => n.type === "blob");
  return { blobs, truncated };
}

function isSkippable(path) {
  const lower = path.toLowerCase();
  if (SKIP_DIRS.some((d) => lower.includes(d))) return true;
  if (LOCKFILES.has(path.split("/").pop())) return true;
  if (SKIP_FILE_RX.test(path)) return true;
  return false;
}

// Score a file for retrieval priority. Lower = loaded earlier.
function fileScore(path) {
  const depth = path.split("/").length;
  let score = depth * 2; // shallower files first
  if (PRIORITY_RX.test(path)) score -= 100; // docs/readme first
  if (/package\.json$|pyproject\.toml$|cargo\.toml$|go\.mod$|composer\.json$|gemfile$/i.test(path)) score -= 40;
  if (/(^|\/)(index|main|app|server|cli)\.[a-z]+$/i.test(path)) score -= 25;
  if (/\.(md|txt|rst)$/i.test(path)) score -= 5;
  if (/(^|\/)(test|tests|spec|__tests__|examples?)\//i.test(path)) score += 30; // tests later
  return score;
}

function decodeBase64Utf8(b64) {
  const clean = b64.replace(/\n/g, "");
  const bin = atob(clean);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
}

async function getBlobContent(owner, repo, sha, token) {
  const res = await ghFetch(`/repos/${owner}/${repo}/git/blobs/${sha}`, token);
  const data = await res.json();
  if (data.encoding === "base64") return decodeBase64Utf8(data.content);
  return data.content || "";
}

/**
 * Build a pragmatic index of the repo: fetch the tree, pick the most relevant
 * files within a size budget, and load their contents.
 *
 * onProgress(message) is called with human-readable status updates.
 * Returns { meta, files: [{path, size, content}], skippedForBudget, truncatedTree }.
 */
export async function buildIndex(owner, repo, token, onProgress = () => {}) {
  onProgress("Fetching repository metadata…");
  const meta = await getRepoMeta(owner, repo, token);

  onProgress("Listing files…");
  const { blobs, truncated } = await getTree(owner, repo, meta.defaultBranch, token);

  const candidates = blobs
    .filter((b) => !isSkippable(b.path))
    .map((b) => ({ path: b.path, sha: b.sha, size: b.size || 0, score: fileScore(b.path) }))
    .sort((a, b) => a.score - b.score);

  // Budget: total ~480 KB of text, individual files capped at 60 KB, max 60 files.
  // This keeps the prompt well within the model's context window for any repo.
  const TOTAL_BUDGET = 480 * 1024;
  const FILE_CAP = 60 * 1024;
  const MAX_FILES = 60;

  const picked = [];
  let used = 0;
  let skippedForBudget = 0;

  for (const c of candidates) {
    if (picked.length >= MAX_FILES) { skippedForBudget++; continue; }
    if (c.size > FILE_CAP) { skippedForBudget++; continue; }
    if (used + c.size > TOTAL_BUDGET) { skippedForBudget++; continue; }
    picked.push(c);
    used += c.size;
  }

  const files = [];
  let done = 0;
  // Fetch in small concurrent batches to stay friendly with rate limits.
  const BATCH = 6;
  for (let i = 0; i < picked.length; i += BATCH) {
    const batch = picked.slice(i, i + BATCH);
    const results = await Promise.all(
      batch.map(async (c) => {
        try {
          const content = await getBlobContent(owner, repo, c.sha, token);
          return { path: c.path, size: c.size, content };
        } catch (e) {
          if (e instanceof GitHubError && (e.status === 403 || e.status === 429)) throw e;
          return null; // skip a single unreadable file, keep going
        }
      })
    );
    for (const r of results) if (r) files.push(r);
    done += batch.length;
    onProgress(`Loading file contents… ${Math.min(done, picked.length)}/${picked.length}`);
  }

  // Restore deterministic, readable order (by path) for the index.
  files.sort((a, b) => a.path.localeCompare(b.path));

  return {
    meta,
    files,
    skippedForBudget,
    truncatedTree: truncated,
    totalBytes: used,
    totalFilesInRepo: candidates.length,
  };
}
