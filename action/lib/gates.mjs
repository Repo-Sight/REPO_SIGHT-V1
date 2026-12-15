// action/lib/gates.mjs
//
// REPO-SIGHT gates (V3 plan, item 8): decides pass or fail. Pure: no I/O, never throws on junk.
//
// What blocks, and what deliberately does not:
//   * `no_new_cycles` fails when the change adds a dependency cycle or lets one swallow a file or another
//     cycle (api/_lib/cycles.js cycleChanges). Cycles that were already there are not counted.
//   * Only NEW findings (not in the base, matched by fingerprint) can block. Old debt is a warning at
//     most, because failing every old function teaches people to ignore the check.
//   * The default bar is a critical finding the engine is highly sure about (token-based engine: one
//     wrong block ends trust). `rules: block` lets a team raise a specific rule to a hard stop.
//   * A function-length failure needs the function to be touched by this change (it holds an added
//     line) and either to have crossed the limit or to have grown past it.
//   * Findings and long functions in test or fixture paths (the same paths Fix First ranks lower, see
//     api/_lib/demote.js and `demote:` in repo-sight.yml) never block unless `gate_tests: true`. They
//     still count as warnings, so nothing is hidden. A PR that adds `InsecureSkipVerify: true` to a
//     `_test.go` file is real, but not a reason to stop a merge.
import { isDemotedPath } from "../../api/_lib/demote.js";
import { compileRuleGlob, pathMatcher } from "./glob.mjs";

const RANK = { high: 3, medium: 2, low: 1 };
const rank = (c) => RANK[c] ?? 1;
const MAX_ITEMS = 10;

const compiled = new WeakMap();
function compiledRules(config) {
  let c = compiled.get(config);
  if (!c) {
    c = { list: (config.rules ?? []).map((r) => ({ ...r, exact: !r.pattern.includes("*"), match: compileRuleGlob(r.pattern) })), cache: new Map() };
    compiled.set(config, c);
  }
  return c;
}

/** "skip" | "warn" | "block" | null for a rule id. An exact id beats a pattern; earlier beats later. */
export function ruleMode(config, ruleId) {
  if (!config) return null;
  const id = String(ruleId ?? "");
  const { list, cache } = compiledRules(config);
  if (cache.has(id)) return cache.get(id);
  const mode = (list.find((r) => r.exact && r.pattern === id) ?? list.find((r) => !r.exact && r.match(id)))?.mode ?? null;
  cache.set(id, mode);
  return mode;
}

const demotedChecks = new WeakMap();

/** true when `path` is a test or fixture path for this config: the built-in rule (unless
 *  `demote_tests: false`) or one of the `demote:` globs. The same test Fix First uses to rank lower. */
export function isGateDemoted(config, path) {
  if (!config || typeof path !== "string") return false;
  let check = demotedChecks.get(config);
  if (!check) {
    const extra = config.demote?.length ? pathMatcher(config.demote) : null;
    check = (p) => (config.demoteTests !== false && isDemotedPath(p)) || (extra !== null && extra(p) === true);
    demotedChecks.set(config, check);
  }
  return check(path);
}

/** Drops findings of `skip` rules from a RAW report (before enrichReport). -> how many were dropped. */
export function dropSkippedRules(report, config) {
  if (!config || !Array.isArray(report?.violations) || !config.rules?.some((r) => r.mode === "skip")) return 0;
  const before = report.violations.length;
  report.violations = report.violations.filter((v) => ruleMode(config, v?.ruleId) !== "skip");
  return before - report.violations.length;
}

// ---- functions the change touched ------------------------------------------------------------------

function byPath(report) {
  const map = new Map();
  for (const f of Array.isArray(report?.files) ? report.files : []) {
    if (f && typeof f.path === "string" && Array.isArray(f.functions)) map.set(f.path, f.functions.filter((fn) => fn && Number.isInteger(fn.startLine) && Number.isInteger(fn.endLine)));
  }
  return map;
}

const touches = (added, fn) => {
  for (let line = fn.startLine; line <= fn.endLine && line - fn.startLine < 5000; line += 1) if (added.has(line)) return true;
  return false;
};

/**
- Functions longer than `limit` that the change touched, each with a verdict:
-   crossed  not over the limit before (or new)      worse  already over and grew      old  over, touched, not longer
- `added` is parseUnifiedDiff(...).files: Map<path, { added: Set<line>, isNew }>. Functions are matched
- to the base by name and by order among functions of the same name in the same file; a file that
- moved (a rename shows as a new file) has no counterpart, so its long functions read as crossed.
 */
export function longChangedFunctions({ head, base, added, limit }) {
  const baseFns = byPath(base);
  const out = [];
  for (const [path, fns] of byPath(head)) {
    const info = added.get(path);
    if (!info) continue;
    const baseSame = (baseFns.get(path) ?? []).slice().sort((a, b) => a.startLine - b.startLine);
    const headSorted = fns.slice().sort((a, b) => a.startLine - b.startLine);
    for (const fn of headSorted) {
      const lines = fn.lineCount ?? fn.endLine - fn.startLine + 1;
      if (lines <= limit || !(info.isNew || touches(info.added, fn))) continue;
      const sameHead = headSorted.filter((f) => f.name === fn.name);
      const sameBase = baseSame.filter((f) => f.name === fn.name);
      const twin = sameHead.length === sameBase.length ? sameBase[sameHead.indexOf(fn)] : undefined;
      const before = twin ? (twin.lineCount ?? twin.endLine - twin.startLine + 1) : null;
      const verdict = before === null || before <= limit ? "crossed" : lines > before ? "worse" : "old";
      out.push({ path, name: String(fn.name ?? "<anonymous>"), line: fn.startLine, lines, before, verdict });
      if (out.length >= 200) return out;
    }
  }
  return out;
}

// ---- the verdict ---------------------------------------------------------------------------------------

const item = (v) => ({ path: String(v.path ?? ""), line: Number.isInteger(v.line) ? v.line : 0, ruleId: String(v.ruleId ?? ""), message: String(v.message ?? "") });

export const NO_GATE = Object.freeze({ enabled: false, passed: true, checks: [], hidden: 0 });

/**
-   config   parseConfig() result (or null: no gate)
-   cmp      compareReports() result;  head / base: the enriched reports (base may be null)
-   added    parseUnifiedDiff().files, or null when the diff could not be read
-   hidden   findings dropped by `rules: skip` (shown so nobody wonders where they went)
- -> { enabled, passed, checks: [{ id, label, status: pass|fail|skipped, detail, items, warnings }], hidden }
 */
export function evaluateGate({ config, cmp, head, base = null, added = null, hidden = 0, cycles = null }) {
  if (!config) return NO_GATE;
  const blockRules = (config.rules ?? []).some((r) => r.mode === "block");
  const enabled = config.failUnder !== null || config.noNewCritical || config.noNewCycles || config.maxFunctionLines !== null || blockRules;
  if (!enabled) return { ...NO_GATE, hidden };
  const checks = [];
  const add = (c) => checks.push({ items: [], warnings: 0, ...c });
  const newFindings = cmp.comparable ? cmp.newFindings : [];
  // Test and fixture paths do not block unless `gate_tests: true`; `exempt` counts what was set aside.
  const inGate = (path) => config.gateTests === true || !isGateDemoted(config, path);
  const exemptNote = (n) => (n > 0 ? ` (${n} in test or fixture paths not counted)` : "");

  if (config.failUnder !== null) {
    const score = cmp.head.score;
    add({ id: "fail_under", label: `Score at least ${config.failUnder}`, status: score >= config.failUnder ? "pass" : "fail", detail: `score is ${score}` });
  }

  if (config.noNewCritical) {
    if (!cmp.comparable) add({ id: "no_new_critical", label: "No new critical findings", status: "skipped", detail: "needs a base commit to compare with" });
    else {
      const critical = newFindings.filter((v) => v.tier === "critical" && ruleMode(config, v.ruleId) !== "warn");
      const counted = critical.filter((v) => inGate(v.path));
      const blocking = counted.filter((v) => rank(v.confidence) >= rank(config.minConfidence));
      const exempt = critical.length - counted.length;
      add({
        id: "no_new_critical",
        label: `No new critical findings (confidence ${config.minConfidence} or higher)`,
        status: blocking.length ? "fail" : "pass",
        detail: (blocking.length ? `${blocking.length} new` : "none") + exemptNote(exempt),
        items: blocking.slice(0, MAX_ITEMS).map(item),
        warnings: critical.length - blocking.length,
      });
    }
  }

  if (config.noNewCycles) {
    const label = "No new dependency cycles";
    if (!cmp.comparable || !cycles) add({ id: "no_new_cycles", label, status: "skipped", detail: "needs a base commit to compare with" });
    else if (!(cycles.headEdges > 0)) add({ id: "no_new_cycles", label, status: "skipped", detail: "the scan found no dependencies between files" });
    else {
      const n = cycles.introducedTotal;
      add({
        id: "no_new_cycles",
        label,
        status: n > 0 ? "fail" : "pass",
        detail: n > 0 ? `${n} added or grown` : "none",
        items: cycles.introduced.slice(0, MAX_ITEMS).map((c) => ({
          path: c.loop[0],
          line: 0,
          ruleId: "dependency-cycle",
          message: `${c.status === "new" ? "New cycle" : "Cycle grew"} (${c.size} files): ${c.loop.slice(0, 6).join(" -> ")}${c.loop.length > 6 ? " -> ..." : ""}`,
        })),
      });
    }
  }

  if (blockRules) {
    if (!cmp.comparable) add({ id: "blocked_rules", label: "No new findings from blocking rules", status: "skipped", detail: "needs a base commit to compare with" });
    else {
      const blocked = newFindings.filter((v) => ruleMode(config, v.ruleId) === "block");
      const hits = blocked.filter((v) => inGate(v.path));
      add({ id: "blocked_rules", label: "No new findings from blocking rules", status: hits.length ? "fail" : "pass", detail: (hits.length ? `${hits.length} new` : "none") + exemptNote(blocked.length - hits.length), items: hits.slice(0, MAX_ITEMS).map(item) });
    }
  }

  if (config.maxFunctionLines !== null) {
    const label = `Changed functions at most ${config.maxFunctionLines} lines`;
    if (!cmp.comparable || !added) add({ id: "max_function_lines", label, status: "skipped", detail: "needs a base commit and its diff" });
    else {
      const all = longChangedFunctions({ head, base, added, limit: config.maxFunctionLines });
      const long = all.filter((f) => inGate(f.path));
      const bad = long.filter((f) => f.verdict !== "old");
      add({
        id: "max_function_lines",
        label,
        status: bad.length ? "fail" : "pass",
        detail: bad.length ? `${bad.length} too long` : "none",
        items: bad.slice(0, MAX_ITEMS).map((f) => ({
          path: f.path,
          line: f.line,
          ruleId: "function-length",
          message: f.verdict === "worse" ? `${f.name} is ${f.lines} lines, up from ${f.before} (limit ${config.maxFunctionLines})` : `${f.name} is ${f.lines} lines (limit ${config.maxFunctionLines})`,
        })),
        warnings: all.length - bad.length,
      });
    }
  }

  return { enabled: true, passed: checks.every((c) => c.status !== "fail"), checks, hidden };
}
