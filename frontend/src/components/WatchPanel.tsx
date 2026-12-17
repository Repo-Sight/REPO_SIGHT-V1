import { useCallback, useEffect, useState } from "react";
import { ApiError, isRepoKey } from "../lib/api";
import { useAuth } from "../lib/authContext";
import type { ScanReport } from "../lib/report";
import { fetchPlan } from "../lib/plan";
import { listWatches, unwatchRepo, watchRepo } from "../lib/watch";

/**
- "Email me about this repository": opt-in weekly rescan, an email when the score drops, and a weekly
- digest. Shown to signed-in users on full reports of PUBLIC repositories only (the server enforces
- the same: a private repo has no public scan, and its code is never rescanned without the user).
 */
export function WatchPanel({ report }: { report: ScanReport }) {
  const { user } = useAuth();
  const userId = user?.id;
  const repoKey = report.repoOwner && report.repoName ? `${report.repoOwner}/${report.repoName}`.toLowerCase() : null;
  const eligible = Boolean(userId && repoKey && isRepoKey(repoKey) && report.visibility !== "private" && !report.partial);

  const [watches, setWatches] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  // How many repositories this plan may watch (api/_lib/plans.js); null until loaded.
  const [limit, setLimit] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  // One row read under Row Level Security. A failed read shows nothing: this panel is a bonus.
  useEffect(() => {
    if (!eligible) return;
    let cancelled = false;
    void fetchPlan().then((p) => !cancelled && setLimit(p ? p.limits.watches : null));
    return () => {
      cancelled = true;
    };
  }, [eligible, userId]);

  useEffect(() => {
    setWatches(null);
    setError(null);
    if (!eligible) return;
    let cancelled = false;
    listWatches()
      .then((list) => !cancelled && setWatches(list))
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [eligible, userId, repoKey]);

  const run = useCallback(
    async (action: () => Promise<void>) => {
      setBusy(true);
      setError(null);
      try {
        await action();
        setWatches(await listWatches());
      } catch (err) {
        setError(err instanceof ApiError ? err.message : "Could not update email alerts. Please try again.");
      } finally {
        setBusy(false);
      }
    },
    [],
  );

  if (!eligible || !repoKey || watches === null) return null;
  const watching = watches.includes(repoKey);
  const btn = "rounded-md border border-line bg-white px-3 py-1 font-mono text-xs font-bold hover:bg-chrome disabled:opacity-60";
  return (
    <section className="rounded-md border border-line bg-white p-4 shadow-soft-sm" aria-label="Email alerts">
      <h3 className="font-mono text-sm font-black">Email alerts</h3>
      {watching ? (
        <p className="mt-1 text-sm">
          You get an email when this repository&apos;s score drops by 3 points or its grade gets worse, plus a weekly digest. REPO-SIGHT rescans the
          repository about once a week for this. Every email has a link that stops them all.
        </p>
      ) : (
        <p className="mt-1 text-sm">
          Get an email when this repository&apos;s score drops, and a weekly digest. REPO-SIGHT rescans the repository about once a week, and also
          keeps its live badge current. Only public repositories{limit !== null ? `, up to ${limit} on your plan` : ""}; your GitHub email address is used and nothing
          else is stored.
        </p>
      )}
      <div className="mt-3">
        <button
          type="button"
          className={btn}
          disabled={busy}
          onClick={() => void run(() => (watching ? unwatchRepo(repoKey) : watchRepo(repoKey)))}
        >
          {watching ? "Stop emails for this repository" : "Email me about this repository"}
        </button>
      </div>
      {error ? (
        <p role="alert" className="mt-2 rounded-md border border-line bg-rose/25 px-3 py-2 text-sm font-semibold">
          {error}
        </p>
      ) : null}
    </section>
  );
}
