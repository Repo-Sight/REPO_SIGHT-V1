// action/lib/glob.mjs
//
// REPO-SIGHT gates (V3 plan, item 8): the two tiny glob dialects `repo-sight.yml` uses. Pure, no
// dependencies. Matching is a dynamic program over the pattern's pieces (time = pieces x path length), not
// a regular expression: a regex built from many stars can backtrack for minutes on a long path, and this
// file's patterns come from the repository being checked.
//
//   path globs   `ignore:` entries.  *  = anything but "/",  **  = anything,  ?  = one character but "/".
//                A pattern without "/" matches at any depth (`*.min.js`). A trailing "/" means
//                "everything below". A pattern also matches every file below a directory it names.
//   rule globs   `rules:` keys.  *  = anything.  Rule ids look like `js-long-method`.

export class GlobError extends Error {}

const MAX_PATTERN = 200;
const MAX_STARS = 8;
const MAX_PATH = 1024; // a longer path is never matched (it is not "ignored")
const MAX_RULE_ID = 80;

// Piece kinds:
//   ["c", char] -> literal character
//   ["?"]       -> one char (any char when slash=false; anything except "/" when slash=true)
//   ["*"]       -> zero or more chars (any when slash=false; anything except "/" when slash=true)
//   ["**"]      -> zero or more of any char
//   ["**/"]     -> zero or more directory segments ("a/**/b" matches "a/b", "a/x/b", "a/x/y/b")
function tokenize(p) {
  const out = [];
  for (let i = 0; i < p.length; i += 1) {
    const c = p[i];
    if (c === "*") {
      if (p[i + 1] === "*") {
        if (p[i + 2] === "/") {
          // Avoid pushing duplicate consecutive ["**/"] tokens.
          if (out.length === 0 || out[out.length - 1][0] !== "**/") {
            out.push(["**/"]);
          }
          i += 2;
        } else {
          if (out.length === 0 || out[out.length - 1][0] !== "**") {
            out.push(["**"]);
          }
          i += 1;
        }
      } else {
        out.push(["*"]);
      }
    } else if (c === "?") {
      out.push(["?"]);
    } else {
      out.push(["c", c]);
    }
  }
  return out;
}

/**
 * Does the whole of `text` match the pieces? With `below`, a match that ends right before a "/"
 * (or at the end of `text` when matching a directory path) also counts. `slash` is false for rule
 * ids, where "*" and "?" may match any character.
 */
function matches(tokens, text, below, slash) {
  const n = text.length;
  let cur = new Array(n + 1).fill(false);
  cur[0] = true;

  for (const [kind, ch] of tokens) {
    const next = new Array(n + 1).fill(false);
    if (kind === "c") {
      for (let j = 0; j < n; j += 1) {
        if (cur[j] && text[j] === ch) next[j + 1] = true;
      }
    } else if (kind === "?") {
      for (let j = 0; j < n; j += 1) {
        if (cur[j] && (!slash || text[j] !== "/")) next[j + 1] = true;
      }
    } else if (kind === "*") {
      for (let j = 0; j <= n; j += 1) {
        const canExtend = j > 0 && next[j - 1] && (!slash || text[j - 1] !== "/");
        next[j] = cur[j] || canExtend;
      }
    } else if (kind === "**") {
      for (let j = 0; j <= n; j += 1) {
        next[j] = cur[j] || (j > 0 && next[j - 1]);
      }
    } else if (kind === "**/") {
      // Matches zero directories (stay at current index) or one+ directories ending at "/".
      let seenAtOrBefore = false;
      for (let j = 0; j <= n; j += 1) {
        if (cur[j]) seenAtOrBefore = true;
        const afterSlash = j > 0 && text[j - 1] === "/" && seenAtOrBefore;
        next[j] = cur[j] || afterSlash;
      }
    }
    cur = next;
  }

  if (cur[n]) return true;
  if (below) {
    for (let j = 0; j < n; j += 1) {
      if (cur[j] && text[j] === "/") return true;
    }
  }
  return false;
}

/** Validates a path pattern and returns its pieces. */
export function compilePathGlob(raw) {
  let p = String(raw ?? "").trim();
  if (p.startsWith("./")) p = p.slice(2);
  if (!p || p.length > MAX_PATTERN) {
    throw new GlobError("a path pattern must be 1 to 200 characters");
  }
  if (/[\\\u0000-\u001f\u007f]/.test(p) || p.startsWith("/") || p.split("/").includes("..")) {
    throw new GlobError('a path pattern is relative to the repository root, uses "/" and has no ".."');
  }
  if ((p.match(/\*/g) ?? []).length > MAX_STARS) {
    throw new GlobError(`a path pattern may have at most ${MAX_STARS} stars`);
  }
  if (p.endsWith("/")) p += "**";
  if (!p.includes("/")) p = `**/${p}`;
  return tokenize(p);
}

/** (repoRelativePosixPath) => true when any pattern matches the path or a directory above it. */
export function pathMatcher(patterns) {
  const compiled = patterns.map(compilePathGlob);
  if (compiled.length === 0) return () => false;
  return (path) => {
    const s = String(path).replace(/^\/+/, "");
    if (!s || s.length > MAX_PATH) return false;
    return compiled.some((t) => matches(t, s, true, true));
  };
}

const RULE_PATTERN = /^[A-Za-z0-9*_.-]{1,80}$/;

/** Validates a rule pattern and returns (ruleId) => boolean. */
export function compileRuleGlob(raw) {
  const p = String(raw ?? "");
  if (!RULE_PATTERN.test(p) || (p.match(/\*/g) ?? []).length > 4) {
    throw new GlobError(
      'a rule pattern is a rule id such as js-long-method, or a pattern with at most four stars such as "*-long-function"'
    );
  }
  const tokens = tokenize(p.replace(/\*+/g, "*"));
  return (id) => {
    const s = String(id ?? "");
    return s.length <= MAX_RULE_ID && matches(tokens, s, false, false);
  };
}
