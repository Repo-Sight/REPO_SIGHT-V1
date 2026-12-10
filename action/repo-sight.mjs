#!/usr/bin/env node
// action/repo-sight.mjs
//
// REPO-SIGHT GitHub Action and command line (V3 plan, Phase 3 item 7).
//
//   Action:  uses: Repo-Sight/REPO_SIGHT-V1@v1        (action.yml at the repo root calls this file)
//   CLI:     node action/repo-sight.mjs [path] [--base <ref>] [--bin <engine>] [--sarif <file>] [--json <file>]
//
// What it does: scans the working tree with the prebuilt engine, scans the base commit of a pull
// request the same way, and reports how the score changed and which findings are new. Both scans run on
// THIS machine; nothing is uploaded anywhere. No account, no token of ours, no stored history: the score
// change comes from scanning base and head, not from a database.
//
// It fails a build for two reasons only: it cannot scan, or the repository's own gate (repo-sight.yml, V3
// plan item 8) says so. With no repo-sight.yml there is no gate and findings never fail a build.
import { appendFileSync, existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { cycleChanges } from "../api/_lib/cycles.js";
import { parseUnifiedDiff } from "../api/_lib/diff.js";
import { enrichReport } from "../api/_lib/enrich.js";
import { ENGINE_VERSION } from "../api/_lib/engineVersion.js";
import { buildSarif } from "../api/_lib/sarif.js";
import { CONFIG_FILE, ConfigError, parseConfig } from "./lib/config.mjs";
import { buildAnnotations, buildComment, buildGateAnnotations, cleanText, compareReports, relativize, summarize } from "./lib/core.mjs";
import { dropSkippedRules, evaluateGate, NO_GATE } from "./lib/gates.mjs";
import { pathMatcher } from "./lib/glob.mjs";
import { hotspotsTouched } from "./lib/hotspots.mjs";
import { addBaseTree, copyFiltered, ensureBase, gitDiffText, gitTopLevel, isShallowRepo, outputDir, readConfigFile, runEngine, UserError, upsertComment } from "./lib/runtime.mjs";

const ACTION_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const DEFAULT_BIN = join(ACTION_ROOT, "backend", "bin", "linux-x64-cma");
const ZERO_SHA = /^0{40}$/;

const HELP = `REPO-SIGHT: scan a repository and show how the code health score changed.

Usage: node action/repo-sight.mjs [path] [options]

  --base <ref>         compare with this commit, branch or tag (default: the pull request's base)
  --bin <file>         engine binary (default: the one in this repository; env REPO_SIGHT_BIN)
  --sarif <file>       write SARIF 2.1.0 here
  --json <file>        write the full report here
  --max-findings <n>   new findings to list (default 10)
  --no-comment         do not post a pull request comment

Gates: put a repo-sight.yml in the repository root to make the check pass or fail (see docs/gates.md).
Without one, findings never fail the build.
`;

export function parseArgs(argv, env = {}) {
  const o = {
    path: env.INPUT_PATH || ".",
    base: env.INPUT_BASE || "",
    bin: env.REPO_SIGHT_BIN || DEFAULT_BIN,
    sarif: null,
    json: null,
    maxFindings: env.INPUT_MAX_FINDINGS ? Number(env.INPUT_MAX_FINDINGS) : 10,
    comment: String(env.INPUT_COMMENT ?? "true").toLowerCase() !== "false",
    writeSarif: String(env.INPUT_SARIF ?? "true").toLowerCase() !== "false",
    help: false,
  };
  const need = (i, flag) => {
    if (i + 1 >= argv.length) throw new UserError(`${flag} needs a value.`);
    return argv[i + 1];
  };
  let positional = false;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--help" || a === "-h") o.help = true;
    else if (a === "--no-comment") o.comment = false;
    else if (a === "--base") o.base = need(i++, a);
    else if (a === "--bin") o.bin = need(i++, a);
    else if (a === "--sarif") o.sarif = need(i++, a);
    else if (a === "--json") o.json = need(i++, a);
    else if (a === "--max-findings") o.maxFindings = Number(need(i++, a));
    else if (a.startsWith("-")) throw new UserError(`Unknown option ${a.slice(0, 40)}. Try --help.`);
    else if (!positional) {
      o.path = a;
      positional = true;
    } else throw new UserError("Only one path can be scanned.");
  }
  if (!Number.isFinite(o.maxFindings) || o.maxFindings < 0) o.maxFindings = 10;
  return o;
}

function readEvent(env) {
  try {
    if (env.GITHUB_EVENT_PATH && existsSync(env.GITHUB_EVENT_PATH)) return JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8"));
  } catch {
    // an unreadable event is the same as no event
  }
  return {};
}

// What the pull request or push says about the base. Nothing here is trusted beyond being a sha or a number.
export function baseFromEvent(name, event) {
  const pr = event?.pull_request;
  if (pr && /^[0-9a-f]{40}$/i.test(String(pr.base?.sha ?? ""))) {
    const sameRepo = Boolean(pr.head?.repo?.full_name) && pr.head.repo.full_name === event.repository?.full_name;
    return { ref: pr.base.sha, label: `${cleanText(pr.base.ref, 60)} @ ${pr.base.sha.slice(0, 7)}`, pr: Number.isInteger(pr.number) ? pr.number : null, fork: !sameRepo };
  }
  if (name === "push" && /^[0-9a-f]{40}$/i.test(String(event?.before ?? "")) && !ZERO_SHA.test(event.before)) {
    return { ref: event.before, label: `before this push @ ${event.before.slice(0, 7)}`, pr: null, fork: false };
  }
  return { ref: "", label: "", pr: null, fork: false };
}

// repo-sight.yml -> second argument of enrichReport (Fix First demotion only; score and gates are untouched).
function demoteOptions(config) {
  if (!config) return {};
  return { demoteTests: config.demoteTests, demotePaths: config.demote?.length ? pathMatcher(config.demote) : null };
}

const inside = (dir, top) => dir === top || dir.startsWith(top.endsWith(sep) ? top : top + sep);

// -> { report, hidden } or null when there is nothing the engine supports. `hidden` counts findings that
// `rules: skip` removed; they are dropped before enrichReport so every count and list stays consistent.
async function scan({ bin, dir, prefix, outFile, config = null }) {
  const raw = await runEngine({ bin, dir, outFile });
  if (!raw) return null;
  let report = relativize(raw, prefix);
  try {
    const real = realpathSync(prefix);
    if (real !== prefix) report = relativize(report, real);
  } catch {
    // prefix already gone: nothing more to rewrite
  }
  const hidden = dropSkippedRules(report, config);
  enrichReport(report, demoteOptions(config));
  return { report, hidden };
}

// Scans `relPath` of the tree rooted at `top`. With `ignore:` in repo-sight.yml the scan runs on a copy
// without the ignored files, so the score itself leaves them out (filtering findings afterwards would not).
async function scanTree({ bin, top, relPath, outFile, config, ignored }) {
  const dir = resolve(top, relPath);
  if (!ignored) return scan({ bin, dir, prefix: top, outFile, config });
  const copy = await copyFiltered({ src: dir, top, ignored });
  try {
    return await scan({ bin, dir: copy.dir, prefix: copy.root, outFile, config });
  } finally {
    await copy.remove();
  }
}

function setOutputs(env, values) {
  if (!env.GITHUB_OUTPUT) return;
  for (const [k, v] of Object.entries(values)) appendFileSync(env.GITHUB_OUTPUT, `${k}=${String(v).replace(/[\r\n]+/g, " ")}\n`);
}

/**
- -> { exitCode, ...outputs }. deps: env, argv, fetchImpl, log (all optional, for tests).
 */
export async function run({ env = process.env, argv = [], fetchImpl = globalThis.fetch, log = console.log } = {}) {
  const inActions = env.GITHUB_ACTIONS === "true";
  try {
    const opts = parseArgs(argv, env);
    if (opts.help) {
      log(HELP);
      return { exitCode: 0 };
    }
    if (Number(process.versions.node.split(".")[0]) < 18) throw new UserError(`REPO-SIGHT needs Node.js 18 or newer; this is ${process.versions.node}.`);
    if (process.platform !== "linux" || process.arch !== "x64") {
      throw new UserError("REPO-SIGHT runs on Linux x64 only for now (ubuntu-latest runners). This machine is " + `${process.platform} ${process.arch}.`);
    }

    const cwd = env.GITHUB_WORKSPACE ? resolve(env.GITHUB_WORKSPACE) : process.cwd();
    const headDir = resolve(cwd, opts.path);
    const event = inActions ? readEvent(env) : {};
    const fromEvent = baseFromEvent(env.GITHUB_EVENT_NAME, event);
    const baseRef = opts.base || fromEvent.ref;
    const baseLabel = opts.base ? cleanText(opts.base, 60) : fromEvent.label;

    let top;
    try {
      top = await gitTopLevel(headDir);
    } catch (err) {
      if (baseRef) throw err;
      top = headDir; // a plain directory with nothing to compare against needs no git
    }
    if (!inside(headDir, top)) throw new UserError("The path to scan must be inside the repository.");
    const relPath = relative(top, headDir);
    const out = await outputDir(env);

    // The base commit first: the gate's rules are read from it, so a pull request cannot loosen its own gate.
    let tree = null;
    let baseSha = "";
    let note = "";
    if (baseRef) {
      try {
        const sha = await ensureBase(top, baseRef);
        if (!sha) note = "The base commit is not in this checkout, so no score change is shown. Use actions/checkout with fetch-depth: 0.";
        else {
          baseSha = sha;
          tree = await addBaseTree(top, sha);
        }
      } catch (err) {
        if (err instanceof UserError && /not a valid git ref/.test(err.message)) throw err;
        note = "The base commit could not be scanned, so no score change is shown.";
        console.error("repo-sight: base scan failed:", cleanText(err?.message, 200));
      }
    }

    try {
      // repo-sight.yml: the base commit's file wins when it has one; otherwise the checked-out one. None: no gate.
      let config = null;
      try {
        const text = (tree ? readConfigFile(tree.dir) : null) ?? readConfigFile(top);
        if (text !== null) config = parseConfig(text);
      } catch (err) {
        if (err instanceof ConfigError) throw new UserError(`${CONFIG_FILE}: ${err.message}`);
        throw err;
      }
      const ignored = config?.ignore.length ? pathMatcher(config.ignore) : null;

      const headScan = await scanTree({ bin: opts.bin, top, relPath, outFile: join(out, "head-raw.json"), config, ignored });
      if (!headScan) {
        log("REPO-SIGHT: no source files in a supported language were found, so there is no score.");
        setOutputs(env, { score: "", grade: "", "score-change": "", "new-findings": 0, "fixed-findings": 0, gate: "none", "hotspots-touched": "", "engine-version": ENGINE_VERSION });
        return { exitCode: 0, score: null };
      }
      const head = headScan.report;

      // The base: a failure here costs only the comparison, never the scan.
      let base = null;
      if (tree) {
        try {
          if (!existsSync(join(tree.dir, relPath))) note = "The scanned path does not exist in the base commit, so there is nothing to compare with.";
          else {
            base = (await scanTree({ bin: opts.bin, top: tree.dir, relPath, outFile: join(out, "base-raw.json"), config, ignored }))?.report ?? null;
            if (!base) note = "The base commit has no supported source files, so there is nothing to compare with.";
          }
        } catch (err) {
          note = "The base commit could not be scanned, so no score change is shown.";
          console.error("repo-sight: base scan failed:", cleanText(err?.message, 200));
        }
      }

      const cmp = compareReports(base, head);

      // What this change touches. The diff is read when the gate's function-length limit or the hotspot
      // section needs it; if it cannot be read, those parts say so instead of guessing.
      let added = null;
      if (baseSha && cmp.comparable && (config?.maxFunctionLines != null || head.hotspots?.mode === "git")) {
        const diffText = await gitDiffText(top, baseSha);
        if (diffText !== null) added = parseUnifiedDiff(diffText).files;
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
      writeFileSync(jsonPath, JSON.stringify(head));
      let sarifPath = "";
      if (opts.sarif || opts.writeSarif) {
        sarifPath = resolve(cwd, opts.sarif || join(out, "repo-sight.sarif"));
        writeFileSync(sarifPath, JSON.stringify(buildSarif(head)));
      }

      // Annotations: what failed the gate, then the new findings that matter most, on the changed lines.
      if (inActions) for (const line of [...buildGateAnnotations(gate), ...buildAnnotations(cmp.newFindings)]) log(line);

      // The pull request comment. Pull requests from forks get a read-only token: skip, say so in the summary.
      let commentNote = "";
      const commentBody = buildComment(cmp, { ...common, note });
      const token = env.INPUT_GITHUB_TOKEN || env.GITHUB_TOKEN || "";
      if (inActions && opts.comment && fromEvent.pr) {
        if (fromEvent.fork) commentNote = "No comment was posted: pull requests from forks get a read-only token. The score is in this summary.";
        else if (!token) commentNote = "No comment was posted: no token was given.";
        else {
          const status = await upsertComment({
            fetchImpl,
            token,
            apiUrl: env.GITHUB_API_URL || "https://api.github.com",
            repo: env.GITHUB_REPOSITORY,
            pr: fromEvent.pr,
            body: commentBody,
          });
          if (status === "failed") commentNote = "The comment could not be posted. The job needs permissions: pull-requests: write. The score is in this summary.";
        }
      }

      const summary = commentNote ? buildComment(cmp, { ...common, note: [note, commentNote].filter(Boolean).join(" ") }) : commentBody;
      if (inActions && env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${summary}\n`);
      if (!inActions) log(summary.replace(/^<!--.*-->\n/, ""));

      const h = summarize(head);
      const outputs = {
        score: h.score,
        grade: h.grade,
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
      };
      setOutputs(env, outputs);
      if (gateFailed) {
        const failed = gate.checks.filter((c) => c.status === "fail").map((c) => c.label).join("; ");
        log(inActions ? `::error title=REPO-SIGHT gate::Gate failed: ${failed}` : `repo-sight: gate failed: ${failed}`);
      }
      return { exitCode: gateFailed ? 1 : 0, ...outputs, comparable: cmp.comparable, commentNote, gateResult: gate };
    } finally {
      await tree?.remove();
    }
  } catch (err) {
    const message = err instanceof UserError ? err.message : "REPO-SIGHT could not finish the scan.";
    if (!(err instanceof UserError)) console.error("repo-sight: unexpected failure:", cleanText(err?.message, 200));
    log(inActions ? `::error title=REPO-SIGHT::${message.replace(/%/g, "%25").replace(/\r?\n/g, "%0A")}` : `repo-sight: ${message}`);
    return { exitCode: 1, error: message };
  }
}

const isMain = (() => {
  try {
    return Boolean(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
})();
if (isMain) {
  run({ argv: process.argv.slice(2) }).then((r) => process.exit(r.exitCode));
}
