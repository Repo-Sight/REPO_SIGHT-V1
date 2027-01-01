import { useEffect, useState } from "react";
import { cancelPlan, formatDate } from "../lib/billing";
import { fetchPlan, onPlanChanged, upgradeTarget, type PlanInfo } from "../lib/plan";

/** "Your plan": the plan name and today's scans, the renewal or end date, and Cancel. Shows nothing if the plan cannot be loaded. */
export function PlanSummary() {
  const [info, setInfo] = useState<PlanInfo | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const load = () => void fetchPlan().then((p) => !cancelled && setInfo(p));
    load();
    const off = onPlanChanged(load);
    return () => {
      cancelled = true;
      off();
    };
  }, []);

  async function cancel() {
    setBusy(true);
    setMessage(null);
    const r = await cancelPlan();
    setBusy(false);
    setConfirming(false);
    if (!r.ok) {
      setMessage(r.message);
      return;
    }
    const fresh = await fetchPlan();
    if (fresh) setInfo(fresh);
    const end = formatDate(r.endsAt);
    setMessage(end ? `Cancelled. You keep your plan until ${end} and will not be charged again.` : "Cancelled. You keep your plan to the end of the paid period and will not be charged again.");
  }

  if (!info) return null;
  const counted = info.enforced !== false;
  const usedScans = info.usage?.scan;
  const usedExplains = info.usage?.explain;
  const lim = info.limits;
  const target = upgradeTarget(info.plan);
  const sub = info.subscription ?? null;
  const date = formatDate(sub?.currentPeriodEnd);
  const btn = "rounded-md border border-line bg-white px-3 py-1 font-mono text-xs font-bold hover:bg-chrome disabled:opacity-60";
  return (
    <section aria-label="Your plan" className="rounded-md border border-line bg-white p-3">
      <h3 className="font-mono text-sm font-black">Your plan: {info.limits.label}</h3>
      <ul className="mt-1 text-sm">
        <li>
          Scans: {counted && usedScans !== undefined ? `${usedScans} of ${lim.scansPerDay} used today` : `${lim.scansPerDay} a day`}
        </li>
        <li>
          AI explanations: {counted && usedExplains !== undefined ? `${usedExplains} of ${lim.explainsPerDay} used today` : `${lim.explainsPerDay} a day`}
        </li>
        <li>Full reports kept: {lim.fullReportsKept}</li>
        <li>Repositories with email alerts: {lim.watches}</li>
        <li>Private repositories: {lim.privateRepos ? `${lim.privateRepos} in any 30 days` : "none"}</li>
      </ul>
      <p className="mt-1 text-sm">
        {counted ? "Daily counts reset at 00:00 UTC. " : ""}
        <a href="/pricing.html" className="font-bold underline">
          {target ? `Upgrade to ${target === "pro" ? "Pro" : "Developer"}` : "See plans"}
        </a>
      </p>
      {sub ? (
        <div className="mt-2 text-sm">
          <p>
            {sub.renews === false
              ? `Your ${info.limits.label} plan ends${date ? ` on ${date}` : " after 30 days"}. It does not renew.`
              : sub.cancelRequestedAt
                ? `Cancelled: your ${info.limits.label} plan ends${date ? ` on ${date}` : " at the end of the paid period"}.`
                : date
                  ? `Renews monthly. Next payment on ${date}.`
                  : "Renews monthly."}
          </p>
          {!sub.cancelRequestedAt && sub.renews !== false ? (
            confirming ? (
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <span>Stop renewing? You keep the plan until the end of the paid period.</span>
                <button type="button" className={btn} disabled={busy} onClick={() => void cancel()}>
                  {busy ? "Cancelling..." : "Yes, cancel"}
                </button>
                <button type="button" className={btn} disabled={busy} onClick={() => setConfirming(false)}>
                  Keep my plan
                </button>
              </div>
            ) : (
              <button type="button" className={`${btn} mt-2`} onClick={() => setConfirming(true)}>
                Cancel plan
              </button>
            )
          ) : null}
        </div>
      ) : null}
      {message ? (
        <p role="status" className="mt-2 text-sm font-bold">
          {message}
        </p>
      ) : null}
    </section>
  );
}
