// scripts/cycles.test.mjs -- run with: npm run test:api  (node --test scripts/cycles.test.mjs)
//
// Guards dependency-cycle detection (V3 plan, Phase 4 item 11, api/_lib/cycles.js): the graph
// algorithm, the base/head comparison, and a run on the real prebuilt engine over a C++ include
// cycle and a Java import cycle. Uses only node:test -- no new dependencies.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { findCycles, cycleChanges, MAX_CYCLES, MAX_FILES_LISTED } from "../api/_lib/cycles.js";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");

// graph({ a: ["b"], b: ["a"] }) -> report.files
const graph = (g) => Object.entries(g).map(([path, deps]) => ({ path, dependencies: { dependsOn: deps } }));

test("no graph, junk and acyclic input give no cycles and never throw", () => {
  for (const bad of [undefined, null, [], "x", 5, [null, 1, {}], [{ path: "a" }], [{ path: 3, dependencies: {} }]]) {
    const r = findCycles(bad);
    assert.equal(r.total, 0);
    assert.deepEqual(r.cycles, []);
  }
  const dag = findCycles(graph({ a: ["b", "c"], b: ["c"], c: [] }));
  assert.equal(dag.total, 0);
  assert.equal(dag.edges, 3, "edges tells 'no cycles' apart from 'no graph'");
  assert.equal(findCycles(graph({ a: [], b: [] })).edges, 0);
});

test("a two-file and a three-file cycle, largest first, with a loop to show", () => {
  const r = findCycles(graph({
    "x.h": ["y.h"], "y.h": ["x.h"],
    "a.h": ["b.h"], "b.h": ["c.h"], "c.h": ["a.h"],
    "main.c": ["a.h", "x.h"],
  }));
  assert.equal(r.total, 2);
  assert.equal(r.filesInCycles, 5);
  assert.deepEqual(r.cycles[0].files, ["a.h", "b.h", "c.h"]);
  assert.deepEqual(r.cycles[0].loop, ["a.h", "b.h", "c.h", "a.h"]);
  assert.deepEqual(r.cycles[1].files, ["x.h", "y.h"]);
  assert.deepEqual(r.cycles[1].loop, ["x.h", "y.h", "x.h"]);
});

test("the loop is the shortest way back, even inside a bigger component", () => {
  // a -> b -> c -> d -> a is one loop, a -> d is a shortcut that makes a -> d -> a the short one.
  const r = findCycles(graph({ a: ["b", "d"], b: ["c"], c: ["d"], d: ["a"] }));
  assert.equal(r.total, 1);
  assert.equal(r.cycles[0].size, 4);
  assert.deepEqual(r.cycles[0].loop, ["a", "d", "a"]);
});

test("self references and edges to files outside the scan are ignored", () => {
  const r = findCycles(graph({ a: ["a", "outside.h"], b: ["a"] }));
  assert.equal(r.total, 0);
  assert.equal(r.edges, 1);
});

test("output does not depend on the order the files arrive in", () => {
  const files = graph({ a: ["b"], b: ["c"], c: ["a"], d: ["e"], e: ["d"], f: ["a"] });
  const shuffled = [...files].reverse().map((f) => ({ ...f, dependencies: { dependsOn: [...f.dependencies.dependsOn].reverse() } }));
  assert.deepEqual(findCycles(shuffled), findCycles(files));
});

test("a 60,000-file ring is found without overflowing the stack", () => {
  const n = 60_000;
  const files = Array.from({ length: n }, (_, i) => ({ path: `f${String(i).padStart(6, "0")}`, dependencies: { dependsOn: [`f${String((i + 1) % n).padStart(6, "0")}`] } }));
  const t = Date.now();
  const r = findCycles(files);
  assert.equal(r.total, 1);
  assert.equal(r.cycles[0].size, n);
  assert.equal(r.cycles[0].files.length, MAX_FILES_LISTED);
  assert.equal(r.cycles[0].filesTruncated, true);
  assert.ok(Date.now() - t < 5000, "linear time");
});

test("listing is capped, the total is not", () => {
  const g = {};
  for (let i = 0; i < MAX_CYCLES + 10; i++) { g[`p${i}`] = [`q${i}`]; g[`q${i}`] = [`p${i}`]; }
  const r = findCycles(graph(g));
  assert.equal(r.total, MAX_CYCLES + 10);
  assert.equal(r.cycles.length, MAX_CYCLES);
  assert.equal(r.truncated, true);
});

// ---------------------------------------------------------------- cycleChanges
test("changes: a new cycle is reported, an old one is not", () => {
  const base = graph({ a: ["b"], b: ["a"], c: [], d: [] });
  const head = graph({ a: ["b"], b: ["a"], c: ["d"], d: ["c"] });
  const r = cycleChanges(base, head);
  assert.equal(r.introducedTotal, 1);
  assert.equal(r.introduced[0].status, "new");
  assert.deepEqual(r.introduced[0].files, ["c", "d"]);
  assert.equal(r.resolved, 0);
  assert.equal(r.baseTotal, 1);
  assert.equal(r.headTotal, 2);
});

test("changes: a file joining an existing cycle reads as grown and names the file", () => {
  const base = graph({ a: ["b"], b: ["a"], e: [] });
  const head = graph({ a: ["b"], b: ["a", "e"], e: ["a"] });
  const r = cycleChanges(base, head);
  assert.equal(r.introducedTotal, 1);
  assert.equal(r.introduced[0].status, "grown");
  assert.deepEqual(r.introduced[0].addedFiles, ["e"]);
});

test("changes: two cycles merged into one read as grown with no new file", () => {
  const base = graph({ a: ["b"], b: ["a"], c: ["d"], d: ["c"] });
  const head = graph({ a: ["b"], b: ["a", "c"], c: ["d"], d: ["c", "a"] });
  const r = cycleChanges(base, head);
  assert.equal(r.introducedTotal, 1);
  assert.equal(r.introduced[0].status, "grown");
  assert.deepEqual(r.introduced[0].addedFiles, []);
  assert.equal(r.introduced[0].size, 4);
});

test("changes: a broken cycle counts as resolved, nothing is introduced", () => {
  const r = cycleChanges(graph({ a: ["b"], b: ["a"] }), graph({ a: ["b"], b: [] }));
  assert.equal(r.introducedTotal, 0);
  assert.equal(r.resolved, 1);
});

test("changes: junk on either side never throws", () => {
  assert.equal(cycleChanges(null, undefined).introducedTotal, 0);
  assert.equal(cycleChanges(undefined, graph({ a: ["b"], b: ["a"] })).introduced[0].status, "new");
});

// ---------------------------------------------------------------- real engine
const srcBinary = join(root, "backend", "bin", "linux-x64-cma");
const scratch = mkdtempSync(join(tmpdir(), "cycles-test-"));
let bin = null;
if (process.platform === "linux" && existsSync(srcBinary)) {
  bin = join(scratch, "cma");
  copyFileSync(srcBinary, bin);
  chmodSync(bin, 0o755);
  if (spawnSync(bin, [], { timeout: 5000 }).error) bin = null;
}
const skipE2E = bin ? false : "needs the linux-x64 analyser binary";

function scanDir(files) {
  const dir = join(mkdtempSync(join(scratch, "case-")), "src");
  for (const [rel, content] of Object.entries(files)) {
    const p = join(dir, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, content);
  }
  const out = join(dirname(dir), "r.json");
  spawnSync(bin, [dir, "--json", out], { timeout: 30_000 });
  const report = JSON.parse(readFileSync(out, "utf8"));
  const rel = (p) => p.slice(dir.length + 1);
  return report.files.map((f) => ({
    path: rel(f.path),
    dependencies: { dependsOn: (f.dependencies?.dependsOn ?? []).map(rel) },
  }));
}

test("engine: a C++ include cycle is found, a file that merely includes it is not in it", { skip: skipE2E }, () => {
  const files = scanDir({
    "a.h": '#include "b.h"\nint a();\n',
    "b.h": '#include "c.h"\nint b();\n',
    "c.h": '#include "a.h"\nint c();\n',
    "main.cpp": '#include "a.h"\nint main() { return 0; }\n',
  });
  const r = findCycles(files);
  assert.equal(r.total, 1, JSON.stringify(files));
  assert.deepEqual(r.cycles[0].files, ["a.h", "b.h", "c.h"]);
  assert.deepEqual(r.cycles[0].loop, ["a.h", "b.h", "c.h", "a.h"]);
});

test("engine: a Java import cycle is found", { skip: skipE2E }, () => {
  const files = scanDir({
    "pkg/A.java": "package pkg;\nimport pkg.B;\npublic class A {}\n",
    "pkg/B.java": "package pkg;\nimport pkg.A;\npublic class B {}\n",
  });
  const r = findCycles(files);
  assert.equal(r.total, 1, JSON.stringify(files));
  assert.deepEqual(r.cycles[0].files, ["pkg/A.java", "pkg/B.java"]);
});

test("engine: base and head scans show the cycle a change introduced", { skip: skipE2E }, () => {
  const base = scanDir({ "a.h": "int a();\n", "b.h": '#include "a.h"\nint b();\n' });
  const head = scanDir({ "a.h": '#include "b.h"\nint a();\n', "b.h": '#include "a.h"\nint b();\n' });
  const r = cycleChanges(base, head);
  assert.equal(r.introducedTotal, 1);
  assert.equal(r.introduced[0].status, "new");
  assert.equal(findCycles(base).total, 0);
});
