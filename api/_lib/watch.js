// api/_lib/watch.js
//
// Email alerts and the weekly digest, the part the user touches (V3 plan, Phase 2 item 6).
// The rescan and the emails themselves live in api/_lib/digest.js; this file is the opt-in switch.
//
// Plain imported module, not a route: api/scans/[scanId].js hands requests for /api/scans/watch and
// /api/scans/unsubscribe to the handlers below. They are not their own files in api/ because Vercel
// Hobby allows 12 functions per deployment and every file in api/ is one (11 are in use).
//
// Rules:
//   * Opt-in only, one repo at a time, PUBLIC repos only: a repo can be watched only when it has a
//     public scan on REPO-SIGHT (a repo_latest row). Private repos never get one, and a private
//     repo cannot be rescanned without a GitHub token, which is never stored.
//   * At most PLANS[plan].watches repos per user (1 Free, 5 Developer, 15 Pro; api/_lib/plans.js): each one is
//     a weekly rescan on a free-tier server.
//   * Every email carries a one-click unsubscribe link built on a random per-user token. GET shows a
//     confirmation page only (link scanners prefetch GET links); POST does the unsubscribing, which is
//     also what mail clients send for List-Unsubscribe-Post.
import { getSupabase, getUserFromRequest } from "./supabase.js";
import { getRepoLatest, parseRepoParams } from "./repoLatest.js";
import { PLANS, getPlanForUser, nextPlan } from "./plans.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function fail(res, status, message) {
  res.status(status).json({ error: message });
}

// "owner/name" (any case) -> lower-case repo key, or null.
export function parseWatchRepo(value) {
  if (typeof value !== "string") return null;
  const parts = value.split("/");
  if (parts.length !== 2) return null;
  return parseRepoParams(parts[0], parts[1]);
}

/**
- POST   /api/scans/watch   body { "repo": "owner/name" }   start watching (idempotent)
- DELETE /api/scans/watch?repo=owner/name                   stop watching
- Header: Authorization: Bearer <Supabase access token>   (required for both)
- Reading the switch needs no endpoint: the browser reads its own rows (Row Level Security).
 */
export async function handleWatch(req, res, deps = {}) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST" && req.method !== "DELETE") {
    res.setHeader("Allow", "POST, DELETE");
    return fail(res, 405, "Method not allowed. Use POST or DELETE.");
  }
  try {
    const supabase = deps.supabase ?? getSupabase();
    const user = await getUserFromRequest(req, supabase);
    if (!user) return fail(res, 401, "Sign in to get email alerts.");

    if (req.method === "DELETE") {
      const raw = Array.isArray(req.query?.repo) ? req.query.repo[0] : req.query?.repo;
      const key = parseWatchRepo(raw);
      if (!key) return fail(res, 400, "Invalid repository.");
      const { error } = await supabase.from("repo_watches").delete().eq("user_id", user.id).eq("repo_key", key);
      if (error) throw error;
      res.status(204).end();
      return;
    }

    const body = req.body && typeof req.body === "object" ? req.body : {};
    const key = parseWatchRepo(body.repo);
    if (!key) return fail(res, 400, "Invalid repository.");
    if (!user.email) {
      return fail(res, 422, "Your GitHub account shares no email address with REPO-SIGHT, so there is nowhere to send alerts.");
    }

    const latest = await (deps.getRepoLatest ?? getRepoLatest)(supabase, key);
    if (!latest) {
      return fail(
        res,
        404,
        "Email alerts work for public repositories that have a full scan on REPO-SIGHT. Scan this repo first. Private repositories cannot be watched.",
      );
    }

    const { data: mine, error: listErr } = await supabase.from("repo_watches").select("repo_key").eq("user_id", user.id);
    if (listErr) throw listErr;
    const watching = new Set((mine ?? []).map((r) => r.repo_key));
    if (!watching.has(key)) {
      const plan = await getPlanForUser(supabase, user.id);
      const limit = PLANS[plan].watches;
      if (watching.size >= limit) {
        const up = nextPlan(plan);
        const noun = limit === 1 ? "repository" : "repositories";
        const hint = up ? ` ${PLANS[up].label} can watch ${PLANS[up].watches}.` : "";
        res.status(422).json({
          code: "watch_limit", plan, limit, upgradeTo: up,
          error: `Your ${PLANS[plan].label} plan can watch up to ${limit} ${noun}. Stop watching one first.${hint}`,
        });
        return;
      }
    }

    // Created on first use; an existing row keeps its token and its last-digest time.
    const prefs = await supabase.from("digest_prefs").upsert({ user_id: user.id }, { onConflict: "user_id", ignoreDuplicates: true });
    if (prefs.error) throw prefs.error;
    const watch = await supabase.from("repo_watches").upsert({ user_id: user.id, repo_key: key }, { onConflict: "user_id,repo_key", ignoreDuplicates: true });
    if (watch.error) throw watch.error;
    res.status(200).json({ repoKey: key });
  } catch (err) {
    // Never log the token, the user or the address: the message alone is enough to find the cause.
    console.error("watch failed:", err?.message ?? err?.code ?? "unknown");
    fail(res, 500, "Could not update email alerts. Please try again.");
  }
}

// ---- unsubscribe ---------------------------------------------------------------------------------

const PAGE_STYLE =
  "body{margin:0;padding:24px;background:#f4f5f7;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#1f2933}" +
  "main{max-width:480px;margin:40px auto;background:#fff;border:1px solid #dde1e6;border-radius:8px;padding:28px}" +
  "h1{font-size:18px;margin:0 0 12px}p{font-size:15px;line-height:1.6;margin:0 0 16px}" +
  "button{font:inherit;font-weight:700;padding:8px 16px;border:1px solid #1f2933;border-radius:6px;background:#fff;cursor:pointer}a{color:#1f4fbf}";

function page(res, status, title, bodyHtml) {
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Robots-Tag", "noindex");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'");
  res
    .status(status)
    .send(
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
        `<meta name="robots" content="noindex"><title>${title}</title><style>${PAGE_STYLE}</style></head><body><main><h1>${title}</h1>${bodyHtml}</main></body></html>`,
    );
}

/**
- GET  /api/scans/unsubscribe?t=<token>   confirmation page (changes nothing)
- POST /api/scans/unsubscribe?t=<token>   stop every REPO-SIGHT email alert for that user
- The token is random, per user, and only ever sent inside that user's own emails. An unknown token
- gets the same answer as a known one, so the page cannot be used to probe for tokens.
 */
export async function handleUnsubscribe(req, res, deps = {}) {
  if (req.method !== "GET" && req.method !== "POST") {
    res.setHeader("Allow", "GET, POST");
    return page(res, 405, "Method not allowed", "<p>Use the link from the email.</p>");
  }
  const raw = Array.isArray(req.query?.t) ? req.query.t[0] : req.query?.t;
  if (typeof raw !== "string" || !UUID_RE.test(raw)) {
    return page(res, 400, "Link not valid", "<p>This unsubscribe link is not valid. Reply to the email and it will be done by hand.</p>");
  }
  const token = raw.toLowerCase();

  if (req.method === "GET") {
    return page(
      res,
      200,
      "Stop REPO-SIGHT emails?",
      `<p>This stops every alert and weekly digest email from REPO-SIGHT. You can switch them on again from a repository report.</p>` +
        `<form method="post" action="/api/scans/unsubscribe?t=${token}"><button type="submit">Stop all emails</button></form>`,
    );
  }

  try {
    const supabase = deps.supabase ?? getSupabase();
    const { data, error } = await supabase.from("digest_prefs").select("user_id").eq("unsub_token", token).maybeSingle();
    if (error) throw error;
    if (data?.user_id) {
      const { error: delErr } = await supabase.from("repo_watches").delete().eq("user_id", data.user_id);
      if (delErr) throw delErr;
    }
    return page(res, 200, "You are unsubscribed", `<p>REPO-SIGHT will not email you alerts or digests any more.</p><p><a href="/">Back to REPO-SIGHT</a></p>`);
  } catch (err) {
    console.error("unsubscribe failed:", err?.message ?? err?.code ?? "unknown");
    return page(res, 500, "Could not unsubscribe", "<p>Something went wrong. Please try the link again, or reply to the email.</p>");
  }
}
