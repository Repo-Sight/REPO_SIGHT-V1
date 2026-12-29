import { authHeaders } from "./supabase";
import { fetchPlan, notifyPlanChanged, type PaidPlan } from "./plan";

/** Razorpay Checkout (https://checkout.razorpay.com/v1/checkout.js), only the parts used here. */
interface RazorpayOptions {
  key: string;
  subscription_id?: string;
  order_id?: string;
  config?: { display: { hide: { method: string }[]; preferences: { show_default_blocks: boolean } } };
  name: string;
  description: string;
  prefill?: { email?: string };
  theme?: { color: string };
  handler: () => void;
  modal?: { ondismiss: () => void };
}
interface RazorpayInstance {
  open(): void;
}
declare global {
  interface Window {
    Razorpay?: new (options: RazorpayOptions) => RazorpayInstance;
  }
}

const CHECKOUT_SRC = "https://checkout.razorpay.com/v1/checkout.js";
let loading: Promise<void> | null = null;

function loadCheckout(): Promise<void> {
  if (window.Razorpay) return Promise.resolve();
  loading ??= new Promise<void>((resolve, reject) => {
    const s = document.createElement("script");
    s.src = CHECKOUT_SRC;
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => {
      loading = null;
      s.remove();
      reject(new Error("checkout script failed to load"));
    };
    document.head.appendChild(s);
  });
  return loading;
}

export type CheckoutResult =
  | { status: "activated" }
  /** Paid, but the plan has not changed yet: the signed webhook can take a little while. */
  | { status: "pending" }
  | { status: "dismissed" }
  | { status: "auth_required" }
  | { status: "failed"; message: string };

const failed = (message: string): CheckoutResult => ({ status: "failed", message });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
- Opens Razorpay Checkout for a plan. Nothing the browser reports from Checkout is trusted: the plan changes only when
- the server has applied Razorpay's signed webhook, so after payment this polls the plan endpoint until it flips.
 */
export async function startCheckout(plan: PaidPlan): Promise<CheckoutResult> {
  let res: Response;
  try {
    res = await fetch("/api/scans/checkout", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(await authHeaders()) },
      body: JSON.stringify({ plan }),
    });
  } catch {
    return failed("Could not reach the server. Check your connection and try again.");
  }
  const data = (await res.json().catch(() => null)) as {
    error?: string;
    keyId?: string;
    subscriptionId?: string;
    orderId?: string;
    mode?: string | null;
    label?: string;
    email?: string | null;
  } | null;
  if (res.status === 401) return { status: "auth_required" };
  if (!res.ok || !data?.keyId || !(data.subscriptionId || data.orderId)) {
    return failed(data?.error ?? "Could not start checkout. Please try again.");
  }

  try {
    await loadCheckout();
  } catch {
    return failed("The payment window could not load. Check your connection or ad blocker and try again.");
  }
  const Razorpay = window.Razorpay;
  if (!Razorpay) return failed("The payment window could not load. Please try again.");

  const opened = new Promise<"paid" | "dismissed">((resolve) => {
    new Razorpay({
      key: data.keyId!,
      ...(data.orderId ? { order_id: data.orderId } : { subscription_id: data.subscriptionId! }),
      name: "REPO-SIGHT",
      description: `${data.label ?? "Paid"} plan, ${data.orderId ? "30 days. No auto-renewal." : "monthly. Cancel any time."}`,
      // A UPI QR cannot be scanned in Razorpay test mode, so do not offer one there.
      ...(data.mode === "test" ? { config: { display: { hide: [{ method: "upi" }], preferences: { show_default_blocks: true } } } } : {}),
      prefill: data.email ? { email: data.email } : undefined,
      theme: { color: "#111111" },
      handler: () => resolve("paid"),
      modal: { ondismiss: () => resolve("dismissed") },
    }).open();
  });
  let outcome: "paid" | "dismissed";
  try {
    outcome = await opened;
  } catch {
    return failed("The payment window could not open. Please reload the page and try again.");
  }
  if (outcome === "dismissed") return { status: "dismissed" };

  for (let i = 0; i < 12; i += 1) {
    await sleep(i === 0 ? 1500 : 2500);
    const info = await fetchPlan();
    if (info?.plan === plan) {
      notifyPlanChanged();
      return { status: "activated" };
    }
  }
  notifyPlanChanged();
  return { status: "pending" };
}

export type CancelResult = { ok: true; endsAt: string | null } | { ok: false; message: string };

/** Stops renewing at the end of the paid period. The plan stays until then. */
export async function cancelPlan(): Promise<CancelResult> {
  try {
    const res = await fetch("/api/scans/cancel-plan", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(await authHeaders()) },
      body: "{}",
    });
    const data = (await res.json().catch(() => null)) as { error?: string; endsAt?: string | null } | null;
    if (!res.ok) return { ok: false, message: data?.error ?? "Could not cancel right now. Please try again." };
    notifyPlanChanged();
    return { ok: true, endsAt: data?.endsAt ?? null };
  } catch {
    return { ok: false, message: "Could not reach the server. Check your connection and try again." };
  }
}

export function formatDate(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? new Date(t).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" }) : null;
}
