import { useEffect, useRef, useState } from "react";
import { pageHtml, type PageEntry } from "../content/content";
import catalog from "../content/plans.json";
import { useAuth } from "../lib/authContext";
import { formatDate, startCheckout } from "../lib/billing";
import { trackProInterest } from "../lib/events";
import { fetchPlan, type PaidPlan, type PlanInfo } from "../lib/plan";
import { getSession } from "../lib/supabase";
import { CheckoutSummary } from "./CheckoutSummary";
import { Html } from "./OSWindow";

const KEY = (plan: PaidPlan) => `rs_pricing_interest_${plan}`;

type PlanCard = (typeof catalog)[number];
type LimitKey = "scansPerDay" | "explainsPerDay" | "fullReportsKept" | "watches" | "privateRepos";

const LIMITS: [LimitKey, string][] = [
  ["privateRepos", "Private repos, any 30 days"],
  ["scansPerDay", "Scans a day"],
  ["explainsPerDay", "AI explanations a day"],
  ["fullReportsKept", "Full reports kept"],
  ["watches", "Repos with email alerts"],
];

function clicked(plan: PaidPlan): boolean {
  try {
    return window.localStorage.getItem(KEY(plan)) === "1";
  } catch {
    return false;
  }
}

/** The pricing page: intro copy, the plan columns, then the rest of the copy. pricing.html marks the split. */
export function PricingBody({ entry }: { entry: PageEntry }) {
  const [intro, details = ""] = pageHtml(entry.file).split("<!--plans-->");
  return (
    <div className="mx-auto w-full max-w-[62rem]">
      <Html html={intro} className="rs-legal" />
      <PricingActions />
      <Html html={details} className="rs-legal" />
    </div>
  );
}

/**
- The three plan columns. The buttons follow what the server says (GET /api/scans/plan):
- checkout open = subscribe / switch; checkout closed = count interest, collect no email, charge nothing.
- While that is loading the paid buttons are disabled, so the prerendered page already shows them.
 */
export function PricingActions() {
  const { ready, user, openAccount } = useAuth();
  const [load, setLoad] = useState<PlanInfo | "loading" | "error">("loading");
  const [attempt, setAttempt] = useState(0);
  const [done, setDone] = useState<Record<PaidPlan, boolean>>({ developer: false, pro: false });
  const [busy, setBusy] = useState<PaidPlan | null>(null);
  const [message, setMessage] = useState<{ text: string; error?: boolean } | null>(null);
  const notice = useRef<HTMLParagraphElement>(null);
  const [review, setReview] = useState<PaidPlan | null>(null);

  // The result of a click must be on screen: a message below the plan columns is off-screen on a laptop.
  useEffect(() => {
    if (message) notice.current?.scrollIntoView({ block: "nearest" });
  }, [message]);

  useEffect(() => {
    setDone({ developer: clicked("developer"), pro: clicked("pro") });
  }, []);

  useEffect(() => {
    if (!ready) return;
    let cancelled = false;
    void fetchPlan().then((p) => !cancelled && setLoad(p ?? "error"));
    return () => {
      cancelled = true;
    };
  }, [ready, user?.id, attempt]);

  const info = typeof load === "object" ? load : null;
  const checkout = info?.checkout === true;
  const reviewCard = catalog.find((c) => c.id === review);
  const renewal = formatDate(info?.subscription?.currentPeriodEnd);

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
    setReview(null);
    setBusy(plan);
    setMessage(null);
    const r = await startCheckout(plan);
    setBusy(null);
    if (r.status === "auth_required") openAccount("signin");
    else if (r.status === "failed") setMessage({ text: r.message, error: true });
    else if (r.status === "dismissed") setMessage({ text: "The payment window was closed before the payment finished." });
    else if (r.status === "activated") setMessage({ text: `You are on ${plan === "pro" ? "Pro" : "Developer"} now. Thank you!` });
    else if (r.status === "pending") setMessage({ text: "Payment received. Your plan updates within a minute; reload this page if it does not." });
    if (r.status === "activated" || r.status === "pending") setAttempt((n) => n + 1);
  }

  /** One button per column: the column heading names the plan, the accessible label repeats it. */
  function action(card: PlanCard) {
    const current = info?.plan === card.id;
    if (card.id === "free") {
      return (
        <a href="/#analyze" className="rs-btn rs-btn-ghost rs-plan-btn">
          Analyze a repo
        </a>
      );
    }
    const plan = card.id as PaidPlan;
    const primary = "rs-btn rs-plan-btn";
    if (current) {
      return (
        <button type="button" className={`${primary} rs-btn-ghost`} disabled>
          Your plan
        </button>
      );
    }
    if (load === "error") {
      return (
        <button type="button" className={`${primary} rs-btn-ghost`} onClick={() => (setLoad("loading"), setAttempt((n) => n + 1))}>
          Try again
        </button>
      );
    }
    if (info && !checkout) {
      return done[plan] ? (
        <p role="status" className="rs-plan-btn py-2 text-sm font-semibold">
          Noted, thank you.
        </p>
      ) : (
        <button type="button" className={primary} aria-label={`Notify me about ${card.name}`} onClick={() => void notify(plan)}>
          Notify me
        </button>
      );
    }
    const switching = info?.plan === "developer" || info?.plan === "pro";
    // One wrapper: each plan card is a 5-row subgrid, so the button and its note must share a row.
    return (
      <div>
        <button
          type="button"
          className={primary}
          aria-label={`${switching ? "Switch to" : "Subscribe to"} ${card.name}`}
          disabled={!info || busy !== null}
          onClick={() => (user ? setReview(plan) : openAccount("signin"))}
        >
          {busy === plan ? "Opening payment..." : switching ? `Switch to ${card.name}` : "Subscribe"}
        </button>
        {checkout ? (
          <p className="mt-1.5 text-center text-xs text-muted">
            {info?.oneTime ? "One-time payment. No auto-renewal." : `₹${card.priceInr} a month. Cancel any time.`}
          </p>
        ) : null}
      </div>
    );
  }

  return (
    <section aria-label="Plans" className="my-6">
      {message ? (
        <p ref={notice} role={message.error ? "alert" : "status"} className="rs-plan-notice" data-error={message.error === true}>
          {message.text}
        </p>
      ) : null}
      {review && reviewCard ? (
        <CheckoutSummary
          plan={reviewCard.name}
          priceInr={reviewCard.priceInr}
          features={LIMITS.map(([key, label]) => [label, reviewCard[key] || "None"])}
          switching={info?.plan === "developer" || info?.plan === "pro"}
          testMode={info?.testMode === true}
          oneTime={info?.oneTime === true}
          onClose={() => setReview(null)}
          onContinue={() => void subscribe(review)}
        />
      ) : null}
      <div className="rs-plans">
        {catalog.map((card) => (
          <article key={card.id} className="rs-plan" data-current={info?.plan === card.id} aria-labelledby={`plan-${card.id}`}>
            <h2 id={`plan-${card.id}`} className="text-lg font-bold">
              {card.name}
            </h2>
            <p className="flex items-baseline gap-1.5">
              <span className="text-4xl font-bold tabular-nums tracking-tight">₹{card.priceInr}</span>
              <span className="text-sm text-muted">
                {card.priceInr ? (info?.oneTime ? "for 30 days" : "a month") : "no card needed"}
              </span>
            </p>
            <p className="text-sm text-muted">{card.summary}</p>
            {action(card)}
            <dl className="rs-plan-limits">
              {LIMITS.map(([key, label]) => (
                <div key={key}>
                  <dt>{label}</dt>
                  <dd>{card[key] || "None"}</dd>
                </div>
              ))}
            </dl>
          </article>
        ))}
      </div>

      {info?.oneTime ? (
        <p className="mt-3 text-sm text-muted">
          One-time payment in INR through Razorpay for 30 days of the plan. Nothing renews automatically.
        </p>
      ) : (
        <p className="mt-3 text-sm text-muted">
          {info && !checkout ? (
            "Paid plans are not open yet. We count the click, collect no email, and charge nothing."
          ) : load === "error" ? (
            "We could not check your plan just now. Check your connection and try again."
          ) : (
            <>
              {info && !user ? "You sign in with GitHub before paying. " : ""}
              Billed monthly in INR through Razorpay. Cancel any time and keep the plan to the end of the paid period. Switching
              plans starts a new billing cycle that day, and unused days are not refunded.{" "}
              <a href="/refund.html" className="underline">
                Refund policy
              </a>
            </>
          )}
        </p>
      )}
      {info?.subscription && renewal ? (
        <p className="mt-1 text-sm">
          {info.subscription.cancelRequestedAt || info.subscription.renews === false ? "Your plan ends" : "Your plan renews"} on{" "}
          {renewal}. Manage it under My scans.
        </p>
      ) : null}
    </section>
  );
}
