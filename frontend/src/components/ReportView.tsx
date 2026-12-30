import { useEffect, useMemo, useState, useLayoutEffect } from "react";
import { ApiError, explainFinding, fetchExport, fetchLatestScan, fetchScan, type ExportFormat } from "../lib/api";
import { AuditExport } from "./AuditExport";
import { LanguageBar, formatShare, languageShade, sortLanguages } from "./LanguageBar";
import { SITE } from "../site";
import { describeEntries, describeEntry, groupUnanalyzed } from "../lib/unanalyzed";
import { useAuth } from "../lib/authContext";
import { describeEngineNote } from "../lib/change";
import { ChangeProvider, useChange } from "./ChangeContext";
import { RescanButton } from "./RescanButton";
import { TrendPanel } from "./TrendPanel";
import { BaselinePanel } from "./BaselinePanel";
import { WatchPanel } from "./WatchPanel";
import { ProInterest } from "./ProInterest";
import { trackBadgeCopied } from "../lib/events";
import { buildFindingPrompt, buildGroupPrompt } from "../lib/fixPrompt";
import {
  SCORE_COMPONENTS,
  TIERS,
  formatNumber,
  languageLabel,
  relPath,
  violationsByPath,
  type FileMetrics,
  type FixFirstItem,
  type HotspotReport,
  type DuplicateMatch,
  type ScanReport,
  type Tier,
  type UnanalyzedLanguage,
  type Violation,
} from "../lib/report";

type TabId = "overview" | "languages" | "files" | "findings" | "security" | "duplication" | "scoring";
const TABS: { id: TabId; label: string }[] = [
  { id: "overview", label: "Overview" },
  { id: "languages", label: "By language" },
  { id: "files", label: "Files" },
  { id: "findings", label: "Findings" },
  { id: "security", label: "Security" },
  { id: "duplication", label: "Duplication" },
  { id: "scoring", label: "Scoring" },
];

// Colour never carries meaning alone: every badge also prints its tier name.
const TIER_STYLE: Record<Tier, string> = {
  critical: "bg-rose text-black",
  high: "bg-amber text-black",
  medium: "bg-signal text-black",
  low: "bg-chrome text-ink",
};

const card = "rounded-md border border-line bg-white shadow-soft-sm";

function CountUp({ value }: { value: number }) {
  const [n, setN] = useState(value);
  useLayoutEffect(() => {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      setN(value);
      return;
    }
    setN(0);
    let frame = 0;
    const start = performance.now();
    const tick = (now: number) => {
      const t = Math.min(1, Math.max(0, (now - start) / 800));
      setN(Math.round(value * (1 - (1 - t) ** 3)));
      if (t < 1) frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [value]);
  return <>{n}</>;
}

function TierBadge({ tier }: { tier: Tier }) {
  return (
    <span className={`inline-block rounded-md border border-line px-1.5 py-0.5 font-mono text-[11px] font-black uppercase ${TIER_STYLE[tier]}`}>
      {tier}
    </span>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className={`${card} p-3`}>
      <div className="font-mono text-[11px] font-bold uppercase tracking-widest text-ink/70">{label}</div>
      <div className="mt-1 font-mono text-xl font-black">{value}</div>
    </div>
  );
}

/* ------------------------------ data loading ----------------------------- */

type LoadState =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "ready"; report: ScanReport };

export function ReportView({ scanId, repo, onNewScan }: { scanId: string; repo?: string; onNewScan: () => void }) {
  const [state, setState] = useState<LoadState>({ kind: "loading" });

  useEffect(() => {
    let cancelled = false;
    setState({ kind: "loading" });
    (repo ? fetchLatestScan(repo) : fetchScan(scanId))
      .then((report) => !cancelled && setState({ kind: "ready", report }))
      .catch((err: unknown) => {
        if (cancelled) return;
        setState({ kind: "error", message: err instanceof ApiError ? err.message : "Could not load this report." });
      });
    return () => {
      cancelled = true;
    };
  }, [scanId, repo]);

  if (state.kind === "loading") {
    return (
      <p role="status" className="font-mono text-sm">
        Loading report…
      </p>
    );
  }
  if (state.kind === "error") {
    return (
      <div className="space-y-4">
        <p role="alert" className="rounded-md border border-line bg-rose/25 px-3 py-2 text-sm font-semibold">
          {state.message}
        </p>
        <button type="button" className="rs-btn" onClick={onNewScan}>
          Start a new scan
        </button>
      </div>
    );
  }
  return <ReportBody report={state.report} onNewScan={onNewScan} />;
}

/* --------------------------------- body ---------------------------------- */

/** The comparison with the user's earlier scan is looked up once here and shared with every tab. */
export function ReportBody({ report, onNewScan }: { report: ScanReport; onNewScan: () => void }) {
  return (
    <ChangeProvider report={report}>
      <ReportBodyInner report={report} onNewScan={onNewScan} />
    </ChangeProvider>
  );
}

function ReportBodyInner({ report, onNewScan }: { report: ScanReport; onNewScan: () => void }) {
  const [tab, setTab] = useState<TabId>("overview");
  const p = report.project;
  const created = report.createdAt ? new Date(report.createdAt) : null;
  const securityCount = useMemo(() => report.violations.filter((v) => v.category === "security").length, [report.violations]);
  const findingsCount = useMemo(() => report.violations.filter((v) => v.category !== "security").length, [report.violations]);

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="break-words font-mono text-xl font-black sm:text-2xl">{report.projectName ?? "Single file scan"}</h2>
          <p className="font-mono text-xs text-ink/70">
            {formatNumber(p.filesAnalyzed)} files · {formatNumber(p.codeLines)} code lines
            {created && !Number.isNaN(created.getTime()) ? ` · scanned ${created.toLocaleDateString()}` : ""}
          </p>
        </div>
        <button type="button" className="rs-btn rs-btn-ghost" onClick={onNewScan}>
          New scan
        </button>
      </div>

      <PartialNotice report={report} />
     <details>
        <summary className="rs-btn rs-btn-ghost inline-flex cursor-pointer">Share and export</summary>
        <div className="mt-3 space-y-3">
          <SharePanel report={report} />
          <ExportPanel report={report} />
          <AuditExport report={report} />
        </div>
      </details>

      <div role="tablist" aria-label="Report sections" className="rs-tabs">
        {TABS.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            id={`rs-tab-${t.id}`}
            aria-selected={tab === t.id}
            aria-controls={`rs-panel-${t.id}`}
            onClick={() => setTab(t.id)}
            className="rs-tab"
          >
            {t.label}
            {t.id === "security" && securityCount > 0 ? ` (${formatNumber(securityCount)})` : ""}
            {t.id === "findings" && findingsCount > 0 ? ` (${formatNumber(findingsCount)})` : ""}
          </button>
        ))}
      </div>

      <div role="tabpanel" id={`rs-panel-${tab}`} aria-labelledby={`rs-tab-${tab}`}>
        {tab === "overview" ? <OverviewTab report={report} /> : null}
        {tab === "languages" ? <LanguagesTab report={report} /> : null}
        {tab === "files" ? <FilesTab report={report} /> : null}
        {tab === "findings" ? <FindingsTab report={report} /> : null}
        {tab === "security" ? <SecurityTab report={report} /> : null}
        {tab === "duplication" ? <DuplicationTab report={report} /> : null}
        {tab === "scoring" ? <ScoringTab report={report} /> : null}
      </div>
    </div>
  );
}

/* ------------------------------ partial scan ----------------------------- */

/** Shown on every report that covers a sample instead of the whole repo, so no number is read as a full-repo fact. */
function PartialNotice({ report }: { report: ScanReport }) {
  const partial = report.partial;
  if (!partial) return null;
  const pct = partial.filesTotal > 0 ? Math.round((partial.filesScanned / partial.filesTotal) * 100) : 0;
  return (
    <div role="note" className="rounded-md border border-line bg-signal p-3 font-mono text-xs">
      <p className="font-bold">
        Partial scan: {formatNumber(partial.filesScanned)} of {formatNumber(partial.filesTotal)} source files analyzed ({pct}%)
      </p>
      <p className="mt-1 text-ink/80">
        This repository is too large to finish within the online time limit, so REPO-SIGHT analyzed an even sample of its files. The
        grade, score and counts describe that sample and estimate the whole repo. File lists, duplicates and dependencies cover only
        the sampled files. Partial scans get no README badge and are not compared with earlier scans. Complete scans of large repos
        are planned for the GitHub Action.
      </p>
    </div>
  );
}

/* --------------------------------- share --------------------------------- */

const SCAN_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** README badge snippet. Hidden for private scans and the bundled demo (no real scan id). */
function SharePanel({ report }: { report: ScanReport }) {
  const [copied, setCopied] = useState<"md" | "link" | null>(null);
  const [open, setOpen] = useState(false);
  if (report.visibility === "private" || !SCAN_UUID_RE.test(report.scanId)) return null;
  // A badge must describe the repo, and a partial scan only describes a sample of it.
  if (report.partial) {
    return (
      <p className="rounded-md border border-line bg-white p-3 font-mono text-xs text-ink/70">
        README badges are only offered for complete scans. This one covers a sample of the repository.
      </p>
    );
  }

  const id = report.scanId;
  // A repo scan gets the LIVE badge (follows the latest public scan of the repo) and a stable scorecard link;
  // a single-file scan has no repo, so it keeps the fixed per-scan badge.
  const repoPath = report.repoOwner && report.repoName ? `${report.repoOwner}/${report.repoName}` : null;
  const badgeSrc = repoPath ? `/badge/gh/${repoPath}.svg` : `/api/badge/${id}.svg`;
  const badgeUrl = `${SITE.url}${badgeSrc}`;
  const reportUrl = repoPath ? `${SITE.url}/?repo=${repoPath}` : `${SITE.url}/?scan=${id}`;
  const markdown = `[![Code Health](${badgeUrl})](${reportUrl})`;

  async function copy(kind: "md" | "link", text: string) {
    try {
      await navigator.clipboard.writeText(text);
      if (kind === "md") trackBadgeCopied(id);
      setCopied(kind);
      window.setTimeout(() => setCopied(null), 2000);
    } catch {
      setCopied(null);
    }
  }

  return (
    <div className="rounded-md border border-line bg-white p-3">
      <button
        type="button"
        className="font-mono text-xs font-bold underline"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        {open ? "Hide share options" : "Share this report / add a README badge"}
      </button>
      {open ? (
        <div className="mt-3 space-y-3">
          <img src={badgeSrc} alt="Code health badge preview" height={20} className="block h-5" />
          <label className="block font-mono text-xs font-bold" htmlFor="rs-badge-md">
            README markdown
          </label>
          <textarea
            id="rs-badge-md"
            readOnly
            rows={3}
            value={markdown}
            onFocus={(e) => e.currentTarget.select()}
            className="w-full resize-none rounded-md border border-line bg-chrome p-2 font-mono text-xs"
          />
          <div className="flex flex-wrap gap-2">
            <button type="button" className="rs-btn rs-btn-ghost" onClick={() => void copy("md", markdown)}>
              {copied === "md" ? "Copied" : "Copy markdown"}
            </button>
            <button type="button" className="rs-btn rs-btn-ghost" onClick={() => void copy("link", reportUrl)}>
              {copied === "link" ? "Copied" : "Copy report link"}
            </button>
          </div>
          {repoPath ? (
            <p className="font-mono text-xs text-ink/70">
              The badge follows the latest public scan of this repo, so it updates whenever anyone rescans it, and it shows the scan
              date. It shows grade and score only; the link opens the scorecard. Want it taken down?{" "}
              <a href="/contact.html" className="underline">
                Contact us
              </a>
              .
            </p>
          ) : (
            <p className="font-mono text-xs text-ink/70">
              Anyone with the link can open this report. The badge shows grade and score only.
            </p>
          )}
        </div>
      ) : null}
    </div>
  );
}

/* -------------------------------- overview ------------------------------- */

function OverviewTab({ report }: { report: ScanReport }) {
  const p = report.project;
  const fixFirst = report.fixFirst ?? [];
  const counts = report.tierCounts;
  const securityTotal = report.violations.filter((v) => v.category === "security").length;
  const qualityTotal = report.violations.length - securityTotal;

  return (
    <div className="space-y-6">
     
      <div className="grid gap-4 sm:grid-cols-[auto_1fr]">
        <div className={`${card} flex items-center gap-4 p-4`}>
          <div className="rounded-md border border-line rs-grade bg-signal px-5 py-2 font-mono text-5xl font-black" data-g={p.healthGrade} aria-label={`Grade ${p.healthGrade}`}>
            {p.healthGrade}
          </div>
          <div>
            <div className="font-mono text-2xl font-black"><CountUp value={Math.round(p.healthScore)} />/100</div>
            <div className="font-mono text-xs uppercase tracking-widest text-ink/70">Code health</div>
          </div>
        </div>
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <Stat label="Functions" value={formatNumber(p.functionCount)} />
          <Stat label="Complexity" value={formatNumber(p.cyclomaticComplexity)} />
          <Stat label="Max nesting" value={formatNumber(p.maxNestingDepth)} />
          <Stat
            label="Duplication"
            value={report.duplication ? `${report.duplication.duplicatePercentage.toFixed(1)}%` : "n/a"}
          />
        </div>
      </div>

      <TrendCallout report={report} />
      <TrendPanel report={report} />
      <BaselinePanel report={report} />
      <WatchPanel report={report} />
      <FixNowCard report={report} />
      <ProInterest />
      <LanguageMix report={report} />

      <NotAnalyzed list={report.unanalyzedLanguages ?? []} />

      {counts ? (
        <div className="flex flex-wrap items-center gap-2" aria-label="Findings by severity">
          <div className="rs-sev" aria-hidden="true">
            {TIERS.map((t) => (counts[t] ? <i key={t} data-tier={t} className="rs-grow" style={{ flexGrow: counts[t] }} /> : null))}
          </div>
          {TIERS.map((t) => (
            <span key={t} className="inline-flex items-center gap-1.5 font-mono text-sm">
              <TierBadge tier={t} />
              <strong>{formatNumber(counts[t])}</strong>
            </span>
          ))}
          <span className="font-mono text-xs text-ink/80">
            {formatNumber(report.violations.length)} total = {formatNumber(qualityTotal)} in Findings + {formatNumber(securityTotal)} in Security
          </span>
        </div>
      ) : null}

      <section aria-labelledby="rs-fixfirst">
        <h3 id="rs-fixfirst" className="font-mono text-lg font-black">
          Fix these first
        </h3>
        {fixFirst.length === 0 ? (
          <p className={`${card} mt-3 p-4 text-sm`}>
            Clean run. No findings worth fixing first. Keep an eye on the Scoring tab to see where the score can still improve.
          </p>
        ) : (
          <ol className="mt-3 space-y-4">
            {fixFirst.map((item) => (
              <FixFirstCard key={`${item.rank}-${item.title}`} report={report} item={item} />
            ))}
          </ol>
        )}
      </section>

      <HotspotsCard hotspots={report.hotspots} />
    </div>
  );
}

/* ----------------------------- not analyzed card ------------------------- */

// Source code without an analyzer gets its own card: the grade does not cover it.
// Markup, data, text and images are skipped by design, so they get one quiet line.
function NotAnalyzed({ list }: { list: UnanalyzedLanguage[] }) {
  const groups = useMemo(() => groupUnanalyzed(list), [list]);
  const { code, other } = groups;
  if (code.length === 0 && other.length === 0) return null;
  if (code.length === 0) {
    return (
      <p className="text-sm font-medium text-ink">
        Also skipped (markup, data, text, images): {describeEntries(other)}.
      </p>
    );
  }
  return (
    <section className={`${card} p-4`} aria-labelledby="rs-unanalyzed">
      <h3 id="rs-unanalyzed" className="font-mono text-sm font-black">
        Not analyzed
      </h3>
      <p className="mt-1 text-sm text-ink/80">
        Source code in these languages was found, but REPO-SIGHT has no analyzer for them yet. It is not part of the grade or the findings.
      </p>
      <ul className="mt-3 flex flex-wrap gap-2">
        {code.map((e) => (
          <li key={e.name} className="rounded border border-line bg-paper px-2 py-1 font-mono text-xs">
            {describeEntry(e)}
          </li>
        ))}
      </ul>
      {other.length > 0 ? (
        <p className="mt-3 text-sm font-medium text-ink">Also skipped (markup, data, text, images): {describeEntries(other)}.</p>
      ) : null}
    </section>
  );
}

/* ----------------------------- language mix card ------------------------- */

function LanguageMix({ report }: { report: ScanReport }) {
  const langs = useMemo(() => sortLanguages(report.byLanguage), [report.byLanguage]);
  if (langs.length === 0) return null;
  return (
    <section className={`${card} p-4`} aria-labelledby="rs-langmix">
      <h3 id="rs-langmix" className="font-mono text-sm font-black">
        Language mix
      </h3>
      <p className="mb-3 mt-1 text-sm text-ink/80">
        {langs.length === 1
          ? "All analyzed code is in one language."
          : `${langs.length} languages analyzed, by share of code lines. Details in the By language tab.`}
      </p>
      <LanguageBar langs={langs} />
    </section>
  );
}

/* ------------------------------ fix now card ----------------------------- */

const FIX_NOW_LOCATIONS = 5;

/**
- Critical-fault elevation: non-security findings that are both severe and
- certain (tier high/critical, confidence high), e.g. empty catch blocks that
- swallow failures. Shown above everything else on the Overview so they never
- sit under stylistic noise. Security findings have their own tab and rank in
- Fix First, so they are excluded here. Renders nothing when there are none.
 */
function FixNowCard({ report }: { report: ScanReport }) {
  const groups = useMemo(
    () =>
      groupByRule(
        report.violations,
        (v) => v.category !== "security" && (v.tier === "critical" || v.tier === "high") && v.confidence === "high"
      ),
    [report.violations]
  );
  if (groups.length === 0) return null;

  const total = groups.reduce((n, g) => n + g.items.length, 0);
  return (
    <section className="rounded-md border-2 border-line bg-white shadow-soft-sm" aria-labelledby="rs-fixnow">
      <div className="flex flex-wrap items-center gap-2 border-b border-line bg-rose px-4 py-2 text-black">
        <h3 id="rs-fixnow" className="font-mono text-sm font-black uppercase">
          Fix now
        </h3>
        <span className="font-mono text-xs font-bold">
          {formatNumber(total)} {total === 1 ? "finding" : "findings"} that can hide or cause real failures at run time
        </span>
      </div>
      <ul className="divide-y divide-line">
        {groups.map((g) => (
          <li key={g.ruleId} className="p-4">
            <div className="flex flex-wrap items-center gap-2">
              {g.tier ? <TierBadge tier={g.tier} /> : null}
              <span className="font-mono text-sm font-black">{g.ruleId}</span>
              <span className="font-mono text-xs text-ink/70">
                {formatNumber(g.items.length)} {g.items.length === 1 ? "occurrence" : "occurrences"} in {formatNumber(g.files)}{" "}
                {g.files === 1 ? "file" : "files"}
              </span>
            </div>
            {/* message derives from scanned source; React escapes it. */}
            <p className="mt-2 text-sm">{g.items[0].message}</p>
            <ul className="mt-2 space-y-1 font-mono text-xs">
              {g.items.slice(0, FIX_NOW_LOCATIONS).map((v, i) => (
                <li key={`${v.path}-${v.line}-${i}`} className="break-all">
                  {relPath(v.path)}
                  {v.line > 0 ? `:${v.line}` : ""}
                </li>
              ))}
              {g.items.length > FIX_NOW_LOCATIONS ? (
                <li className="text-ink/70">
                  + {formatNumber(g.items.length - FIX_NOW_LOCATIONS)} more, listed in the Findings tab
                </li>
              ) : null}
            </ul>
          </li>
        ))}
      </ul>
    </section>
  );
}

const HOTSPOT_GIT_LIMIT = 5;

function HotspotsCard({ hotspots }: { hotspots: HotspotReport | undefined }) {
  if (!hotspots) return null;
  const git = hotspots.gitAvailable;
  // Git mode lists every file; only the ones with real churn x complexity matter.
  const rows = git
    ? hotspots.topFiles.filter((f) => f.hotspotScore > 0).slice(0, HOTSPOT_GIT_LIMIT)
    : hotspots.topFiles;
  if (rows.length === 0) return null;

  return (
    <section className={`${card} p-4`} aria-labelledby="rs-hotspots">
      <h3 id="rs-hotspots" className="font-mono text-sm font-black">
        {git ? "Hotspots" : "Most complex files"}
      </h3>
      <p className="mt-1 text-sm text-ink/80">
        {git
          ? "Files that are both complex and changed often. Bugs cluster here."
          : "No git history in this scan, so files are ranked by cyclomatic complexity and nesting depth. Start refactoring here."}
      </p>
      <ol className="mt-3 space-y-2">
        {rows.map((f, i) => (
          <li key={f.path} className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
            <span className="font-mono text-sm font-black">#{i + 1}</span>
            <span className="break-all font-mono text-xs">{relPath(f.path)}</span>
            <span className="font-mono text-[11px] text-ink/70">
              complexity {formatNumber(f.cyclomaticComplexity)}
              {typeof f.maxNestingDepth === "number" ? ` · nesting ${formatNumber(f.maxNestingDepth)}` : ""}
              {git ? ` · ${formatNumber(f.commitCount)} ${f.commitCount === 1 ? "commit" : "commits"}` : ""}
            </span>
          </li>
        ))}
      </ol>
    </section>
  );
}

function FixFirstCard({ report, item }: { report: ScanReport; item: FixFirstItem }) {
  return (
    <li className={`${card} p-4`}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-mono text-sm font-black">#{item.rank}</span>
        <TierBadge tier={item.tier} />
        <span className="font-mono text-[11px] uppercase text-ink/70">{item.confidence} confidence</span>
        {item.demoted ? <span className="font-mono text-[11px] uppercase text-ink/70">· test or fixture path, ranked lower</span> : null}
        <span className="font-mono text-[11px] text-ink/70">
          · {formatNumber(item.count)} {item.count === 1 ? "occurrence" : "occurrences"} in {formatNumber(item.affectedFiles)}{" "}
          {item.affectedFiles === 1 ? "file" : "files"}
        </span>
      </div>
      <h4 className="mt-2 text-base font-black">{item.title}</h4>
      <dl className="mt-2 space-y-2 text-sm">
        {item.what ? (
          <div>
            <dt className="font-mono text-[11px] font-bold uppercase tracking-widest text-ink/70">What is wrong</dt>
            <dd>{item.what}</dd>
          </div>
        ) : null}
        {item.why ? (
          <div>
            <dt className="font-mono text-[11px] font-bold uppercase tracking-widest text-ink/70">Why it matters</dt>
            <dd>{item.why}</dd>
          </div>
        ) : null}
        {item.fix ? (
          <div>
            <dt className="font-mono text-[11px] font-bold uppercase tracking-widest text-ink/70">How to fix it</dt>
            <dd>{item.fix}</dd>
          </div>
        ) : null}
      </dl>
      {item.caveat ? <p className="mt-2 text-xs italic text-ink/70">{item.caveat}</p> : null}
      <div className="mt-3">
        <CopyPromptButton build={() => buildGroupPrompt(report, item)} label="Copy fix prompt for all occurrences" />
      </div>
      {item.locations.length > 0 ? (
        <ul className="mt-3 space-y-0.5 font-mono text-xs">
          {item.locations.map((l, i) => (
            <li key={`${l.path}-${l.line}-${i}`} className="break-all">
              {relPath(l.path)}
              {l.line > 0 ? `:${l.line}` : ""}
            </li>
          ))}
        </ul>
      ) : null}
    </li>
  );
}

/* -------------------------------- languages ------------------------------ */

function LanguagesTab({ report }: { report: ScanReport }) {
  const langs = useMemo(() => sortLanguages(report.byLanguage), [report.byLanguage]);
  const total = langs.reduce((s, l) => s + l.codeLines, 0) || 1;

  if (langs.length === 0) return <p className="text-sm">No per-language data in this report.</p>;

  return (
    <div className="space-y-5">
      <LanguageBar langs={langs} showLegend={false} />
      <div className="overflow-x-auto">
        <table className="w-full min-w-[34rem] rounded-md border border-line bg-white text-left text-sm">
          <thead className="bg-chrome font-mono text-xs uppercase">
            <tr>
              <th className="p-2">Language</th>
              <th className="p-2 text-right">Share</th>
              <th className="p-2 text-right">Files</th>
              <th className="p-2 text-right">Code lines</th>
              <th className="p-2 text-right">Functions</th>
              <th className="p-2 text-right">Complexity</th>
              <th className="p-2 text-right">Max nesting</th>
            </tr>
          </thead>
          <tbody className="font-mono">
            {langs.map((l, i) => (
              <tr key={l.language} className="border-t border-line/30">
                <td className="p-2">
                  <span className={`mr-2 inline-block h-3 w-3 border border-line align-middle ${languageShade(i)}`} aria-hidden="true" />
                  {languageLabel(l.language)}
                </td>
                <td className="p-2 text-right">{formatShare(l.codeLines, total)}</td>
                <td className="p-2 text-right">{formatNumber(l.fileCount)}</td>
                <td className="p-2 text-right">{formatNumber(l.codeLines)}</td>
                <td className="p-2 text-right">{formatNumber(l.functionCount)}</td>
                <td className="p-2 text-right">{formatNumber(l.cyclomaticComplexity)}</td>
                <td className="p-2 text-right">{l.maxNestingDepth}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/* ---------------------------------- files -------------------------------- */

type SortKey = "issues" | "complexity" | "nesting" | "lines";
const PAGE = 50;
const FINDINGS_PER_FILE = 50;

function FilesTab({ report }: { report: ScanReport }) {
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<SortKey>("issues");
  const [shown, setShown] = useState(PAGE);
  const [open, setOpen] = useState<string | null>(null);

  const byPath = useMemo(() => violationsByPath(report.violations), [report.violations]);

  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    const issues = (f: FileMetrics) => byPath.get(f.path)?.length ?? 0;
    const value: Record<SortKey, (f: FileMetrics) => number> = {
      issues,
      complexity: (f) => f.cyclomaticComplexity,
      nesting: (f) => f.maxNestingDepth,
      lines: (f) => f.codeLines,
    };
    return report.files
      .filter((f) => !q || relPath(f.path).toLowerCase().includes(q))
      .sort((a, b) => value[sort](b) - value[sort](a) || b.cyclomaticComplexity - a.cyclomaticComplexity);
  }, [report.files, byPath, query, sort]);

  const maxFindings = Math.max(1, ...rows.map((f) => byPath.get(f.path)?.length ?? 0));

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3">
        <div className="min-w-[12rem] flex-1">
          <label htmlFor="rs-file-filter" className="block font-mono text-xs font-bold uppercase tracking-widest">
            Filter by path
          </label>
          <input
            id="rs-file-filter"
            type="search"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setShown(PAGE);
            }}
            className="w-full rounded-md border border-line bg-white px-3 py-2 font-mono text-sm"
            placeholder="auth, .py, src/api…"
          />
        </div>
        <div>
          <label htmlFor="rs-file-sort" className="block font-mono text-xs font-bold uppercase tracking-widest">
            Sort by
          </label>
          <select
            id="rs-file-sort"
            value={sort}
            onChange={(e) => setSort(e.target.value as SortKey)}
            className="rounded-md border border-line bg-white px-3 py-2 font-mono text-sm"
          >
            <option value="issues">Most findings</option>
            <option value="complexity">Highest complexity</option>
            <option value="nesting">Deepest nesting</option>
            <option value="lines">Most code lines</option>
          </select>
        </div>
      </div>

      {rows.length === 0 ? (
        <p className={`${card} p-4 text-sm`}>No files match that filter.</p>
      ) : (
        <ul className="space-y-2">
          {rows.slice(0, shown).map((f) => {
            const findings = byPath.get(f.path) ?? [];
            const isOpen = open === f.path;
            const panelId = `rs-file-${f.path}`;
            return (
              <li key={f.path} className={card}>
                <span aria-hidden="true" className="rs-heat" style={{ transform: `scaleX(${findings.length / maxFindings})` }} />
                <button
                  type="button"
                  aria-expanded={isOpen}
                  aria-controls={panelId}
                  onClick={() => setOpen(isOpen ? null : f.path)}
                  className="flex w-full flex-wrap items-center gap-x-4 gap-y-1 p-3 text-left hover:bg-chrome"
                >
                  <span className="min-w-0 flex-1 break-all font-mono text-sm font-bold">{relPath(f.path)}</span>
                  <span className="font-mono text-xs">{languageLabel(f.language)}</span>
                  <span className="font-mono text-xs">{formatNumber(f.codeLines)} lines</span>
                  <span className="font-mono text-xs">CC {f.cyclomaticComplexity}</span>
                  <span className="font-mono text-xs">nest {f.maxNestingDepth}</span>
                  <span className="font-mono text-xs font-black">
                    {findings.length} {findings.length === 1 ? "finding" : "findings"}
                  </span>
                </button>
                {isOpen ? (
                  <div id={panelId} className="border-t border-line p-3">
                    {findings.length === 0 ? (
                      <p className="text-sm">No findings in this file.</p>
                    ) : (
                      <FindingList report={report} findings={findings} />
                    )}
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}

      {rows.length > shown ? (
        <button type="button" className="rs-btn rs-btn-ghost" onClick={() => setShown((n) => n + PAGE)}>
          Show more ({rows.length - shown} left)
        </button>
      ) : null}
    </div>
  );
}

function FindingList({ report, findings }: { report: ScanReport; findings: Violation[] }) {
  const rank = (v: Violation) => (v.tier ? TIERS.indexOf(v.tier) : TIERS.length);
  const sorted = [...findings].sort((a, b) => rank(a) - rank(b) || a.line - b.line);
  return (
    <ul className="space-y-2">
      {sorted.slice(0, FINDINGS_PER_FILE).map((v, i) => (
        <li key={`${v.ruleId}-${v.line}-${i}`} className="flex flex-wrap items-start gap-2 text-sm">
          {v.tier ? <TierBadge tier={v.tier} /> : null}
          <span className="font-mono text-xs">{v.line > 0 ? `line ${v.line}` : "file-level"}</span>
          <span className="font-mono text-xs text-ink/70">{v.ruleId}</span>
          {/* v.message derives from scanned source; React escapes it, never render as HTML. */}
          <span className="min-w-0 flex-1 basis-full sm:basis-auto">{v.message}</span>
          <div className="basis-full">
            <FindingActions report={report} v={v} />
          </div>
        </li>
      ))}
      {sorted.length > FINDINGS_PER_FILE ? (
        <li className="font-mono text-xs text-ink/70">+ {sorted.length - FINDINGS_PER_FILE} more in this file</li>
      ) : null}
    </ul>
  );
}

/* -------------------- fix prompts + machine-readable export -------------------- */

/** Copies text the user pastes into their own coding assistant. Built on click, never sent anywhere. */
function CopyPromptButton({ build, label = "Copy fix prompt" }: { build: () => string; label?: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  async function copy() {
    try {
      await navigator.clipboard.writeText(build());
      setState("copied");
    } catch {
      setState("failed");
    }
    window.setTimeout(() => setState("idle"), 2000);
  }
  return (
    <>
      <button
        type="button"
        className="rounded-md border border-line bg-white px-2 py-0.5 font-mono text-[11px] font-bold hover:bg-chrome"
        onClick={() => void copy()}
      >
        {state === "copied" ? "Copied" : state === "failed" ? "Copy failed" : label}
      </button>
      <span role="status" className="sr-only">
        {state === "copied" ? "Fix prompt copied to the clipboard" : ""}
      </span>
    </>
  );
}

/** Text, not just colour: a finding the active comparison did not have. */
function NewBadge() {
  const { label } = useChange();
  return (
    <span
      title={`Not present ${label}`}
      className="rounded-md border border-amber px-1.5 py-0.5 font-mono text-[11px] font-black uppercase tracking-wide"
    >
      New
    </span>
  );
}

/** Checkbox and (with more than one comparison) a picker for the "only new findings" view. Shared by the Findings and Security tabs. */
function NewFilter() {
  const { source, sources, setSource, onlyNew, setOnlyNew, newCount, label } = useChange();
  if (!source) return null;
  return (
    <div className="space-y-1 rounded-md border border-line p-3 text-sm">
      <div className="flex flex-wrap items-center gap-3">
        <label className="flex items-center gap-2 font-semibold">
          <input type="checkbox" checked={onlyNew} onChange={(e) => setOnlyNew(e.target.checked)} />
          Show only new findings
        </label>
        {sources.length > 1 ? (
          <select
            aria-label="Compare against"
            value={source}
            onChange={(e) => setSource(e.target.value as typeof source)}
            className="rounded-md border border-line bg-white px-2 py-1 font-mono text-xs"
          >
            {sources.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        ) : null}
        <span className="font-mono text-xs">
          {formatNumber(newCount)} new {label}
        </span>
      </div>
      <p className="text-xs text-ink/80">
        New is matched by fingerprint, so a finding that only moved lines is not new. A renamed function or a moved file reads as one fixed and one new.
      </p>
    </div>
  );
}

/** Per-finding actions: copy a fix prompt (free, in the browser) and, when available, the AI explanation. */
function FindingActions({ report, v }: { report: ScanReport; v: Violation }) {
  const { isNew } = useChange();
  return (
    <div className="mt-1 flex flex-wrap items-start gap-2 font-sans">
      {isNew(v) ? <NewBadge /> : null}
      <CopyPromptButton build={() => buildFindingPrompt(report, v)} />
      <ExplainButton report={report} v={v} />
    </div>
  );
}

function saveBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function exportFileName(report: ScanReport, format: ExportFormat): string {
  const slug = (report.projectName ?? "scan").toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "scan";
  return `repo-sight-${slug}-${report.scanId.slice(0, 8)}.${format}`;
}

function ExportPanel({ report }: { report: ScanReport }) {
  const [busy, setBusy] = useState<ExportFormat | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The bundled demo report has no stored scan behind it, so there is nothing to export.
  if (!SCAN_UUID_RE.test(report.scanId)) return null;

  async function run(format: ExportFormat) {
    setBusy(format);
    setError(null);
    try {
      saveBlob(await fetchExport(report.scanId, format), exportFileName(report, format));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not export this report.");
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="rounded-md border border-line bg-white p-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-mono text-xs font-bold">Export for tools and coding assistants</span>
        {(["sarif", "json"] as const).map((f) => (
          <button key={f} type="button" className="rs-btn rs-btn-ghost" disabled={busy !== null} onClick={() => void run(f)}>
            {busy === f ? "Preparing…" : f === "sarif" ? "Download SARIF" : "Download JSON"}
          </button>
        ))}
      </div>
      <p className="mt-2 font-mono text-xs text-ink/70">
        SARIF loads into GitHub code scanning. JSON is the full report with repo-relative paths. Every finding carries a fingerprint that stays
        the same when its line moves.
      </p>
      <div aria-live="polite">{error ? <p className="mt-1 text-xs font-semibold">{error}</p> : null}</div>
    </div>
  );
}

/* ---------------------- before/after + AI explanation -------------------- */

function TrendCallout({ report }: { report: ScanReport }) {
  const { ready, user, openAccount } = useAuth();
  const { delta, settled } = useChange();
  const isRepoScan = Boolean(report.repoOwner && report.projectName);

  if (delta) {
    const d = delta;
    const arrow = d.scoreDelta > 0 ? "up" : d.scoreDelta < 0 ? "down" : "unchanged";
    const head =
      d.scoreDelta === 0
        ? `Health score unchanged at ${d.currentScore}/100 since your last scan`
        : `Health score ${arrow} ${Math.abs(d.scoreDelta)} ${Math.abs(d.scoreDelta) === 1 ? "point" : "points"} (${d.previousScore} → ${d.currentScore}) since your last scan`;
    const parts: string[] = [];
    if (d.resolved > 0) parts.push(`${formatNumber(d.resolved)} ${d.resolved === 1 ? "finding" : "findings"} resolved`);
    if (d.added > 0) parts.push(`${formatNumber(d.added)} new ${d.added === 1 ? "finding" : "findings"}`);
    if (d.resolvedSecurity > 0) parts.push(`${formatNumber(d.resolvedSecurity)} security ${d.resolvedSecurity === 1 ? "issue" : "issues"} fixed`);
    if (d.addedSecurity > 0) parts.push(`${formatNumber(d.addedSecurity)} new security ${d.addedSecurity === 1 ? "issue" : "issues"}`);
    if (d.filesSimpler > 0) parts.push(`${formatNumber(d.filesSimpler)} ${d.filesSimpler === 1 ? "file" : "files"} simpler`);
    if (d.filesMoreComplex > 0) parts.push(`${formatNumber(d.filesMoreComplex)} ${d.filesMoreComplex === 1 ? "file" : "files"} more complex`);
    const worse = d.scoreDelta < 0 || d.added > d.resolved || d.addedSecurity > 0;
    const prevDate = d.previousDate ? new Date(d.previousDate) : null;
    return (
      <section className={`rounded-md border border-line p-4 shadow-soft-sm ${worse ? "bg-amber/25" : "bg-white"}`} aria-label="Change since your previous scan">
        <h3 className="font-mono text-sm font-black">{worse ? "Heads up: since your last scan" : "Progress since your last scan"}</h3>
        <p className="mt-1 text-sm">
          {head}
          {parts.length ? `: ${parts.join(", ")}` : ""}.
          {prevDate && !Number.isNaN(prevDate.getTime()) ? ` Previous scan: ${prevDate.toLocaleDateString()}.` : ""}
        </p>
        {d.mostComplexFile ? (
          <p className="mt-1 break-all font-mono text-xs">
            Biggest complexity jump: {d.mostComplexFile.path} (+{d.mostComplexFile.delta})
          </p>
        ) : null}
        {d.engineNote ? <p className="mt-1 text-xs">{describeEngineNote(d.engineNote, d.currentEngine, d.previousEngine)}</p> : null}
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <RescanButton report={report} label="Rescan now" />
        </div>
      </section>
    );
  }

  if (user && isRepoScan && settled) {
    return (
      <section className="rounded-md border border-dashed border-line p-3" aria-label="Rescan this repository">
        <p className="text-sm">
          Fixed some things? Rescan this repo and REPO-SIGHT shows what changed since this scan.
          {report.partial ? " Comparisons need two full scans, and this one covered only part of the repo." : ""}
        </p>
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <RescanButton report={report} label="Rescan now" />
        </div>
      </section>
    );
  }

  if (ready && !user && isRepoScan) {
    return (
      <p className="rounded-md border border-dashed border-line p-3 text-sm">
        Fixed some things? Rescan this repo while signed in and REPO-SIGHT shows what improved since this scan.{" "}
        <button type="button" className="font-bold underline" onClick={() => openAccount("signin")}>
          Sign in
        </button>
      </p>
    );
  }
  return null;
}

type ExplainState = { kind: "idle" } | { kind: "loading" } | { kind: "done"; text: string } | { kind: "error"; message: string; quota: boolean };

/** Only offered for repo scans (the server re-reads the file from GitHub) and findings with a real line. */
function ExplainButton({ report, v }: { report: ScanReport; v: Violation }) {
  const { user, openAccount } = useAuth();
  const [state, setState] = useState<ExplainState>({ kind: "idle" });
  const { repoOwner, repoName, repoBranch } = report;
  if (!repoOwner || !repoName || !repoBranch || v.line < 1) return null;

  async function run() {
    if (!user) {
      openAccount("signin");
      return;
    }
    setState({ kind: "loading" });
    try {
      const text = await explainFinding({ repoOwner: repoOwner!, repoName: repoName!, repoBranch: repoBranch! }, v, relPath(v.path));
      setState({ kind: "done", text });
    } catch (err) {
      setState({
        kind: "error",
        message: err instanceof ApiError ? err.message : "Could not generate an explanation.",
        quota: err instanceof ApiError && err.code === "quota_exceeded",
      });
    }
  }

  return (
    <div className="mt-1 font-sans">
      {state.kind === "idle" || state.kind === "error" ? (
        <button type="button" className="rounded-md border border-line bg-white px-2 py-0.5 font-mono text-[11px] font-bold hover:bg-chrome" onClick={run}>
          {user ? "Explain this finding" : "Sign in to explain"}
        </button>
      ) : null}
      <div aria-live="polite">
        {state.kind === "loading" ? <p className="font-mono text-xs">Asking for an explanation…</p> : null}
        {/* Model output is untrusted text: rendered as plain text, never as HTML. */}
        {state.kind === "done" ? (
          <p className="mt-1 whitespace-pre-wrap rounded-md border border-line bg-chrome p-2 text-xs leading-relaxed">{state.text}</p>
        ) : null}
        {state.kind === "error" ? (
          <p className="mt-1 text-xs font-semibold">
            {state.message}
            {state.quota ? (
              <>
                {" "}
                <a href="/pricing.html" className="font-bold underline">
                  See plans
                </a>
              </>
            ) : null}
          </p>
        ) : null}
      </div>
    </div>
  );
}

/* -------------------------------- security ------------------------------- */

const LOCATIONS_PER_RULE = 10;

interface RuleGroup {
  ruleId: string;
  items: Violation[];
  rank: number;
  tier: Tier | undefined;
  files: number;
}

/** One group per rule: worst tier first, then most occurrences. Shared by the Security and Findings tabs. */
function groupByRule(violations: Violation[], include: (v: Violation) => boolean): RuleGroup[] {
  const byRule = new Map<string, Violation[]>();
  for (const v of violations) {
    if (!include(v)) continue;
    const list = byRule.get(v.ruleId);
    if (list) list.push(v);
    else byRule.set(v.ruleId, [v]);
  }
  const tierRank = (v: Violation) => (v.tier ? TIERS.indexOf(v.tier) : TIERS.length);
  return [...byRule.entries()]
    .map(([ruleId, items]) => ({
      ruleId,
      items: [...items].sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line),
      rank: Math.min(...items.map(tierRank)),
      tier: items.map((i) => i.tier).find((t): t is Tier => !!t),
      files: new Set(items.map((i) => i.path)).size,
    }))
    .sort((a, b) => a.rank - b.rank || b.items.length - a.items.length);
}

/* -------------------------------- findings ------------------------------- */

// Rules with this many occurrences or more start collapsed so one noisy rule
// cannot bury the rest of the list.
const GROUP_COLLAPSE_AT = 4;
const GROUP_LOCATIONS = 25;

function FindingsTab({ report }: { report: ScanReport }) {
  const { onlyNew, isNew, label } = useChange();
  const groups = useMemo(
    () => groupByRule(report.violations, (v) => v.category !== "security" && (!onlyNew || isNew(v))),
    [report.violations, onlyNew, isNew],
  );

  if (groups.length === 0 && onlyNew) {
    return (
      <div className="space-y-4">
        <NewFilter />
        <p className={`${card} p-4 text-sm font-semibold`}>No new code-quality findings {label}.</p>
      </div>
    );
  }
  if (groups.length === 0) {
    return (
      <div className={`${card} space-y-2 p-4 text-sm`}>
        <p className="font-semibold">No findings.</p>
        <p>None of REPO-SIGHT's code-quality rules fired in the analyzed files. Security checks have their own tab.</p>
      </div>
    );
  }

  const total = groups.reduce((n, g) => n + g.items.length, 0);
  const securityTotal = report.violations.filter((v) => v.category === "security").length;
  return (
    <div className="space-y-4">
      <NewFilter />
      <p className="text-sm">
        {formatNumber(total)} {total === 1 ? "finding" : "findings"} across {formatNumber(groups.length)}{" "}
        {groups.length === 1 ? "rule" : "rules"}, grouped by rule so repeated notices stay out of the way.{" "}
        {securityTotal > 0
          ? `${formatNumber(securityTotal)} security ${securityTotal === 1 ? "issue is" : "issues are"} counted separately in the Security tab.`
          : "Security issues are counted separately in the Security tab."}
      </p>
      <ul className="space-y-3">
        {groups.map((g) => {
          // Messages for one rule can differ per hit (names, numbers); only repeat them per row when they do.
          const varied = g.items.some((v) => v.message !== g.items[0].message);
          return (
            <li key={g.ruleId} className={card}>
              <details open={g.items.length < GROUP_COLLAPSE_AT} className="group p-4">
                <summary className="flex cursor-pointer list-none flex-wrap items-center gap-2 [&::-webkit-details-marker]:hidden">
                  <span aria-hidden="true" className="font-mono text-xs transition-transform group-open:rotate-90">
                    ▸
                  </span>
                  {g.tier ? <TierBadge tier={g.tier} /> : null}
                  <span className="font-mono text-sm font-black">{g.ruleId}</span>
                  <span className="font-mono text-xs text-ink/70">
                    {formatNumber(g.items.length)} {g.items.length === 1 ? "occurrence" : "occurrences"} in {formatNumber(g.files)}{" "}
                    {g.files === 1 ? "file" : "files"}
                  </span>
                </summary>
                {/* message derives from scanned source; React escapes it. */}
                {varied ? null : <p className="mt-2 text-sm">{g.items[0].message}</p>}
                <ul className="mt-3 space-y-1 font-mono text-xs">
                  {g.items.slice(0, GROUP_LOCATIONS).map((v, i) => (
                    <li key={`${v.path}-${v.line}-${i}`} className="break-all">
                      {relPath(v.path)}
                      {v.line > 0 ? `:${v.line}` : ""}
                      {varied ? <span className="ml-2 font-sans text-ink/80">{v.message}</span> : null}
                      <FindingActions report={report} v={v} />
                    </li>
                  ))}
                  {g.items.length > GROUP_LOCATIONS ? (
                    <li className="text-ink/70">+ {formatNumber(g.items.length - GROUP_LOCATIONS)} more</li>
                  ) : null}
                </ul>
              </details>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/* -------------------------------- security (grouping) -------------------- */

function SecurityTab({ report }: { report: ScanReport }) {
  const { onlyNew, isNew, label } = useChange();
  const groups = useMemo(
    () => groupByRule(report.violations, (v) => v.category === "security" && (!onlyNew || isNew(v))),
    [report.violations, onlyNew, isNew],
  );

  if (groups.length === 0 && onlyNew) {
    return (
      <div className="space-y-4">
        <NewFilter />
        <p className={`${card} p-4 text-sm font-semibold`}>No new security findings {label}.</p>
      </div>
    );
  }
  if (groups.length === 0) {
    return (
      <div className={`${card} space-y-2 p-4 text-sm`}>
        <p className="font-semibold">No security findings.</p>
        <p>
          REPO-SIGHT's security rules found nothing in the analyzed files. These are static pattern checks (hardcoded secrets,
          injection, unsafe crypto and similar), so a clean result is encouraging but not proof the code is safe.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <NewFilter />
      <p className="text-sm">
        {formatNumber(groups.reduce((n, g) => n + g.items.length, 0))} potential security issues across {formatNumber(groups.length)}{" "}
        {groups.length === 1 ? "rule" : "rules"}. These are static pattern matches: review each in context before acting.
      </p>
      <ul className="space-y-3">
        {groups.map((g) => (
          <li key={g.ruleId} className={`${card} p-4`}>
            <div className="flex flex-wrap items-center gap-2">
              {g.tier ? <TierBadge tier={g.tier} /> : null}
              <span className="font-mono text-sm font-black">{g.ruleId}</span>
              <span className="font-mono text-xs text-ink/70">
                {formatNumber(g.items.length)} {g.items.length === 1 ? "occurrence" : "occurrences"} in {formatNumber(g.files)}{" "}
                {g.files === 1 ? "file" : "files"}
              </span>
            </div>
            {/* message derives from scanned source; React escapes it. */}
            <p className="mt-2 text-sm">{g.items[0].message}</p>
            <ul className="mt-3 space-y-0.5 font-mono text-xs">
              {g.items.slice(0, LOCATIONS_PER_RULE).map((v, i) => (
                <li key={`${v.path}-${v.line}-${i}`} className="break-all">
                  {relPath(v.path)}
                  {v.line > 0 ? `:${v.line}` : ""}
                  <FindingActions report={report} v={v} />
                </li>
              ))}
              {g.items.length > LOCATIONS_PER_RULE ? (
                <li className="text-ink/70">+ {formatNumber(g.items.length - LOCATIONS_PER_RULE)} more</li>
              ) : null}
            </ul>
          </li>
        ))}
      </ul>
    </div>
  );
}

/* ------------------------------- duplication ----------------------------- */

const MATCH_PAGE = 20;

function DuplicationTab({ report }: { report: ScanReport }) {
  const [shown, setShown] = useState(MATCH_PAGE);
  const dup = report.duplication;
  const matches = useMemo<DuplicateMatch[]>(
    () => [...(dup?.matches ?? [])].sort((a, b) => b.lineCount - a.lineCount),
    [dup?.matches],
  );

  if (!dup) return <p className="text-sm">This report has no duplication data.</p>;

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 sm:max-w-md">
        <Stat label="Duplicated" value={`${dup.duplicatePercentage.toFixed(1)}%`} />
        <Stat label="Duplicated lines" value={formatNumber(dup.duplicateLineCount)} />
      </div>
      {matches.length === 0 ? (
        <p className={`${card} p-4 text-sm`}>No duplicated blocks found.</p>
      ) : (
        <>
          <p className="text-sm">
            Largest duplicated blocks first. Extract shared code into one function or module and call it from both places.
          </p>
          <ul className="space-y-2">
            {matches.slice(0, shown).map((m, i) => (
              <li key={`${m.pathA}-${m.lineStartA}-${m.pathB}-${m.lineStartB}-${i}`} className={`${card} p-3`}>
                <div className="font-mono text-xs font-black">{formatNumber(m.lineCount)} lines</div>
                <div className="mt-1 break-all font-mono text-xs">
                  {relPath(m.pathA)}:{m.lineStartA}-{m.lineEndA}
                </div>
                <div className="break-all font-mono text-xs text-ink/70">
                  ↔ {relPath(m.pathB)}:{m.lineStartB}-{m.lineEndB}
                </div>
              </li>
            ))}
          </ul>
          {matches.length > shown ? (
            <button type="button" className="rs-btn rs-btn-ghost" onClick={() => setShown((n) => n + MATCH_PAGE)}>
              Show more ({matches.length - shown} left)
            </button>
          ) : null}
        </>
      )}
    </div>
  );
}

/* --------------------------------- scoring ------------------------------- */

function ScoringTab({ report }: { report: ScanReport }) {
  const p = report.project;
  const b = p.scoreBreakdown;
  if (!b) return <p className="text-sm">This report has no score breakdown.</p>;

  const parts = SCORE_COMPONENTS.map((c) => ({ ...c, score: Math.max(0, Math.min(100, b[c.key] ?? 0)) }));
  const weakest = [...parts].sort((a, c) => (100 - a.score) * a.weight - (100 - c.score) * c.weight).reverse()[0];

  return (
    <div className="space-y-5">
      <p className="text-sm">
        The health score is a weighted blend of five measures. Each is scored 0 to 100; the weight shows how much it moves the total.
        {weakest && weakest.score < 100 ? (
          <>
            {" "}
            Biggest gain available: <strong>{weakest.title.toLowerCase()}</strong>.
          </>
        ) : null}
      </p>
      <ul className="space-y-4">
        {parts.map((c) => (
          <li key={c.key} className={`${card} p-4`}>
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h3 className="font-mono text-sm font-black">{c.title}</h3>
              <span className="font-mono text-xs text-ink/70">weight {Math.round(c.weight * 100)}%</span>
            </div>
            <div
              className="mt-2 h-3 w-full rounded-md border border-line bg-chrome"
              role="meter"
              aria-label={`${c.title} score`}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(c.score)}
            >
               <div className="rs-grow h-full bg-signal" style={{ width: `${c.score}%` }} />
            </div>
            <p className="mt-2 font-mono text-xs">{Math.round(c.score)}/100 · {c.describe(p)}</p>
            {c.score < 100 ? <p className="mt-1 text-sm">{c.tip}</p> : null}
          </li>
        ))}
      </ul>
    </div>
  );
}
