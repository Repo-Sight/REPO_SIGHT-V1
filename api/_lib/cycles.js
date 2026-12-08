// api/_lib/cycles.js
//
// Dependency cycles (V3 plan, Phase 4 item 11). A cycle is a set of files that all depend on each
// other, directly or through others: change one and you may have to touch the rest, and none of
// them can be built, tested or understood alone.
//
// The engine writes each file's `dependencies.dependsOn` into the JSON report, and a cycle is a
// strongly connected component of size 2 or more in that graph. This module finds them (iterative
// Tarjan, so a 40,000-file repository cannot overflow the call stack) and compares a base report
// with a head report to say which cycles a change introduced.
//
// Pure module: no I/O, never throws on junk input, output is deterministic (sorted by path).
//
// Coverage follows the engine's graph, not this module (see docs/cycles.md): C, C++ and Java
// includes and imports by file name; JavaScript and TypeScript relative imports; Python imports;
// C# types a file uses from namespaces it can see; PHP `use` of a class a file declares, and
// require/include of a literal path. `edges` in the result says how many edges the
// scan had, so a caller can tell "no cycles" from "no graph".
// One sentence for people: what the graph reads and what it does not.
export const CYCLE_COVERAGE_NOTE =
  "Dependencies are read from C, C++ and Java includes and imports, JavaScript and TypeScript relative imports, Python imports, C# type use and PHP use statements and require/include paths. Packages, path aliases, require() and re-exports are not followed.";
export const MAX_CYCLES = 50;
export const MAX_FILES_LISTED = 20;

const byString = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// -> { paths, adj, comps, edges }; `comps` are arrays of indices into `paths`, each of size >= 2,
// each sorted ascending, the list sorted by size (largest first) then by first path.
function components(files) {
  const list = Array.isArray(files) ? files : [];
  const seen = new Set();
  const paths = [];
  for (const f of list) {
    if (f && typeof f.path === "string" && !seen.has(f.path)) {
      seen.add(f.path);
      paths.push(f.path);
    }
  }
  paths.sort(byString);
  const idx = new Map(paths.map((p, i) => [p, i]));
  const n = paths.length;

  const adj = paths.map(() => []);
  let edges = 0;
  for (const f of list) {
    const i = idx.get(f?.path);
    if (i === undefined) continue;
    const deps = f.dependencies?.dependsOn;
    if (!Array.isArray(deps)) continue;
    const set = new Set();
    for (const d of deps) {
      const j = idx.get(d);
      if (j !== undefined && j !== i) set.add(j);
    }
    adj[i] = [...set].sort((a, b) => a - b);
    edges += adj[i].length;
  }

  // Iterative Tarjan.
  const index = new Int32Array(n).fill(-1);
  const low = new Int32Array(n);
  const onStack = new Uint8Array(n);
  const stack = [];
  const comps = [];
  let counter = 0;
  for (let s = 0; s < n; s++) {
    if (index[s] !== -1) continue;
    index[s] = low[s] = counter++;
    stack.push(s);
    onStack[s] = 1;
    const calls = [[s, 0]];
    while (calls.length) {
      const frame = calls[calls.length - 1];
      const v = frame[0];
      if (frame[1] < adj[v].length) {
        const w = adj[v][frame[1]++];
        if (index[w] === -1) {
          index[w] = low[w] = counter++;
          stack.push(w);
          onStack[w] = 1;
          calls.push([w, 0]);
        } else if (onStack[w]) {
          low[v] = Math.min(low[v], index[w]);
        }
      } else {
        if (low[v] === index[v]) {
          const comp = [];
          let w;
          do {
            w = stack.pop();
            onStack[w] = 0;
            comp.push(w);
          } while (w !== v);
          if (comp.length > 1) comps.push(comp.sort((a, b) => a - b));
        }
        calls.pop();
        if (calls.length) {
          const u = calls[calls.length - 1][0];
          low[u] = Math.min(low[u], low[v]);
        }
      }
    }
  }
  comps.sort((a, b) => b.length - a.length || a[0] - b[0]);
  return { paths, adj, comps, edges };
}

// One concrete loop through the component, to show a reader: start at the first file, walk the
// shortest way back to it. -> ["a.h", "b.h", "c.h", "a.h"]
function witness(model, comp) {
  const inComp = new Set(comp);
  const start = comp[0];
  const parent = new Map([[start, -1]]);
  const dist = new Map([[start, 0]]);
  const queue = [start];
  for (let q = 0; q < queue.length; q++) {
    const v = queue[q];
    for (const w of model.adj[v]) {
      if (!inComp.has(w) || dist.has(w)) continue;
      dist.set(w, dist.get(v) + 1);
      parent.set(w, v);
      queue.push(w);
    }
  }
  let last = -1;
  for (const u of comp) {
    if (!dist.has(u) || !model.adj[u].includes(start)) continue;
    if (last === -1 || dist.get(u) < dist.get(last)) last = u;
  }
  if (last === -1) return comp.map((i) => model.paths[i]).concat(model.paths[start]);
  const back = [];
  for (let v = last; v !== -1; v = parent.get(v)) back.push(v);
  back.reverse();
  return back.map((i) => model.paths[i]).concat(model.paths[start]);
}

function describe(model, comp) {
  const files = comp.map((i) => model.paths[i]);
  return {
    size: comp.length,
    files: files.slice(0, MAX_FILES_LISTED),
    filesTruncated: files.length > MAX_FILES_LISTED,
    loop: witness(model, comp),
  };
}

/**
 * All dependency cycles in a report's `files`.
 * -> { cycles: [{ size, files, filesTruncated, loop }], total, truncated, filesInCycles, edges }
 * `edges` is the number of file-to-file dependencies the scan had (0 means there was no graph).
 */
export function findCycles(files) {
  const model = components(files);
  return {
    cycles: model.comps.slice(0, MAX_CYCLES).map((c) => describe(model, c)),
    total: model.comps.length,
    truncated: model.comps.length > MAX_CYCLES,
    filesInCycles: model.comps.reduce((a, c) => a + c.length, 0),
    edges: model.edges,
  };
}

/**
 * What a change did to the cycles. A head cycle is
 *   "new"    when none of its files were in a base cycle,
 *   "grown"  when it contains files that were not in the base cycles it overlaps, or it joined two
 *            or more base cycles into one (`addedFiles` lists the new files, up to 20).
 * Cycles that already existed unchanged are not reported: that is old debt, not this change.
 * -> { introduced: [{ status, size, files, filesTruncated, loop, addedFiles }], resolved, headTotal, baseTotal }
 */
export function cycleChanges(baseFiles, headFiles) {
  const base = components(baseFiles);
  const head = components(headFiles);

  const baseOf = new Map();
  base.comps.forEach((c, ci) => c.forEach((i) => baseOf.set(base.paths[i], ci)));
  const headFilesInCycles = new Set();
  for (const c of head.comps) for (const i of c) headFilesInCycles.add(head.paths[i]);

  const introduced = [];
  for (const c of head.comps) {
    const hit = new Set();
    for (const i of c) {
      const ci = baseOf.get(head.paths[i]);
      if (ci !== undefined) hit.add(ci);
    }
    if (hit.size === 0) {
      introduced.push({ status: "new", ...describe(head, c), addedFiles: [] });
      continue;
    }
    const covered = new Set();
    for (const ci of hit) for (const i of base.comps[ci]) covered.add(base.paths[i]);
    const added = c.map((i) => head.paths[i]).filter((p) => !covered.has(p));
    if (added.length > 0 || hit.size > 1) {
      introduced.push({ status: "grown", ...describe(head, c), addedFiles: added.slice(0, MAX_FILES_LISTED) });
    }
  }

  let resolved = 0;
  for (const c of base.comps) {
    if (!c.some((i) => headFilesInCycles.has(base.paths[i]))) resolved++;
  }
  return {
    introduced: introduced.slice(0, MAX_CYCLES),
    introducedTotal: introduced.length,
    resolved,
    headTotal: head.comps.length,
    baseTotal: base.comps.length,
    // File-to-file dependencies in each scan: 0 means there was no graph, not that the code is cycle-free.
    headEdges: head.edges,
    baseEdges: base.edges,
  };
}
