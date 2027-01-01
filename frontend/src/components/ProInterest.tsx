import { useState } from "react";
import { useAuth } from "../lib/authContext";
import { trackProInterest } from "../lib/events";
import { getSession } from "../lib/supabase";

const KEY = "rs_pro_interest";

function alreadyClicked(): boolean {
  try {
    return window.localStorage.getItem(KEY) === "1";
  } catch {
    return false;
  }
}

/**
- "Notify me about Pro": a free demand test (V3 plan, section 10). One click is counted; no email
 * address is collected and nothing is charged. Public-repository metrics stay free.
 */
export function ProInterest() {
  const { user } = useAuth();
  const [done, setDone] = useState(() => alreadyClicked());

  async function click() {
    setDone(true);
    try {
      window.localStorage.setItem(KEY, "1");
    } catch {
      // private mode: the click still counts once for this page view
    }
    let token: string | undefined;
    try {
      token = user ? (await getSession())?.access_token : undefined;
    } catch {
      token = undefined;
    }
    trackProInterest("report", token);
  }

  return (
    <section className="rounded-md border border-dashed border-line bg-white p-4" aria-label="Paid plan interest">
      <h3 className="font-mono text-sm font-black">Would you pay for more?</h3>
      <p className="mt-1 text-sm">
        Everything you see here stays free. We are considering paid extras such as long score history, scheduled rescans of private
        repositories and team gates. One click tells us it is worth building. We do not collect your email and nothing is charged.
      </p>
      {done ? (
        <p className="mt-2 font-mono text-xs font-bold" role="status">
          Noted, thank you.
        </p>
      ) : (
        <button
          type="button"
          onClick={click}
          className="mt-2 rounded-md border border-line bg-white px-3 py-1 font-mono text-xs font-bold hover:bg-chrome"
        >
          Notify me about Pro
        </button>
      )}
    </section>
  );
}
