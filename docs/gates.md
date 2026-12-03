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
rules:                  # per rule id or pattern: skip | warn | block
  "*-complex-function": block        # any NEW finding of this rule fails, whatever its confidence
  js-empty-catch-block: skip         # dropped from the report
  py-todo-without-ticket: warn       # never fails, even if it would be critical
