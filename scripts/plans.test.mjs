// scripts/plans.test.mjs -- run with: npm run test:api
// Paid plans (api/_lib/plans.js): the numbers, who is on which plan, the daily meter, GET /api/scans/plan.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  PLANS, PLAN_ORDER, effectivePlan, enforceDailyLimit, handlePlan, nextPlan, nextResetAt,
  releaseUsage, shouldRefund, usageSubject, PRIVATE_WINDOW_DAYS,
} from "../api/_lib/plans.js";

const USER = { id: "11111111-1111-4111-8111-111111111111", email: "me@example.com" };

function fakeRes() {
  const r = { code: null, body: undefined, headers: {} };
  r.setHeader = (k, v) => void (r.headers[k] = v);
  r.status = (c) => ((r.code = c), r);
  r.json = (b) => ((r.body = b), r);
  return r;
}

// In-memory stand-in for the consume_usage / release_usage SQL functions.
function fakeSupabase({ plan = null, rpcError = null, usageRows = [] } = {}) {
  const counters = new Map();
  const calls = { rpc: [] };
  return {
    calls,
    counters,
    auth: { getUser: async (t) => (t === "good" ? { data: { user: USER }, error: null } : { data: null, error: { message: "bad" } }) },
    from(table) {
      if (table === "user_plans") return { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: plan, error: null }) }) }) };
      assert.equal(table, "usage_daily");
      return { select: () => ({ eq: () => ({ eq: async () => ({ data: usageRows, error: null }) }) }) };
    },
    async rpc(name, args) {
      calls.rpc.push([name, args]);
      if (rpcError) return { data: null, error: rpcError };
      const key = `${args.p_subject}|${args.p_kind}`;
      const n = counters.get(key) ?? 0;
      if (name === "release_usage") {
        counters.set(key, Math.max(0, n - 1));
        return { data: null, error: null };
      }
      if (args.p_limit <= 0 || n >= args.p_limit) return { data: [{ allowed: false, used: n }], error: null };
      counters.set(key, n + 1);
      return { data: [{ allowed: true, used: n + 1 }], error: null };
    },
  };
}

const anonReq = (ip = "203.0.113.7") => ({ headers: { "x-forwarded-for": ip } });

test("the plan numbers are the agreed ones: monthly price, scans per day, and every limit only goes up", () => {
  assert.deepEqual(PLAN_ORDER, ["free", "developer", "pro"]);
  assert.deepEqual(PLAN_ORDER.map((p) => PLANS[p].priceMonthlyInr), [0, 199, 499]);
  assert.deepEqual(PLAN_ORDER.map((p) => PLANS[p].scansPerDay), [1, 5, 25]);
  for (const key of ["scansPerDay", "explainsPerDay", "fullReportsKept", "watches", "privateRepos", "priceMonthlyInr"]) {
    const v = PLAN_ORDER.map((p) => PLANS[p][key]);
    assert.deepEqual([...v].sort((a, b) => a - b), v, `${key} must not go down from one plan to the next`);
  }
  // Private repositories are paid only.
  assert.deepEqual(PLAN_ORDER.map((p) => PLANS[p].privateRepos), [0, 5, 25]);
  assert.equal(PLANS.anonymous.privateRepos, 0);
  // Free keeps what V2 users already have: the last five full reports.
  assert.equal(PLANS.free.fullReportsKept, 5);
  // Monthly only: no annual price anywhere.
  for (const p of Object.values(PLANS)) assert.equal(Object.keys(p).some((k) => /annual|yearly/i.test(k)), false);
});

test("effectivePlan: only an entitled, unexpired subscription lifts a user above Free", () => {
  const now = Date.parse("2026-12-17T00:00:00Z");
  assert.equal(effectivePlan(null, now), "free");
  assert.equal(effectivePlan({ plan: "pro", status: "active", current_period_end: null }, now), "pro");
  assert.equal(effectivePlan({ plan: "developer", status: "trialing", current_period_end: "2027-01-01T00:00:00Z" }, now), "developer");
  assert.equal(effectivePlan({ plan: "pro", status: "past_due", current_period_end: "2026-12-16T00:00:00Z" }, now), "pro", "past_due keeps the plan while the card is retried");
  assert.equal(effectivePlan({ plan: "pro", status: "canceled", current_period_end: "2027-01-01T00:00:00Z" }, now), "free");
  assert.equal(effectivePlan({ plan: "pro", status: "expired", current_period_end: null }, now), "free");
  assert.equal(effectivePlan({ plan: "pro", status: "active", current_period_end: "2026-12-10T00:00:00Z" }, now), "free", "paid period ended more than 3 days ago");
  assert.equal(effectivePlan({ plan: "pro", status: "active", current_period_end: "2026-12-15T00:00:00Z" }, now), "pro", "inside the 3-day grace window");
  assert.equal(effectivePlan({ plan: "enterprise", status: "active" }, now), "free");
  assert.equal(effectivePlan({ plan: "anonymous", status: "active" }, now), "free");
});

test("nextPlan and shouldRefund", () => {
  assert.equal(nextPlan("anonymous"), "developer");
  assert.equal(nextPlan("free"), "developer");
  assert.equal(nextPlan("developer"), "pro");
  assert.equal(nextPlan("pro"), null);
  for (const s of [200, 206, 408, 413, 422, 504]) assert.equal(shouldRefund(s), false, String(s));
  for (const s of [400, 401, 404, 429, 500, 502, 503]) assert.equal(shouldRefund(s), true, String(s));
});

test("usageSubject: a user is counted by id, a visitor by a salted hash that never contains the address", () => {
  assert.equal(usageSubject(anonReq(), USER), `u:${USER.id}`);
  const a = usageSubject(anonReq("203.0.113.7"), null);
  assert.match(a, /^ip:[0-9a-f]{32}$/);
  assert.equal(a, usageSubject(anonReq("203.0.113.7, 10.0.0.1"), null), "first address of the chain");
  assert.notEqual(a, usageSubject(anonReq("203.0.113.8"), null));
  assert.equal(a.includes("203"), false);
  const v = usageSubject({ headers: { "x-vercel-forwarded-for": "198.51.100.9", "x-forwarded-for": "203.0.113.7" } }, null);
  assert.equal(v, usageSubject(anonReq("198.51.100.9"), null), "the Vercel header wins");
});

test("nextResetAt is the coming 00:00 UTC", () => {
  assert.equal(nextResetAt(Date.parse("2026-12-17T13:45:00Z")), "2026-12-18T00:00:00.000Z");
  assert.equal(nextResetAt(Date.parse("2026-12-31T23:59:59Z")), "2027-01-01T00:00:00.000Z");
});

test("Free (and a signed-out visitor) gets 1 scan a day; the second is a 429 with the reset time and an upgrade hint", async () => {
  const sb = fakeSupabase();
  let res = fakeRes();
  const first = await enforceDailyLimit({ req: { headers: { authorization: "Bearer good" } }, res, supabase: sb, user: USER, kind: "scan" });
  assert.equal(first.ok, true);
  assert.equal(first.plan, "free");
  assert.equal(res.headers["X-Quota-Plan"], "free");
  assert.equal(res.headers["X-Quota-Limit"], "1");
  assert.equal(res.headers["X-Quota-Used"], "1");

  res = fakeRes();
  const second = await enforceDailyLimit({ req: {}, res, supabase: sb, user: USER, kind: "scan" });
  assert.equal(second.ok, false);
  assert.equal(res.code, 429);
  assert.equal(res.body.code, "quota_exceeded");
  assert.equal(res.body.kind, "scan");
  assert.equal(res.body.plan, "free");
  assert.equal(res.body.limit, 1);
  assert.equal(res.body.upgradeTo, "developer");
  assert.match(res.body.error, /1 scan for today/);
  assert.match(res.body.error, /Developer allows 5 a day/);
  assert.ok(Number(res.headers["Retry-After"]) >= 1 && Number(res.headers["Retry-After"]) <= 86400);

  // A signed-out visitor is counted separately, by IP.
  const anon = fakeSupabase();
  res = fakeRes();
  assert.equal((await enforceDailyLimit({ req: anonReq(), res, supabase: anon, user: null, kind: "scan" })).ok, true);
  res = fakeRes();
  assert.equal((await enforceDailyLimit({ req: anonReq(), res, supabase: anon, user: null, kind: "scan" })).ok, false);
  assert.equal(res.body.plan, "anonymous");
  res = fakeRes();
  assert.equal((await enforceDailyLimit({ req: anonReq("198.51.100.1"), res, supabase: anon, user: null, kind: "scan" })).ok, true, "another visitor is not affected");
});

test("Developer gets 5 scans a day and Pro gets 25", async () => {
  for (const [plan, limit] of [["developer", 5], ["pro", 25]]) {
    const sb = fakeSupabase({ plan: { plan, status: "active", current_period_end: null } });
    for (let i = 1; i <= limit; i++) {
      const res = fakeRes();
      const q = await enforceDailyLimit({ req: {}, res, supabase: sb, user: USER, kind: "scan" });
      assert.equal(q.ok, true, `${plan} scan ${i}`);
      assert.equal(q.limits.fullReportsKept, 25);
    }
    const res = fakeRes();
    assert.equal((await enforceDailyLimit({ req: {}, res, supabase: sb, user: USER, kind: "scan" })).ok, false);
    assert.equal(res.body.plan, plan);
    assert.equal(res.body.limit, limit);
  }
});

test("scans and AI explanations are counted separately", async () => {
  const sb = fakeSupabase();
  assert.equal((await enforceDailyLimit({ req: {}, res: fakeRes(), supabase: sb, user: USER, kind: "scan" })).ok, true);
  for (let i = 0; i < PLANS.free.explainsPerDay; i++) {
    assert.equal((await enforceDailyLimit({ req: {}, res: fakeRes(), supabase: sb, user: USER, kind: "explain" })).ok, true);
  }
  const res = fakeRes();
  assert.equal((await enforceDailyLimit({ req: {}, res, supabase: sb, user: USER, kind: "explain" })).ok, false);
  assert.match(res.body.error, /AI explanations for today/);
});

test("a failed request gives its use back, once", async () => {
  const sb = fakeSupabase();
  const q = await enforceDailyLimit({ req: {}, res: fakeRes(), supabase: sb, user: USER, kind: "scan" });
  await releaseUsage(sb, q);
  const res = fakeRes();
  assert.equal((await enforceDailyLimit({ req: {}, res, supabase: sb, user: USER, kind: "scan" })).ok, true, "the refunded scan can be used again");
  // Releasing something that was never tracked does nothing.
  const before = sb.calls.rpc.length;
  await releaseUsage(sb, { ok: true, tracked: false, subject: "x", kind: "scan" });
  await releaseUsage(sb, { ok: false });
  assert.equal(sb.calls.rpc.length, before);
});

test("the meter fails open: a missing table or a Supabase error never blocks a scan", async () => {
  const sb = fakeSupabase({ rpcError: { message: "function consume_usage does not exist" } });
  const orig = console.error;
  console.error = () => {};
  try {
    const res = fakeRes();
    const q = await enforceDailyLimit({ req: {}, res, supabase: sb, user: USER, kind: "scan" });
    assert.equal(q.ok, true);
    assert.equal(q.tracked, false);
    assert.equal(res.code, null);
    await releaseUsage(sb, q); // nothing to give back
    assert.equal(sb.calls.rpc.filter(([n]) => n === "release_usage").length, 0);
  } finally {
    console.error = orig;
  }
});

test("GET /api/scans/plan: signed out, signed in on Free, signed in on Pro", async () => {
  let res = fakeRes();
  await handlePlan({ method: "GET", headers: {} }, res, { supabase: fakeSupabase() });
  assert.equal(res.code, 200);
  assert.equal(res.body.signedIn, false);
  assert.equal(res.body.plan, "anonymous");
  assert.equal(res.body.billing, "monthly");
  assert.deepEqual(res.body.plans.map((p) => p.name), ["free", "developer", "pro"]);
  assert.equal(res.headers["Cache-Control"], "no-store");

  res = fakeRes();
  await handlePlan({ method: "GET", headers: { authorization: "Bearer good" } }, res, { supabase: fakeSupabase({ usageRows: [{ kind: "scan", n: 1 }] }) });
  assert.equal(res.body.plan, "free");
  assert.equal(res.body.limits.scansPerDay, 1);
  assert.deepEqual(res.body.usage, { scan: 1, explain: 0 });

  res = fakeRes();
  await handlePlan({ method: "GET", headers: { authorization: "Bearer good" } }, res, { supabase: fakeSupabase({ plan: { plan: "pro", status: "active", current_period_end: null } }) });
  assert.equal(res.body.plan, "pro");
  assert.equal(res.body.limits.scansPerDay, 25);

  res = fakeRes();
  await handlePlan({ method: "POST", headers: {} }, res, { supabase: fakeSupabase() });
  assert.equal(res.code, 405);
});

test("the migration creates the tables and functions, locks them to the server, and is in the combined file", () => {
  const sql = readFileSync(new URL("../supabase/migrations/20261217_plans.sql", import.meta.url), "utf8");
  for (const t of ["user_plans", "usage_daily", "billing_events"]) {
    assert.match(sql, new RegExp(`create table if not exists public\\.${t}`));
    assert.match(sql, new RegExp(`alter table public\\.${t} enable row level security`));
  }
  assert.match(sql, /create or replace function public\.consume_usage/);
  assert.match(sql, /create or replace function public\.release_usage/);
  assert.match(sql, /revoke all on function public\.consume_usage[^;]*from public, anon, authenticated/);
  assert.equal(/create policy/i.test(sql), false, "no policies: the browser must not read these tables");
  const combined = readFileSync(new URL("../supabase/migrations/v3-migrations-combined.sql", import.meta.url), "utf8");
  assert.match(combined, /===== 20261217_plans\.sql =====/);
  assert.match(combined, /create or replace function public\.consume_usage/);
});

test("the scan, file-scan and explain routes meter the caller after auth and before any work, and refund failures", () => {
  const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
  // The handler is the last thing in each file, so look for the work from the end.
  const order = (src, ...needles) => needles.map((n, k) => {
    const i = k === needles.length - 1 ? src.lastIndexOf(n) : src.indexOf(n);
    assert.ok(i >= 0, `missing: ${n}`);
    return i;
  });
  for (const [file, kind, work] of [
    ["api/analyze.js", "scan", "await mkdir(srcDir"],
    ["api/analyze-file.js", "scan", "await mkdir(workDir"],
    ["api/explain-finding.js", "explain", "fetchFileSnippet({ repoOwner"],
  ]) {
    const src = read(file);
    const [auth, gate, doWork] = order(src, "await getUserFromRequest(req, supabase)", `enforceDailyLimit({ req, res, supabase, user, kind: "${kind}" })`, work);
    assert.ok(auth < gate && gate < doWork, `${file}: authenticate, then meter, then work`);
    assert.match(src, /if \(!quota\.ok\) return;/, file);
    assert.match(src, /shouldRefund\(/, `${file} refunds failed requests`);
    assert.match(src, /releaseUsage\(/, file);
  }
  // The history cap follows the plan.
  for (const file of ["api/analyze.js", "api/analyze-file.js"]) {
    assert.match(read(file), /recordUserScan\(supabase, user\.id, scanId, payload, user\.fullReportsKept\)/, file);
  }
  assert.match(read("api/scans/[scanId].js"), /scanId === "plan"\) return handlePlan\(req, res\)/);
});

test("DAILY_LIMITS=0 turns the daily limits off without touching the meter", async () => {
  const sb = fakeSupabase();
  process.env.DAILY_LIMITS = "0";
  try {
    for (let i = 0; i < 3; i++) {
      const res = fakeRes();
      const q = await enforceDailyLimit({ req: {}, res, supabase: sb, user: USER, kind: "scan" });
      assert.equal(q.ok, true);
      assert.equal(q.limits.fullReportsKept, 5, "the plan still decides the history cap");
    }
    assert.equal(sb.calls.rpc.length, 0);
  } finally {
    delete process.env.DAILY_LIMITS;
  }
});

test("the pricing page shows exactly the numbers in plans.js", () => {
  const read = (p) => readFileSync(new URL(`../frontend/src/content/${p}`, import.meta.url), "utf8");
  // plans.json is what the plan columns and the home summary render.
  const shown = JSON.parse(read("plans.json"));
  assert.deepEqual(shown.map((p) => p.id), PLAN_ORDER);
  for (const card of shown) {
    const plan = PLANS[card.id];
    assert.equal(card.name, plan.label);
    assert.equal(card.priceInr, plan.priceMonthlyInr, `${card.id} price out of date`);
    for (const key of ["scansPerDay", "explainsPerDay", "fullReportsKept", "watches", "privateRepos"]) {
      assert.equal(card[key], plan[key], `${card.id} ${key} out of date`);
    }
  }
  const html = read("pages/pricing.html");
  assert.equal(html.split("<!--plans-->").length, 2, "one marker where the plan columns go");
  assert.match(html, /no annual price/i, "monthly billing only is stated");
  assert.equal(/per year|yearly|\/yr/i.test(html), false);
});

test("GET /api/scans/plan says whether the daily limits are enforced (false only with DAILY_LIMITS=0)", async () => {
  let res = fakeRes();
  await handlePlan({ method: "GET", headers: {} }, res, { supabase: fakeSupabase() });
  assert.equal(res.body.enforced, true);

  process.env.DAILY_LIMITS = "0";
  try {
    res = fakeRes();
    await handlePlan({ method: "GET", headers: {} }, res, { supabase: fakeSupabase() });
    assert.equal(res.body.enforced, false);
  } finally {
    delete process.env.DAILY_LIMITS;
  }
});

test("each plan's limits reach the browser and the page: usage meter, explain upgrade link, plan box; no header button", () => {
  const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
  // Subscriptions live on the pricing page only: no Upgrade button in the taskbar.
  assert.doesNotMatch(read("frontend/src/components/Taskbar.tsx"), /UpgradeButton/);
  // The meter and the explain message offer the upgrade; the plan box lists every limit.
  assert.match(read("frontend/src/components/Scanner.tsx"), /<QuotaNote refresh=\{quotaTick\} \/>/);
  assert.match(read("frontend/src/components/ReportView.tsx"), /err\.code === "quota_exceeded"/);
  assert.match(read("frontend/src/lib/api.ts"), /new ApiError\(message, res\.status, typeof data\.code === "string" \? data\.code : undefined\)/);
  const box = read("frontend/src/components/PlanSummary.tsx");
  for (const key of ["scansPerDay", "explainsPerDay", "fullReportsKept", "watches", "privateRepos"]) assert.match(box, new RegExp(`lim\\.${key}`));
  // A checkout or cancel refreshes them.
  const billing = read("frontend/src/lib/billing.ts");
  assert.ok((billing.match(/notifyPlanChanged\(\)/g) ?? []).length >= 3, "checkout (active, pending) and cancel signal a plan change");
});

test("the private-repo migration is locked to the server, matches the 30-day window, and is in the combined file", () => {
  const sql = readFileSync(new URL("../supabase/migrations/20261231_private_repo_slots.sql", import.meta.url), "utf8");
  assert.match(sql, /alter table public\.private_repo_slots enable row level security/);
  assert.match(sql, /revoke all on function public\.claim_private_repo[^;]*from public, anon, authenticated/);
  assert.match(sql, /pg_advisory_xact_lock/, "parallel claims must not pass the limit together");
  assert.match(sql, new RegExp(`interval '${PRIVATE_WINDOW_DAYS} days'`));
  assert.equal(/create policy/i.test(sql), false);
  const combined = readFileSync(new URL("../supabase/migrations/v3-migrations-combined.sql", import.meta.url), "utf8");
  assert.ok(combined.includes(sql), "combined file carries the same SQL");
});
