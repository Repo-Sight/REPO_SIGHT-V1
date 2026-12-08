// scripts/php-scan.test.mjs -- run with: node --test scripts/php-scan.test.mjs
//
// End-to-end verification for PHP language support across the engine binary,
// enrichment pipeline, and report schema. Builds a real PHP repository tarball,
// runs it through api/analyze.js -> backend/bin/linux-x64-cma -> api/scans/[scanId].js,
// and checks language aggregation, PHP rule firing, fingerprints, and health scoring.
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

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");

const stored = new Map();
const repoLatestRows = new Map();
let server;
let phpTarballGz;
const realFetch = globalThis.fetch;

async function buildPhpTarball() {
  const dir = mkdtempSync(join(tmpdir(), "rs-php-tar-"));
  const top = join(dir, "acme-php-shop-abc123");
  mkdirSync(join(top, "src"), { recursive: true });

  writeFileSync(join(top, "composer.json"), '{"name": "acme/php-shop"}\n');

  writeFileSync(
    join(top, "index.php"),
    [
      "<?php",
      "",
      "// Builds a client for the payment gateway.",
      "function make_client($ch) {",
      "    curl_setopt($ch, CURLOPT_SSL_VERIFYPEER, false);",
      "    return $ch;",
      "}",
      "",
      "echo $_GET['name'];",
      "",
    ].join("\n")
  );

  writeFileSync(
    join(top, "src", "Orders.php"),
    [
      "<?php",
      "namespace Acme;",
      "",
      "class Orders",
      "{",
      "    public function find($db, $id)",
      "    {",
      "        try {",
      '            return $db->query("SELECT * FROM orders WHERE id = " . $id);',
      "        } catch (\\Exception $e) {",
      "        }",
      "        return null;",
      "    }",
      "}",
      "",
    ].join("\n")
  );

  const chunks = [];
  const stream = tar.c({ gzip: true, cwd: dir }, ["acme-php-shop-abc123"]);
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
  if (url === "https://codeload.github.com/acme/php-shop/tar.gz/refs/heads/main") {
    return Promise.resolve(new Response(phpTarballGz, { status: 200 }));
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
  phpTarballGz = await buildPhpTarball();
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

test("PHP repository scan analyzes .php files, aggregates PHP metrics, and emits enriched PHP rules", async () => {
  stored.clear();
  repoLatestRows.clear();

  const analyzeRes = mockRes();
  await analyzeHandler({ method: "POST", body: { repoUrl: "https://github.com/acme/php-shop" }, headers: {} }, analyzeRes);
  assert.equal(analyzeRes.statusCode, 200, JSON.stringify(analyzeRes.body));

  const scanRes = mockRes();
  await scanHandler({ method: "GET", query: { scanId: analyzeRes.body.scanId }, headers: {} }, scanRes);
  assert.equal(scanRes.statusCode, 200);

  const report = scanRes.body;
  assert.equal(report.status, "COMPLETED");
  assert.equal(report.project.filesAnalyzed, 2);
  assert.ok(report.project.functionCount >= 2);
  assert.ok(report.project.healthScore >= 0 && report.project.healthScore <= 100);
  assert.match(report.project.healthGrade, /^[A-F]$/);

  const phpAgg = (report.byLanguage ?? []).find((l) => l.language === "php");
  assert.ok(phpAgg, "byLanguage includes php");
  assert.equal(phpAgg.fileCount, 2);

  const ruleIds = new Set((report.violations ?? []).map((v) => v.ruleId));
  for (const id of ["php-sec-insecure-tls", "php-sec-xss-echo", "php-sec-sql-string-concat", "php-empty-catch-block"]) {
    assert.ok(ruleIds.has(id), `expected ${id} in ${[...ruleIds]}`);
  }

  for (const v of report.violations) {
    assert.equal(v.language, "php");
    assert.equal(typeof v.fp, "string");
    assert.ok(v.tier, `missing tier on ${v.ruleId}`);
    assert.ok(v.confidence, `missing confidence on ${v.ruleId}`);
  }
});
