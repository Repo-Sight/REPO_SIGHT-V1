// action/lib/config.mjs
//
// REPO-SIGHT gates (V3 plan, item 8): `repo-sight.yml`, validated. Strict on purpose: a gate that
// silently ignores a typo ("fail_unde: 70") is a gate that does not exist, so an unknown key, a wrong
// type or an out-of-range number is an error and the job fails with a message that names the key.
//
//   version: 1                 required
//   preset: ai-agent           optional; its values are defaults, anything you write wins
//   fail_under: 70             fail when the score is below this (0 to 100)
//   no_new_critical: true      fail on a NEW critical finding at or above min_confidence
//   no_new_cycles: true        fail when this change adds a dependency cycle or makes one bigger
//   min_confidence: high       high (default), medium or low: how sure a finding must be to block
//   max_function_lines: 80     fail when a function this change adds or edits is longer than this,
//                              unless it was already that long and did not grow
//   ignore: ["vendor/**"]      paths left out of the scan entirely (a filtered copy is scanned)
//   demote_tests: false        findings in test/fixture paths rank lower in Fix First (default true);
//                              false turns that built-in rule off. Score and gates are unchanged.
//   demote: ["examples/**"]    more paths to rank lower in Fix First (same patterns as `ignore`)
//   gate_tests: false          findings and long functions in demoted (test/fixture) paths do not block
//                              (default false); true counts them like production code. They stay visible
//                              as warnings either way.
//   rules:                     per rule id or pattern: skip | warn | block
//     "*-complex-function": block     a NEW finding of this rule fails, whatever its confidence
//     js-empty-catch-block: skip      findings of this rule are dropped from the report
//     py-todo-without-ticket: warn    never fails, even when it would be critical
//
// No file means no gate: the Action stays non-blocking, as before. `languages` (per-pattern
// language override) is not supported: the engine has no such switch yet.
import { compilePathGlob, compileRuleGlob, GlobError } from "./glob.mjs";
import { parseYaml, YamlError } from "./yaml.mjs";

export class ConfigError extends Error {}

export const CONFIG_FILE = "repo-sight.yml";
export const MAX_CONFIG_BYTES = 64 * 1024;

const KEYS = ["version", "preset", "fail_under", "no_new_critical", "no_new_cycles", "min_confidence", "max_function_lines", "ignore", "demote_tests", "demote", "gate_tests", "rules"];
const MODES = ["skip", "warn", "block"];
const CONFIDENCES = ["high", "medium", "low"];

// Presets are defaults. The ai-agent one targets code a coding agent writes: long functions, tangled
// control flow and "rest of the code remains" placeholders. It blocks only on what the engine is sure
// about (complex functions: high confidence) and on the placeholder rule, which is medium confidence.
// 60 lines is my judgment, not measured data: the engine's own long-function rule fires at 100.
export const PRESETS = Object.freeze({
  "ai-agent": Object.freeze({
    no_new_critical: true,
    max_function_lines: 60,
    rules: Object.freeze([
      ["*-complex-function", "block"],
      ["*-unreviewed-placeholder", "block"],
    ]),
  }),
});

const isInt = (v) => Number.isInteger(v);
const fail = (msg) => {
  throw new ConfigError(msg);
};

/** repo-sight.yml text -> normalized config. Throws ConfigError with a message fit for the job log. */
export function parseConfig(text) {
  let doc;
  try {
    doc = parseYaml(text);
  } catch (err) {
    if (err instanceof YamlError) throw new ConfigError(err.message);
    throw err;
  }
  if (doc === null) fail("The file is empty. Start it with \"version: 1\".");
  if (typeof doc !== "object" || Array.isArray(doc)) fail("The file must be a list of \"key: value\" lines.");
  for (const key of Object.keys(doc)) {
    if (!KEYS.includes(key)) fail(`Unknown key "${key.slice(0, 40)}". Supported keys: ${KEYS.join(", ")}.`);
  }
  if (doc.version !== 1) fail("\"version: 1\" is required (it is the only version).");

  let preset = null;
  if ("preset" in doc) {
    if (typeof doc.preset !== "string" || !Object.hasOwn(PRESETS, doc.preset)) fail(`"preset" must be one of: ${Object.keys(PRESETS).join(", ")}.`);
    preset = doc.preset;
  }
  const base = preset ? PRESETS[preset] : {};

  const pick = (key, fallback) => (key in doc ? doc[key] : (base[key] ?? fallback));

  const failUnder = pick("fail_under", null);
  if (failUnder !== null && !(isInt(failUnder) && failUnder >= 0 && failUnder <= 100)) fail("\"fail_under\" must be a whole number from 0 to 100.");

  const noNewCritical = pick("no_new_critical", false);
  if (typeof noNewCritical !== "boolean") fail("\"no_new_critical\" must be true or false.");

  const noNewCycles = pick("no_new_cycles", false);
  if (typeof noNewCycles !== "boolean") fail("\"no_new_cycles\" must be true or false.");

  const minConfidence = pick("min_confidence", "high");
  if (!CONFIDENCES.includes(minConfidence)) fail(`"min_confidence" must be one of: ${CONFIDENCES.join(", ")}.`);

  const maxFunctionLines = pick("max_function_lines", null);
  if (maxFunctionLines !== null && !(isInt(maxFunctionLines) && maxFunctionLines >= 5 && maxFunctionLines <= 2000)) fail("\"max_function_lines\" must be a whole number from 5 to 2000.");

  let ignore = [];
  if ("ignore" in doc) {
    if (!Array.isArray(doc.ignore) || doc.ignore.some((p) => typeof p !== "string")) fail("\"ignore\" must be a list of path patterns.");
    if (doc.ignore.length > 100) fail("\"ignore\" may have at most 100 patterns.");
    ignore = doc.ignore.map((p) => p.trim());
    for (const p of ignore) {
      try {
        compilePathGlob(p);
      } catch (err) {
        if (err instanceof GlobError) fail(`"ignore" entry "${p.slice(0, 40)}": ${err.message}.`);
        throw err;
      }
    }
  }

  const demoteTests = "demote_tests" in doc ? doc.demote_tests : true;
  if (typeof demoteTests !== "boolean") fail("\"demote_tests\" must be true or false.");

  let demote = [];
  if ("demote" in doc) {
    if (!Array.isArray(doc.demote) || doc.demote.some((p) => typeof p !== "string")) fail("\"demote\" must be a list of path patterns.");
    if (doc.demote.length > 100) fail("\"demote\" may have at most 100 patterns.");
    demote = doc.demote.map((p) => p.trim());
    for (const p of demote) {
      try {
        compilePathGlob(p);
      } catch (err) {
        if (err instanceof GlobError) fail(`"demote" entry "${p.slice(0, 40)}": ${err.message}.`);
        throw err;
      }
    }
  }

  const gateTests = "gate_tests" in doc ? doc.gate_tests : false;
  if (typeof gateTests !== "boolean") fail("\"gate_tests\" must be true or false.");

  const rules = [];
  if ("rules" in doc && doc.rules !== null) {
    if (typeof doc.rules !== "object" || Array.isArray(doc.rules)) fail("\"rules\" must map a rule id or pattern to skip, warn or block.");
    const entries = Object.entries(doc.rules);
    if (entries.length > 100) fail("\"rules\" may have at most 100 entries.");
    for (const [pattern, mode] of entries) {
      try {
        compileRuleGlob(pattern);
      } catch (err) {
        if (err instanceof GlobError) fail(`"rules" key "${pattern.slice(0, 40)}": ${err.message}.`);
        throw err;
      }
      if (!MODES.includes(mode)) fail(`"rules" entry "${pattern.slice(0, 40)}" must be one of: ${MODES.join(", ")} (not on/off: YAML reads those as booleans).`);
      rules.push({ pattern, mode });
    }
  }
  // Your own rules come first, so they win over the preset's when both match.
  for (const [pattern, mode] of base.rules ?? []) if (!rules.some((r) => r.pattern === pattern)) rules.push({ pattern, mode });

  return { version: 1, preset, failUnder, noNewCritical, noNewCycles, minConfidence, maxFunctionLines, ignore, demoteTests, demote, gateTests, rules };
}
