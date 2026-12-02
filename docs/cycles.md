# Dependency cycles

A cycle is a set of files that depend on each other, directly or through others. Change one and you may have to touch the rest, and none of them can be built, tested or understood alone. REPO-SIGHT finds them with no engine change: the engine already writes each file's `dependencies.dependsOn` into the JSON report, and a cycle is a group of two or more files that can all reach each other in that graph (`api/_lib/cycles.js`, iterative Tarjan, linear time, so a 40,000-file repository cannot overflow the stack).

## Where you see them

- **Pull requests (the Action).** When the change adds a cycle or makes one bigger, the comment shows `### New dependency cycle` with one concrete loop (`a.h → b.h → c.h → a.h`) and, for a grown cycle, the files that joined it. Cycles that already existed unchanged are old debt and are not listed. The `new-cycles` output counts what the change added or grew; it is empty when there is no base to compare with.
- **MCP.** `scan` returns the number of cycles, the graph's edge count and the three biggest loops (`docs/mcp.md`).

"Grown" means the cycle now holds files it did not hold before, or two cycles became one.

## Coverage

The cycles are only as complete as the engine's graph, which today resolves **C and C++ `#include` and Java `import`** to files in the scan. The engine writes no edges for JavaScript, TypeScript, Python or C# imports, so cycles among those files are not seen. `graphEdges` in the MCP answer is the number of edges the scan had: `0` means there was no graph, not that the code is cycle-free. Resolving the other languages' imports is an engine change and a separate piece of work.

No gate (`repo-sight.yml`) fails on a cycle yet.
