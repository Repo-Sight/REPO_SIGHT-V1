// api/_lib/plans.js
//
// Paid plans (V3 plan, section 10): the one place that says what each plan gets, who is on which
// plan, and how many scans and AI explanations a visitor has left today.
//
// Plain imported module, not a route (no default export, so Vercel does not count it as a function).
// GET /api/scans/plan is served from api/scans/[scanId].js, like watch and baseline, because Vercel
// Hobby allows 12 functions per deployment and 11 are in use.
//
// Rules:
//   * Every metric is free on public repositories. Scanning a PRIVATE repository is a paid feature
//     (admitPrivateRepo below). Otherwise plans change only HOW MUCH: scans per day, AI
//     explanations per day, full reports kept, watched repositories.
//   * The private-repo gate is on only while checkout is open, so nobody is refused something they
//     cannot buy. PRIVATE_GATE=0 keeps it off (use it in Production during a notice period).
//   * Monthly billing only. There is no annual price anywhere.
//   * DAILY_LIMITS=0 in the environment turns the daily limits off (plans still decide history and watches).
//     Use it in Production until checkout is live, and as an emergency off switch.
//   * The meter fails OPEN: if the usage table is missing or Supabase hiccups, the request is
//     allowed and the problem is logged. A broken meter must never take scanning down.
//   * A signed-out visitor is metered by a salted hash of the IP address. The address itself is
//     never stored.
//   * Entitlements come from the user_plans table, which only verified billing webhooks write.
import { createHash } from "node:crypto";
import { getSupabase, getUserFromRequest } from "./supabase.js";
import { razorpayConfig } from "./razorpay.js";

export const PLAN_ORDER = ["free", "developer", "pro"];

export const PLANS = {
  // Not a plan anyone buys: the limits for a visitor who is not signed in.
  anonymous: { label: "Signed out", priceMonthlyInr: 0, scansPerDay: 1, explainsPerDay: 0, fullReportsKept: 0, watches: 0, privateRepos: 0 },
  free:      { label: "Free",      priceMonthlyInr: 0,     scansPerDay: 1,  explainsPerDay: 5,  fullReportsKept: 5,  watches: 1,  privateRepos: 0 },
  developer: { label: "Developer", priceMonthlyInr: 199,   scansPerDay: 5,  explainsPerDay: 15, fullReportsKept: 25, watches: 5,  privateRepos: 5 },
  pro:       { label: "Pro",       priceMonthlyInr: 499,  scansPerDay: 25, explainsPerDay: 50, fullReportsKept: 25, watches: 15, privateRepos: 25 },
};

// A subscription in one of these states still gets its plan. past_due is the billing provider
// retrying the card: the customer keeps the plan meanwhile.
const ENTITLED_STATUSES = new Set(["active", "trialing", "past_due"]);
// After the paid period ends, keep the plan this long in case the renewal webhook is late.
const GRACE_MS = 3 * 24 * 60 * 60 * 1000;

/** Row of user_plans (or null) -> "free" | "developer" | "pro". Anything unexpected means free. */
export function effectivePlan(row, now = Date.now()) {
  if (!row || !PLAN_ORDER.includes(row.plan)) return "free";
  if (!ENTITLED_STATUSES.has(row.status)) return "free";
  if (row.current_period_end) {
    const end = Date.parse(row.current_period_end);
    if (Number.isFinite(end) && end + GRACE_MS < now) return "free";
  }
  return row.plan;
}

/** The plan a signed-in user is on. Falls back to free (and logs) if the table cannot be read. */
export async function getPlanForUser(supabase, userId) {
  try {
    const { data, error } = await supabase
      .from("user_plans")
      .select("plan, status, current_period_end")
      .eq("user_id", userId)
      .maybeSingle();
    if (error) throw error;
    return effectivePlan(data);
  } catch (err) {
    console.error("plan lookup failed, treating as free:", err?.message ?? err?.code ?? "unknown");
    return "free";
  }
}

/** Next plan up, for the upgrade hint. null when there is nothing above. */
export function nextPlan(name) {
  if (name === "anonymous") return "developer";
  const i = PLAN_ORDER.indexOf(name);
  return i >= 0 && i < PLAN_ORDER.length - 1 ? PLAN_ORDER[i + 1] : null;
}

const KIND_LIMIT = { scan: "scansPerDay", explain: "explainsPerDay" };
const KIND_WORD = { scan: "scan", explain: "AI explanation" };

/** Who a request counts against: the user, or a salted hash of the caller's IP. */
export function usageSubject(req, user) {
  if (user?.id) return `u:${user.id}`;
  const h = req?.headers ?? {};
  const raw = h["x-vercel-forwarded-for"] || h["x-forwarded-for"] || req?.socket?.remoteAddress || "";
  const ip = String(raw).split(",")[0].trim() || "unknown";
  const salt = process.env.USAGE_HASH_SALT || process.env.SUPABASE_SERVICE_ROLE_KEY || "repo-sight";
  return "ip:" + createHash("sha256").update(`${salt}|${ip}`).digest("hex").slice(0, 32);
}

export function nextResetAt(now = Date.now()) {
  const d = new Date(now);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1)).toISOString();
}

/** Atomically uses one. Fails open (allowed, tracked: false) when the meter is unavailable. */
export async function consumeUsage(supabase, { subject, kind, limit }) {
  try {
    const { data, error } = await supabase.rpc("consume_usage", { p_subject: subject, p_kind: kind, p_limit: limit });
    if (error) throw error;
    const row = Array.isArray(data) ? data[0] : data;
    if (!row || typeof row.allowed !== "boolean") throw new Error("unexpected consume_usage result");
    return { allowed: row.allowed, used: Number(row.used) || 0, tracked: true };
  } catch (err) {
    console.error("usage meter unavailable, allowing the request:", err?.message ?? err?.code ?? "unknown");
    return { allowed: true, used: null, tracked: false };
  }
}

/** Gives one back. Never throws. */
export async function releaseUsage(supabase, quota) {
  if (!quota?.ok || !quota.tracked) return;
  try {
    await supabase.rpc("release_usage", { p_subject: quota.subject, p_kind: quota.kind });
  } catch (_) {
    /* a lost refund costs one scan, never worth failing the request */
  }
}

// A failed request gives its use back, unless it burned real compute (timeout, too large, 422 which
// the scan routes use for "could not analyze"): otherwise a hostile repo could be retried forever.
const NO_REFUND = new Set([408, 413, 422, 504]);
export function shouldRefund(status) {
  return status >= 400 && !NO_REFUND.has(status);
}

/**
- Counts one use of `kind` ("scan" | "explain") against the caller's plan.
- Returns { ok: true, subject, kind, plan, limits, used, tracked } when allowed (and sets
- X-Quota-* headers), or sends the 429 itself and returns { ok: false }.
- The caller refunds with releaseUsage() if the work then fails (see shouldRefund).
 */
export async function enforceDailyLimit({ req, res, supabase, user, kind }) {
  const plan = user ? await getPlanForUser(supabase, user.id) : "anonymous";
  const limits = PLANS[plan];
  const limit = limits[KIND_LIMIT[kind]];
  const subject = usageSubject(req, user);
  if (process.env.DAILY_LIMITS === "0") return { ok: true, subject, kind, plan, limits, used: null, tracked: false };
  const r = await consumeUsage(supabase, { subject, kind, limit });

  if (!r.allowed) {
    const resetAt = nextResetAt();
    const retryAfter = Math.max(1, Math.ceil((Date.parse(resetAt) - Date.now()) / 1000));
    const up = nextPlan(plan);
    const word = KIND_WORD[kind];
    const plural = limit === 1 ? word : `${word}s`;
    const hint = up ? ` ${PLANS[up].label} allows ${PLANS[up][KIND_LIMIT[kind]]} a day.` : "";
    res.setHeader?.("Retry-After", String(retryAfter));
    res.status(429).json({
      code: "quota_exceeded",
      kind,
      plan,
      limit,
      used: r.used,
      resetAt,
      upgradeTo: up,
      error: `You have used your ${limit} ${plural} for today. The limit resets at 00:00 UTC.${hint}`,
    });
    return { ok: false };
  }

  res.setHeader?.("X-Quota-Plan", plan);
  res.setHeader?.("X-Quota-Limit", String(limit));
  if (r.used !== null) res.setHeader?.("X-Quota-Used", String(r.used));
  return { ok: true, subject, kind, plan, limits, used: r.used, tracked: r.tracked };
}

// ---- Private repositories (paid plans) --------------------------------------------------------------

// privateRepos = how many DIFFERENT private repositories a plan can scan in this many days. Scanning
// the same one again takes no extra place. The SQL function claim_private_repo holds the same number.
export const PRIVATE_WINDOW_DAYS = 30;

export function privateGateOn(env = process.env) {
  return env.PRIVATE_GATE !== "0" && razorpayConfig(env).enabled;
}

const noRelease = async () => {};

function refusePrivate(plan, error) {
  return { ok: false, status: 403, body: { code: "upgrade_required", plan, upgradeTo: nextPlan(plan), error } };
}

/**
- May this signed-in user scan this private repository? Call it after GitHub has said the repo is
- private and before downloading it.
- Returns { ok: true, release } (call release() if the scan then fails: it gives back a place that
- this call newly took), or { ok: false, status, body }.
- Fails open for a paid plan when the slot table cannot be used, like the daily meter.
 */
export async function admitPrivateRepo({ supabase, userId, plan, repo, env = process.env }) {
  if (!privateGateOn(env)) return { ok: true, release: noRelease };

  const limit = PLANS[plan]?.privateRepos ?? 0;
  if (!limit) {
    return refusePrivate(plan, "Private repository scans are on the Developer and Pro plans. Public repositories stay free.");
  }

  let row;
  try {
    const { data, error } = await supabase.rpc("claim_private_repo", { p_user_id: userId, p_repo_key: repo, p_limit: limit });
    if (error) throw error;
    row = Array.isArray(data) ? data[0] : data;
    if (!row || typeof row.allowed !== "boolean") throw new Error("unexpected claim_private_repo result");
  } catch (err) {
    console.error("private repo limit unavailable, allowing the scan:", err?.message ?? err?.code ?? "unknown");
    return { ok: true, release: noRelease };
  }

  if (!row.allowed) {
    const up = nextPlan(plan);
    const hint = up ? ` ${PLANS[up].label} covers ${PLANS[up].privateRepos}.` : "";
    return refusePrivate(
      plan,
      `${PLANS[plan].label} covers ${limit} different private repositories in any ${PRIVATE_WINDOW_DAYS} days. ` +
        `A place frees up ${PRIVATE_WINDOW_DAYS} days after a repository's last scan.${hint}`
    );
  }

  if (!row.added) return { ok: true, release: noRelease };
  return {
    ok: true,
    release: async () => {
      try {
        await supabase.from("private_repo_slots").delete().eq("user_id", userId).eq("repo_key", repo);
      } catch (_) {
        /* the place frees itself after the window; never fail a response over it */
      }
    },
  };
}

/** The paid subscription a signed-in user has, for the plan box ("renews / ends on ..."). null for Free or on any error. */
export async function getSubscriptionInfo(supabase, userId) {
  try {
    const { data, error } = await supabase
      .from("user_plans")
      .select("plan, status, current_period_end, cancel_requested_at, provider_subscription_id")
      .eq("user_id", userId)
      .maybeSingle();
    if (error) throw error;
    if (!data || effectivePlan(data) === "free") return null;
    return {
      plan: data.plan,
      status: data.status,
      currentPeriodEnd: data.current_period_end ?? null,
      cancelRequestedAt: data.cancel_requested_at ?? null,
      ...(String(data.provider_subscription_id ?? "").startsWith("order_") ? { renews: false } : {}),
    };
  } catch (err) {
    console.error("subscription lookup failed:", err?.message ?? err?.code ?? "unknown");
    return null;
  }
}

// ---- GET /api/scans/plan ----------------------------------------------------------------------------

/** What the signed-in (or signed-out) caller is on, what they have used today, and the price list. */
export async function handlePlan(req, res, deps = {}) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    res.status(405).json({ error: "Method not allowed. Use GET." });
    return;
  }
  try {
    const supabase = deps.supabase ?? getSupabase();
    const user = await getUserFromRequest(req, supabase);
    const plan = user ? await getPlanForUser(supabase, user.id) : "anonymous";

    let usage = null;
    try {
      const day = new Date().toISOString().slice(0, 10);
      const { data, error } = await supabase
        .from("usage_daily")
        .select("kind, n")
        .eq("subject", usageSubject(req, user))
        .eq("day", day);
      if (error) throw error;
      usage = { scan: 0, explain: 0 };
      for (const row of data ?? []) if (row.kind in usage) usage[row.kind] = row.n;
    } catch (err) {
      console.error("usage read failed:", err?.message ?? err?.code ?? "unknown");
    }

    const subscription = user && plan !== "free" ? await getSubscriptionInfo(supabase, user.id) : null;

    res.status(200).json({
      signedIn: Boolean(user),
      plan,
      limits: PLANS[plan],
      usage,
      resetAt: nextResetAt(),
      plans: PLAN_ORDER.map((name) => ({ name, ...PLANS[name] })),
      billing: "monthly",
      // false while DAILY_LIMITS=0: the browser then shows no "x of y used" meter, because nothing is being counted.
      enforced: process.env.DAILY_LIMITS !== "0",
      // true only when Razorpay checkout AND its webhook are fully configured (api/_lib/razorpay.js).
      checkout: razorpayConfig(deps.env ?? process.env).enabled,
      testMode: razorpayConfig(deps.env ?? process.env).mode === "test",
      oneTime: razorpayConfig(deps.env ?? process.env).oneTime,
      subscription,
    });
  } catch (err) {
    console.error("plan failed:", err?.message ?? err?.code ?? "unknown");
    res.status(500).json({ error: "Could not load your plan. Please try again." });
  }
}
