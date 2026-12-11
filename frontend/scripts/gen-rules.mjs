// Generates the /rules/ pages from the rule catalog plus worked examples.
//
//   node frontend/scripts/gen-rules.mjs            write the pages, manifest entries and sitemap block
//   node frontend/scripts/gen-rules.mjs --check    exit 1 if the committed files differ (CI runs the same check)
//
// Inputs:  api/_lib/ruleCatalog.js          the one source of truth for what/why/fix/caveat, tier, confidence
//          src/content/rule-examples.json   hand-written lead, before, after and note per page
// Outputs: src/content/pages/rules/*.html   page bodies (committed, like every other page)
//          src/content/manifest.json        entries for /rules/ and /rules/<ruleId>.html
//          public/sitemap.xml               block between the rules:begin and rules:end markers
//
// Every example is run through the real analyser in scripts/rules-pages.test.mjs: the "before" must raise
// the rule and the "after" must raise nothing, so the pages cannot drift from what the engine does.
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { listRules } from "../../api/_lib/ruleCatalog.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const FRONTEND = join(HERE, "..");
const CONTENT = join(FRONTEND, "src", "content");
const PAGES = join(CONTENT, "pages");
const ORIGIN = "https://www.repo-sight.com";
/** Display order and names; the same order as the language links in the site navigation. */
export const LANG_NAMES = {
  c: "C",
  cpp: "C++",
  python: "Python",
  java: "Java",
  typescript: "TypeScript",
  javascript: "JavaScript",
  csharp: "C#",
  go: "Go",
  php: "PHP",
};

/** "py-bare-except" and "go-bare-except" are the same problem in two languages: same family. */
export const familyOf = (ruleId) => ruleId.replace(/^(cpp|csharp|java|php|go|py|js|ts|c)-/, "");

const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const attr = (s) => esc(s).replace(/"/g, "&quot;");
/** Catalog prose uses " -- " as a dash; the rest of the site uses &mdash;. */
const prose = (s) => esc(s).replace(/ -- /g, " &mdash; ");
const code = (s) => `<pre><code>${esc(s.replace(/\n+$/, ""))}</code></pre>`;
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

function ruleHtml(rule, ex, related, pageIds) {
  const lang = LANG_NAMES[rule.language];
  const parts = [];
  parts.push(`<h1>${esc(rule.title)} in ${esc(lang)}</h1>`);
  parts.push(`    <p class="legal-updated"><a href="/rules/">&larr; All rules</a></p>`);
  parts.push(`    <p>${prose(ex.lead)}</p>`);
  parts.push(
    `    <p><strong>Rule ID:</strong> <code>${esc(rule.ruleId)}</code> &middot; <strong>Impact:</strong> ${rule.tier} &middot; <strong>Confidence:</strong> ${rule.confidence} &middot; <strong>Type:</strong> ${rule.category}</p>`,
  );
  parts.push(
    `    <p>Impact is how serious the problem is if the finding is real. Confidence is how likely a match is to be a genuine problem and not a harmless pattern.</p>`,
  );
  parts.push(`    <h2>What REPO-SIGHT flags</h2>\n    <p>${prose(rule.what)}</p>`);
  parts.push(`    <h2>Why it matters</h2>\n    <p>${prose(rule.why)}</p>`);
  parts.push(`    <h2>Before and after</h2>`);
  parts.push(`    <p>This is <code>${esc(ex.file)}</code> before the fix. REPO-SIGHT reports <code>${esc(rule.ruleId)}</code> on it.</p>`);
  parts.push(code(ex.before));
  parts.push(`    <p>And after the fix. REPO-SIGHT reports no findings for it.</p>`);
  parts.push(code(ex.after));
  parts.push(`    <p>${prose(ex.note)}</p>`);
  parts.push(`    <h2>How to fix it</h2>\n    <p>${prose(rule.fix)}</p>`);
  if (rule.caveat || ex.limit) {
    const items = [rule.caveat, ex.limit].filter(Boolean).map((t) => `    <p>${prose(t)}</p>`);
    parts.push(`    <h2>Limits of this check</h2>\n${items.join("\n")}`);
  }
  if (related.length > 0) {
    const items = related.map((r) => {
      const href = pageIds.has(r.ruleId) ? `/rules/${r.ruleId}.html` : `/rules/#${r.ruleId}`;
      return `      <li><a href="${attr(href)}">${esc(LANG_NAMES[r.language])}</a>: ${esc(r.title)} (<code>${esc(r.ruleId)}</code>)</li>`;
    });
    parts.push(`    <h2>The same problem in other languages</h2>\n    <ul>\n${items.join("\n")}\n    </ul>`);
  }
  parts.push(
    `    <p>To see which rules fire in your own code, <a href="/">scan a repository</a> or read about the <a href="/${rule.language}-code-analyzer.html">${esc(lang)} analyzer</a>.</p>`,
  );
  return parts.join("\n\n") + "\n";
}

function indexHtml(rules, pageIds) {
  const langs = Object.keys(LANG_NAMES).filter((l) => rules.some((r) => r.language === l));
  const parts = [];
  parts.push(`<h1>Rule reference</h1>`);
  parts.push(
    `    <p>Every check REPO-SIGHT applies: ${plural(rules.length, "rule", "rules")} across ${plural(langs.length, "language", "languages")}. Each rule has an impact (how serious the problem is if the finding is real) and a confidence (how likely a match is to be a genuine problem). The analyser reads tokens and does not follow data between functions, so the confidence is part of the finding.</p>`,
  );
  parts.push(`    <p>Rules with a worked before-and-after example link to their own page. The rest are listed here.</p>`);
  for (const l of langs) {
    const mine = rules.filter((r) => r.language === l);
    const items = mine.map((r) => {
      const name = pageIds.has(r.ruleId) ? `<a href="/rules/${r.ruleId}.html">${esc(r.title)}</a>` : esc(r.title);
      return `      <li id="${attr(r.ruleId)}">${name} &mdash; <code>${esc(r.ruleId)}</code>, ${r.tier} impact, ${r.confidence} confidence</li>`;
    });
    parts.push(
      `    <h2 id="${l}">${esc(LANG_NAMES[l])} (${plural(mine.length, "rule", "rules")})</h2>\n    <ul>\n${items.join("\n")}\n    </ul>`,
    );
  }
  parts.push(`    <p>To see which of these fire in your own code, <a href="/">scan a repository</a>.</p>`);
  return parts.join("\n\n") + "\n";
}

// No <lastmod>: scripts/check-prerender.mjs allows it only where a date source exists (/learn/ articles).
const sitemapUrl = (path, priority) =>
  `  <url>\n    <loc>${ORIGIN}${path}</loc>\n    <changefreq>monthly</changefreq>\n    <priority>${priority}</priority>\n  </url>`;

const BEGIN = "  <!-- rules:begin (generated by frontend/scripts/gen-rules.mjs) -->";
const END = "  <!-- rules:end -->";

/**
 * Pure: builds every generated artefact from the catalog, the examples and the current manifest and sitemap text.
 * @returns {{ fragments: Map<string, string>, manifest: object[], sitemap: string }}
 */
export function buildRulePages({ rules, examples, manifest, sitemap }) {
  const byId = new Map(rules.map((r) => [r.ruleId, r]));
  const pageIds = new Set(examples.map((e) => e.ruleId));
  const fragments = new Map();
  const entries = [];

  const indexTitle = `Static analysis rule reference for ${Object.keys(LANG_NAMES).filter((l) => rules.some((r) => r.language === l)).length} languages | REPO-SIGHT`;
  const indexDesc = `All ${rules.length} rules REPO-SIGHT applies to C, C++, Python, Java, TypeScript, JavaScript, C#, Go and PHP, with impact, confidence and worked fixes.`;
  fragments.set("rules/index.html", indexHtml(rules, pageIds));
  entries.push({
    path: "/rules/",
    file: "rules/index.html",
    kind: "legal",
    title: indexTitle,
    description: indexDesc,
    canonical: `${ORIGIN}/rules/`,
    ogTitle: indexTitle,
    ogDescription: indexDesc,
    robots: "index, follow",
  });

  for (const ex of examples) {
    const rule = byId.get(ex.ruleId);
    if (!rule) throw new Error(`rule-examples.json names an unknown rule: ${ex.ruleId}`);
    const lang = LANG_NAMES[rule.language];
    const related = rules.filter((r) => r.ruleId !== rule.ruleId && familyOf(r.ruleId) === familyOf(rule.ruleId));
    const path = `/rules/${rule.ruleId}.html`;
    const title = `${rule.title} in ${lang} | REPO-SIGHT`;
    const description = `${rule.title} in ${lang}: what the ${rule.ruleId} rule flags, why it matters, and a before-and-after fix. ${rule.tier} impact, ${rule.confidence} confidence.`;
    fragments.set(`rules/${rule.ruleId}.html`, ruleHtml(rule, ex, related, pageIds));
    entries.push({
      path,
      file: `rules/${rule.ruleId}.html`,
      kind: "legal",
      title,
      description,
      canonical: `${ORIGIN}${path}`,
      ogTitle: title,
      ogDescription: description,
      robots: "index, follow",
    });
  }
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  // Manifest: drop every old /rules/ entry, then put the new ones where /rules/ sorts.
  const rest = manifest.filter((p) => !p.path.startsWith("/rules/"));
  const at = rest.findIndex((p) => p.path > "/rules/");
  const merged = at === -1 ? [...rest, ...entries] : [...rest.slice(0, at), ...entries, ...rest.slice(at)];

  // Sitemap: replace the marked block, or add it before </urlset> the first time.
  const block = [BEGIN, ...entries.map((e) => sitemapUrl(e.path, e.path === "/rules/" ? "0.6" : "0.5")), END].join("\n");
  let nextSitemap;
  if (sitemap.includes(BEGIN) && sitemap.includes(END)) {
    nextSitemap = sitemap.slice(0, sitemap.indexOf(BEGIN)) + block + sitemap.slice(sitemap.indexOf(END) + END.length);
  } else {
    nextSitemap = sitemap.replace(/\n?<\/urlset>/, `\n${block}\n</urlset>`);
  }
  return { fragments, manifest: merged, sitemap: nextSitemap };
}

const MANIFEST_PATH = join(CONTENT, "manifest.json");
const SITEMAP_PATH = join(FRONTEND, "public", "sitemap.xml");
const RULES_DIR = join(PAGES, "rules");

export function readInputs() {
  return {
    rules: listRules(),
    examples: JSON.parse(readFileSync(join(CONTENT, "rule-examples.json"), "utf8")),
    manifest: JSON.parse(readFileSync(MANIFEST_PATH, "utf8")),
    sitemap: readFileSync(SITEMAP_PATH, "utf8"),
  };
}

/** Compares the generated artefacts with the files on disk. Returns a list of problems (empty = in sync). */
export function diffAgainstDisk(out) {
  const problems = [];
  for (const [rel, text] of out.fragments) {
    const p = join(PAGES, rel);
    if (!existsSync(p)) problems.push(`missing ${rel}`);
    else if (readFileSync(p, "utf8") !== text) problems.push(`out of date: ${rel}`);
  }
  const onDisk = existsSync(RULES_DIR) ? readdirSync(RULES_DIR).filter((f) => f.endsWith(".html")) : [];
  for (const f of onDisk) if (!out.fragments.has(`rules/${f}`)) problems.push(`stale file: rules/${f}`);
  if (readFileSync(MANIFEST_PATH, "utf8") !== JSON.stringify(out.manifest, null, 2) + "\n") problems.push("out of date: manifest.json");
  if (readFileSync(SITEMAP_PATH, "utf8") !== out.sitemap) problems.push("out of date: sitemap.xml");
  return problems;
}

function main() {
  const out = buildRulePages(readInputs());
  if (process.argv.includes("--check")) {
    const problems = diffAgainstDisk(out);
    if (problems.length > 0) {
      console.error(problems.join("\n") + "\nRun: node frontend/scripts/gen-rules.mjs");
      process.exit(1);
    }
    console.log(`rules pages in sync (${out.fragments.size} pages)`);
    return;
  }
  mkdirSync(RULES_DIR, { recursive: true });
  for (const f of readdirSync(RULES_DIR)) if (f.endsWith(".html")) rmSync(join(RULES_DIR, f));
  for (const [rel, text] of out.fragments) writeFileSync(join(PAGES, rel), text);
  writeFileSync(MANIFEST_PATH, JSON.stringify(out.manifest, null, 2) + "\n");
  writeFileSync(SITEMAP_PATH, out.sitemap);
  console.log(`wrote ${out.fragments.size} pages`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
