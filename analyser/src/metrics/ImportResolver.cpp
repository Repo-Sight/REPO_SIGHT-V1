#include "metrics/ImportResolver.h"

#include "common/NameHash.h"

#include <algorithm>
#include <cstdint>
#include <unordered_set>

namespace cma {

namespace {

constexpr std::size_t kNone = PathIndex::npos;

std::string parentDir(const std::string& p) {
    const auto pos = p.find_last_of('/');
    if (pos == std::string::npos) return "";
    if (pos == 0) return "/";
    return p.substr(0, pos);
}

std::string joinPath(const std::string& dir, const std::string& name) {
    if (dir.empty()) return name;
    if (dir.back() == '/') return dir + name;
    return dir + "/" + name;
}

// Moves `dir` one folder up. False at the top ("" or "/"), where there is nowhere to go.
bool up(std::string& dir) {
    if (dir.empty() || dir == "/") return false;
    dir = parentDir(dir);
    return true;
}

bool endsWith(const std::string& s, const char* suffix) {
    const std::string x(suffix);
    return s.size() >= x.size() && s.compare(s.size() - x.size(), x.size(), x) == 0;
}

// dir + rel with "." and ".." folded. False when ".." would climb out of the tree.
bool normalizeJoin(const std::string& dir, const std::string& rel, std::string& out) {
    const bool absolute = !dir.empty() && dir.front() == '/';
    std::vector<std::string> parts;
    const auto feed = [&parts](const std::string& s) {
        std::size_t i = 0;
        while (i <= s.size()) {
            auto j = s.find('/', i);
            if (j == std::string::npos) j = s.size();
            const std::string comp = s.substr(i, j - i);
            if (comp == "..") {
                if (parts.empty()) return false;
                parts.pop_back();
            } else if (!comp.empty() && comp != ".") {
                parts.push_back(comp);
            }
            i = j + 1;
        }
        return true;
    };
    if (!feed(dir) || !feed(rel)) return false;
    out = absolute ? "/" : "";
    for (std::size_t k = 0; k < parts.size(); ++k) {
        if (k > 0) out += '/';
        out += parts[k];
    }
    return true;
}

} // namespace

// ---- PathIndex ---------------------------------------------------------------------------------------

std::string toSlashes(std::string path) {
    for (auto& c : path) if (c == '\\') c = '/';
    return path;
}

PathIndex::PathIndex(const std::vector<std::string>& paths) {
    m_byPath.reserve(paths.size());
    for (std::size_t i = 0; i < paths.size(); ++i) m_byPath.emplace(toSlashes(paths[i]), i);
}

std::size_t PathIndex::find(const std::string& slashPath) const {
    const auto it = m_byPath.find(slashPath);
    return it == m_byPath.end() ? kNone : it->second;
}

// ---- JavaScript / TypeScript -------------------------------------------------------------------------

std::size_t resolveJsImport(const PathIndex& index, const std::string& fromPath,
                            const std::string& language, const std::string& specifier) {
    const bool relative = specifier == "." || specifier == ".." ||
                          specifier.rfind("./", 0) == 0 || specifier.rfind("../", 0) == 0;
    if (!relative) return kNone;

    const std::string from = toSlashes(fromPath);
    std::string base;
    if (!normalizeJoin(parentDir(from), toSlashes(specifier), base)) return kNone;
    const std::size_t self = index.find(from);

    const auto hit = [&](const std::string& path) {
        const std::size_t j = index.find(path);
        return j != kNone && j != self ? j : kNone;
    };

    static const char* const kTsFirst[] = {".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"};
    static const char* const kJsFirst[] = {".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx"};
    const char* const* exts = language == "typescript" ? kTsFirst : kJsFirst;

    if (!base.empty() && base != "/") {
        if (const std::size_t j = hit(base); j != kNone) return j;
        // TypeScript ESM writes the output name: `import "./a.js"` is the file a.ts.
        if (endsWith(base, ".js")) {
            const std::string stem = base.substr(0, base.size() - 3);
            for (const char* e : {".ts", ".tsx"}) if (const std::size_t j = hit(stem + e); j != kNone) return j;
        } else if (endsWith(base, ".jsx")) {
            if (const std::size_t j = hit(base.substr(0, base.size() - 4) + ".tsx"); j != kNone) return j;
        }
        for (int k = 0; k < 6; ++k) if (const std::size_t j = hit(base + exts[k]); j != kNone) return j;
    }
    for (int k = 0; k < 6; ++k) {
        if (const std::size_t j = hit(joinPath(base, std::string("index") + exts[k])); j != kNone) return j;
    }
    return kNone;
}

// ---- Python ------------------------------------------------------------------------------------------

std::size_t resolvePythonImport(const PathIndex& index, const std::string& fromPath, const std::string& target) {
    if (target.empty()) return kNone;
    std::size_t dots = 0;
    while (dots < target.size() && target[dots] == '.') ++dots;
    const std::string rest = target.substr(dots);

    // "a.b.c" -> "a/b/c". Anything that is not a plain dotted name (a wildcard, a stray character) is skipped.
    std::string relPath;
    if (!rest.empty()) {
        std::size_t segStart = 0;
        for (std::size_t i = 0; i <= rest.size(); ++i) {
            if (i < rest.size() && rest[i] != '.') {
                const char c = rest[i];
                if (c == '/' || c == '\\' || c == '*' || c == ' ' || c == ':') return kNone;
                continue;
            }
            if (i == segStart) return kNone; // empty segment ("a..b" or a trailing dot)
            if (!relPath.empty()) relPath += '/';
            relPath += rest.substr(segStart, i - segStart);
            segStart = i + 1;
        }
    }

    const std::string from = toSlashes(fromPath);
    const std::size_t self = index.find(from);
    const std::string fromDir = parentDir(from);
    constexpr std::size_t kVacuous = kNone - 1; // found, but not a dependency worth an edge

    // A module always has its own package's `__init__.py` imported first, so `from . import x` or
    // `import pkg` inside pkg adds nothing (and `x` is the module that matters, which the directive's
    // target does not name). Without this rule every package with a re-exporting `__init__` is a cycle.
    const auto insideDir = [&](const std::string& pkgDir) {
        return pkgDir.empty() || fromDir == pkgDir || fromDir.rfind(pkgDir.back() == '/' ? pkgDir : pkgDir + "/", 0) == 0;
    };
    const auto tryModule = [&](const std::string& dir) {
        const auto ok = [&](const std::string& path) {
            const std::size_t j = index.find(path);
            return j != kNone && j != self ? j : kNone;
        };
        const auto initOf = [&](const std::string& pkgDir) {
            const std::size_t j = ok(joinPath(pkgDir, "__init__.py"));
            return j != kNone && insideDir(pkgDir) ? kVacuous : j;
        };
        if (relPath.empty()) return initOf(dir);
        if (const std::size_t j = ok(joinPath(dir, relPath + ".py")); j != kNone) return j;
        return initOf(joinPath(dir, relPath));
    };

    std::string dir = fromDir;
    if (dots > 0) {
        for (std::size_t i = 1; i < dots; ++i) if (!up(dir)) return kNone;
        const std::size_t j = tryModule(dir);
        return j == kVacuous ? kNone : j;
    }

    // Absolute: start at the source root (the first folder that is not a package), then go up.
    while (index.find(joinPath(dir, "__init__.py")) != kNone) if (!up(dir)) break;
    for (;;) {
        if (const std::size_t j = tryModule(dir); j != kNone) return j == kVacuous ? kNone : j;
        if (!up(dir)) break;
    }
    return kNone;
}

// ---- C# ----------------------------------------------------------------------------------------------

std::vector<std::pair<std::size_t, std::size_t>> resolveCSharpEdges(const std::vector<CSharpFile>& files) {
    std::vector<std::pair<std::size_t, std::size_t>> edges;
    if (files.size() < 2) return edges;

    // type name hash -> positions in `files` of the files that declare a type of that name
    std::unordered_map<std::uint64_t, std::vector<std::uint32_t>> declarers;
    for (std::size_t k = 0; k < files.size(); ++k) {
        for (const auto& c : files[k].metrics->classes) {
            if (c.kind == ClassInfo::Kind::NAMESPACE) continue;
            auto& list = declarers[hashName(c.name)];
            if (list.empty() || list.back() != static_cast<std::uint32_t>(k)) list.push_back(static_cast<std::uint32_t>(k));
        }
    }
    if (declarers.empty()) return edges;

    std::unordered_set<std::string> visible;
    std::vector<std::uint32_t> seen;
    for (std::size_t a = 0; a < files.size(); ++a) {
        const FileMetrics& fa = *files[a].metrics;
        if (fa.typeRefHashes.empty()) continue;

        // What A can name without qualifying: its own namespaces and the ones enclosing them, and its usings.
        visible.clear();
        for (const auto& ns : fa.namespaces) {
            std::string n = ns;
            for (;;) {
                visible.insert(n);
                const auto dot = n.find_last_of('.');
                if (dot == std::string::npos) break;
                n.resize(dot);
            }
        }
        for (const auto& u : fa.includeTargets) visible.insert(u);

        for (const std::uint64_t h : fa.typeRefHashes) {
            const auto it = declarers.find(h);
            if (it == declarers.end()) continue;
            const auto& list = it->second;
            if (std::find(list.begin(), list.end(), static_cast<std::uint32_t>(a)) != list.end()) continue; // its own type

            std::uint32_t only = 0;
            int count = 0;
            for (const std::uint32_t b : list) {
                const auto& ns = files[b].metrics->namespaces;
                const bool seesIt = ns.empty() || std::any_of(ns.begin(), ns.end(), [&](const std::string& n) { return visible.count(n) != 0; });
                if (!seesIt) continue;
                only = b;
                if (++count > 1) break;
            }
            if (count == 1) edges.emplace_back(files[a].graphIndex, files[only].graphIndex);
        }
    }
    return edges;
}

} // namespace cma
