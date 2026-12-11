// scripts/rules-pages.test.mjs -- run with: npm run test:api
// The /rules/ pages: examples are valid and verified against the real analyser, and the committed pages
// match what frontend/scripts/gen-rules.mjs generates from the rule catalog.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildRulePages, diffAgainstDisk, familyOf, LANG_NAMES, readInputs } from "../frontend/scripts/gen-rules.mjs";

const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const BIN = join(ROOT, "backend", "bin", "linux-x64-cma");
const CAN_RUN = process.platform === "linux" && process.arch === "x64" && existsSync(BIN);
const EXT = { c: [".c"], cpp: [".cpp"], python: [".py"], java: [".java"], typescript: [".ts"], javascript: [".js"], csharp: [".cs"], go: [".go"], php: [".php"] };

const inputs = readInputs();
const byId = new Map(inputs.rules.map((r) => [r.ruleId, r]));

test("examples: known rules, one page per rule family, file extension matches the language", () => {
  assert.ok(inputs.examples.length > 0);
  const seenIds = new Set();
  const seenFamilies = new Map();
  for (const ex of inputs.examples) {
    const rule = byId.get(ex.ruleId);
    assert.ok(rule, `unknown rule ${ex.ruleId}`);
    assert.ok(!seenIds.has(ex.ruleId), `duplicate example for ${ex.ruleId}`);
    seenIds.add(ex.ruleId);
    const fam = familyOf(ex.ruleId);
    assert.ok(!seenFamilies.has(fam), `${ex.ruleId} and ${seenFamilies.get(fam)} are the same problem in two languages: one page per family`);
    seenFamilies.set(fam, ex.ruleId);
    assert.ok(EXT[rule.language].some((e) => ex.file.endsWith(e)), `${ex.ruleId}: ${ex.file} does not match language ${rule.language}`);
    for (const k of ["lead", "before", "after", "note"]) assert.ok(typeof ex[k] === "string" && ex[k].trim() !== "", `${ex.ruleId}: empty ${k}`);
    assert.notEqual(ex.before.trim(), ex.after.trim(), `${ex.ruleId}: before and after are identical`);
    assert.ok(rule.language in LANG_NAMES);
  }
});

function findings(file, text) {
  chmodSync(BIN, 0o755); // the committed binary is mode 644 (see package.json build:analyser)
  const dir = mkdtempSync(join(tmpdir(), "rs-rule-"));
  try {
    writeFileSync(join(dir, file), text);
    execFileSync(BIN, [join(dir, file), "--json", join(dir, "out.json")], { stdio: "ignore" });
    return JSON.parse(readFileSync(join(dir, "out.json"), "utf8")).violations.map((v) => v.ruleId);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("examples: the before raises the rule, the after raises nothing (real engine)", { skip: !CAN_RUN }, () => {
  for (const ex of inputs.examples) {
    assert.ok(findings(ex.file, ex.before).includes(ex.ruleId), `${ex.ruleId}: the before example does not raise the rule`);
    const after = findings(ex.file, ex.after);
    assert.deepEqual(after, [], `${ex.ruleId}: the after example raises ${after.join(", ")}`);
  }
});

test("examples: a documented limit still holds (real engine)", { skip: !CAN_RUN }, () => {
  for (const ex of inputs.examples.filter((e) => e.limit)) {
    assert.equal(typeof ex.notFlagged, "string", `${ex.ruleId}: a limit needs a notFlagged sample`);
    assert.ok(!findings(ex.file, ex.notFlagged).includes(ex.ruleId), `${ex.ruleId}: the documented limit no longer holds, update the text`);
  }
});

test("committed pages, manifest and sitemap match the generator (run: node frontend/scripts/gen-rules.mjs)", () => {
  assert.deepEqual(diffAgainstDisk(buildRulePages(inputs)), []);
});

test("generated pages: one h1, no script, code is escaped, titles and descriptions are unique", () => {
  const out = buildRulePages(inputs);
  const titles = new Set();
  const descs = new Set();
  for (const e of out.manifest.filter((p) => p.path.startsWith("/rules/"))) {
    assert.ok(!titles.has(e.title), `duplicate title ${e.title}`);
    assert.ok(!descs.has(e.description), `duplicate description ${e.description}`);
    titles.add(e.title);
    descs.add(e.description);
    assert.ok(e.title.length <= 70, `title over 70 characters: ${e.title}`);
    const html = out.fragments.get(e.file);
    assert.equal((html.match(/<h1[\s>]/g) ?? []).length, 1, `${e.file}: expected one h1`);
    assert.ok(!/<script/i.test(html), `${e.file}: script tag`);
    assert.ok(!html.includes("<?php"), `${e.file}: unescaped PHP tag`);
    assert.equal(e.canonical, `https://www.repo-sight.com${e.path}`);
  }
  const index = out.fragments.get("rules/index.html");
  for (const r of inputs.rules) assert.ok(index.includes(`id="${r.ruleId}"`), `index misses ${r.ruleId}`);
});
