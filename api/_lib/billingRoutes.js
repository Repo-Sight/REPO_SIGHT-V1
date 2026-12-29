// api/_lib/billingRoutes.js
//
// The three billing endpoints (V3 plan, section 10), all served from api/scans/[scanId].js like watch and
// baseline, because the static site counts toward Vercel Hobby's 12 functions and 11 are in use:
//   POST /api/scans/razorpay-webhook  Razorpay -> us. Signed, retried by Razorpay, at-least-once, any order.
//   POST /api/scans/checkout          signed-in user -> a Razorpay subscription to authorise in Checkout.
//   POST /api/scans/cancel-plan       signed-in user -> stop renewing; the plan stays to the end of the paid period.
//
// The webhook signature is over the exact bytes Razorpay sent, so the webhook reads the raw request stream and never
// touches req.body. Vercel's Node runtime reads the body once up front and replays it to "data" and "end" listeners,
// so an event-based read gets the original bytes; re-serialising a parsed body would not.
//
// Plain imported module, not a route (no default export, so Vercel does not count it as a function).
import { getSupabase, getUserFromRequest } from "./supabase.js";
import { applyBillingEvent } from "./billing.js";
import { PLANS, effectivePlan } from "./plans.js";
import {
  SUBSCRIPTION_ID_RE,
  cancelSubscription,
  createOrder,
  createSubscription,
  mapOrderEvent,
  mapSubscriptionEvent,
  razorpayConfig,
  verifyWebhookSignature,
} from "./razorpay.js";

const WEBHOOK_BODY_LIMIT = 512 * 1024;
const JSON_BODY_LIMIT = 4 * 1024;

const header = (req, name) => {
  const v = req.headers?.[name];
  return Array.isArray(v) ? v[0] : v;
};

/**
- The exact bytes of the request body, read with "data"/"end" events (what Vercel's runtime replays and what the
- documented raw-body approach uses). Never touches req.body. Rejects {code:"too_large"} past the limit.
 */
export function readRawBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let finished = false;
    const fail = (err) => {
      if (finished) return;
      finished = true;
      reject(err);
    };
    req.on("data", (chunk) => {
      if (finished) return;
      const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += b.length;
      if (size > limit) {
        const e = new Error("body too large");
        e.code = "too_large";
        fail(e);
        return;
      }
      chunks.push(b);
    });
    req.on("end", () => {
      if (finished) return;
      finished = true;
      resolve(Buffer.concat(chunks));
    });
    req.on("error", fail);
  });
}

/** A small JSON object body: Vercel's parsed req.body when there is one, else the raw bytes. Throws on bad JSON. */
async function readJson(req) {
  let given;
  try {
    given = req.body; // Vercel parses application/json lazily and throws on invalid JSON
  } catch {
    throw new Error("Invalid JSON");
  }
  if (given && typeof given === "object" && !Buffer.isBuffer(given)) return Array.isArray(given) ? {} : given;
  const raw = typeof given === "string" ? Buffer.from(given) : Buffer.isBuffer(given) ? given : await readRawBody(req, JSON_BODY_LIMIT);
  if (raw.length === 0) return {};
  if (raw.length > JSON_BODY_LIMIT) throw new Error("too large");
  const v = JSON.parse(raw.toString("utf8"));
  return v && typeof v === "object" && !Array.isArray(v) ? v : {};
}

const PLAN_COLUMNS = "plan, status, current_period_end, provider, provider_subscription_id, cancel_requested_at";

async function loadPlanRow(supabase, userId) {
  const { data, error } = await supabase.from("user_plans").select(PLAN_COLUMNS).eq("user_id", userId).maybeSingle();
  if (error) throw error;
  return data ?? null;
}

// ---- POST /api/scans/razorpay-webhook --------------------------------------------------------------------------------

export async function handleWebhook(req, res, deps = {}) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    res.status(405).json({ error: "Method not allowed. Use POST." });
    return;
  }
  const cfg = razorpayConfig(deps.env ?? process.env);
  if (!cfg.webhookReady) {
    res.status(503).json({ error: "Billing is not configured." });
    return;
  }

  let raw;
  try {
    raw = await readRawBody(req, WEBHOOK_BODY_LIMIT);
  } catch (err) {
    if (err?.code === "too_large") return void res.status(413).json({ error: "Body too large." });
    console.error("billing webhook: could not read the body:", err?.message ?? "unknown");
    return void res.status(500).json({ error: "Could not read the request." });
  }

  if (raw.length === 0) {
    console.error("billing webhook: empty body (was it consumed before the handler ran?)");
    return void res.status(400).json({ error: "Empty body." });
  }

  // Nothing below runs, and nothing is parsed, until the signature over the raw bytes checks out.
  if (!verifyWebhookSignature(raw, header(req, "x-razorpay-signature"), cfg.webhookSecret)) {
    res.status(401).json({ error: "Invalid signature." });
    return;
  }

  let body;
  try {
    body = JSON.parse(raw.toString("utf8"));
  } catch {
    // Signed but not JSON: retrying cannot help.
    console.error("billing webhook: signed body is not JSON");
    return void res.status(200).json({ ok: true, ignored: "not_json" });
  }

  const eventId = header(req, "x-razorpay-event-id");
  const mapped =
    body?.event === "order.paid"
      ? mapOrderEvent(body, eventId, { developer: PLANS.developer.priceMonthlyInr, pro: PLANS.pro.priceMonthlyInr })
      : mapSubscriptionEvent(body, eventId, cfg);
  if (mapped.kind === "ignore") return void res.status(200).json({ ok: true, ignored: mapped.reason });
  if (mapped.kind === "invalid") {
    // A 4xx makes Razorpay retry for a day and then switch the webhook off, so answer 200 and make noise instead.
    console.error("billing webhook: event not readable:", mapped.reason);
    return void res.status(200).json({ ok: true, ignored: "invalid" });
  }

  try {
    const supabase = deps.supabase ?? getSupabase();

    // A plan switch buys a NEW subscription. Once the new one is active, end the old one NOW, before the
    // new one is recorded: if this fails the event is retried, and a retry repeats it harmlessly.
    if (mapped.replaces && mapped.event.status === "active") {
      const row = await loadPlanRow(supabase, mapped.event.userId);
      if (
        row &&
        row.provider === "razorpay" &&
        row.provider_subscription_id === mapped.replaces &&
        mapped.replaces !== mapped.event.subscriptionId
      ) {
        try {
          await cancelSubscription(cfg, mapped.replaces, false, deps.fetchImpl ?? fetch);
        } catch (err) {
          // 400 = Razorpay says it can no longer be cancelled (already cancelled or ended): the goal is met.
          if (err?.status !== 400) {
            console.error("billing webhook: could not cancel the replaced subscription:", err?.message ?? "unknown");
            return void res.status(500).json({ error: "Could not finish the plan switch." });
          }
        }
      }
    }

    const r = await applyBillingEvent(supabase, mapped.event);
    if (!r.ok) {
      if (r.code === "invalid_event") {
        console.error("billing webhook: event rejected by the billing core:", r.error);
        return void res.status(200).json({ ok: true, ignored: "invalid" });
      }
      return void res.status(500).json({ error: "Could not record the billing event." });
    }
    res.status(200).json({ ok: true, result: r.result });
  } catch (err) {
    console.error("billing webhook failed:", err?.message ?? err?.code ?? "unknown");
    res.status(500).json({ error: "Could not record the billing event." });
  }
}

// ---- POST /api/scans/checkout -------------------------------------------------------------------------------

export async function handleCheckout(req, res, deps = {}) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    res.status(405).json({ error: "Method not allowed. Use POST." });
    return;
  }
  const cfg = razorpayConfig(deps.env ?? process.env);
  if (!cfg.enabled) {
    res.status(503).json({ error: "Paid plans are not open yet.", code: "billing_closed" });
    return;
  }
  try {
    const supabase = deps.supabase ?? getSupabase();
    const user = await getUserFromRequest(req, supabase);
    if (!user) return void res.status(401).json({ error: "Sign in to subscribe.", code: "auth_required" });

    let body;
    try {
      body = await readJson(req);
    } catch {
      return void res.status(400).json({ error: "Invalid request." });
    }
    const plan = body.plan;
    if (plan !== "developer" && plan !== "pro") return void res.status(400).json({ error: "Choose the Developer or Pro plan." });

    const row = await loadPlanRow(supabase, user.id);
    const current = effectivePlan(row);
    if (current === plan) {
      return void res.status(409).json({ error: `You are already on the ${PLANS[plan].label} plan.`, code: "already_on_plan" });
    }
    // Paid plan -> other paid plan: the old subscription is ended when the new one becomes active.
    const replaces =
      current !== "free" && row?.provider === "razorpay" && typeof row.provider_subscription_id === "string"
        ? row.provider_subscription_id
        : null;

    if (cfg.oneTime) {
      // An auto-renewing subscription would keep charging beside a one-time purchase.
      if (replaces && SUBSCRIPTION_ID_RE.test(replaces) && !row.cancel_requested_at) {
        return void res.status(409).json({ error: "Cancel your current plan under My scans first.", code: "cancel_first" });
      }
      let order;
      try {
        const priceInr = PLANS[plan].priceMonthlyInr;
        order = await createOrder(cfg, { plan, userId: user.id, priceInr }, deps.fetchImpl ?? fetch);
      } catch (err) {
        console.error("checkout: order not created:", err?.message ?? "unknown", err?.description ?? "");
        return void res.status(502).json({ error: "Could not start checkout. Please try again in a moment." });
      }
      return void res.status(200).json({
        keyId: cfg.keyId,
        mode: cfg.mode,
        orderId: order.id,
        plan,
        label: PLANS[plan].label,
        priceMonthlyInr: PLANS[plan].priceMonthlyInr,
        email: user.email ?? null,
      });
    }

    let sub;
    try {
      sub = await createSubscription(cfg, { plan, userId: user.id, replaces }, deps.fetchImpl ?? fetch);
    } catch (err) {
      console.error("checkout: subscription not created:", err?.message ?? "unknown", err?.description ?? "");
      return void res.status(502).json({ error: "Could not start checkout. Please try again in a moment." });
    }
    res.status(200).json({
      keyId: cfg.keyId,
      mode: cfg.mode,
      subscriptionId: sub.id,
      plan,
      label: PLANS[plan].label,
      priceMonthlyInr: PLANS[plan].priceMonthlyInr,
      replaces: Boolean(replaces),
      email: user.email ?? null,
    });
  } catch (err) {
    console.error("checkout failed:", err?.message ?? err?.code ?? "unknown");
    res.status(500).json({ error: "Could not start checkout. Please try again." });
  }
}

// ---- POST /api/scans/cancel-plan ---------------------------------------------------------------------------------

export async function handleCancel(req, res, deps = {}) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    res.status(405).json({ error: "Method not allowed. Use POST." });
    return;
  }
  const cfg = razorpayConfig(deps.env ?? process.env);
  if (!cfg.checkoutReady) {
    res.status(503).json({ error: "Billing is not available right now." });
    return;
  }
  try {
    const supabase = deps.supabase ?? getSupabase();
    const user = await getUserFromRequest(req, supabase);
    if (!user) return void res.status(401).json({ error: "Sign in to manage your plan.", code: "auth_required" });

    const row = await loadPlanRow(supabase, user.id);
    if (!row || effectivePlan(row) === "free" || row.provider !== "razorpay" || !SUBSCRIPTION_ID_RE.test(row.provider_subscription_id ?? "")) {
      return void res.status(404).json({ error: "You have no paid plan to cancel.", code: "no_subscription" });
    }
    if (row.cancel_requested_at) {
      return void res.status(200).json({ ok: true, alreadyRequested: true, endsAt: row.current_period_end ?? null });
    }

    try {
      await cancelSubscription(cfg, row.provider_subscription_id, true, deps.fetchImpl ?? fetch);
    } catch (err) {
      if (err?.status === 400) {
        return void res.status(409).json({ error: "This subscription has already ended or cannot be cancelled.", code: "not_cancellable" });
      }
      console.error("cancel: Razorpay call failed:", err?.message ?? "unknown", err?.description ?? "");
      return void res.status(502).json({ error: "Could not cancel right now. Please try again in a moment." });
    }

    // Display state only: the plan itself still changes only when a verified billing event is applied.
    const { error } = await supabase
      .from("user_plans")
      .update({ cancel_requested_at: new Date().toISOString() })
      .eq("user_id", user.id)
      .eq("provider_subscription_id", row.provider_subscription_id);
    if (error) console.error("cancel: could not record the request:", error.message ?? error.code ?? "unknown");

    res.status(200).json({ ok: true, endsAt: row.current_period_end ?? null });
  } catch (err) {
    console.error("cancel failed:", err?.message ?? err?.code ?? "unknown");
    res.status(500).json({ error: "Could not cancel right now. Please try again." });
  }
}
