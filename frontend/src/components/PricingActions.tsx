import { useEffect, useState } from "react";
import { useAuth } from "../lib/authContext";
import { trackProInterest } from "../lib/events";
import { fetchPlan, type PlanInfo } from "../lib/plan";
import { getSession } from "../lib/supabase";

type Paid = "developer" | "pro";
const KEY = (plan: Paid) => `rs_pricing_interest_${plan}`;

function clicked(plan: Paid): boolean {
  try {
    return window.localStorage.getItem(KEY(plan)) === "1";
  } catch {
    return false;
  }
}

/**
 * Under the plans table: where you are today, and "Notify me" for each paid plan. Paid plans are not open yet,
 * so a click is only counted (which plan, and the account ID when signed in): no email is collected and nothing is charged.
 */
export function PricingActions() {
  const { user } = useAuth();
  const [info, setInfo] = useState<PlanInfo | null>(null);
  const [done, setDone] = useState<Record<Paid, boolean>>({ developer: false, pro: false });

  useEffect(() => {
    setDone({ developer: clicked("developer"), pro: clicked("pro") });
    let cancelled = false;
    void fetchPlan().then((p) => !cancelled && setInfo(p));
    return () => {
      cancelled = true;
    };
  }, [user?.id]);

  async function notify(plan: Paid) {
    setDone((d) => ({ ...d, [plan]: true }));
    try {
      window.localStorage.setItem(KEY(plan), "1");
    } catch {
      // private mode: the click still counts once for this page view
    }
    let token: string | undefined;
    try {
      token = user ? (await getSession())?.access_token : undefined;
    } catch {
      token = undefined;
    }
    trackProInterest("pricing", token, plan);
  }

  const btn = "rounded-md border border-line bg-white px-3 py-1 font-mono text-xs font-bold hover:bg-chrome";
  return (
    <section className="mx-auto mt-6 w-full max-w-[46rem] rounded-md border border-line bg-white p-4" aria-label="Paid plan interest">
      {info ? (
        <p className="text-sm">
          You are on <strong>{info.limits.label}</strong>
          {info.usage ? `: ${info.usage.scan} of ${info.limits.scansPerDay} scans used today.` : "."}
        </p>
      ) : null}
      <p className="mt-2 text-sm">Paid plans are not open yet. Tell us which one you would use; we count the click and collect no email.</p>
      <div className="mt-3 flex flex-wrap gap-2">
        {(["developer", "pro"] as const).map((plan) =>
          done[plan] ? (
            <span key={plan} role="status" className="font-mono text-xs font-bold">
              Noted for {plan === "pro" ? "Pro" : "Developer"}, thank you.
            </span>
          ) : (
            <button key={plan} type="button" className={btn} onClick={() => void notify(plan)}>
              Notify me about {plan === "pro" ? "Pro" : "Developer"}
            </button>
          ),
        )}
      </div>
    </section>
  );
}
