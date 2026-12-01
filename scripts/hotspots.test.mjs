// scripts/hotspots.test.mjs -- run with: npm run test:api
// REPO-SIGHT Action, V3 plan item 9: "debt interest", the top hotspots (complexity x churn) a pull
// request touches. Unit tests for the picker and the comment section, and end-to-end runs on real git
// repositories (full and shallow) with the real engine.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { enrichReport } from "../api/_lib/enrich.js";
import { buildComment, compareReports } from "../action/lib/core.mjs";
import { HOTSPOT_MAX_ROWS, HOTSPOT_RANK_LIMIT, hotspotsTouched } from "../action/lib/hotspots.mjs";
import { run } from "../action/repo-sight.mjs";

const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const BIN = join(ROOT, "backend", "bin", "linux-x64-cma");
const CAN_RUN = process.platform === "linux" && process.arch === "x64" && existsSync(BIN);

// ---- the picker ------------------------------------------------------------------------------------

const hot = (path, score, over = {}) => ({ path, cyclomaticComplexity: 20, maxNestingDepth: 3, commitCount: 5, linesAdded: 10, linesDeleted: 1, hotspotScore: score, ...over });
const rep = (topFiles, { mode = "git", files = null } = {}) => ({ hotspots: { gitAvailable: mode === "git", mode, topFiles }, files: files ?? topFiles.map((f) => ({ path: f.path, cyclomaticComplexity: f.cyclomaticComplexity })) });
const set = (...p) => new Set(p);

test("hotspotsTouched: no git history, a shallow clone, or an unreadable diff each give a status and no rows", () => {
  const head = rep([hot("a.js", 50)]);
  assert.equal(hotspotsTouched({ head: rep([hot("a.js", 50)], { mode: "complexity" }), changed: set("a.js") }).status, "no-history");
  assert.equal(hotspotsTouched({ head: {}, changed: set("a.js") }).status, "no-history");
  assert.equal(hotspotsTouched({ head: null, changed: set("a.js") }).status, "no-history");
  assert.equal(hotspotsTouched({ head: { hotspots: { mode: "git" } }, changed: set("a.js") }).status, "no-history");
  assert.equal(hotspotsTouched({ head, changed: set("a.js"), shallow: true }).status, "shallow");
  assert.equal(hotspotsTouched({ head, changed: null }).status, "no-diff");
  for (const r of [hotspotsTouched({ head, changed: null }), hotspotsTouched({ head, changed: set("a.js"), shallow: true })]) assert.deepEqual([r.rows, r.touched], [[], 0]);
});

test("hotspotsTouched: only changed files among the top ranks, best rank first, with the complexity change", () => {
  const head = rep([hot("low.js", 5, { cyclomaticComplexity: 9 }), hot("top.js", 80, { cyclomaticComplexity: 78, commitCount: 25 }), hot("mid.js", 30, { cyclomaticComplexity: 30 }), hot("untouched.js", 60)]);
  const base = { files: [{ path: "top.js", cyclomaticComplexity: 71 }, { path: "mid.js", cyclomaticComplexity: 30 }, { path: "low.js", cyclomaticComplexity: 9 }] };
  const r = hotspotsTouched({ head, base, changed: set("top.js", "mid.js", "low.js", "elsewhere.js") });
  assert.equal(r.status, "ok");
  assert.deepEqual(r.rows.map((x) => [x.path, x.rank]), [["top.js", 1], ["mid.js", 3], ["low.js", 4]]);
  assert.deepEqual([r.rows[0].before, r.rows[0].complexity, r.rows[0].delta, r.rows[0].commits, r.rows[0].score], [71, 78, 7, 25, 80]);
  assert.equal(r.rows[1].delta, 0);
  assert.equal(r.touched, 3);
});

test("hotspotsTouched: files new in this change, rarely edited files and zero-score files are not hotspots", () => {
  const head = rep([hot("new.js", 40), hot("flat.js", 0), hot("rare.js", 30, { commitCount: 2 }), hot("old.js", 20, { commitCount: 3 })]);
  const base = { files: [{ path: "flat.js", cyclomaticComplexity: 1 }, { path: "rare.js", cyclomaticComplexity: 1 }, { path: "old.js", cyclomaticComplexity: 18 }] };
  const r = hotspotsTouched({ head, base, changed: set("new.js", "flat.js", "rare.js", "old.js") });
  assert.deepEqual(r.rows.map((x) => [x.path, x.before, x.delta]), [["old.js", 18, 2]]);
  // with no base report there is nothing to tell new from old, so the file is listed without a change
  assert.deepEqual(hotspotsTouched({ head, base: null, changed: set("new.js") }).rows.map((x) => [x.path, x.before, x.delta]), [["new.js", null, null]]);
});

test("hotspotsTouched: only the top ranks count, and at most five rows are returned", () => {
  const files = Array.from({ length: 14 }, (_, i) => hot(`f${String(i).padStart(2, "0")}.js`, 100 - i));
  const all = new Set(files.map((f) => f.path));
  const r = hotspotsTouched({ head: rep(files), changed: all });
  assert.equal(r.touched, HOTSPOT_RANK_LIMIT, "rank 11 and below are not hotspots");
  assert.equal(r.rows.length, HOTSPOT_MAX_ROWS);
  assert.deepEqual(r.rows.map((x) => x.rank), [1, 2, 3, 4, 5]);
  // ties break by path so the order never depends on the engine's output order
  const tie = hotspotsTouched({ head: rep([hot("b.js", 10), hot("a.js", 10)]), changed: set("a.js", "b.js") });
  assert.deepEqual(tie.rows.map((x) => x.path), ["a.js", "b.js"]);
});

test("hotspotsTouched survives junk", () => {
  const head = { hotspots: { mode: "git", topFiles: [null, { path: 3 }, hot("a.js", "x"), hot("b.js", 7, { cyclomaticComplexity: "n/a", commitCount: "4" })] } };
  const r = hotspotsTouched({ head, base: { files: [null, { path: "b.js", cyclomaticComplexity: "?" }] }, changed: set("b.js", "a.js") });
  assert.deepEqual(r.rows.map((x) => [x.path, x.complexity, x.commits]), [["b.js", 0, 4]]);
});

// ---- the comment section ---------------------------------------------------------------------------

const cmpOf = () => {
  const r = enrichReport({ schemaVersion: 2, project: { filesAnalyzed: 3, healthScore: 80, healthGrade: "B", scoreBreakdown: {} }, files: [], violations: [] });
  return compareReports(r, r);
};

test("buildComment shows the debt-interest table, escapes the file name, and says when more are touched", () => {
  const hotspots = hotspotsTouched({
    head: rep([hot("src/a|b.js", 90, { cyclomaticComplexity: 78, commitCount: 25 }), hot("src/c.js", 50)]),
    base: { files: [{ path: "src/a|b.js", cyclomaticComplexity: 71 }, { path: "src/c.js", cyclomaticComplexity: 20 }] },
    changed: set("src/a|b.js", "src/c.js"),
  });
  const body = buildComment(cmpOf(), { hotspots });
  assert.match(body, /### Debt interest: hotspots this change touches/);
  assert.match(body, /These 2 files are among the top 10/);
  assert.match(body, /\| `src\/a\\\|b\.js` \| 1 \| 71 → 78 \(\+7\) \| 25 \| 90 \|/);
  assert.match(body, /\| `src\/c\.js` \| 2 \| 20 \(no change\) \|/);
  const one = buildComment(cmpOf(), { hotspots: hotspotsTouched({ head: rep([hot("a.js", 9)]), changed: set("a.js"), base: { files: [{ path: "a.js", cyclomaticComplexity: 20 }] } }) });
  assert.match(one, /This file is among the top 10/);
  assert.match(one, /20 \(no change\)/);
  const many = hotspotsTouched({ head: rep(Array.from({ length: 8 }, (_, i) => hot(`f${i}.js`, 90 - i))), changed: new Set(Array.from({ length: 8 }, (_, i) => `f${i}.js`)) });
  assert.match(buildComment(cmpOf(), { hotspots: many }), /…and 3 more\./);
});

test("buildComment: no section when nothing is touched or there is no history; a hint when the clone is shallow", () => {
  const head = rep([hot("a.js", 50)]);
  for (const h of [hotspotsTouched({ head, changed: set("other.js") }), hotspotsTouched({ head: rep([hot("a.js", 50)], { mode: "complexity" }), changed: set("a.js") }), hotspotsTouched({ head, changed: null }), null]) {
    assert.doesNotMatch(buildComment(cmpOf(), { hotspots: h }), /Debt interest|fetch-depth/);
  }
  const shallow = buildComment(cmpOf(), { hotspots: hotspotsTouched({ head, changed: set("a.js"), shallow: true }) });
  assert.match(shallow, /`fetch-depth: 0`/);
  assert.doesNotMatch(shallow, /Debt interest/);
});

// ---- end to end ------------------------------------------------------------------------------------

const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t.t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t.t", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" };
const git = (cwd, ...a) => execFileSync("git", a, { cwd, env: GIT_ENV, encoding: "utf8" }).trim();
const put = (dir, files) => {
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), c);
  }
};
const branchy = (n) => `def f${n}(x):\n    if x > 1:\n        return 1\n    if x > 2:\n        return 2\n    return 0\n`;

/** app.py changes in six commits (the base), other.py in one. Then the head commit applies `headFiles`. */
function history(headFiles) {
  const dir = mkdtempSync(join(tmpdir(), "rs-hot-"));
  git(dir, "init", "-q", "-b", "main");
  put(dir, { "app.py": branchy(0), "other.py": branchy(9) });
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "c0");
  for (let i = 1; i <= 5; i += 1) {
    put(dir, { "app.py": Array.from({ length: i + 1 }, (_, k) => branchy(k)).join("\n") });
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", `c${i}`);
  }
  const base = git(dir, "rev-parse", "HEAD");
  put(dir, headFiles);
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "head");
  return { dir, base };
}
async function check(dir, base) {
  const work = mkdtempSync(join(tmpdir(), "rs-henv-"));
  const eventPath = join(work, "event.json");
  writeFileSync(eventPath, JSON.stringify({ repository: { full_name: "o/r" }, pull_request: { number: 7, base: { sha: base, ref: "main" }, head: { repo: { full_name: "o/r" } } } }));
  const env = {
    PATH: process.env.PATH, HOME: work, GIT_CONFIG_GLOBAL: "/dev/null", GITHUB_ACTIONS: "true", GITHUB_WORKSPACE: dir, GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: eventPath,
    GITHUB_REPOSITORY: "o/r", GITHUB_OUTPUT: join(work, "out.txt"), GITHUB_STEP_SUMMARY: join(work, "summary.md"), RUNNER_TEMP: work, INPUT_COMMENT: "false",
  };
  const r = await run({ env, argv: [], log: () => {} });
  return { r, summary: existsSync(env.GITHUB_STEP_SUMMARY) ? readFileSync(env.GITHUB_STEP_SUMMARY, "utf8") : "", outputs: readFileSync(env.GITHUB_OUTPUT, "utf8") };
}

test("e2e: a change to the most-edited complex file shows up as debt interest, with the complexity change", { skip: !CAN_RUN }, async () => {
  const { dir, base } = history({ "app.py": `${Array.from({ length: 6 }, (_, k) => branchy(k)).join("\n")}\n${branchy(20)}\n${branchy(21)}` });
  const { r, summary, outputs } = await check(dir, base);
  assert.equal(r["hotspots-touched"], 1);
  assert.match(outputs, /hotspots-touched=1/);
  assert.match(summary, /### Debt interest: hotspots this change touches/);
  assert.match(summary, /\| `app\.py` \| 1 \| \d+ → \d+ \(\+\d+\) \| 7 \| /, summary);
});

test("e2e: a change that touches no hotspot has no section and the output is 0", { skip: !CAN_RUN }, async () => {
  const { dir, base } = history({ "brand_new.py": branchy(1) });
  const { r, summary } = await check(dir, base);
  assert.equal(r["hotspots-touched"], 0);
  assert.doesNotMatch(summary, /Debt interest/);
});

test("e2e: a shallow clone gets the fetch-depth hint instead of fake churn, and the output is empty", { skip: !CAN_RUN }, async () => {
  const { dir, base } = history({ "app.py": `${branchy(0)}\n${branchy(1)}\n${branchy(2)}` });
  const shallow = mkdtempSync(join(tmpdir(), "rs-shallow-"));
  git(tmpdir(), "clone", "-q", "--depth", "2", `file://${dir}`, shallow);
  assert.equal(git(shallow, "rev-parse", "--is-shallow-repository"), "true");
  const { r, summary } = await check(shallow, base);
  assert.equal(r["hotspots-touched"], "");
  assert.match(summary, /`fetch-depth: 0`/);
  assert.doesNotMatch(summary, /Debt interest/);
});

test("e2e: the pull request check still works when the repository has no history at all to rank", { skip: !CAN_RUN }, async () => {
  // a repository with one commit: git mode, but nothing changed after the base to touch a ranked file
  const dir = mkdtempSync(join(tmpdir(), "rs-hot1-"));
  git(dir, "init", "-q", "-b", "main");
  put(dir, { "a.py": branchy(1) });
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "base");
  const base = git(dir, "rev-parse", "HEAD");
  put(dir, { "b.py": branchy(2) });
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "head");
  const { r } = await check(dir, base);
  assert.equal(r.exitCode, 0);
  assert.equal(r["hotspots-touched"], 0);
});
