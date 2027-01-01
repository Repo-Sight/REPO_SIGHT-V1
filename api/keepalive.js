// api/keepalive.js
//
// GET /api/keepalive   (called daily by the Vercel cron in vercel.json)
//
// Supabase free-tier projects are PAUSED after ~7 days without activity.
// A paused project makes every scan fail at the Storage upload step
// ("StorageUnknownError: fetch failed ... ENOTFOUND <ref>.supabase.co").
// This endpoint does one cheap DB read and one cheap Storage read so the
// project always counts as active.
//
// Auth: if CRON_SECRET is set in Vercel env, Vercel sends it as
// "Authorization: Bearer <secret>" on cron calls and we require it.
// If CRON_SECRET is not set the keepalive part is still harmless (read-only,
// returns no data), it just is not access-restricted.
//
// V3 item 6: the same daily run also does the weekly rescan + alert/digest emails
// (api/_lib/digest.js). It lives here on purpose: Vercel Hobby allows 12 functions per
// deployment (11 are in use) and one cron run a day, so one function and one cron entry
// do both jobs. The digest part REQUIRES CRON_SECRET (it sends email and runs scans):
// without it that part is skipped. A digest problem never fails the keepalive.
import { getSupabase } from "./_lib/supabase.js";
import { runDigestTick } from "./_lib/digest.js";
import { PRIVATE_WINDOW_DAYS } from "./_lib/plans.js";

export default async function handler(req, res) {
  const secret = process.env.CRON_SECRET;
  if (secret && req.headers?.authorization !== `Bearer ${secret}`) {
    res.status(401).json({ ok: false });
    return;
  }

  try {
    const supabase = getSupabase();

    const db = await supabase
      .from("user_scans")
      .select("id", { count: "exact", head: true });
    if (db.error) throw db.error;

    const storage = await supabase.storage.from("scans").list("", { limit: 1 });
    if (storage.error) throw storage.error;

    // The keepalive is done; the rest is best-effort and answers with counts only.
    // Daily usage rows older than a week are of no use (api/_lib/plans.js).
    try {
      const cutoff = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
      await supabase.from("usage_daily").delete().lt("day", cutoff);
      // Private-repo places free up 30 days after the last scan (api/_lib/plans.js).
      const slotCutoff = new Date(Date.now() - PRIVATE_WINDOW_DAYS * 24 * 60 * 60 * 1000).toISOString();
      await supabase.from("private_repo_slots").delete().lt("last_scan_at", slotCutoff);
    } catch (_) {
      /* best-effort */
    }
    let digest = { skipped: "no_cron_secret" };
    if (secret) {
      try {
        digest = await runDigestTick();
      } catch (err) {
        console.error("digest tick failed:", err?.code || err?.message || "error");
        digest = { skipped: "error" };
      }
    }
    res.status(200).json(secret ? { ok: true, digest } : { ok: true });
  } catch (err) {
    console.error("keepalive failed:", err);
    res.status(500).json({ ok: false });
  }
}
