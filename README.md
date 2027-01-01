# REPO-SIGHT

Free static code analysis for C, C++, Python, Java, TypeScript, JavaScript, C#, Go and PHP. Paste a public GitHub URL and get a graded health report: size, structure, complexity, duplication, security hotspots and rule violations. Public repositories are free and need no sign-in; private ones need a paid plan and a GitHub sign-in.

Live site: https://www.repo-sight.com/

## How it works

The browser sends a repository URL (or a single file) to a Vercel serverless function in `api/`.

The function downloads the source from GitHub. Public repositories are read from `main` or `master`. Private repositories need a GitHub sign-in with the REPO-SIGHT GitHub App installed, and are read from the default branch.

The prebuilt C++ analyser (`backend/bin/linux-x64-cma`, built from `analyser/`) lexes, parses and scores the source. Nothing from the repository is executed.

The JSON report is stored in Supabase Storage and rendered by the React frontend.

Hosted scans run against a time budget: the function passes the analyser `--time-budget-ms` (what is left of the 55 s window). If a very large repository cannot finish, the analyser stops early and the report carries `partial: { filesScanned, filesTotal }`; it describes an even sample of the files (visited in a fixed hash order, see `analyser/include/common/ScanBudget.h`), is shown with a notice, and never updates the live badge. Without the flag (CLI, GitHub Action) the analyser always scans everything.

The analyser has 152 rules across the nine languages (76 are security-specific). `.h` files count as C when a scan has `.c` files and no C++ source file, otherwise as C++. The authoritative list is `api/_lib/ruleCatalog.js`, also served at `/api/rules`.

## GitHub Action and gates

The Action (`action.yml`, `action/`) scans the pull request head and its base on the runner and comments the score change. A `repo-sight.yml` in the repository root turns it into a pass or fail check: score floor, no new critical findings, no new dependency cycles, function-length limit, rule overrides and ignored paths. See `docs/gates.md`. When the change touches one of the repository's top hotspots (complexity x how often the file changes), the comment shows it as "debt interest" (`docs/hotspots.md`). When the change adds or grows a dependency cycle (files that depend on each other; read from all six languages, see the table in `docs/cycles.md`), the comment shows the loop (`docs/cycles.md`). `mcp/server.mjs` is an MCP server so a coding agent can run `scan` and `verify_fix` on your machine, with nothing uploaded (`docs/mcp.md`). The gate and hotspot logic is in `action/lib/gates.mjs` and runs only in the Action: it adds no serverless function.

## Paid plans

Free, Developer (₹199 a month) and Pro (₹499 a month) differ in private repository scans (paid only: 5 different repositories in any 30 days on Developer, 25 on Pro) and in the limits: scans, AI explanations, full reports kept and repositories with email alerts. Every metric is free on public repositories; billing is monthly only. The private-repository gate is on only while checkout is open, and `PRIVATE_GATE=0` keeps it off. The limits, the provider-neutral billing core and Razorpay checkout are built (`api/_lib/plans.js`, `api/_lib/billing.js`, `api/_lib/razorpay.js`); checkout opens only when the Razorpay environment variables are set. Daily limits are off in Production while `DAILY_LIMITS=0`. See `docs/plans.md`.


## Repository layout

| Path | What it holds |
| :--- | :--- |
| `action/` | The GitHub Action and command line: `repo-sight.mjs`, and `lib/` (comparison, comment, runtime, `repo-sight.yml` gates). Runs on the user's runner; `action.yml` at the root calls it |
| `analyser/` | C++ engine: lexers, parsers, rules, metrics, report generation, unit tests |
| `api/` | Vercel serverless endpoints (`analyze`, `analyze-file`, `analyze-diff`, `rules`, `scans`, `badge`, `explain-finding`, `feedback`, `keepalive`, `welcome`, `event`; the live badge is served at `/badge/gh/:owner/:repo` by a `vercel.json` rewrite to `api/badge/[scanId].js`); `GET /api/scans/:id?format=sarif\|json` exports a report as SARIF 2.1.0 or as JSON with repo-relative paths, under the same access rule as the report; every finding carries a stable `fp` fingerprint, see `api/_lib/fingerprint.js`); `POST /api/analyze-diff` with `"mode": "verify"` (same function, no new file) checks one fix deterministically: it scans the file before and after the change and answers `verified`, `still_present`, `regressed` or `target_not_found`, see `docs/verify.md`; `POST`/`DELETE /api/scans/baseline` (handled inside the `scans` function to stay under the Hobby plan's 12-function limit) sets or clears the signed-in user's per-repo baseline, stored as finding fingerprint counts only; `POST`/`DELETE /api/scans/watch` and `GET`/`POST /api/scans/unsubscribe` (same function) switch the opt-in email alerts and weekly digest on and off (`api/_lib/watch.js`); the daily cron `api/keepalive.js` also runs the weekly rescan, alerts and digest (`api/_lib/digest.js`, at most 3 rescans and 25 emails per run, nothing runs without `CRON_SECRET`); shared code lives in `api/_lib/` (not counted as functions) |
| `backend/bin/` | Prebuilt Linux x64 analyser binary used in production |
| `mcp/` | The MCP server for coding agents (`server.mjs`, `lib/protocol.mjs`, `lib/tools.mjs`): no dependency, runs locally |
| `docs/` | Reference docs: `gates.md`, `hotspots.md`, `verify.md`, `cycles.md`, `mcp.md` |
| `frontend/` | React + Vite + Tailwind app, prerendered to static HTML with `vite-react-ssg` |
| `scripts/` | API, badge, audit and diff tests; analyser binary drift check; non-deployed fixtures in `scripts/fixtures/` |

## Branches and deployment

| Branch | Role |
| :--- | :--- |
| `main` | Production. Vercel deploys it to https://www.repo-sight.com/. Nothing is committed to it directly; it changes only by a pull request from a tested branch. |
| `Version3` | Active development. Every push gets a Vercel preview deployment. CI (`.github/workflows/ci.yml`) runs on it. |
| `Version2`, `Version1` | Earlier development branches, kept for history. |

Flow: work on `Version3`, check the Vercel preview, open a pull request to `main` once CI is green. Any change under `analyser/` must commit a rebuilt `backend/bin/linux-x64-cma` in the same commit, or the binary-drift check in CI fails. Apply the SQL files in `supabase/migrations/` (date order) to a Supabase project before a deployment that uses it.


## Local development

```bash
# Frontend
cd frontend
npm ci
npm run dev          # dev server
npm run typecheck    # tsc --noEmit
npm run build        # prerender all pages into dist/
npm run check        # verify every page prerendered correctly

# API tests (from the repository root)
npm run test:api
```
