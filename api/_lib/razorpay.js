// api/_lib/razorpay.js
//
// Razorpay adapter (V3 plan, section 10): everything that is specific to Razorpay and nothing else.
// The provider-neutral part (idempotency, ordering, plan switches) is api/_lib/billing.js.
//
// Razorpay is a payment gateway, NOT a merchant of record: REPO-SIGHT is the seller, so tax and
// invoicing duties stay with the seller (see docs/plans.md).
//
// Plain imported module, not a route (no default export, so Vercel does not count it as a function).
//
// Environment (all must be set, or checkout stays closed and the pricing page keeps counting interest):
//   RAZORPAY_KEY_ID           rzp_test_... or rzp_live_... (public: it is sent to the browser for Checkout)
//   RAZORPAY_KEY_SECRET       server only
//   RAZORPAY_WEBHOOK_SECRET   server only; the secret typed into the Razorpay webhook form
//   RAZORPAY_PLAN_DEVELOPER   plan_...  the ₹199 monthly plan (INR) created in the Razorpay Dashboard
//   RAZORPAY_PLAN_PRO         plan_...  the ₹499 monthly plan (INR)
//   RAZORPAY_TOTAL_COUNT      optional, billing cycles per subscription, 1 to 120 (default 120 = 10 years)
//
// What is NOT trusted: the response Checkout hands to the browser. A plan changes only when a signed
// webhook is applied (api/_lib/billing.js).
import { createHmac, timingSafeEqual } from "node:crypto";

const API_BASE = "https://api.razorpay.com/v1";
const KEY_ID_RE = /^rzp_(test|live)_[A-Za-z0-9]{6,40}$/;
const PLAN_ID_RE = /^plan_[A-Za-z0-9]{6,40}$/;
export const SUBSCRIPTION_ID_RE = /^sub_[A-Za-z0-9]{6,40}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const nonEmpty = (v) => (typeof v === "string" && v.trim().length > 0 ? v.trim() : null);

/** Reads and validates the Razorpay environment. Never throws; a missing piece just closes checkout. */
export function razorpayConfig(env = process.env) {
  const keyId = KEY_ID_RE.test(env.RAZORPAY_KEY_ID ?? "") ? env.RAZORPAY_KEY_ID : null;
  const keySecret = nonEmpty(env.RAZORPAY_KEY_SECRET);
  const webhookSecret = nonEmpty(env.RAZORPAY_WEBHOOK_SECRET);
  let developer = PLAN_ID_RE.test(env.RAZORPAY_PLAN_DEVELOPER ?? "") ? env.RAZORPAY_PLAN_DEVELOPER : null;
  const pro = PLAN_ID_RE.test(env.RAZORPAY_PLAN_PRO ?? "") ? env.RAZORPAY_PLAN_PRO : null;
  if (developer && developer === pro) developer = null; // the same id twice would sell Pro for the Developer price

  const asked = Number.parseInt(env.RAZORPAY_TOTAL_COUNT ?? "", 10);
  const totalCount = Number.isInteger(asked) && asked >= 1 && asked <= 120 ? asked : 120;

  const checkoutReady = Boolean(keyId && keySecret && developer && pro);
  const webhookReady = Boolean(webhookSecret && developer && pro);
  return {
    keyId,
    keySecret,
    webhookSecret,
    planIds: { developer, pro },
    totalCount,
    checkoutReady,
    webhookReady,
    // Checkout opens only when the webhook can also be verified: a customer who pays must always get the plan.
    enabled: checkoutReady && webhookReady,
    // RAZORPAY_ONE_TIME=1 sells 30 days as a single order: no mandate, no auto-renewal.
    oneTime: env.RAZORPAY_ONE_TIME === "1",
    mode: keyId ? (keyId.startsWith("rzp_live_") ? "live" : "test") : null,
  };
}

/** Razorpay plan id -> "developer" | "pro" | null. */
export function planForRazorpayPlanId(cfg, razorpayPlanId) {
  if (typeof razorpayPlanId !== "string") return null;
  if (cfg.planIds.developer && razorpayPlanId === cfg.planIds.developer) return "developer";
  if (cfg.planIds.pro && razorpayPlanId === cfg.planIds.pro) return "pro";
  return null;
}

/** X-Razorpay-Signature: hex HMAC-SHA256 of the RAW request body with the webhook secret. */
export function verifyWebhookSignature(rawBody, signature, secret) {
  if (!secret || typeof signature !== "string" || !/^[0-9a-f]{64}$/i.test(signature)) return false;
  if (!Buffer.isBuffer(rawBody) && typeof rawBody !== "string") return false;
  const expected = createHmac("sha256", secret).update(rawBody).digest();
  const given = Buffer.from(signature, "hex");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

// Razorpay subscription event -> our status. Events not listed (created, authenticated, ...) change nothing:
// nothing has been paid yet.
const EVENT_STATUS = {
  "subscription.activated": "active",
  "subscription.charged": "active",
  "subscription.resumed": "active",
  "subscription.pending": "past_due", // a charge failed; Razorpay retries the card, the plan is kept meanwhile
  "subscription.halted": "expired", // all retries failed
  "subscription.cancelled": "canceled",
  "subscription.completed": "expired",
  "subscription.paused": "expired",
};
// subscription.updated carries the new state in the entity itself.
const ENTITY_STATUS = {
  active: "active",
  pending: "past_due",
  halted: "expired",
  cancelled: "canceled",
  completed: "expired",
  paused: "expired",
};

/**
- One verified, parsed webhook body -> what to do with it.
-   { kind: "ignore",  reason }   answer 200, nothing to apply
-   { kind: "invalid", reason }   our mapping cannot read it: log, answer 200 (a 4xx would make Razorpay retry for a day)
-   { kind: "event",   event, replaces }   event is for applyBillingEvent(); replaces is an old subscription id to cancel first
- The user id comes from `notes.user_id`, which only our own checkout call sets (never from an email address).
 */
export function mapSubscriptionEvent(body, eventId, cfg) {
  const name = typeof body?.event === "string" ? body.event : "";
  if (!name.startsWith("subscription.")) return { kind: "ignore", reason: "not_a_subscription_event" };
  const entity = body?.payload?.subscription?.entity;
  if (!entity || typeof entity !== "object") return { kind: "invalid", reason: "missing subscription entity" };

  const status = name === "subscription.updated" ? (ENTITY_STATUS[entity.status] ?? null) : (EVENT_STATUS[name] ?? null);
  if (!status) return { kind: "ignore", reason: "event_not_used" };

  const notes = entity.notes && typeof entity.notes === "object" && !Array.isArray(entity.notes) ? entity.notes : {};
  const userId = notes.user_id;
  if (typeof userId !== "string" || !UUID_RE.test(userId)) return { kind: "ignore", reason: "no_user_id" };
  const plan = planForRazorpayPlanId(cfg, entity.plan_id);
  if (!plan) return { kind: "ignore", reason: "unknown_plan" };

  if (typeof eventId !== "string" || eventId.length === 0 || eventId.length > 200) return { kind: "invalid", reason: "missing event id" };
  const createdAt = Number(body.created_at);
  if (!Number.isFinite(createdAt) || createdAt <= 0) return { kind: "invalid", reason: "missing created_at" };
  if (typeof entity.id !== "string" || !SUBSCRIPTION_ID_RE.test(entity.id)) return { kind: "invalid", reason: "bad subscription id" };

  const end = Number(entity.current_end);
  const replaces = typeof notes.replaces === "string" && SUBSCRIPTION_ID_RE.test(notes.replaces) ? notes.replaces : null;
  return {
    kind: "event",
    replaces,
    event: {
      provider: "razorpay",
      eventId,
      type: name,
      occurredAt: new Date(createdAt * 1000).toISOString(),
      userId: userId.toLowerCase(),
      plan,
      status,
      customerId: typeof entity.customer_id === "string" && entity.customer_id ? entity.customer_id : null,
      subscriptionId: entity.id,
      currentPeriodEnd: Number.isFinite(end) && end > 0 ? new Date(end * 1000).toISOString() : null,
    },
  };
}

// ---- REST calls (Basic auth with the key pair) ---------------------------------------------------------------

async function call(cfg, method, path, body, fetchImpl) {
  const auth = Buffer.from(`${cfg.keyId}:${cfg.keySecret}`).toString("base64");
  const res = await fetchImpl(`${API_BASE}${path}`, {
    method,
    headers: { Authorization: `Basic ${auth}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(8000),
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok) {
    const err = new Error(`Razorpay ${method} ${path.replace(/sub_[A-Za-z0-9]+/, "sub_...")} failed with ${res.status}`);
    err.status = res.status;
    err.description = typeof data?.error?.description === "string" ? data.error.description.slice(0, 200) : null;
    throw err;
  }
  return data;
}

/** Creates the subscription the customer then authorises in Checkout. notes are readable by us only. */
export async function createSubscription(cfg, { plan, userId, replaces = null }, fetchImpl = fetch) {
  const planId = cfg.planIds[plan];
  if (!planId) throw new Error("unknown plan");
  const notes = { user_id: userId, plan };
  if (replaces) notes.replaces = replaces;
  const data = await call(
    cfg,
    "POST",
    "/subscriptions",
    { plan_id: planId, total_count: cfg.totalCount, quantity: 1, customer_notify: 1, notes },
    fetchImpl,
  );
  if (typeof data?.id !== "string" || !SUBSCRIPTION_ID_RE.test(data.id)) throw new Error("Razorpay returned no subscription id");
  return data;
}

/** atCycleEnd true: stop renewing but keep the plan to the end of the paid period. false: end it now. */
export async function cancelSubscription(cfg, subscriptionId, atCycleEnd, fetchImpl = fetch) {
  if (!SUBSCRIPTION_ID_RE.test(subscriptionId)) throw new Error("bad subscription id");
  return call(cfg, "POST", `/subscriptions/${subscriptionId}/cancel`, { cancel_at_cycle_end: Boolean(atCycleEnd) }, fetchImpl);
}

// ---- One-time purchases (RAZORPAY_ONE_TIME=1) ------------------------------------------------------------------------

export const ORDER_ID_RE = /^order_[A-Za-z0-9]{6,40}$/;
export const ONE_TIME_DAYS = 30;

export async function createOrder(cfg, { plan, userId, priceInr }, fetchImpl = fetch) {
  const notes = { user_id: userId, plan, one_time: "1" };
  const data = await call(cfg, "POST", "/orders", { amount: priceInr * 100, currency: "INR", notes }, fetchImpl);
  if (typeof data?.id !== "string" || !ORDER_ID_RE.test(data.id)) throw new Error("Razorpay returned no order id");
  return data;
}

/** `order.paid` for an order made by createOrder: 30 days of the plan from the event time. */
export function mapOrderEvent(body, eventId, prices) {
  const order = body?.payload?.order?.entity;
  const notes = order?.notes;
  if (notes?.one_time !== "1") return { kind: "ignore", reason: "not_a_one_time_order" };
  if (typeof notes.user_id !== "string" || !UUID_RE.test(notes.user_id)) return { kind: "ignore", reason: "no_user_id" };
  const price = notes.plan === "developer" || notes.plan === "pro" ? prices[notes.plan] : null;
  if (!price) return { kind: "ignore", reason: "unknown_plan" };
  if (order.currency !== "INR" || !(Number(order.amount_paid) >= price * 100)) return { kind: "invalid", reason: "amount mismatch" };
  if (typeof eventId !== "string" || eventId.length === 0 || eventId.length > 200) return { kind: "invalid", reason: "missing event id" };
  const createdAt = Number(body.created_at);
  if (!Number.isFinite(createdAt) || createdAt <= 0) return { kind: "invalid", reason: "missing created_at" };
  if (typeof order.id !== "string" || !ORDER_ID_RE.test(order.id)) return { kind: "invalid", reason: "bad order id" };
  return {
    kind: "event",
    replaces: null,
    event: {
      provider: "razorpay",
      eventId,
      type: "order.paid",
      occurredAt: new Date(createdAt * 1000).toISOString(),
      userId: notes.user_id.toLowerCase(),
      plan: notes.plan,
      status: "active",
      customerId: null,
      subscriptionId: order.id,
      currentPeriodEnd: new Date((createdAt + ONE_TIME_DAYS * 86400) * 1000).toISOString(),
    },
  };
}
