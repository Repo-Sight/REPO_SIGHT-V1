import { useEffect, useState } from "react";
import { fetchPlan, type PlanInfo } from "../lib/plan";

/** "Your plan": the plan name and today's scans, with a link to the plans page. Shows nothing if the plan cannot be loaded. */
export function PlanSummary() {
  const [info, setInfo] = useState<PlanInfo | null>(null);

  useEffect(() => {
    let cancelled = false;
    void fetchPlan().then((p) => !cancelled && setInfo(p));
    return () => {
      cancelled = true;
    };
  }, []);

  if (!info) return null;
  const used = info.usage?.scan;
  return (
    <section aria-label="Your plan" className="rounded-md border border-line bg-white p-3">
      <h3 className="font-mono text-sm font-black">Your plan: {info.limits.label}</h3>
      <p className="mt-1 text-sm">
        {used !== undefined ? `${used} of ${info.limits.scansPerDay}` : `${info.limits.scansPerDay} per day`} scans used today. The count resets at 00:00 UTC.{" "}
        <a href="/pricing.html" className="font-bold underline">
          See plans
        </a>
      </p>
    </section>
  );
}
