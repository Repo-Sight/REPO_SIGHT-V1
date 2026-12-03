// Dependency edges for JavaScript, TypeScript, Python and C# (V3 plan item 11, the cycle gate's input):
// the engine resolves each import to a file with its own rules (metrics/ImportResolver.h). The tests
// run real source through the real lexers and parsers, so a parser change that breaks an edge shows up.

#include "lexer/CSharpLexer.h"
#include "lexer/JavaScriptLexer.h"
#include "lexer/PythonLexer.h"
#include "lexer/TypeScriptLexer.h"
#include "metrics/DependencyGraph.h"
#include "metrics/MetricsEngine.h"
#include "parser/CSharpParser.h"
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
