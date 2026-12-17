/**
- Phase 0 usage events (retention baseline). Fire-and-forget: a tracking failure must never
- affect the page. The server decides what is stored; sign_in needs a valid access token,
- and scan_completed is recorded server-side, not from the browser.
 */
export function trackBadgeCopied(scanId: string): void {
  send({ name: "badge_copied", scanId });
}

export function trackSignIn(accessToken: string): void {
  send({ name: "sign_in" }, accessToken);
}

/**
- Free demand test for a paid plan: one click on "Notify me about Pro". No email address is collected and
- nothing is charged. A signed-in visitor sends the access token so the server can count people, not clicks.
 */
export function trackProInterest(src: "report" | "digest" | "pricing", accessToken?: string, plan?: "developer" | "pro"): void {
  send({ name: "pro_interest", src, ...(plan ? { plan } : {}) }, accessToken);
}

/** The weekly digest links to /?pro=digest: count that arrival once per browser tab session. */
export function trackProFromUrl(): void {
  try {
    if (new URLSearchParams(window.location.search).get("pro") !== "digest") return;
    if (window.sessionStorage.getItem("rs_pro_digest") === "1") return;
    window.sessionStorage.setItem("rs_pro_digest", "1");
    trackProInterest("digest");
  } catch {
    // ignore
  }
}

function send(body: Record<string, string>, accessToken?: string): void {
  try {
    fetch("/api/event", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
      },
      body: JSON.stringify(body),
      keepalive: true,
    }).catch(() => {});
  } catch {
    // ignore
  }
}
