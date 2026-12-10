// scripts/demote.test.mjs -- run with: npm run test:api
// Demote test/fixture paths: findings there rank lower in Fix First, and nothing else changes.
import test from "node:test";
import assert from "node:assert/strict";
import { enrichReport, scoreOf } from "../api/_lib/enrich.js";
import { DEMOTE_FACTOR, isDemotedPath } from "../api/_lib/demote.js";
import { RULES } from "../api/_lib/ruleCatalog.js";
import { ConfigError, parseConfig } from "../action/lib/config.mjs";
import { pathMatcher } from "../action/lib/glob.mjs";

const ruleWith = (tier, confidence) => Object.keys(RULES).find((r) => RULES[r].tier === tier && RULES[r].confidence === confidence);
const CRIT = ruleWith("critical", "high") ?? ruleWith("critical", "medium");
const LOW = Object.keys(RULES).find((r) => RULES[r].tier === "low");
const viol = (path, ruleId = CRIT, line = 1) => ({ path, line, ruleId, language: "javascript", message: "m", severity: "warning", category: "style" });
const make = (violations, opts) => enrichReport({ schemaVersion: 2, project: { filesAnalyzed: 2, healthScore: 80, healthGrade: "B", scoreBreakdown: {} }, files: [], violations }, opts);

test("isDemotedPath: directory names and file conventions match", () => {
  for (const p of [
    "test/a.js", "src/tests/a.py", "pkg/__tests__/x.ts", "spec/a.rb", "a/fixtures/b.js", "a/__fixtures__/b.js", "a/testdata/b.go",
    "src/__mocks__/x.js", "e2e/login.ts", "Test/Foo.cs", "src/foo.test.ts", "src/foo.spec.js", "pkg/foo_test.go", "x/test_foo.py",
    "test_util.c", "src/FooTest.java", "src/FooTests.cs", "src/FooTest.php", "a\\tests\\b.py",
  ]) assert.equal(isDemotedPath(p), true, p);
});

test("isDemotedPath: substrings, lookalikes and bad input do not match", () => {
  for (const p of [
    "src/latest/a.js", "src/contest.py", "src/testing/a.js", "src/test-utils/a.js", "src/attest.go", "src/main.js", "src/Latest.java", "src/protest.test", "a.js",
  ]) assert.equal(isDemotedPath(p), false, p);
  for (const bad of [null, undefined, 42, {}, "", "/", "x".repeat(5000)]) assert.equal(isDemotedPath(bad), false);
});

test("a test-path finding is split into its own lower-ranked group; tier, confidence and counts stay", () => {
  const r = make([viol("src/app.js"), viol("test/app.test.js"), viol("test/other.test.js", CRIT, 7)]);
  assert.equal(r.fixFirst.length, 2);
  const [prod, tests] = r.fixFirst;
  assert.equal(prod.demoted, undefined, "production group carries no flag");
  assert.equal(prod.count, 1);
  assert.equal(tests.demoted, true);
  assert.equal(tests.count, 2);
  assert.equal(tests.tier, prod.tier);
  assert.equal(tests.confidence, prod.confidence);
  assert.equal(prod.score, scoreOf(prod.tier, prod.confidence));
  assert.equal(tests.score, Math.round(scoreOf(tests.tier, tests.confidence) * DEMOTE_FACTOR * 10) / 10);
  assert.ok(prod.rank < tests.rank);
  assert.equal(r.tierCounts[prod.tier], 3, "tierCounts still count every finding");
  assert.ok(r.violations.every((v) => v.tier === prod.tier), "per-violation tier untouched");
});

test("a demoted critical still outranks a production low, and loses to a production critical", () => {
  const r = make([viol("test/a.test.js"), viol("src/b.js", LOW), viol("src/c.js")]);
  const titles = r.fixFirst.map((g) => `${g.tier}${g.demoted ? "-demoted" : ""}`);
  assert.deepEqual(titles, [`${r.fixFirst[0].tier}`, `${r.fixFirst[0].tier}-demoted`, "low"]);
  assert.ok(r.fixFirst[0].score > r.fixFirst[1].score && r.fixFirst[1].score > r.fixFirst[2].score);
});

test("with no test paths the output has no demoted key and matches the old shape", () => {
  const r = make([viol("src/a.js"), viol("src/b.js")]);
  assert.equal(r.fixFirst.length, 1);
  assert.equal("demoted" in r.fixFirst[0], false);
});

test("demoteTests: false turns the built-in rule off; demotePaths adds paths", () => {
  const off = make([viol("test/a.test.js")], { demoteTests: false });
  assert.equal(off.fixFirst[0].demoted, undefined);
  const extra = make([viol("examples/a.js"), viol("src/b.js")], { demotePaths: pathMatcher(["examples/**"]) });
  assert.equal(extra.fixFirst.find((g) => g.demoted)?.count, 1);
  const both = make([viol("test/a.js")], { demoteTests: false, demotePaths: pathMatcher(["test/**"]) });
  assert.equal(both.fixFirst[0].demoted, true, "explicit demote globs still apply when the built-in rule is off");
});

test("an already enriched report is left alone (stored scans keep their ranking)", () => {
  const once = make([viol("test/a.test.js")]);
  const snapshot = JSON.stringify(once.fixFirst);
  enrichReport(once, { demoteTests: false });
  assert.equal(JSON.stringify(once.fixFirst), snapshot);
});

test("repo-sight.yml: demote_tests and demote are validated", () => {
  const c = parseConfig('version: 1\ndemote_tests: false\ndemote:\n  - "examples/**"\n');
  assert.equal(c.demoteTests, false);
  assert.deepEqual(c.demote, ["examples/**"]);
  const d = parseConfig("version: 1\n");
  assert.equal(d.demoteTests, true);
  assert.deepEqual(d.demote, []);
  assert.throws(() => parseConfig("version: 1\ndemote_tests: yes please\n"), ConfigError);
  assert.throws(() => parseConfig("version: 1\ndemote: examples\n"), ConfigError);
  assert.throws(() => parseConfig("version: 1\ndemote:\n  - 5\n"), ConfigError);
  assert.throws(() => parseConfig(`version: 1\ndemote:\n${Array.from({ length: 101 }, (_, i) => `  - a${i}/**`).join("\n")}\n`), ConfigError);
});
