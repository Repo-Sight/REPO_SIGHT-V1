// action/repo-sight.mjs
//
// REPO-SIGHT GitHub Action / CLI (V3 plan, Phase 3 item 7): runs on the runner, never uploads
// code. Reads inputs from env (or argv for local testing), scans the workspace with the existing
// analyzer, optionally compares against a base ref, posts/updates one PR comment, writes a JSON
// report and a SARIF 2.1.0 file, and sets action outputs.

import { appendFileSync, existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { cycleChanges } from "../api/_lib/cycles.js";
import { parseUnifiedDiff } from "../api/_lib/diff.js";
import { enrichReport } from "../api/_lib/enrich.js";
import { ENGINE_VERSION } from "../api/_lib/engineVersion.js";
import { buildSarif } from "../api/_lib/sarif.js";
import { cleanText, code, COMMENT_MARKER, compareReports, relativize } from "./lib/core.mjs";
import { CONFIG_FILE, ConfigError, MAX_CONFIG_BYTES, parseConfig } from "./lib/config.mjs";
import { dropSkippedRules, evaluateGate, NO_GATE } from "./lib/gates.mjs";
import { pathMatcher } from "./lib/glob.mjs";
import {
  buildComment,
  buildGateAnnotations,
  buildAnnotations,
  commentMode,
  discoverBase,
  ensureGitDir,
  findExistingComment,
  git,
  hotspotsTouched,
  isShallowRepo,
  loadReportFromRef,
  parseBool,
  parseEvent,
  parseMaxFindings,
  readDiff,
  runScan,
  upsertComment,
  writeOutputs,
  writeSummary,
} from "./lib/io.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");

/** True when `target` is inside `root` (or equal to it). Uses realpath so symlinks cannot escape. */
export function isInside(root, target) {
  const realRoot = realpathSync(root);
  const realTarget = realpathSync(target);
  const rel = relative(realRoot, realTarget);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !rel.startsWith("../"));
}

/** Parse CLI flags (--key value or --key=value). Kept small: the Action uses env vars. */
export function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) continue;
    const eq = arg.indexOf("=");
    if (eq !== -1) {
      out[arg.slice(2, eq)] = arg.slice(eq + 1);
    } else if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) {
      out[arg.slice(2)] = argv[i + 1];
      i += 1;
    } else {
      out[arg.slice(2)] = "true";
    }
  }
  return out;
}

/** Load and validate repo-sight.yml from the workspace root. Missing file -> null (no gate). */
export function loadConfig(workspaceRoot) {
  const file = join(workspaceRoot, CONFIG_FILE);
  if (!existsSync(file)) return null;
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    throw new ConfigError(`Cannot read ${CONFIG_FILE}: ${err?.message ?? err}`);
  }
  if (Buffer.byteLength(text, "utf8") > MAX_CONFIG_BYTES) {
    throw new ConfigError(`${CONFIG_FILE} is larger than ${MAX_CONFIG_BYTES} bytes.`);
  }
  return parseConfig(text);
}

/** True when `p` is the config file itself or inside `.git` (so temp scan copies do not carry them). */
const isMetaPath = (relPath) => relPath === CONFIG_FILE || relPath === ".git" || relPath.startsWith(".git/");

/**
 * Scan `targetDir` with `config.ignore` excluded. When there are no ignore patterns we scan
 * `targetDir` directly; when there are, we copy non-ignored files into a scratch folder inside the
 * runner temp dir so the real working tree is never touched and ignored files are never read.
 */
export async function scanWithConfig(targetDir, config, { scanFn = runScan, tempRoot = null } = {}) {
  const patterns = config?.ignore ?? [];
  if (!patterns.length) {
    const report = await scanFn(targetDir);
    const hidden = dropSkippedRules(report, config);
    return { report, hidden };
  }
  const { cpSync, mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const matches = pathMatcher(patterns);
  const scratchRoot = tempRoot || tmpdir();
  const stage = mkdtempSync(join(scratchRoot, "repo-sight-stage-"));
  try {
    cpSync(targetDir, stage, {
      recursive: true,
      dereference: false,
      filter: (src) => {
        const rel = relative(targetDir, src).split(sep).join("/");
        if (!rel) return true;
        if (isMetaPath(rel)) return false;
        return !matches(rel);
      },
    });
    const report = await scanFn(stage);
    const hidden = dropSkippedRules(report, config);
    return { report: relativize(report, stage), hidden };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

export async function run({ env = process.env, argv = [], fetchImpl = globalThis.fetch, scanFn = runScan, gitFn = git } = {}) {
  const args = parseArgs(argv);
  const cwd = env.GITHUB_WORKSPACE || process.cwd();
  const rawPath = args.path ?? env.INPUT_PATH ?? ".";
  const baseInput = args.base ?? env.INPUT_BASE ?? "";
  const commentOpt = args.comment ?? env.INPUT_COMMENT ?? "true";
  const maxFindingsOpt = args["max-findings"] ?? env.INPUT_MAX_FINDINGS ?? "10";
  const sarifOpt = args.sarif ?? env.INPUT_SARIF ?? "true";
  const token = args["github-token"] ?? env.INPUT_GITHUB_TOKEN ?? "";
  const out = args.out || env.RUNNER_TEMP || "/tmp";

  let exitCode = 0;

  try {
    const target = resolve(cwd, rawPath);
    if (!existsSync(target)) {
      throw new Error(`Path does not exist: ${rawPath}`);
    }
    if (!isInside(cwd, target)) {
      throw new Error(`Path must stay inside the workspace: ${rawPath}`);
    }

    const config = loadConfig(cwd);
    const event = parseEvent(env.GITHUB_EVENT_PATH);
    const maxFindings = parseMaxFindings(maxFindingsOpt);
    const writeSarif = parseBool(sarifOpt, true);

    const headScan = await scanWithConfig(target, config, { scanFn });
    const head = enrichReport(relativize(headScan.report, target));

    // Base comparison (best-effort: missing git history or shallow clone never fails the scan).
    let base = null;
    let baseLabel = "";
    let note = "";
    let added = null;
    const hasGit = await ensureGitDir(cwd, gitFn);
    if (hasGit) {
      const discovered = await discoverBase(cwd, baseInput, event, gitFn);
      baseLabel = discovered.base;
      note = discovered.note;
      if (baseLabel) {
        const loaded = await loadReportFromRef(cwd, baseLabel, rawPath, config, { scanFn, gitFn });
        base = loaded.report;
        if (loaded.note) note = note ? `${note} ${loaded.note}` : loaded.note;
        const diffText = await readDiff(cwd, baseLabel, rawPath, gitFn);
        if (diffText !== null) added = parseUnifiedDiff(diffText).files;
      }
    } else if (baseInput) {
      note = `Skipped comparing with ${baseInput}: no .git directory here.`;
    }

    // Dependency cycles this change introduced (or grew). Needs a base to compare with.
    const cycles = cmp.comparable ? cycleChanges(base?.files, head.files) : null;

    // The gate.
    const gate = config ? evaluateGate({ config, cmp, head, base, added, hidden: headScan.hidden, cycles }) : NO_GATE;

    // Debt interest: the top hotspots (complexity x churn) this change touches. A shallow checkout has no
    // real history, so churn would be meaningless there: say how to fix it instead.
    const hotspots = hotspotsTouched({ head, base, changed: added ? new Set(added.keys()) : null, shallow: head.hotspots?.mode === "git" && (await isShallowRepo(top)) });
    const gateFailed = gate.enabled && !gate.passed;
    const common = { baseLabel, maxFindings: opts.maxFindings, gate, hotspots, cycles };

    // Files: the full head report and SARIF (for code scanning or a coding agent).
    const jsonPath = resolve(cwd, opts.json || join(out, "repo-sight-report.json"));
    if (!isInside(cwd, jsonPath) && !isInside(out, jsonPath)) {
      throw new Error(`Report path must stay inside the workspace or temp dir: ${jsonPath}`);
    }
    writeFileSync(jsonPath, `${JSON.stringify(head, null, 2)}\n`, "utf8");

    let sarifPath = "";
    if (writeSarif) {
      sarifPath = resolve(cwd, opts.sarif || join(out, "repo-sight.sarif"));
      if (!isInside(cwd, sarifPath) && !isInside(out, sarifPath)) {
        throw new Error(`SARIF path must stay inside the workspace or temp dir: ${sarifPath}`);
      }
      writeFileSync(sarifPath, `${JSON.stringify(buildSarif(head), null, 2)}\n`, "utf8");
    }

    const cmp = compareReports(base, head);
    const body = buildComment(cmp, { baseLabel, maxFindings, note });

    // Annotations on the diff: new findings (capped at 10) plus gate failures so they stand out.
    for (const line of buildAnnotations(cmp.newFindings)) process.stdout.write(`${line}\n`);
    if (gateFailed) for (const line of buildGateAnnotations(gate)) process.stdout.write(`${line}\n`);

    // PR comment: never on forks (GITHUB_TOKEN there is read-only / lacks PR write).
    const mode = commentMode(commentOpt, event, token);
    if (mode === "skip-fork") {
      process.stdout.write("Skipping PR comment on pull request from a fork.\n");
    } else if (mode === "no-token") {
      process.stdout.write("Skipping PR comment: no github-token available.\n");
    } else if (mode === "post") {
      const repo = env.GITHUB_REPOSITORY || "";
      const apiUrl = env.GITHUB_API_URL || "https://api.github.com";
      const prNumber = event?.pull_request?.number ?? event?.issue?.number;
      if (repo && prNumber) {
        try {
          const existingId = await findExistingComment({ apiUrl, repo, prNumber, token, fetchImpl });
          await upsertComment({ apiUrl, repo, prNumber, token, body, existingId, fetchImpl });
        } catch (err) {
          // A comment failure should not hide a passing scan, though we log it clearly.
          process.stderr.write(`Warning: could not post PR comment: ${cleanText(err?.message ?? err, 200)}\n`);
        }
      }
    }

    if (env.GITHUB_STEP_SUMMARY) {
      writeSummary(env.GITHUB_STEP_SUMMARY, body);
    }

    if (env.GITHUB_OUTPUT) {
      writeOutputs(env.GITHUB_OUTPUT, {
        score: cmp.head.score,
        grade: cmp.head.grade,
        "score-change": cmp.comparable ? cmp.scoreDelta : "",
        "base-score": cmp.comparable ? cmp.base.score : "",
        "new-findings": cmp.comparable ? cmp.newFindings.length : 0,
        "fixed-findings": cmp.comparable ? cmp.fixed : 0,
        gate: gate.enabled ? (gate.passed ? "pass" : "fail") : "none",
        "hotspots-touched": hotspots.status === "ok" ? hotspots.touched : "",
        "new-cycles": cycles ? cycles.introducedTotal : "",
        "report-path": jsonPath,
        "sarif-path": sarifPath,
        "engine-version": ENGINE_VERSION,
      });
    }

    if (gateFailed) exitCode = 1;
  } catch (err) {
    const msg = cleanText(err?.message ?? err, 300);
    process.stderr.write(`::error title=REPO-SIGHT::${msg}\n`);
    exitCode = 1;
  }

  return exitCode;
}

const isDirect = process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (isDirect) {
  run().then((code) => {
    process.exitCode = code;
  });
}
