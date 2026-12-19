// api/_lib/billing.js
//
// Billing core (V3 plan, section 10): the provider-neutral half of paid plans.
//
// The billing provider is not chosen yet. When it is, its webhook handler does ONLY the provider-specific
// work: verify the signature on the raw body, map the provider's event and product ids to the shape below,
// and call applyBillingEvent(). Everything else (retries, out-of-order events, plan switches) is handled here
// and in public.apply_billing_event (supabase/migrations/20261219_billing_core.sql), in one transaction.
//
// Plain imported module, not a route (no default export, so Vercel does not count it as a function).
//
// Normalized event (what an adapter must produce):
//   {
//     provider:       "paddle" | "lemonsqueezy" | ...   short lowercase id of the provider
//     eventId:        string      the provider's unique id for THIS webhook event (idempotency key)
//     type:           string      the provider's event name, kept only for the log
//     occurredAt:     ISO string  when the provider says the event happened (orders out-of-order events)
//     userId:         uuid        the REPO-SIGHT account; set at checkout as custom data, never taken from an email
//     plan:           "developer" | "pro"
//     status:         "active" | "trialing" | "past_due" | "canceled" | "expired"
//     customerId?:    string
//     subscriptionId: string
//     currentPeriodEnd?: ISO string | null   end of the paid period
//   }
//
// Results of applyBillingEvent():
//   { ok: true,  result: "applied" | "duplicate" | "stale" | "other_sub" | "no_user" }
//   { ok: false, code: "invalid_event", error }   the adapter's mapping is wrong: answer 400, do not retry
//   { ok: false, code: "storage_error", error }   nothing was written: answer 500 so the provider retries
//
// "duplicate", "stale", "other_sub" and "no_user" are all success as far as the provider is concerned:
// answer 200 so it stops retrying. "no_user" is logged here: it means a payment arrived for an unknown account.

const PAID_PLANS = new Set(["developer", "pro"]);
const STATUSES = new Set(["active", "trialing", "past_due", "canceled", "expired"]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PROVIDER_RE = /^[a-z][a-z0-9_-]{1,31}$/;

const str = (v, max = 200) => (typeof v === "string" && v.length > 0 && v.length <= max ? v : null);

function isoDate(v) {
  if (typeof v !== "string") return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

/** Checks and cleans an adapter's event. Returns { ok: true, event } or { ok: false, error } (no secrets in the text). */
export function validateBillingEvent(input) {
  const e = input && typeof input === "object" ? input : {};
  const bad = (field) => ({ ok: false, error: `Invalid billing event: ${field}.` });

  const provider = typeof e.provider === "string" && PROVIDER_RE.test(e.provider) ? e.provider : null;
  if (!provider) return bad("provider");
  const eventId = str(e.eventId);
  if (!eventId) return bad("eventId");
  const type = str(e.type, 100) ?? "unknown";
  const occurredAt = isoDate(e.occurredAt);
  if (!occurredAt) return bad("occurredAt");
  const userId = typeof e.userId === "string" && UUID_RE.test(e.userId) ? e.userId.toLowerCase() : null;
  if (!userId) return bad("userId");
  if (!PAID_PLANS.has(e.plan)) return bad("plan");
  if (!STATUSES.has(e.status)) return bad("status");
  const subscriptionId = str(e.subscriptionId);
  if (!subscriptionId) return bad("subscriptionId");

  let currentPeriodEnd = null;
  if (e.currentPeriodEnd !== undefined && e.currentPeriodEnd !== null) {
    currentPeriodEnd = isoDate(e.currentPeriodEnd);
    if (!currentPeriodEnd) return bad("currentPeriodEnd");
  }
  const customerId = e.customerId === undefined || e.customerId === null ? null : str(e.customerId);
  if (e.customerId !== undefined && e.customerId !== null && !customerId) return bad("customerId");

  return {
    ok: true,
    event: { provider, eventId, type, occurredAt, userId, plan: e.plan, status: e.status, customerId, subscriptionId, currentPeriodEnd },
  };
}

const RESULTS = new Set(["applied", "duplicate", "stale", "other_sub", "no_user"]);

/** Validates, then applies one normalized event atomically. Never throws. */
export async function applyBillingEvent(supabase, input) {
  const v = validateBillingEvent(input);
  if (!v.ok) return { ok: false, code: "invalid_event", error: v.error };
  const ev = v.event;
  try {
    const { data, error } = await supabase.rpc("apply_billing_event", {
      p_provider: ev.provider,
      p_event_id: ev.eventId,
      p_type: ev.type,
      p_occurred_at: ev.occurredAt,
      p_user_id: ev.userId,
      p_plan: ev.plan,
      p_status: ev.status,
      p_customer_id: ev.customerId,
      p_subscription_id: ev.subscriptionId,
      p_period_end: ev.currentPeriodEnd,
    });
    if (error) throw error;
    const result = Array.isArray(data) ? data[0] : data;
    if (typeof result !== "string" || !RESULTS.has(result)) throw new Error("unexpected apply_billing_event result");
    if (result === "no_user") console.error("billing event for an unknown account:", ev.provider, ev.eventId);
    return { ok: true, result };
  } catch (err) {
    console.error("billing event not applied:", err?.message ?? err?.code ?? "unknown");
    return { ok: false, code: "storage_error", error: "Could not record the billing event." };
  }
}
