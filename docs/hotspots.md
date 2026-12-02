# Debt interest: hotspots in the pull request comment

A complex file that nobody edits costs little. A complex file that changes every week is charged again on every edit. The REPO-SIGHT engine ranks every file by **complexity x how often it changes** (from the git history). When a pull request touches one of the top-ranked files, the comment shows it:

| File | Rank | Complexity | Commits | Score |
| --- | ---: | ---: | ---: | ---: |
| `api/analyze.js` | 1 | 71 → 78 (+7) | 25 | 53 |

Read the row as: the most expensive file to keep complex got 7 more branches, so every later change to it costs a little more.

## What counts as a hotspot

A file counts when all three hold:

1. It is in the **top 10** of the scan by hotspot score. The score is relative to the scan (the most complex file and the most edited file set the scale), so it is shown as a rank and is never compared between base and head.
2. It was edited in **at least 3 commits**. Fewer, and it has not shown that it changes often. In a small repository this also stops every file from being "top 10".
3. It **already existed in the base**. Interest is paid on code that was there before, not on a file the pull request adds.

At most 5 rows are shown, best rank first. When the change touches no hotspot there is no section; the `hotspots-touched` output is `0`.

## What it needs

- **Full git history.** `actions/checkout` fetches one commit by default, which makes every file look like it was edited once. The Action detects a shallow clone and says so in the comment instead of showing numbers that mean nothing. Use `fetch-depth: 0`:

  ```yaml
  - uses: actions/checkout@v4
    with: { fetch-depth: 0 }
