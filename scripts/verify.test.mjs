// scripts/verify.test.mjs -- run with: npm run test:api  (node --test scripts/verify.test.mjs)
//
// Guards fix verification (V3 plan, Phase 4 item 10): the patch applier, request validation,
// the before/after finding comparison (api/_lib/verify.js), and POST /api/analyze-diff with
// mode "verify" end to end against the real prebuilt analyser binary.
// Uses only node:test -- no new dependencies.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { applyPatch, validateVerifyBody, compareVerify } from "../api/_lib/verify.js";
import { assignFingerprints } from "../api/_lib/fingerprint.js";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");

// ------------------------------------------------------------ applyPatch
const SRC = "a\nb\nc\nd\ne\n";

test("applyPatch: replaces, inserts and deletes with exact context", () => {
  const patch = [
    "--- a/x.js", "+++ b/x.js",
    "@@ -1,3 +1,3 @@", " a", "-b", "+B", " c",
    "@@ -5,1 +5,2 @@", " e", "+f",
  ].join("\n");
  const r = applyPatch(SRC, patch);
  assert.equal(r.ok, true, r.error);
  assert.equal(r.content, "a\nB\nc\nd\ne\nf\n");
});

test("applyPatch: pure insertion header points at the line before", () => {
  const r = applyPatch("a\nb\n", "@@ -1,0 +2,1 @@\n+X\n");
  assert.equal(r.ok, true, r.error);
  assert.equal(r.content, "a\nX\nb\n");
});

test("applyPatch: keeps the missing trailing newline, tolerates CRLF and stripped blank context", () => {
  const r = applyPatch("a\r\n\r\nb", "@@ -1,3 +1,3 @@\n a\n\n-b\n+c\n\\ No newline at end of file\n");
  assert.equal(r.ok, true, r.error);
  assert.equal(r.content, "a\n\nc");
});

test("applyPatch: refuses a patch that does not match, no fuzz", () => {
  assert.equal(applyPatch(SRC, "@@ -1,2 +1,2 @@\n a\n-WRONG\n+x\n").ok, false);
  assert.equal(applyPatch(SRC, "@@ -2,1 +2,1 @@\n-a\n+x\n").ok, false, "line numbers are not fuzzed");
});

test("applyPatch: refuses junk, truncated hunks, overlapping hunks, multi-file patches", () => {
  assert.equal(applyPatch(SRC, "not a diff").ok, false);
  assert.equal(applyPatch(SRC, "@@ -1,3 +1,3 @@\n a\n").ok, false, "hunk shorter than header");
  assert.equal(applyPatch(SRC, "@@ -3,1 +3,1 @@\n-c\n+C\n@@ -1,1 +1,1 @@\n-a\n+A\n").ok, false, "out of order");
  const two = "diff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n@@ -1 +1 @@\n-a\n+A\ndiff --git a/b.js b/b.js\n--- a/b.js\n+++ b/b.js\n@@ -1 +1 @@\n-b\n+B\n";
  assert.equal(applyPatch(SRC, two).ok, false);
  assert.equal(applyPatch(7, "x").ok, false);
  assert.equal(applyPatch("a\n", "@@ -1,1 +1,1 @@\n?bad\n").ok, false);
});

// ------------------------------------------------------------ validateVerifyBody
const FP = "0123456789abcdef01234567.1";
const ok = (extra = {}) => ({ path: "src/a.js", fp: FP, before: "x\n", after: "y\n", ...extra });

test("validate: accepts after or patch, exactly one", () => {
  assert.equal(validateVerifyBody(ok()).after, "y\n");
  const p = validateVerifyBody({ path: "a.js", fp: FP, before: "a\nb\n", patch: "@@ -1,2 +1,2 @@\n a\n-b\n+c\n" });
  assert.equal(p.after, "a\nc\n");
  assert.equal(validateVerifyBody(ok({ patch: "@@ -1 +1 @@\n-x\n+y\n" })).error.status, 400);
  assert.equal(validateVerifyBody({ path: "a.js", fp: FP, before: "x\n" }).error.status, 400);
});

test("validate: rejects bad path, type, fingerprint, empty and oversized input", () => {
  for (const bad of [
    ok({ path: "../etc/passwd" }), ok({ path: "/abs.js" }), ok({ path: "README.md" }), ok({ path: 5 }),
    ok({ fp: "nope" }), ok({ fp: "0123456789abcdef01234567" }), ok({ fp: "0123456789abcdef01234567.0" }),
    ok({ fp: undefined }), ok({ before: "" }), ok({ before: 3 }), ok({ after: "" }), ok({ after: 9 }),
    null, "str", [],
  ]) {
    assert.equal(validateVerifyBody(bad).error?.status, 400, `should reject ${JSON.stringify(bad)?.slice(0, 80)}`);
  }
  const big = "x".repeat(2 * 1024 * 1024 + 1);
  assert.equal(validateVerifyBody(ok({ before: big })).error.status, 413);
  assert.equal(validateVerifyBody(ok({ after: big })).error.status, 413);
  assert.equal(validateVerifyBody({ path: "a.js", fp: FP, before: "x\n", patch: "x".repeat(1024 * 1024 + 1) }).error.status, 413);
  assert.equal(validateVerifyBody({ path: "a.js", fp: FP, before: "x\n", patch: "@@ -1 +1 @@\n-WRONG\n+y\n" }).error.status, 400);
});

// ------------------------------------------------------------ compareVerify
const V = (ruleId, message, line, path = "/tmp/scan-1/src/a.js") => ({ ruleId, message, line, path });
// Fingerprint of the n-th finding of a rule, computed the way compareVerify does (paths normalised).
const fpOf = (list, ruleId, n = 0) => {
  const c = list.map(v => ({ ...v, path: v.path.replace(/^\/tmp\/scan-[^/]+\/src\//, "") }));
  assignFingerprints(c);
  return c.filter(v => v.ruleId === ruleId)[n].fp;
};
const evalV = line => V("js-sec-eval", "'eval(...)' executes a string as code", line);
const varV = line => V("js-var-usage", "'var' is function-scoped", line);

test("compare: verified when the target problem is gone and nothing new appears", () => {
  const before = [evalV(3), varV(2)];
  const r = compareVerify(before, [varV(2)], fpOf(before, "js-sec-eval"));
  assert.equal(r.verdict, "verified");
  assert.equal(r.newTotal, 0);
  assert.equal(r.targetRuleId, "js-sec-eval");
  assert.deepEqual(r.counts, { before: 2, after: 1, targetBefore: 1, targetAfter: 0 });
});

test("compare: moving the code (line numbers change) does not break the match", () => {
  const before = [evalV(3), varV(2)];
  const r = compareVerify(before, [varV(12)], fpOf(before, "js-sec-eval"));
  assert.equal(r.verdict, "verified");
});

test("compare: still_present when the problem remains, with its remaining lines", () => {
  const before = [evalV(3)];
  const r = compareVerify(before, [evalV(9)], fpOf(before, "js-sec-eval"));
  assert.equal(r.verdict, "still_present");
  assert.deepEqual(r.remaining.map(x => x.line), [9]);
});

test("compare: still_present when only a measurement in the message changed", () => {
  const long = n => V("js-complexity", `Function 'run' has cyclomatic complexity ${n} (limit 10)`, 1);
  const before = [long(18)];
  assert.equal(compareVerify(before, [long(12)], fpOf(before, "js-complexity")).verdict, "still_present");
});

test("compare: regressed when the target is gone but a new problem appears", () => {
  const before = [evalV(3), varV(2)];
  const r = compareVerify(before, [varV(2), varV(5)], fpOf(before, "js-sec-eval"));
  assert.equal(r.verdict, "regressed");
  assert.equal(r.newTotal, 1);
  assert.equal(r.newFindings[0].ruleId, "js-var-usage");
  assert.equal(r.newFindings[0].line, 5);
});

test("compare: three identical hits become two -> target counts as gone", () => {
  const before = [varV(1), varV(2), varV(3)];
  const r = compareVerify(before, [varV(1), varV(2)], fpOf(before, "js-var-usage", 2));
  assert.equal(r.verdict, "verified");
  assert.equal(r.counts.targetBefore, 3);
  assert.equal(r.counts.targetAfter, 2);
});

test("compare: target_not_found when the before file never had that fingerprint", () => {
  const r = compareVerify([varV(2)], [], "ffffffffffffffffffffffff.1");
  assert.equal(r.verdict, "target_not_found");
  assert.equal(r.targetRuleId, null);
});

test("compare: junk input never throws and caps the listed new findings", () => {
  assert.equal(compareVerify(null, undefined, FP).verdict, "target_not_found");
  const before = [evalV(1)];
  const after = Array.from({ length: 80 }, (_, i) => V(`r${i}`, "m", i + 1));
  const r = compareVerify(before, after, fpOf(before, "js-sec-eval"));
  assert.equal(r.verdict, "regressed");
  assert.equal(r.newTotal, 80);
  assert.equal(r.newFindings.length, 50);
});

// ------------------------------------------------------------ handler, real binary
// Same scratch-cwd trick as scripts/diff.test.mjs: the committed binary is mode 644, so run from a
// scratch cwd holding an executable copy instead of touching the repo file.
const srcBinary = join(root, "backend", "bin", "linux-x64-cma");
const scratch = mkdtempSync(join(tmpdir(), "verify-test-"));
mkdirSync(join(scratch, "backend", "bin"), { recursive: true });
let canRun = process.platform === "linux" && existsSync(srcBinary);
if (canRun) {
  const dst = join(scratch, "backend", "bin", "linux-x64-cma");
  copyFileSync(srcBinary, dst);
  chmodSync(dst, 0o755);
  canRun = !spawnSync(dst, [], { timeout: 5000 }).error;
}
const skipE2E = !canRun ? "needs the linux-x64 analyser binary" : false;

process.chdir(scratch);
const { default: handler } = await import("../api/analyze-diff.js");

function call(body, method = "POST") {
  const res = {
    statusCode: 200, body: undefined,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
  };
  return handler({ method, body }, res).then(() => res);
}

const BEFORE = [
  "function run(x) {",
  "  var password = \"hunter2hunter2\";",
  "  return eval(x);",
  "}",
  "module.exports = run;",
  "",
].join("\n");
const FIXED = BEFORE.replace("eval(x)", "JSON.parse(x)");
const WORSE = FIXED.replace("module.exports = run;", "var extra = 1;\nmodule.exports = run;");

test("e2e: validation errors surface as 400/413 through the route", { skip: skipE2E }, async () => {
  assert.equal((await call({ mode: "verify", path: "../x.js", fp: FP, before: "x", after: "y" })).statusCode, 400);
  assert.equal((await call({ mode: "verify", path: "a.js", fp: "bad", before: "x", after: "y" })).statusCode, 400);
  assert.equal((await call({}, "GET")).statusCode, 405);
});

test("e2e: unknown fingerprint reports target_not_found, never a pass", { skip: skipE2E }, async () => {
  const r = await call({ mode: "verify", path: "src/a.js", fp: FP, before: BEFORE, after: BEFORE });
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.verdict, "target_not_found");
});

test("e2e: real fix verifies, still-present and regressed are told apart", { skip: skipE2E }, async () => {
  // Read the eval finding's fingerprint the way a report carries it: the diff route enriches
  // (and so fingerprints) every introduced finding; an all-added hunk makes all of them "introduced".
  const probe = await call({
    diff: "--- a/src/a.js\n+++ b/src/a.js\n@@ -0,0 +1,5 @@\n+x\n+x\n+x\n+x\n+x\n",
    files: [{ path: "src/a.js", content: BEFORE }],
  });
  assert.equal(probe.statusCode, 200);
  const evalFinding = probe.body.introduced.find(v => v.ruleId === "js-sec-eval");
  assert.ok(evalFinding?.fp, "diff route should return the eval finding with a fingerprint");
  const fp = evalFinding.fp;

  const fixed = await call({ mode: "verify", path: "src/a.js", fp, before: BEFORE, after: FIXED });
  assert.equal(fixed.statusCode, 200);
  assert.equal(fixed.body.verdict, "verified", JSON.stringify(fixed.body));
  assert.equal(fixed.body.targetRuleId, "js-sec-eval");
  assert.equal(typeof fixed.body.engineVersion, "string");
  assert.equal(fixed.body.counts.targetAfter, 0);

  const same = await call({ mode: "verify", path: "src/a.js", fp, before: BEFORE, after: BEFORE });
  assert.equal(same.body.verdict, "still_present");
  assert.ok(same.body.remaining.length >= 1);

  const worse = await call({ mode: "verify", path: "src/a.js", fp, before: BEFORE, after: WORSE });
  assert.equal(worse.body.verdict, "regressed");
  assert.ok(worse.body.newFindings.some(f => f.ruleId === "js-var-usage"));
  assert.ok(worse.body.newFindings.every(f => f.tier && f.confidence), "new findings carry tier + confidence");

  // Same fix, sent as a unified diff instead of the changed file.
  const patch = "--- a/src/a.js\n+++ b/src/a.js\n@@ -3,1 +3,1 @@\n-  return eval(x);\n+  return JSON.parse(x);\n";
  const viaPatch = await call({ mode: "verify", path: "src/a.js", fp, before: BEFORE, patch });
  assert.equal(viaPatch.body.verdict, "verified", JSON.stringify(viaPatch.body));

  const badPatch = await call({ mode: "verify", path: "src/a.js", fp, before: BEFORE, patch: patch.replace("eval(x)", "evil(x)") });
  assert.equal(badPatch.statusCode, 400);
});
