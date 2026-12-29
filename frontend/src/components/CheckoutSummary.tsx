import { useEffect, useRef } from "react";

type Props = {
  plan: string;
  priceInr: number;
  features: [label: string, value: number | string][];
  switching: boolean;
  testMode: boolean;
  oneTime: boolean;
  onClose: () => void;
  onContinue: () => void;
};

/** Order review shown before Razorpay opens. No subscription exists until "Continue to payment". */
export function CheckoutSummary({ plan, priceInr, features, switching, testMode, oneTime, onClose, onContinue }: Props) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (!ref.current?.open) ref.current?.showModal();
  }, []);

  return (
    <dialog ref={ref} className="rs-checkout" aria-labelledby="checkout-title" onClose={onClose}>
      <h2 id="checkout-title" className="text-lg font-bold">
        Review your subscription
      </h2>
      <div className="rs-checkout-row mt-3 font-semibold">
        <span>REPO-SIGHT {plan}</span>
        <span className="tabular-nums">₹{priceInr} {oneTime ? "· 30 days" : "/ month"}</span>
      </div>
      <ul className="mt-1 text-sm text-muted">
        {features.map(([label, value]) => (
          <li key={label}>
            {label}: {value}
          </li>
        ))}
      </ul>
      <div className="rs-checkout-terms text-sm">
        <p>
          {oneTime
            ? "One-time payment for 30 days. No auto-renewal, nothing else is charged."
            : "Renews every month. Cancel any time under My scans and keep the plan until the paid period ends."}
        </p>
        {switching ? (
          <p className="mt-2">
            {oneTime ? "The new 30 days start today." : "Your new billing cycle starts today."} Unused days on your current plan
            are not refunded.
          </p>
        ) : null}
        {oneTime ? null : (
          <p className="mt-2 text-xs text-muted">
            Razorpay shows an end date on the next screen because every auto-payment mandate in India needs a validity period. It
            is not a minimum term.
          </p>
        )}
      </div>
      {testMode ? (
        <p role="note" className="rs-plan-notice mt-3">
          Test mode: no money moves and UPI is turned off. Pay with a Razorpay test card.
        </p>
      ) : null}
      <div className="mt-4 flex gap-2">
        <button type="button" className="rs-btn rs-btn-ghost" onClick={() => ref.current?.close()}>
          Back
        </button>
        <button type="button" className="rs-btn flex-1 text-center" onClick={onContinue}>
          Continue to payment
        </button>
      </div>
      <p className="mt-3 text-xs text-muted">
        Secure payment by Razorpay. By continuing you accept the{" "}
        <a href="/terms.html" className="underline">
          Terms
        </a>{" "}
        and{" "}
        <a href="/refund.html" className="underline">
          Refund policy
        </a>
        .
      </p>
    </dialog>
  );
}
