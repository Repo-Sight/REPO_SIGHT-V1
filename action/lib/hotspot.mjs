// action/lib/hotspots.mjs
//
// REPO-SIGHT Action (V3 plan, item 9): "debt interest". The engine already ranks every file by
// complexity x how often it changes (git history); this picks the top-ranked files a pull request
// touches and shows how the change moved their complexity. A complex file that nobody edits costs
// little; a complex file that changes every week charges interest on every edit. Pure, no I/O.
//
// What the numbers are (engine, git mode): hotspotScore = complexity / max complexity in the scan
// x commits / max commits in the scan x 100. It is relative to the scan, so it is shown as a rank,
// never compared between the base and the head.
//
// A hotspot here is a file that (1) ranks in the top HOTSPOT_RANK_LIMIT, (2) was edited in at least
// HOTSPOT_MIN_COMMITS commits, and (3) already existed in the base: interest is paid on code that was
// there before, not on a file this change adds. Without the last two, in a small repository every file
// is "top 10" and every new file qualifies.

export const HOTSPOT_RANK_LIMIT = 10; // only files in the top 10 count as hotspots (my judgment)
export const HOTSPOT_MAX_ROWS = 5;
export const HOTSPOT_MIN_COMMITS = 3; // edited in fewer commits than this, a file has not shown it changes often

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

/**
 *   head, base  enriched reports (base may be null)
 *   changed     Set of repository-relative paths this change touches, or null when the diff is unknown
 *   shallow     the checkout is a shallow clone: its history is cut, so churn is meaningless
 * -> { status, rows, touched }
 *   status  "ok" | "no-history" (the engine had no git history: fallback mode) | "shallow" | "no-diff"
 *   rows    [{ path, rank, score, commits, complexity, before, delta }]  at most HOTSPOT_MAX_ROWS, best rank first
 *           before / delta are null when there is no base to compare with
 *   touched how many of the top-ranked hotspots the change touches (may exceed rows.length)
 */
export function hotspotsTouched({ head, base = null, changed = null, shallow = false }) {
  const h = head?.hotspots;
  if (!h || h.mode !== "git" || !Array.isArray(h.topFiles)) return { status: "no-history", rows: [], touched: 0 };
  if (shallow) return { status: "shallow", rows: [], touched: 0 };
  if (!changed) return { status: "no-diff", rows: [], touched: 0 };

  const ranked = h.topFiles
    .filter((f) => f && typeof f.path === "string" && num(f.hotspotScore) > 0)
    .sort((a, b) => num(b.hotspotScore) - num(a.hotspotScore) || a.path.localeCompare(b.path))
    .slice(0, HOTSPOT_RANK_LIMIT);

  const before = new Map();
  for (const f of Array.isArray(base?.files) ? base.files : []) if (f && typeof f.path === "string") before.set(f.path, num(f.cyclomaticComplexity));

  const known = Array.isArray(base?.files);
  const hits = [];
  ranked.forEach((f, i) => {
    if (!changed.has(f.path) || num(f.commitCount) < HOTSPOT_MIN_COMMITS) return;
    if (known && !before.has(f.path)) return;
    const prior = known ? before.get(f.path) : null;
    const complexity = num(f.cyclomaticComplexity);
    hits.push({
      path: f.path,
      rank: i + 1,
      score: Math.round(num(f.hotspotScore) * 10) / 10,
      commits: Math.round(num(f.commitCount)),
      complexity,
      before: prior,
      delta: prior === null ? null : complexity - prior,
    });
  });
  return { status: "ok", rows: hits.slice(0, HOTSPOT_MAX_ROWS), touched: hits.length };
}
