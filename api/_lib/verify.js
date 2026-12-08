// api/_lib/verify.js
//
// Deterministic fix verification (V3 plan, Phase 4 item 10).
//
// Question answered: "I changed this file to fix finding X. Is X really gone, and did the change
// add anything new?" The engine re-runs its rules on the file BEFORE and AFTER the change and this
// module compares the two finding sets by stable fingerprint (see fingerprint.js). No model is
// involved, so a verdict is repeatable and costs nothing per call.
//
// Pure module: no I/O, never throws on junk input. The endpoint (api/analyze-diff.js, mode
// "verify") owns the file writes and the engine runs.
//
// Verdicts:
//   verified          target problem gone and no new finding appeared
//   still_present     target problem still reported after the change
//   regressed         target problem gone, but the change introduced other findings
//   target_not_found  the target fingerprint is not reported for the supplied "before" file, so
//                     there is nothing to verify (wrong file or content, or a finding that needs
//                     other files, such as a clone, which a one-file scan cannot reproduce)
//
// Known limits (inherent to the inputs, so named here instead of hidden):
//   - Fingerprints name a PROBLEM, not a position, and digits in the message are measurements. A
//     fix that lowers complexity from 18 to 12 (limit 10) leaves the same fingerprint, so it
//     reads as still_present, which is correct. A change that makes a still-present problem
//     worse also reads as still_present; the response carries the remaining lines so the caller
//     can show them.
//   - With several identical findings in one file, the check is by COUNT per problem: the target
//     counts as gone when its problem has fewer hits after than before.
//   - A single file is scanned alone: findings that depend on other files are not reproduced.
//     A lone .h file is scanned as C++ (see the plan, section 2).
import { extname } from "node:path";
import { safeRelPath } from "./diff.js";
import { assignFingerprints, normalizePath } from "./fingerprint.js";

export const VERIFY_SCHEMA_VERSION = 1;
export const MAX_VERIFY_FILE_BYTES = 2 * 1024 * 1024; // per side; two sides stay under Vercel's ~4.5 MB body limit
export const MAX_VERIFY_PATCH_BYTES = 1 * 1024 * 1024;
export const MAX_NEW_LISTED = 50;
export const MAX_REMAINING_LISTED = 20;

// Mirrors api/analyze-file.js / analyser FileScanner kSupportedExtensions; keep in sync.
export const VERIFY_EXTENSIONS = new Set([
  ".c",
  ".cpp", ".cc", ".cxx", ".c++",
  ".h", ".hpp", ".hxx", ".h++",
  ".py",
  ".java",
  ".ts", ".tsx",
  ".js", ".mjs", ".cjs", ".jsx",
  ".cs",
  ".go",
  ".php",
]);

const FP_RE = /^[0-9a-f]{24}\.[1-9]\d{0,5}$/;
const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

// ---------------------------------------------------------------- patch

// Applies a single-file unified diff to `before` with NO fuzz: every context and removed line must
// match exactly where the hunk header says. Line endings are normalised to LF first (the analyser
// does not care, and editors strip trailing whitespace on blank context lines, which is tolerated).
// Returns { ok: true, content } or { ok: false, error }.
export function applyPatch(before, patchText) {
  if (typeof before !== "string" || typeof patchText !== "string") {
    return { ok: false, error: "before and patch must be strings." };
  }
  const patchLines = patchText.replace(/\r\n/g, "\n").split("\n");

  let filesSeen = 0;
  for (const l of patchLines) if (l.startsWith("diff --git ") || l.startsWith("+++ ")) filesSeen++;
  if (filesSeen > 2) return { ok: false, error: "The patch touches more than one file. Send one file's patch." };

  const src = before.replace(/\r\n/g, "\n").split("\n");
  const hadTrailingNewline = src.length > 1 && src[src.length - 1] === "";
  if (hadTrailingNewline) src.pop();

  const out = [];
  let pos = 0; // next unread index in src
  let i = 0;
  let hunks = 0;

  while (i < patchLines.length) {
    const m = HUNK_RE.exec(patchLines[i]);
    if (!m) { i++; continue; } // headers, index lines, blank trailer
    hunks++;
    const oldStart = Number(m[1]);
    let oldRemaining = m[2] === undefined ? 1 : Number(m[2]);
    let newRemaining = m[4] === undefined ? 1 : Number(m[4]);
    // For a pure insertion (old count 0) the header points at the line BEFORE the insertion.
    const startIdx = oldRemaining === 0 ? oldStart : oldStart - 1;
    if (startIdx < pos || startIdx > src.length) {
      return { ok: false, error: `Hunk ${hunks} is out of order or outside the file.` };
    }
    while (pos < startIdx) out.push(src[pos++]);
    i++;

    while (oldRemaining > 0 || newRemaining > 0) {
      if (i >= patchLines.length) return { ok: false, error: `Hunk ${hunks} is shorter than its header says.` };
      const line = patchLines[i++];
      if (line.startsWith("\\")) continue; // "\ No newline at end of file"
      const tag = line === "" ? " " : line[0];
      const text = line === "" ? "" : line.slice(1);
      if (tag === " ") {
        if (pos >= src.length || src[pos] !== text) {
          return { ok: false, error: `Hunk ${hunks} does not apply: a context line differs from the "before" file.` };
        }
        out.push(src[pos++]);
        oldRemaining--; newRemaining--;
      } else if (tag === "-") {
        if (pos >= src.length || src[pos] !== text) {
          return { ok: false, error: `Hunk ${hunks} does not apply: a removed line differs from the "before" file.` };
        }
        pos++;
        oldRemaining--;
      } else if (tag === "+") {
        out.push(text);
        newRemaining--;
      } else {
        return { ok: false, error: `Hunk ${hunks} has a line that is not context, added or removed.` };
      }
      if (oldRemaining < 0 || newRemaining < 0) {
        return { ok: false, error: `Hunk ${hunks} has more lines than its header says.` };
      }
    }
  }

  if (hunks === 0) return { ok: false, error: "No hunks found in the patch. Send unified diff output, e.g. `git diff`." };
  while (pos < src.length) out.push(src[pos++]);
  return { ok: true, content: out.join("\n") + (hadTrailingNewline ? "\n" : "") };
}

// ---------------------------------------------------------------- validation

// Returns { error: { status, message } } or { path, before, after, fp }. `after` is either given
// directly or produced by applying `patch` to `before`.
export function validateVerifyBody(body) {
  const bad = (status, message) => ({ error: { status, message } });
  if (!body || typeof body !== "object") return bad(400, "Send a JSON body.");

  const path = safeRelPath(body.path);
  if (path === null) return bad(400, "\"path\" must be a safe repo-relative file path, e.g. \"src/app.js\".");
  if (!VERIFY_EXTENSIONS.has(extname(path).toLowerCase())) return bad(400, "Unsupported file type.");

  if (typeof body.fp !== "string" || !FP_RE.test(body.fp)) {
    return bad(400, "\"fp\" must be the fingerprint of the finding to verify, as shown in the report.");
  }
  if (typeof body.before !== "string" || body.before.length === 0) {
    return bad(400, "Provide \"before\": the file content the finding was reported on.");
  }
  if (Buffer.byteLength(body.before, "utf8") > MAX_VERIFY_FILE_BYTES) {
    return bad(413, `"before" is larger than the ${MAX_VERIFY_FILE_BYTES / 1024 / 1024} MB limit.`);
  }

  const hasAfter = body.after !== undefined && body.after !== null;
  const hasPatch = body.patch !== undefined && body.patch !== null;
  if (hasAfter === hasPatch) {
    return bad(400, "Provide exactly one of \"after\" (the changed file) or \"patch\" (a unified diff to apply to \"before\").");
  }

  let after;
  if (hasAfter) {
    if (typeof body.after !== "string") return bad(400, "\"after\" must be a string.");
    after = body.after;
  } else {
    if (typeof body.patch !== "string" || body.patch.trim().length === 0) return bad(400, "\"patch\" must be a non-empty string.");
    if (Buffer.byteLength(body.patch, "utf8") > MAX_VERIFY_PATCH_BYTES) {
      return bad(413, `"patch" is larger than the ${MAX_VERIFY_PATCH_BYTES / 1024 / 1024} MB limit.`);
    }
    const applied = applyPatch(body.before, body.patch);
    if (!applied.ok) return bad(400, applied.error);
    after = applied.content;
  }
  if (after.length === 0) return bad(400, "The changed file is empty. Deleting a file is not a fix this check can verify.");
  if (Buffer.byteLength(after, "utf8") > MAX_VERIFY_FILE_BYTES) {
    return bad(413, `The changed file is larger than the ${MAX_VERIFY_FILE_BYTES / 1024 / 1024} MB limit.`);
  }
  return { path, before: body.before, after, fp: body.fp };
}

// ---------------------------------------------------------------- comparison

const baseOf = (fp) => fp.slice(0, fp.indexOf("."));

function groupByBase(violations) {
  const groups = new Map();
  for (const v of violations) {
    if (!v || typeof v.fp !== "string") continue;
    const b = baseOf(v.fp);
    const list = groups.get(b);
    if (list) list.push(v);
    else groups.set(b, [v]);
  }
  for (const list of groups.values()) list.sort((a, b) => (a.line ?? 0) - (b.line ?? 0));
  return groups;
}

function brief(v) {
  return {
    fp: v.fp,
    ruleId: v.ruleId,
    line: Number.isInteger(v.line) ? v.line : null,
    tier: v.tier ?? null,
    confidence: v.confidence ?? null,
    message: typeof v.message === "string" ? v.message : "",
  };
}

// `beforeViolations` / `afterViolations`: raw engine violations for the one file, scanned from the
// same relative path. `tierize(list)` (optional) stamps tier + confidence on a list in place.
// Fingerprints are assigned here so a caller cannot forget.
export function compareVerify(beforeViolations, afterViolations, fp, tierize) {
  const before = Array.isArray(beforeViolations) ? beforeViolations : [];
  const after = Array.isArray(afterViolations) ? afterViolations : [];
  for (const list of [before, after]) {
    for (const v of list) if (v && typeof v === "object" && "path" in v) v.path = normalizePath(v.path);
    assignFingerprints(list);
  }
  if (typeof tierize === "function") { tierize(before); tierize(after); }

  const target = baseOf(fp);
  const gb = groupByBase(before);
  const ga = groupByBase(after);
  const targetBefore = gb.get(target)?.length ?? 0;
  const targetAfter = ga.get(target)?.length ?? 0;

  const counts = { before: before.length, after: after.length, targetBefore, targetAfter };
  const rule = targetBefore > 0 ? gb.get(target)[0].ruleId : null;

  if (targetBefore === 0) {
    return { verdict: "target_not_found", counts, targetRuleId: null, remaining: [], newFindings: [], newTotal: 0 };
  }

  // New problems: any base whose hit count rose. The surplus are the highest-index fingerprints.
  const fresh = [];
  for (const [b, list] of ga) {
    const was = gb.get(b)?.length ?? 0;
    if (list.length > was) fresh.push(...list.slice(was));
  }
  fresh.sort((a, b) => (a.line ?? 0) - (b.line ?? 0) || String(a.ruleId).localeCompare(String(b.ruleId)));

  if (targetAfter >= targetBefore) {
    return {
      verdict: "still_present", counts, targetRuleId: rule,
      remaining: (ga.get(target) ?? []).slice(0, MAX_REMAINING_LISTED).map(brief),
      newFindings: fresh.slice(0, MAX_NEW_LISTED).map(brief), newTotal: fresh.length,
    };
  }
  return {
    verdict: fresh.length > 0 ? "regressed" : "verified", counts, targetRuleId: rule,
    remaining: [],
    newFindings: fresh.slice(0, MAX_NEW_LISTED).map(brief), newTotal: fresh.length,
  };
}
