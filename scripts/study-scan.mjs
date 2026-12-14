#!/usr/bin/env node
// Monthly study scanner (V3 plan, content track): scans a list of public repos at pinned commits with the
// committed engine binary and writes one CSV row per repo, in the columns of the published data files
// (frontend/public/data/open-source-scan-*.csv), minus first_commit_date (needs full history).
//
//   node scripts/study-scan.mjs <repos.txt> <out.csv> [--lang=<name>]
//
// repos.txt: one "owner/repo" per line; blank lines and lines starting with "#" are ignored.
// Also writes <out>-rules.csv (findings per rule per repo) and <out>.shas.txt (full commits, for PIN_FILE).
// Needs: git, curl, tar on PATH; network access to github.com and codeload.github.com.
// The commit is resolved once with `git ls-remote <url> HEAD` and the tarball is fetched at that exact
// commit, so re-running the script with the same sha column reproduces the same numbers (set PIN_FILE to a
// the "<out>.shas.txt" sidecar written by a previous run to re-scan at those exact commits instead of HEAD).
//
// Method notes, same as the published studies: health score and grade come from api/_lib/enrich.js; a finding
// is "non-production" when api/_lib/demote.js isDemotedPath(path) is true (tests, fixtures, vendored code,
// examples); "security findings" are findings whose category is "security".

import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { enrichReport } from "../api/_lib/enrich.js";
import { isDemotedPath } from "../api/_lib/demote.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const BIN = join(ROOT, "backend", "bin", "linux-x64-cma");
const COLUMNS = [
  "repo", "commit_scanned", "primary_language", "share_of_code", "files", "code_lines", "comment_lines", "functions",
  "avg_function_lines", "cyclomatic_total", "complexity_density", "max_nesting", "todo_fixme_markers", "health_score",
  "grade", "findings", "findings_in_nonproduction_paths", "security_findings", "security_findings_in_nonproduction_paths",
  // Added in the December 2026 data file: the longest function, and the five parts of the health score (0 to 100).
  "longest_function_lines", "longest_function", "score_complexity", "score_function_length", "score_comments", "score_todo", "score_nesting",
];

function csvCell(v) {
  const t = String(v ?? "");
  return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
}

function sh(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 1 << 28, ...opts });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")} failed: ${(r.stderr || "").slice(0, 200)}`);
  return r.stdout;
}

function pinnedCommits() {
  // PIN_FILE is the "<out>.shas.txt" sidecar of an earlier run: one "owner/repo <40-hex sha>" per line.
  // (The CSV keeps the 7-character commit used by the published data files; codeload can reject a short sha.)
  const out = new Map();
  if (!process.env.PIN_FILE) return out;
  for (const line of readFileSync(process.env.PIN_FILE, "utf8").split("\n")) {
    const [repo, sha] = line.trim().split(/\s+/);
    if (repo && /^[0-9a-f]{40}$/.test(sha || "")) out.set(repo, sha);
  }
  return out;
}

function scanRepo(repo, work, pins) {
  const sha = pins.get(repo) || sh("git", ["ls-remote", `https://github.com/${repo}.git`, "HEAD"]).split("\t")[0];
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`no full commit sha for ${repo}`);
  const dir = join(work, repo.replace("/", "__"));
  mkdirSync(dir, { recursive: true });
  // codeload occasionally drops a large tarball; retry before giving up.
  for (let attempt = 1; ; attempt++) {
    try {
      sh("sh", ["-c", `curl -sfL --max-time 300 https://codeload.github.com/${repo}/tar.gz/${sha} | tar xz -C '${dir}' --strip-components=1`]);
      break;
    } catch (err) {
      if (attempt >= 3) throw err;
    }
  }
  const reportPath = join(work, `${repo.replace("/", "__")}.json`);
  const r = spawnSync(BIN, [dir, "--json", reportPath, "--time-budget-ms", "55000"], { encoding: "utf8", timeout: 180000 });
  if (r.status !== 0 || !existsSync(reportPath)) throw new Error(`engine failed on ${repo}: exit ${r.status}`);
  const report = JSON.parse(readFileSync(reportPath, "utf8"));
  rmSync(dir, { recursive: true, force: true });
  return { sha, report, dir };
}

function row(repo, sha, dir, raw) {
  const e = enrichReport(raw);
  const p = e.project;
  const byLang = [...e.byLanguage].sort((a, b) => b.codeLines - a.codeLines);
  const totalCode = byLang.reduce((s, l) => s + l.codeLines, 0) || 1;
  const rel = (v) => relative(dir, v.path);
  const nonProd = (v) => isDemotedPath(rel(v));
  const sec = e.violations.filter((v) => v.category === "security");
  return {
    repo,
    commit_scanned: sha.slice(0, 7),
    primary_language: byLang[0]?.language ?? "",
    share_of_code: (byLang[0] ? byLang[0].codeLines / totalCode : 0).toFixed(2),
    files: p.filesAnalyzed,
    code_lines: p.codeLines,
    comment_lines: p.commentLines,
    functions: p.functionCount,
    avg_function_lines: Number(p.avgFunctionLength).toFixed(1),
    cyclomatic_total: p.cyclomaticComplexity,
    complexity_density: (p.cyclomaticComplexity / Math.max(1, p.codeLines)).toFixed(3),
    max_nesting: p.maxNestingDepth,
    todo_fixme_markers: p.todoCount,
    health_score: Math.round(p.healthScore),
    grade: p.healthGrade,
    findings: e.violations.length,
    findings_in_nonproduction_paths: e.violations.filter(nonProd).length,
    security_findings: sec.length,
    security_findings_in_nonproduction_paths: sec.filter(nonProd).length,
    longest_function_lines: p.longestFunctionLines,
    longest_function: p.longestFunctionName,
    score_complexity: Math.round(p.scoreBreakdown.complexityDensity),
    score_function_length: Math.round(p.scoreBreakdown.avgFunctionLength),
    score_comments: Math.round(p.scoreBreakdown.commentCoverage),
    score_todo: Math.round(p.scoreBreakdown.todoDensity),
    score_nesting: Math.round(p.scoreBreakdown.nestingDepth),
  };
}

const [listFile, outFile] = process.argv.slice(2).filter((a) => !a.startsWith("--"));
if (!listFile || !outFile) {
  console.error("usage: node scripts/study-scan.mjs <repos.txt> <out.csv>");
  process.exit(2);
}
if (!existsSync(BIN)) {
  console.error(`engine binary not found: ${BIN}`);
  process.exit(2);
}
const repos = readFileSync(listFile, "utf8").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
try {
  chmodSync(BIN, 0o755); // git stores the binary without the execute bit on some checkouts
} catch {
  // read-only checkout: the spawn below reports the real error
}
const pins = pinnedCommits();
const work = mkdtempSync(join(tmpdir(), "study-"));
const rows = [];
const shas = [];
const ruleRows = [];
let failed = 0;
for (const repo of repos) {
  try {
    const { sha, report, dir } = scanRepo(repo, work, pins);
    rows.push(row(repo, sha, dir, report));
    shas.push(`${repo} ${sha}`);
    const counts = new Map();
    for (const v of enrichReport(report).violations) {
      const c = counts.get(v.ruleId) || { n: 0, nonProd: 0, tier: v.tier, confidence: v.confidence };
      c.n += 1;
      if (isDemotedPath(relative(dir, v.path))) c.nonProd += 1;
      counts.set(v.ruleId, c);
    }
    for (const [ruleId, c] of counts) ruleRows.push(`${repo},${ruleId},${c.tier},${c.confidence},${c.n},${c.nonProd}`);
    console.error(`ok   ${repo} @ ${sha.slice(0, 7)}`);
  } catch (err) {
    failed += 1;
    console.error(`FAIL ${repo}: ${err.message}`);
  }
}
rows.sort((a, b) => a.repo.localeCompare(b.repo));
writeFileSync(outFile, [COLUMNS.join(","), ...rows.map((r) => COLUMNS.map((c) => csvCell(r[c])).join(","))].join("\n") + "\n");
ruleRows.sort();
writeFileSync(outFile.replace(/\.csv$/, "") + "-rules.csv", ["repo,rule_id,tier,confidence,findings,findings_in_nonproduction_paths", ...ruleRows].join("\n") + "\n");
writeFileSync(`${outFile}.shas.txt`, shas.sort().join("\n") + "\n");
rmSync(work, { recursive: true, force: true });
console.error(`${rows.length} repos written to ${outFile}, ${failed} failed`);
process.exit(failed ? 1 : 0);
