// Dependency edges for JavaScript, TypeScript, Python and C# (V3 plan item 11, the cycle gate's input):
// the engine resolves each import to a file with its own rules (metrics/ImportResolver.h). The tests
// run real source through the real lexers and parsers, so a parser change that breaks an edge shows up.

#include "lexer/CSharpLexer.h"
#include "lexer/CppLexer.h"
#include "lexer/JavaLexer.h"
#include "lexer/JavaScriptLexer.h"
#include "lexer/PythonLexer.h"
#include "lexer/TypeScriptLexer.h"
#include "metrics/DependencyGraph.h"
#include "metrics/ImportResolver.h"
#include "metrics/MetricsEngine.h"
#include "parser/CSharpParser.h"
#include "parser/CppParser.h"
#include "parser/JavaParser.h"
#include "parser/JavaScriptParser.h"
#include "parser/PythonParser.h"
#include "parser/TypeScriptParser.h"

#include <gtest/gtest.h>

#include <algorithm>
#include <string>
#include <utility>
#include <vector>

using namespace cma;

namespace {

int lines(const std::string& src) {
    int n = 1;
    for (char c : src) if (c == '\n') ++n;
    return n;
}

FileMetrics js(const std::string& src) {
    JavaScriptLexer lx(src);
    auto t = lx.tokenize();
    JavaScriptParser p(t, lines(src));
    FileMetrics fm = p.analyze();
    fm.language = "javascript";
    return fm;
}
FileMetrics ts(const std::string& src) {
    TypeScriptLexer lx(src);
    auto t = lx.tokenize();
    TypeScriptParser p(t, lines(src));
    FileMetrics fm = p.analyze();
    fm.language = "typescript";
    return fm;
}
FileMetrics py(const std::string& src) {
    PythonLexer lx(src);
    auto t = lx.tokenize();
    PythonParser p(t, lines(src));
    FileMetrics fm = p.analyze();
    fm.language = "python";
    return fm;
}
FileMetrics cpp(const std::string& src, const char* language = "cpp") {
    CppLexer lx(src);
    auto t = lx.tokenize();
    CppParser p(t, lines(src));
    FileMetrics fm = p.analyze();
    fm.language = language;
    return fm;
}
FileMetrics java(const std::string& src) {
    JavaLexer lx(src);
    auto t = lx.tokenize();
    JavaParser p(t, lines(src));
    FileMetrics fm = p.analyze();
    fm.language = "java";
    return fm;
}
FileMetrics cs(const std::string& src) {
    CSharpLexer lx(src);
    auto t = lx.tokenize();
    CSharpParser p(t, lines(src));
    FileMetrics fm = p.analyze();
    fm.language = "csharp";
    return fm;
}

using Files = std::vector<std::pair<std::string, FileMetrics>>;

DependencyGraph graphOf(const Files& files) {
    MetricsEngine engine;
    for (const auto& [path, fm] : files) engine.addFile(path, fm);
    return engine.buildDependencyGraph();
}

std::vector<std::string> deps(const DependencyGraph& g, const std::string& path) {
    for (const auto& f : g.files) if (f.path == path) return f.dependsOn;
    ADD_FAILURE() << "no file " << path << " in the graph";
    return {};
}

using V = std::vector<std::string>;

} // namespace

// ---- JavaScript / TypeScript ---------------------------------------------------------------------------

TEST(JsImportEdges, RelativeImportResolvesAndExtensionIsProbed) {
    const auto g = graphOf({{"src/a.js", js("import { b } from \"./b\";\n")}, {"src/b.js", js("export const b = 1;\n")}});
    EXPECT_EQ(deps(g, "src/a.js"), V{"src/b.js"});
    EXPECT_TRUE(deps(g, "src/b.js").empty());
}

TEST(JsImportEdges, ParentFolderAndDirectoryIndex) {
    const auto g = graphOf({{"src/ui/a.ts", ts("import { c } from \"../lib/c\";\nimport u from \"../util\";\n")},
                            {"src/lib/c.ts", ts("export const c = 1;\n")},
                            {"src/util/index.ts", ts("export default 1;\n")}});
    EXPECT_EQ(deps(g, "src/ui/a.ts"), (V{"src/lib/c.ts", "src/util/index.ts"}));
}

TEST(JsImportEdges, EsmStyleJsSpecifierFindsTheTypeScriptFile) {
    const auto g = graphOf({{"src/a.ts", ts("import { b } from \"./b.js\";\n")}, {"src/b.ts", ts("export const b = 1;\n")}});
    EXPECT_EQ(deps(g, "src/a.ts"), V{"src/b.ts"});
}

TEST(JsImportEdges, TsxAndJsxAreFound) {
    const auto g = graphOf({{"app/a.tsx", ts("import B from \"./B\";\n")}, {"app/B.tsx", ts("export default 1;\n")}});
    EXPECT_EQ(deps(g, "app/a.tsx"), V{"app/B.tsx"});
}

TEST(JsImportEdges, PackagesAliasesAndAbsoluteSpecifiersAreExternal) {
    const auto g = graphOf({{"src/a.ts", ts("import React from \"react\";\nimport x from \"@/x\";\nimport y from \"lodash/fp\";\nimport z from \"src/b\";\n")},
                            {"src/b.ts", ts("export default 1;\n")},
                            {"src/x.ts", ts("export default 1;\n")},
                            {"react.ts", ts("export default 1;\n")}});
    EXPECT_TRUE(deps(g, "src/a.ts").empty());
}

TEST(JsImportEdges, ClimbingAboveTheRootStaysUnresolved) {
    const auto g = graphOf({{"a.ts", ts("import x from \"../../x\";\n")}, {"x.ts", ts("export default 1;\n")}});
    EXPECT_TRUE(deps(g, "a.ts").empty());
}

TEST(JsImportEdges, BackslashPathsAreRead) {
    const auto g = graphOf({{"src\\a.js", js("import { b } from \"./b\";\n")}, {"src\\b.js", js("export const b = 1;\n")}});
    EXPECT_EQ(deps(g, "src\\a.js"), V{"src\\b.js"});
}

TEST(JsImportEdges, TwoFilesImportingEachOtherAreBothEdges) {
    const auto g = graphOf({{"a.js", js("import { b } from \"./b.js\";\n")}, {"b.js", js("import { a } from \"./a.js\";\n")}});
    EXPECT_EQ(deps(g, "a.js"), V{"b.js"});
    EXPECT_EQ(deps(g, "b.js"), V{"a.js"});
}

TEST(JsImportEdges, AFileDoesNotDependOnItself) {
    const auto g = graphOf({{"a.js", js("import x from \"./a\";\n")}});
    EXPECT_TRUE(deps(g, "a.js").empty());
}

// ---- Python ---------------------------------------------------------------------------------------------

TEST(PyImportEdges, RelativeImportsAreExact) {
    const auto g = graphOf({{"pkg/__init__.py", py("")},
                            {"pkg/sub/__init__.py", py("")},
                            {"pkg/sub/a.py", py("from .b import x\nfrom . import y\nfrom ..core import z\nfrom .. import w\n")},
                            {"pkg/sub/b.py", py("x = 1\n")},
                            {"pkg/core.py", py("z = 1\n")}});
    // `from . import y` and `from .. import w` name a file's own packages: no edge.
    EXPECT_EQ(deps(g, "pkg/sub/a.py"), (V{"pkg/core.py", "pkg/sub/b.py"}));
}

TEST(PyImportEdges, ImportingYourOwnPackageIsNotAnEdgeButAnotherPackageIs) {
    const auto g = graphOf({{"pkg/__init__.py", py("from .a import f\n")},
                            {"pkg/a.py", py("from . import b\nfrom pkg import c\nimport pkg\nfrom .sub import q\n")},
                            {"pkg/sub/__init__.py", py("q = 1\n")}});
    EXPECT_EQ(deps(g, "pkg/a.py"), V{"pkg/sub/__init__.py"}); // the sub-package, not pkg itself
    EXPECT_EQ(deps(g, "pkg/__init__.py"), V{"pkg/a.py"});
}

TEST(PyImportEdges, AbsoluteImportFromTheSourceRoot) {
    const auto g = graphOf({{"main.py", py("import pkg.b\nimport pkg\nfrom pkg.c import d\n")},
                            {"pkg/__init__.py", py("")},
                            {"pkg/b.py", py("")},
                            {"pkg/c.py", py("")}});
    EXPECT_EQ(deps(g, "main.py"), (V{"pkg/__init__.py", "pkg/b.py", "pkg/c.py"}));
}

TEST(PyImportEdges, SrcLayoutFindsThePackageRoot) {
    const auto g = graphOf({{"src/pkg/__init__.py", py("")}, {"src/pkg/a.py", py("from pkg.b import x\n")}, {"src/pkg/b.py", py("x = 1\n")}});
    EXPECT_EQ(deps(g, "src/pkg/a.py"), V{"src/pkg/b.py"});
}

TEST(PyImportEdges, ScriptImportsASiblingModule) {
    const auto g = graphOf({{"tools/run.py", py("import helper\n")}, {"tools/helper.py", py("")}});
    EXPECT_EQ(deps(g, "tools/run.py"), V{"tools/helper.py"});
}

TEST(PyImportEdges, StandardLibraryNameDoesNotMatchAFileInsideAPackage) {
    const auto g = graphOf({{"pkg/__init__.py", py("")}, {"pkg/a.py", py("import logging\nimport os.path\n")}, {"pkg/logging.py", py("")}});
    EXPECT_TRUE(deps(g, "pkg/a.py").empty());
}

TEST(PyImportEdges, MutualImportsAreBothEdges) {
    const auto g = graphOf({{"pkg/__init__.py", py("")}, {"pkg/a.py", py("from .b import f\n")}, {"pkg/b.py", py("from .a import g\n")}});
    EXPECT_EQ(deps(g, "pkg/a.py"), V{"pkg/b.py"});
    EXPECT_EQ(deps(g, "pkg/b.py"), V{"pkg/a.py"});
}

// ---- C# --------------------------------------------------------------------------------------------------

TEST(CsImportEdges, ParserKeepsTheFullNamespace) {
    EXPECT_EQ(cs("namespace Acme.Models.Core;\nclass A {}\n").namespaces, V{"Acme.Models.Core"});
    EXPECT_EQ(cs("namespace Acme { namespace Inner { class A {} } }\n").namespaces, (V{"Acme", "Inner"}));
}

TEST(CsImportEdges, UsingPlusTypeUseDrawsAnEdgeToTheDeclaringFileOnly) {
    const auto g = graphOf({{"Services/OrderService.cs", cs("using Acme.Models;\nnamespace Acme.Services {\n  class OrderService { Customer c; }\n}\n")},
                            {"Models/Customer.cs", cs("namespace Acme.Models {\n  class Customer { }\n}\n")},
                            {"Models/Product.cs", cs("namespace Acme.Models {\n  class Product { }\n}\n")}});
    EXPECT_EQ(deps(g, "Services/OrderService.cs"), V{"Models/Customer.cs"});
}

TEST(CsImportEdges, WithoutTheUsingTheNamespaceIsNotVisible) {
    const auto g = graphOf({{"A.cs", cs("namespace Acme.Services {\n  class A { Customer c; }\n}\n")},
                            {"B.cs", cs("namespace Acme.Models {\n  class Customer { }\n}\n")}});
    EXPECT_TRUE(deps(g, "A.cs").empty());
}

TEST(CsImportEdges, SameAndEnclosingNamespaceNeedNoUsing) {
    const auto g = graphOf({{"A.cs", cs("namespace Acme.Models {\n  class A { Customer c; Root r; }\n}\n")},
                            {"B.cs", cs("namespace Acme.Models {\n  class Customer { }\n}\n")},
                            {"C.cs", cs("namespace Acme {\n  class Root { }\n}\n")}});
    EXPECT_EQ(deps(g, "A.cs"), (V{"B.cs", "C.cs"}));
}

TEST(CsImportEdges, MemberAccessAndCallsAreNotTypeUses) {
    const auto g = graphOf({{"A.cs", cs("using Acme.Models;\nnamespace Acme { class A { void F(object o) { o.Customer = 1; Product(); } } }\n")},
                            {"B.cs", cs("namespace Acme.Models { class Customer { } class Product { } }\n")}});
    EXPECT_TRUE(deps(g, "A.cs").empty());
}

TEST(CsImportEdges, NewExpressionIsATypeUse) {
    const auto g = graphOf({{"A.cs", cs("using Acme.Models;\nnamespace Acme { class A { void F() { var c = new Customer(); } } }\n")},
                            {"B.cs", cs("namespace Acme.Models { class Customer { } }\n")}});
    EXPECT_EQ(deps(g, "A.cs"), V{"B.cs"});
}

TEST(CsImportEdges, TypeDeclaredInTwoVisibleFilesIsAmbiguousAndDrawsNoEdge) {
    const auto g = graphOf({{"A.cs", cs("using Acme.Models;\nnamespace Acme { class A { Form f; } }\n")},
                            {"Form.cs", cs("namespace Acme.Models { partial class Form { } }\n")},
                            {"Form.Designer.cs", cs("namespace Acme.Models { partial class Form { } }\n")}});
    EXPECT_TRUE(deps(g, "A.cs").empty());
}

TEST(CsImportEdges, ATypeTheFileDeclaresItselfWins) {
    const auto g = graphOf({{"A.cs", cs("using Other;\nnamespace Acme { class Item { Item next; } }\n")},
                            {"B.cs", cs("namespace Other { class Item { } }\n")}});
    EXPECT_TRUE(deps(g, "A.cs").empty());
}

TEST(CsImportEdges, NamespacesThatUseEachOtherDoNotMakeAFileCycle) {
    // Models and Services import each other, but only OrderService uses a Models type and only
    // Customer uses a Services type that is not OrderService's: no file loops back.
    const auto g = graphOf({{"OrderService.cs", cs("using Acme.Models;\nnamespace Acme.Services { class OrderService { Customer c; } }\n")},
                            {"Logger.cs", cs("namespace Acme.Services { class Logger { } }\n")},
                            {"Customer.cs", cs("using Acme.Services;\nnamespace Acme.Models { class Customer { Logger l; } }\n")}});
    EXPECT_EQ(deps(g, "OrderService.cs"), V{"Customer.cs"});
    EXPECT_EQ(deps(g, "Customer.cs"), V{"Logger.cs"});
    EXPECT_TRUE(deps(g, "Logger.cs").empty());
}

TEST(CsImportEdges, GlobalNamespaceTypeIsVisibleEverywhere) {
    const auto g = graphOf({{"A.cs", cs("namespace Acme { class A { Util u; } }\n")}, {"Util.cs", cs("class Util { }\n")}});
    EXPECT_EQ(deps(g, "A.cs"), V{"Util.cs"});
}

// ---- C and C++ -------------------------------------------------------------------------------------------

TEST(CIncludeEdges, SiblingAndRelativePathsResolveFirst) {
    const auto g = graphOf({{"src/a/main.cpp", cpp("#include \"util.h\"\n#include \"../shared/log.h\"\n")},
                            {"src/a/util.h", cpp("")},
                            {"src/shared/log.h", cpp("")},
                            {"src/b/util.h", cpp("")}});
    // util.h exists beside main.cpp and in b/: the one beside the includer is the one the compiler takes.
    EXPECT_EQ(deps(g, "src/a/main.cpp"), (V{"src/a/util.h", "src/shared/log.h"}));
}

TEST(CIncludeEdges, IncludeFolderStyleMatchesTheTailOfAPath) {
    const auto g = graphOf({{"src/net/server.cpp", cpp("#include \"mylib/http.h\"\n")}, {"include/mylib/http.h", cpp("")}});
    EXPECT_EQ(deps(g, "src/net/server.cpp"), V{"include/mylib/http.h"});
}

TEST(CIncludeEdges, TheNearestOfSeveralMatchesWins) {
    const auto g = graphOf({{"modA/src/x.cpp", cpp("#include \"config.h\"\n")},
                            {"modA/include/config.h", cpp("")},
                            {"modB/include/config.h", cpp("")}});
    EXPECT_EQ(deps(g, "modA/src/x.cpp"), V{"modA/include/config.h"});
}

TEST(CIncludeEdges, ATieBetweenMatchesStaysUnresolved) {
    const auto g = graphOf({{"tools/x.cpp", cpp("#include \"config.h\"\n")},
                            {"modA/include/config.h", cpp("")},
                            {"modB/include/config.h", cpp("")}});
    EXPECT_TRUE(deps(g, "tools/x.cpp").empty());
}

TEST(CIncludeEdges, AHeaderIsNeverMatchedByAFileOfAnotherLanguageOrAPartialName) {
    const auto g = graphOf({{"src/main.cpp", cpp("#include \"foo.h\"\n")},
                            {"src/foo.java", java("class Foo {}\n")},
                            {"src/foo.py", py("")},
                            {"src/myfoo.h", cpp("")},
                            {"other/h.java", java("class H {}\n")}});
    EXPECT_TRUE(deps(g, "src/main.cpp").empty());
}

TEST(CIncludeEdges, ACFileIncludesAHeaderTheSameWay) {
    const auto g = graphOf({{"src/main.c", cpp("#include \"util.h\"\n", "c")}, {"src/util.h", cpp("", "c")}});
    EXPECT_EQ(deps(g, "src/main.c"), V{"src/util.h"});
}

TEST(CIncludeEdges, SystemHeadersAndAClimbingTailStayUnresolved) {
    const auto g = graphOf({{"a/main.cpp", cpp("#include <vector>\n#include \"../../x.h\"\n")}, {"x.h", cpp("")}, {"vector", cpp("")}});
    EXPECT_TRUE(deps(g, "a/main.cpp").empty());
}

// ---- Java ------------------------------------------------------------------------------------------------

TEST(JavaImportEdges, FullPackagePathResolvesUnderAnySourceRoot) {
    const auto g = graphOf({{"src/main/java/com/acme/app/Main.java", java("import com.acme.util.Strings;\nclass Main {}\n")},
                            {"src/main/java/com/acme/util/Strings.java", java("class Strings {}\n")}});
    EXPECT_EQ(deps(g, "src/main/java/com/acme/app/Main.java"), V{"src/main/java/com/acme/util/Strings.java"});
}

TEST(JavaImportEdges, AClassNameAloneIsNotEnough) {
    // `java.util.List` must not land on this project's own List.java.
    const auto g = graphOf({{"src/Main.java", java("import java.util.List;\nimport org.apache.Foo;\nclass Main {}\n")},
                            {"src/model/List.java", java("class List {}\n")},
                            {"src/other/Foo.java", java("class Foo {}\n")}});
    EXPECT_TRUE(deps(g, "src/Main.java").empty());
}

TEST(JavaImportEdges, StaticMembersAndNestedClassesResolveToTheOuterClass) {
    const auto g = graphOf({{"Main.java", java("import static com.acme.Util.helper;\nimport com.acme.Outer.Inner;\nclass Main {}\n")},
                            {"com/acme/Util.java", java("class Util {}\n")},
                            {"com/acme/Outer.java", java("class Outer {}\n")}});
    EXPECT_EQ(deps(g, "Main.java"), (V{"com/acme/Outer.java", "com/acme/Util.java"}));
}

TEST(JavaImportEdges, ALowerCaseSegmentIsNotStrippedAsAMember) {
    // `com.acme.util.Strings` with no such class must not fall back to a file named util.java.
    const auto g = graphOf({{"Main.java", java("import com.acme.util.Strings;\nclass Main {}\n")}, {"com/acme/util.java", java("class util {}\n")}});
    EXPECT_TRUE(deps(g, "Main.java").empty());
}

TEST(JavaImportEdges, WildcardsNameNoFile) {
    const auto g = graphOf({{"Main.java", java("import com.acme.util.*;\nimport static com.acme.Util.*;\nclass Main {}\n")}, {"com/acme/util/Strings.java", java("class Strings {}\n")}, {"com/acme/Util.java", java("class Util {}\n")}});
    EXPECT_TRUE(deps(g, "Main.java").empty());
}

TEST(JavaImportEdges, TheNearestOfTwoTreesWinsAndATieStaysUnresolved) {
    const auto near = graphOf({{"app/src/test/java/p/T.java", java("import p.Util;\nclass T {}\n")},
                               {"app/src/main/java/p/Util.java", java("class Util {}\n")},
                               {"lib/src/main/java/p/Util.java", java("class Util {}\n")}});
    EXPECT_EQ(deps(near, "app/src/test/java/p/T.java"), V{"app/src/main/java/p/Util.java"});
    const auto tie = graphOf({{"tools/T.java", java("import p.Util;\nclass T {}\n")},
                              {"a/p/Util.java", java("class Util {}\n")},
                              {"b/p/Util.java", java("class Util {}\n")}});
    EXPECT_TRUE(deps(tie, "tools/T.java").empty());
}

TEST(JavaImportEdges, AFileDoesNotDependOnItself) {
    const auto g = graphOf({{"p/Main.java", java("import p.Main;\nclass Main {}\n")}});
    EXPECT_TRUE(deps(g, "p/Main.java").empty());
}

// ---- type-only imports -----------------------------------------------------------------------------------

namespace {
std::vector<bool> flagsOf(const FileMetrics& fm) {
    EXPECT_EQ(fm.includeTargets.size(), fm.includeTypeOnly.size());
    EXPECT_EQ(fm.includeTargets.size(), static_cast<std::size_t>(fm.includeCount));
    return fm.includeTypeOnly;
}
using B = std::vector<bool>;
} // namespace

TEST(TypeOnlyImports, PythonMarksTheBodyOfIfTypeCheckingAndNothingElse) {
    const auto fm = py(
        "from __future__ import annotations\n"
        "from typing import TYPE_CHECKING\n"
        "import os\n"
        "\n"
        "if TYPE_CHECKING:\n"
        "    from .a import A\n"
        "    from .b import (\n"
        "        B,\n"
        "    )\n"
        "else:\n"
        "    import json\n"
        "import sys\n"
        "\n"
        "def f():\n"
        "    pass\n");
    EXPECT_EQ(fm.includeTargets, (V{"__future__", "typing", "os", ".a", ".b", "json", "sys"}));
    EXPECT_EQ(flagsOf(fm), (B{false, false, false, true, true, false, false}));
}

TEST(TypeOnlyImports, PythonReadsQualifiedAndNestedTypeCheckingAndRejectsOtherConditions) {
    const auto fm = py(
        "import typing\n"
        "def f():\n"
        "    if typing.TYPE_CHECKING:\n"
        "        import a\n"
        "    import b\n"
        "if not TYPE_CHECKING:\n"
        "    import c\n"
        "if TYPE_CHECKING and flag:\n"
        "    import d\n"
        "if TYPE_CHECKING: import e\n");
    EXPECT_EQ(fm.includeTargets, (V{"typing", "a", "b", "c", "d"}));
    EXPECT_EQ(flagsOf(fm), (B{false, true, false, false, false}));
}

TEST(TypeOnlyImports, TypeScriptMarksImportTypeAndAllTypeSpecifiers) {
    const auto fm = ts(
        "import type { A } from \"./a\";\n"
        "import type B from \"./b\";\n"
        "import type * as ns from \"./c\";\n"
        "import { type D, type E } from \"./d\";\n"
        "import { type F, G } from \"./e\";\n"
        "import type from \"./f\";\n"
        "import { type } from \"./g\";\n"
        "import H from \"./h\";\n");
    EXPECT_EQ(fm.includeTargets, (V{"./a", "./b", "./c", "./d", "./e", "./f", "./g", "./h"}));
    EXPECT_EQ(flagsOf(fm), (B{true, true, true, true, false, false, false, false}));
}

TEST(TypeOnlyImports, PythonCycleThatOnlyTypeCheckingClosesIsNoCycleButTheRuntimeEdgeStays) {
    const auto g = graphOf({{"pkg/__init__.py", py("")},
                            {"pkg/a.py", py("from .b import f\n")},
                            {"pkg/b.py", py("from typing import TYPE_CHECKING\nif TYPE_CHECKING:\n    from .a import g\n")}});
    EXPECT_EQ(deps(g, "pkg/a.py"), V{"pkg/b.py"});
    EXPECT_TRUE(deps(g, "pkg/b.py").empty());
}

TEST(TypeOnlyImports, TypeScriptCycleThatOnlyImportTypeClosesIsNoCycle) {
    const auto g = graphOf({{"a.ts", ts("import { b } from \"./b\";\n")}, {"b.ts", ts("import type { A } from \"./a\";\n")}});
    EXPECT_EQ(deps(g, "a.ts"), V{"b.ts"});
    EXPECT_TRUE(deps(g, "b.ts").empty());
}

TEST(TypeOnlyImports, ARuntimeImportOfTheSameFileKeepsTheEdge) {
    const auto g = graphOf({{"a.ts", ts("import { b } from \"./b\";\n")}, {"b.ts", ts("import type { A } from \"./a\";\nimport { a } from \"./a\";\n")}});
    EXPECT_EQ(deps(g, "b.ts"), V{"a.ts"});
}

// ---- unchanged languages --------------------------------------------------------------------------------

TEST(ImportEdgesOtherLanguages, ACppFileStillUsesSuffixMatching) {
    FileMetrics a;
    a.language = "cpp";
    a.includeTargets = {"util.h"};
    FileMetrics u;
    u.language = "cpp";
    const auto g = graphOf({{"src/a.cpp", a}, {"include/util.h", u}});
    EXPECT_EQ(deps(g, "src/a.cpp"), V{"include/util.h"});
}

// ---- PHP ----------------------------------------------------------------------------------------------

namespace {

struct PhpSrc {
    std::string path;
    std::vector<std::string> namespaces;
    std::vector<std::string> types;
    std::vector<std::string> targets;
};

std::vector<std::pair<std::size_t, std::size_t>> phpEdges(const std::vector<PhpSrc>& srcs) {
    std::vector<std::string> paths;
    std::vector<FileMetrics> metrics(srcs.size());
    std::vector<PhpFile> files;
    for (std::size_t i = 0; i < srcs.size(); ++i) {
        paths.push_back(srcs[i].path);
        metrics[i].language = "php";
        metrics[i].namespaces = srcs[i].namespaces;
        for (const auto& t : srcs[i].types) {
            ClassInfo c;
            c.name = t;
            c.kind = ClassInfo::Kind::CLASS;
            metrics[i].classes.push_back(c);
        }
        metrics[i].includeTargets = srcs[i].targets;
        files.push_back(PhpFile{i, &metrics[i]});
    }
    PathIndex index(paths);
    auto edges = resolvePhpEdges(index, files);
    std::sort(edges.begin(), edges.end());
    edges.erase(std::unique(edges.begin(), edges.end()), edges.end());
    return edges;
}

using Edges = std::vector<std::pair<std::size_t, std::size_t>>;

} // namespace

TEST(ImportEdgesPhp, UseResolvesByDeclaredNamespaceNotByFolder) {
    // PSR-4 maps "App\" to src/, so the folder says nothing; the declared namespace does.
    const auto edges = phpEdges({
        {"src/Http/Controller.php", {"App\\Http"}, {"Controller"}, {"App\\Models\\User"}},
        {"src/Models/User.php", {"App\\Models"}, {"User"}, {}},
    });
    EXPECT_EQ(edges, (Edges{{0, 1}}));
}

TEST(ImportEdgesPhp, NamesMatchIgnoringCase) {
    const auto edges = phpEdges({
        {"a.php", {"App"}, {"A"}, {"app\\b"}},
        {"b.php", {"App"}, {"B"}, {}},
    });
    EXPECT_EQ(edges, (Edges{{0, 1}}));
}

TEST(ImportEdgesPhp, GlobalNamespaceTypesMatchBareNames) {
    const auto edges = phpEdges({
        {"a.php", {}, {"A"}, {"Helper"}},
        {"helper.php", {}, {"Helper"}, {}},
    });
    EXPECT_EQ(edges, (Edges{{0, 1}}));
}

TEST(ImportEdgesPhp, ANameDeclaredTwiceDrawsNoEdge) {
    const auto edges = phpEdges({
        {"a.php", {"App"}, {"A"}, {"App\\User"}},
        {"x/User.php", {"App"}, {"User"}, {}},
        {"y/User.php", {"App"}, {"User"}, {}},
    });
    EXPECT_TRUE(edges.empty());
}

TEST(ImportEdgesPhp, FilesWithSeveralNamespacesAreNotMatched) {
    const auto edges = phpEdges({
        {"a.php", {"App"}, {"A"}, {"One\\Thing", "Two\\Thing"}},
        {"multi.php", {"One", "Two"}, {"Thing"}, {}},
    });
    EXPECT_TRUE(edges.empty());
}

TEST(ImportEdgesPhp, FunctionAndConstImportsAndUnknownNamesDrawNoEdge) {
    const auto edges = phpEdges({
        {"a.php", {"App"}, {"A"}, {"App\\helpers\\fmt", "App\\LIMIT", "Vendor\\Lib\\Thing", "DateTime"}},
        {"b.php", {"App"}, {"B"}, {}},
    });
    EXPECT_TRUE(edges.empty());
}

TEST(ImportEdgesPhp, SelfImportDrawsNoEdge) {
    const auto edges = phpEdges({{"a.php", {"App"}, {"A"}, {"App\\A"}}});
    EXPECT_TRUE(edges.empty());
}

TEST(ImportEdgesPhp, IncludedPathsResolveLikeCIncludes) {
    const auto edges = phpEdges({
        {"public/index.php", {}, {}, {"../lib/db.php", "config.php"}},
        {"lib/db.php", {}, {}, {}},
        {"public/config.php", {}, {}, {}},
    });
    EXPECT_EQ(edges, (Edges{{0, 1}, {0, 2}}));
}

TEST(ImportEdgesPhp, AmbiguousIncludedPathDrawsNoEdge) {
    const auto edges = phpEdges({
        {"index.php", {}, {}, {"db.php"}},
        {"a/db.php", {}, {}, {}},
        {"b/db.php", {}, {}, {}},
    });
    EXPECT_TRUE(edges.empty());
}

TEST(ImportEdgesPhp, MutualUsesGiveTwoEdges) {
    const auto edges = phpEdges({
        {"a.php", {"App"}, {"A"}, {"App\\B"}},
        {"b.php", {"App"}, {"B"}, {"App\\A"}},
    });
    EXPECT_EQ(edges, (Edges{{0, 1}, {1, 0}}));
}
