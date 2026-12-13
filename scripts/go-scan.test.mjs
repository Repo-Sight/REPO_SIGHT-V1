// scripts/go-scan.test.mjs -- run with: node --test scripts/go-scan.test.mjs
//
// End-to-end verification for Go language support across the engine binary,
// enrichment pipeline, and report schema. Builds a real Go repository tarball,
// runs it through api/analyze.js -> backend/bin/linux-x64-cma -> api/scans/[scanId].js,
// and checks language aggregation, Go rule firing, fingerprints, and health scoring.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { chmodSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import * as tar from "tar";

import analyzeHandler from "../api/analyze.js";
import scanHandler from "../api/scans/[scanId].js";
import { listRules } from "../api/_lib/ruleCatalog.js";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");

const stored = new Map();
const repoLatestRows = new Map();
let server;
let goTarballGz;
const realFetch = globalThis.fetch;

async function buildGoTarball() {
  const dir = mkdtempSync(join(tmpdir(), "rs-go-tar-"));
  const top = join(dir, "acme-go-service-abc123");
  mkdirSync(join(top, "internal", "server"), { recursive: true });

  writeFileSync(
    join(top, "go.mod"),
    "module github.com/acme/go-service\n\ngo 1.22\n"
  );

  writeFileSync(
    join(top, "main.go"),
    [
      "package main",
      "",
      'import . "fmt"',
      'import "crypto/tls"',
      "",
      "// BuildTLSConfig returns a client TLS configuration.",
      "func BuildTLSConfig(insecure bool) *tls.Config {",
      "\tif insecure {",
      "\t\treturn &tls.Config{InsecureSkipVerify: true}",
      "\t}",
      "\treturn &tls.Config{MinVersion: tls.VersionTLS12}",
      "}",
      "",
      "func main() {",
      '\tPrintln("starting service")',
      "}",
      "",
    ].join("\n")
  );

  writeFileSync(
    join(top, "internal", "server", "handler.go"),
    [
      "package server",
      "",
      'import "errors"',
      "",
      "// ProcessOrder validates and processes an incoming order.",
      "func ProcessOrder(id string, items []string) error {",
      '\tif id == "" {',
      '\t\tpanic("empty order id")',
      "\t}",
      "\tif err := validate(items); err != nil {",
      "\t}",
      "\treturn nil",
      "}",
      "",
      "func validate(items []string) error {",
      "\tif len(items) == 0 {",
      '\t\treturn errors.New("no items")',
      "\t}",
      "\treturn nil",
      "}",
      "",
    ].join("\n")
  );

  const chunks = [];
  const stream = tar.c({ gzip: true, cwd: dir }, ["acme-go-service-abc123"]);
  for await (const c of stream) chunks.push(c);
  rmSync(dir, { recursive: true, force: true });
  return Buffer.concat(chunks);
}

function fakeSupabase() {
  return http.createServer((req, res) => {
    const url = new URL(req.url, "http://x");
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const send = (status, obj) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(obj === undefined ? "" : JSON.stringify(obj));
      };

      const obj = url.pathname.match(/^\/storage\/v1\/object\/scans\/(.+)$/);
      if (obj) {
        const key = decodeURIComponent(obj[1]);
        if (req.method === "POST" || req.method === "PUT") {
          stored.set(key, body);
          return send(200, { Key: `scans/${key}` });
        }
        if (req.method === "GET") {
          return stored.has(key)
            ? (res.writeHead(200, { "content-type": "application/json" }), res.end(stored.get(key)))
            : send(404, { statusCode: "404", error: "not_found", message: "Object not found" });
        }
      }
      if (url.pathname === "/rest/v1/repo_latest") {
        if (req.method === "POST") {
          const row = JSON.parse(body || "{}");
          repoLatestRows.set(row.repo_key, { removed: false, ...repoLatestRows.get(row.repo_key), ...row });
          return send(201);
        }
        const key = (url.searchParams.get("repo_key") || "").replace(/^eq\./, "");
        return send(200, repoLatestRows.has(key) ? [repoLatestRows.get(key)] : []);
      }
      if (url.pathname === "/rest/v1/events" && req.method === "POST") {
        return send(201);
      }
      send(404, { error: "unhandled " + req.method + " " + url.pathname });
    });
  });
}

function stubFetch(input, init) {
  const url = typeof input === "string" ? input : input.url;
  if (url === "https://codeload.github.com/acme/go-service/tar.gz/refs/heads/main") {
    return Promise.resolve(new Response(goTarballGz, { status: 200 }));
  }
  return realFetch(input, init);
}

function mockRes() {
  const r = { statusCode: 200, headers: {}, body: undefined };
  r.status = (c) => { r.statusCode = c; return r; };
  r.json = (b) => { r.body = b; return r; };
  r.setHeader = (k, v) => { r.headers[k.toLowerCase()] = v; };
  r.send = (b) => { r.body = b; return r; };
  return r;
}

before(async () => {
  chmodSync(join(root, "backend", "bin", "linux-x64-cma"), 0o755);
  goTarballGz = await buildGoTarball();
  server = fakeSupabase();
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  process.env.SUPABASE_URL = `http://127.0.0.1:${server.address().port}`;
  process.env.SUPABASE_SERVICE_ROLE_KEY = "test-service-role-key";
  globalThis.fetch = stubFetch;
});

after(async () => {
  globalThis.fetch = realFetch;
  await new Promise((r) => server.close(r));
});

test("Go repository scan analyzes .go files, aggregates Go metrics, and emits enriched Go rules", async () => {
  stored.clear();
  repoLatestRows.clear();

  const analyzeRes = mockRes();
  await analyzeHandler({ method: "POST", body: { repoUrl: "https://github.com/acme/go-service" }, headers: {} }, analyzeRes);
  assert.equal(analyzeRes.statusCode, 200, JSON.stringify(analyzeRes.body));

  const scanRes = mockRes();
  await scanHandler({ method: "GET", query: { scanId: analyzeRes.body.scanId }, headers: {} }, scanRes);
  assert.equal(scanRes.statusCode, 200);

  const report = scanRes.body;
  assert.equal(report.status, "COMPLETED");
  assert.equal(report.project.filesAnalyzed, 2);
  assert.ok(report.project.functionCount >= 4);
  assert.ok(report.project.healthScore >= 0 && report.project.healthScore <= 100);
  assert.match(report.project.healthGrade, /^[A-F]$/);

  const goAgg = (report.byLanguage ?? []).find((l) => l.language === "go");
  assert.ok(goAgg, "byLanguage includes go");
  assert.equal(goAgg.fileCount, 2);

  const ruleIds = new Set((report.violations ?? []).map((v) => v.ruleId));
  assert.ok(ruleIds.has("go-sec-insecure-tls"), `expected go-sec-insecure-tls in ${[...ruleIds]}`);
  assert.ok(ruleIds.has("go-empty-error-branch"), `expected go-empty-error-branch in ${[...ruleIds]}`);
  // Every id the engine raised must be a shipped Go rule (a catalog entry), not an invented one.
  const catalogIds = new Set(listRules().map((r) => r.ruleId));
  for (const id of ruleIds) assert.ok(catalogIds.has(id), `${id} is not in the rule catalog`);

  for (const v of report.violations) {
    assert.equal(v.language, "go");
    assert.equal(typeof v.fp, "string");
    assert.ok(v.tier, `missing tier on ${v.ruleId}`);
    assert.ok(v.confidence, `missing confidence on ${v.ruleId}`);
  }
});
