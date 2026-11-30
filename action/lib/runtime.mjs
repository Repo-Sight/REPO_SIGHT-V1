// action/lib/runtime.mjs
//
// REPO-SIGHT GitHub Action / CLI (V3 plan, item 7): the part that touches the machine: git, the
// prebuilt engine binary, the GitHub REST API. Every command runs through execFile with an argument
// list, never a shell, so a branch name or a path cannot become a command.
import { execFile } from "node:child_process";
import { chmodSync, existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { COMMENT_MARKER } from "./core.mjs";

const execFileAsync = promisify(execFile);
const GIT_ENV = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" };
const SHA_RE = /^[0-9a-f]{40}$/i;
// A ref name the user typed: letters, digits and the usual git punctuation, never a leading "-".
const REF_RE = /^(?!-)[A-Za-z0-9._\/@{}~^-]{1,200}$/;
export const ENGINE_TIMEOUT_MS = 10 * 60 * 1000;

export class UserError extends Error {}

async function git(cwd, args, opts = {}) {
  const { stdout } = await execFileAsync("git", args, { cwd, env: GIT_ENV, maxBuffer: 16 * 1024 * 1024, timeout: 120_000, ...opts });
  return String(stdout).trim();
}

export async function gitTopLevel(cwd) {
  try {
    return await git(cwd, ["rev-parse", "--show-toplevel"]);
  } catch {
    throw new UserError("This directory is not inside a git repository. Run actions/checkout before REPO-SIGHT.");
  }
}

/** Commit sha for a ref or sha, or null when it is not in this clone. */
async function commitOf(cwd, ref) {
  try {
    return await git(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  } catch {
    return null;
  }
}

/**
 * Makes sure the base commit exists locally and returns its sha, or null (the caller then reports
 * "no base" instead of failing). A shallow checkout has only the merge commit, so a missing 40-hex sha
 * is fetched once, by sha, depth 1.
 */
export async function ensureBase(cwd, ref) {
  if (!SHA_RE.test(ref) && !REF_RE.test(ref)) throw new UserError(`"${String(ref).slice(0, 60)}" is not a valid git ref.`);
  let sha = await commitOf(cwd, ref);
  if (!sha && SHA_RE.test(ref)) {
    try {
      await git(cwd, ["fetch", "--no-tags", "--depth=1", "origin", ref], { timeout: 60_000 });
    } catch {
      // handled below: no base
    }
    sha = await commitOf(cwd, ref);
  }
  return sha;
}

/** Checks the base commit out into its own directory next to (not inside) the work tree. */
export async function addBaseTree(top, sha) {
  const parent = await mkdtemp(join(process.env.RUNNER_TEMP || tmpdir(), "repo-sight-base-"));
  const dir = join(parent, "tree");
  await git(top, ["worktree", "add", "--detach", "--force", dir, sha], { timeout: 180_000 });
  return {
    dir,
    async remove() {
      await git(top, ["worktree", "remove", "--force", dir]).catch(() => {});
      await rm(parent, { recursive: true, force: true }).catch(() => {});
    },
  };
}

export async function outputDir(env) {
  const dir = join(env.RUNNER_TEMP || tmpdir(), "repo-sight");
  await mkdir(dir, { recursive: true });
  return dir;
}

/**
 * Runs the prebuilt engine on `dir`. -> parsed report, or null when the directory holds no source
 * file the engine supports (it exits 1 with "No recognized source files" and writes no report).
 */
export async function runEngine({ bin, dir, outFile }) {
  if (!existsSync(bin)) throw new UserError(`The REPO-SIGHT engine was not found at ${bin}.`);
  try {
    chmodSync(bin, 0o755);
  } catch {
    // read-only checkout: it may already be executable
  }
  let stderr = "";
  let stdout = "";
  try {
    const r = await execFileAsync(bin, [dir, "--json", outFile], { maxBuffer: 256 * 1024 * 1024, timeout: ENGINE_TIMEOUT_MS });
    stdout = String(r.stdout);
  } catch (err) {
    stdout = String(err?.stdout ?? "");
    stderr = String(err?.stderr ?? "");
    if (/No recognized source files/i.test(stdout + stderr)) return null;
    throw new UserError(`The REPO-SIGHT engine failed${err?.killed ? " (timed out)" : ""}: ${(stderr || stdout || err?.message || "").slice(0, 300)}`);
  }
  if (!existsSync(outFile)) return null;
  try {
    return JSON.parse(readFileSync(outFile, "utf8"));
  } catch {
    throw new UserError("The REPO-SIGHT engine wrote a report that could not be read.");
  }
}

// ---- GitHub REST: one comment, created once and then updated ------------------------------------------

/**
 * Creates the REPO-SIGHT comment on the pull request, or updates the one a previous run left.
 * -> "created" | "updated" | "failed". Never throws: a comment is a courtesy and must not fail a build.
 * A token without pull-requests: write (forks, restricted workflows) is a normal "failed".
 */
export async function upsertComment({ fetchImpl, token, apiUrl, repo, pr, body }) {
  const base = `${apiUrl.replace(/\/+$/, "")}/repos/${repo}`;
  const headers = { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "Content-Type": "application/json" };
  const call = (method, url, payload) =>
    fetchImpl(url, { method, headers, body: payload ? JSON.stringify(payload) : undefined, signal: AbortSignal.timeout(20_000) });
  try {
    let existing = null;
    for (let page = 1; page <= 5 && !existing; page += 1) {
      const res = await call("GET", `${base}/issues/${pr}/comments?per_page=100&page=${page}`);
      if (!res.ok) break;
      const list = await res.json();
      if (!Array.isArray(list)) break;
      existing = list.find((c) => typeof c?.body === "string" && c.body.includes(COMMENT_MARKER)) ?? null;
      if (list.length < 100) break;
    }
    if (existing) {
      const res = await call("PATCH", `${base}/issues/comments/${existing.id}`, { body });
      if (res.ok) return "updated";
    }
    const res = await call("POST", `${base}/issues/${pr}/comments`, { body });
    return res.ok ? "created" : "failed";
  } catch {
    return "failed";
  }
}
