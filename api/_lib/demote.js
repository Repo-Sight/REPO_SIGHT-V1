// api/_lib/demote.js
//
// Demote test/fixture paths (V3 plan, Fix First ranking). A finding in a test or fixture file is
// real, but rarely the first thing to fix, so it ranks lower in Fix First. It is NOT hidden:
// tier, confidence, tierCounts, the score and the gates are unchanged (to drop files from the
// score, use `ignore:` in repo-sight.yml).
//
// Path based and deliberately coarse: whole directory names and a short list of file naming
// conventions, never substrings, so "latest/" and "contest.py" do not match.

/** Score multiplier for a demoted group. My judgment, not measured: low enough that a test-path
 *  finding loses to a same-tier production finding, high enough that a critical one still shows. */
export const DEMOTE_FACTOR = 0.25;

const DEMOTED_DIRS = new Set([
  "test", "tests", "__tests__", "spec", "fixture", "fixtures", "__fixtures__", "testdata", "mocks", "__mocks__", "e2e",
]);

// File names, matched on the last path segment.
const DEMOTED_FILES = [
  /\.(test|spec)\.[^.]+$/i, // foo.test.ts, foo.spec.js
  /_test\.[^.]+$/i, //         foo_test.go, foo_test.py
  /^test_[^/]*$/i, //          test_foo.py, test_foo.c
  /(^|[A-Za-z0-9_])Tests?\.(java|cs|php)$/, // FooTest.java, FooTests.cs, FooTest.php (case-sensitive)
];

/** repo-relative path -> true when it looks like a test or fixture file. Never throws. */
export function isDemotedPath(path) {
  if (typeof path !== "string" || path === "" || path.length > 4096) return false;
  const parts = path.replace(/\\/g, "/").split("/").filter(Boolean);
  if (parts.length === 0) return false;
  const file = parts[parts.length - 1];
  for (let i = 0; i < parts.length - 1; i++) {
    if (DEMOTED_DIRS.has(parts[i].toLowerCase())) return true;
  }
  return DEMOTED_FILES.some((re) => re.test(file));
}
