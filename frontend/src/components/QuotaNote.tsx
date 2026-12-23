import { useEffect, useState } from "react";
import { useAuth } from "../lib/authContext";
import { fetchPlan, upgradeTarget, type PlanInfo } from "../lib/plan";

/**
- One line under the scan button: "Free plan: 0 of 1 scans used today", with an Upgrade link unless the caller is on Pro.
- Hidden when the plan cannot be loaded or while the server runs without daily limits (nothing is counted then).
- `refresh` changes after a scan so the count is re-read.
 */
export function QuotaNote({ refresh = 0 }: { refresh?: number }) {
  const { ready, user } = useAuth();
  const [info, setInfo] = useState<PlanInfo | null>(null);

  useEffect(() => {
    if (!ready) return;
    let cancelled = false;
    void fetchPlan().then((p) => !cancelled && setInfo(p));
    return () => {
      cancelled = true;
    };
  }, [ready, user?.id, refresh]);

  if (!info || info.enforced === false) return null;
  const limit = info.limits.scansPerDay;
  const used = info.usage?.scan;
  const spent = used !== undefined && used >= limit;
  const target = upgradeTarget(info.plan);
  const who = info.plan === "anonymous" ? "Without an account" : `${info.limits.label} plan`;
  return (
    <p className="font-mono text-xs text-ink/70" aria-live="polite">
      {who}: {used !== undefined ? `${used} of ${limit} ${limit === 1 ? "scan" : "scans"} used today` : `${limit} ${limit === 1 ? "scan" : "scans"} a day`}. Resets at 00:00 UTC.{" "}
      {target ? (
        <a href="/pricing.html" className={spent ? "font-bold underline" : "underline"}>
          {spent ? "Upgrade for more scans" : "Upgrade"}
        </a>
      ) : null}
    </p>
  );
}
