import { authHeaders } from "./supabase";

export type PlanName = "anonymous" | "free" | "developer" | "pro";
export type PaidPlan = "developer" | "pro";

export interface PlanLimits {
  label: string;
  priceMonthlyUsd: number;
  scansPerDay: number;
  explainsPerDay: number;
  fullReportsKept: number;
  watches: number;
}

/** GET /api/scans/plan: the caller's plan, what was used today (UTC day) and the price list. Billing is monthly only. */
export interface PlanInfo {
  signedIn: boolean;
  plan: PlanName;
  limits: PlanLimits;
  usage: { scan: number; explain: number } | null;
  resetAt: string;
  /** true only when checkout and its webhook are fully configured on the server. Missing on older servers: treat as false. */
  checkout?: boolean;
  /** The paid subscription of a signed-in paid user; null for Free. */
  subscription?: { plan: PaidPlan; status: string; currentPeriodEnd: string | null; cancelRequestedAt: string | null } | null;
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
