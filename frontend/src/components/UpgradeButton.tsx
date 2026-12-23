import { useEffect, useState } from "react";
import { useAuth } from "../lib/authContext";
import { fetchPlan, onPlanChanged, upgradeTarget, type PlanName } from "../lib/plan";

const LABEL = { developer: "Developer", pro: "Pro" } as const;

/**
- Header button that leads to the plans. Shown to signed-out visitors, Free and Developer users; hidden on Pro (nothing
- above it) and whenever a signed-in user's plan cannot be loaded (never show "Upgrade" to someone who may already be on Pro).
- Renders nothing until the first session check completes, so prerendered HTML is unchanged. Reloads after checkout or cancel.
 */
export function UpgradeButton() {
  const { ready, user } = useAuth();
  const [plan, setPlan] = useState<PlanName | null>(null);

  useEffect(() => {
    if (!ready) return;
    if (!user) {
      setPlan("anonymous");
      return;
    }
    let cancelled = false;
    const load = () => {
      void fetchPlan().then((p) => {
        if (!cancelled) setPlan(p ? p.plan : null);
      });
    };
    load();
    const off = onPlanChanged(load);
    return () => {
      cancelled = true;
      off();
    };
  }, [ready, user?.id]);

  if (!ready || plan === null) return null;
  const target = upgradeTarget(plan);
  if (!target) return null;
  const label = plan === "developer" ? `Upgrade to ${LABEL[target]}` : "Upgrade";
  const title = plan === "developer" ? "Upgrade to Pro: 25 scans a day" : "See plans: more scans a day, more AI explanations, more watched repos";
  const link = (
    <a href="/pricing.html" className="rs-btn rs-btn-ghost rs-btn-upgrade !px-2.5 !py-1.5 !text-xs sm:!px-3 sm:!text-sm" aria-label={label} title={title}>
      <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M8 13V3m0 0L3.5 7.5M8 3l4.5 4.5" />
      </svg>
      <span className="hidden xl:inline">{label}</span>
    </a>
  );
  // Signed-out visitors already have "Pricing" in the header nav on wide screens; the icon covers the collapsed menu.
  return plan === "anonymous" ? <span className="contents lg:hidden">{link}</span> : link;
}
