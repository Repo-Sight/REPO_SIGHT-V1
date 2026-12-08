// PHP rule catalog (V3 plan, Phase 5 item 13): the 19 php-* rules resolve, are typed as language php,
// and keep the right tier and confidence. The C++ side is covered by analyser/tests/unit/test_php_rules.cpp.
import test from "node:test";
import assert from "node:assert/strict";

import { getRule, listRules } from "../api/_lib/ruleCatalog.js";

const phpRules = () => listRules().filter((r) => r.language === "php");

test("catalog: 19 PHP rules, all resolvable, 12 of them security, prefixed php- and typed as language php", () => {
  const php = phpRules();
  assert.equal(php.length, 19);
  assert.equal(php.filter((r) => r.category === "security").length, 12);
  for (const r of php) {
    assert.ok(r.ruleId.startsWith("php-"));
    assert.ok(r.title && r.what && r.why && r.fix, `${r.ruleId} has full copy`);
    assert.ok(["critical", "high", "medium", "low"].includes(r.tier));
    assert.ok(["high", "medium", "low"].includes(r.confidence));
  }
});

test("catalog: credentials rank critical, and the PHP TLS copy names the PHP settings", () => {
  assert.equal(getRule("php-sec-hardcoded-secret").tier, "critical");
  assert.equal(getRule("php-sec-secret-token").tier, "critical");
  assert.equal(getRule("php-sec-secret-token").confidence, "high");
  const tls = getRule("php-sec-insecure-tls");
  assert.match(tls.what, /CURLOPT_SSL_VERIFYPEER/);
  assert.doesNotMatch(tls.what, /rejectUnauthorized/);
  assert.equal(tls.tier, "high");
  assert.equal(tls.confidence, "high");
});

test("catalog: pattern-match security rules that cannot see the input stay below high confidence", () => {
  for (const id of ["php-sec-weak-hash", "php-sec-weak-random", "php-sec-file-inclusion"]) {
    assert.equal(getRule(id).confidence, "low", id);
  }
  for (const id of ["php-sec-command-exec", "php-sec-sql-string-concat", "php-sec-eval", "php-sec-unserialize", "php-sec-xss-echo", "php-sec-hardcoded-secret"]) {
    assert.equal(getRule(id).confidence, "medium", id);
  }
});

test("catalog: the PHP-only rules have their own copy, not a borrowed family", () => {
  assert.match(getRule("php-sec-unserialize").what, /unserialize/);
  assert.match(getRule("php-sec-file-inclusion").what, /include or require/);
  assert.match(getRule("php-sec-xss-echo").what, /\$_GET/);
  assert.match(getRule("php-error-suppression").what, /@ operator/);
  assert.match(getRule("php-sec-world-writable-perm").what, /0666|0777/);
});

test("catalog: the php- prefix does not capture other languages and no other rule claims it", () => {
  assert.equal(getRule("c-sec-system-call").language, "c");
  assert.equal(getRule("go-sec-secret-token").language, "go");
  assert.deepEqual(listRules().filter((r) => r.ruleId.startsWith("php-")).map((r) => r.language), Array(19).fill("php"));
});
