// action/lib/core.mjs
//
// REPO-SIGHT GitHub Action / CLI (V3 plan, Phase 3 item 7): the pure part. No I/O, never throws on
// junk input. It reuses the web app's own modules (api/_lib/enrich.js, fingerprint.js, sarif.js), so a
// finding, its tier and its stable fingerprint mean exactly what they mean on repo-sight.com.
//
// Everything that comes out of the scanned code (paths, function names inside messages) is
// UNTRUSTED text: it ends up in a pull request comment and in workflow commands. It is cleaned here
// and only ever written inside code spans, never as markup.
import { HOTSPOT_RANK_LIMIT } from "./hotspots.mjs";
import { CYCLE_COVERAGE_NOTE } from "../../api/_lib/cycles.js";
import { scoreOf } from "../../api/_lib/enrich.js";

export const COMMENT_MARKER = "<!-- repo-sight-action -->";
export const SITE_URL = "https://www.repo-sight.com/";
export const MAX_COMMENT_CHARS = 60000; // GitHub's limit is 65,536

const PART_LABELS = Object.freeze({
  complexityDensity: "Complexity",
  avgFunctionLength: "Function length",
  commentCoverage: "Comments",
  todoDensity: "TODO density",
  nestingDepth: "Nesting",
});
const TIER_ORDER = ["critical", "high", "medium", "low"];

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const int = (v) => Math.round(num(v));

// ---- paths ---------------------------------------------------------------------------------------

/**
 * Rewrites every absolute path under `prefix` in the report to a repo-relative one ("/w/r/src/a.js"
 * -> "src/a.js"), in files, findings, hotspots, duplicates and messages alike. Done on the JSON text
 * so no field is missed. SARIF needs repo-relative uris for GitHub to place the alerts.
 */
export function relativize(report, prefix) {
  if (!report || typeof report !== "object" || typeof prefix !== "string" || !prefix) return report;
  const dir = prefix.replace(/\\/g, "/").replace(/\/+$/, "");
  const escaped = JSON.stringify(`${dir}/`).slice(1, -1);
  const text = JSON.stringify(report);
  if (!text.includes(escaped)) return report;
  return JSON.parse(text.split(escaped).join(""));
}

// ---- summaries and comparison --------------------------------------------------------------------

export function summarize(report) {
  const p = report?.project ?? {};
  const violations = Array.isArray(report?.violations) ? report.violations : [];
  const tierCounts = { critical: 0, high: 0, medium: 0, low: 0, ...(report?.tierCounts ?? {}) };
  const breakdown = {};
  for (const key of Object.keys(PART_LABELS)) breakdown[key] = int(p.scoreBreakdown?.[key]);
  return {
    score: int(p.healthScore),
    grade: String(p.healthGrade ?? "?").toUpperCase().slice(0, 1) || "?",
    breakdown,
    files: int(p.filesAnalyzed),
    findings: violations.length,
    security: violations.filter((v) => v?.category === "security").length,
    tierCounts,
  };
}

const impact = (v) => scoreOf(v.tier, v.confidence);
const byImpact = (a, b) => impact(b) - impact(a) || String(a.path).localeCompare(String(b.path)) || num(a.line) - num(b.line);

/**
 * Base report vs head report, both enriched (each violation has `fp`). `base` may be null (nothing to
 * compare against). A finding is NEW when its fingerprint is not in the base, FIXED when a base
 * fingerprint is not in the head. The fingerprint counts repeats ("<hash>.1", ".2"), so with three
 * before and four after exactly one is new.
 */
export function compareReports(base, head) {
  const h = summarize(head);
  const result = { head: h, base: null, comparable: false, scoreDelta: 0, gradeChanged: false, parts: [], newFindings: [], newSecurity: 0, fixed: 0 };
  if (!base || summarize(base).files === 0) return result;
  const b = summarize(base);
  const baseFps = new Set((base.violations ?? []).map((v) => v?.fp).filter((fp) => typeof fp === "string"));
  const headViolations = (head.violations ?? []).filter((v) => v && typeof v === "object");
  const headFps = new Set(headViolations.map((v) => v.fp));
  const fresh = headViolations.filter((v) => typeof v.fp !== "string" || !baseFps.has(v.fp)).sort(byImpact);
  result.base = b;
  result.comparable = true;
  result.scoreDelta = h.score - b.score;
  result.gradeChanged = h.grade !== b.grade;
  result.parts = Object.keys(PART_LABELS).map((key) => ({ key, label: PART_LABELS[key], base: b.breakdown[key], head: h.breakdown[key], delta: h.breakdown[key] - b.breakdown[key] }));
  result.newFindings = fresh;
  result.newSecurity = fresh.filter((v) => v.category === "security").length;
  result.fixed = [...baseFps].filter((fp) => !headFps.has(fp)).length;
  return result;
}

// ---- text safety ---------------------------------------------------------------------------------

/** Plain text from scanned code: control characters gone, one line, bounded. */
export function cleanText(value, max = 200) {
  const s = String(value ?? "")
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** Inline code span that cannot be broken out of: backticks inside become apostrophes. */
export const code = (value, max = 200) => `\`${cleanText(value, max).replace(/`/g, "'")}\``;

// Workflow commands: https://docs.github.com/actions/reference/workflow-commands-for-github-actions
const escData = (s) => String(s).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
const escProp = (s) => escData(s).replace(/:/g, "%3A").replace(/,/g, "%2C");

/** `::warning file=..,line=..,title=..::message` lines for the most important new findings (GitHub shows 10 per level). */
export function buildAnnotations(findings, limit = 10) {
  return [...findings]
    .sort(byImpact)
    .slice(0, limit)
    .map((v) => {
      const level = v.tier === "low" ? "notice" : "warning";
      const props = [];
      const file = cleanText(v.path, 400);
      if (file) props.push(`file=${escProp(file)}`);
      if (Number.isInteger(v.line) && v.line > 0) props.push(`line=${v.line}`);
      props.push(`title=${escProp(cleanText(`REPO-SIGHT ${v.ruleId ?? ""}`, 100))}`);
      return `::${level} ${props.join(",")}::${escData(cleanText(v.message, 300))}`;
    });
}

// ---- the comment / job summary -------------------------------------------------------------------

const signed = (n) => (n > 0 ? `+${n}` : String(n));

function findingLine(v) {
  const where = Number.isInteger(v.line) && v.line > 0 ? `${v.path}:${v.line}` : v.path;
  return `- **${cleanText(v.tier ?? "low", 10)}** · ${code(v.ruleId, 80)} · ${code(where, 160)}: ${code(v.message, 220)}`;
}

// ---- the gate (item 8) -----------------------------------------------------------------------------

function gateLines(gate) {
  const out = [`### Gate: ${gate.passed ? "passed" : "**failed**"}`, ""];
  for (const c of gate.checks) {
    const word = c.status === "fail" ? "**fail**" : c.status;
    const more = c.warnings ? `, ${c.warnings} more not blocking` : "";
    out.push(`- ${word}: ${cleanText(c.label, 120)} (${cleanText(c.detail, 120)}${more})`);
    for (const it of c.items.slice(0, 5)) {
      const where = it.path ? (it.line > 0 ? `${it.path}:${it.line}` : it.path) : it.ruleId;
      out.push(`  - ${code(where, 160)} ${code(it.message, 220)}`);
    }
  }
  if (gate.hidden) out.push("", `${gate.hidden} ${gate.hidden === 1 ? "finding was" : "findings were"} left out by \`rules: skip\` in repo-sight.yml.`);
  out.push("");
  return out;
}

/** `::error` lines for what made the gate fail, shown on the offending lines. */
export function buildGateAnnotations(gate, limit = 10) {
  const lines = [];
  for (const c of gate?.checks ?? []) {
    if (c.status !== "fail") continue;
    if (!c.items.length) lines.push(`::error title=${escProp("REPO-SIGHT gate")}::${escData(cleanText(`${c.label}: ${c.detail}`, 300))}`);
    for (const it of c.items) {
      const props = [];
      const file = cleanText(it.path, 400);
      if (file) props.push(`file=${escProp(file)}`);
      if (Number.isInteger(it.line) && it.line > 0) props.push(`line=${it.line}`);
      props.push(`title=${escProp(cleanText(`REPO-SIGHT gate ${it.ruleId}`, 100))}`);
      lines.push(`::error ${props.join(",")}::${escData(cleanText(it.message, 300))}`);
    }
  }
  return lines.slice(0, limit);
}

// ---- debt interest (item 9) --------------------------------------------------------------------------

const tableCell = (v) => code(v, 120).replace(/\|/g, "\\|");

function hotspotLines(hot) {
  if (hot.status === "shallow") {
    return ["> Hotspots (complexity x how often a file changes) need the full git history. Use `fetch-depth: 0` in `actions/checkout` to see them here.", ""];
  }
  if (hot.status !== "ok" || hot.rows.length === 0) return [];
  const out = [
    "### Debt interest: hotspots this change touches",
    "",
    `Complexity x how often the file changes, from the full git history. ${hot.touched === 1 ? "This file is" : `These ${hot.touched} files are`} among the top ${HOTSPOT_RANK_LIMIT} in the repository, so a complexity increase here is paid again on every later edit.`,
    "",
    "| File | Rank | Complexity | Commits | Score |",
    "| --- | ---: | ---: | ---: | ---: |",
  ];
  for (const r of hot.rows) {
    const cx = r.before === null ? String(r.complexity) : r.delta === 0 ? `${r.complexity} (no change)` : `${r.before} → ${r.complexity} (${signed(r.delta)})`;
    out.push(`| ${tableCell(r.path)} | ${r.rank} | ${cx} | ${r.commits} | ${r.score} |`);
  }
  if (hot.touched > hot.rows.length) out.push("", `…and ${hot.touched - hot.rows.length} more.`);
  out.push("");
  return out;
}

// Dependency cycles this change introduced (api/_lib/cycles.js cycleChanges()). Nothing when there are none.
const CYCLE_ROWS = 5;
function cycleLines(cyc) {
  if (!cyc || !(cyc.introducedTotal > 0)) return [];
  const n = cyc.introducedTotal;
  const out = [
    `### New dependency ${n === 1 ? "cycle" : "cycles"}`,
    "",
    `Files in a cycle depend on each other, so none of them can be changed, built or tested alone. ${CYCLE_COVERAGE_NOTE}`,
    "",
  ];
  for (const c of cyc.introduced.slice(0, CYCLE_ROWS)) {
    const shown = c.loop.slice(0, 9);
    const more = c.loop.length - shown.length;
    const chain = shown.map((p) => code(p, 80)).join(" → ") + (more > 0 ? ` → …(+${more})` : "");
    const added = c.status === "grown" && c.addedFiles.length
      ? ` · added ${c.addedFiles.slice(0, 3).map((p) => code(p, 60)).join(", ")}${c.addedFiles.length > 3 ? `, +${c.addedFiles.length - 3} more` : ""}`
      : "";
    out.push(`- ${c.status === "new" ? "New cycle" : "Cycle grew"} (${c.size} files): ${chain}${added}`);
  }
  if (n > CYCLE_ROWS) out.push(`- …and ${n - CYCLE_ROWS} more.`);
  out.push("");
  return out;
}

/**
 * Markdown for the PR comment and the job summary.
 *   cmp   compareReports() result
 *   opts  { baseLabel, maxFindings, note, gate, hotspots, cycles }
 */
export function buildComment(cmp, { baseLabel = "", maxFindings = 10, note = "", gate = null, hotspots = null, cycles = null } = {}) {
  const h = cmp.head;
  const lines = [COMMENT_MARKER];
  const max = Math.max(0, Math.min(50, Math.floor(num(maxFindings))));

  if (cmp.comparable) {
    const b = cmp.base;
    const trend = cmp.scoreDelta === 0 ? "no change" : cmp.scoreDelta > 0 ? `up ${cmp.scoreDelta}` : `down ${Math.abs(cmp.scoreDelta)}`;
    lines.push(`## REPO-SIGHT: ${b.grade} (${b.score}) → ${h.grade} (${h.score}), ${trend}`, "");
    const sec = cmp.newSecurity ? ` (${cmp.newSecurity} security)` : "";
    lines.push(
      `Compared with ${baseLabel ? `${code(baseLabel, 60)} ` : "the base "}· **${cmp.newFindings.length} new ${cmp.newFindings.length === 1 ? "finding" : "findings"}**${sec} · ${cmp.fixed} fixed`,
      "",
    );
    lines.push("| Score part (0 to 100) | Base | Now | Change |", "| --- | ---: | ---: | ---: |");
    for (const p of cmp.parts) lines.push(`| ${p.label} | ${p.base} | ${p.head} | ${signed(p.delta)} |`);
    lines.push("");
    if (cmp.newFindings.length) {
      lines.push(`**New findings, highest impact first**`, "");
      for (const v of cmp.newFindings.slice(0, max)) lines.push(findingLine(v));
      if (cmp.newFindings.length > max) lines.push(`- …and ${cmp.newFindings.length - max} more. The full list is in the SARIF file and the job's report.`);
      lines.push("");
    } else {
      lines.push(cmp.scoreDelta < 0 ? "No new findings; the score fell because existing code got more complex or longer." : "No new findings.", "");
    }
  } else {
    lines.push(`## REPO-SIGHT: ${h.grade} (${h.score})`, "");
    lines.push(`${h.files} ${h.files === 1 ? "file" : "files"} scanned, ${h.findings} ${h.findings === 1 ? "finding" : "findings"}${h.security ? ` (${h.security} security)` : ""}.`, "");
    lines.push(note || "No base commit to compare with, so no score change is shown.", "");
  }
  if (gate?.enabled) lines.push(...gateLines(gate));
  if (cycles) lines.push(...cycleLines(cycles));
  if (hotspots) lines.push(...hotspotLines(hotspots));
  if (note && cmp.comparable) lines.push(`> ${cleanText(note, 300)}`, "");
  lines.push(
    `<sub>REPO-SIGHT code health score, 0 to 100 (A 90+, B 80+, C 70+, D 60+). The scan ran on this runner; no code was uploaded. Findings are matched by a stable fingerprint, so a renamed function can read as one fixed and one new. [repo-sight.com](${SITE_URL})</sub>`,
  );
  let body = lines.join("\n");
  if (body.length > MAX_COMMENT_CHARS) body = `${body.slice(0, MAX_COMMENT_CHARS - 80)}\n\n…comment shortened.\n`;
  return body;
}

export { TIER_ORDER };
