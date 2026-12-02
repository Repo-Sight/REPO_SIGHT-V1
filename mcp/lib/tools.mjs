// mcp/lib/tools.mjs
//
// The two tools the REPO-SIGHT MCP server offers a coding agent. Both are read-only and both run
// the prebuilt engine on THIS machine: no code is uploaded, no network is used, nothing is stored.
//
//   scan        score, grade, the findings to fix first (with fingerprints) and dependency cycles
//   verify_fix  did a change really remove one finding, and add nothing new?
//
// Everything the agent passes in is untrusted (a prompt injection can steer it), so paths are
// confined to the project root, the git ref is checked, nothing goes through a shell, and a
// failure shows the agent a short safe message, never a stack trace or a server path.
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { promisify } from "node:util";
import { relativize, summarize } from "../../action/lib/core.mjs";
import { runEngine, UserError } from "../../action/lib/runtime.mjs";
import { findCycles } from "../../api/_lib/cycles.js";
import { safeRelPath } from "../../api/_lib/diff.js";
import { enrichReport, scoreOf } from "../../api/_lib/enrich.js";
import { ENGINE_VERSION } from "../../api/_lib/engineVersion.js";
import { compareVerify, MAX_VERIFY_FILE_BYTES, validateVerifyBody } from "../../api/_lib/verify.js";

const execFileAsync = promisify(execFile);

export const MAX_TOP = 20;
const MAX_TEXT = 60_000;
const REF_RE = /^[A-Za-z0-9][A-Za-z0-9._\/~^@{}-]{0,99}$/;

/** A problem the agent should be told about in plain words. */
export class ToolError extends Error {}

const cap = (s, n) => (typeof s === "string" && s.length > n ? `${s.slice(0, n - 1)}…` : s);
const clampInt = (v, lo, hi, dflt) => (Number.isInteger(v) ? Math.min(hi, Math.max(lo, v)) : dflt);

export const TOOL_DEFS = [
  {
    name: "scan",
    description:
      "Scan a directory with the REPO-SIGHT static analyser (C, C++, Python, Java, TypeScript, JavaScript, C#). Returns the code health score and grade, the highest-impact findings, each with a stable fingerprint `fp`, hotspots and dependency cycles. Runs locally; nothing is uploaded.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Directory to scan, relative to the project root. Default: the project root." },
        top: { type: "integer", minimum: 1, maximum: MAX_TOP, description: `How many findings to return, highest impact first. Default 5, at most ${MAX_TOP}.` },
      },
      additionalProperties: false,
    },
    annotations: { title: "Scan a directory", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "verify_fix",
    description:
      "Check that a change really fixed one finding. Compares the file as it is on disk now with the same file at a git ref (default HEAD), using the finding's `fp` from `scan`. Verdict: verified, still_present, regressed (fixed but added new findings) or target_not_found. Deterministic, no AI involved, runs locally.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "The changed file, relative to the project root." },
        fp: { type: "string", description: "Fingerprint of the finding, from `scan`." },
        base: { type: "string", description: "Git ref holding the file before the change. Default HEAD." },
      },
      required: ["path", "fp"],
      additionalProperties: false,
    },
    annotations: { title: "Verify a fix", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
];

/**
 * root   the project root every path is confined to
 * bin    the engine binary (Linux x64)
 * deps   test seams: { runEngine, gitShow }
 */
export function createTools({ root, bin, deps = {} }) {
  const engine = deps.runEngine ?? runEngine;
  const gitShow = deps.gitShow ?? defaultGitShow;
  let rootReal = null;

  async function getRoot() {
    if (!rootReal) rootReal = await realpath(root);
    return rootReal;
  }

  // A real path inside the root (symlinks resolved first, so a link out of the project is refused).
  async function inside(rel, { dir }) {
    const base = await getRoot();
    let real;
    try {
      real = await realpath(join(base, rel));
    } catch {
      throw new ToolError(`"${cap(rel, 80)}" was not found under the project root.`);
    }
    if (real !== base && !real.startsWith(base + sep)) throw new ToolError("That path is outside the project root.");
    const st = await stat(real);
    if (dir && !st.isDirectory()) throw new ToolError(`"${cap(rel, 80)}" is not a directory.`);
    if (!dir && !st.isFile()) throw new ToolError(`"${cap(rel, 80)}" is not a file.`);
    return { real, size: st.size };
  }

  async function withTemp(fn) {
    const work = await mkdtemp(join(tmpdir(), "repo-sight-mcp-"));
    try {
      return await fn(work);
    } finally {
      await rm(work, { recursive: true, force: true }).catch(() => {});
    }
  }

  async function scan(args) {
    const rel = args.path === undefined || args.path === "" || args.path === "." ? "." : safeRelPath(args.path);
    if (rel === null) throw new ToolError("\"path\" must be a relative path inside the project.");
    const top = clampInt(args.top, 1, MAX_TOP, 5);
    const { real: dir } = await inside(rel, { dir: true });

    return withTemp(async (work) => {
      const raw = await engine({ bin, dir, outFile: join(work, "report.json") });
      if (!raw) return { engineVersion: ENGINE_VERSION, scanned: rel, message: "No source files in a supported language were found, so there is no score." };

      const report = relativize(raw, dir);
      enrichReport(report);
      const s = summarize(report);
      const ranked = [...(report.violations ?? [])]
        .sort((a, b) => scoreOf(b.tier, b.confidence) - scoreOf(a.tier, a.confidence) || String(a.path).localeCompare(String(b.path)) || (a.line ?? 0) - (b.line ?? 0))
        .slice(0, top)
        .map((v) => ({ fp: v.fp, ruleId: v.ruleId, tier: v.tier, confidence: v.confidence, category: v.category, path: v.path, line: v.line, message: cap(v.message, 300) }));
      const cyc = findCycles(report.files);
      return {
        engineVersion: ENGINE_VERSION,
        scanned: rel,
        score: s.score,
        grade: s.grade,
        scoreParts: s.breakdown,
        files: s.files,
        findings: s.findings,
        security: s.security,
        byTier: s.tierCounts,
        partial: report.partial ?? null,
        topFindings: ranked,
        hotspots: { mode: report.hotspots?.mode ?? null, top: (report.hotspots?.topFiles ?? []).slice(0, 3) },
        cycles: {
          total: cyc.total,
          graphEdges: cyc.edges,
          top: cyc.cycles.slice(0, 3).map((c) => ({ size: c.size, loop: c.loop.slice(0, 12) })),
          note: "Dependencies are read from C, C++ and Java includes and imports only.",
        },
      };
    });
  }

  async function verifyFix(args) {
    const base = args.base === undefined ? "HEAD" : args.base;
    if (typeof base !== "string" || !REF_RE.test(base)) throw new ToolError("\"base\" must be a git ref such as HEAD, main or a commit id.");
    const rel = safeRelPath(args.path);
    if (rel === null) throw new ToolError("\"path\" must be a relative file path inside the project.");

    const { real, size } = await inside(rel, { dir: false });
    if (size > MAX_VERIFY_FILE_BYTES) throw new ToolError(`That file is larger than the ${MAX_VERIFY_FILE_BYTES / 1024 / 1024} MB limit.`);
    const after = await readFile(real, "utf8");
    const before = await gitShow(await getRoot(), base, rel);
    if (before === null) throw new ToolError(`Could not read "${cap(rel, 80)}" at ${base}. Is this a git repository, and does the file exist at that ref?`);

    const checked = validateVerifyBody({ path: rel, fp: args.fp, before, after });
    if (checked.error) throw new ToolError(checked.error.message);

    return withTemp(async (work) => {
      const run = async (label, content) => {
        const srcDir = join(work, label, "src");
        const target = join(srcDir, checked.path);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, content, "utf8");
        const raw = await engine({ bin, dir: srcDir, outFile: join(work, `${label}.json`) });
        const list = Array.isArray(raw?.violations) ? raw.violations : [];
        for (const v of list) if (typeof v.path === "string" && v.path.startsWith(`${srcDir}/`)) v.path = v.path.slice(srcDir.length + 1);
        return list;
      };
      const [b, a] = await Promise.all([run("before", checked.before), run("after", checked.after)]);
      const result = compareVerify(b, a, checked.fp, (list) => enrichReport({ violations: list }));
      return { engineVersion: ENGINE_VERSION, path: checked.path, fp: checked.fp, comparedWith: base, ...result };
    });
  }

  const handlers = { scan, verify_fix: verifyFix };
  return {
    list: () => TOOL_DEFS,
    /** -> { text, isError }. Never throws for a tool-level failure: the agent reads the message and can recover. */
    async call(name, args) {
      const handler = handlers[name];
      if (!handler) throw new Error(`unknown tool ${name}`);
      try {
        const out = await handler(args ?? {});
        return { text: cap(JSON.stringify(out, null, 2), MAX_TEXT), isError: false };
      } catch (err) {
        if (err instanceof ToolError || err instanceof UserError) return { text: cap(err.message, 400), isError: true };
        console.error("repo-sight-mcp: tool failed:", err?.message ?? err);
        return { text: "The tool failed. Check that the engine runs on this machine (Linux x64).", isError: true };
      }
    },
  };
}

async function defaultGitShow(cwd, ref, rel) {
  try {
    const { stdout } = await execFileAsync("git", ["show", `${ref}:${rel}`], { cwd, maxBuffer: 8 * 1024 * 1024, timeout: 10_000, encoding: "utf8" });
    return stdout;
  } catch {
    return null;
  }
}
