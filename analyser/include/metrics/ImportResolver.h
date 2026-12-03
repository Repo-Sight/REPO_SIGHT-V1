#pragma once

#include "parser/ParseResult.h"

#include <cstddef>
#include <string>
#include <unordered_map>
#include <utility>
#include <vector>

namespace cma {

// Turns an import written in source into the file it names, for the dependency graph
// (MetricsEngine::buildDependencyGraph). C, C++ and Java keep the suffix matching in
// MetricsEngine.cpp; JavaScript, TypeScript, Python and C# have their own rules here, because
// an import there is a relative path, a dotted module or a namespace, not a file name.
//
// Every resolver answers with an index into the list the PathIndex was built from, or
// PathIndex::npos: unresolved, external (a package, the standard library) or the file itself.
// A wrong edge is worse than a missing one (it can invent a dependency cycle), so anything
// ambiguous stays unresolved.

class PathIndex {
public:
    static constexpr std::size_t npos = static_cast<std::size_t>(-1);

    // `paths[i]` is file i. Separators: '\\' is read as '/'. If two paths read the same, the first wins.
    explicit PathIndex(const std::vector<std::string>& paths);

    // Index of the file at exactly this path (already with '/' separators), or npos.
    [[nodiscard]] std::size_t find(const std::string& slashPath) const;

private:
    std::unordered_map<std::string, std::size_t> m_byPath;
};

[[nodiscard]] std::string toSlashes(std::string path);

// JavaScript / TypeScript. Only relative specifiers ("./x", "../x/y", ".") are resolved, against the
// importing file's folder, the way Node and TypeScript do: the path as written, `.js` written for a
// `.ts` file, then each extension, then `<path>/index.<ext>`. A package ("react", "@scope/pkg") or an
// alias ("@/x", "~/x", a tsconfig path) is external or unknown, so it stays unresolved.
// `language` is "javascript" or "typescript" and sets which extension is tried first.
[[nodiscard]] std::size_t resolveJsImport(const PathIndex& index, const std::string& fromPath,
                                          const std::string& language, const std::string& specifier);

// Python. `target` is what the parser keeps of the directive: "a.b.c", ".mod", "..pkg.mod", ".".
//   relative   resolved exactly: one dot is the importing file's folder, each further dot one folder up;
//              `<path>.py`, then `<path>/__init__.py` (a bare "." names the folder's `__init__.py`).
//   absolute   looked up from the importing file's source root: the first folder at or above it that has
//              no `__init__.py`, then each folder above that (covers `src/` layouts and scripts).
//              The standard library and installed packages are not in the scan, so they stay external.
// `from pkg import mod` names `pkg` here, not `pkg.mod`: the edge goes to `pkg/__init__.py`, except
// when the importing file is inside `pkg` (its own package is always imported first: no edge).
[[nodiscard]] std::size_t resolvePythonImport(const PathIndex& index, const std::string& fromPath,
                                              const std::string& target);

// C#. A `using` names a namespace, not a file, and one namespace is spread over many files. Linking a
// file to every file of every namespace it imports would make nearly every C# project one big cycle,
// so edges are drawn per type: file A depends on file B when A mentions a type that only B declares in
// a namespace A can see (its own, an enclosing one, a `using` or the global namespace). A type declared
// by two visible files (a partial class) is ambiguous and draws no edge; a type A declares itself wins.
struct CSharpFile {
    std::size_t         graphIndex; // the file's index in the graph
    const FileMetrics*  metrics;
};
// -> (from, to) pairs of graph indices, unsorted, duplicates possible.
[[nodiscard]] std::vector<std::pair<std::size_t, std::size_t>> resolveCSharpEdges(const std::vector<CSharpFile>& files);

} // namespace cma
