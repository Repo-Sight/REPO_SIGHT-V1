// scripts/billing.test.mjs -- run with: npm run test:api
// Billing core (api/_lib/billing.js): event validation, the call into public.apply_billing_event, and
// the answers an adapter needs. The SQL itself (duplicate, stale, other_sub, no_user) is checked by a
// contract test below; it was also run against a real Postgres 16 when written.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { applyBillingEvent, validateBillingEvent } from "../api/_lib/billing.js";
import { effectivePlan } from "../api/_lib/plans.js";

const GOOD = {
  provider: "acme",
  eventId: "evt_001",
  type: "subscription.created",
  occurredAt: "2026-12-19T10:00:00Z",
  userId: "11111111-1111-4111-8111-111111111111",
  plan: "developer",
  status: "active",
  customerId: "cus_1",
  subscriptionId: "sub_1",
  currentPeriodEnd: "2027-01-19T10:00:00Z",
};

function fakeSupabase({ data = "applied", error = null, throws = false } = {}) {
  const calls = [];
  return {
    calls,
    async rpc(name, args) {
      calls.push([name, args]);
      if (throws) throw new Error("network down");
      return { data, error };
    },
  };
}

test("a good event is cleaned and passed to apply_billing_event", async () => {
  const sb = fakeSupabase();
  const r = await applyBillingEvent(sb, { ...GOOD, userId: GOOD.userId.toUpperCase() });
  assert.deepEqual(r, { ok: true, result: "applied" });
  assert.equal(sb.calls.length, 1);
  const [name, args] = sb.calls[0];
  assert.equal(name, "apply_billing_event");
  assert.equal(args.p_user_id, GOOD.userId, "user id is lowercased");
  assert.equal(args.p_occurred_at, "2026-12-19T10:00:00.000Z");
  assert.equal(args.p_period_end, "2027-01-19T10:00:00.000Z");
  assert.equal(args.p_plan, "developer");
  assert.equal(args.p_subscription_id, "sub_1");
});

test("optional fields may be missing: no customer id, no period end", async () => {
  const sb = fakeSupabase();
  const { customerId, currentPeriodEnd, ...rest } = GOOD;
  const r = await applyBillingEvent(sb, rest);
  assert.equal(r.ok, true);
  assert.equal(sb.calls[0][1].p_customer_id, null);
  assert.equal(sb.calls[0][1].p_period_end, null);
});

test("invalid events are refused before the database is touched", async () => {
  const cases = [
    [{ provider: "Acme Corp" }, "provider"],
    [{ provider: undefined }, "provider"],
    [{ eventId: "" }, "eventId"],
    [{ eventId: "x".repeat(201) }, "eventId"],
    [{ occurredAt: "yesterday" }, "occurredAt"],
    [{ userId: "not-a-uuid" }, "userId"],
    [{ userId: "someone@example.com" }, "userId"],
    [{ plan: "free" }, "plan"],
    [{ plan: "enterprise" }, "plan"],
    [{ status: "paused" }, "status"],
    [{ subscriptionId: undefined }, "subscriptionId"],
    [{ currentPeriodEnd: "soon" }, "currentPeriodEnd"],
    [{ customerId: 42 }, "customerId"],
  ];
  for (const [patch, field] of cases) {
    const sb = fakeSupabase();
    const r = await applyBillingEvent(sb, { ...GOOD, ...patch });
    assert.equal(r.ok, false, field);
    assert.equal(r.code, "invalid_event");
    assert.match(r.error, new RegExp(field));
    assert.equal(sb.calls.length, 0, `${field}: no database call`);
  }
  for (const junk of [null, undefined, "x", 5, []]) {
    assert.equal((await applyBillingEvent(fakeSupabase(), junk)).code, "invalid_event");
  }
});

test("every result the SQL can return passes through; anything else is a storage error", async () => {
  for (const result of ["applied", "duplicate", "stale", "other_sub", "no_user"]) {
    assert.deepEqual(await applyBillingEvent(fakeSupabase({ data: result }), GOOD), { ok: true, result });
  }
  assert.equal((await applyBillingEvent(fakeSupabase({ data: [ "applied" ] }), GOOD)).result, "applied", "array form");
  for (const data of [null, "", "maybe", 1, {}]) {
    const r = await applyBillingEvent(fakeSupabase({ data }), GOOD);
    assert.equal(r.ok, false);
    assert.equal(r.code, "storage_error");
  }
});

test("a database error or a thrown call is a storage_error (the provider should retry) and leaks nothing", async () => {
  for (const sb of [fakeSupabase({ data: null, error: { message: "relation does not exist", code: "42P01" } }), fakeSupabase({ throws: true })]) {
    const r = await applyBillingEvent(sb, GOOD);
    assert.deepEqual(r, { ok: false, code: "storage_error", error: "Could not record the billing event." });
  }
});

test("validateBillingEvent never copies unknown fields (no secrets or raw payload pass through)", () => {
  const v = validateBillingEvent({ ...GOOD, rawBody: "{...}", signature: "abc", cardLast4: "4242" });
  assert.equal(v.ok, true);
  assert.deepEqual(Object.keys(v.event).sort(), [
    "currentPeriodEnd", "customerId", "eventId", "occurredAt", "plan", "provider", "status", "subscriptionId", "type", "userId",
  ]);
});

test("the plan an applied event creates is what effectivePlan reads", () => {
  const now = Date.parse("2026-12-19T12:00:00Z");
  const row = (status, end) => ({ plan: "pro", status, current_period_end: end });
  assert.equal(effectivePlan(row("active", "2027-01-19T00:00:00Z"), now), "pro");
  assert.equal(effectivePlan(row("canceled", "2027-01-19T00:00:00Z"), now), "free");
});

test("SQL contract: the migration returns exactly the results the JS accepts, and only service_role may run it", () => {
  const sql = readFileSync(new URL("../supabase/migrations/20261219_billing_core.sql", import.meta.url), "utf8");
  const returned = [...sql.matchAll(/return '([a-z_]+)'/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(returned)].sort(), ["applied", "duplicate", "no_user", "other_sub", "stale"]);
  assert.match(sql, /revoke all on function public\.apply_billing_event[\s\S]*from public, anon, authenticated/);
  assert.match(sql, /grant execute on function public\.apply_billing_event[\s\S]*to service_role/);
  assert.match(sql, /security definer/);
  assert.match(sql, /set search_path = public/);
});
