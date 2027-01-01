import { authHeaders } from "./supabase";

export type PlanName = "anonymous" | "free" | "developer" | "pro";
export type PaidPlan = "developer" | "pro";

export interface PlanLimits {
  label: string;
  priceMonthlyInr: number;
  scansPerDay: number;
  explainsPerDay: number;
  fullReportsKept: number;
  watches: number;
  /** Different private repositories scannable in any 30 days. Missing on older servers. */
  privateRepos?: number;
}

/** GET /api/scans/plan: the caller's plan, what was used today (UTC day) and the price list. Billing is monthly only. */
export interface PlanInfo {
  signedIn: boolean;
  plan: PlanName;
  limits: PlanLimits;
  usage: { scan: number; explain: number } | null;
  resetAt: string;
  /** false while the server runs with DAILY_LIMITS=0: nothing is counted, so show no usage meter. Missing on older servers: treat as true. */
  enforced?: boolean;
  /** true only when checkout and its webhook are fully configured on the server. Missing on older servers: treat as false. */
  checkout?: boolean;
  /** true when the server holds Razorpay test keys. */
  testMode?: boolean;
  /** true when a purchase is one payment for 30 days, with no auto-renewal. */
  oneTime?: boolean;
  /** The paid subscription of a signed-in paid user; null for Free. */
  subscription?: { plan: PaidPlan; status: string; currentPeriodEnd: string | null; cancelRequestedAt: string | null; renews?: boolean } | null;
}

const PLAN_CHANGED = "rs:plan-changed";

/** Tell every plan-aware widget (header Upgrade button, plan box) to reload after checkout or cancel. */
export function notifyPlanChanged(): void {
  if (typeof window !== "undefined") window.dispatchEvent(new Event(PLAN_CHANGED));
}

/** Subscribe to notifyPlanChanged(). Returns the unsubscribe function. */
export function onPlanChanged(cb: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  window.addEventListener(PLAN_CHANGED, cb);
  return () => window.removeEventListener(PLAN_CHANGED, cb);
}

/** The next plan up for the Upgrade button and hints. null on Pro. */
export function upgradeTarget(plan: PlanName): PaidPlan | null {
  if (plan === "pro") return null;
  return plan === "developer" ? "pro" : "developer";
}

/** null when the plan cannot be loaded: every caller treats that as "show nothing", never as an error. */
export async function fetchPlan(): Promise<PlanInfo | null> {
  try {
    const res = await fetch("/api/scans/plan", { headers: await authHeaders() });
    if (!res.ok) return null;
    const data: unknown = await res.json();
    if (!data || typeof data !== "object") return null;
    const d = data as Partial<PlanInfo>;
    if (typeof d.plan !== "string" || !d.limits || typeof d.limits.scansPerDay !== "number") return null;
    return d as PlanInfo;
  } catch {
    return null;
  }
}
