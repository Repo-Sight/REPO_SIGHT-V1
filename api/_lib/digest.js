// api/_lib/digest.js
//
// Weekly rescan + regression email + weekly digest (V3 plan, Phase 2 item 6).
// Plain imported module: api/keepalive.js (the one daily Vercel cron) calls runDigestTick().
//
// Built for the Vercel Hobby plan:
//   * cron runs at most once a day, with up to an hour of drift, so the job is a small "tick" that does
//     a little work every day instead of a big weekly batch;
//   * a function lives at most 60 s, so a tick rescans at most MAX_RESCANS_PER_TICK repos and stops
//     starting scans when the time budget is used up (anything left waits for the next day);
//   * no new function and no extra cron entry (the 12-function limit is the tight one).
//
// What a tick does
//   1. Reads the watches (api/_lib/watch.js) and the latest public scan of each watched repo.
//   2. Rescans the repos that are due: no scan for RESCAN_AFTER_MS, not failing, not retried too soon.
//      The rescan is a normal public scan, so the live badge and scorecard stay current too.
//   3. Per watch, "did it get worse?": the score is compared with the watch's reference score. A drop
//      of MIN_DROP points, or a worse grade, is a regression. A different engine version re-baselines
//      silently, so an engine update is never reported as the repo getting worse.
//   4. One email per user: a regression alert now, and/or the weekly digest when it is due.
//
// Email is a courtesy and must never break the cron: every failure is caught and logged without
// addresses, tokens or provider bodies. Without RESEND_API_KEY and a verified sender the whole tick is
// skipped, so no alert is "used up" with nowhere to go.
import { getSupabase } from "./supabase.js";
import { ENGINE_VERSION } from "./engineVersion.js";
import { SITE_URL, DEFAULT_REPLY_TO, escapeHtml, emailIsVerified, githubLogin } from "../welcome.js";

export const RESCAN_AFTER_MS = 6 * 24 * 60 * 60 * 1000;
export const RETRY_AFTER_MS = 20 * 60 * 60 * 1000;
export const DIGEST_EVERY_MS = 6 * 24 * 60 * 60 * 1000;
export const MAX_FAILS = 4;
export const MAX_RESCANS_PER_TICK = 3;
export const MAX_EMAILS_PER_TICK = 25;
export const MIN_DROP = 3;
// keepalive.js has maxDuration 60. Scans may only run in the first SCAN_PHASE_MS, and only when at
// least MIN_SCAN_MS is left; emails then need the rest, and no email batch starts after EMAIL_PHASE_END_MS.
export const SCAN_PHASE_MS = 42_000;
export const MIN_SCAN_MS = 15_000;
export const EMAIL_PHASE_END_MS = 54_000;
const EMAIL_BATCH = 5;
const SEND_TIMEOUT_MS = 8000;
const MAX_WATCH_ROWS = 1000;

const GRADES = ["A", "B", "C", "D", "F"];
export const gradeRank = (g) => {
  const i = GRADES.indexOf(String(g ?? "").toUpperCase());
  return i === -1 ? null : i;
};

const ERROR_TEXT = Object.freeze({
  not_found: "could not be found (renamed, deleted or made private)",
  too_large: "is too large to rescan on REPO-SIGHT",
  timeout: "took too long to rescan",
  unsupported: "has no supported source files",
  partial: "is too large to scan in full",
  rate_limited: "could not be rescanned (GitHub is limiting requests)",
  error: "could not be rescanned",
});
const errorText = (code) => ERROR_TEXT[code] ?? ERROR_TEXT.error;

const num = (v) => (v === null || v === undefined || !Number.isFinite(Number(v)) ? null : Number(v));
const round1 = (n) => Math.round(n * 10) / 10;

// ---- pure rules ----------------------------------------------------------------------------------

/**
- One watch against the score a fresh rescan just produced.
-   watch   { ref_score, ref_grade, ref_engine }
-   current { score, grade, engine }
- -> { alert: null | { fromScore, fromGrade, toScore, toGrade }, refUpdate: null | { ref_score, ref_grade, ref_engine } }
- `refUpdate` for an alert must be applied only after the alert was sent (see runDigestTick).
 */
export function evaluateWatch(watch, current) {
  const next = { ref_score: current.score, ref_grade: current.grade, ref_engine: current.engine };
  const refScore = num(watch.ref_score);
  // First observation, or the engine changed since the reference was set: start over quietly.
  if (refScore === null || gradeRank(watch.ref_grade) === null || watch.ref_engine !== current.engine) {
    return { alert: null, refUpdate: next };
  }
  const drop = refScore - current.score;
  const gradeWorse = gradeRank(current.grade) > gradeRank(watch.ref_grade);
  if (drop >= MIN_DROP || gradeWorse) {
    return {
      alert: { fromScore: refScore, fromGrade: String(watch.ref_grade).toUpperCase(), toScore: current.score, toGrade: current.grade },
      refUpdate: next,
    };
  }
  // The reference follows improvements up and never slips down on a small dip.
  return { alert: null, refUpdate: current.score > refScore ? next : null };
}

/**
- Which watched repos to rescan, most overdue first.
-   rows       repo_watches rows
-   latestByRepo  Map repo_key -> { scanned_at, removed } (repo_latest)
 */
export function pickDueRepos(rows, latestByRepo, now) {
  const byRepo = new Map();
  for (const r of rows) {
    const g = byRepo.get(r.repo_key) ?? { fails: 0, attempt: 0 };
    g.fails = Math.max(g.fails, Number(r.fail_count) || 0);
    const t = r.last_attempt_at ? Date.parse(r.last_attempt_at) : 0;
    if (Number.isFinite(t)) g.attempt = Math.max(g.attempt, t);
    byRepo.set(r.repo_key, g);
  }
  const due = [];
  for (const [key, g] of byRepo) {
    const latest = latestByRepo.get(key);
    if (latest?.removed) continue; // taken down on request: never rescan
    if (g.fails >= MAX_FAILS) continue;
    if (g.attempt && now - g.attempt < RETRY_AFTER_MS) continue;
    const scanned = latest?.scanned_at ? Date.parse(latest.scanned_at) : 0;
    if (scanned && now - scanned < RESCAN_AFTER_MS) continue;
    due.push({ key, scanned: scanned || 0 });
  }
  due.sort((a, b) => a.scanned - b.scanned || (a.key < b.key ? -1 : 1));
  return due.map((d) => d.key);
}

// ---- email ---------------------------------------------------------------------------------------

const fmt = (n) => String(Math.round(n));

function changeText(change) {
  if (change === null) return "";
  const r = round1(change);
  if (r === 0) return ", no change since last week";
  return r > 0 ? `, up ${r} since last week` : `, down ${Math.abs(r)} since last week`;
}

export function unsubscribeUrl(token) {
  return `${SITE_URL}api/scans/unsubscribe?t=${token}`;
}

/**
- input: { login, token, regressions: [{ repoKey, fromScore, fromGrade, toScore, toGrade }],
-          digest: null | [{ repoKey, score, grade, change, problem }], watchCount }
- -> { subject, text, html }
 */
export function buildDigestEmail({ login, token, regressions, digest, watchCount }) {
  const greeting = login ? `Hi ${login},` : "Hi,";
  let subject;
  if (regressions.length === 1) {
    const r = regressions[0];
    subject = `${r.repoKey} dropped from ${r.fromGrade} to ${r.toGrade} on REPO-SIGHT`;
  } else if (regressions.length > 1) {
    subject = `${regressions.length} of your watched repositories got worse`;
  } else {
    subject = "Your weekly REPO-SIGHT digest";
  }

  const lines = [greeting, ""];
  const blocks = [];
  if (regressions.length) {
    lines.push(regressions.length === 1 ? "A repository you watch got worse in this week's rescan:" : "These repositories you watch got worse in this week's rescan:", "");
    for (const r of regressions) {
      lines.push(`- ${r.repoKey}: ${r.fromGrade} (${fmt(r.fromScore)}) to ${r.toGrade} (${fmt(r.toScore)}). ${SITE_URL}?repo=${r.repoKey}`);
    }
    lines.push("");
    blocks.push({
      intro: regressions.length === 1 ? "A repository you watch got worse in this week's rescan:" : "These repositories you watch got worse in this week's rescan:",
      items: regressions.map((r) => ({ repo: r.repoKey, text: `${r.fromGrade} (${fmt(r.fromScore)}) to ${r.toGrade} (${fmt(r.toScore)})` })),
    });
  }
  if (digest) {
    lines.push("Your watched repositories this week:", "");
    for (const d of digest) {
      lines.push(d.problem ? `- ${d.repoKey}: ${d.problem}` : `- ${d.repoKey}: ${d.grade} (${fmt(d.score)})${changeText(d.change)}. ${SITE_URL}?repo=${d.repoKey}`);
    }
    lines.push("");
    blocks.push({
      intro: "Your watched repositories this week:",
      items: digest.map((d) => ({ repo: d.repoKey, text: d.problem ? d.problem : `${d.grade} (${fmt(d.score)})${changeText(d.change)}`, plain: Boolean(d.problem) })),
    });
  }
  const why =
    `You get this because you chose "Email me about this repository" for ${watchCount} ${watchCount === 1 ? "repository" : "repositories"} on REPO-SIGHT. ` +
    "The score is REPO-SIGHT's code health score; a drop means the code got harder to maintain, not that anything stopped working.";
  const stop = unsubscribeUrl(token);
  // Free demand test for a paid plan (V3 plan, section 10): one link, only in the weekly digest, never in a
  // regression alert. The click is counted by /?pro=digest (api/event.js "pro_interest"); no address is collected.
  const proUrl = `${SITE_URL}?pro=digest`;
  const proText = "Would you pay for extras such as long score history or scheduled rescans of private repositories? Public repository scans stay free. One click tells me it is worth building:";
  const hasDigest = Array.isArray(digest) && digest.length > 0;
  if (hasDigest) lines.push(proText, proUrl, "");
  lines.push(why, "", `Stop all of these emails in one click: ${stop}`, `Or sign in at ${SITE_URL} and switch a single repository off. Questions? Reply to this email.`, "", "Ronak Arora", "REPO-SIGHT", SITE_URL);

  const p = 'style="margin:0 0 16px;font-size:15px;line-height:1.6;color:#1f2933;"';
  const li = 'style="margin:0 0 8px;"';
  const html =
    `<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(subject)}</title></head>\n` +
    `<body style="margin:0;padding:24px;background:#f4f5f7;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">\n` +
    `<div style="max-width:560px;margin:0 auto;background:#ffffff;border:1px solid #dde1e6;border-radius:8px;padding:28px;">\n` +
    `<p style="margin:0 0 20px;font-size:13px;letter-spacing:.08em;font-weight:700;color:#1f2933;">REPO-SIGHT</p>\n<p ${p}>${escapeHtml(greeting)}</p>\n` +
    blocks
      .map(
        (b) =>
          `<p ${p}>${escapeHtml(b.intro)}</p>\n<ul style="margin:0 0 16px;padding-left:20px;font-size:15px;line-height:1.6;color:#1f2933;">\n` +
          b.items
            .map((i) => {
              const link = i.plain ? escapeHtml(i.repo) : `<a href="${SITE_URL}?repo=${escapeHtml(i.repo)}" style="color:#1f4fbf;font-weight:600;">${escapeHtml(i.repo)}</a>`;
              return `<li ${li}>${link}: ${escapeHtml(i.text)}</li>`;
            })
            .join("\n") +
          `\n</ul>`,
      )
      .join("\n") +
    (hasDigest ? `\n<p ${p}>${escapeHtml(proText)} <a href="${proUrl}" style="color:#1f4fbf;font-weight:600;">Notify me about Pro</a></p>` : "") +
    `\n<p ${p}>${escapeHtml(why)}</p>\n` +
    `<p ${p}><a href="${stop}" style="color:#1f4fbf;font-weight:600;">Stop all of these emails</a>, or <a href="${SITE_URL}" style="color:#1f4fbf;">sign in</a> and switch a single repository off. Questions? Reply to this email.</p>\n` +
    `<p style="margin:0;font-size:15px;line-height:1.6;color:#1f2933;">Ronak Arora<br>REPO-SIGHT</p>\n</div>\n</body></html>`;

  return { subject, text: lines.join("\n"), html };
}

async function sendViaResend({ apiKey, from, replyTo, to, key, token, content, fetchImpl }) {
  const res = await fetchImpl("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", "Idempotency-Key": key },
    body: JSON.stringify({
      from,
      to: [to],
      reply_to: replyTo,
      subject: content.subject,
      html: content.html,
      text: content.text,
      headers: { "List-Unsubscribe": `<${unsubscribeUrl(token)}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
    }),
    signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
  });
  if (res.ok) return { ok: true };
  let detail = "";
  try {
    const body = await res.json();
    detail = String(body?.name || body?.message || "").slice(0, 120);
  } catch {
    // status code alone is enough
  }
  return { ok: false, status: res.status, detail };
}

// ---- storage (every call is best-effort for the caller: it catches and logs) ----------------------

const WATCH_COLUMNS = "user_id, repo_key, ref_score, ref_grade, ref_engine, digest_score, last_attempt_at, fail_count, last_error";

export function makeStore(supabase) {
  const ok = (r) => {
    if (r.error) throw r.error;
    return r.data;
  };
  return {
    async loadWatches() {
      return ok(await supabase.from("repo_watches").select(WATCH_COLUMNS).order("created_at", { ascending: true }).limit(MAX_WATCH_ROWS)) ?? [];
    },
    async loadLatest(keys) {
      if (!keys.length) return new Map();
      const rows = ok(await supabase.from("repo_latest").select("repo_key, scan_id, health_grade, health_score, scanned_at, removed").in("repo_key", keys)) ?? [];
      return new Map(rows.map((r) => [r.repo_key, r]));
    },
    async loadPrefs(userIds) {
      if (!userIds.length) return new Map();
      const rows = ok(await supabase.from("digest_prefs").select("user_id, unsub_token, last_digest_at").in("user_id", userIds)) ?? [];
      return new Map(rows.map((r) => [r.user_id, r]));
    },
    async markRepoAttempt(repoKey, patch) {
      ok(await supabase.from("repo_watches").update(patch).eq("repo_key", repoKey));
    },
    async updateWatch(userId, repoKey, patch) {
      ok(await supabase.from("repo_watches").update(patch).eq("user_id", userId).eq("repo_key", repoKey));
    },
    async markDigestSent(userId, at) {
      ok(await supabase.from("digest_prefs").update({ last_digest_at: at }).eq("user_id", userId));
    },
    async getUser(userId) {
      const { data, error } = await supabase.auth.admin.getUserById(userId);
      if (error) throw error;
      return data?.user ?? null;
    },
  };
}

// ---- the tick ------------------------------------------------------------------------------------

function logFail(what, err) {
  console.error(`digest: ${what} failed:`, err?.code || err?.message || "error");
}

/**
- One daily run. deps (all optional, for tests): supabase, store, runScan, fetchImpl, env, now, clock.
-   runScan({ owner, repo, overallMs }) -> { ok: true, scanId } | { ok: false, reason }
- -> { skipped?: string, rescanned, failed, alerts, digests, emailed }
 */
export async function runDigestTick(deps = {}) {
  const env = deps.env ?? process.env;
  const clock = deps.clock ?? Date.now;
  const started = clock();
  const now = deps.now ?? started;
  const summary = { rescanned: 0, failed: 0, alerts: 0, digests: 0, emailed: 0 };

  const apiKey = env.RESEND_API_KEY;
  const from = env.DIGEST_FROM_EMAIL || env.WELCOME_FROM_EMAIL;
  if (!apiKey || !from) return { ...summary, skipped: "email_not_configured" };

  const supabase = deps.supabase ?? (deps.store ? null : getSupabase());
  const store = deps.store ?? makeStore(supabase);
  const fetchImpl = deps.fetchImpl ?? fetch;
  let runScan = deps.runScan;
  if (!runScan) {
    // Loaded only when a scan is really needed: it pulls in the analyser pipeline.
    const { runPublicScan } = await import("../analyze.js");
    runScan = ({ owner, repo, overallMs }) => runPublicScan({ owner, repo, supabase, overallMs });
  }

  let rows;
  try {
    rows = await store.loadWatches();
  } catch (err) {
    logFail("loading watches", err);
    return { ...summary, skipped: "storage_error" };
  }
  if (!rows.length) return { ...summary, skipped: "no_watches" };

  const repoKeys = [...new Set(rows.map((r) => r.repo_key))];
  let latest;
  try {
    latest = await store.loadLatest(repoKeys);
  } catch (err) {
    logFail("loading latest scans", err);
    return { ...summary, skipped: "storage_error" };
  }

  // 1. Rescan what is due, within the budget.
  const rescanned = new Map(); // repo_key -> { score, grade, engine }
  for (const key of pickDueRepos(rows, latest, now).slice(0, MAX_RESCANS_PER_TICK)) {
    const left = SCAN_PHASE_MS - (clock() - started);
    if (left < MIN_SCAN_MS) break;
    const [owner, repo] = key.split("/");
    const repoRows = rows.filter((r) => r.repo_key === key);
    const fails = Math.max(...repoRows.map((r) => Number(r.fail_count) || 0));
    let result;
    try {
      result = await runScan({ owner, repo, overallMs: left });
    } catch (err) {
      logFail("rescan", err);
      result = { ok: false, reason: "error" };
    }
    let current = null;
    let reason = result.ok ? null : result.reason;
    if (result.ok) {
      // The scan must have become the repo's latest. A partial scan does not (its score is a sample).
      try {
        const fresh = (await store.loadLatest([key])).get(key);
        const score = num(fresh?.health_score);
        if (fresh && fresh.scan_id === result.scanId && score !== null && gradeRank(fresh.health_grade) !== null) {
          current = { score, grade: String(fresh.health_grade).toUpperCase(), engine: ENGINE_VERSION };
          latest.set(key, fresh);
        } else reason = "partial";
      } catch (err) {
        logFail("reading the rescan", err);
        reason = "error";
      }
    }
    try {
      await store.markRepoAttempt(
        key,
        current
          ? { last_attempt_at: new Date(now).toISOString(), fail_count: 0, last_error: null }
          : { last_attempt_at: new Date(now).toISOString(), fail_count: fails + 1, last_error: reason },
      );
    } catch (err) {
      logFail("recording the attempt", err);
    }
    if (current) {
      rescanned.set(key, current);
      summary.rescanned += 1;
    } else {
      summary.failed += 1;
      if (reason === "rate_limited") break; // GitHub said stop: do not make it worse
    }
  }

  // 2. Per watch: did it get worse? Quiet re-baselines and improvements are saved at once; the
  //    reference of an alert moves only after the alert went out.
  const alertsByUser = new Map(); // user_id -> [{ repoKey, ...alert, refUpdate }]
  for (const row of rows) {
    const current = rescanned.get(row.repo_key);
    if (!current) continue;
    const { alert, refUpdate } = evaluateWatch(row, current);
    if (alert) {
      const list = alertsByUser.get(row.user_id) ?? [];
      list.push({ repoKey: row.repo_key, ...alert, refUpdate });
      alertsByUser.set(row.user_id, list);
    } else if (refUpdate) {
      try {
        await store.updateWatch(row.user_id, row.repo_key, refUpdate);
        Object.assign(row, refUpdate);
      } catch (err) {
        logFail("saving a reference score", err);
      }
    }
  }

  // 3. Who gets an email: regressions now, and the weekly digest when it is due.
  const userIds = [...new Set(rows.map((r) => r.user_id))];
  let prefs;
  try {
    prefs = await store.loadPrefs(userIds);
  } catch (err) {
    logFail("loading preferences", err);
    return { ...summary, skipped: "storage_error" };
  }
  const plans = [];
  for (const userId of userIds) {
    const pref = prefs.get(userId);
    if (!pref?.unsub_token) continue; // without the unsubscribe token no email may go out
    const mine = rows.filter((r) => r.user_id === userId);
    const lastDigest = pref.last_digest_at ? Date.parse(pref.last_digest_at) : 0;
    const digestDue = !lastDigest || now - lastDigest >= DIGEST_EVERY_MS;
    const regressions = alertsByUser.get(userId) ?? [];
    if (!regressions.length && !digestDue) continue;

    let digest = null;
    if (digestDue) {
      digest = [];
      for (const r of mine) {
        const l = latest.get(r.repo_key);
        if (l?.removed) continue; // taken down on request
        const score = num(l?.health_score);
        if (!l || score === null || gradeRank(l.health_grade) === null) {
          digest.push({ repoKey: r.repo_key, problem: "has no scan yet" });
        } else if (r.last_error && Number(r.fail_count) >= MAX_FAILS) {
          digest.push({ repoKey: r.repo_key, problem: `${errorText(r.last_error)}; REPO-SIGHT stopped retrying` });
        } else {
          const prev = num(r.digest_score);
          digest.push({ repoKey: r.repo_key, score, grade: String(l.health_grade).toUpperCase(), change: prev === null ? null : score - prev });
        }
      }
      if (!digest.length) digest = null;
      if (!digest && !regressions.length) continue;
    }
    plans.push({ userId, pref, mine, regressions, digest });
  }
  plans.sort((a, b) => b.regressions.length - a.regressions.length);

  // 4. Send, a few at a time, stopping when the function is nearly out of time.
  let sendable = plans.slice(0, MAX_EMAILS_PER_TICK);
  for (let i = 0; i < sendable.length; i += EMAIL_BATCH) {
    if (clock() - started > EMAIL_PHASE_END_MS) break;
    const batch = sendable.slice(i, i + EMAIL_BATCH);
    await Promise.all(
      batch.map(async (plan) => {
        try {
          const user = await store.getUser(plan.userId);
          if (!user || typeof user.email !== "string" || !user.email.includes("@") || !emailIsVerified(user)) {
            // Nowhere to send: push the digest out a week so this user does not take a slot every day.
            if (plan.digest) await store.markDigestSent(plan.userId, new Date(now).toISOString()).catch((e) => logFail("recording the digest", e));
            return;
          }
          const content = buildDigestEmail({
            login: githubLogin(user),
            token: plan.pref.unsub_token,
            regressions: plan.regressions,
            digest: plan.digest,
            watchCount: plan.mine.length,
          });
          const result = await sendViaResend({
            apiKey,
            from,
            replyTo: env.WELCOME_REPLY_TO || DEFAULT_REPLY_TO,
            to: user.email,
            key: `digest-${plan.userId}-${new Date(now).toISOString().slice(0, 10)}`,
            token: plan.pref.unsub_token,
            content,
            fetchImpl,
          });
          if (!result.ok) {
            console.error(`digest: send failed: status=${result.status} ${result.detail}`.trim());
            return;
          }
          summary.emailed += 1;
          if (plan.regressions.length) summary.alerts += 1;
          if (plan.digest) summary.digests += 1;
          // Sent: now the alerts' references may move down, and the digest is used up.
          for (const r of plan.regressions) await store.updateWatch(plan.userId, r.repoKey, r.refUpdate).catch((e) => logFail("saving a reference score", e));
          if (plan.digest) {
            await store.markDigestSent(plan.userId, new Date(now).toISOString()).catch((e) => logFail("recording the digest", e));
            for (const d of plan.digest) {
              if (d.problem) continue;
              await store.updateWatch(plan.userId, d.repoKey, { digest_score: d.score }).catch((e) => logFail("saving a digest score", e));
            }
          }
        } catch (err) {
          logFail("email", err);
        }
      }),
    );
  }
  return summary;
}
