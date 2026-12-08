# Dependency cycles

A cycle is a set of files that depend on each other, directly or through others. Change one and you may have to touch the rest, and none of them can be built, tested or understood alone. The engine writes each file's `dependencies.dependsOn` into the JSON report, and a cycle is a group of two or more files that can all reach each other in that graph (`api/_lib/cycles.js`, iterative Tarjan, linear time, so a 40,000-file repository cannot overflow the stack).

## Where you see them

- **Pull requests (the Action).** When the change adds a cycle or makes one bigger, the comment shows `### New dependency cycle` with one concrete loop (`a.h → b.h → c.h → a.h`) and, for a grown cycle, the files that joined it. Cycles that already existed unchanged are old debt and are not listed. The `new-cycles` output counts what the change added or grew; it is empty when there is no base to compare with.
- **MCP.** `scan` returns the number of cycles, the graph's edge count and the three biggest loops (`docs/mcp.md`).

"Grown" means the cycle now holds files it did not hold before, or two cycles became one.

## What counts as a dependency

The graph is only as complete as the engine's rules for turning an import into a file in the scan (`analyser/src/metrics/ImportResolver.cpp`). A wrong edge is worse than a missing one, because it can invent a cycle, so anything ambiguous is left out.

| Language | Read | Not read |
| --- | --- | --- |
| C, C++ | quoted `#include "x"`: against the including file's folder first, then as the tail of a path in the scan (so `"mylib/http.h"` finds `include/mylib/http.h`); of several matches the one sharing the most folders with the including file wins | `<angle>` includes (system headers); a name that fits two equally distant files (`config.h` in two modules) draws no edge, because the build's include paths are not known |
| Java | `import a.b.C`, `a.b.C.member` and `a.b.C.Inner`, matched to `a/b/C.java` by the whole package path (`java.util.List` never lands on your own `List.java`); nearest of several wins, a tie draws no edge | wildcard imports (`a.b.*`); classes of the same package, which need no import |
| JavaScript, TypeScript | `import ... from "./x"` and `"../x"`, resolved against the importing file's folder: the path as written, `.js` written for a `.ts` file, each extension, then `x/index.<ext>` | packages (`react`), aliases (`@/x`, tsconfig `paths`), `require()`, `export ... from` re-exports; type-only imports (`import type ...`, `import { type A, type B } ...`) |
| Python | `import a.b` and `from a.b import c`, relative (`from .x`, `from ..y`) and absolute (from the source root: the first folder that has no `__init__.py`, then each folder above it); `a/b.py`, then `a/b/__init__.py` | the standard library and installed packages (not in the scan); imports inside `if TYPE_CHECKING:` (or `if typing.TYPE_CHECKING:`); `from pkg import module` links to `pkg/__init__.py`, not to `pkg/module.py`; a module importing its own package (`from . import x`, `import pkg` inside `pkg`) is not an edge, because the package is always imported first |
| C# | A file depends on another when it mentions a type that only that file declares, in a namespace it can see: its own, an enclosing one, one it has a `using` for, or the global namespace | a type declared in two visible files (a partial class) draws no edge; `using static`, aliases, `global using`, qualified names (`Acme.Models.Customer`) and type names used only after a `.` |
| PHP | `use A\B\C;` (also `as`, group `use A\{B, C}`) when exactly one file in the scan declares that fully qualified class, interface, trait or enum: matched on the declared `namespace` plus the type name, ignoring case, not on folders (PSR-4 maps a namespace prefix to any folder); `require` / `include` (and `_once`) of a literal path, resolved like a C include | classes of the same namespace, which need no `use`; inline qualified names (`new \App\Foo()`); autoloading; `use function` and `use const`; a name declared by two files, or a file with several namespaces, draws no edge; an include whose path comes from a variable |

Two limits worth knowing before you make `no_new_cycles` required:

- **All imports count, wherever they sit.** An import under `if TYPE_CHECKING:` (Python) or `import type` (TypeScript) is a design dependency but not a runtime one, and it is counted. Typed codebases that use these a lot will see cycles that run nothing.
- **C# is by type, not by namespace.** Linking every file of a namespace to every file that imports it would turn almost every C# project into one big cycle. The type-by-type rule is stricter but token-based: a type reached only through `var` or a base class's member is not seen.

`graphEdges` in the MCP answer is the number of edges the scan had: `0` means there was no graph, not that the code is cycle-free. The gate says *skipped* in that case.

## The gate

`no_new_cycles: true` in `repo-sight.yml` (see `docs/gates.md`) fails the check when the change introduces a cycle or grows one, and shows one concrete loop per cycle in the comment and as an error on the loop's first file. It compares against the base commit, so it needs one.
