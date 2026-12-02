# Verify a fix

`POST /api/analyze-diff` with `"mode": "verify"` answers one question: **is this finding really gone, and did my change add anything new?** The engine re-runs its rules on the file before and after the change and compares the two finding sets by fingerprint. No model is involved, so the verdict is repeatable and costs nothing per call. It lives in the `analyze-diff` function because the Hobby plan caps a deployment at 12 functions.

## Request

```json
{
  "mode": "verify",
  "path": "src/a.js",
  "fp": "0123456789abcdef01234567.1",
  "before": "<the file the finding was reported on>",
  "after": "<the changed file>"
}
```

Send `patch` (a unified diff for this one file) instead of `after` to have it applied to `before` first. Exactly one of `after` or `patch` is required. A patch must match `before` exactly: no fuzz, one file only. `fp` is the `fp` field of the finding in the report or in the JSON/SARIF export.

Limits: 2 MB per file, 1 MB patch, supported source types only, safe repo-relative `path`. Nothing is stored and the source is deleted before the response goes out.

## Response

```json
{
  "schemaVersion": 1, "mode": "verify", "engineVersion": "3.0",
  "path": "src/a.js", "fp": "...",
  "verdict": "verified",
  "targetRuleId": "js-sec-eval",
  "counts": { "before": 3, "after": 2, "targetBefore": 1, "targetAfter": 0 },
  "remaining": [],
  "newFindings": [], "newTotal": 0
}
```

| Verdict | Meaning |
| --- | --- |
| `verified` | The target problem is gone and no new finding appeared. |
| `still_present` | The target problem is still reported; `remaining` lists where. |
| `regressed` | The target is gone but the change introduced other findings; `newFindings` lists up to 50 (tier, confidence, line, message; escape `message` like any scanned text). |
| `target_not_found` | The `before` file has no such finding: wrong file or content, or a finding that needs other files. Nothing was verified. |

## Limits

- A fingerprint names a problem, not a position, and numbers in the message are measurements. Lowering complexity from 18 to 12 (limit 10) is still `still_present`, which is right. Making a remaining problem worse is also `still_present`.
- With several identical findings in one file the check is by count per problem: the target counts as gone when its problem has fewer hits after than before.
- A file is scanned alone, so findings that depend on other files (clones) cannot be verified. A lone `.h` file is scanned as C++.
- Compare the `engineVersion` of two answers before comparing them: a rule change can move a verdict.
