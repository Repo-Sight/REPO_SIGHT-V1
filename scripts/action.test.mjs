// scripts/action.test.mjs -- run with: npm run test:api
// The REPO-SIGHT GitHub Action and CLI (action.yml, action/): comparison, comment, annotations,
// the pull request comment upsert, and an end-to-end run on a real git repository with the real engine.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { enrichReport } from "../api/_lib/enrich.js";
import { buildAnnotations, buildComment, code, cleanText, COMMENT_MARKER, compareReports, MAX_COMMENT_CHARS, relativize, summarize } from "../action/lib/core.mjs";
import { upsertComment } from "../action/lib/runtime.mjs";
import { baseFromEvent, parseArgs, run } from "../action/repo-sight.mjs";

const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const BIN = join(ROOT, "backend", "bin", "linux-x64-cma");
const CAN_RUN = process.platform === "linux" && process.arch === "x64" && existsSync(BIN);

const viol = (over = {}) => ({ path: "a.js", line: 1, ruleId: "js-complex-function", language: "javascript", message: "Function 'f' has cyclomatic complexity 12 (limit 10)", severity: "warning", category: "style", ...over });
function report({ score = 80, grade = "B", parts = {}, violations = [], files = 3 } = {}) {
  const r = {
    schemaVersion: 2,
    project: { filesAnalyzed: files, healthScore: score, healthGrade: grade, scoreBreakdown: { complexityDensity: 70, avgFunctionLength: 80, commentCoverage: 60, todoDensity: 100, nestingDepth: 90, ...parts } },
    files: [], violations,
  };
  return enrichReport(r);
}

// ---- paths ---------------------------------------------------------------------------------------

test("relativize makes every path under the prefix repo-relative, including inside messages", () => {
  const r = { files: [{ path: "/w/r/src/a.js" }], violations: [{ path: "/w/r/src/a.js", message: "see /w/r/src/b.js" }], duplication: { matches: [{ pathA: "/w/r/x/y.js" }] }, other: "/w/rr/keep" };
  const out = relativize(r, "/w/r/");
  assert.equal(out.files[0].path, "src/a.js");
  assert.equal(out.violations[0].message, "see src/b.js");
  assert.equal(out.duplication.matches[0].pathA, "x/y.js");
  assert.equal(out.other, "/w/rr/keep", "a sibling directory with the same start is not rewritten");
  assert.equal(relativize(null, "/x"), null);
});

// ---- comparison ----------------------------------------------------------------------------------

test("compareReports: score and parts change, new findings by fingerprint, fixed counted, security counted", () => {
  const old1 = viol({ path: "a.js", line: 3 });
  const old2 = viol({ path: "b.js", line: 9, ruleId: "js-empty-catch", message: "Empty catch block", category: "style" });
  const base = report({ score: 80, grade: "B", violations: [old1, old2] });
  const head = report({
    score: 74, grade: "C", parts: { complexityDensity: 60 },
    violations: [
      viol({ path: "a.js", line: 30 }), // same problem, moved: not new
      viol({ path: "c.js", line: 2, ruleId: "js-eval", message: "eval() call", category: "security" }),
      viol({ path: "a.js", line: 40 }), // a second hit of the same problem in a.js: new
    ],
  });
  const c = compareReports(base, head);
  assert.equal(c.comparable, true);
  assert.equal(c.scoreDelta, -6);
  assert.equal(c.gradeChanged, true);
  assert.equal(c.newFindings.length, 2);
  assert.equal(c.newSecurity, 1);
  assert.equal(c.fixed, 1, "the empty catch is gone");
  assert.equal(c.parts.find((p) => p.key === "complexityDensity").delta, -10);
  assert.equal(c.parts.find((p) => p.key === "todoDensity").delta, 0);
});

test("compareReports: no base, or a base with no files, is not comparable", () => {
  assert.equal(compareReports(null, report()).comparable, false);
  assert.equal(compareReports(report({ files: 0 }), report()).comparable, false);
});

test("summarize survives junk input", () => {
  const s = summarize({});
  assert.deepEqual([s.score, s.grade, s.findings, s.files], [0, "?", 0, 0]);
});

// ---- text safety ---------------------------------------------------------------------------------

test("scanned text cannot break out of the comment: code spans, no backticks, no control characters", () => {
  assert.equal(code("a`b\n\u0007c"), "`a'b c`");
  assert.equal(cleanText("x".repeat(500), 10).length, 10);
  const head = report({ violations: [viol({ path: "ev`il/<img src=x>.js", message: "Function '`[x](http://evil)` @everyone' has cyclomatic complexity 12" })] });
  const body = buildComment(compareReports(report({ violations: [] }), head), { baseLabel: "main @ abc1234" });
  assert.ok(body.startsWith(COMMENT_MARKER));
  assert.equal(body.includes("`[x]"), false, "no backtick of the message survives to close the span");
  const line = body.split("\n").find((l) => l.startsWith("- **"));
  assert.match(line, /^- \*\*medium\*\* · `js-complex-function` · `ev'il\/<img src=x>\.js:1`: `Function ''\[x\]\(http:\/\/evil\)' @everyone' has/);
});

test("workflow commands are escaped and limited to the most important findings", () => {
  const vs = Array.from({ length: 14 }, (_, i) => viol({ path: `f${i}.js`, line: i + 1, tier: i === 3 ? "high" : "medium", confidence: "high", message: `100%\nline, 2: x ${i}` }));
  const lines = buildAnnotations(vs);
  assert.equal(lines.length, 10);
  assert.match(lines[0], /^::warning file=f3\.js,line=4,title=REPO-SIGHT js-complex-function::100%25 line, 2: x 3$/, "the high-impact finding comes first");
  for (const l of lines) assert.equal(/\n/.test(l), false);
  assert.match(buildAnnotations([viol({ path: "we,ird:name.js", tier: "low", confidence: "high" })])[0], /^::notice file=we%2Cird%3Aname\.js,/);
});

// ---- the comment ----------------------------------------------------------------------------------

test("comment: header, parts table, new findings, and the 'more' line when capped", () => {
  const base = report({ score: 81, grade: "B" });
  const head = report({ score: 76, grade: "C", violations: Array.from({ length: 12 }, (_, i) => viol({ path: `f${i}.js`, line: i + 1 })) });
  const body = buildComment(compareReports(base, head), { baseLabel: "main @ abc1234", maxFindings: 3 });
  assert.match(body, /## REPO-SIGHT: B \(81\) → C \(76\), down 5/);
  assert.match(body, /Compared with `main @ abc1234` · \*\*12 new findings\*\* · 0 fixed/);
  assert.match(body, /\| Complexity \| 70 \| 70 \| 0 \|/);
  assert.equal(body.split("\n").filter((l) => l.startsWith("- **")).length, 3);
  assert.match(body, /…and 9 more\./);
});

test("comment: improvements and unchanged scores read correctly; no base says so", () => {
  const up = buildComment(compareReports(report({ score: 70, grade: "C", violations: [viol()] }), report({ score: 78, grade: "C" })), {});
  assert.match(up, /C \(70\) → C \(78\), up 8/);
  assert.match(up, /0 new findings\*\* · 1 fixed/);
  assert.match(up, /No new findings\./);
  assert.match(buildComment(compareReports(report(), report()), {}), /no change/);
  const none = buildComment(compareReports(null, report({ score: 91, grade: "A" })), { note: "The base commit is not in this checkout." });
  assert.match(none, /## REPO-SIGHT: A \(91\)\n/);
  assert.match(none, /The base commit is not in this checkout\./);
});

test("comment: always under GitHub's size limit", () => {
  const head = report({ violations: Array.from({ length: 400 }, (_, i) => viol({ path: `f${i}.js`, message: "m".repeat(3000) })) });
  assert.ok(buildComment(compareReports(report(), head), { maxFindings: 50 }).length <= MAX_COMMENT_CHARS);
});

// ---- arguments and events ---------------------------------------------------------------------------

test("parseArgs: env defaults, flags win, bad input is a clear error", () => {
  const env = { INPUT_PATH: "sub", INPUT_COMMENT: "false", INPUT_MAX_FINDINGS: "4", INPUT_SARIF: "false", INPUT_BASE: "main" };
  const d = parseArgs([], env);
  assert.deepEqual([d.path, d.comment, d.maxFindings, d.writeSarif, d.base], ["sub", false, 4, false, "main"]);
  const f = parseArgs(["other", "--base", "v1", "--sarif", "o.sarif", "--json", "o.json", "--max-findings", "2", "--no-comment"], {});
  assert.deepEqual([f.path, f.base, f.sarif, f.json, f.maxFindings, f.comment], ["other", "v1", "o.sarif", "o.json", 2, false]);
  assert.throws(() => parseArgs(["--nope"], {}), /Unknown option/);
  assert.throws(() => parseArgs(["--base"], {}), /needs a value/);
  assert.throws(() => parseArgs(["a", "b"], {}), /Only one path/);
  assert.equal(parseArgs(["--max-findings", "x"], {}).maxFindings, 10);
});

test("baseFromEvent: pull request base, fork detection, push 'before', and nothing else", () => {
  const sha = "a".repeat(40);
  const pr = { repository: { full_name: "o/r" }, pull_request: { number: 7, base: { sha, ref: "main" }, head: { repo: { full_name: "o/r" } } } };
  assert.deepEqual(baseFromEvent("pull_request", pr), { ref: sha, label: "main @ aaaaaaa", pr: 7, fork: false });
  assert.equal(baseFromEvent("pull_request", { ...pr, pull_request: { ...pr.pull_request, head: { repo: { full_name: "x/r" } } } }).fork, true);
  assert.equal(baseFromEvent("pull_request", { ...pr, pull_request: { ...pr.pull_request, head: { repo: null } } }).fork, true, "a deleted fork is a fork");
  assert.equal(baseFromEvent("push", { before: sha }).ref, sha);
  assert.equal(baseFromEvent("push", { before: "0".repeat(40) }).ref, "");
  assert.equal(baseFromEvent("pull_request", { pull_request: { number: 1, base: { sha: "not-a-sha; rm -rf /" } } }).ref, "");
  assert.equal(baseFromEvent("schedule", {}).ref, "");
});

// ---- the comment upsert -----------------------------------------------------------------------------

function ghFake(handler) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init.method, body: init.body ? JSON.parse(init.body) : null, auth: init.headers.Authorization });
    return handler(url, init, calls);
  };
  return { calls, fetchImpl };
}
const ok = (data) => ({ ok: true, status: 200, json: async () => data });
const args = (fetchImpl) => ({ fetchImpl, token: "tok", apiUrl: "https://api.github.com/", repo: "o/r", pr: 7, body: `${COMMENT_MARKER}\nhello` });

test("upsertComment creates the comment when none carries the marker", async () => {
  const { calls, fetchImpl } = ghFake((url, init) => (init.method === "GET" ? ok([{ id: 1, body: "someone else" }]) : ok({})));
  assert.equal(await upsertComment(args(fetchImpl)), "created");
  assert.deepEqual(calls.map((c) => [c.method, c.url]), [
    ["GET", "https://api.github.com/repos/o/r/issues/7/comments?per_page=100&page=1"],
    ["POST", "https://api.github.com/repos/o/r/issues/7/comments"],
  ]);
  assert.equal(calls[0].auth, "Bearer tok");
});

test("upsertComment updates the earlier REPO-SIGHT comment instead of adding another", async () => {
  const { calls, fetchImpl } = ghFake((url, init) => (init.method === "GET" ? ok([{ id: 1, body: "x" }, { id: 42, body: `${COMMENT_MARKER}\nold` }]) : ok({})));
  assert.equal(await upsertComment(args(fetchImpl)), "updated");
  assert.deepEqual(calls.map((c) => [c.method, c.url.replace("https://api.github.com", "")]), [
    ["GET", "/repos/o/r/issues/7/comments?per_page=100&page=1"],
    ["PATCH", "/repos/o/r/issues/comments/42"],
  ]);
});

test("upsertComment never throws: a read-only token, a network error and a bad listing are 'failed'", async () => {
  assert.equal(await upsertComment(args(ghFake(() => ({ ok: false, status: 403, json: async () => ({}) })).fetchImpl)), "failed");
  assert.equal(await upsertComment(args(async () => { throw new Error("offline"); })), "failed");
  assert.equal(await upsertComment(args(ghFake((u, init) => (init.method === "GET" ? ok({ not: "a list" }) : ok({}))).fetchImpl)), "created");
});

// ---- end to end: a real git repository and the real engine ------------------------------------------

const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t.t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t.t", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" };
const git = (cwd, ...a) => execFileSync("git", a, { cwd, env: GIT_ENV, encoding: "utf8" }).trim();

const GOOD = 'def add(a, b):\n    """Add two numbers."""\n    return a + b\n';
const BAD =
  GOOD +
  "\n\ndef messy(x):\n    if x > 1:\n        if x > 2:\n            if x > 3:\n                if x > 4:\n                    if x > 5:\n                        if x > 6:\n                            return 1\n" +
  "    # TODO fix this\n    for i in range(10):\n        if i == 1 or i == 2 or i == 3 or i == 4 or i == 5 or i == 6 or i == 7 or i == 8 or i == 9 or i == 10 or i == 11:\n            print(i)\n    return 0\n";

function makeRepo({ sub = "" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "rs-e2e-"));
  git(dir, "init", "-q", "-b", "main");
  const file = join(dir, sub, "app.py");
  mkdirSync(join(dir, sub), { recursive: true });
  writeFileSync(file, GOOD);
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "base");
  const base = git(dir, "rev-parse", "HEAD");
  writeFileSync(file, BAD);
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "head");
  return { dir, base };
}

function actionsEnv(dir, { base, fork = false, pr = 7, event = "pull_request", extra = {} } = {}) {
  const work = mkdtempSync(join(tmpdir(), "rs-env-"));
  const eventPath = join(work, "event.json");
  writeFileSync(eventPath, JSON.stringify({ repository: { full_name: "o/r" }, pull_request: { number: pr, base: { sha: base, ref: "main" }, head: { repo: { full_name: fork ? "fork/r" : "o/r" } } } }));
  return {
    env: {
      PATH: process.env.PATH, HOME: work, GIT_CONFIG_GLOBAL: "/dev/null",
      GITHUB_ACTIONS: "true", GITHUB_WORKSPACE: dir, GITHUB_EVENT_NAME: event, GITHUB_EVENT_PATH: eventPath, GITHUB_REPOSITORY: "o/r",
      GITHUB_TOKEN: "tok", GITHUB_OUTPUT: join(work, "out.txt"), GITHUB_STEP_SUMMARY: join(work, "summary.md"), RUNNER_TEMP: work, ...extra,
    },
    work,
  };
}
const outputs = (file) => Object.fromEntries(readFileSync(file, "utf8").trim().split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));

test("e2e pull request: scans base and head, comments once, writes outputs, summary, SARIF and annotations", { skip: !CAN_RUN }, async () => {
  const { dir, base } = makeRepo();
  const { env, work } = actionsEnv(dir, { base });
  const { calls, fetchImpl } = ghFake((u, init) => (init.method === "GET" ? ok([]) : ok({})));
  const logged = [];
  const r = await run({ env, fetchImpl, log: (l) => logged.push(l) });
  assert.equal(r.exitCode, 0);
  const o = outputs(env.GITHUB_OUTPUT);
  assert.ok(Number(o.score) < Number(o["base-score"]), "the messy function lowers the score");
  assert.equal(Number(o["score-change"]), Number(o.score) - Number(o["base-score"]));
  assert.ok(Number(o["new-findings"]) >= 2);
  assert.equal(o["fixed-findings"], "0");
  assert.match(o["engine-version"], /^\d/);
  const post = calls.find((c) => c.method === "POST");
  assert.ok(post, "one comment was posted");
  assert.ok(post.body.body.startsWith(COMMENT_MARKER));
  assert.match(post.body.body, /Compared with `main @ [0-9a-f]{7}`/);
  assert.match(readFileSync(env.GITHUB_STEP_SUMMARY, "utf8"), /## REPO-SIGHT: /);
  assert.ok(logged.some((l) => /^::warning file=app\.py,line=\d+,title=REPO-SIGHT /.test(l)), "annotations on the new findings");
  const sarif = JSON.parse(readFileSync(o["sarif-path"], "utf8"));
  assert.equal(sarif.version, "2.1.0");
  assert.ok(sarif.runs[0].results.length >= 2);
  for (const res of sarif.runs[0].results) assert.equal(res.locations[0].physicalLocation.artifactLocation.uri, "app.py", "repo-relative, no runner paths");
  const rep = JSON.parse(readFileSync(o["report-path"], "utf8"));
  assert.equal(JSON.stringify(rep).includes(dir), false, "no absolute runner path in the report");
  assert.equal(existsSync(join(work, "repo-sight")), true);
  assert.equal(git(dir, "worktree", "list").split("\n").length, 1, "the base checkout is removed again");
});

test("e2e: a second run updates the comment; a fork gets no comment but a note in the summary", { skip: !CAN_RUN }, async () => {
  const { dir, base } = makeRepo();
  let a = actionsEnv(dir, { base });
  const upd = ghFake((u, init) => (init.method === "GET" ? ok([{ id: 9, body: `${COMMENT_MARKER}\nold` }]) : ok({})));
  await run({ env: a.env, fetchImpl: upd.fetchImpl, log: () => {} });
  assert.deepEqual(upd.calls.map((c) => c.method), ["GET", "PATCH"]);

  a = actionsEnv(dir, { base, fork: true });
  const none = ghFake(() => assert.fail("a fork must not touch the API"));
  const r = await run({ env: a.env, fetchImpl: none.fetchImpl, log: () => {} });
  assert.equal(r.exitCode, 0);
  assert.match(readFileSync(a.env.GITHUB_STEP_SUMMARY, "utf8"), /pull requests from forks get a read-only token/);
  assert.ok(Number(outputs(a.env.GITHUB_OUTPUT).score) >= 0, "the scan itself still ran");
});

test("e2e: comment: false, a restricted token, and a missing base never fail the job", { skip: !CAN_RUN }, async () => {
  const { dir, base } = makeRepo();
  let a = actionsEnv(dir, { base, extra: { INPUT_COMMENT: "false" } });
  await run({ env: a.env, fetchImpl: ghFake(() => assert.fail("comment is off")).fetchImpl, log: () => {} });

  a = actionsEnv(dir, { base });
  let r = await run({ env: a.env, fetchImpl: ghFake(() => ({ ok: false, status: 403, json: async () => ({}) })).fetchImpl, log: () => {} });
  assert.equal(r.exitCode, 0);
  assert.match(readFileSync(a.env.GITHUB_STEP_SUMMARY, "utf8"), /pull-requests: write/);

  a = actionsEnv(dir, { base: "b".repeat(40) });
  r = await run({ env: a.env, fetchImpl: ghFake((u, i) => (i.method === "GET" ? ok([]) : ok({}))).fetchImpl, log: () => {} });
  assert.equal(r.exitCode, 0);
  assert.equal(r.comparable, false);
  assert.match(readFileSync(a.env.GITHUB_STEP_SUMMARY, "utf8"), /fetch-depth: 0/);
  assert.equal(outputs(a.env.GITHUB_OUTPUT)["score-change"], "");
});

test("e2e: a sub-directory scan keeps repo-root paths; an invalid ref or a path outside the repo is an error", { skip: !CAN_RUN }, async () => {
  const { dir, base } = makeRepo({ sub: "pkg" });
  let a = actionsEnv(dir, { base, extra: { INPUT_PATH: "pkg", INPUT_COMMENT: "false" } });
  let r = await run({ env: a.env, log: () => {} });
  assert.equal(r.exitCode, 0);
  const sarif = JSON.parse(readFileSync(outputs(a.env.GITHUB_OUTPUT)["sarif-path"], "utf8"));
  assert.equal(sarif.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri, "pkg/app.py");

  a = actionsEnv(dir, { base, extra: { INPUT_BASE: "--upload-pack=evil" } });
  const logged = [];
  r = await run({ env: a.env, log: (l) => logged.push(l) });
  assert.equal(r.exitCode, 1);
  assert.match(logged.join("\n"), /^::error title=REPO-SIGHT::.*not a valid git ref/);

  a = actionsEnv(dir, { base, extra: { INPUT_PATH: "../outside" } });
  r = await run({ env: a.env, log: () => {} });
  assert.equal(r.exitCode, 1);
});

test("e2e: a directory with no supported source files is a quiet success without a score", { skip: !CAN_RUN }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "rs-empty-"));
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, "notes.txt"), "hello");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "x");
  const a = actionsEnv(dir, { base: git(dir, "rev-parse", "HEAD") });
  const r = await run({ env: a.env, log: () => {} });
  assert.equal(r.exitCode, 0);
  assert.equal(outputs(a.env.GITHUB_OUTPUT).score, "");
});

test("CLI mode (outside Actions) prints the markdown and needs no git for a plain directory", { skip: !CAN_RUN }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "rs-cli-"));
  writeFileSync(join(dir, "app.py"), BAD);
  const lines = [];
  const r = await run({ env: { PATH: process.env.PATH, RUNNER_TEMP: dir }, argv: [dir, "--no-comment"], log: (l) => lines.push(l) });
  assert.equal(r.exitCode, 0);
  assert.match(lines.join("\n"), /## REPO-SIGHT: [A-F] \(\d+\)/);
  assert.equal(lines.join("\n").includes(COMMENT_MARKER), false, "the hidden marker is for the PR comment only");
});

// ---- action.yml and the workflows ---------------------------------------------------------------------

const read = (p) => readFileSync(join(ROOT, p), "utf8");

test("action.yml: composite, runs the script, passes every input through env, never interpolates inputs into a script", () => {
  const y = read("action.yml");
  assert.match(y, /using: composite/);
  assert.match(y, /run: node "\$RS_ACTION_PATH\/action\/repo-sight\.mjs"/);
  for (const line of y.split("\n").filter((l) => /^\s*run:/.test(l))) assert.equal(line.includes("${{"), false, `expression inside a run line: ${line}`);
  assert.equal(y.split("\n").filter((l) => /^\s*shell:/.test(l)).length, y.split("\n").filter((l) => /^\s*run:/.test(l)).length, "every run step names its shell");
  const inputs = [...y.slice(y.indexOf("inputs:"), y.indexOf("outputs:")).matchAll(/^  ([a-z-]+):$/gm)].map((m) => m[1]);
  assert.deepEqual(inputs, ["path", "base", "comment", "max-findings", "sarif", "upload-sarif", "github-token"]);
  for (const name of inputs.filter((n) => n !== "upload-sarif")) assert.match(y, new RegExp(`inputs\\.${name}\\b`), `input ${name} is used`);
  const outs = [...y.slice(y.indexOf("outputs:"), y.indexOf("runs:")).matchAll(/^  ([a-z-]+):$/gm)].map((m) => m[1]);
  for (const name of outs) assert.match(y, new RegExp(`steps\\.scan\\.outputs\\.${name}\\b`), `output ${name} is wired`);
  assert.match(y, /github\/codeql-action\/upload-sarif@v4/);
  assert.match(y, /inputs\.upload-sarif == 'true'/);
  assert.match(y, /default: "false"\n {2}github-token|upload-sarif:[\s\S]*?default: "false"/);
});

test("every output the script writes is declared in action.yml, and the declared ones are all written", () => {
  const y = read("action.yml");
  const declared = new Set([...y.slice(y.indexOf("outputs:"), y.indexOf("runs:")).matchAll(/^  ([a-z-]+):$/gm)].map((m) => m[1]));
  const src = read("action/repo-sight.mjs");
  const written = new Set([...src.slice(src.indexOf("const outputs = {"), src.indexOf("setOutputs(env, outputs)")).matchAll(/^\s+"?([a-z-]+)"?:/gm)].map((m) => m[1]));
  for (const w of written) assert.ok(declared.has(w), `${w} is written but not declared`);
  for (const d of declared) assert.ok(written.has(d), `${d} is declared but never written`);
});

test("the action needs nothing installed: its scripts import only node built-ins and this repository's pure modules", () => {
  for (const f of ["action/repo-sight.mjs", "action/lib/core.mjs", "action/lib/runtime.mjs"]) {
    for (const m of read(f).matchAll(/from "([^"]+)"/g)) assert.ok(m[1].startsWith("node:") || m[1].startsWith("."), `${f} imports ${m[1]}`);
  }
  for (const f of ["api/_lib/enrich.js", "api/_lib/sarif.js", "api/_lib/fingerprint.js", "api/_lib/ruleCatalog.js", "api/_lib/engineVersion.js"]) {
    for (const m of read(f).matchAll(/from "([^"]+)"/g)) assert.ok(m[1].startsWith("node:") || m[1].startsWith("."), `${f} imports ${m[1]}`);
  }
});

test("release workflow: version tags only, drift check before release, binary + checksum, major tag moves", () => {
  const y = read(".github/workflows/release.yml");
  assert.match(y, /tags: \["v\[0-9\]\+\.\[0-9\]\+\.\[0-9\]\+"\]/);
  assert.match(y, /contents: write/);
  assert.ok(y.indexOf("check-binary-drift.mjs") < y.indexOf("gh release create"), "the drift check runs first");
  assert.match(y, /repo-sight-linux-x64\.sha256/);
  assert.match(y, /git push -f origin "refs\/tags\/\$major"/);
});

test("self-test workflow: runs ./ with full history, never blocks", () => {
  const y = read(".github/workflows/repo-sight.yml");
  assert.match(y, /uses: \.\/\n/);
  assert.match(y, /fetch-depth: 0/);
  assert.match(y, /continue-on-error: true/);
  assert.match(y, /pull-requests: write/);
  assert.equal(/pull_request_target/.test(y), false);
});

// ---- dependency cycles (V3 item 11) --------------------------------------------------------------------
const cyc = (over = {}) => ({ introducedTotal: 1, resolved: 0, headTotal: 1, baseTotal: 0, introduced: [{ status: "new", size: 3, files: ["a.h", "b.h", "c.h"], filesTruncated: false, loop: ["a.h", "b.h", "c.h", "a.h"], addedFiles: [] }], ...over });

test("comment: a new dependency cycle shows its loop; none, or no base, shows nothing", () => {
  const cmp = compareReports(null, summarize({}) && { files: [], violations: [] });
  const withCycle = buildComment(cmp, { cycles: cyc() });
  assert.match(withCycle, /### New dependency cycle\n/);
  assert.match(withCycle, /New cycle \(3 files\): `a\.h` → `b\.h` → `c\.h` → `a\.h`/);
  assert.match(withCycle, /C, C\+\+ and Java/, "says what the graph covers");
  assert.equal(buildComment(cmp, { cycles: cyc({ introducedTotal: 0, introduced: [] }) }).includes("dependency cycle"), false);
  assert.equal(buildComment(cmp, { cycles: null }).includes("dependency cycle"), false);
});

test("comment: a grown cycle names the files that joined it, long loops and many cycles are cut", () => {
  const grown = { status: "grown", size: 9, files: [], filesTruncated: false, loop: Array.from({ length: 14 }, (_, i) => `f${i}.h`), addedFiles: ["n1.h", "n2.h", "n3.h", "n4.h"] };
  const many = cyc({ introducedTotal: 8, introduced: [grown, ...Array(6).fill({ ...grown, status: "new", addedFiles: [] })] });
  const body = buildComment(compareReports(null, { files: [], violations: [] }), { cycles: many });
  assert.match(body, /### New dependency cycles\n/);
  assert.match(body, /Cycle grew \(9 files\):.*…\(\+5\) · added `n1\.h`, `n2\.h`, `n3\.h`, \+1 more/);
  assert.match(body, /…and 3 more\./);
});

test("comment: a hostile path in a cycle cannot break out of its code span", () => {
  const evil = "x`](http://evil)\n<img src=x onerror=1>.h";
  const body = buildComment(compareReports(null, { files: [], violations: [] }), { cycles: cyc({ introduced: [{ status: "new", size: 2, files: [evil], filesTruncated: false, loop: [evil, "b.h", evil], addedFiles: [] }] }) });
  const line = body.split("\n").find((l) => l.startsWith("- New cycle"));
  assert.ok(line && !line.includes("\n") && !line.includes("`](") , line);
});

test("e2e: a change that makes two headers include each other says so, and the output counts it", { skip: !CAN_RUN }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "rs-cyc-"));
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, "a.h"), "int a();\n");
  writeFileSync(join(dir, "b.h"), '#include "a.h"\nint b();\n');
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "base");
  const base = git(dir, "rev-parse", "HEAD");
  writeFileSync(join(dir, "a.h"), '#include "b.h"\nint a();\n');
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "head");

  const { env } = actionsEnv(dir, { base });
  const { calls, fetchImpl } = ghFake((u, init) => (init.method === "GET" ? ok([]) : ok({})));
  const r = await run({ env, fetchImpl, log: () => {} });
  assert.equal(r.exitCode, 0);
  assert.equal(outputs(env.GITHUB_OUTPUT)["new-cycles"], "1");
  const post = calls.find((c) => c.method === "POST");
  assert.match(post.body.body, /### New dependency cycle\n/);
  assert.match(post.body.body, /`a\.h` → `b\.h` → `a\.h`/);

  // The same cycle on both sides is old debt: reported as 0 new.
  writeFileSync(join(dir, "c.h"), "int c();\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "unrelated");
  const second = actionsEnv(dir, { base: git(dir, "rev-parse", "HEAD~1") });
  const r2 = await run({ env: second.env, fetchImpl: ghFake((u, init) => (init.method === "GET" ? ok([]) : ok({}))).fetchImpl, log: () => {} });
  assert.equal(r2.exitCode, 0);
  assert.equal(outputs(second.env.GITHUB_OUTPUT)["new-cycles"], "0");
});
