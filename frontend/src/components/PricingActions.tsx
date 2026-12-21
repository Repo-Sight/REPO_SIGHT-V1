import { useEffect, useState } from "react";
import { useAuth } from "../lib/authContext";
import { formatDate, startCheckout } from "../lib/billing";
import { trackProInterest } from "../lib/events";
import { fetchPlan, type PaidPlan, type PlanInfo } from "../lib/plan";
import { getSession } from "../lib/supabase";

const KEY = (plan: PaidPlan) => `rs_pricing_interest_${plan}`;
const LABEL: Record<PaidPlan, string> = { developer: "Developer", pro: "Pro" };
const PRICE: Record<PaidPlan, string> = { developer: "₹199", pro: "₹499" };

function clicked(plan: PaidPlan): boolean {
  try {
    return window.localStorage.getItem(KEY(plan)) === "1";
  } catch {
    return false;
  }
}

/**
- Under the plans table. While checkout is closed (the server says checkout: false) it counts interest: which plan was
- clicked and the account ID when signed in, no email, nothing charged. Once checkout is open it sells the plans.
 */
export function PricingActions() {
  const { user, openAccount } = useAuth();
  const [info, setInfo] = useState<PlanInfo | null>(null);
  const [done, setDone] = useState<Record<PaidPlan, boolean>>({ developer: false, pro: false });
  const [busy, setBusy] = useState<PaidPlan | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    setDone({ developer: clicked("developer"), pro: clicked("pro") });
    let cancelled = false;
    void fetchPlan().then((p) => !cancelled && setInfo(p));
    return () => {
      cancelled = true;
    };
  }, [user?.id]);

  async function notify(plan: PaidPlan) {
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

  async function subscribe(plan: PaidPlan) {
    if (!user) {
      openAccount("signin");
      return;
    }
    setBusy(plan);
    setMessage(null);
    const r = await startCheckout(plan);
    setBusy(null);
    if (r.status === "auth_required") openAccount("signin");
    else if (r.status === "failed") setMessage(r.message);
    else if (r.status === "activated") setMessage(`You are on ${LABEL[plan]} now. Thank you!`);
    else if (r.status === "pending") setMessage("Payment received. Your plan updates within a minute; reload this page if it does not.");
    if (r.status === "activated" || r.status === "pending") void fetchPlan().then(setInfo);
  }

  const btn = "rounded-md border border-line bg-white px-3 py-1 font-mono text-xs font-bold hover:bg-chrome disabled:opacity-60";
  const checkout = info?.checkout === true;
  const renewal = formatDate(info?.subscription?.currentPeriodEnd);
  return (
    <section className="mx-auto mt-6 w-full max-w-[46rem] rounded-md border border-line bg-white p-4" aria-label={checkout ? "Subscribe" : "Paid plan interest"}>
      {info ? (
        <p className="text-sm">
          You are on <strong>{info.limits.label}</strong>
          {info.usage ? `: ${info.usage.scan} of ${info.limits.scansPerDay} scans used today.` : "."}
          {info.subscription && renewal ? ` ${info.subscription.cancelRequestedAt ? "Ends" : "Renews"} on ${renewal}.` : ""}
        </p>
      ) : null}

      {checkout ? (
        <>
          <p className="mt-2 text-sm">
            Billed monthly in Indian rupees (INR) through Razorpay. Cancel any time and keep the plan to the end of the period; see the{" "}
            <a href="/refund.html" className="font-bold underline">
              Cancellation and Refund Policy
            </a>
            . Switching between paid plans starts a new billing cycle today; the unused days of the old plan are not refunded.
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            {(["developer", "pro"] as const).map((plan) => {
              const current = info?.plan === plan;
              return (
                <button key={plan} type="button" className={btn} disabled={current || busy !== null} onClick={() => void subscribe(plan)}>
                  {current
                    ? `Your plan: ${LABEL[plan]}`
                    : busy === plan
                      ? "Opening payment window..."
                      : !user
                        ? `Sign in to subscribe to ${LABEL[plan]}`
                        : info?.plan === "developer" || info?.plan === "pro"
                          ? `Switch to ${LABEL[plan]} (${PRICE[plan]}/month)`
                          : `Subscribe to ${LABEL[plan]} (${PRICE[plan]}/month)`}
                </button>
              );
            })}
          </div>
          {message ? (
            <p role="status" className="mt-2 text-sm font-bold">
              {message}
            </p>
          ) : null}
        </>
      ) : (
        <>
          <p className="mt-2 text-sm">Paid plans are not open yet. Tell us which one you would use; we count the click and collect no email, and nothing is charged.</p>
          <div className="mt-3 flex flex-wrap gap-2">
            {(["developer", "pro"] as const).map((plan) =>
              done[plan] ? (
                <span key={plan} role="status" className="font-mono text-xs font-bold">
                  Noted for {LABEL[plan]}, thank you.
                </span>
              ) : (
                <button key={plan} type="button" className={btn} onClick={() => void notify(plan)}>
                  Notify me about {LABEL[plan]}
                </button>
              ),
            )}
          </div>
        </>
      )}
    </section>
  );
}
