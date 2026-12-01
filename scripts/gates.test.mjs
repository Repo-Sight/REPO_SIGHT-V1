// scripts/gates.test.mjs -- run with: npm run test:api
// REPO-SIGHT gates (V3 plan, item 8): the repo-sight.yml reader and validator, the glob dialects, the
// pass/fail decision, and end-to-end runs on real git repositories with the real engine.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { enrichReport } from "../api/_lib/enrich.js";
import { RULES } from "../api/_lib/ruleCatalog.js";
import { compareReports } from "../action/lib/core.mjs";
import { ConfigError, parseConfig, PRESETS } from "../action/lib/config.mjs";
import { dropSkippedRules, evaluateGate, longChangedFunctions, NO_GATE, ruleMode } from "../action/lib/gates.mjs";
import { compilePathGlob, compileRuleGlob, GlobError, pathMatcher } from "../action/lib/glob.mjs";
import { parseYaml, YamlError } from "../action/lib/yaml.mjs";
import { run } from "../action/repo-sight.mjs";

const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const BIN = join(ROOT, "backend", "bin", "linux-x64-cma");
const CAN_RUN = process.platform === "linux" && process.arch === "x64" && existsSync(BIN);

// ---- the YAML subset -------------------------------------------------------------------------------

test("parseYaml reads maps, lists, quoted keys, comments, numbers and booleans", () => {
  const doc = parseYaml('version: 1\nfail_under: 70 # a comment\nflag: true\nname: "a # not a comment"\nignore:\n  - "**/test/**"\n  - vendor/\nrules:\n  "*-x": block\n  js-eval: skip\nflow: [a, "b,c"]\nseq:\n- x\n- z\nnone:\n');
  assert.deepEqual({ ...doc, ignore: [...doc.ignore], rules: { ...doc.rules }, flow: [...doc.flow], seq: [...doc.seq] }, {
    version: 1, fail_under: 70, flag: true, name: "a # not a comment", ignore: ["**/test/**", "vendor/"], rules: { "*-x": "block", "js-eval": "skip" }, flow: ["a", "b,c"], seq: ["x", "z"], none: null,
  });
  assert.equal(parseYaml(""), null);
  assert.equal(parseYaml("# only a comment\n"), null);
  assert.equal(Object.getPrototypeOf(doc), null, "maps have no prototype");
});

test("parseYaml refuses what it does not understand, with a line number", () => {
  const bad = {
    "a: 1\na: 2": /Line 2.*twice/,
    "a:\n\t- x": /tabs/,
    "a: *x": /start with "\*".*quotes/,
    "a: yes": /true or false/,
    "a:\n  - b: c": /Line 2/,
    "a: [1, [2]]": /no nesting/,
    'x: "u': /unterminated/,
    "a: 1\n  b: 2": /indentation/,
    "---\na: 1\n---\nb: 2": /one document/,
    "__proto__: 1": /not allowed/,
    "a: {b: 1}": /start with "\{"/,
    "a: |\n  text": /start with "\|"/,
    "a: 1\u0000": /control characters/,
  };
  for (const [text, re] of Object.entries(bad)) assert.throws(() => parseYaml(text), (e) => e instanceof YamlError && re.test(e.message), JSON.stringify(text));
  assert.throws(() => parseYaml("a: 1\n".repeat(700)), /600 lines/);
  assert.throws(() => parseYaml(`a: ${"x".repeat(70_000)}`), /64 KB/);
  assert.throws(() => parseYaml(`a: ${"x".repeat(400)}`), /300 characters/);
  const deep = ["a:", "  b:", "    c:", "      d:", "        e:", "          f: 1"].join("\n");
  assert.throws(() => parseYaml(deep), /levels deep/);
});

test("parseYaml echoes at most 40 characters of the file in an error", () => {
  try {
    parseYaml(`${"k".repeat(200)} nope`);
    assert.fail("should throw");
  } catch (e) {
    assert.ok(e.message.length < 200, e.message);
  }
});

// ---- the glob dialects -----------------------------------------------------------------------------

test("path globs: * stays inside a directory, ** crosses, no slash means any depth, a directory covers what is below", () => {
  const m = pathMatcher(["vendor/**", "*.min.js", "src/*/gen", "docs/", "a?.py"]);
  for (const yes of ["vendor/x.js", "vendor/a/b/c.py", "app.min.js", "web/app.min.js", "src/m/gen/x.c", "docs/readme.md", "docs/a/b.md", "ab.py", "x/ac.py"]) assert.equal(m(yes), true, yes);
  for (const no of ["src/gen/x.c", "src/a/b/gen", "vendors/x.js", "app.js", "abc.py", "doc/x"]) assert.equal(m(no), false, no);
  assert.equal(pathMatcher([])("anything"), false);
  assert.equal(pathMatcher(["**/test/**"])("a/b/test/c.js"), true);
  assert.equal(pathMatcher(["**/test/**"])("test/c.js"), true);
});

test("path globs refuse absolute paths, .., backslashes, empty and long patterns, and too many stars", () => {
  for (const bad of ["", "/etc", "../x", "a/../b", "a\\b", "x".repeat(201), "*".repeat(9), "a\u0001"]) assert.throws(() => compilePathGlob(bad), GlobError, JSON.stringify(bad));
  // A pattern full of stars cannot make matching slow: matching is linear in pattern x path, never exponential.
  const t = Date.now();
  const m = pathMatcher(["*a*a*a*a*a*a*a*b", "**/a**/*a*a*b"]);
  assert.equal(m("a".repeat(1000)), false);
  assert.equal(m(`${"a/".repeat(500)}a`), false);
  assert.equal(m("a".repeat(2000)), false, "a path over 1024 characters is never matched");
  assert.ok(Date.now() - t < 1500, `took ${Date.now() - t} ms`);
});

test("rule globs: ids and *, nothing else", () => {
  assert.ok(compileRuleGlob("*-long-function")("py-long-function"));
  assert.ok(!compileRuleGlob("js-eval")("js-eval-x"));
  assert.ok(compileRuleGlob("*-a*b-*")("js-a1b-x") && !compileRuleGlob("*-a*b-*")("js-a1c-x"));
  for (const bad of ["", "a b", "a/b", "a*b*c*d*e*f", "x".repeat(81)]) assert.throws(() => compileRuleGlob(bad), GlobError, JSON.stringify(bad));
});

// ---- the config ------------------------------------------------------------------------------------

test("parseConfig: a minimal file, every key, and the defaults", () => {
  assert.deepEqual(parseConfig("version: 1\n"), { version: 1, preset: null, failUnder: null, noNewCritical: false, minConfidence: "high", maxFunctionLines: null, ignore: [], rules: [] });
  const c = parseConfig('version: 1\nfail_under: 70\nno_new_critical: true\nmin_confidence: medium\nmax_function_lines: 80\nignore:\n  - "vendor/**"\nrules:\n  js-eval: warn\n  "*-complex-function": block\n');
  assert.equal(c.failUnder, 70);
  assert.equal(c.noNewCritical, true);
  assert.equal(c.minConfidence, "medium");
  assert.equal(c.maxFunctionLines, 80);
  assert.deepEqual(c.ignore, ["vendor/**"]);
  assert.deepEqual(c.rules, [{ pattern: "js-eval", mode: "warn" }, { pattern: "*-complex-function", mode: "block" }]);
});

test("parseConfig: the ai-agent preset gives defaults and your own values win", () => {
  const p = parseConfig("version: 1\npreset: ai-agent\n");
  assert.equal(p.noNewCritical, true);
  assert.equal(p.maxFunctionLines, PRESETS["ai-agent"].max_function_lines);
  assert.deepEqual(p.rules.map((r) => [r.pattern, r.mode]), [["*-complex-function", "block"], ["*-unreviewed-placeholder", "block"]]);
  const mine = parseConfig('version: 1\npreset: ai-agent\nmax_function_lines: 40\nno_new_critical: false\nrules:\n  "*-unreviewed-placeholder": warn\n');
  assert.equal(mine.maxFunctionLines, 40);
  assert.equal(mine.noNewCritical, false);
  assert.equal(ruleMode(mine, "py-unreviewed-placeholder"), "warn", "your rule comes before the preset's");
  assert.equal(ruleMode(mine, "py-complex-function"), "block");
});

test("parseConfig: every mistake is an error that names the key", () => {
  const bad = {
    "": /empty/,
    "- a\n": /key: value/,
    "fail_under: 70\n": /"version: 1" is required/,
    "version: 2\n": /"version: 1" is required/,
    "version: 1\nfail_unde: 70\n": /Unknown key "fail_unde"/,
    "version: 1\nlanguages:\n  x: c\n": /Unknown key "languages"/,
    "version: 1\nfail_under: 101\n": /fail_under/,
    "version: 1\nfail_under: abc\n": /fail_under/,
    "version: 1\nno_new_critical: maybe\n": /no_new_critical/,
    "version: 1\nmin_confidence: certain\n": /min_confidence/,
    "version: 1\nmax_function_lines: 3\n": /max_function_lines/,
    "version: 1\npreset: nope\n": /preset/,
    "version: 1\nignore: vendor\n": /ignore/,
    'version: 1\nignore:\n  - "/etc"\n': /ignore.*\/etc/,
    "version: 1\nrules:\n  js-eval: off\n": /true or false/,
    "version: 1\nrules:\n  js-eval: maybe\n": /skip, warn, block/,
    'version: 1\nrules:\n  "a b": block\n': /rules/,
  };
  for (const [text, re] of Object.entries(bad)) assert.throws(() => parseConfig(text), (e) => e instanceof ConfigError && re.test(e.message), JSON.stringify(text));
  assert.throws(() => parseConfig(`version: 1\nignore:\n${'  - "a"\n'.repeat(101)}`), /at most 100/);
});

// ---- the decision ----------------------------------------------------------------------------------

const ruleWith = (tier, confidence) => {
  const id = Object.keys(RULES).find((r) => RULES[r].tier === tier && RULES[r].confidence === confidence);
  assert.ok(id, `the rule catalog has a ${tier}/${confidence} rule`);
  return id;
};
const CRIT_HIGH = ruleWith("critical", "high");
const CRIT_MED = ruleWith("critical", "medium");
const LOW_ANY = Object.keys(RULES).find((r) => RULES[r].tier === "low");

const viol = (over = {}) => ({ path: "a.js", line: 1, ruleId: CRIT_HIGH, language: "javascript", message: "a finding", severity: "warning", category: "style", ...over });
function report({ score = 80, violations = [], files = [] } = {}) {
  return enrichReport({
    schemaVersion: 2,
    project: { filesAnalyzed: 3, healthScore: score, healthGrade: "B", scoreBreakdown: { complexityDensity: 70, avgFunctionLength: 80, commentCoverage: 60, todoDensity: 100, nestingDepth: 90 } },
    files, violations,
  });
}
const cfg = (text) => parseConfig(`version: 1\n${text}`);
const fn = (name, startLine, endLine) => ({ name, startLine, endLine, lineCount: endLine - startLine + 1 });
const lines = (...n) => new Set(n);

test("evaluateGate: no config, or a config that gates nothing, is not a gate", () => {
  const head = report();
  const cmp = compareReports(report(), head);
  assert.equal(evaluateGate({ config: null, cmp, head }), NO_GATE);
  const none = evaluateGate({ config: cfg("ignore:\n  - x\n"), cmp, head, hidden: 3 });
  assert.equal(none.enabled, false);
  assert.equal(none.passed, true);
  assert.equal(none.hidden, 3);
});

test("evaluateGate: fail_under looks at the score alone, with or without a base", () => {
  const head = report({ score: 64 });
  const alone = compareReports(null, head);
  assert.equal(evaluateGate({ config: cfg("fail_under: 70\n"), cmp: alone, head }).passed, false);
  assert.equal(evaluateGate({ config: cfg("fail_under: 64\n"), cmp: alone, head }).passed, true, "equal to the limit passes");
  const g = evaluateGate({ config: cfg("fail_under: 70\n"), cmp: alone, head });
  assert.match(g.checks[0].detail, /64/);
});

test("evaluateGate: no_new_critical blocks only NEW findings the engine is sure about", () => {
  const base = report({ violations: [viol({ path: "old.js", line: 4 })] });
  const head = report({ violations: [viol({ path: "old.js", line: 4 }), viol({ path: "new.js", line: 2 })] });
  const cmp = compareReports(base, head);
  const g = evaluateGate({ config: cfg("no_new_critical: true\n"), cmp, head, base });
  assert.equal(g.passed, false);
  assert.deepEqual(g.checks[0].items.map((i) => i.path), ["new.js"], "old debt is not listed");
  // no new critical finding: passes
  const same = compareReports(base, base);
  assert.equal(evaluateGate({ config: cfg("no_new_critical: true\n"), cmp: same, head: base, base }).passed, true);
  // medium confidence is below the default bar: a warning, not a block
  const headMed = report({ violations: [viol({ path: "n.js", ruleId: CRIT_MED })] });
  const medCmp = compareReports(report(), headMed);
  const lenient = evaluateGate({ config: cfg("no_new_critical: true\n"), cmp: medCmp, head: headMed });
  assert.equal(lenient.passed, true);
  assert.equal(lenient.checks[0].warnings, 1);
  assert.equal(evaluateGate({ config: cfg("no_new_critical: true\nmin_confidence: medium\n"), cmp: medCmp, head: headMed }).passed, false);
  // a rule set to warn never blocks, even when critical
  assert.equal(evaluateGate({ config: cfg(`no_new_critical: true\nrules:\n  ${CRIT_HIGH}: warn\n`), cmp, head, base }).passed, true);
  // without a base there is nothing to call new
  const alone = evaluateGate({ config: cfg("no_new_critical: true\n"), cmp: compareReports(null, head), head });
  assert.equal(alone.checks[0].status, "skipped");
  assert.equal(alone.passed, true);
});

test("evaluateGate: a blocking rule fails on a new finding whatever its tier or confidence", () => {
  const head = report({ violations: [viol({ path: "n.js", ruleId: LOW_ANY })] });
  const cmp = compareReports(report(), head);
  const g = evaluateGate({ config: cfg(`rules:\n  ${LOW_ANY}: block\n`), cmp, head });
  assert.equal(g.passed, false);
  assert.equal(g.checks[0].id, "blocked_rules");
  assert.equal(evaluateGate({ config: cfg(`rules:\n  ${LOW_ANY}: warn\n  other-rule: block\n`), cmp, head }).passed, true);
});

test("ruleMode: an exact id beats a pattern, and the first matching pattern wins", () => {
  const c = cfg('rules:\n  "*-long-*": warn\n  js-long-method: block\n  "js-*": skip\n');
  assert.equal(ruleMode(c, "js-long-method"), "block");
  assert.equal(ruleMode(c, "py-long-method"), "warn");
  assert.equal(ruleMode(c, "js-eval"), "skip");
  assert.equal(ruleMode(c, "cpp-eval"), null);
  assert.equal(ruleMode(null, "x"), null);
});

test("dropSkippedRules removes findings of skipped rules and counts them", () => {
  const r = { violations: [{ ruleId: "js-eval" }, { ruleId: "py-todo" }, { ruleId: "js-eval" }] };
  assert.equal(dropSkippedRules(r, cfg("rules:\n  js-eval: skip\n")), 2);
  assert.deepEqual(r.violations, [{ ruleId: "py-todo" }]);
  assert.equal(dropSkippedRules({ violations: [{ ruleId: "x" }] }, cfg("rules:\n  x: block\n")), 0);
  assert.equal(dropSkippedRules({}, cfg("rules:\n  x: skip\n")), 0);
  assert.equal(dropSkippedRules(null, null), 0);
});

test("longChangedFunctions: crossed, worse, old, and untouched functions", () => {
  const f = (functions) => [{ path: "a.js", functions }];
  const base = report({ files: f([fn("grew", 1, 30), fn("same", 40, 70), fn("small", 80, 85)]) });
  const head = report({ files: f([fn("grew", 1, 35), fn("same", 40, 70), fn("small", 80, 100), fn("fresh", 110, 150), fn("untouched", 200, 260)]) });
  const added = new Map([["a.js", { added: lines(33, 50, 90, 120), isNew: false }]]);
  const out = longChangedFunctions({ head, base, added, limit: 20 });
  const by = Object.fromEntries(out.map((x) => [x.name, x.verdict]));
  assert.deepEqual(by, { grew: "worse", same: "old", small: "crossed", fresh: "crossed" });
  assert.equal(out.find((x) => x.name === "grew").before, 30);
  // a new file: every long function in it is crossed
  const newFile = longChangedFunctions({ head, base: null, added: new Map([["a.js", { added: lines(), isNew: true }]]), limit: 20 });
  assert.ok(newFile.every((x) => x.verdict === "crossed") && newFile.length === 5);
  // a file the diff does not mention is ignored
  assert.deepEqual(longChangedFunctions({ head, base, added: new Map(), limit: 20 }), []);
});

test("longChangedFunctions: functions of the same name are matched by order, and an unmatched count reads as crossed", () => {
  const mk = (...fns) => report({ files: [{ path: "a.js", functions: fns }] });
  const base = mk(fn("cb", 1, 30), fn("cb", 40, 45));
  const head = mk(fn("cb", 1, 34), fn("cb", 40, 45));
  const added = new Map([["a.js", { added: lines(10), isNew: false }]]);
  assert.equal(longChangedFunctions({ head, base, added, limit: 20 })[0].verdict, "worse");
  const headMore = mk(fn("cb", 1, 30), fn("cb", 40, 45), fn("cb", 50, 80));
  assert.equal(longChangedFunctions({ head: headMore, base, added: new Map([["a.js", { added: lines(10, 60), isNew: false }]]), limit: 20 }).every((x) => x.verdict === "crossed"), true);
});

test("evaluateGate: max_function_lines fails on crossed or worse, warns on old, skips without a diff", () => {
  const files = (end) => [{ path: "a.js", functions: [fn("big", 1, end)] }];
  const base = report({ files: files(30) });
  const added = (l) => new Map([["a.js", { added: lines(l), isNew: false }]]);
  const run1 = (head, a) => evaluateGate({ config: cfg("max_function_lines: 20\n"), cmp: compareReports(base, head), head, base, added: a });
  const worse = run1(report({ files: files(35) }), added(5));
  assert.equal(worse.passed, false);
  assert.match(worse.checks[0].items[0].message, /up from 30/);
  const old = run1(report({ files: files(30) }), added(5));
  assert.equal(old.passed, true);
  assert.equal(old.checks[0].warnings, 1);
  assert.equal(run1(report({ files: files(35) }), added(99)).passed, true, "not touched: old debt");
  const skipped = run1(report({ files: files(35) }), null);
  assert.equal(skipped.checks[0].status, "skipped");
  assert.equal(skipped.passed, true);
});

// ---- end to end: real git repositories and the real engine ----------------------------------------

const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t.t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t.t", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" };
const git = (cwd, ...a) => execFileSync("git", a, { cwd, env: GIT_ENV, encoding: "utf8" }).trim();
const GOOD = 'def add(a, b):\n    """Add two numbers."""\n    return a + b\n';
const body = (n, extra = "") => `\n\ndef big(x):\n${"    x += 1\n".repeat(n)}${extra}    return x\n`;
const MESSY =
  "\n\ndef messy(x):\n    if x > 1:\n        if x > 2:\n            if x > 3:\n                if x > 4:\n                    if x > 5:\n                        if x > 6:\n                            return 1\n" +
  "    # TODO fix this\n    for i in range(10):\n        if i == 1 or i == 2 or i == 3 or i == 4 or i == 5 or i == 6 or i == 7 or i == 8 or i == 9 or i == 10 or i == 11:\n            print(i)\n    return 0\n";

function put(dir, files) {
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), c);
  }
}
/** A repository with a base commit and a head commit; each is a map of path -> content. */
function repoWith(baseFiles, headFiles) {
  const dir = mkdtempSync(join(tmpdir(), "rs-gate-"));
  git(dir, "init", "-q", "-b", "main");
  put(dir, baseFiles);
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "base");
  const base = git(dir, "rev-parse", "HEAD");
  put(dir, headFiles);
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "head");
  return { dir, base };
}
async function check(dir, base, { extra = {} } = {}) {
  const work = mkdtempSync(join(tmpdir(), "rs-genv-"));
  const eventPath = join(work, "event.json");
  writeFileSync(eventPath, JSON.stringify({ repository: { full_name: "o/r" }, pull_request: { number: 7, base: { sha: base, ref: "main" }, head: { repo: { full_name: "o/r" } } } }));
  const env = {
    PATH: process.env.PATH, HOME: work, GIT_CONFIG_GLOBAL: "/dev/null", GITHUB_ACTIONS: "true", GITHUB_WORKSPACE: dir, GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: eventPath,
    GITHUB_REPOSITORY: "o/r", GITHUB_OUTPUT: join(work, "out.txt"), GITHUB_STEP_SUMMARY: join(work, "summary.md"), RUNNER_TEMP: work, INPUT_COMMENT: "false", ...extra,
  };
  const logs = [];
  const r = await run({ env, argv: [], log: (l) => logs.push(l) });
  const summary = existsSync(env.GITHUB_STEP_SUMMARY) ? readFileSync(env.GITHUB_STEP_SUMMARY, "utf8") : "";
  return { r, logs: logs.join("\n"), summary };
}

test("e2e: a function this change makes too long fails the gate, with an error on its line", { skip: !CAN_RUN }, async () => {
  const { dir, base } = repoWith({ "app.py": GOOD }, { "app.py": GOOD + body(14), "repo-sight.yml": "version: 1\nmax_function_lines: 10\n" });
  const { r, logs, summary } = await check(dir, base);
  assert.equal(r.exitCode, 1);
  assert.equal(r.gate, "fail");
  assert.match(summary, /Gate: \*\*failed\*\*/);
  assert.match(summary, /big/);
  assert.match(logs, /::error file=app\.py,line=\d+,title=REPO-SIGHT gate function-length::big is \d+ lines/);
  assert.match(logs, /::error title=REPO-SIGHT gate::Gate failed: Changed functions at most 10 lines/);
  // The same change under a limit it respects passes.
  const ok = repoWith({ "app.py": GOOD }, { "app.py": GOOD + body(14), "repo-sight.yml": "version: 1\nmax_function_lines: 40\n" });
  const second = await check(ok.dir, ok.base);
  assert.equal(second.r.exitCode, 0);
  assert.equal(second.r.gate, "pass");
});

test("e2e: old long functions are warnings; growing one is a failure", { skip: !CAN_RUN }, async () => {
  const cfgText = "version: 1\nmax_function_lines: 10\n";
  const oldDebt = repoWith({ "app.py": GOOD + body(14), "repo-sight.yml": cfgText }, { "app.py": GOOD + body(14).replace("x += 1", "x += 2") });
  const a = await check(oldDebt.dir, oldDebt.base);
  assert.equal(a.r.gate, "pass", "touched but not longer");
  assert.equal(a.r.exitCode, 0);
  const untouched = repoWith({ "app.py": GOOD + body(14), "repo-sight.yml": cfgText }, { "other.py": GOOD });
  assert.equal((await check(untouched.dir, untouched.base)).r.gate, "pass");
  const grew = repoWith({ "app.py": GOOD + body(14), "repo-sight.yml": cfgText }, { "app.py": GOOD + body(16) });
  const b = await check(grew.dir, grew.base);
  assert.equal(b.r.gate, "fail");
  assert.match(b.summary, /up from/);
});

test("e2e: the base commit's repo-sight.yml wins, so a pull request cannot loosen its own gate", { skip: !CAN_RUN }, async () => {
  const { dir, base } = repoWith({ "app.py": GOOD, "repo-sight.yml": "version: 1\nfail_under: 100\n" }, { "app.py": GOOD + MESSY, "repo-sight.yml": "version: 1\nfail_under: 0\n" });
  const { r, summary } = await check(dir, base);
  assert.equal(r.gate, "fail");
  assert.equal(r.exitCode, 1);
  assert.match(summary, /Score at least 100/);
});

test("e2e: ignore leaves files out of the scan, so they add no findings and no score change", { skip: !CAN_RUN }, async () => {
  const head = { "legacy/old.py": GOOD + MESSY };
  const withIgnore = repoWith({ "app.py": GOOD }, { ...head, "repo-sight.yml": 'version: 1\nno_new_critical: true\nignore:\n  - "legacy/**"\n' });
  const a = await check(withIgnore.dir, withIgnore.base);
  assert.equal(a.r["new-findings"], 0);
  assert.equal(a.r.gate, "pass");
  assert.equal(a.r["score-change"], 0);
  const without = repoWith({ "app.py": GOOD }, { ...head, "repo-sight.yml": "version: 1\nno_new_critical: true\n" });
  assert.ok((await check(without.dir, without.base)).r["new-findings"] > 0, "the control run does see them");
});

test("e2e: a bad or unsafe repo-sight.yml fails the job with a clear message", { skip: !CAN_RUN }, async () => {
  const bad = repoWith({ "app.py": GOOD }, { "repo-sight.yml": "version: 2\n" });
  const a = await check(bad.dir, bad.base);
  assert.equal(a.r.exitCode, 1);
  assert.match(a.logs, /::error title=REPO-SIGHT::repo-sight\.yml: "version: 1" is required/);
  const typo = repoWith({ "app.py": GOOD }, { "repo-sight.yml": "version: 1\nfail_unde: 70\n" });
  assert.match((await check(typo.dir, typo.base)).logs, /Unknown key "fail_unde"/);

  const dir = mkdtempSync(join(tmpdir(), "rs-gate-"));
  git(dir, "init", "-q", "-b", "main");
  put(dir, { "app.py": GOOD });
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "base");
  const base = git(dir, "rev-parse", "HEAD");
  symlinkSync("/etc/hostname", join(dir, "repo-sight.yml"));
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "head");
  const b = await check(dir, base);
  assert.equal(b.r.exitCode, 1);
  assert.match(b.logs, /symbolic link/);
});

test("e2e: with no repo-sight.yml nothing can fail the build", { skip: !CAN_RUN }, async () => {
  const { dir, base } = repoWith({ "app.py": GOOD }, { "app.py": GOOD + MESSY });
  const { r, summary } = await check(dir, base);
  assert.equal(r.exitCode, 0);
  assert.equal(r.gate, "none");
  assert.doesNotMatch(summary, /Gate:/);
});

test("e2e: rules: skip drops a rule's findings and the comment says how many", { skip: !CAN_RUN }, async () => {
  const { dir, base } = repoWith({ "app.py": GOOD }, { "app.py": GOOD + MESSY, "repo-sight.yml": "version: 1\nrules:\n  \"*-deep-nesting\": skip\n  \"*-complex-function\": skip\n  \"*-todo*\": skip\nno_new_critical: true\n" });
  const { r, summary } = await check(dir, base);
  assert.equal(r.gate, "pass");
  assert.match(summary, /left out by `rules: skip`/);
});

test("e2e: from a plain directory (the CLI) fail_under works and no_new_critical is skipped for want of a base", { skip: !CAN_RUN }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "rs-cli-"));
  put(dir, { "app.py": GOOD + MESSY, "repo-sight.yml": "version: 1\nfail_under: 100\nno_new_critical: true\n" });
  const work = mkdtempSync(join(tmpdir(), "rs-cli-env-"));
  const logs = [];
  const r = await run({ env: { PATH: process.env.PATH, HOME: work, RUNNER_TEMP: work }, argv: [dir], log: (l) => logs.push(l) });
  assert.equal(r.exitCode, 1);
  assert.match(logs.join("\n"), /skipped: No new critical findings/);
  assert.match(logs.join("\n"), /repo-sight: gate failed: Score at least 100/);
});
