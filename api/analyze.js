// api/analyze.js
//
// POST /api/analyze
// Body:    { "repoUrl": "https://github.com/<owner>/<repo>", "coverageReport"?: string }
// Headers: Authorization: Bearer <supabase access token>   (optional; enables history)
//          X-GitHub-Token: <user's GitHub OAuth token>     (optional; enables PRIVATE repos)
//
// Streams the repo tarball directly into the tar extractor (no .tar.gz
// ever written to disk), runs the prebuilt CMA binary, and stores the
// resulting report JSON in Supabase Storage under the `scans` bucket.
//
// Phase C (private repos): when X-GitHub-Token is present the request MUST
// also carry a valid Supabase session (a private scan has to belong to
// someone). The GitHub token is used for two api.github.com calls and then
// dropped -- never stored, never logged. Private scans are stamped
// visibility:"private" + ownerId and are only readable by that owner
// (see api/scans/[scanId].js). Requests without the header behave exactly
// as they did before Phase C.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, readFile, rm, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { getSupabase, getUserFromRequest, recordUserScan } from "./_lib/supabase.js";
import { recordEvent, repoKey } from "./_lib/events.js";
import { recordRepoLatest } from "./_lib/repoLatest.js";
import { recordScanHistory } from "./_lib/scanHistory.js";
import { admitPrivateRepo, enforceDailyLimit, releaseUsage, shouldRefund } from "./_lib/plans.js";
import { ENGINE_VERSION } from "./_lib/engineVersion.js";
import {
  parseGithubUrl,
  readGithubToken,
  fetchRepoMeta,
  downloadPublicAndExtract,
  downloadAuthedAndExtract,
  RepoTooLargeError,
  GithubAuthError,
  GithubNotFoundError,
  GithubAccessError,
  GithubRateLimitError,
} from "./_lib/github.js";
import { enrichReport } from "./_lib/enrich.js";
import { ENGINE_KILL_GRACE_MS, budgetOverride, engineBudgetMs, sanitizePartial } from "./_lib/partial.js";
import {
  parseLcov,
  mergeCoverageIntoReport,
  CoverageTooLargeError,
  CoverageParseError,
} from "./_lib/coverage.js";

const execFileAsync = promisify(execFile);

const CMA_BINARY = join(process.cwd(), "backend", "bin", "linux-x64-cma");

// vercel.json caps this function at maxDuration: 60. Keep our own deadline a
// few seconds under so we can return a JSON error before Vercel force-kills.
const OVERALL_TIMEOUT_MS = 55_000;
// The analyser is given what is left of this window (see api/_lib/partial.js) and stops early with a
// "partial" report instead of running into it.

class PipelineTimeoutError extends Error {}

// On timeout: reject first (so the caller reports a clean timeout), then abort
// `controller` so the download/extract/analyser stop doing work instead of
// carrying on in the background after the response has gone out.
function withDeadline(promise, ms, controller) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new PipelineTimeoutError("Analysis pipeline exceeded its time budget"));
      controller?.abort();
    }, ms);
    timer.unref?.();
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

// Remove stale scan-* dirs left in /tmp by crashed previous invocations.
// Vercel /tmp persists across warm invocations on the same container, so
// failed cleanups accumulate. Runs opportunistically; errors are swallowed.
async function cleanStaleTmpDirs() {
  try {
    const entries = await readdir("/tmp");
    const STALE_MS = 10 * 60 * 1000; // 10 min
    const now = Date.now();
    await Promise.all(
      entries
        .filter(e => e.startsWith("scan-"))
        .map(async e => {
          const fullPath = join("/tmp", e);
          try {
            const s = await stat(fullPath);
            if (now - s.mtimeMs > STALE_MS) {
              await rm(fullPath, { recursive: true, force: true });
            }
          } catch (_) {}
        })
    );
  } catch (_) {}
}

// Resolves where the source comes from and extracts it into srcDir.
//   No token -> public path (codeload: main, master, then HEAD = default branch).
//   Token    -> GitHub API: repo metadata (private flag + default branch),
//               then the authenticated tarball of the default branch.
// Returns { branch, isPrivate, commit } or null when the public path finds nothing. `commit` is
// the full commit id the tarball was cut from (read from the tar header), or null.
// For a private repo, `admitPrivate` decides before the download whether this user's plan allows it;
// a refusal returns { refused: { status, body } } and nothing is downloaded.
async function fetchSource({ parsed, srcDir, githubToken, signal, admitPrivate }) {
  const info = {};
  if (!githubToken) {
    const branch = await downloadPublicAndExtract(parsed.owner, parsed.repo, srcDir, signal, info);
    return branch ? { branch, isPrivate: false, commit: info.commit ?? null } : null;
  }
  const meta = await fetchRepoMeta(parsed.owner, parsed.repo, githubToken, signal);
  if (meta.isPrivate && admitPrivate) {
    const admission = await admitPrivate();
    if (!admission.ok) return { refused: { status: admission.status, body: admission.body } };
  }
  await downloadAuthedAndExtract(parsed.owner, parsed.repo, meta.defaultBranch, githubToken, srcDir, signal, info);
  return { branch: meta.defaultBranch, isPrivate: meta.isPrivate, commit: info.commit ?? null };
}

async function runPipeline({
  parsed, srcDir, reportPath, scanId, supabase, user, coverageReport, githubToken, signal, startedAt,
  overallMs = OVERALL_TIMEOUT_MS, emitEvent = true, admitPrivate,
}) {
  const source = await fetchSource({ parsed, srcDir, githubToken, signal, admitPrivate });
  if (source?.refused) return source.refused;

  if (!source) {
    return {
      status: 404,
      body: {
        error: `Could not find "${parsed.owner}/${parsed.repo}" on GitHub. ` +
               "Make sure the repo exists and is public, " +
               "or, for a private repo, sign in with GitHub and tick \"Private repo\" (paid plans).",
      },
    };
  }
  const { branch, isPrivate, commit } = source;

  // Whatever the download took is gone; the analyser gets the rest (minus a reserve), or the scan is
  // reported as timed out when too little is left to analyze anything meaningful.
  const computed = engineBudgetMs(Date.now() - startedAt, overallMs);
  if (computed === null) {
    throw new PipelineTimeoutError("No time left to analyze after downloading the repository");
  }
  const override = budgetOverride(process.env.CMA_TIME_BUDGET_MS);
  const budgetMs = override === null ? computed : Math.min(override, computed);

  let cmaResult;
  try {
    cmaResult = await execFileAsync(
      CMA_BINARY,
      [srcDir, "--json", reportPath, "--time-budget-ms", String(budgetMs)],
      { timeout: budgetMs + ENGINE_KILL_GRACE_MS, signal }
    );
  } catch (cmaErr) {
    const stderr = String(cmaErr?.stderr || "");
    if (stderr.includes("No recognized source files found")) {
      return {
        status: 400,
        body: {
          error:
            "No supported source files (C, C++, Python, Java, TypeScript, JavaScript, C#, Go, or PHP) found in this repository.",
        },
      };
    }
    throw cmaErr;
  }

  void cmaResult;

  const report = JSON.parse(await readFile(reportPath, "utf8"));

  // The analyser reports `partial` when its time budget ended the run before every file was reached.
  // Keep only a validated block; a partial scan is a sample, so it never feeds the live badge (below).
  const partial = sanitizePartial(report.partial);
  if (partial) report.partial = partial;
  else delete report.partial;

  // Phase 6d: optional user-uploaded LCOV report, merged into the CMA
  // output before storage. REPO-SIGHT never runs the repo's own test
  // suite (no secure sandbox exists in this stack -- see coverage.js's
  // header comment) -- the user supplies coverage from their own
  // local/CI test run instead. Parse/merge errors are surfaced as 400s;
  // they never fail a scan that otherwise succeeded on its own terms, so
  // a bad coverage paste can't take down an otherwise-good analysis.
  if (typeof coverageReport === "string" && coverageReport.length > 0) {
    const lcovEntries = parseLcov(coverageReport); // throws Coverage{TooLarge,Parse}Error
    mergeCoverageIntoReport(report, lcovEntries, { srcDirPrefix: srcDir });
  } else {
    report.coverageSummary = { available: false };
  }

  // Schema v3 (additive): tier/confidence per violation + ranked fixFirst.
  // Never throws; a ranking problem must not fail an otherwise good scan.
  enrichReport(report);

  const payload = {
    status: "COMPLETED",
    scanId,
    projectName: `${parsed.owner}/${parsed.repo}`,
    // Additive (schemaVersion 2 rule: never break old consumers) -- needed
    // by api/explain-finding.js to re-fetch a single file's current
    // content from GitHub for the "Explain this finding" feature. Scans
    // recorded before this field existed simply won't have it; the
    // frontend treats its absence as "explain not available for this
    // scan" rather than erroring.
    repoOwner: parsed.owner,
    repoName: parsed.repo,
    repoBranch: branch,
    createdAt: new Date().toISOString(),
    // Phase C (additive): "private" scans are readable only by ownerId --
    // enforced in api/scans/[scanId].js. Absent on pre-Phase-C scans, which
    // are treated as public. ownerId is set ONLY for private scans; public
    // and anonymous payloads are byte-identical to before apart from the
    // added "visibility": "public".
    visibility: isPrivate ? "private" : "public",
    ...(isPrivate ? { ownerId: user.id } : {}),
    ...report,
    // Additive (V3 item 5): which engine produced this report. Comparisons (new vs previous scan,
    // new vs baseline) use it to say "the engine changed" instead of "the repo got worse". Set after
    // the spread so the analyser output can never override it. Older stored scans simply lack it.
    engineVersion: ENGINE_VERSION,
  };

  // Private reports live under a "private/" key prefix, not at the bucket
  // root. Reason: every deployment (the production branch AND Version2
  // previews) shares this one bucket, and older deployments serve any
  // "<uuid>.json" root key with no visibility check. They validate the id
  // as a bare UUID, so they can never build a "private/<uuid>.json" key --
  // an owner-only report stays unreachable there even if its id leaks.
  const blobKey = isPrivate ? `private/${scanId}.json` : `${scanId}.json`;
  const { error: uploadError } = await supabase.storage
    .from("scans")
    .upload(blobKey, JSON.stringify(payload), {
      contentType: "application/json",
      upsert: true,
    });

  if (uploadError) throw uploadError;

  // Phase 5: additive only -- anonymous scans (user === null) behave
  // exactly as they did in Phases 0-4. A failure here is logged and
  // swallowed rather than failing a scan that already succeeded and is
  // already durably stored; losing one history-list entry isn't worth
  // turning a working scan into an error for the user.
  if (user) {
    try {
      await recordUserScan(supabase, user.id, scanId, payload, user.fullReportsKept);
    } catch (historyErr) {
      console.error("recordUserScan failed (scan itself still succeeded):", historyErr);
    }
    // Compact trend row (kept long after the full report is evicted). Never throws.
    await recordScanHistory(supabase, {
      userId: user.id,
      repo: repoKey(parsed.owner, parsed.repo),
      scanId,
      commit,
      branch,
      payload,
      partial,
    });
  }
  // Live badge / scorecard pointer: PUBLIC repos only, default branch (that is all a public scan reads).
  // Never for a partial scan: its score describes a sample, and a badge must describe the repo.
  // Never throws.
  if (!isPrivate && !partial) {
    await recordRepoLatest(supabase, { repo: repoKey(parsed.owner, parsed.repo), scanId, payload });
  }

  // Phase 0 baseline event. Never throws. The repo name is stored for PUBLIC repos only. The weekly
  // rescan (runPublicScan below) passes emitEvent: false: it is not a visitor scan and must not
  // inflate the retention baseline.
  if (emitEvent) {
    await recordEvent(supabase, {
      name: "scan_completed",
      userId: user?.id ?? null,
      repo: isPrivate ? null : repoKey(parsed.owner, parsed.repo),
      meta: { kind: "repo", visibility: isPrivate ? "private" : "public", ...(partial ? { partial: true } : {}) },
    });
  }

  return { status: 200, body: { scanId } };
}

// Translates thrown errors into { status, body }. GitHub errors carry fixed,
// token-free messages (see api/_lib/github.js); `code` is an additive field
// the frontend uses to decide whether to prompt a GitHub reconnect.
function classifyError(err) {
  if (err instanceof GithubAuthError) {
    return {
      status: 401,
      body: {
        code: "github_reauth",
        error: "Your GitHub connection expired or was revoked. Reconnect GitHub and try again.",
      },
    };
  }
  if (err instanceof GithubNotFoundError) {
    return {
      status: 404,
      body: {
        code: "github_not_found",
        error:
          "Repository not found. If it's private, the REPO-SIGHT GitHub App must be installed " +
          "on it, and your GitHub account must have access to it.",
      },
    };
  }
  if (err instanceof GithubAccessError) {
    return {
      status: 403,
      body: {
        code: "github_access_denied",
        error:
          "GitHub denied access. If this repo belongs to an organization, the organization " +
          "may need to approve REPO-SIGHT (or you need to authorize it for SAML SSO).",
      },
    };
  }
  if (err instanceof GithubRateLimitError) {
    return {
      status: 429,
      body: {
        code: "github_rate_limit",
        error: "GitHub's API rate limit was reached for your account. Try again in a few minutes.",
      },
    };
  }

  const timedOut =
    err instanceof PipelineTimeoutError ||
    err?.name === "AbortError" ||
    err?.code === "ABORT_ERR" ||
    err?.code === "ETIMEDOUT" ||
    err?.killed;

  const tooLarge = err instanceof RepoTooLargeError || err instanceof CoverageTooLargeError;
  const badCoverage = err instanceof CoverageParseError;

  const message = timedOut
    ? "Analysis timed out — this repo is too large for the ~55s window. Try a smaller repo."
    : tooLarge || badCoverage
    ? err.message
    : err?.message || "Analysis failed.";

  const status = tooLarge ? 413 : badCoverage ? 400 : 500;
  return { status, body: { error: message } };
}

// Weekly rescan (V3 item 6, api/_lib/digest.js): scan one PUBLIC repo exactly like an anonymous
// visitor would, through the same pipeline, so the live badge and scorecard (repo_latest) follow it.
// It records no scan_completed event and no per-user history. `overallMs` is the time this scan may
// take (at most OVERALL_TIMEOUT_MS). Never throws.
//   -> { ok: true, scanId } | { ok: false, reason: "not_found" | "too_large" | "timeout" |
//      "unsupported" | "rate_limited" | "error" }
export async function runPublicScan({ owner, repo, supabase, overallMs = OVERALL_TIMEOUT_MS }) {
  const budget = Math.min(overallMs, OVERALL_TIMEOUT_MS);
  await cleanStaleTmpDirs();
  const scanId = randomUUID();
  const workDir = join("/tmp", `scan-${scanId}`);
  const srcDir = join(workDir, "src");
  const reportPath = join(workDir, "report.json");
  const controller = new AbortController();
  let pipelinePromise = null;
  try {
    await mkdir(srcDir, { recursive: true });
    pipelinePromise = runPipeline({
      parsed: { owner, repo }, srcDir, reportPath, scanId, supabase, user: null,
      coverageReport: undefined, githubToken: undefined,
      signal: controller.signal, startedAt: Date.now(), overallMs: budget, emitEvent: false,
    });
    const result = await withDeadline(pipelinePromise, budget, controller);
    if (result.status === 200) return { ok: true, scanId };
    if (result.status === 404) return { ok: false, reason: "not_found" };
    if (result.status === 400) return { ok: false, reason: "unsupported" };
    return { ok: false, reason: "error" };
  } catch (err) {
    const { status } = classifyError(err);
    console.error("Public rescan failed:", err?.name || "error");
    if (status === 429) return { ok: false, reason: "rate_limited" };
    if (status === 413) return { ok: false, reason: "too_large" };
    if (status === 404 || status === 401 || status === 403) return { ok: false, reason: "not_found" };
    const timedOut = err instanceof PipelineTimeoutError || err?.name === "AbortError" || err?.code === "ETIMEDOUT" || err?.killed;
    return { ok: false, reason: timedOut ? "timeout" : "error" };
  } finally {
    if (pipelinePromise) {
      await Promise.race([
        pipelinePromise.catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 3000).unref?.()),
      ]);
    }
    await rm(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
  }
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.status(405).json({ error: "Method not allowed. Use POST." });
    return;
  }

  const parsed = parseGithubUrl(req.body?.repoUrl);
  if (!parsed) {
    res.status(400).json({
      error: "Provide a valid GitHub repo URL, e.g. https://github.com/owner/repo",
    });
    return;
  }

  const gh = readGithubToken(req);
  if (gh.invalid) {
    res.status(400).json({ error: "Invalid GitHub token." });
    return;
  }
  const githubToken = gh.token;

  // Sweep stale dirs from failed previous invocations before allocating space.
  await cleanStaleTmpDirs();

  const scanId  = randomUUID();
  // Everything lives under workDir — one rm(workDir, recursive) covers all.
  // There is no separate tarPath any more (streaming eliminated it).
  const workDir    = join("/tmp", `scan-${scanId}`);
  const srcDir     = join(workDir, "src");
  const reportPath = join(workDir, "report.json");

  // Aborted by withDeadline() on timeout so a slow scan stops writing to /tmp.
  const controller = new AbortController();
  let pipelinePromise = null;
  let quota = null;
  // Set by admitPrivate when this request takes a new private-repo place; given back if the scan fails.
  let releasePrivate = async () => {};

  try {
    const supabase = getSupabase();
    const user = await getUserFromRequest(req, supabase);

    // A GitHub token without a REPO-SIGHT session can't own its scan, and an
    // unowned private scan would be unreadable by anyone. Refuse up front,
    // before any GitHub call is made with the token.
    if (githubToken && !user) {
      res.status(401).json({
        code: "signin_required",
        error: "Sign in to scan private repositories.",
      });
      return;
    }

    // Daily scan limit for the caller's plan (api/_lib/plans.js). Sends the 429 itself when used up.
    quota = await enforceDailyLimit({ req, res, supabase, user, kind: "scan" });
    if (!quota.ok) return;
    if (user) user.fullReportsKept = quota.limits.fullReportsKept;

    await mkdir(srcDir, { recursive: true });

    const coverageReport = req.body?.coverageReport;

    const admitPrivate = async () => {
      const admission = await admitPrivateRepo({
        supabase, userId: user.id, plan: quota.plan, repo: repoKey(parsed.owner, parsed.repo),
      });
      if (admission.ok) releasePrivate = admission.release;
      return admission;
    };

    const startedAt = Date.now();
    pipelinePromise = runPipeline({
      parsed, srcDir, reportPath, scanId, supabase, user, coverageReport, githubToken,
      signal: controller.signal, startedAt, admitPrivate,
    });
    const result = await withDeadline(pipelinePromise, OVERALL_TIMEOUT_MS, controller);
    if (shouldRefund(result.status)) await releaseUsage(supabase, quota);
    if (result.status >= 400) await releasePrivate();
    res.status(result.status).json(result.body);
  } catch (err) {
    console.error("Analyze error:", err);
    const { status, body } = classifyError(err);
    if (quota?.ok && shouldRefund(status)) await releaseUsage(getSupabase(), quota);
    await releasePrivate();
    res.status(status).json(body);
  } finally {
    // If the deadline fired, the pipeline is still tearing down. Give it a
    // moment to settle so a late write can't recreate workDir after the rm.
    if (pipelinePromise) {
      await Promise.race([
        pipelinePromise.catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 3000).unref?.()),
      ]);
    }
    // Single rm covers everything (no separate tarPath exists any more).
    // maxRetries: a straggling tar write can make the first rm hit ENOTEMPTY.
    await rm(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
  }
}
