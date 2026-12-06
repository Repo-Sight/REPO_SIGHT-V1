// Go rule catalog (V3 plan, Phase 5 item 12): the 16 go-* rules resolve, are typed as language go,
// and keep the right tier and confidence. The C++ side is covered by analyser/tests/unit/test_go_rules.cpp.
import test from "node:test";
import assert from "node:assert/strict";

import { getRule, listRules } from "../api/_lib/ruleCatalog.js";

const goRules = () => listRules().filter((r) => r.language === "go");

test("catalog: 16 Go rules, all resolvable, 9 of them security, prefixed go- and typed as language go", () => {
  const go = goRules();
  assert.equal(go.length, 16);
  assert.equal(go.filter((r) => r.category === "security").length, 9);
  for (const r of go) {
    assert.ok(r.ruleId.startsWith("go-"));
    assert.ok(r.title && r.what && r.why && r.fix, `${r.ruleId} has full copy`);
    assert.ok(["critical", "high", "medium", "low"].includes(r.tier));
    assert.ok(["high", "medium", "low"].includes(r.confidence));
  }
});

test("catalog: credentials rank critical, and the Go TLS copy names the Go setting", () => {
  assert.equal(getRule("go-sec-hardcoded-secret").tier, "critical");
  assert.equal(getRule("go-sec-secret-token").tier, "critical");
  assert.equal(getRule("go-sec-secret-token").confidence, "high");
  const tls = getRule("go-sec-insecure-tls");
  assert.match(tls.what, /InsecureSkipVerify/);
  assert.doesNotMatch(tls.what, /rejectUnauthorized/);
  assert.equal(tls.tier, "high");
});

test("catalog: pattern-match security rules that cannot see the input stay at low or medium confidence", () => {
  for (const id of ["go-sec-weak-hash", "go-sec-weak-random"]) {
    assert.equal(getRule(id).confidence, "low", id);
  }
  for (const id of ["go-sec-command-exec", "go-sec-sql-string-concat", "go-sec-http-serve-no-timeout", "go-sec-hardcoded-secret"]) {
    assert.equal(getRule(id).confidence, "medium", id);
  }
});

test("catalog: the Go-only rules have their own copy, not a borrowed family", () => {
  assert.match(getRule("go-defer-in-loop").what, /defer/);
  assert.match(getRule("go-empty-error-branch").what, /err != nil/);
  assert.match(getRule("go-sec-world-writable-perm").what, /0666|0777/);
  assert.match(getRule("go-sec-http-serve-no-timeout").what, /ListenAndServe/);
});

test("catalog: the go- prefix does not capture other languages and no other rule claims it", () => {
  assert.equal(getRule("c-sec-system-call").language, "c");
  assert.equal(getRule("cpp-sec-system-call").language, "cpp");
  assert.deepEqual(listRules().filter((r) => r.ruleId.startsWith("go-")).map((r) => r.language), Array(16).fill("go"));
});
