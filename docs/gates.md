# Gates: `repo-sight.yml`

The REPO-SIGHT Action comments the score change on every pull request. A gate makes it a pass or fail check.
Put a `repo-sight.yml` in the **root** of the repository. With no file there is no gate: the Action never fails a build because of findings, and `gate` is `none`.

```yaml
version: 1              # required
preset: ai-agent        # optional defaults, see below; anything you write wins
fail_under: 70          # fail when the score is below this (0 to 100)
no_new_critical: true   # fail on a NEW critical finding at or above min_confidence
no_new_cycles: true     # fail when this change adds a dependency cycle or makes one bigger
min_confidence: high    # high (default), medium or low
max_function_lines: 80  # fail when a function this change adds or edits is longer than this
ignore:                 # paths left out of the scan, the score included
- "vendor/**"
- "**/generated/**"
demote_tests: true      # default true; false turns off the built-in test/fixture demotion
demote:                 # more paths to rank lower in Fix First (same patterns as ignore)
- "examples/**"
gate_tests: false       # default false; true lets findings in those test/fixture paths block like production code
rules:                  # per rule id or pattern: skip | warn | block
  "*-complex-function": block        # any NEW finding of this rule fails, whatever its confidence
  js-empty-catch-block: skip         # dropped from the report
  py-todo-without-ticket: warn       # never fails, even if it would be critical
```

Patterns that start with `*` must be in quotes (YAML reads a bare `*` as an alias). Write `skip`, not `off`: YAML 1.1 reads `off` and `no` as booleans.

## Test and fixture paths rank lower

Findings in test and fixture paths are real, but rarely the first thing to fix. In **Fix First** they form their own group, scored at a quarter of the production score and marked "test or fixture path, ranked lower". Nothing is hidden: tier, confidence, the tier counts and the score are unchanged, and a finding there still shows as a warning in the gate. To leave files out of the score as well, use `ignore`.

**They do not block a merge.** `no_new_critical`, blocking `rules` and `max_function_lines` skip findings and functions in these paths, and the check line says how many were set aside (for example "none (2 in test or fixture paths not counted)"). A pull request that adds `InsecureSkipVerify: true` to a `_test.go` file is real, but not a reason to stop a merge. Set `gate_tests: true` to count them like production code. `fail_under` and `no_new_cycles` are not affected.

- Matches whole directory names (`test`, `tests`, `__tests__`, `spec`, `fixture`, `fixtures`, `__fixtures__`, `testdata`, `mocks`, `__mocks__`, `e2e`) and these file names: `*.test.*`, `*.spec.*`, `*_test.*`, `test_*`, and `*Test`/`*Tests` for `.java`, `.cs` and `.php`. Never substrings, so `latest/` and `contest.py` stay as production code.
- `demote_tests: false` turns the built-in rule off, so test paths count in the gates again. `demote:` globs still apply, to the ranking and to the gates alike.
- Real code in a folder named `test/` (for example a test-utilities package) is demoted too. Set `demote_tests: false` for such a repository. The factor is 0.25, not 0, so a critical finding in a test path still shows.
- Scans stored before this change keep their old ranking.

## What blocks, and what does not

- **Only new findings can block.** A finding is new when its fingerprint is not in the base commit, so moved or untouched old code is never blamed. Old debt shows up as a warning at most.
- **The default bar is high.** `no_new_critical` looks only at critical findings the engine is highly sure about. The engine is token-based, and one wrong block ends trust. Lower `min_confidence` or use `rules: block` when you want more.
- **In practice the default gate catches provider tokens and little else.** The nine critical rules that are high confidence are the provider-token rules (OpenAI, Anthropic, AWS, GitHub and similar), one per language. The other nine critical rules, the hard-coded secret rules, are medium confidence. In a scan of 30 open-source C, Go and PHP projects all 26 critical findings were medium confidence, so the default gate would have blocked none of them. That is deliberate. To block on hard-coded secrets too, set `min_confidence: medium`, and expect some false blocks.
- **Function length** needs a changed function: one that holds a line this pull request added. It fails if the function was not over the limit before, or if it was and grew. A long function you only touched without lengthening it is a warning.
- **`no_new_cycles`** compares the files' dependencies in the base commit with the pull request and fails when a cycle is new, or an old one now holds a file it did not hold before (or two cycles became one). Cycles that were already there, unchanged, are old debt and never fail. It is off unless you write it (the `ai-agent` preset does not switch it on). What counts as a dependency, and what is not seen, is in `docs/cycles.md`; read it before you make this check required.
- **`fail_under`** looks at the score of the code as scanned, so it works without a base (a push to a new branch, a local run).
- Checks that need a base commit (`no_new_critical`, `no_new_cycles`, blocking rules, `max_function_lines`) are marked *skipped* when there is none.

`no_new_cycles` is also *skipped* when the scan found no dependencies between files at all (for example a repository in a language the engine does not resolve), so that a blind check never reads as a pass.

## The pull request cannot loosen its own gate

When the base commit has a `repo-sight.yml`, that file is used, not the one in the pull request. A pull request that edits the file takes effect once it is merged. When the base has none, the file in the pull request is used, so you can add a gate and see it run in the same pull request.

## Presets

`ai-agent` is for code a coding agent writes: `no_new_critical: true`, `max_function_lines: 60`, and `block` on `*-complex-function` and `*-unreviewed-placeholder`. The 60 is a judgment, not measured data; the engine's own long-function rule fires at 100 lines.

## Limits to know

- `ignore` scans a copy of the repository without the ignored files, so the score leaves them out. Git history is not in the copy, so churn-based hotspots are not available in that mode. The engine already skips `node_modules`, `vendor`, build output and similar folders by name.
- `rules: skip` removes findings from the report and the gate. Scores come from code metrics, not from findings, so skipping a rule does not change the score.
- The complexity threshold is fixed in the engine (a function over 10 is flagged). The report has no per-function complexity yet, so config cannot lower it.
- No per-language override (`languages:`) yet: the engine has no such switch. An unknown key is an error, so it cannot be silently ignored.
- The file must be a plain file under 64 KB (not a symbolic link), with at most 600 lines, 100 `ignore` entries and 100 `rules`.

## Using it as a required check

The step fails the job when the gate fails, and the SARIF upload still runs. Leave out `continue-on-error`, then mark the job as a required status check in the branch protection rules. The step's `gate` output is `pass`, `fail` or `none`.

```yaml
permissions: { contents: read, pull-requests: write, security-events: write }
steps:
- uses: actions/checkout@v4
    with: { fetch-depth: 0 }
- uses: Repo-Sight/REPO_SIGHT-V1@v1
```
