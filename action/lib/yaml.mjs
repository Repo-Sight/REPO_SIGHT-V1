// action/lib/yaml.mjs
//
// REPO-SIGHT gates (V3 plan, item 8): a small, strict reader for the YAML subset `repo-sight.yml`
// needs. The Action may not install anything, so there is no YAML package; and the file comes from the
// repository being checked, so the reader is bounded and refuses what it does not understand instead
// of guessing. Every file it accepts is also valid YAML for an editor or a linter.
//
// Supported: block maps (2-space or any consistent indent, no tabs), block lists of plain values,
// flow lists of plain values (`[a, "b"]`), strings (plain, 'single', "double"), integers, true and
// false, null, and `#` comments. Refused, with a line number: anchors, tags, multi-line scalars,
// nested lists, flow maps, several documents, duplicate keys, yes/no/on/off, and plain values that
// start with a character YAML reserves (`*`, `&`, `!`, `{`, `|`, `>`, `%`, `@`, a backtick): quote them.
//
// Errors never repeat more than 40 characters of the file.

export class YamlError extends Error {}

const MAX_BYTES = 64 * 1024;
const MAX_LINES = 600;
const MAX_DEPTH = 4;
const MAX_NODES = 400;
const MAX_SCALAR = 300;
const BAD_START = new Set(["{", "}", "&", "*", "!", "|", ">", "%", "@", "`"]);
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const short = (s) => String(s).replace(/[\u0000-\u001f\u007f]+/g, " ").slice(0, 40);
const SEQ_ITEM = /^-(\s|$)/;

/** Index of the quote that closes the one at `start`, or -1. */
function closingQuote(s, start) {
  const q = s[start];
  for (let i = start + 1; i < s.length; i += 1) {
    if (q === '"' && s[i] === "\\") i += 1;
    else if (s[i] === q) {
      if (q === "'" && s[i + 1] === "'") i += 1;
      else return i;
    }
  }
  return -1;
}

function stripComment(line) {
  let q = "";
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i];
    if (q) {
      if (q === '"' && c === "\\") i += 1;
      else if (c === q) {
        if (q === "'" && line[i + 1] === "'") i += 1;
        else q = "";
      }
    } else if ((c === '"' || c === "'") && (i === 0 || /[\s[,]/.test(line[i - 1]))) q = c;
    else if (c === "#" && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i);
  }
  return line;
}

function unquote(s, no) {
  const inner = s.slice(1, -1);
  if (s[0] === "'") return inner.replace(/''/g, "'");
  let out = "";
  for (let i = 0; i < inner.length; i += 1) {
    if (inner[i] !== "\\") {
      out += inner[i];
      continue;
    }
    i += 1;
    const e = inner[i];
    if (e === "\\" || e === '"' || e === "/") out += e;
    else if (e === "n") out += "\n";
    else if (e === "t") out += "\t";
    else throw new YamlError(`Line ${no}: the escape \\${short(e ?? "")} is not supported.`);
  }
  return out;
}

function tokenize(text) {
  if (typeof text !== "string") throw new YamlError("The file could not be read as text.");
  if (text.length > MAX_BYTES) throw new YamlError("The file is larger than 64 KB.");
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) throw new YamlError("The file contains control characters.");
  const lines = text.replace(/^\uFEFF/, "").split(/\r\n|\n|\r/);
  if (lines.length > MAX_LINES) throw new YamlError("The file has more than 600 lines.");
  const items = [];
  let started = false;
  lines.forEach((raw, i) => {
    const no = i + 1;
    const lead = /^[ \t]*/.exec(raw)[0];
    if (lead.includes("\t")) throw new YamlError(`Line ${no}: indent with spaces, not tabs.`);
    const t = stripComment(raw).trim();
    if (!t) return;
    if (t === "---") {
      if (items.length || started) throw new YamlError(`Line ${no}: only one document per file.`);
      started = true;
      return;
    }
    if (t === "...") throw new YamlError(`Line ${no}: only one document per file.`);
    items.push({ indent: lead.length, text: t, no });
  });
  return items;
}

function splitCommas(inner, no) {
  const parts = [];
  let cur = "";
  let q = "";
  for (let i = 0; i < inner.length; i += 1) {
    const c = inner[i];
    if (q) {
      cur += c;
      if (q === '"' && c === "\\") {
        i += 1;
        cur += inner[i] ?? "";
      } else if (c === q) {
        if (q === "'" && inner[i + 1] === "'") {
          i += 1;
          cur += "'";
        } else q = "";
      }
    } else if (c === '"' || c === "'") {
      q = c;
      cur += c;
    } else if (c === ",") {
      parts.push(cur.trim());
      cur = "";
    } else cur += c;
  }
  if (q) throw new YamlError(`Line ${no}: unterminated quote.`);
  parts.push(cur.trim());
  if (parts.length && parts[parts.length - 1] === "") parts.pop();
  return parts;
}

function parseScalar(s, no, inFlow = false) {
  if (s.length > MAX_SCALAR) throw new YamlError(`Line ${no}: a value is longer than ${MAX_SCALAR} characters.`);
  const c = s[0];
  if (c === '"' || c === "'") {
    if (closingQuote(s, 0) !== s.length - 1) throw new YamlError(`Line ${no}: unterminated quote, or text after the closing quote.`);
    return unquote(s, no);
  }
  if (c === "[") {
    if (inFlow || !s.endsWith("]")) throw new YamlError(`Line ${no}: a list is written [a, b] on one line, with no nesting.`);
    return splitCommas(s.slice(1, -1), no).map((part) => {
      if (part === "") throw new YamlError(`Line ${no}: an empty list item.`);
      return parseScalar(part, no, true);
    });
  }
  if (BAD_START.has(c)) throw new YamlError(`Line ${no}: a value cannot start with "${c}". Put it in quotes.`);
  if (/:(\s|$)/.test(s)) throw new YamlError(`Line ${no}: unexpected ":" in a value. Put the value in quotes.`);
  if (/^(true|false)$/i.test(s)) return s.toLowerCase() === "true";
  if (/^(yes|no|on|off|y|n)$/i.test(s)) throw new YamlError(`Line ${no}: write true or false, not ${short(s)}.`);
  if (/^(null|~)$/i.test(s)) return null;
  if (/^-?\d{1,9}$/.test(s)) return Number(s);
  return s;
}

function splitKey(t, no) {
  if (t[0] === '"' || t[0] === "'") {
    const end = closingQuote(t, 0);
    if (end < 0) throw new YamlError(`Line ${no}: unterminated quote.`);
    const rest = t.slice(end + 1);
    if (!/^:(\s|$)/.test(rest)) throw new YamlError(`Line ${no}: expected "key: value".`);
    return { key: unquote(t.slice(0, end + 1), no), rest: rest.slice(1).trim() };
  }
  const m = /^([A-Za-z0-9_][A-Za-z0-9_./-]*):(?:\s+(.*))?$/.exec(t);
  if (!m) throw new YamlError(`Line ${no}: expected "key: value" (put keys that start with * or hold other symbols in quotes): ${short(t)}`);
  return { key: m[1], rest: (m[2] ?? "").trim() };
}

function parseSeq(items, pos, indent, counter) {
  const list = [];
  while (pos < items.length) {
    const it = items[pos];
    if (it.indent < indent) break;
    if (it.indent > indent) throw new YamlError(`Line ${it.no}: unexpected indentation.`);
    if (!SEQ_ITEM.test(it.text)) break;
    const rest = it.text.slice(1).trim();
    if (!rest) throw new YamlError(`Line ${it.no}: a list item must be a plain value on the same line.`);
    if (++counter.n > MAX_NODES) throw new YamlError("The file has too many entries.");
    list.push(parseScalar(rest, it.no));
    pos += 1;
  }
  return { value: list, pos };
}

function parseMap(items, pos, indent, depth, counter) {
  const map = Object.create(null);
  while (pos < items.length) {
    const it = items[pos];
    if (it.indent < indent) break;
    if (it.indent > indent) throw new YamlError(`Line ${it.no}: unexpected indentation.`);
    if (SEQ_ITEM.test(it.text)) throw new YamlError(`Line ${it.no}: a list item with no key above it.`);
    const { key, rest } = splitKey(it.text, it.no);
    if (FORBIDDEN_KEYS.has(key)) throw new YamlError(`Line ${it.no}: the key ${short(key)} is not allowed.`);
    if (key in map) throw new YamlError(`Line ${it.no}: the key ${short(key)} appears twice.`);
    if (++counter.n > MAX_NODES) throw new YamlError("The file has too many entries.");
    pos += 1;
    if (rest) {
      map[key] = parseScalar(rest, it.no);
      continue;
    }
    const next = items[pos];
    if (next && (next.indent > indent || (next.indent === indent && SEQ_ITEM.test(next.text)))) {
      const r = parseBlock(items, pos, next.indent, depth + 1, counter);
      map[key] = r.value;
      pos = r.pos;
    } else map[key] = null;
  }
  return { value: map, pos };
}

function parseBlock(items, pos, indent, depth, counter) {
  if (depth > MAX_DEPTH) throw new YamlError(`Line ${items[pos].no}: nested more than ${MAX_DEPTH} levels deep.`);
  return SEQ_ITEM.test(items[pos].text) ? parseSeq(items, pos, indent, counter) : parseMap(items, pos, indent, depth, counter);
}

/** -> null for an empty file, else the parsed value (maps have no prototype). Throws YamlError. */
export function parseYaml(text) {
  const items = tokenize(text);
  if (items.length === 0) return null;
  const r = parseBlock(items, 0, items[0].indent, 0, { n: 0 });
  if (r.pos < items.length) throw new YamlError(`Line ${items[r.pos].no}: unexpected content.`);
  return r.value;
}
