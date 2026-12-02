// scripts/mcp.test.mjs -- run with: npm run test:api  (node --test scripts/mcp.test.mjs)
//
// Guards the MCP server (V3 plan, Phase 4 item 11, mcp/): the JSON-RPC layer, what the tools allow
// an agent to touch, and a full stdio round trip against the real prebuilt engine.
// Uses only node:test -- no new dependencies.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { createHandler, serveStdio, SUPPORTED_VERSIONS } from "../mcp/lib/protocol.mjs";
import { createTools, MAX_TOP, TOOL_DEFS } from "../mcp/lib/tools.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");

// ---------------------------------------------------------------- protocol
const fakeTools = {
  list: () => [{ name: "echo", description: "d", inputSchema: { type: "object" } }],
  call: async (name, args) => ({ text: JSON.stringify({ name, args }), isError: false }),
};
const h = createHandler({ tools: fakeTools, name: "repo-sight", version: "9.9.9" });
const rpc = (method, params, id = 1) => h({ jsonrpc: "2.0", id, method, params });

test("initialize: echoes a supported protocol version, falls back to the newest, names the server", async () => {
  const a = await rpc("initialize", { protocolVersion: "2024-11-05" });
  assert.equal(a.result.protocolVersion, "2024-11-05");
  assert.deepEqual(a.result.serverInfo, { name: "repo-sight", version: "9.9.9" });
  assert.deepEqual(Object.keys(a.result.capabilities), ["tools"]);
  assert.equal((await rpc("initialize", { protocolVersion: "1999-01-01" })).result.protocolVersion, SUPPORTED_VERSIONS[0]);
  assert.equal((await rpc("initialize")).result.protocolVersion, SUPPORTED_VERSIONS[0]);
});

test("notifications get no answer; ping and tools/list work; ids are echoed", async () => {
  assert.equal(await h({ jsonrpc: "2.0", method: "notifications/initialized" }), null);
  assert.deepEqual((await rpc("ping", undefined, "abc")), { jsonrpc: "2.0", id: "abc", result: {} });
  assert.equal((await rpc("tools/list")).result.tools[0].name, "echo");
});

test("tools/call: runs the tool, rejects unknown tools and bad arguments with JSON-RPC errors", async () => {
  const ok = await rpc("tools/call", { name: "echo", arguments: { a: 1 } });
  assert.deepEqual(ok.result.content[0].type, "text");
  assert.equal(JSON.parse(ok.result.content[0].text).args.a, 1);
  assert.equal(ok.result.isError, false);
  assert.equal((await rpc("tools/call", { name: "nope" })).error.code, -32602);
  assert.equal((await rpc("tools/call", { name: "echo", arguments: [1] })).error.code, -32602);
  assert.equal((await rpc("tools/call", { name: 5 })).error.code, -32602);
  assert.equal((await rpc("tools/call")).error.code, -32602);
});

test("junk is answered with a clear error and never throws", async () => {
  assert.equal((await rpc("no/such/method")).error.code, -32601);
  for (const bad of [null, 7, "x", [], {}, { jsonrpc: "1.0", id: 1, method: "ping" }, { jsonrpc: "2.0", id: 1 }]) {
    const r = await h(bad);
    assert.equal(r.error.code, -32600, JSON.stringify(bad));
  }
  const boom = createHandler({ tools: { list: () => [{ name: "x" }], call: async () => { throw new Error("secret /srv/path"); } }, name: "n", version: "1" });
  const r = await boom({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "x" } });
  assert.equal(r.error.code, -32603);
  assert.equal(JSON.stringify(r).includes("secret"), false, "internal detail never reaches the client");
});

test("stdio: one JSON message per line, in order, parse errors answered, only protocol on stdout", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const lines = [];
  output.on("data", (d) => lines.push(...String(d).split("\n").filter(Boolean)));
  const done = serveStdio({ handle: h, input, output });
  input.write('{"jsonrpc":"2.0","id":1,"method":"ping"}\n');
  input.write("not json\n\n");
  input.write('{"jsonrpc":"2.0","id":2,"method":"tools/list"}\n{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  input.write('{"jsonrpc":"2.0","id":3,"meth');
  input.write('od":"ping"}\n');
  input.end();
  await done;
  const msgs = lines.map((l) => JSON.parse(l));
  assert.deepEqual(msgs.map((m) => m.id), [1, null, 2, 3]);
  assert.equal(msgs[1].error.code, -32700);
});

test("stdio: a message over the size cap is refused and the stream recovers", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const lines = [];
  output.on("data", (d) => lines.push(...String(d).split("\n").filter(Boolean)));
  const done = serveStdio({ handle: h, input, output });
  input.write("x".repeat(5 * 1024 * 1024));
  input.write("\n");
  input.write('{"jsonrpc":"2.0","id":9,"method":"ping"}\n');
  input.end();
  await done;
  const msgs = lines.map((l) => JSON.parse(l));
  assert.equal(msgs[0].error.code, -32600);
  assert.ok(msgs.some((m) => m.id === 9 && m.result), "the next message is still served");
});

// ---------------------------------------------------------------- tools (fake engine)
function project(files) {
  const dir = mkdtempSync(join(tmpdir(), "mcp-proj-"));
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), content);
  }
  return dir;
}
const git = (dir, ...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: dir, encoding: "utf8", env: { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_GLOBAL: "/dev/null" } }).trim();
const call = async (tools, name, args) => {
  const r = await tools.call(name, args);
  return { ...r, json: r.isError ? null : JSON.parse(r.text) };
};

test("tools: definitions are read-only and describe their arguments", () => {
  assert.deepEqual(TOOL_DEFS.map((t) => t.name), ["scan", "verify_fix"]);
  for (const t of TOOL_DEFS) {
    assert.equal(t.annotations.readOnlyHint, true);
    assert.equal(t.annotations.openWorldHint, false);
    assert.equal(t.inputSchema.type, "object");
  }
  assert.deepEqual(TOOL_DEFS[1].inputSchema.required, ["path", "fp"]);
});

test("scan: paths are confined to the project root (dotdot, absolute, symlink out, file, missing)", async () => {
  const dir = project({ "src/a.js": "x" });
  const outside = project({ "secret.js": "y" });
  symlinkSync(outside, join(dir, "escape"));
  const calls = [];
  const tools = createTools({ root: dir, bin: "/nonexistent", deps: { runEngine: async (o) => { calls.push(o.dir); return null; } } });
  for (const path of ["../", "..", "/etc", "src/../../x", "escape", "nope", "src/a.js", 5, "a\0b"]) {
    const r = await tools.call("scan", { path });
    assert.equal(r.isError, true, `should refuse ${JSON.stringify(path)}`);
    assert.ok(r.text.length < 200);
  }
  assert.equal(calls.length, 0, "the engine never ran on a refused path");
  const ok = await call(tools, "scan", { path: "src" });
  assert.equal(ok.isError, false);
  assert.match(ok.json.message, /No source files/);
});

test("scan: top is clamped and the answer is capped in size", async () => {
  const dir = project({ "a.js": "x" });
  const violations = Array.from({ length: 200 }, (_, i) => ({ path: `${dir}/a.js`, line: i + 1, ruleId: "js-var-usage", message: "m".repeat(2000) + i, severity: "info", category: "style", language: "javascript" }));
  const fake = async () => ({ schemaVersion: 2, project: { filesAnalyzed: 1, healthScore: 80, healthGrade: "B", scoreBreakdown: {} }, files: [], violations, hotspots: { mode: "complexity", topFiles: [] } });
  const tools = createTools({ root: dir, bin: "x", deps: { runEngine: fake } });
  assert.equal((await call(tools, "scan", { top: 9999 })).json.topFindings.length, MAX_TOP);
  assert.equal((await call(tools, "scan", { top: 0 })).json.topFindings.length, 1, "below the minimum clamps up");
  assert.equal((await call(tools, "scan", { top: "ten" })).json.topFindings.length, 5);
  const r = await call(tools, "scan", {});
  assert.ok(r.json.topFindings[0].message.length <= 300);
  assert.equal(r.json.topFindings[0].path, "a.js", "paths are project-relative");
  assert.equal(JSON.stringify(r.json).includes(dir), false, "no absolute path leaks");
});

test("scan: an engine failure shows a short safe message", async () => {
  const dir = project({ "a.js": "x" });
  const tools = createTools({ root: dir, bin: "x", deps: { runEngine: async () => { throw new Error(`boom at ${dir}/secret`); } } });
  const r = await tools.call("scan", {});
  assert.equal(r.isError, true);
  assert.equal(r.text.includes(dir), false);
});

test("verify_fix: refuses a hostile git ref, a bad path, a bad fingerprint, an unreadable ref", async () => {
  const dir = project({ "a.js": "var x = 1;\n" });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "base");
  let ran = 0;
  const tools = createTools({ root: dir, bin: "x", deps: { runEngine: async () => { ran++; return { violations: [] }; } } });
  const fp = "0123456789abcdef01234567.1";
  for (const args of [
    { path: "a.js", fp, base: "--output=/tmp/x" }, { path: "a.js", fp, base: "-p" }, { path: "a.js", fp, base: "HEAD:other" },
    { path: "a.js", fp, base: "a b" }, { path: "a.js", fp, base: 5 }, { path: "a.js", fp, base: "x".repeat(200) },
    { path: "../a.js", fp }, { path: "/etc/passwd", fp }, { path: "missing.js", fp }, { path: "a.js", fp: "bad" },
    { path: "a.js", fp, base: "no-such-ref" },
  ]) {
    const r = await tools.call("verify_fix", args);
    assert.equal(r.isError, true, JSON.stringify(args));
  }
  assert.equal(ran, 0, "the engine never ran on a refused request");
});

// ---------------------------------------------------------------- real engine, real stdio
const srcBinary = join(root, "backend", "bin", "linux-x64-cma");
let bin = null;
if (process.platform === "linux" && existsSync(srcBinary)) {
  const scratch = mkdtempSync(join(tmpdir(), "mcp-bin-"));
  bin = join(scratch, "cma");
  copyFileSync(srcBinary, bin);
  chmodSync(bin, 0o755);
  if (spawnSync(bin, [], { timeout: 5000 }).error) bin = null;
}
const skipE2E = bin ? false : "needs the linux-x64 analyser binary";

const BEFORE = ["function run(x) {", "  var password = \"hunter2hunter2\";", "  return eval(x);", "}", "module.exports = run;", ""].join("\n");
const FIXED = BEFORE.replace("eval(x)", "JSON.parse(x)");
const WORSE = FIXED.replace("module.exports = run;", "var extra = 1;\nmodule.exports = run;");

test("e2e tools: scan finds the eval finding; verify_fix tells fixed, unchanged and worse apart", { skip: skipE2E }, async () => {
  const dir = project({ "src/a.js": BEFORE, "a.h": '#include "b.h"\nint a();\n', "b.h": '#include "a.h"\nint b();\n' });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "base");
  const tools = createTools({ root: dir, bin });

  const scan = await call(tools, "scan", { top: 10 });
  assert.equal(scan.isError, false, scan.text);
  const evalF = scan.json.topFindings.find((f) => f.ruleId === "js-sec-eval");
  assert.ok(evalF?.fp, "the eval finding carries a fingerprint");
  assert.equal(evalF.path, "src/a.js");
  assert.equal(typeof scan.json.score, "number");
  assert.equal(scan.json.cycles.total, 1, "the a.h <-> b.h include cycle is reported");
  assert.deepEqual(scan.json.cycles.top[0].loop, ["a.h", "b.h", "a.h"]);

  const verify = async (content) => {
    writeFileSync(join(dir, "src/a.js"), content);
    return call(tools, "verify_fix", { path: "src/a.js", fp: evalF.fp });
  };
  assert.equal((await verify(BEFORE)).json.verdict, "still_present");
  const fixed = await verify(FIXED);
  assert.equal(fixed.json.verdict, "verified", fixed.text);
  assert.equal(fixed.json.comparedWith, "HEAD");
  const worse = await verify(WORSE);
  assert.equal(worse.json.verdict, "regressed");
  assert.ok(worse.json.newFindings.some((f) => f.ruleId === "js-var-usage"));
});

test("e2e stdio: the server process answers initialize, tools/list and tools/call", { skip: skipE2E }, async () => {
  const dir = project({ "src/a.js": BEFORE });
  const child = spawn(process.execPath, [join(root, "mcp", "server.mjs")], {
    cwd: dir,
    env: { PATH: process.env.PATH, REPO_SIGHT_BIN: bin },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const lines = [];
  let buf = "";
  child.stdout.setEncoding("utf8").on("data", (d) => { buf += d; const parts = buf.split("\n"); buf = parts.pop(); lines.push(...parts); });
  let stderr = "";
  child.stderr.on("data", (d) => { stderr += d; });
  const send = (o) => child.stdin.write(`${JSON.stringify(o)}\n`);

  send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
  send({ jsonrpc: "2.0", method: "notifications/initialized" });
  send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "scan", arguments: { path: "src" } } });
  send({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "scan", arguments: { path: "../" } } });
  child.stdin.end();
  const code = await new Promise((r) => child.on("close", r));

  assert.equal(code, 0, stderr);
  const msgs = lines.map((l) => JSON.parse(l));
  assert.deepEqual(msgs.map((m) => m.id), [1, 2, 3, 4], "one answer per request, none for the notification");
  assert.equal(msgs[0].result.serverInfo.name, "repo-sight");
  assert.deepEqual(msgs[1].result.tools.map((t) => t.name), ["scan", "verify_fix"]);
  const scan = JSON.parse(msgs[2].result.content[0].text);
  assert.ok(scan.topFindings.some((f) => f.ruleId === "js-sec-eval"));
  assert.equal(msgs[3].result.isError, true, "a path outside the project is refused");
});
