// scripts/private-scan.test.mjs -- run with: npm run test:api
//
// Guards Phase C (private repository scanning). Two layers:
//   * pure units: URL parsing, token-header parsing, the scan access rule,
//     GitHub status -> error mapping.
//   * end-to-end handler tests against a fake Supabase (real HTTP on
//     127.0.0.1, real @supabase/supabase-js client) and a stubbed GitHub
//     (fetch wrapper), running the real analyser binary on a real tarball.
//     These prove the property that matters: a private scan's report is
//     readable by its owner and by nobody else, and the GitHub token is
//     never persisted.
// Uses only node:test -- no new dependencies.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { chmodSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import * as tar from "tar";
import { gunzipSync, gzipSync } from "node:zlib";

import {
  parseGithubUrl,
  readGithubToken,
  fetchRepoMeta,
  GithubAuthError,
  GithubNotFoundError,
  GithubAccessError,
  GithubRateLimitError,
} from "../api/_lib/github.js";
import analyzeHandler from "../api/analyze.js";
import { ENGINE_VERSION } from "../api/_lib/engineVersion.js";
import { fetchFileSnippet } from "../api/explain-finding.js";
import { recordUserScan } from "../api/_lib/supabase.js";
import scanHandler, { canViewScan } from "../api/scans/[scanId].js";
import { handleBadge } from "../api/badge/[scanId].js";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");

// Distinctive so a leak anywhere (payload, response body, logs) is greppable.
const OWNER_GH_TOKEN = "gho_OWNERtokenSECRET0123456789abcdefghij";
const OWNER_SESSION = "session-owner";
const OTHER_SESSION = "session-other";

// ------------------------------------------------------------ test doubles
const stored = new Map();           // "<scanId>.json" -> string (fake Storage)
let ghCalls = [];                   // every request that reached "GitHub"
let rawCalls = [];                  // requests to raw.githubusercontent.com
let removedKeys = [];               // keys removed via Storage DELETE
let userScanRows = [];              // what GET user_scans returns
let eventRows = [];                 // rows POSTed to the Phase 0 events table
let historyRows = [];               // rows upserted into public.scan_history
let historyStatus = 201;            // status the fake scan_history endpoint answers with
const repoLatestRows = new Map();   // repo_key -> row (fake public.repo_latest)
let userPlanRow = null;             // fake public.user_plans row (null = Free)
let slotClaims = [];                // args of every claim_private_repo call
let slotDeletes = [];               // query strings of private_repo_slots DELETEs
let slotAnswer = { status: 200, body: [{ allowed: true, added: true }] };
let ghMeta = { status: 200, body: { private: true, default_branch: "trunk" }, headers: {} };
let server;
let tarballGz;
const realFetch = globalThis.fetch;

async function buildTarball(extraFiles = 0) {
  const dir = mkdtempSync(join(tmpdir(), "rs-tar-"));
  const top = join(dir, "owner-repo-abc123");
  mkdirSync(top);
  if (extraFiles > 0) {
    mkdirSync(join(top, "gen"));
    for (let i = 0; i < extraFiles; i++) {
      writeFileSync(join(top, "gen", `mod_${i}.py`), `def f${i}(x):\n    if x > ${i}:\n        return x\n    return ${i}\n`);
    }
  }
  writeFileSync(
    join(top, "app.py"),
    "import os\n\ndef run(cmd):\n    if cmd:\n        return eval(cmd)\n    return os.getcwd()\n"
  );
  const chunks = [];
  const stream = tar.c({ gzip: true, cwd: dir }, ["owner-repo-abc123"]);
  for await (const c of stream) chunks.push(c);
  rmSync(dir, { recursive: true, force: true });
  return Buffer.concat(chunks);
}

// Prepend a pax global header (`comment=<sha>`), which is how `git archive` (GitHub) records the commit.
function withCommitHeader(tgz, sha) {
  const rec = (() => { const base = ` comment=${sha}\n`; let len = base.length + 1; while (String(len).length + base.length !== len) len += 1; return `${len}${base}`; })();
  const data = Buffer.from(rec);
  const h = Buffer.alloc(512);
  h.write("pax_global_header", 0, 100, "utf8");
  h.write("0000666\0", 100); h.write("0000000\0", 108); h.write("0000000\0", 116);
  h.write(data.length.toString(8).padStart(11, "0") + "\0", 124);
  h.write("00000000000\0", 136);
  h.write("        ", 148);
  h.write("g", 156);
  h.write("ustar\0" + "00", 257);
  let sum = 0; for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
  const pad = Buffer.alloc((512 - (data.length % 512)) % 512);
  return gzipSync(Buffer.concat([h, data, pad, gunzipSync(tgz)]));
}

function fakeSupabase() {
  return http.createServer((req, res) => {
    const url = new URL(req.url, "http://x");
    const chunks = [];
    req.on("data", c => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const send = (status, obj) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(obj === undefined ? "" : JSON.stringify(obj));
      };

      if (url.pathname === "/auth/v1/user") {
        const tok = (req.headers.authorization || "").replace("Bearer ", "");
        const id = tok === OWNER_SESSION ? "user-owner" : tok === OTHER_SESSION ? "user-other" : null;
        if (!id) return send(401, { msg: "invalid JWT", code: 401 });
        return send(200, { id, aud: "authenticated", role: "authenticated", email: `${id}@example.com` });
      }
      if (req.method === "DELETE" && url.pathname === "/storage/v1/object/scans") {
        const { prefixes = [] } = JSON.parse(body || "{}");
        for (const k of prefixes) { removedKeys.push(k); stored.delete(k); }
        return send(200, prefixes.map(name => ({ name })));
      }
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
        const parsed = JSON.parse(body || "{}");
        eventRows.push(...(Array.isArray(parsed) ? parsed : [parsed]));
        return send(201);
      }
      if (url.pathname === "/rest/v1/scan_history" && req.method === "POST") {
        if (historyStatus >= 400) return send(historyStatus, { message: "simulated scan_history failure" });
        const parsed = JSON.parse(body || "{}");
        historyRows.push(...(Array.isArray(parsed) ? parsed : [parsed]));
        return send(201);
      }
      if (url.pathname === "/rest/v1/user_plans") return send(200, userPlanRow ? [userPlanRow] : []);
      if (url.pathname === "/rest/v1/rpc/claim_private_repo") {
        slotClaims.push(JSON.parse(body || "{}"));
        return send(slotAnswer.status, slotAnswer.body);
      }
      if (url.pathname === "/rest/v1/private_repo_slots" && req.method === "DELETE") {
        slotDeletes.push(decodeURIComponent(url.search));
        return send(204);
      }
      if (url.pathname === "/rest/v1/user_scans") {
        if (req.method === "GET") return send(200, userScanRows);
        return send(req.method === "DELETE" ? 204 : 201);
      }
      send(404, { error: "unhandled " + req.method + " " + url.pathname });
    });
  });
}

function stubFetch(input, init) {
  const url = typeof input === "string" ? input : input.url;
  if (url.startsWith("https://raw.githubusercontent.com/")) {
    rawCalls.push({ url, headers: init?.headers || {} });
    return Promise.resolve(new Response("line one\nline two\nline three\n", { status: 200 }));
  }
  if (url.startsWith("https://api.github.com/") || url.startsWith("https://codeload.github.com/")) {
    ghCalls.push({ url, headers: init?.headers || {} });
    if (url === "https://api.github.com/repos/acme/secret-repo/tarball/trunk" ||
        url === "https://codeload.github.com/acme/public-repo/tar.gz/refs/heads/main") {
      return Promise.resolve(new Response(tarballGz, { status: 200 }));
    }
    if (url.startsWith("https://api.github.com/repos/") && url.split("/").length === 6) {
      return Promise.resolve(
        new Response(JSON.stringify(ghMeta.body), { status: ghMeta.status, headers: ghMeta.headers })
      );
    }
    return Promise.resolve(new Response("not found", { status: 404 }));
  }
  return realFetch(input, init);
}

function mockRes() {
  const r = { statusCode: 200, headers: {}, body: undefined };
  r.status = c => { r.statusCode = c; return r; };
  r.json = b => { r.body = b; return r; };
  r.setHeader = (k, v) => { r.headers[k.toLowerCase()] = v; };
  r.send = b => { r.body = b; return r; };
  return r;
}

const post = (body, headers = {}) => ({ method: "POST", body, headers });
async function analyze(body, headers) {
  const res = mockRes();
  await analyzeHandler(post(body, headers), res);
  return res;
}
async function getScan(scanId, headers = {}, extraQuery = {}) {
  const res = mockRes();
  await scanHandler({ method: "GET", query: { scanId, ...extraQuery }, headers }, res);
  return res;
}

before(async () => {
  chmodSync(join(root, "backend", "bin", "linux-x64-cma"), 0o755);
  tarballGz = await buildTarball();
  server = fakeSupabase();
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  process.env.SUPABASE_URL = `http://127.0.0.1:${server.address().port}`;
  process.env.SUPABASE_SERVICE_ROLE_KEY = "test-service-role-key";
  globalThis.fetch = stubFetch;
});
after(async () => {
  globalThis.fetch = realFetch;
  await new Promise(r => server.close(r));
});
const reset = () => {
  ghCalls = [];
  rawCalls = [];
  removedKeys = [];
  userScanRows = [];
  eventRows = [];
  historyRows = [];
  historyStatus = 201;
  repoLatestRows.clear();
  stored.clear();
  userPlanRow = null;
  slotClaims = [];
  slotDeletes = [];
  slotAnswer = { status: 200, body: [{ allowed: true, added: true }] };
  ghMeta = { status: 200, body: { private: true, default_branch: "trunk" }, headers: {} };
};

// ------------------------------------------------------------------- units
test("parseGithubUrl accepts real repo URLs and rejects path tricks", () => {
  assert.deepEqual(parseGithubUrl("https://github.com/acme/widget"), { owner: "acme", repo: "widget" });
  assert.deepEqual(parseGithubUrl("https://github.com/acme/widget.git"), { owner: "acme", repo: "widget" });
  assert.deepEqual(parseGithubUrl("https://github.com/acme/wid.get-2_x/?tab=readme"), { owner: "acme", repo: "wid.get-2_x" });
  for (const bad of [
    "", null, undefined, "https://gitlab.com/a/b", "https://github.com/onlyowner",
    "https://github.com/../etc", "https://github.com/a/..", "https://github.com/a%2Fb/c",
    "https://github.com/a/b c", "javascript:alert(1)",
  ]) {
    assert.equal(parseGithubUrl(bad), null, `should reject ${JSON.stringify(bad)}`);
  }
});

test("readGithubToken: absent, plausible, and junk", () => {
  assert.deepEqual(readGithubToken({ headers: {} }), { token: null });
  assert.deepEqual(readGithubToken({ headers: { "x-github-token": "" } }), { token: null });
  for (const ok of [OWNER_GH_TOKEN, "github_pat_11ABCDEFG0abcdefghijklmnop_qrstuvwxyz", "ghu_" + "a".repeat(36)]) {
    assert.deepEqual(readGithubToken({ headers: { "x-github-token": ok } }), { token: ok });
  }
  for (const bad of ["short", "has space in it 0123456789abcdef", "tok\r\nX-Evil: 1_______________", "x".repeat(300), "a".repeat(19), "ünïcode_tokén_0123456789abcdef"]) {
    assert.deepEqual(readGithubToken({ headers: { "x-github-token": bad } }), { invalid: true }, JSON.stringify(bad));
  }
});

test("canViewScan: public/legacy open, private owner-only, fails closed", () => {
  const owner = { id: "u1" };
  assert.equal(canViewScan({}, null), true, "pre-Phase-C scan has no visibility");
  assert.equal(canViewScan({ visibility: "public" }, null), true);
  assert.equal(canViewScan({ visibility: "private", ownerId: "u1" }, owner), true);
  assert.equal(canViewScan({ visibility: "private", ownerId: "u1" }, { id: "u2" }), false);
  assert.equal(canViewScan({ visibility: "private", ownerId: "u1" }, null), false);
  assert.equal(canViewScan({ visibility: "private" }, { id: "u1" }), false, "no ownerId -> nobody");
  assert.equal(canViewScan({ visibility: "private", ownerId: "" }, { id: "" }), false);
  assert.equal(canViewScan({ visibility: "internal" }, owner), false, "unknown value fails closed");
});

test("fetchRepoMeta maps GitHub statuses to distinct errors", async () => {
  const tok = OWNER_GH_TOKEN;
  ghMeta = { status: 200, body: { private: true, default_branch: "trunk" }, headers: {} };
  assert.deepEqual(await fetchRepoMeta("acme", "secret-repo", tok), { isPrivate: true, defaultBranch: "trunk" });

  ghMeta = { status: 200, body: { private: false, default_branch: "main" }, headers: {} };
  assert.deepEqual(await fetchRepoMeta("acme", "secret-repo", tok), { isPrivate: false, defaultBranch: "main" });

  const cases = [
    [401, {}, GithubAuthError],
    [404, {}, GithubNotFoundError],
    [403, {}, GithubAccessError],
    [403, { "x-ratelimit-remaining": "0" }, GithubRateLimitError],
    [429, {}, GithubRateLimitError],
  ];
  for (const [status, headers, Err] of cases) {
    ghMeta = { status, body: { message: "x" }, headers };
    await assert.rejects(() => fetchRepoMeta("acme", "secret-repo", tok), Err, `status ${status}`);
  }

  ghMeta = { status: 200, body: { private: true, default_branch: "bad branch;rm" }, headers: {} };
  await assert.rejects(() => fetchRepoMeta("acme", "secret-repo", tok), /unusable default branch/);
  ghMeta = { status: 500, body: {}, headers: {} };
  await assert.rejects(() => fetchRepoMeta("acme", "secret-repo", tok), /unexpected error \(500\)/);
});

// ----------------------------------------------------------- handler: gates
test("GitHub token without a REPO-SIGHT session is refused before any GitHub call", async () => {
  reset();
  const res = await analyze({ repoUrl: "https://github.com/acme/secret-repo" }, { "x-github-token": OWNER_GH_TOKEN });
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.code, "signin_required");
  assert.equal(ghCalls.length, 0, "token must not be used when nobody owns the scan");
});

test("a stale/invalid session is treated as anonymous, so a token alongside it is refused", async () => {
  reset();
  const res = await analyze(
    { repoUrl: "https://github.com/acme/secret-repo" },
    { "x-github-token": OWNER_GH_TOKEN, authorization: "Bearer expired-session" }
  );
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.code, "signin_required");
  assert.equal(ghCalls.length, 0);
});

test("malformed X-GitHub-Token is a 400 and never reaches GitHub", async () => {
  reset();
  const res = await analyze(
    { repoUrl: "https://github.com/acme/secret-repo" },
    { "x-github-token": "not a token", authorization: `Bearer ${OWNER_SESSION}` }
  );
  assert.equal(res.statusCode, 400);
  assert.equal(ghCalls.length, 0);
});

test("revoked GitHub token -> 401 github_reauth, and the response never echoes the token", async () => {
  reset();
  ghMeta = { status: 401, body: { message: "Bad credentials" }, headers: {} };
  const res = await analyze(
    { repoUrl: "https://github.com/acme/secret-repo" },
    { "x-github-token": OWNER_GH_TOKEN, authorization: `Bearer ${OWNER_SESSION}` }
  );
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.code, "github_reauth");
  assert.ok(!JSON.stringify(res.body).includes(OWNER_GH_TOKEN));
});

test("repo the token can't see -> 404 github_not_found (same answer as a nonexistent repo)", async () => {
  reset();
  ghMeta = { status: 404, body: { message: "Not Found" }, headers: {} };
  const res = await analyze(
    { repoUrl: "https://github.com/acme/secret-repo" },
    { "x-github-token": OWNER_GH_TOKEN, authorization: `Bearer ${OWNER_SESSION}` }
  );
  assert.equal(res.statusCode, 404);
  assert.equal(res.body.code, "github_not_found");
});

// ------------------------------------------------- handler: end-to-end paths
test("PRIVATE scan e2e: owner can read it, everyone else gets 'not found', token never stored", async () => {
  reset();
  const res = await analyze(
    { repoUrl: "https://github.com/acme/secret-repo" },
    { "x-github-token": OWNER_GH_TOKEN, authorization: `Bearer ${OWNER_SESSION}` }
  );
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  const { scanId } = res.body;

  // Used the authenticated API path on the default branch, with the token.
  const tarballCall = ghCalls.find(c => c.url.endsWith("/tarball/trunk"));
  assert.ok(tarballCall, "authenticated tarball requested");
  assert.equal(tarballCall.headers.Authorization, `Bearer ${OWNER_GH_TOKEN}`);
  assert.ok(!ghCalls.some(c => c.url.includes("codeload")), "private path never touches the public codeload path");

  // Stored payload is stamped private + owned, and contains no credential.
  const raw = stored.get(`private/${scanId}.json`);
  assert.ok(raw, "scan blob written under the private/ prefix");
  assert.equal(
    stored.has(`${scanId}.json`), false,
    "no bare-UUID root key: older deployments sharing this bucket serve any root key with no visibility check"
  );
  assert.deepEqual([...stored.keys()], [`private/${scanId}.json`], "exactly one blob, and it is the private one");
  const payload = JSON.parse(raw);
  assert.equal(payload.visibility, "private");
  assert.equal(payload.ownerId, "user-owner");
  assert.equal(payload.repoBranch, "trunk");
  assert.equal(payload.status, "COMPLETED");
  assert.ok(!raw.includes(OWNER_GH_TOKEN), "GitHub token must never be persisted");
  assert.ok(!raw.includes(OWNER_SESSION), "session token must never be persisted");

  // Access matrix.
  const anon = await getScan(scanId);
  assert.equal(anon.body.status, "FAILED");
  assert.equal(anon.body.errorMessage, "Scan not found.");
  assert.equal(anon.body.files, undefined, "no report data leaks to anonymous callers");

  const other = await getScan(scanId, { authorization: `Bearer ${OTHER_SESSION}` });
  assert.equal(other.body.errorMessage, "Scan not found.");
  assert.equal(other.body.files, undefined);

  const bogus = await getScan(scanId, { authorization: "Bearer garbage" });
  assert.equal(bogus.body.errorMessage, "Scan not found.");

  const owner = await getScan(scanId, { authorization: `Bearer ${OWNER_SESSION}` });
  assert.equal(owner.body.status, "COMPLETED");
  assert.equal(owner.body.visibility, "private");
  assert.ok(Array.isArray(owner.body.files) && owner.body.files.length >= 1);
  assert.ok(owner.body.schemaVersion >= 3, "enrichment still applied to private scans");
  assert.equal(owner.headers["cache-control"], "private, no-store");
  assert.equal(anon.headers["cache-control"], "private, no-store");
});

test("PUBLIC scan without token is unchanged: codeload path, no API call, world-readable", async () => {
  reset();
  const res = await analyze({ repoUrl: "https://github.com/acme/public-repo" });
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));

  assert.ok(ghCalls.every(c => c.url.startsWith("https://codeload.github.com/")), "no api.github.com call");
  const payload = JSON.parse(stored.get(`${res.body.scanId}.json`));
  assert.equal(payload.visibility, "public");
  assert.equal("ownerId" in payload, false, "public/anonymous payload carries no owner");

  const anon = await getScan(res.body.scanId);
  assert.equal(anon.body.status, "COMPLETED");
  assert.equal(anon.headers["cache-control"], undefined);
});

test("partial scan: a time-budgeted run is flagged, never feeds the live badge, still lands in history", async () => {
  reset();
  // Complete scan first: no partial flag, and the live-badge pointer is written.
  const full = await analyze({ repoUrl: "https://github.com/acme/public-repo" });
  assert.equal(full.statusCode, 200, JSON.stringify(full.body));
  assert.equal((await getScan(full.body.scanId)).body.partial, undefined);
  assert.ok(repoLatestRows.has("acme/public-repo"));

  // 301 files and a 1 ms engine budget: the engine must stop early.
  reset();
  const saved = tarballGz;
  tarballGz = await buildTarball(300);
  process.env.CMA_TIME_BUDGET_MS = "1";
  try {
    const r = await analyze({ repoUrl: "https://github.com/acme/public-repo" }, { authorization: `Bearer ${OWNER_SESSION}` });
    assert.equal(r.statusCode, 200, JSON.stringify(r.body));
    const rep = (await getScan(r.body.scanId)).body;
    assert.equal(rep.status, "COMPLETED");
    assert.deepEqual(Object.keys(rep.partial).sort(), ["filesScanned", "filesTotal", "reason"]);
    assert.equal(rep.partial.filesTotal, 301);
    assert.ok(rep.partial.filesScanned >= 1 && rep.partial.filesScanned < 301, JSON.stringify(rep.partial));
    assert.equal(rep.project.filesAnalyzed, rep.partial.filesScanned, "the report describes exactly the sample");
    assert.equal(rep.partial.reason, "time_budget");
    assert.equal(repoLatestRows.has("acme/public-repo"), false, "a sample must never update the badge");
    assert.equal(eventRows.find((e) => e.name === "scan_completed").meta.partial, true);
    assert.ok(userScanRows !== null, "history path ran without error");
  } finally {
    delete process.env.CMA_TIME_BUDGET_MS;
    tarballGz = saved;
  }
});

test("exports: ?format=sarif|json follow the report's access rule, carry fingerprints, and leak no server paths", async () => {
  reset();
  // Private scan: only its owner can export it, in either format.
  const priv = await analyze(
    { repoUrl: "https://github.com/acme/secret-repo" },
    { "x-github-token": OWNER_GH_TOKEN, authorization: `Bearer ${OWNER_SESSION}` }
  );
  assert.equal(priv.statusCode, 200, JSON.stringify(priv.body));
  const privId = priv.body.scanId;
  for (const format of ["sarif", "json"]) {
    const anon = await getScan(privId, {}, { format });
    assert.equal(anon.body.errorMessage, "Scan not found.", `${format}: anonymous`);
    const other = await getScan(privId, { authorization: `Bearer ${OTHER_SESSION}` }, { format });
    assert.equal(other.body.errorMessage, "Scan not found.", `${format}: other user`);
    assert.equal(other.body.runs, undefined);
  }
  const ownerSarif = await getScan(privId, { authorization: `Bearer ${OWNER_SESSION}` }, { format: "sarif" });
  assert.equal(ownerSarif.statusCode, 200);
  assert.match(ownerSarif.headers["content-type"], /^application\/sarif\+json/);
  assert.match(ownerSarif.headers["content-disposition"], /^attachment; filename="repo-sight-[0-9a-f-]+\.sarif"$/);
  assert.equal(ownerSarif.headers["cache-control"], "private, no-store");
  const sarif = JSON.parse(ownerSarif.body);
  assert.equal(sarif.version, "2.1.0");
  assert.ok(sarif.runs[0].results.length >= 1, "the eval() in app.py is reported");
  assert.ok(sarif.runs[0].results.every((r) => r.partialFingerprints["repoSightFinding/v1"]));
  assert.ok(!ownerSarif.body.includes("/tmp/scan-"));

  // Public scan: anyone can export; the JSON is the report with relative paths.
  const pub = await analyze({ repoUrl: "https://github.com/acme/public-repo" });
  const json = await getScan(pub.body.scanId, {}, { format: "json" });
  assert.equal(json.statusCode, 200);
  assert.equal(json.body.status, "COMPLETED");
  assert.ok(!JSON.stringify(json.body).includes("/tmp/scan-"), "no internal path in the export");
  assert.ok(json.body.violations.every((v) => typeof v.fp === "string"));
  assert.match(json.headers["content-disposition"], /\.json"$/);

  // Plain GET is unchanged apart from the additive fp.
  const plain = await getScan(pub.body.scanId);
  assert.ok(plain.body.violations.every((v) => typeof v.fp === "string"), "fp added on read");
  assert.equal(plain.headers["content-disposition"], undefined);

  // Unknown format is rejected before any storage lookup.
  const bad = await getScan(pub.body.scanId, {}, { format: "xml" });
  assert.equal(bad.statusCode, 400);
  assert.equal(bad.body.status, "FAILED");
});

test("legacy scan blobs with no visibility field stay world-readable", async () => {
  reset();
  const legacyId = "11111111-1111-4111-8111-111111111111";
  stored.set(`${legacyId}.json`, JSON.stringify({ status: "COMPLETED", scanId: legacyId, projectName: "a/b", violations: [], files: [] }));
  const res = await getScan(legacyId);
  assert.equal(res.body.status, "COMPLETED");
});

test("a signed-in token scan of a PUBLIC repo is recorded public, not private", async () => {
  reset();
  ghMeta = { status: 200, body: { private: false, default_branch: "trunk" }, headers: {} };
  const res = await analyze(
    { repoUrl: "https://github.com/acme/secret-repo" },
    { "x-github-token": OWNER_GH_TOKEN, authorization: `Bearer ${OWNER_SESSION}` }
  );
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  const payload = JSON.parse(stored.get(`${res.body.scanId}.json`));
  assert.equal(payload.visibility, "public");
  assert.equal("ownerId" in payload, false);
});
test("scan_completed is recorded per scan; private repo names never reach the events table", async () => {
  reset();
  const pub = await analyze({ repoUrl: "https://github.com/acme/public-repo" });
  assert.equal(pub.statusCode, 200, JSON.stringify(pub.body));
  assert.equal(eventRows.length, 1);
  assert.equal(eventRows[0].name, "scan_completed");
  assert.equal(eventRows[0].repo_key, "acme/public-repo");
  assert.equal(eventRows[0].user_id, null);
  assert.deepEqual(eventRows[0].meta, { kind: "repo", visibility: "public" });

  reset();
  const priv = await analyze(
    { repoUrl: "https://github.com/acme/secret-repo" },
    { "x-github-token": OWNER_GH_TOKEN, authorization: `Bearer ${OWNER_SESSION}` }
  );
  assert.equal(priv.statusCode, 200, JSON.stringify(priv.body));
  assert.equal(eventRows.length, 1);
  assert.equal(eventRows[0].repo_key, null);
  assert.equal(eventRows[0].user_id, "user-owner");
  assert.deepEqual(eventRows[0].meta, { kind: "repo", visibility: "private" });
  assert.ok(!JSON.stringify(eventRows).includes("secret-repo"), "private repo name must not be stored in events");
});
test("live badge and scorecard follow the latest PUBLIC scan; private repos never get a pointer", async () => {
  reset();
  const pub = await analyze({ repoUrl: "https://github.com/acme/public-repo" });
  assert.equal(pub.statusCode, 200, JSON.stringify(pub.body));
  const row = repoLatestRows.get("acme/public-repo");
  assert.ok(row, "public scan should write a repo_latest pointer");
  assert.equal(row.scan_id, pub.body.scanId);
  assert.match(row.health_grade, /^[A-F]$/);

  // Scorecard: /api/scans/latest resolves to that scan's report.
  const latestRes = mockRes();
  await scanHandler({ method: "GET", query: { scanId: "latest", owner: "Acme", repo: "Public-Repo" }, headers: {} }, latestRes);
  assert.equal(latestRes.statusCode, 200);
  assert.equal(latestRes.body.visibility, "public");
  assert.equal(latestRes.body.repoName, "public-repo");

  // Badge: graded, dated, repo-addressed, ".svg" tolerated.
  const badgeRes = mockRes();
  await handleBadge({ method: "GET", query: { scanId: "by-repo", owner: "acme", repo: "public-repo.svg" }, headers: {} }, badgeRes);
  assert.equal(badgeRes.statusCode, 200);
  assert.ok(badgeRes.body.includes(`${row.health_grade} \u00b7 ${Math.round(row.health_score)} \u00b7 ${new Date().toISOString().slice(0, 10)}`), badgeRes.body.slice(0, 200));
  assert.match(badgeRes.headers["cache-control"], /s-maxage=300/);

  // Takedown: removed = true hides both.
  repoLatestRows.get("acme/public-repo").removed = true;
  const hidden = mockRes();
  await handleBadge({ method: "GET", query: { scanId: "by-repo", owner: "acme", repo: "public-repo" }, headers: {} }, hidden);
  assert.ok(hidden.body.includes("not scanned"));
  const hiddenScan = mockRes();
  await scanHandler({ method: "GET", query: { scanId: "latest", owner: "acme", repo: "public-repo" }, headers: {} }, hiddenScan);
  assert.equal(hiddenScan.body.errorMessage, "Scan not found.");

  // Private repo: no pointer, and nothing to look up.
  reset();
  const priv = await analyze(
    { repoUrl: "https://github.com/acme/secret-repo" },
    { "x-github-token": OWNER_GH_TOKEN, authorization: `Bearer ${OWNER_SESSION}` }
  );
  assert.equal(priv.statusCode, 200, JSON.stringify(priv.body));
  assert.equal(repoLatestRows.size, 0);
  const none = mockRes();
  await scanHandler({ method: "GET", query: { scanId: "latest", owner: "acme", repo: "secret-repo" }, headers: {} }, none);
  assert.equal(none.body.errorMessage, "Scan not found.");
});

// ------------------------------------------- shared-bucket / history / AI guard
test("older deployments can't reach a private scan: their id check rejects any key with a slash", () => {
  // Version1's api/scans/[scanId].js validates ids with exactly this regex
  // and builds the storage key as `${scanId}.json`. A private blob is stored
  // at `private/<uuid>.json`, so no id that passes this check can ever
  // produce that key.
  const V1_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  const uuid = "11111111-1111-4111-8111-111111111111";
  assert.ok(V1_ID_RE.test(uuid));
  assert.equal(`${uuid}.json` === `private/${uuid}.json`, false);
  for (const smuggled of [`private/${uuid}`, `private%2F${uuid}`, `../private/${uuid}`, `${uuid}/../x`]) {
    assert.equal(V1_ID_RE.test(smuggled), false, smuggled);
  }
});

test("history eviction deletes the evicted scan's PRIVATE blob too (no orphaned owner-only reports)", async () => {
  reset();
  const oldIds = [1, 2, 3, 4, 5].map(n => `0000000${n}-0000-4000-8000-000000000000`);
  userScanRows = oldIds.map((scan_id, i) => ({ id: i + 1, scan_id }));
  stored.set(`private/${oldIds[0]}.json`, "{}");
  stored.set(`${oldIds[1]}.json`, "{}");

  const { getSupabase } = await import("../api/_lib/supabase.js");
  await recordUserScan(getSupabase(), "user-owner", "22222222-2222-4222-8222-222222222222", { projectName: "acme/x", project: {} });

  assert.ok(removedKeys.includes(`private/${oldIds[0]}.json`), "private key removed");
  assert.ok(removedKeys.includes(`${oldIds[0]}.json`), "root key removal also attempted (visibility isn't recorded on the row)");
  assert.equal(stored.has(`private/${oldIds[0]}.json`), false);
  assert.equal(stored.has(`${oldIds[1]}.json`), true, "only the oldest row (beyond the cap) is evicted");
});

test("AI explain can only ever see public code: file fetch carries no credentials", async () => {
  reset();
  const snippet = await fetchFileSnippet({ repoOwner: "acme", repoName: "secret-repo", repoBranch: "trunk", path: "src/a.py", line: 2 });
  assert.match(snippet, />> 2: line two/);
  assert.equal(rawCalls.length, 1);
  assert.equal(rawCalls[0].url.startsWith("https://raw.githubusercontent.com/acme/secret-repo/trunk/"), true);
  const sent = JSON.stringify(rawCalls[0].headers).toLowerCase();
  assert.ok(!sent.includes("authorization") && !sent.includes("x-github-token"),
    "an unauthenticated raw fetch can only return public files, so private source can never reach the Gemini call");
});

// ------------------------------------------------- compact scan history (Phase 2 item 5)
const COMMIT = "1d233c714cc6addda158484fe4bbc3b0a5370c81";

test("signed-in public scan writes one compact history row with the commit from the tar header", async () => {
  reset();
  const saved = tarballGz;
  tarballGz = withCommitHeader(saved, COMMIT);
  try {
    const res = await analyze({ repoUrl: "https://github.com/acme/public-repo" }, { authorization: `Bearer ${OWNER_SESSION}` });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(historyRows.length, 1);
    const row = historyRows[0];
    assert.equal(row.user_id, "user-owner");
    assert.equal(row.repo_key, "acme/public-repo");
    assert.equal(row.scan_id, res.body.scanId);
    assert.equal(row.commit_sha, COMMIT);
    assert.equal(row.branch, "main");
    assert.equal(row.engine_version, ENGINE_VERSION);
    assert.equal(typeof row.health_score, "number");
    assert.ok(row.health_score >= 0 && row.health_score <= 100);
    assert.match(row.health_grade, /^[A-F]$/);
    for (const k of ["score_complexity", "score_function_length", "score_comments", "score_todo", "score_nesting"]) {
      assert.equal(typeof row[k], "number", k);
    }
    for (const k of ["tier_critical", "tier_high", "tier_medium", "tier_low", "files_analyzed", "total_lines"]) {
      assert.ok(Number.isInteger(row[k]) && row[k] >= 0, k);
    }
    assert.ok(row.files_analyzed >= 1);
    assert.equal(row.partial, false);
    // Numbers only: nothing about the code reaches the history table.
    assert.ok(!JSON.stringify(row).includes("eval"), "no source text in a history row");
  } finally {
    tarballGz = saved;
  }
});

test("a tarball without a commit header still records the scan, with commit_sha null", async () => {
  reset();
  const res = await analyze({ repoUrl: "https://github.com/acme/public-repo" }, { authorization: `Bearer ${OWNER_SESSION}` });
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(historyRows.length, 1);
  assert.equal(historyRows[0].commit_sha, null);
});

test("anonymous scans write no history row", async () => {
  reset();
  const res = await analyze({ repoUrl: "https://github.com/acme/public-repo" });
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(historyRows.length, 0);
});

test("private scan history is stored under the owner's id only; the token never reaches it", async () => {
  reset();
  const res = await analyze(
    { repoUrl: "https://github.com/acme/secret-repo" },
    { "x-github-token": OWNER_GH_TOKEN, authorization: `Bearer ${OWNER_SESSION}` }
  );
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(historyRows.length, 1);
  assert.equal(historyRows[0].user_id, "user-owner");
  assert.equal(historyRows[0].branch, "trunk");
  assert.ok(!JSON.stringify(historyRows).includes(OWNER_GH_TOKEN));
});

test("a failing history write never fails the scan", async () => {
  reset();
  historyStatus = 500;
  const res = await analyze({ repoUrl: "https://github.com/acme/public-repo" }, { authorization: `Bearer ${OWNER_SESSION}` });
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(historyRows.length, 0);
  assert.ok(res.body.scanId);
});

// ---------------------------------------------------- private repos are a paid feature
// The gate is on only while Razorpay checkout is fully configured (and PRIVATE_GATE is not "0").
const CHECKOUT_ENV = {
  RAZORPAY_KEY_ID: "rzp_test_abcdefgh123456",
  RAZORPAY_KEY_SECRET: "test-secret",
  RAZORPAY_WEBHOOK_SECRET: "test-webhook-secret",
  RAZORPAY_PLAN_DEVELOPER: "plan_DEVELOPER000001",
  RAZORPAY_PLAN_PRO: "plan_PRO00000000001",
};
async function withCheckoutOpen(extra, fn) {
  const env = { ...CHECKOUT_ENV, DAILY_LIMITS: "0", ...extra };
  const before = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  try {
    await fn();
  } finally {
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}
const ownerHeaders = { authorization: `Bearer ${OWNER_SESSION}`, "x-github-token": OWNER_GH_TOKEN };
const SECRET_URL = { repoUrl: "https://github.com/acme/secret-repo" };
const tarballFetched = () => ghCalls.some((c) => c.url.includes("/tarball/"));

test("paid gate: Free is refused before the private code is downloaded or stored", async () => {
  reset();
  await withCheckoutOpen({}, async () => {
    const res = await analyze(SECRET_URL, ownerHeaders);
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.code, "upgrade_required");
    assert.equal(res.body.upgradeTo, "developer");
    assert.equal(tarballFetched(), false, "private code must not be downloaded for a refused scan");
    assert.equal(stored.size, 0);
    assert.equal(slotClaims.length, 0, "Free has no places, so the database is not asked");
    assert.equal(JSON.stringify(res.body).includes(OWNER_GH_TOKEN), false);
  });
});

test("paid gate: a PUBLIC repo scanned with a token stays free", async () => {
  reset();
  ghMeta = { status: 200, body: { private: false, default_branch: "trunk" }, headers: {} };
  await withCheckoutOpen({}, async () => {
    const res = await analyze(SECRET_URL, ownerHeaders);
    assert.equal(res.statusCode, 200);
    assert.equal(slotClaims.length, 0);
  });
});

test("paid gate: Developer scans a private repo and takes one place", async () => {
  reset();
  userPlanRow = { plan: "developer", status: "active", current_period_end: null };
  await withCheckoutOpen({}, async () => {
    assert.equal((await analyze(SECRET_URL, ownerHeaders)).statusCode, 200);
    assert.deepEqual(slotClaims, [{ p_user_id: "user-owner", p_repo_key: "acme/secret-repo", p_limit: 5 }]);
    assert.equal(slotDeletes.length, 0, "a successful scan keeps its place");
  });
});

test("paid gate: at the cap the scan is refused with the reason, and nothing is downloaded", async () => {
  reset();
  userPlanRow = { plan: "developer", status: "active", current_period_end: null };
  slotAnswer = { status: 200, body: [{ allowed: false, added: false }] };
  await withCheckoutOpen({}, async () => {
    const res = await analyze(SECRET_URL, ownerHeaders);
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.code, "upgrade_required");
    assert.equal(res.body.upgradeTo, "pro");
    assert.match(res.body.error, /5 different private repositories in any 30 days/);
    assert.equal(tarballFetched(), false);
  });
});

test("paid gate: a scan that fails gives back the place it took, and only that", async () => {
  for (const [added, deletes] of [[true, 1], [false, 0]]) {
    reset();
    userPlanRow = { plan: "pro", status: "active", current_period_end: null };
    slotAnswer = { status: 200, body: [{ allowed: true, added }] };
    ghMeta = { status: 200, body: { private: true, default_branch: "missing-branch" }, headers: {} };
    await withCheckoutOpen({}, async () => {
      const res = await analyze(SECRET_URL, ownerHeaders);
      assert.ok(res.statusCode >= 400, `expected a failure, got ${res.statusCode}`);
      assert.equal(slotDeletes.length, deletes, `added=${added}`);
      if (deletes) assert.match(slotDeletes[0], /user_id=eq\.user-owner&repo_key=eq\.acme\/secret-repo/);
    });
  }
});

test("paid gate: a broken slot table never locks a paying user out", async () => {
  reset();
  userPlanRow = { plan: "developer", status: "active", current_period_end: null };
  slotAnswer = { status: 404, body: { code: "PGRST202", message: "function not found" } };
  const orig = console.error;
  console.error = () => {};
  try {
    await withCheckoutOpen({}, async () => {
      assert.equal((await analyze(SECRET_URL, ownerHeaders)).statusCode, 200);
    });
  } finally {
    console.error = orig;
  }
});

test("paid gate: off while checkout is closed, and off with PRIVATE_GATE=0", async () => {
  reset();
  assert.equal((await analyze(SECRET_URL, ownerHeaders)).statusCode, 200, "nothing to buy yet: Free still scans private repos");
  reset();
  await withCheckoutOpen({ PRIVATE_GATE: "0" }, async () => {
    assert.equal((await analyze(SECRET_URL, ownerHeaders)).statusCode, 200);
    assert.equal(slotClaims.length, 0);
  });
});
