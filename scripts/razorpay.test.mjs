// scripts/razorpay.test.mjs -- run with: npm run test:api
// Razorpay adapter (api/_lib/razorpay.js) and the billing routes (api/_lib/billingRoutes.js): config, the
// webhook signature, event mapping, checkout, cancel, plan switch, and the plan endpoint's checkout state.
// Razorpay itself is faked: nothing here calls the network.
import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import {
  cancelSubscription, createSubscription, mapSubscriptionEvent, planForRazorpayPlanId, razorpayConfig, verifyWebhookSignature,
} from "../api/_lib/razorpay.js";
import { handleCancel, handleCheckout, handleWebhook, readRawBody } from "../api/_lib/billingRoutes.js";
import { handlePlan } from "../api/_lib/plans.js";
import scansRoute from "../api/scans/[scanId].js";

const USER = { id: "11111111-1111-4111-8111-111111111111", email: "me@example.com" };
const ENV = {
  RAZORPAY_KEY_ID: "rzp_test_AbCdEf12345",
  RAZORPAY_KEY_SECRET: "keysecret_value_xyz",
  RAZORPAY_WEBHOOK_SECRET: "whsec_value_123",
  RAZORPAY_PLAN_DEVELOPER: "plan_DevAbc123456",
  RAZORPAY_PLAN_PRO: "plan_ProAbc1234567",
};
const CFG = razorpayConfig(ENV);
const CREATED = Date.parse("2026-12-20T10:00:00Z") / 1000;
const PERIOD_END = Date.parse("2027-01-19T10:00:00Z") / 1000;
const OLD_SUB = "sub_OldSub1234567";
const NEW_SUB = "sub_NewSub1234567";

const sign = (raw, secret = ENV.RAZORPAY_WEBHOOK_SECRET) => createHmac("sha256", secret).update(raw).digest("hex");

function fakeRes() {
  const r = { code: null, body: undefined, headers: {} };
  r.setHeader = (k, v) => void (r.headers[k] = v);
  r.status = (c) => ((r.code = c), r);
  r.json = (b) => ((r.body = b), r);
  return r;
}

function fakeReq({ method = "POST", raw = "", headers = {}, query = {}, url } = {}) {
  const req = Readable.from(raw === "" ? [] : [Buffer.from(raw)]);
  Object.assign(req, { method, headers, query, url });
  return req;
}

function fakeSupabase({ user = USER, row = null, rpcResult = "applied", rpcError = null, rpcThrows = false, updateError = null, usageRows = [] } = {}) {
  const calls = { rpc: [], updates: [] };
  return {
    calls,
    auth: {
      async getUser(token) {
        return token === "good" && user ? { data: { user: { id: user.id, email: user.email } }, error: null } : { data: { user: null }, error: { message: "bad token" } };
      },
    },
    from(table) {
      if (table === "user_plans") {
        return {
          select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: row, error: null }) }) }),
          update: (vals) => ({ eq: () => ({ eq: async () => (calls.updates.push(vals), { error: updateError }) }) }),
        };
      }
      if (table === "usage_daily") return { select: () => ({ eq: () => ({ eq: async () => ({ data: usageRows, error: null }) }) }) };
      throw new Error(`unexpected table ${table}`);
    },
    async rpc(name, args) {
      calls.rpc.push([name, args]);
      if (rpcThrows) throw new Error("network down");
      return { data: rpcResult, error: rpcError };
    },
  };
}

function fakeFetch(plan = [{ status: 200, body: { id: NEW_SUB } }]) {
  const calls = [];
  const f = async (url, init) => {
    calls.push({ url, init, body: init?.body ? JSON.parse(init.body) : undefined });
    const step = plan[Math.min(calls.length - 1, plan.length - 1)];
    return { ok: step.status >= 200 && step.status < 300, status: step.status, json: async () => step.body };
  };
  f.calls = calls;
  return f;
}

const entityBody = (name, over = {}, entityOver = {}) => ({
  entity: "event",
  event: name,
  created_at: CREATED,
  payload: {
    subscription: {
      entity: {
        id: NEW_SUB,
        plan_id: ENV.RAZORPAY_PLAN_DEVELOPER,
        customer_id: "cust_C123456789",
        status: "active",
        current_end: PERIOD_END,
        notes: { user_id: USER.id, plan: "developer" },
        ...entityOver,
      },
    },
  },
  ...over,
});

function webhookReq(body, { secret = ENV.RAZORPAY_WEBHOOK_SECRET, eventId = "evt_001", signature } = {}) {
  const raw = typeof body === "string" ? body : JSON.stringify(body);
  return fakeReq({
    raw,
    headers: { "x-razorpay-signature": signature ?? sign(raw, secret), "x-razorpay-event-id": eventId },
  });
}

// ---- config ---------------------------------------------------------------------------------------------------

test("config: complete environment opens checkout, and reports test or live mode", () => {
  assert.equal(CFG.enabled, true);
  assert.equal(CFG.mode, "test");
  assert.equal(CFG.totalCount, 120);
  assert.equal(razorpayConfig({ ...ENV, RAZORPAY_KEY_ID: "rzp_live_AbCdEf12345" }).mode, "live");
});

test("config: anything missing or malformed keeps checkout closed", () => {
  for (const name of Object.keys(ENV)) {
    const env = { ...ENV };
    delete env[name];
    assert.equal(razorpayConfig(env).enabled, false, `${name} missing`);
  }
  assert.equal(razorpayConfig({ ...ENV, RAZORPAY_KEY_ID: "not-a-key" }).enabled, false);
  assert.equal(razorpayConfig({ ...ENV, RAZORPAY_PLAN_PRO: "pro" }).enabled, false);
  assert.equal(razorpayConfig({ ...ENV, RAZORPAY_KEY_SECRET: "   " }).enabled, false);
  // the webhook secret is required for checkout to open: a customer who pays must be able to get the plan
  const noHook = razorpayConfig({ ...ENV, RAZORPAY_WEBHOOK_SECRET: "" });
  assert.equal(noHook.checkoutReady, true);
  assert.equal(noHook.webhookReady, false);
  assert.equal(noHook.enabled, false);
  assert.equal(razorpayConfig({}).enabled, false);
});

test("config: the same plan id for both plans is refused; total count is bounded", () => {
  assert.equal(razorpayConfig({ ...ENV, RAZORPAY_PLAN_DEVELOPER: ENV.RAZORPAY_PLAN_PRO }).enabled, false);
  assert.equal(razorpayConfig({ ...ENV, RAZORPAY_TOTAL_COUNT: "12" }).totalCount, 12);
  assert.equal(razorpayConfig({ ...ENV, RAZORPAY_TOTAL_COUNT: "9999" }).totalCount, 120);
  assert.equal(razorpayConfig({ ...ENV, RAZORPAY_TOTAL_COUNT: "0" }).totalCount, 120);
  assert.equal(razorpayConfig({ ...ENV, RAZORPAY_TOTAL_COUNT: "abc" }).totalCount, 120);
});

test("planForRazorpayPlanId maps the two configured plans and nothing else", () => {
  assert.equal(planForRazorpayPlanId(CFG, ENV.RAZORPAY_PLAN_DEVELOPER), "developer");
  assert.equal(planForRazorpayPlanId(CFG, ENV.RAZORPAY_PLAN_PRO), "pro");
  assert.equal(planForRazorpayPlanId(CFG, "plan_Other123456"), null);
  assert.equal(planForRazorpayPlanId(CFG, undefined), null);
  assert.equal(planForRazorpayPlanId(razorpayConfig({}), undefined), null);
});

// ---- signature ------------------------------------------------------------------------------------------------

test("webhook signature: HMAC-SHA256 hex of the raw body", () => {
  const raw = '{"event":"subscription.charged"}';
  const s = sign(raw);
  assert.equal(verifyWebhookSignature(raw, s, ENV.RAZORPAY_WEBHOOK_SECRET), true);
  assert.equal(verifyWebhookSignature(Buffer.from(raw), s.toUpperCase(), ENV.RAZORPAY_WEBHOOK_SECRET), true);
  assert.equal(verifyWebhookSignature(raw + " ", s, ENV.RAZORPAY_WEBHOOK_SECRET), false, "one extra byte");
  assert.equal(verifyWebhookSignature(raw, s, "another-secret"), false);
  assert.equal(verifyWebhookSignature(raw, "abc", ENV.RAZORPAY_WEBHOOK_SECRET), false, "too short");
  assert.equal(verifyWebhookSignature(raw, "z".repeat(64), ENV.RAZORPAY_WEBHOOK_SECRET), false, "not hex");
  assert.equal(verifyWebhookSignature(raw, undefined, ENV.RAZORPAY_WEBHOOK_SECRET), false);
  assert.equal(verifyWebhookSignature(raw, s, ""), false);
  assert.equal(verifyWebhookSignature({ event: "x" }, s, ENV.RAZORPAY_WEBHOOK_SECRET), false, "a parsed object is never accepted");
});

// ---- event mapping --------------------------------------------------------------------------------------------

test("mapping: the events that matter map to the statuses the billing core knows", () => {
  const cases = [
    ["subscription.activated", {}, "active"],
    ["subscription.charged", {}, "active"],
    ["subscription.resumed", {}, "active"],
    ["subscription.pending", {}, "past_due"],
    ["subscription.halted", {}, "expired"],
    ["subscription.cancelled", {}, "canceled"],
    ["subscription.completed", {}, "expired"],
    ["subscription.paused", {}, "expired"],
    ["subscription.updated", { status: "active" }, "active"],
    ["subscription.updated", { status: "cancelled" }, "canceled"],
    ["subscription.updated", { status: "pending" }, "past_due"],
  ];
  for (const [name, entity, want] of cases) {
    const m = mapSubscriptionEvent(entityBody(name, {}, entity), "evt_1", CFG);
    assert.equal(m.kind, "event", `${name} ${JSON.stringify(entity)}`);
    assert.equal(m.event.status, want, `${name} ${JSON.stringify(entity)}`);
  }
});

test("mapping: a full event carries the user, plan, subscription and period from the payload", () => {
  const m = mapSubscriptionEvent(entityBody("subscription.charged"), "evt_9", CFG);
  assert.deepEqual(m, {
    kind: "event",
    replaces: null,
    event: {
      provider: "razorpay",
      eventId: "evt_9",
      type: "subscription.charged",
      occurredAt: "2026-12-20T10:00:00.000Z",
      userId: USER.id,
      plan: "developer",
      status: "active",
      customerId: "cust_C123456789",
      subscriptionId: NEW_SUB,
      currentPeriodEnd: "2027-01-19T10:00:00.000Z",
    },
  });
  const pro = mapSubscriptionEvent(entityBody("subscription.charged", {}, { plan_id: ENV.RAZORPAY_PLAN_PRO }), "e", CFG);
  assert.equal(pro.event.plan, "pro");
});

test("mapping: events that change nothing are ignored, not errors", () => {
  assert.deepEqual(mapSubscriptionEvent(entityBody("subscription.authenticated"), "e", CFG), { kind: "ignore", reason: "event_not_used" });
  assert.deepEqual(mapSubscriptionEvent(entityBody("subscription.updated", {}, { status: "created" }), "e", CFG), { kind: "ignore", reason: "event_not_used" });
  assert.equal(mapSubscriptionEvent({ event: "payment.captured", payload: {} }, "e", CFG).reason, "not_a_subscription_event");
  assert.equal(mapSubscriptionEvent(entityBody("subscription.charged", {}, { notes: [] }), "e", CFG).reason, "no_user_id", "Dashboard-made subscription: notes is []");
  assert.equal(mapSubscriptionEvent(entityBody("subscription.charged", {}, { notes: { user_id: "someone@example.com" } }), "e", CFG).reason, "no_user_id");
  assert.equal(mapSubscriptionEvent(entityBody("subscription.charged", {}, { plan_id: "plan_Other123456" }), "e", CFG).reason, "unknown_plan");
  assert.equal(mapSubscriptionEvent(null, "e", CFG).kind, "ignore");
});

test("mapping: events the code cannot read are invalid", () => {
  assert.equal(mapSubscriptionEvent({ event: "subscription.charged", payload: {} }, "e", CFG).kind, "invalid");
  assert.equal(mapSubscriptionEvent(entityBody("subscription.charged"), undefined, CFG).kind, "invalid");
  assert.equal(mapSubscriptionEvent(entityBody("subscription.charged"), "", CFG).kind, "invalid");
  assert.equal(mapSubscriptionEvent(entityBody("subscription.charged", { created_at: undefined }), "e", CFG).kind, "invalid");
  assert.equal(mapSubscriptionEvent(entityBody("subscription.charged", {}, { id: "pay_123" }), "e", CFG).kind, "invalid");
});

test("mapping: a missing period end is null; replaces is read only when it looks like a subscription id", () => {
  assert.equal(mapSubscriptionEvent(entityBody("subscription.cancelled", {}, { current_end: null }), "e", CFG).event.currentPeriodEnd, null);
  const ok = mapSubscriptionEvent(entityBody("subscription.activated", {}, { notes: { user_id: USER.id, plan: "pro", replaces: OLD_SUB } }), "e", CFG);
  assert.equal(ok.replaces, OLD_SUB);
  const bad = mapSubscriptionEvent(entityBody("subscription.activated", {}, { notes: { user_id: USER.id, replaces: "../../x" } }), "e", CFG);
  assert.equal(bad.replaces, null);
});

// ---- REST calls -----------------------------------------------------------------------------------------------

test("createSubscription: plan id from config, user id in notes, Basic auth, nothing else sent", async () => {
  const f = fakeFetch();
  const sub = await createSubscription(CFG, { plan: "pro", userId: USER.id }, f);
  assert.equal(sub.id, NEW_SUB);
  const [c] = f.calls;
  assert.equal(c.url, "https://api.razorpay.com/v1/subscriptions");
  assert.equal(c.init.method, "POST");
  assert.equal(c.init.headers.Authorization, `Basic ${Buffer.from(`${ENV.RAZORPAY_KEY_ID}:${ENV.RAZORPAY_KEY_SECRET}`).toString("base64")}`);
  assert.deepEqual(c.body, { plan_id: ENV.RAZORPAY_PLAN_PRO, total_count: 120, quantity: 1, customer_notify: 1, notes: { user_id: USER.id, plan: "pro" } });
  await createSubscription(CFG, { plan: "developer", userId: USER.id, replaces: OLD_SUB }, f);
  assert.equal(f.calls[1].body.notes.replaces, OLD_SUB);
  assert.equal(f.calls[1].body.plan_id, ENV.RAZORPAY_PLAN_DEVELOPER);
});

test("createSubscription: errors carry the status but never the key", async () => {
  const f = fakeFetch([{ status: 400, body: { error: { code: "BAD_REQUEST_ERROR", description: "The id provided does not exist" } } }]);
  await assert.rejects(createSubscription(CFG, { plan: "pro", userId: USER.id }, f), (err) => {
    assert.equal(err.status, 400);
    assert.equal(err.description, "The id provided does not exist");
    assert.ok(!String(err.message).includes(ENV.RAZORPAY_KEY_SECRET));
    return true;
  });
  await assert.rejects(createSubscription(CFG, { plan: "pro", userId: USER.id }, fakeFetch([{ status: 200, body: {} }])), /no subscription id/);
  await assert.rejects(createSubscription(CFG, { plan: "free", userId: USER.id }, fakeFetch()), /unknown plan/);
});

test("cancelSubscription: cancel_at_cycle_end is a boolean, the id is validated before any call", async () => {
  const f = fakeFetch([{ status: 200, body: { id: OLD_SUB, status: "active" } }]);
  await cancelSubscription(CFG, OLD_SUB, true, f);
  await cancelSubscription(CFG, OLD_SUB, false, f);
  assert.equal(f.calls[0].url, `https://api.razorpay.com/v1/subscriptions/${OLD_SUB}/cancel`);
  assert.deepEqual(f.calls[0].body, { cancel_at_cycle_end: true });
  assert.deepEqual(f.calls[1].body, { cancel_at_cycle_end: false });
  await assert.rejects(cancelSubscription(CFG, "../../plans", true, f), /bad subscription id/);
  assert.equal(f.calls.length, 2);
});

// ---- webhook route --------------------------------------------------------------------------------------------

test("webhook: not configured -> 503; wrong method -> 405", async () => {
  const res = fakeRes();
  await handleWebhook(webhookReq(entityBody("subscription.charged")), res, { env: {}, supabase: fakeSupabase() });
  assert.equal(res.code, 503);
  const res2 = fakeRes();
  await handleWebhook(fakeReq({ method: "GET" }), res2, { env: ENV, supabase: fakeSupabase() });
  assert.equal(res2.code, 405);
  assert.equal(res2.headers.Allow, "POST");
});

test("webhook: a bad or missing signature is refused before anything is parsed or written", async () => {
  for (const signature of ["0".repeat(64), "nope", undefined]) {
    const sb = fakeSupabase();
    const f = fakeFetch();
    const req = webhookReq(entityBody("subscription.charged"), { signature: signature ?? "" });
    if (signature === undefined) delete req.headers["x-razorpay-signature"];
    const res = fakeRes();
    await handleWebhook(req, res, { env: ENV, supabase: sb, fetchImpl: f });
    assert.equal(res.code, 401);
    assert.equal(sb.calls.rpc.length, 0);
    assert.equal(f.calls.length, 0);
  }
  // signed with another secret
  const sb = fakeSupabase();
  const res = fakeRes();
  await handleWebhook(webhookReq(entityBody("subscription.charged"), { secret: "someone-elses-secret" }), res, { env: ENV, supabase: sb });
  assert.equal(res.code, 401);
  assert.equal(sb.calls.rpc.length, 0);
});

test("webhook: an empty body (consumed before the handler ran) is a 400, not a silent pass", async () => {
  const req = fakeReq({ headers: { "x-razorpay-signature": "a".repeat(64), "x-razorpay-event-id": "e" } });
  const res = fakeRes();
  const sb = fakeSupabase();
  await handleWebhook(req, res, { env: ENV, supabase: sb });
  assert.equal(res.code, 400);
  assert.equal(sb.calls.rpc.length, 0);
});

test("webhook: never reads req.body (a getter that throws proves it)", async () => {
  const raw = JSON.stringify(entityBody("subscription.charged"));
  const req = fakeReq({ raw, headers: { "x-razorpay-signature": sign(raw), "x-razorpay-event-id": "evt_1" } });
  Object.defineProperty(req, "body", { get() { throw new Error("req.body was touched"); } });
  const res = fakeRes();
  await handleWebhook(req, res, { env: ENV, supabase: fakeSupabase() });
  assert.equal(res.code, 200);
});

test("webhook: a body over the limit is refused", async () => {
  const req = fakeReq({ raw: "x".repeat(600 * 1024), headers: {} });
  const res = fakeRes();
  await handleWebhook(req, res, { env: ENV, supabase: fakeSupabase() });
  assert.equal(res.code, 413);
});

test("webhook: a signed charge is applied through the billing core with the right fields", async () => {
  const sb = fakeSupabase({ rpcResult: "applied" });
  const res = fakeRes();
  await handleWebhook(webhookReq(entityBody("subscription.charged"), { eventId: "evt_77" }), res, { env: ENV, supabase: sb });
  assert.equal(res.code, 200);
  assert.deepEqual(res.body, { ok: true, result: "applied" });
  assert.equal(sb.calls.rpc.length, 1);
  const [name, a] = sb.calls.rpc[0];
  assert.equal(name, "apply_billing_event");
  assert.equal(a.p_provider, "razorpay");
  assert.equal(a.p_event_id, "evt_77");
  assert.equal(a.p_user_id, USER.id);
  assert.equal(a.p_plan, "developer");
  assert.equal(a.p_status, "active");
  assert.equal(a.p_subscription_id, NEW_SUB);
  assert.equal(a.p_occurred_at, "2026-12-20T10:00:00.000Z");
});

test("webhook: duplicate, stale and other-subscription results are all a 200 (Razorpay must stop retrying)", async () => {
  for (const result of ["duplicate", "stale", "other_sub", "no_user"]) {
    const res = fakeRes();
    await handleWebhook(webhookReq(entityBody("subscription.charged")), res, { env: ENV, supabase: fakeSupabase({ rpcResult: result }) });
    assert.equal(res.code, 200, result);
    assert.equal(res.body.result, result);
  }
});

test("webhook: events that change nothing or cannot be read are a 200 with no write (a 4xx would make Razorpay retry for a day)", async () => {
  const cases = [
    entityBody("subscription.authenticated"),
    entityBody("subscription.charged", {}, { plan_id: "plan_Other123456" }),
    entityBody("subscription.charged", {}, { notes: [] }),
    entityBody("subscription.charged", { created_at: undefined }),
    { event: "payment.captured", payload: {} },
  ];
  for (const body of cases) {
    const sb = fakeSupabase();
    const res = fakeRes();
    await handleWebhook(webhookReq(body), res, { env: ENV, supabase: sb });
    assert.equal(res.code, 200);
    assert.equal(sb.calls.rpc.length, 0);
  }
  // signed, but not JSON at all
  const res = fakeRes();
  await handleWebhook(webhookReq("not json"), res, { env: ENV, supabase: fakeSupabase() });
  assert.equal(res.code, 200);
  // a missing event id header cannot be recorded
  const req = webhookReq(entityBody("subscription.charged"));
  delete req.headers["x-razorpay-event-id"];
  const res2 = fakeRes();
  await handleWebhook(req, res2, { env: ENV, supabase: fakeSupabase() });
  assert.equal(res2.code, 200);
  assert.equal(res2.body.ignored, "invalid");
});

test("webhook: a storage failure is a 500 so Razorpay retries, and leaks nothing", async () => {
  for (const sb of [fakeSupabase({ rpcError: { message: "connection refused" } }), fakeSupabase({ rpcThrows: true })]) {
    const res = fakeRes();
    await handleWebhook(webhookReq(entityBody("subscription.charged")), res, { env: ENV, supabase: sb });
    assert.equal(res.code, 500);
    assert.ok(!JSON.stringify(res.body).includes("connection refused"));
  }
});

const switchRow = { plan: "developer", status: "active", current_period_end: null, provider: "razorpay", provider_subscription_id: OLD_SUB, cancel_requested_at: null };
const switchBody = () => entityBody("subscription.activated", {}, { plan_id: ENV.RAZORPAY_PLAN_PRO, notes: { user_id: USER.id, plan: "pro", replaces: OLD_SUB } });

test("webhook: when the new subscription of a plan switch is active, the old one is ended first, then the new one is recorded", async () => {
  const order = [];
  const sb = fakeSupabase({ row: switchRow });
  const origRpc = sb.rpc;
  sb.rpc = async (...a) => (order.push("apply"), origRpc(...a));
  const f = fakeFetch([{ status: 200, body: { id: OLD_SUB, status: "cancelled" } }]);
  const origFetch = f;
  const wrapped = async (...a) => (order.push("cancel"), origFetch(...a));
  wrapped.calls = f.calls;
  const res = fakeRes();
  await handleWebhook(webhookReq(switchBody()), res, { env: ENV, supabase: sb, fetchImpl: wrapped });
  assert.equal(res.code, 200);
  assert.deepEqual(order, ["cancel", "apply"]);
  assert.equal(f.calls[0].url, `https://api.razorpay.com/v1/subscriptions/${OLD_SUB}/cancel`);
  assert.deepEqual(f.calls[0].body, { cancel_at_cycle_end: false });
  assert.equal(sb.calls.rpc[0][1].p_plan, "pro");
});

test("webhook: plan switch: Razorpay saying 400 (already ended) still lets the new plan through; a 5xx retries without recording", async () => {
  const sb = fakeSupabase({ row: switchRow });
  const res = fakeRes();
  await handleWebhook(webhookReq(switchBody()), res, { env: ENV, supabase: sb, fetchImpl: fakeFetch([{ status: 400, body: { error: { description: "already cancelled" } } }]) });
  assert.equal(res.code, 200);
  assert.equal(sb.calls.rpc.length, 1);

  const sb2 = fakeSupabase({ row: switchRow });
  const res2 = fakeRes();
  await handleWebhook(webhookReq(switchBody()), res2, { env: ENV, supabase: sb2, fetchImpl: fakeFetch([{ status: 502, body: {} }]) });
  assert.equal(res2.code, 500);
  assert.equal(sb2.calls.rpc.length, 0, "nothing recorded, so the retry repeats the cancel");
});

test("webhook: nothing is cancelled when the stored subscription is not the one named in notes, or on a later renewal of the new one", async () => {
  for (const row of [{ ...switchRow, provider_subscription_id: "sub_Different12345" }, { ...switchRow, provider_subscription_id: NEW_SUB }, null]) {
    const f = fakeFetch();
    const res = fakeRes();
    await handleWebhook(webhookReq(switchBody()), res, { env: ENV, supabase: fakeSupabase({ row }), fetchImpl: f });
    assert.equal(res.code, 200);
    assert.equal(f.calls.length, 0);
  }
  // a cancel event never triggers a cancel
  const f = fakeFetch();
  await handleWebhook(
    webhookReq(entityBody("subscription.cancelled", {}, { notes: { user_id: USER.id, replaces: OLD_SUB } })),
    fakeRes(), { env: ENV, supabase: fakeSupabase({ row: switchRow }), fetchImpl: f },
  );
  assert.equal(f.calls.length, 0);
});

// ---- checkout route -------------------------------------------------------------------------------------------

const authed = (raw) => fakeReq({ raw, headers: { authorization: "Bearer good" } });

test("checkout: closed until fully configured; wrong method; signed-out", async () => {
  const res = fakeRes();
  await handleCheckout(authed('{"plan":"pro"}'), res, { env: {}, supabase: fakeSupabase() });
  assert.equal(res.code, 503);
  assert.equal(res.body.code, "billing_closed");
  const res2 = fakeRes();
  await handleCheckout(fakeReq({ method: "GET" }), res2, { env: ENV, supabase: fakeSupabase() });
  assert.equal(res2.code, 405);
  const f = fakeFetch();
  const res3 = fakeRes();
  await handleCheckout(fakeReq({ raw: '{"plan":"pro"}' }), res3, { env: ENV, supabase: fakeSupabase(), fetchImpl: f });
  assert.equal(res3.code, 401);
  assert.equal(res3.body.code, "auth_required");
  assert.equal(f.calls.length, 0);
});

test("checkout: only the two paid plans can be asked for", async () => {
  for (const raw of ['{"plan":"free"}', '{"plan":"enterprise"}', "{}", "[]", "not json", '{"plan":["pro"]}']) {
    const f = fakeFetch();
    const res = fakeRes();
    await handleCheckout(authed(raw), res, { env: ENV, supabase: fakeSupabase(), fetchImpl: f });
    assert.equal(res.code, 400, raw);
    assert.equal(f.calls.length, 0);
  }
});

test("checkout: a new subscription for a Free user; the answer has the public key id and no secret", async () => {
  const f = fakeFetch([{ status: 200, body: { id: NEW_SUB } }]);
  const res = fakeRes();
  await handleCheckout(authed('{"plan":"developer"}'), res, { env: ENV, supabase: fakeSupabase(), fetchImpl: f });
  assert.equal(res.code, 200);
  assert.deepEqual(res.body, {
    keyId: ENV.RAZORPAY_KEY_ID, mode: "test", subscriptionId: NEW_SUB, plan: "developer", label: "Developer",
    priceMonthlyUsd: 5.99, replaces: false, email: USER.email,
  });
  assert.equal(f.calls[0].body.notes.user_id, USER.id, "the user id is the signed-in session's, not the client's");
  const text = JSON.stringify(res.body);
  for (const secret of [ENV.RAZORPAY_KEY_SECRET, ENV.RAZORPAY_WEBHOOK_SECRET]) assert.ok(!text.includes(secret));
});

test("checkout: a body Vercel already parsed (req.body) is used, and an invalid-JSON getter is a 400", async () => {
  const f = fakeFetch();
  const req = fakeReq({ headers: { authorization: "Bearer good" } });
  req.body = { plan: "pro" };
  const res = fakeRes();
  await handleCheckout(req, res, { env: ENV, supabase: fakeSupabase(), fetchImpl: f });
  assert.equal(res.code, 200);
  assert.equal(f.calls[0].body.plan_id, ENV.RAZORPAY_PLAN_PRO);

  const bad = fakeReq({ headers: { authorization: "Bearer good" } });
  Object.defineProperty(bad, "body", { get() { throw new Error("Invalid JSON"); } });
  const res2 = fakeRes();
  await handleCheckout(bad, res2, { env: ENV, supabase: fakeSupabase(), fetchImpl: fakeFetch() });
  assert.equal(res2.code, 400);
});

test("checkout: a client-sent user id or price is ignored", async () => {
  const f = fakeFetch();
  const res = fakeRes();
  await handleCheckout(authed('{"plan":"pro","userId":"99999999-9999-4999-8999-999999999999","amount":1}'), res, { env: ENV, supabase: fakeSupabase(), fetchImpl: f });
  assert.equal(res.code, 200);
  assert.equal(f.calls[0].body.notes.user_id, USER.id);
  assert.equal(f.calls[0].body.plan_id, ENV.RAZORPAY_PLAN_PRO);
  assert.equal(f.calls[0].body.amount, undefined);
});

test("checkout: already on that plan -> 409; on the other paid plan -> a switch that names the old subscription", async () => {
  const f = fakeFetch();
  const res = fakeRes();
  await handleCheckout(authed('{"plan":"developer"}'), res, { env: ENV, supabase: fakeSupabase({ row: switchRow }), fetchImpl: f });
  assert.equal(res.code, 409);
  assert.equal(res.body.code, "already_on_plan");
  assert.equal(f.calls.length, 0);

  const f2 = fakeFetch([{ status: 200, body: { id: NEW_SUB } }]);
  const res2 = fakeRes();
  await handleCheckout(authed('{"plan":"pro"}'), res2, { env: ENV, supabase: fakeSupabase({ row: switchRow }), fetchImpl: f2 });
  assert.equal(res2.code, 200);
  assert.equal(res2.body.replaces, true);
  assert.equal(f2.calls[0].body.notes.replaces, OLD_SUB);
});

test("checkout: a canceled or expired row counts as Free, so it is a fresh subscription", async () => {
  const f = fakeFetch();
  const res = fakeRes();
  await handleCheckout(authed('{"plan":"developer"}'), res, { env: ENV, supabase: fakeSupabase({ row: { ...switchRow, status: "canceled" } }), fetchImpl: f });
  assert.equal(res.code, 200);
  assert.equal(res.body.replaces, false);
  assert.equal(f.calls[0].body.notes.replaces, undefined);
});

test("checkout: Razorpay failing is a 502 with a plain message", async () => {
  const f = fakeFetch([{ status: 500, body: { error: { description: "internal secret detail" } } }]);
  const res = fakeRes();
  await handleCheckout(authed('{"plan":"pro"}'), res, { env: ENV, supabase: fakeSupabase(), fetchImpl: f });
  assert.equal(res.code, 502);
  assert.ok(!JSON.stringify(res.body).includes("internal secret detail"));
});

// ---- cancel route ---------------------------------------------------------------------------------------------

test("cancel: signed-out, no paid plan, closed", async () => {
  const res = fakeRes();
  await handleCancel(fakeReq({ raw: "{}" }), res, { env: ENV, supabase: fakeSupabase() });
  assert.equal(res.code, 401);
  const res2 = fakeRes();
  await handleCancel(authed("{}"), res2, { env: ENV, supabase: fakeSupabase({ row: null }), fetchImpl: fakeFetch() });
  assert.equal(res2.code, 404);
  const res3 = fakeRes();
  await handleCancel(authed("{}"), res3, { env: ENV, supabase: fakeSupabase({ row: { ...switchRow, status: "canceled" } }), fetchImpl: fakeFetch() });
  assert.equal(res3.code, 404);
  const res4 = fakeRes();
  await handleCancel(authed("{}"), res4, { env: {}, supabase: fakeSupabase({ row: switchRow }) });
  assert.equal(res4.code, 503);
});

test("cancel: stops renewing at the end of the period and records the request; the plan itself is not touched", async () => {
  const end = "2027-01-19T00:00:00.000Z";
  const sb = fakeSupabase({ row: { ...switchRow, current_period_end: end } });
  const f = fakeFetch([{ status: 200, body: { id: OLD_SUB } }]);
  const res = fakeRes();
  await handleCancel(authed("{}"), res, { env: ENV, supabase: sb, fetchImpl: f });
  assert.equal(res.code, 200);
  assert.deepEqual(res.body, { ok: true, endsAt: end });
  assert.deepEqual(f.calls[0].body, { cancel_at_cycle_end: true });
  assert.equal(sb.calls.updates.length, 1);
  assert.deepEqual(Object.keys(sb.calls.updates[0]), ["cancel_requested_at"]);
  assert.equal(sb.calls.rpc.length, 0, "no entitlement change here");
});

test("cancel: asking twice does not call Razorpay again; a 400 is a 409; other errors are a 502", async () => {
  const f = fakeFetch();
  const res = fakeRes();
  await handleCancel(authed("{}"), res, { env: ENV, supabase: fakeSupabase({ row: { ...switchRow, cancel_requested_at: "2026-12-20T00:00:00Z" } }), fetchImpl: f });
  assert.equal(res.code, 200);
  assert.equal(res.body.alreadyRequested, true);
  assert.equal(f.calls.length, 0);

  const res2 = fakeRes();
  await handleCancel(authed("{}"), res2, { env: ENV, supabase: fakeSupabase({ row: switchRow }), fetchImpl: fakeFetch([{ status: 400, body: {} }]) });
  assert.equal(res2.code, 409);
  const res3 = fakeRes();
  await handleCancel(authed("{}"), res3, { env: ENV, supabase: fakeSupabase({ row: switchRow }), fetchImpl: fakeFetch([{ status: 503, body: {} }]) });
  assert.equal(res3.code, 502);
});

test("cancel: a Razorpay success is still a success if the display flag cannot be saved", async () => {
  const res = fakeRes();
  await handleCancel(authed("{}"), res, { env: ENV, supabase: fakeSupabase({ row: switchRow, updateError: { message: "db down" } }), fetchImpl: fakeFetch([{ status: 200, body: {} }]) });
  assert.equal(res.code, 200);
});

// ---- the routes are reachable through the existing scans route (no new Vercel function) ----------------------

test("api/scans/[scanId].js serves the three billing ids", async () => {
  const run = async (scanId, req) => {
    const res = fakeRes();
    await scansRoute(Object.assign(req, { query: { scanId } }), res);
    return res;
  };
  const prev = { ...process.env };
  Object.assign(process.env, ENV);
  try {
    const hook = await run("razorpay-webhook", fakeReq({ raw: "{}", headers: { "x-razorpay-signature": "0".repeat(64) } }));
    assert.equal(hook.code, 401, "reached the webhook handler (bad signature)");
    assert.equal((await run("checkout", fakeReq({ method: "GET" }))).code, 405);
    assert.equal((await run("cancel-plan", fakeReq({ method: "GET" }))).code, 405);
  } finally {
    for (const k of Object.keys(ENV)) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  }
});

test("readRawBody returns the exact bytes, including multi-byte text split across chunks, and enforces the limit", async () => {
  const bytes = Buffer.from('{"name":"zażółć","n":1}');
  assert.deepEqual(await readRawBody(Readable.from([bytes.subarray(0, 14), bytes.subarray(14)]), 1024), bytes);
  assert.deepEqual(await readRawBody(Readable.from([]), 1024), Buffer.alloc(0));
  await assert.rejects(readRawBody(Readable.from([Buffer.alloc(600), Buffer.alloc(600)]), 1000), { code: "too_large" });
});

test("vercel.json gives the scans route enough time for the webhook (it may end a replaced subscription first)", () => {
  const v = JSON.parse(readFileSync(new URL("../vercel.json", import.meta.url), "utf8"));
  assert.ok(v.functions["api/scans/[scanId].js"].maxDuration >= 15);
  assert.equal(v.functions["api/billing/[op].js"], undefined, "no separate billing function");
});

// ---- the plan endpoint's checkout state -----------------------------------------------------------------------

test("GET /api/scans/plan: checkout is false until Razorpay is fully configured, then true", async () => {
  const req = { method: "GET", headers: {} };
  const closed = fakeRes();
  await handlePlan(req, closed, { supabase: fakeSupabase(), env: { ...ENV, RAZORPAY_WEBHOOK_SECRET: "" } });
  assert.equal(closed.body.checkout, false);
  assert.equal(closed.body.subscription, null);
  const open = fakeRes();
  await handlePlan(req, open, { supabase: fakeSupabase(), env: ENV });
  assert.equal(open.body.checkout, true);
  const none = fakeRes();
  await handlePlan(req, none, { supabase: fakeSupabase(), env: {} });
  assert.equal(none.body.checkout, false);
});

test("GET /api/scans/plan: a paid user sees their subscription; Free and canceled users see none; no ids leak", async () => {
  const row = { plan: "pro", status: "active", current_period_end: "2027-01-19T00:00:00Z", cancel_requested_at: "2026-12-21T00:00:00Z", provider_subscription_id: OLD_SUB, provider: "razorpay" };
  const req = { method: "GET", headers: { authorization: "Bearer good" } };
  const res = fakeRes();
  await handlePlan(req, res, { supabase: fakeSupabase({ row }), env: ENV });
  assert.equal(res.body.plan, "pro");
  assert.deepEqual(res.body.subscription, { plan: "pro", status: "active", currentPeriodEnd: "2027-01-19T00:00:00Z", cancelRequestedAt: "2026-12-21T00:00:00Z" });
  assert.ok(!JSON.stringify(res.body).includes(OLD_SUB));
  const free = fakeRes();
  await handlePlan(req, free, { supabase: fakeSupabase({ row: null }), env: ENV });
  assert.equal(free.body.subscription, null);
  const canceled = fakeRes();
  await handlePlan(req, canceled, { supabase: fakeSupabase({ row: { ...row, status: "canceled" } }), env: ENV });
  assert.equal(canceled.body.plan, "free");
  assert.equal(canceled.body.subscription, null);
});
