// dsh-pr-checks — host half (server).
//
// Discovers the open PRs of the git repositories in the DSH workspaces and
// exposes the status/progress of their checks (GitHub Actions) at
// GET /api/pr-checks. The sidebar widget consumes this route.
//
// Optional config (via cordis.patch.yml):
//   cacheMs: number            — response cache in ms (default 10000)
//   includeAllAuthors: boolean — false (default) lists only the gh user's PRs
//   authors: string[]          — logins to filter by (default: the gh user)
//   repos: string[]            — extra owner/repo pairs, outside the workspaces
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const execFileAsync = promisify(execFile);

const name = "pr-checks";
const inject = ["webServer"];

/** Directories that are never scanned when looking for repositories. */
const GIT_SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  ".cache",
  ".local",
  ".dsh",
  ".npm",
  ".mise",
  "dist",
  "bin",
  "obj",
  "backups",
  "vendor",
  ".terraform",
  ".venv",
  "venv"
]);
/** Maximum depth for scanning repositories inside a workspace. */
const MAX_WALK_DEPTH = 4;
/** PR fields requested from gh. */
const PR_FIELDS = "number,title,url,isDraft,headRefName,author,statusCheckRollup";

function dshHome() {
  return process.env.DSH_HOME ?? join(homedir(), ".dsh");
}

/** Reads ~/.dsh/storages/workspace.json → [{ id, title, path }]. */
async function loadWorkspaces() {
  try {
    const raw = await readFile(join(dshHome(), "storages", "workspace.json"), "utf8");
    const store = JSON.parse(raw);
    const workspaces = store?.tables?.workspaces ?? {};
    const ids = Array.isArray(store?.global?.workspaceIds) ? store.global.workspaceIds : [];
    const list = Object.entries(workspaces)
      .map(([id, ws]) => ({ id, title: ws.title ?? id, path: ws.path }))
      .filter((ws) => typeof ws.path === "string" && ws.path.length > 0);
    const byId = new Map(list.map((ws) => [ws.id, ws]));
    // Stable order: the order recorded in the storage.
    const ordered = ids.map((id) => byId.get(id)).filter((ws) => ws !== undefined);
    for (const ws of list) if (!ordered.includes(ws)) ordered.push(ws);
    return ordered;
  } catch {
    return [];
  }
}

async function isGitDir(dir) {
  try {
    await stat(join(dir, ".git"));
    return true;
  } catch {
    return false;
  }
}

/** Scans `root` for directories that are git checkouts (without descending into them). */
async function walkRepos(root, depth, out) {
  if (depth > MAX_WALK_DEPTH) return;
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || GIT_SKIP_DIRS.has(entry.name)) continue;
    const child = join(root, entry.name);
    if (await isGitDir(child)) {
      out.push(child);
      continue;
    }
    await walkRepos(child, depth + 1, out);
  }
}

/** Extracts "owner/repo" from a GitHub remote URL; null for other hosts. */
function parseGithubRemote(url) {
  if (typeof url !== "string") return null;
  let match = url.match(/^https?:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/);
  if (match) return `${match[1]}/${match[2]}`;
  match = url.match(/^git@github\.com:([^/]+)\/([^/]+?)(?:\.git)?$/);
  if (match) return `${match[1]}/${match[2]}`;
  match = url.match(/^ssh:\/\/git@github\.com\/([^/]+)\/([^/]+?)(?:\.git)?$/);
  if (match) return `${match[1]}/${match[2]}`;
  return null;
}

async function repoRemote(dir) {
  try {
    const { stdout } = await execFileAsync("git", ["-C", dir, "remote", "get-url", "origin"], {
      timeout: 5000
    });
    return stdout.trim();
  } catch {
    return null;
  }
}

let cachedUser = undefined;
/** Login of the authenticated gh user (cached). */
async function ghUser() {
  if (cachedUser !== undefined) return cachedUser;
  try {
    const { stdout } = await execFileAsync("gh", ["api", "user", "--jq", ".login"], {
      timeout: 8000
    });
    cachedUser = stdout.trim();
  } catch {
    cachedUser = "";
  }
  return cachedUser;
}

/**
* Normalizes a PR from `gh pr list --json statusCheckRollup`:
* each item becomes { name, status, conclusion } and the PR gets done/total.
*/
function normalizePr(pr) {
  const rollup = Array.isArray(pr.statusCheckRollup) ? pr.statusCheckRollup : [];
  const checks = rollup.map((item) => {
    const isRun = item.__typename === "CheckRun";
    const conclusion = isRun ? (item.conclusion ?? "") : (item.state ?? "");
    return {
      name: item.name ?? item.context ?? item.__typename ?? "check",
      status: isRun ? (item.status ?? "COMPLETED") : "COMPLETED",
      conclusion: conclusion === "" || conclusion === null ? null : String(conclusion).toUpperCase()
    };
  });
  const total = checks.length;
  const done = checks.filter((check) => check.status === "COMPLETED").length;
  return {
    number: pr.number,
    title: pr.title,
    url: pr.url,
    draft: pr.isDraft === true,
    headRefName: pr.headRefName,
    checks,
    done,
    total
  };
}

/** Fetches the open PRs of a repository; null on error (inaccessible repository). */
async function fetchRepoPrs(ownerRepo, author, includeAll) {
  const args = ["pr", "list", "--repo", ownerRepo, "--state", "open", "--json", PR_FIELDS];
  if (!includeAll && author !== "") args.push("--author", author);
  try {
    const { stdout } = await execFileAsync("gh", args, { timeout: 20000, maxBuffer: 16 * 1024 * 1024 });
    const prs = JSON.parse(stdout);
    return (Array.isArray(prs) ? prs : []).map(normalizePr);
  } catch {
    return null;
  }
}

/** Bounded concurrency over an async list. */
async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index], index);
    }
  }
  const workers = [];
  for (let i = 0; i < Math.min(limit, items.length); i++) workers.push(worker());
  await Promise.all(workers);
  return results;
}

/** Short friendly repository name (e.g. "gif-cti", "my-repo"). */
function shortRepoName(ownerRepo) {
  const repo = ownerRepo.split("/")[1] ?? ownerRepo;
  return repo;
}

/** Collects workspaces → projects → PRs with checks. */
async function collect(config) {
  const workspaces = await loadWorkspaces();

  // 1. Finds the git repositories of each workspace (deduped by owner/repo).
  const reposByKey = new Map(); // owner/repo -> { dir, workspaceId, workspaceTitle }
  for (const ws of workspaces) {
    const roots = [];
    if (await isGitDir(ws.path)) {
      roots.push(ws.path);
    } else {
      await walkRepos(ws.path, 1, roots);
    }
    for (const dir of roots) {
      const remote = await repoRemote(dir);
      const key = parseGithubRemote(remote);
      if (key === null) continue;
      if (!reposByKey.has(key)) {
        reposByKey.set(key, { dir, workspaceId: ws.id, workspaceTitle: ws.title });
      }
    }
  }

  // 2. Extra repos via config.
  const extraRepos = Array.isArray(config.repos) ? config.repos : [];
  for (const repo of extraRepos) {
    const key = parseGithubRemote(repo);
    if (key !== null && !reposByKey.has(key)) {
      reposByKey.set(key, { dir: null, workspaceId: "__extras__", workspaceTitle: "Repositories" });
    }
  }

  // 3. Fetches the PRs (author = the gh user, unless includeAllAuthors).
  const includeAll = config.includeAllAuthors === true;
  let author = "";
  if (!includeAll) {
    const configured = Array.isArray(config.authors) && config.authors.length > 0
      ? config.authors[0]
      : "";
    author = configured !== "" ? configured : await ghUser();
  }

  const entries = [...reposByKey.entries()];
  const results = await mapLimit(entries, 4, async ([key, meta]) => ({
    key,
    meta,
    prs: await fetchRepoPrs(key, author, includeAll)
  }));

  // 4. Groups by workspace, keeping only projects with at least one PR.
  const byWorkspace = new Map();
  for (const { key, meta, prs } of results) {
    if (!Array.isArray(prs) || prs.length === 0) continue;
    let bucket = byWorkspace.get(meta.workspaceId);
    if (bucket === undefined) {
      bucket = { id: meta.workspaceId, title: meta.workspaceTitle, projects: [] };
      byWorkspace.set(meta.workspaceId, bucket);
    }
    bucket.projects.push({
      name: shortRepoName(key),
      repo: key,
      dir: meta.dir,
      prs: prs.sort((a, b) => b.number - a.number)
    });
  }

  const list = [...byWorkspace.values()];
  for (const ws of list) ws.projects.sort((a, b) => a.name.localeCompare(b.name));
  // Workspaces with PRs first, then the others in the storage order.
  list.sort((a, b) => {
    const aIdx = workspaces.findIndex((ws) => ws.id === a.id);
    const bIdx = workspaces.findIndex((ws) => ws.id === b.id);
    const aRank = aIdx === -1 ? Number.MAX_SAFE_INTEGER : aIdx;
    const bRank = bIdx === -1 ? Number.MAX_SAFE_INTEGER : bIdx;
    return aRank - bRank;
  });

  return { generatedAt: Date.now(), workspaces: list };
}

// Simple time-window cache; avoids hammering gh on every widget poll.
let cache = { at: 0, payload: null, inflight: null };

async function getPayload(config) {
  const cacheMs = Number.isFinite(config?.cacheMs) ? config.cacheMs : 10000;
  const now = Date.now();
  if (cache.payload !== null && now - cache.at < cacheMs) return cache.payload;
  if (cache.inflight !== null) return cache.inflight;
  cache.inflight = collect(config ?? {})
    .then((payload) => {
      cache.payload = payload;
      cache.at = Date.now();
      cache.inflight = null;
      return payload;
    })
    .catch((error) => {
      cache.inflight = null;
      throw error;
    });
  return cache.inflight;
}

/**
* Cordis plugin: registers the GET /api/pr-checks route.
* @param ctx - host context with webServer.
* @param config - optional entry config (cacheMs, includeAllAuthors, authors, repos).
*/
function apply(ctx, config = {}) {
  ctx.effect(() => ctx.webServer.register({
    kind: "exact",
    path: "/api/pr-checks",
    handler: async (req, res) => {
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.writeHead(405, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "method not allowed" }));
        return;
      }
      try {
        const payload = await getPayload(config);
        res.writeHead(200, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store"
        });
        res.end(JSON.stringify(payload));
      } catch (error) {
        res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({
          error: error instanceof Error ? error.message : String(error)
        }));
      }
    }
  }), "pr-checks: GET /api/pr-checks route");
}

export { apply, inject, name };
