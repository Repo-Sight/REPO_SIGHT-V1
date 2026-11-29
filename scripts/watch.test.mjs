// scripts/watch.test.mjs -- run with: npm run test:api
// Email alerts opt-in (api/_lib/watch.js): the watch switch and the unsubscribe link.
import test from "node:test";
import assert from "node:assert/strict";
import { handleUnsubscribe, handleWatch, MAX_WATCHES_PER_USER, parseWatchRepo } from "../api/_lib/watch.js";

const USER = { id: "11111111-1111-4111-8111-111111111111", email: "me@example.com" };
const TOKEN = "9b2f6a1e-3c4d-4e5f-8a7b-1c2d3e4f5a6b";

function fakeRes() {
  const r = { code: null, body: undefined, headers: {}, ended: false, sent: undefined };
  r.setHeader = (k, v) => void (r.headers[k] = v);
  r.status = (c) => ((r.code = c), r);
  r.json = (b) => ((r.body = b), r);
  r.send = (b) => ((r.sent = b), r);
  r.end = () => ((r.ended = true), r);
  return r;
}

function fakeSupabase({ user = USER, mine = [], prefsRow = { user_id: USER.id }, writeError = null } = {}) {
  const calls = { upserts: [], deletes: [], selectEq: [] };
  return {
    calls,
    auth: { getUser: async (t) => (t === "good" && user ? { data: { user }, error: null } : { data: null, error: { message: "bad" } }) },
    from(table) {
      if (table === "repo_watches") {
        return {
          select: () => ({ eq: async (k, v) => (calls.selectEq.push([k, v]), { data: mine, error: null }) }),
          upsert: async (row, opts) => (calls.upserts.push({ table, row, opts }), { error: writeError }),
          delete: () => {
            const f = {};
            const b = { eq: (k, v) => ((f[k] = v), k === "repo_key" || (k === "user_id" && f.__all) ? (calls.deletes.push({ ...f }), Promise.resolve({ error: null })) : b) };
            return b;
          },
        };
      }
      assert.equal(table, "digest_prefs");
      return {
        upsert: async (row, opts) => (calls.upserts.push({ table, row, opts }), { error: null }),
        select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: prefsRow, error: null }) }) }),
      };
    },
  };
}
const authed = { authorization: "Bearer good" };
const latestOk = async () => ({ scan_id: "s", health_grade: "B", health_score: 81, scanned_at: "2026-11-28T00:00:00Z" });

test("parseWatchRepo accepts owner/name and lowercases it, rejects everything else", () => {
  assert.equal(parseWatchRepo("Acme/Widget"), "acme/widget");
  for (const bad of [undefined, 5, "acme", "a/b/c", "../x", "acme/..", "acme/ w", "-x/y"]) assert.equal(parseWatchRepo(bad), null, String(bad));
});

test("only POST and DELETE are served; both need a signed-in user", async () => {
  let res = fakeRes();
  await handleWatch({ method: "GET", headers: authed }, res, { supabase: fakeSupabase() });
  assert.equal(res.code, 405);
  assert.equal(res.headers.Allow, "POST, DELETE");
  for (const method of ["POST", "DELETE"]) {
    res = fakeRes();
    await handleWatch({ method, headers: {}, body: { repo: "a/b" }, query: { repo: "a/b" } }, res, { supabase: fakeSupabase() });
    assert.equal(res.code, 401, method);
  }
});

test("POST watches a public repo with a scan: prefs row and watch row, repo key lower-cased, user from the token", async () => {
  const sb = fakeSupabase();
  const res = fakeRes();
  await handleWatch({ method: "POST", headers: authed, body: { repo: "Acme/Widget", user_id: "evil" } }, res, { supabase: sb, getRepoLatest: latestOk });
  assert.equal(res.code, 200);
  assert.deepEqual(res.body, { repoKey: "acme/widget" });
  const [prefs, watch] = sb.calls.upserts;
  assert.deepEqual(prefs, { table: "digest_prefs", row: { user_id: USER.id }, opts: { onConflict: "user_id", ignoreDuplicates: true } });
  assert.deepEqual(watch.row, { user_id: USER.id, repo_key: "acme/widget" });
  assert.deepEqual(watch.opts, { onConflict: "user_id,repo_key", ignoreDuplicates: true });
  assert.equal(res.headers["Cache-Control"], "no-store");
});

test("a repo with no public scan (private, never scanned, taken down) cannot be watched", async () => {
  const sb = fakeSupabase();
  const res = fakeRes();
  await handleWatch({ method: "POST", headers: authed, body: { repo: "acme/secret" } }, res, { supabase: sb, getRepoLatest: async () => null });
  assert.equal(res.code, 404);
  assert.match(res.body.error, /public repositories/);
  assert.equal(sb.calls.upserts.length, 0);
});

test("invalid repo, and a user whose GitHub shares no email, are refused before anything is stored", async () => {
  let sb = fakeSupabase();
  let res = fakeRes();
  await handleWatch({ method: "POST", headers: authed, body: { repo: "nope" } }, res, { supabase: sb, getRepoLatest: latestOk });
  assert.equal(res.code, 400);
  sb = fakeSupabase({ user: { id: USER.id, email: null } });
  res = fakeRes();
  await handleWatch({ method: "POST", headers: authed, body: { repo: "a/b" } }, res, { supabase: sb, getRepoLatest: latestOk });
  assert.equal(res.code, 422);
  assert.equal(sb.calls.upserts.length, 0);
});

test("the sixth repo is refused, but re-watching one already watched is fine", async () => {
  const mine = Array.from({ length: MAX_WATCHES_PER_USER }, (_, i) => ({ repo_key: `a/r${i}` }));
  let sb = fakeSupabase({ mine });
  let res = fakeRes();
  await handleWatch({ method: "POST", headers: authed, body: { repo: "a/new" } }, res, { supabase: sb, getRepoLatest: latestOk });
  assert.equal(res.code, 422);
  assert.match(res.body.error, new RegExp(`up to ${MAX_WATCHES_PER_USER}`));
  assert.equal(sb.calls.upserts.length, 0);
  sb = fakeSupabase({ mine });
  res = fakeRes();
  await handleWatch({ method: "POST", headers: authed, body: { repo: "A/R0" } }, res, { supabase: sb, getRepoLatest: latestOk });
  assert.equal(res.code, 200);
});

test("DELETE removes only the caller's own watch of that repo", async () => {
  const sb = fakeSupabase();
  const res = fakeRes();
  await handleWatch({ method: "DELETE", headers: authed, query: { repo: "Acme/Widget" } }, res, { supabase: sb });
  assert.equal(res.code, 204);
  assert.deepEqual(sb.calls.deletes, [{ user_id: USER.id, repo_key: "acme/widget" }]);
  const bad = fakeRes();
  await handleWatch({ method: "DELETE", headers: authed, query: { repo: "x" } }, bad, { supabase: sb });
  assert.equal(bad.code, 400);
});

test("a storage failure is a safe 500 without details", async () => {
  const res = fakeRes();
  await handleWatch({ method: "POST", headers: authed, body: { repo: "a/b" } }, res, {
    supabase: fakeSupabase({ writeError: { message: "secret detail" } }),
    getRepoLatest: latestOk,
  });
  assert.equal(res.code, 500);
  assert.equal(JSON.stringify(res.body).includes("secret"), false);
});

// ---- unsubscribe ---------------------------------------------------------------------------------

test("unsubscribe GET shows a confirmation page and changes nothing", async () => {
  const sb = fakeSupabase();
  const res = fakeRes();
  await handleUnsubscribe({ method: "GET", query: { t: TOKEN } }, res, { supabase: sb });
  assert.equal(res.code, 200);
  assert.match(res.sent, /<form method="post"/);
  assert.match(res.sent, new RegExp(TOKEN));
  assert.equal(sb.calls.deletes.length, 0);
  assert.equal(res.headers["X-Robots-Tag"], "noindex");
  assert.match(res.headers["Content-Security-Policy"], /default-src 'none'/);
});

test("unsubscribe POST removes every watch of the token's user", async () => {
  const calls = [];
  const sb = {
    from(table) {
      if (table === "digest_prefs") return { select: () => ({ eq: (k, v) => ({ maybeSingle: async () => (calls.push([table, k, v]), { data: { user_id: USER.id }, error: null }) }) }) };
      return { delete: () => ({ eq: async (k, v) => (calls.push([table, k, v]), { error: null }) }) };
    },
  };
  const res = fakeRes();
  await handleUnsubscribe({ method: "POST", query: { t: TOKEN.toUpperCase() } }, res, { supabase: sb });
  assert.equal(res.code, 200);
  assert.deepEqual(calls, [["digest_prefs", "unsub_token", TOKEN], ["repo_watches", "user_id", USER.id]]);
});

test("an unknown token gets the same answer as a known one (no probing); a malformed one is rejected", async () => {
  const sb = { from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }) }) };
  const res = fakeRes();
  await handleUnsubscribe({ method: "POST", query: { t: TOKEN } }, res, { supabase: sb });
  assert.equal(res.code, 200);
  for (const t of [undefined, "x", `${TOKEN}'--`, TOKEN + "0"]) {
    const bad = fakeRes();
    await handleUnsubscribe({ method: "POST", query: { t } }, bad, { supabase: sb });
    assert.equal(bad.code, 400, String(t));
  }
  const other = fakeRes();
  await handleUnsubscribe({ method: "PUT", query: { t: TOKEN } }, other, { supabase: sb });
  assert.equal(other.code, 405);
});

test("the browser limit and the server limit are the same number", async () => {
  const { readFileSync } = await import("node:fs");
  const ts = readFileSync(new URL("../frontend/src/lib/watch.ts", import.meta.url), "utf8");
  assert.equal(Number(/export const MAX_WATCHES = (\d+);/.exec(ts)[1]), MAX_WATCHES_PER_USER);
});
