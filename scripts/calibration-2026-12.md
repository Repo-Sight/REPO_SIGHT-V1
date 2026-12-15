# Calibration and G5 evidence, 11 December 2026

Engine: committed `backend/bin/linux-x64-cma` on `Version3` (753197b). Method: the engine run directly on 30 real public repositories
(10 C, 10 Go, 10 PHP; list in `scripts/study-scan.mjs` usage, data in `frontend/public/data/open-source-scan-2026-12*.csv`), then
the findings read by hand. This is a sample review, not a full audit: about 70 findings across 8 rules were read in context.

## G5: crash-free scans (V3 plan, items 4, 12, 13)

| Language | Repos | Crashes or non-zero exits | Slowest scan |
| --- | --- | --- | --- |
| C | 10 (Lua, zlib, cJSON, libuv, jq, tmux, htop, kilo, Redis, curl) | 0 | 1.5 s (Redis, 301k code lines) |
| Go | 10 (Cobra, Gin, mux, Echo, logrus, testify, chi, fzf, Caddy, lazygit) | 0 | 0.9 s (lazygit) |
| PHP | 10 (Laravel, Symfony Console, Composer, Guzzle, Monolog, PHPMailer, Slim, PHPUnit, Twig, Yii 2) | 0 | 0.8 s (Laravel) |

The "no crashes" half of G5 is met for all three languages. The "confidence labels reviewed" half is only partly met: see below.

## Confidence review: what was read

| Rule (tier / confidence) | Findings read | Verdict |
| --- | --- | --- |
| Critical-tier hardcoded-secret rules (critical / medium), all languages | the 26 matches I could locate | No live credential. Test fixtures, interface labels (lazygit i18n "Password"), config key names (Laravel). Medium is the right label. |
| `go-sec-insecure-tls` (high / high) | all 28 | Real `InsecureSkipVerify: true`, but 24 of 28 are in test files, several with `//nolint:gosec`. Correct match, low value in tests. |
| `go-defer-in-loop` (medium / high) | 5 | All five true: `defer` inside a real `for` loop (chi, Caddy). |
| `php-empty-catch-block` (high / high) | 5 | All true by definition; several are deliberate swallows (Composer). A style finding, not a bug. |
| `php-sec-world-writable-perm`, `go-sec-world-writable-perm` (medium / high) | all 29 | All literal matches, none a `chmod`: 20 PHP `mkdir(..., 0777, true)` and 9 Go `Mkdir`/file-create calls (0o777, 0o666). Umask-masked idioms: noise at "high". |

## Findings that needed a decision

**Status, 15 December 2026.** Items 1, 2, 3, 5 and 6 are done on `Version3`; item 4 waits for a decision. The text below is the finding as written on 11 December.

| # | Status | What changed |
| --- | --- | --- |
| 1 | Done, narrower than suggested | `go-sec-world-writable-perm` and `php-sec-world-writable-perm` are now `medium` confidence for every call form. Keeping `high` for `chmod` alone needs separate rule ids or an engine change, and chmod hits were not in the sample. Rule pages regenerated. |
| 2 | Done | `docs/gates.md` says the default gate catches provider tokens and little else, and how to widen it. |
| 3 | Done | Test and fixture paths no longer block `no_new_critical`, blocking rules or `max_function_lines`. They stay visible as warnings, and `gate_tests: true` counts them again. |
| 4 | Open | The `.h` rule is a locked decision (plan section 2). Needs your yes before the engine changes. |
| 5 | Done | `CppParser` restores the brace depth at `#else` and `#elif`. On jq's `jv_dtoa.c`: `gethex` 2,552 lines to 354, 10 functions found to 14. Binary rebuilt, `ENGINE_VERSION` 3.3. |
| 6 | Done | One sentence in the PHP page FAQ. |

1. **World-writable permissions are over-confident.** 29 of 29 hits are creation calls that the umask narrows. Suggest `medium` confidence for
   the create-call forms and `high` only for `chmod`. This is a catalog change (`api/_lib/ruleCatalog.js`, plus regenerating the rule pages),
   no engine rebuild.
2. **The default gate is very conservative.** All 26 critical-tier findings are `medium` confidence, so `no_new_critical` with the default
   `min_confidence: high` would block nothing in these 30 repositories. That is safe, but say so in `docs/gates.md`, and consider whether
   provider-token rules (high confidence) are the only critical findings a default gate should ever catch.
3. **Gates count test-path findings.** `isDemotedPath` only lowers Fix First ranking. A PR adding `InsecureSkipVerify: true` in a `_test.go`
   file would count toward a gate. Suggest ignoring demoted paths by default in gates, with an opt-in to include them.
4. **`.h` classification is too strict for real C projects.** The locked rule says a header is C only when the scan has no C++ source file.
   Four of the ten C projects have a few incidental `.cpp` files (fuzz harnesses, examples), so their headers are scanned as C++: curl 258,
   Redis 344, zlib 31 and jq 22 headers. Impact is small (function rules behave the same), but `share_of_code` and the language label are
   wrong. Suggest: a header is C when `.c` files outnumber C++ source files. The per-pattern override in `repo-sight.yml` already works around it.
5. **Engine bug: braces in both branches of `#if/#else`.** jq's `jv_dtoa.c` opens `{` in both branches of an `#ifdef` with one `}`. The parser
   runs `gethex` (about 230 real lines) to the end of the file: reported as 2,552 lines, and 9 later functions in that file disappear. Heuristic
   scan of 29,427 C functions found it nowhere else clearly, but the pattern is common in dtoa-style code. Fix in the lexer/parser: restore the
   brace depth at `#else` / `#elif` to the depth at the matching `#if`. Needs an engine change and a rebuilt binary.
6. **PHP test directories are absent from tarball scans** when a project marks them `export-ignore` (Laravel, Composer, Guzzle, PHPUnit, others).
   Not a bug, but a reader of a PHP report should know the scan is production-only there.

## Not done

- The other six languages were not part of this sample.
- No review of medium and low confidence security rules beyond the critical tier.
- The plan's "20 real repos" bar is met by repo count (30), not by depth: a second reviewer or a larger sample would firm up items 1 and 3.
