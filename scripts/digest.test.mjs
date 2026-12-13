// scripts/digest.test.mjs -- run with: npm run test:api
// Weekly rescan + regression email + digest (api/_lib/digest.js), its wiring into the daily cron
// (api/keepalive.js), and the Vercel Hobby limits it must live inside.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildDigestEmail, DIGEST_EVERY_MS, evaluateWatch, gradeRank, makeStore, MAX_EMAILS_PER_TICK, MAX_FAILS, MAX_RESCANS_PER_TICK,
  MIN_DROP, MIN_SCAN_MS, pickDueRepos, RESCAN_AFTER_MS, RETRY_AFTER_MS, runDigestTick, SCAN_PHASE_MS, unsubscribeUrl,
} from "../api/_lib/digest.js";
import { ENGINE_VERSION } from "../api/_lib/engineVersion.js";
import keepalive from "../api/keepalive.js";

const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const NOW = Date.parse("2026-12-01T05:00:00Z");
const DAY = 24 * 60 * 60 * 1000;
const iso = (ms) => new Date(ms).toISOString();
const TOKEN = "9b2f6a1e-3c4d-4e5f-8a7b-1c2d3e4f5a6b";
const cur = (score, grade, engine = ENGINE_VERSION) => ({ score, grade, engine });
const watch = (over = {}) => ({ user_id: "u1", repo_key: "acme/widget", ref_score: 85, ref_grade: "B", ref_engine: ENGINE_VERSION, digest_score: null, last_attempt_at: null, fail_count: 0, last_error: null, ...over });

// ---- the rule ------------------------------------------------------------------------------------

test("gradeRank orders A best to F worst and rejects junk", () => {
  assert.deepEqual(["A", "b", "C", "D", "F"].map(gradeRank), [0, 1, 2, 3, 4]);
  assert.equal(gradeRank("Z"), null);
  assert.equal(gradeRank(null), null);
});

test("a drop of MIN_DROP points or more is a regression; a smaller dip is not", () => {
  const hit = evaluateWatch(watch(), cur(85 - MIN_DROP, "B"));
  assert.deepEqual(hit.alert, { fromScore: 85, fromGrade: "B", toScore: 82, toGrade: "B" });
  assert.deepEqual(hit.refUpdate, { ref_score: 82, ref_grade: "B", ref_engine: ENGINE_VERSION });
  const dip = evaluateWatch(watch(), cur(85 - MIN_DROP + 0.5, "B"));
  assert.equal(dip.alert, null);
  assert.equal(dip.refUpdate, null, "the reference never slips down on a small dip");
});

test("a worse grade is a regression even for a one-point drop", () => {
  const r = evaluateWatch(watch({ ref_score: 80.2, ref_grade: "B" }), cur(79.4, "C"));
  assert.equal(r.alert.toGrade, "C");
});

test("improvements move the reference up, so a later fall is measured from the peak", () => {
  const up = evaluateWatch(watch(), cur(91, "A"));
  assert.equal(up.alert, null);
  assert.deepEqual(up.refUpdate, { ref_score: 91, ref_grade: "A", ref_engine: ENGINE_VERSION });
  assert.equal(evaluateWatch(watch({ ref_score: 91, ref_grade: "A" }), cur(87, "B")).alert.fromScore, 91);
  assert.equal(evaluateWatch(watch(), cur(85, "B")).refUpdate, null, "unchanged: nothing to save");
});

test("first observation and an engine change re-baseline quietly, never alert", () => {
  const first = evaluateWatch(watch({ ref_score: null, ref_grade: null, ref_engine: null }), cur(50, "F"));
  assert.equal(first.alert, null);
  assert.deepEqual(first.refUpdate, { ref_score: 50, ref_grade: "F", ref_engine: ENGINE_VERSION });
  const engine = evaluateWatch(watch({ ref_engine: "2.9" }), cur(60, "D"));
  assert.equal(engine.alert, null, "an engine update is not the repo getting worse");
  assert.equal(engine.refUpdate.ref_score, 60);
});

// ---- who is due ----------------------------------------------------------------------------------

test("due: stale or never scanned; fresh, removed, failing and recently tried repos are skipped", () => {
  const latest = new Map([
    ["a/stale", { scanned_at: iso(NOW - RESCAN_AFTER_MS - DAY) }],
    ["a/fresh", { scanned_at: iso(NOW - 2 * DAY) }],
    ["a/gone", { scanned_at: iso(NOW - 30 * DAY), removed: true }],
    ["a/older", { scanned_at: iso(NOW - 40 * DAY) }],
    ["a/tried", { scanned_at: iso(NOW - 30 * DAY) }],
    ["a/dead", { scanned_at: iso(NOW - 30 * DAY) }],
  ]);
  const rows = [
    watch({ repo_key: "a/stale" }), watch({ repo_key: "a/fresh" }), watch({ repo_key: "a/gone" }), watch({ repo_key: "a/older" }),
    watch({ repo_key: "a/tried", last_attempt_at: iso(NOW - RETRY_AFTER_MS + 60_000) }),
    watch({ repo_key: "a/dead", fail_count: MAX_FAILS }),
    watch({ repo_key: "a/nolatest" }),
  ];
  assert.deepEqual(pickDueRepos(rows, latest, NOW), ["a/nolatest", "a/older", "a/stale"], "never scanned first, then the most overdue");
});

test("a repo watched by several users is rescanned once", () => {
  const rows = [watch({ user_id: "u1" }), watch({ user_id: "u2" })];
  assert.deepEqual(pickDueRepos(rows, new Map(), NOW), ["acme/widget"]);
});

test("one user's retry stamp or failures hold back the whole repo", () => {
  const rows = [watch({ user_id: "u1" }), watch({ user_id: "u2", fail_count: MAX_FAILS })];
  assert.deepEqual(pickDueRepos(rows, new Map(), NOW), []);
});

// ---- the email -----------------------------------------------------------------------------------

test("a single regression: subject, links, unsubscribe, no digest section", () => {
  const e = buildDigestEmail({
    login: "ronak", token: TOKEN, watchCount: 2, digest: null,
    regressions: [{ repoKey: "acme/widget", fromScore: 85.2, fromGrade: "B", toScore: 79.6, toGrade: "C" }],
  });
  assert.equal(e.subject, "acme/widget dropped from B to C on REPO-SIGHT");
  assert.match(e.text, /^Hi ronak,/);
  assert.match(e.text, /B \(85\) to C \(80\)/);
  assert.match(e.text, /\?repo=acme\/widget/);
  assert.ok(e.text.includes(unsubscribeUrl(TOKEN)) && e.html.includes(unsubscribeUrl(TOKEN)));
  assert.doesNotMatch(e.text, /this week:\n/);
});

test("several regressions and a digest: counts in the subject, both sections, changes spelled out", () => {
  const e = buildDigestEmail({
    login: null, token: TOKEN, watchCount: 3,
    regressions: [
      { repoKey: "a/x", fromScore: 90, fromGrade: "A", toScore: 80, toGrade: "B" },
      { repoKey: "a/y", fromScore: 70, fromGrade: "C", toScore: 60, toGrade: "D" },
    ],
    digest: [
      { repoKey: "a/x", score: 80, grade: "B", change: -10 },
      { repoKey: "a/z", score: 91.04, grade: "A", change: 1.04 },
      { repoKey: "a/w", score: 70, grade: "C", change: 0 },
      { repoKey: "a/n", score: 70, grade: "C", change: null },
      { repoKey: "a/gone", problem: "could not be found (renamed, deleted or made private); REPO-SIGHT stopped retrying" },
    ],
  });
  assert.equal(e.subject, "2 of your watched repositories got worse");
  assert.match(e.text, /^Hi,/);
  assert.match(e.text, /a\/x: B \(80\), down 10 since last week/);
  assert.match(e.text, /a\/z: A \(91\), up 1 since last week/);
  assert.match(e.text, /a\/w: C \(70\), no change since last week/);
  assert.match(e.text, /a\/n: C \(70\)\. /);
  assert.match(e.text, /a\/gone: could not be found/);
});

test("digest only: its own subject; every repo name is HTML-escaped in the html part", () => {
  const e = buildDigestEmail({ login: "<b>", token: TOKEN, watchCount: 1, regressions: [], digest: [{ repoKey: 'a/<img src=x>', score: 80, grade: "B", change: null }] });
  assert.equal(e.subject, "Your weekly REPO-SIGHT digest");
  assert.equal(e.html.includes("<img"), false);
  assert.equal(e.html.includes("<b>"), false);
});

// ---- the tick ------------------------------------------------------------------------------------

function fakeStore({ rows, latest = {}, prefs = {}, users = {}, loadError = null }) {
  const log = { attempts: [], watchUpdates: [], digestSent: [], scans: [] };
  const latestMap = new Map(Object.entries(latest));
  return {
    log,
    latestMap,
    async loadWatches() {
      if (loadError) throw loadError;
      return rows;
    },
    async loadLatest(keys) {
      return new Map(keys.filter((k) => latestMap.has(k)).map((k) => [k, latestMap.get(k)]));
    },
    async loadPrefs(ids) {
      return new Map(ids.filter((i) => prefs[i]).map((i) => [i, prefs[i]]));
    },
    async markRepoAttempt(repo, patch) {
      log.attempts.push({ repo, patch });
    },
    async updateWatch(user, repo, patch) {
      log.watchUpdates.push({ user, repo, patch });
    },
    async markDigestSent(user, at) {
      log.digestSent.push({ user, at });
    },
    async getUser(id) {
      return users[id] ?? null;
    },
  };
}
const verifiedUser = (email = "me@example.com") => ({ email, email_confirmed_at: "2026-01-01T00:00:00Z", user_metadata: { user_name: "ronak" } });
const ENV = { RESEND_API_KEY: "re_x", WELCOME_FROM_EMAIL: "REPO-SIGHT <hello@example.com>" };

function sender() {
  const sent = [];
  const fetchImpl = async (url, init) => {
    sent.push({ url, init, body: JSON.parse(init.body) });
    return { ok: true, status: 200 };
  };
  return { sent, fetchImpl };
}
// A scan that succeeds by writing the new score into the fake repo_latest, as the real pipeline does.
function scanner(store, scores) {
  return async ({ owner, repo, overallMs }) => {
    const key = `${owner}/${repo}`;
    store.log.scans.push({ key, overallMs });
    const s = scores[key];
    if (!s) return { ok: false, reason: "not_found" };
    const scanId = `scan-${key}`;
    if (!s.partial) store.latestMap.set(key, { repo_key: key, scan_id: scanId, health_grade: s.grade, health_score: s.score, scanned_at: iso(NOW) });
    return { ok: true, scanId };
  };
}

test("without email configuration nothing runs: no scan, no state change", async () => {
  const store = fakeStore({ rows: [watch()], prefs: {} });
  const out = await runDigestTick({ store, env: {}, now: NOW, runScan: async () => assert.fail("must not scan") });
  assert.equal(out.skipped, "email_not_configured");
});

test("no watches: nothing to do", async () => {
  const out = await runDigestTick({ store: fakeStore({ rows: [] }), env: ENV, now: NOW, runScan: async () => assert.fail("no scan") });
  assert.equal(out.skipped, "no_watches");
});

test("a storage failure skips the tick without throwing", async () => {
  const out = await runDigestTick({ store: fakeStore({ rows: [], loadError: { code: "X" } }), env: ENV, now: NOW });
  assert.equal(out.skipped, "storage_error");
});

test("regression: rescan, one alert email, reference moves down only after the send", async () => {
  const store = fakeStore({
    rows: [watch()],
    latest: { "acme/widget": { repo_key: "acme/widget", scan_id: "old", health_grade: "B", health_score: 85, scanned_at: iso(NOW - 8 * DAY) } },
    prefs: { u1: { user_id: "u1", unsub_token: TOKEN, last_digest_at: iso(NOW - 2 * DAY) } },
    users: { u1: verifiedUser() },
  });
  const { sent, fetchImpl } = sender();
  const out = await runDigestTick({ store, env: ENV, now: NOW, fetchImpl, runScan: scanner(store, { "acme/widget": { score: 78, grade: "C" } }) });
  assert.deepEqual(out, { rescanned: 1, failed: 0, alerts: 1, digests: 0, emailed: 1 });
  assert.equal(sent.length, 1);
  const body = sent[0].body;
  assert.deepEqual(body.to, ["me@example.com"]);
  assert.equal(body.subject, "acme/widget dropped from B to C on REPO-SIGHT");
  assert.equal(body.headers["List-Unsubscribe"], `<${unsubscribeUrl(TOKEN)}>`);
  assert.equal(body.headers["List-Unsubscribe-Post"], "List-Unsubscribe=One-Click");
  assert.equal(sent[0].init.headers["Idempotency-Key"], "digest-u1-2026-12-01");
  assert.deepEqual(store.log.attempts, [{ repo: "acme/widget", patch: { last_attempt_at: iso(NOW), fail_count: 0, last_error: null } }]);
  assert.deepEqual(store.log.watchUpdates, [{ user: "u1", repo: "acme/widget", patch: { ref_score: 78, ref_grade: "C", ref_engine: ENGINE_VERSION } }]);
  assert.deepEqual(store.log.digestSent, [], "no digest was due");
});

test("if the alert email fails, the reference stays so the drop is reported next time", async () => {
  const store = fakeStore({
    rows: [watch()],
    prefs: { u1: { user_id: "u1", unsub_token: TOKEN, last_digest_at: iso(NOW - DAY) } },
    users: { u1: verifiedUser() },
  });
  const out = await runDigestTick({
    store, env: ENV, now: NOW,
    fetchImpl: async () => ({ ok: false, status: 500, json: async () => ({ message: "boom" }) }),
    runScan: scanner(store, { "acme/widget": { score: 70, grade: "C" } }),
  });
  assert.equal(out.emailed, 0);
  assert.deepEqual(store.log.watchUpdates, []);
  assert.deepEqual(store.log.digestSent, []);
});

test("no regression and no digest due: rescan only, quiet reference updates, no email", async () => {
  const store = fakeStore({
    rows: [watch()],
    prefs: { u1: { user_id: "u1", unsub_token: TOKEN, last_digest_at: iso(NOW - DAY) } },
    users: { u1: verifiedUser() },
  });
  const { sent, fetchImpl } = sender();
  const out = await runDigestTick({ store, env: ENV, now: NOW, fetchImpl, runScan: scanner(store, { "acme/widget": { score: 90, grade: "A" } }) });
  assert.equal(out.rescanned, 1);
  assert.equal(out.emailed, 0);
  assert.equal(sent.length, 0);
  assert.deepEqual(store.log.watchUpdates, [{ user: "u1", repo: "acme/widget", patch: { ref_score: 90, ref_grade: "A", ref_engine: ENGINE_VERSION } }]);
});

test("weekly digest: fresh repos are not rescanned; digest scores and the send time are saved", async () => {
  const store = fakeStore({
    rows: [watch({ digest_score: 80 })],
    latest: { "acme/widget": { repo_key: "acme/widget", scan_id: "s", health_grade: "B", health_score: 84, scanned_at: iso(NOW - DAY) } },
    prefs: { u1: { user_id: "u1", unsub_token: TOKEN, last_digest_at: iso(NOW - DIGEST_EVERY_MS - 1000) } },
    users: { u1: verifiedUser() },
  });
  const { sent, fetchImpl } = sender();
  const out = await runDigestTick({ store, env: ENV, now: NOW, fetchImpl, runScan: async () => assert.fail("fresh: no rescan") });
  assert.deepEqual(out, { rescanned: 0, failed: 0, alerts: 0, digests: 1, emailed: 1 });
  assert.equal(sent[0].body.subject, "Your weekly REPO-SIGHT digest");
  assert.match(sent[0].body.text, /acme\/widget: B \(84\), up 4 since last week/);
  assert.deepEqual(store.log.digestSent, [{ user: "u1", at: iso(NOW) }]);
  assert.deepEqual(store.log.watchUpdates, [{ user: "u1", repo: "acme/widget", patch: { digest_score: 84 } }]);
});

test("a failed rescan is counted, never alerts, and is shown in the digest only after MAX_FAILS", async () => {
  const store = fakeStore({
    rows: [watch({ fail_count: 1 })],
    prefs: { u1: { user_id: "u1", unsub_token: TOKEN, last_digest_at: iso(NOW - DAY) } },
    users: { u1: verifiedUser() },
  });
  const out = await runDigestTick({ store, env: ENV, now: NOW, fetchImpl: sender().fetchImpl, runScan: scanner(store, {}) });
  assert.equal(out.failed, 1);
  assert.deepEqual(store.log.attempts[0].patch, { last_attempt_at: iso(NOW), fail_count: 2, last_error: "not_found" });
  assert.equal(out.emailed, 0);
});

test("a partial scan (not stored as the latest) counts as a failed attempt, not a score", async () => {
  const store = fakeStore({ rows: [watch()], prefs: { u1: { user_id: "u1", unsub_token: TOKEN, last_digest_at: iso(NOW - DAY) } }, users: { u1: verifiedUser() } });
  const out = await runDigestTick({ store, env: ENV, now: NOW, fetchImpl: sender().fetchImpl, runScan: scanner(store, { "acme/widget": { score: 10, grade: "F", partial: true } }) });
  assert.equal(out.rescanned, 0);
  assert.equal(store.log.attempts[0].patch.last_error, "partial");
  assert.deepEqual(store.log.watchUpdates, []);
});

test("at most MAX_RESCANS_PER_TICK scans per run, and each gets only the time that is left", async () => {
  const rows = Array.from({ length: 6 }, (_, i) => watch({ repo_key: `a/r${i}`, user_id: `u${i}` }));
  const scores = Object.fromEntries(rows.map((r) => [r.repo_key, { score: 90, grade: "A" }]));
  const store = fakeStore({ rows, prefs: {} });
  let t = 0;
  await runDigestTick({ store, env: ENV, now: NOW, fetchImpl: sender().fetchImpl, clock: () => (t += 1000), runScan: scanner(store, scores) });
  assert.equal(store.log.scans.length, MAX_RESCANS_PER_TICK);
  for (const s of store.log.scans) assert.ok(s.overallMs <= SCAN_PHASE_MS && s.overallMs >= MIN_SCAN_MS);
});

test("no scan starts when less than MIN_SCAN_MS of the scan phase is left", async () => {
  const store = fakeStore({ rows: [watch()], prefs: {} });
  let t = 0;
  const clock = () => ((t += SCAN_PHASE_MS - MIN_SCAN_MS + 1), t); // the first reading is "started"; the next is already too late
  const out = await runDigestTick({ store, env: ENV, now: NOW, fetchImpl: sender().fetchImpl, clock, runScan: async () => assert.fail("too late to start a scan") });
  assert.equal(out.rescanned, 0);
});

test("a GitHub rate limit stops the scanning for this run", async () => {
  const rows = [watch({ repo_key: "a/one", user_id: "u1" }), watch({ repo_key: "a/two", user_id: "u2" })];
  const store = fakeStore({ rows, prefs: {} });
  let scans = 0;
  const out = await runDigestTick({ store, env: ENV, now: NOW, fetchImpl: sender().fetchImpl, runScan: async () => (scans++, { ok: false, reason: "rate_limited" }) });
  assert.equal(scans, 1);
  assert.equal(out.failed, 1);
});

test("a user with no unsubscribe token gets no email; an unverified or missing address defers the digest a week", async () => {
  const rows = [watch({ user_id: "u1" }), watch({ user_id: "u2", repo_key: "b/y" }), watch({ user_id: "u3", repo_key: "c/z" })];
  const old = iso(NOW - 10 * DAY);
  const store = fakeStore({
    rows,
    latest: Object.fromEntries(rows.map((r) => [r.repo_key, { repo_key: r.repo_key, scan_id: "s", health_grade: "B", health_score: 80, scanned_at: iso(NOW - DAY) }])),
    prefs: { u2: { user_id: "u2", unsub_token: TOKEN, last_digest_at: old }, u3: { user_id: "u3", unsub_token: TOKEN.replace("9b", "9c"), last_digest_at: old } },
    users: { u2: { email: "a@b.c", user_metadata: {} }, u3: null },
  });
  const { sent, fetchImpl } = sender();
  const out = await runDigestTick({ store, env: ENV, now: NOW, fetchImpl, runScan: async () => assert.fail("fresh") });
  assert.equal(sent.length, 0);
  assert.equal(out.emailed, 0);
  assert.deepEqual(store.log.digestSent.map((d) => d.user).sort(), ["u2", "u3"]);
});

test("a repo taken down is left out of the digest", async () => {
  const store = fakeStore({
    rows: [watch({ repo_key: "a/gone" }), watch({ repo_key: "a/ok" })],
    latest: {
      "a/gone": { repo_key: "a/gone", scan_id: "s", health_grade: "B", health_score: 80, scanned_at: iso(NOW - DAY), removed: true },
      "a/ok": { repo_key: "a/ok", scan_id: "s", health_grade: "B", health_score: 80, scanned_at: iso(NOW - DAY) },
    },
    prefs: { u1: { user_id: "u1", unsub_token: TOKEN, last_digest_at: null } },
    users: { u1: verifiedUser() },
  });
  const { sent, fetchImpl } = sender();
  await runDigestTick({ store, env: ENV, now: NOW, fetchImpl, runScan: async () => assert.fail("fresh") });
  assert.doesNotMatch(sent[0].body.text, /a\/gone/);
  assert.match(sent[0].body.text, /a\/ok/);
});

test("at most MAX_EMAILS_PER_TICK emails go out in one run, alerts first", async () => {
  const n = MAX_EMAILS_PER_TICK + 5;
  const rows = Array.from({ length: n }, (_, i) => watch({ user_id: `u${i}`, repo_key: `a/r${i}` }));
  const prefs = {};
  const users = {};
  const latest = {};
  for (const r of rows) {
    prefs[r.user_id] = { user_id: r.user_id, unsub_token: TOKEN, last_digest_at: null };
    users[r.user_id] = verifiedUser(`${r.user_id}@example.com`);
    latest[r.repo_key] = { repo_key: r.repo_key, scan_id: "s", health_grade: "B", health_score: 80, scanned_at: iso(NOW - DAY) };
  }
  const store = fakeStore({ rows, latest, prefs, users });
  const { sent, fetchImpl } = sender();
  const out = await runDigestTick({ store, env: ENV, now: NOW, fetchImpl, runScan: async () => assert.fail("fresh") });
  assert.equal(out.emailed, MAX_EMAILS_PER_TICK);
  assert.equal(sent.length, MAX_EMAILS_PER_TICK);
});

// ---- the real store against a recording fake ------------------------------------------------------

function chainFake(result, log) {
  const b = new Proxy(function () {}, {
    get(_, prop) {
      if (prop === "then") return (resolve) => resolve(result);
      return (...args) => (log.push([String(prop), args]), b);
    },
  });
  return b;
}

test("store: queries the right tables and columns, and turns errors into throws", async () => {
  const log = [];
  const supabase = { from: (t) => (log.push(["from", [t]]), chainFake({ data: [{ repo_key: "a/b", scan_id: "s" }], error: null }, log)), auth: { admin: { getUserById: async () => ({ data: { user: { email: "x@y.z" } }, error: null }) } } };
  const store = makeStore(supabase);
  assert.equal((await store.loadLatest(["a/b"])).get("a/b").scan_id, "s");
  assert.deepEqual((await store.loadLatest([])).size, 0);
  await store.markRepoAttempt("a/b", { fail_count: 1 });
  await store.updateWatch("u1", "a/b", { ref_score: 1 });
  await store.markDigestSent("u1", "t");
  assert.equal((await store.getUser("u1")).email, "x@y.z");
  const names = log.filter((l) => l[0] === "from").map((l) => l[1][0]);
  assert.deepEqual(names, ["repo_latest", "repo_watches", "repo_watches", "digest_prefs"]);
  assert.ok(log.some((l) => l[0] === "in" && l[1][0] === "repo_key"));
  const bad = makeStore({ from: () => chainFake({ data: null, error: { code: "42P01" } }, []) });
  await assert.rejects(() => bad.loadWatches());
});

// ---- the cron and the Hobby limits ------------------------------------------------------------------

function fakeRes() {
  const r = { code: null, body: undefined };
  r.status = (c) => ((r.code = c), r);
  r.json = (b) => ((r.body = b), r);
  return r;
}

test("keepalive: wrong secret is refused; without a secret the digest never runs and nothing leaks", async () => {
  const saved = { ...process.env };
  try {
    process.env.CRON_SECRET = "s3cret";
    let res = fakeRes();
    await keepalive({ headers: { authorization: "Bearer nope" } }, res);
    assert.equal(res.code, 401);
    delete process.env.CRON_SECRET;
    delete process.env.SUPABASE_URL;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    res = fakeRes();
    await keepalive({ headers: {} }, res);
    assert.equal(res.code, 500, "no database configured: the keepalive itself reports failure, as before");
  } finally {
    process.env = saved;
  }
});

test("vercel.json: one daily cron, keepalive can run the scan (binary bundled, 60 s), nothing over the Hobby limits", () => {
  const cfg = JSON.parse(readFileSync(join(ROOT, "vercel.json"), "utf8"));
  assert.equal(cfg.crons.length, 1);
  assert.deepEqual(cfg.crons[0], { path: "/api/keepalive", schedule: "0 3 * * *" });
  const f = cfg.functions["api/keepalive.js"];
  assert.equal(f.includeFiles, "backend/bin/**");
  assert.ok(f.maxDuration <= 60 && f.maxDuration >= 55);
  // Hobby: once per day means 5 fields with a fixed minute and hour and no step/list in them.
  const [min, hour, dom, mon, dow] = cfg.crons[0].schedule.split(" ");
  assert.ok(/^\d+$/.test(min) && /^\d+$/.test(hour) && dom === "*" && mon === "*" && dow === "*");
});

test("the digest stays inside the scan phase: scans never outlast the function", () => {
  const cfg = JSON.parse(readFileSync(join(ROOT, "vercel.json"), "utf8"));
  assert.ok(SCAN_PHASE_MS + 8000 + 4000 < cfg.functions["api/keepalive.js"].maxDuration * 1000, "scans + one email batch + cleanup fit in maxDuration");
});

test("Vercel Hobby: api/ holds at most 12 functions (every .js outside underscore folders is one)", () => {
  const count = (dir) =>
    readdirSync(dir).reduce((n, name) => {
      if (name.startsWith("_")) return n;
      const p = join(dir, name);
      return n + (statSync(p).isDirectory() ? count(p) : name.endsWith(".js") ? 1 : 0);
    }, 0);
  const n = count(join(ROOT, "api"));
  assert.ok(n <= 12, `api/ has ${n} functions; the Hobby limit is 12`);
});

test("migration and code agree on the columns the tick reads and writes", () => {
  const sql = readFileSync(join(ROOT, "supabase", "migrations", "20261129_repo_watches.sql"), "utf8");
  const src = readFileSync(join(ROOT, "api", "_lib", "digest.js"), "utf8");
  const cols = /const WATCH_COLUMNS = "([^"]+)"/.exec(src)[1].split(",").map((c) => c.trim());
  for (const c of cols) assert.match(sql, new RegExp(`\\b${c}\\b`), c);
  for (const c of ["unsub_token", "last_digest_at"]) assert.match(sql, new RegExp(`\\b${c}\\b`), c);
  assert.match(sql, /alter table public\.repo_watches enable row level security/);
  assert.match(sql, /alter table public\.digest_prefs enable row level security/);
  assert.equal(/create policy[^;]*for (insert|update|delete)/i.test(sql), false, "no client write policy");
});

test("Pro demand-test link is in the weekly digest only, never in a regression-only alert", () => {
  const digestOnly = buildDigestEmail({ login: "u", token: TOKEN, watchCount: 1, regressions: [], digest: [{ repoKey: "a/b", score: 80, grade: "B", change: null }] });
  assert.ok(digestOnly.html.includes("?pro=digest"), "digest html has the link");
  assert.ok(digestOnly.text.includes("?pro=digest"), "digest text has the link");
  const alertOnly = buildDigestEmail({ login: "u", token: TOKEN, watchCount: 1, regressions: [{ repoKey: "a/b", from: 85, to: 70, gradeFrom: "B", gradeTo: "C", scanId: "x" }], digest: [] });
  assert.ok(!alertOnly.html.includes("pro=digest") && !alertOnly.text.includes("pro=digest"), "regression alert has no promo link");
});
