#pragma once

#include "parser/ParseResult.h"

#include <cstddef>
#include <string>
#include <unordered_map>
#include <utility>
#include <vector>

namespace cma {

// Turns an import written in source into the file it names, for the dependency graph
// (MetricsEngine::buildDependencyGraph). Each language has its own rules here, because an import
// is a quoted path (C, C++), a dotted class name (Java), a relative path (JavaScript, TypeScript),
// a dotted module (Python) or a namespace (C#), and never simply a file name.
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

    // Files whose path ends with `slashSuffix` on a folder boundary: "a/b.h" is the tail of "x/a/b.h",
    // not of "x/ya/b.h". Ascending index order.
    [[nodiscard]] std::vector<std::size_t> findBySuffix(const std::string& slashSuffix) const;

    // The file's path with '/' separators.
    [[nodiscard]] const std::string& pathAt(std::size_t i) const { return m_paths[i]; }

private:
    std::vector<std::string> m_paths;
    std::unordered_map<std::string, std::size_t> m_byPath;
    std::unordered_map<std::string, std::vector<std::size_t>> m_byBasename;
};

[[nodiscard]] std::string toSlashes(std::string path);

// C and C++. `target` is what sits between the quotes of `#include "..."`; <angle> includes are system
// headers and are not recorded. Resolved the way a compiler looks: the path against the including
// file's folder first; then as the tail of a path in the scan (the project's include folders are not
// known). When several files fit, the one sharing the most folders with the including file wins; if
// that is a tie the include stays unresolved, since guessing (`config.h` in two modules) would draw
// edges that are not there.
[[nodiscard]] std::size_t resolveCInclude(const PathIndex& index, const std::string& fromPath,
                                          const std::string& target);

// Java. `target` is "a.b.C", or "a.b.C.member" for a static import. The class is looked up as the tail
// `a/b/C.java` of a path in the scan, so the package folders must match; a class name alone is never
// enough (`import java.util.List` does not land on a `List.java` of your own). A trailing member or
// nested class is dropped only after an upper-case class name. Wildcards (`a.b.*`) name no file. Files
// of the same package need no import and are not seen. With several fits (main and test trees, two
// modules) the nearest to the importing file wins, and a tie stays unresolved.
[[nodiscard]] std::size_t resolveJavaImport(const PathIndex& index, const std::string& fromPath,
                                            const std::string& target);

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

// PHP. Two kinds of target, told apart by their shape:
//   a class name  `use App\Models\User;` is the fully qualified name of a class, interface, trait or
//                 enum. It is matched, ignoring case as PHP does, against the namespace and the type
//                 names each file declares, not against folders: PSR-4 maps a namespace prefix to any
//                 folder, so the path says nothing reliable. A name declared by two files is
//                 ambiguous and draws no edge, and so does a file with several namespaces (the parser
//                 does not record which type sits in which). `use function` and `use const` name no
//                 type and match nothing.
//   a path        `require __DIR__ . '/lib/db.php'` is resolved like a C include (resolveCInclude):
//                 against the including file's folder, then as the tail of a path in the scan.
// Classes in the same namespace need no `use`, so they are not seen; neither are inline qualified
// names (`new \App\Foo()`) and autoloading by convention. A missing edge is the safe error.
struct PhpFile {
    std::size_t         graphIndex; // the file's index in the graph
    const FileMetrics*  metrics;
};
[[nodiscard]] std::vector<std::pair<std::size_t, std::size_t>> resolvePhpEdges(const PathIndex& index,
                                                                                 const std::vector<PhpFile>& files);

} // namespace cma
