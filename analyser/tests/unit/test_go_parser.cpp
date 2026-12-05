// Unit tests for GoParser (V3 plan, Phase 5 item 12). One TEST() per behavior, GoogleTest, same
// layout as test_java_parser.cpp. Source goes through GoLexer first, so these also pin the
// lexer/parser contract (automatic semicolons, single-character && and ||).

#include "lexer/GoLexer.h"
#include "parser/GoParser.h"

#include <gtest/gtest.h>

#include <string>
#include <vector>

using namespace cma;

namespace {

FileMetrics analyze(const std::string& src) {
    GoLexer lexer(src);
    auto tokens = lexer.tokenize();
    int lineCount = 1;
    for (char c : src) {
        if (c == '\n') ++lineCount;
    }
    GoParser parser(tokens, lineCount);
    return parser.analyze();
}

std::vector<std::string> functionNames(const FileMetrics& fm) {
    std::vector<std::string> names;
    for (const auto& f : fm.functions) names.push_back(f.name);
    return names;
}

const FunctionInfo* find(const FileMetrics& fm, const std::string& name) {
    for (const auto& f : fm.functions) {
        if (f.name == name) return &f;
    }
    return nullptr;
}

} // namespace

// ---- functions ---------------------------------------------------------------------------

TEST(GoParser, DetectsAFunctionWithItsLines) {
    auto fm = analyze("package main\n\nfunc add(a, b int) int {\n\treturn a + b\n}\n");
    ASSERT_EQ(fm.functionCount(), 1);
    EXPECT_EQ(fm.functions[0].name, "add");
    EXPECT_EQ(fm.functions[0].startLine, 3);
    EXPECT_EQ(fm.functions[0].endLine, 5);
    EXPECT_EQ(fm.functions[0].lineCount(), 3);
}

TEST(GoParser, DetectsSiblingFunctions) {
    auto fm = analyze("func a() {}\nfunc b() {}\nfunc c() {}\n");
    EXPECT_EQ(fm.functionCount(), 3);
}

TEST(GoParser, MethodIsNamedAfterItsReceiverType) {
    EXPECT_EQ(functionNames(analyze("func (s *Server) Handle() {\n}\n")),
              std::vector<std::string>{"Server.Handle"});
    EXPECT_EQ(functionNames(analyze("func (s Server) Handle() {\n}\n")),
              std::vector<std::string>{"Server.Handle"});
    EXPECT_EQ(functionNames(analyze("func (Server) Handle() {\n}\n")),
              std::vector<std::string>{"Server.Handle"});
    EXPECT_EQ(functionNames(analyze("func (s *Stack[T]) Push(x T) {\n}\n")),
              std::vector<std::string>{"Stack.Push"});
}

TEST(GoParser, GenericFunctionWithAFuncParameterIsOneFunction) {
    auto fm = analyze("func Map[T, U any](xs []T, f func(T) U) []U {\n\treturn nil\n}\n");
    ASSERT_EQ(fm.functionCount(), 1);
    EXPECT_EQ(fm.functions[0].name, "Map");
}

TEST(GoParser, ResultTypesDoNotConfuseTheBodySearch) {
    EXPECT_EQ(analyze("func f() (int, error) {\n\treturn 0, nil\n}\n").functionCount(), 1);
    EXPECT_EQ(analyze("func f() interface{} {\n\treturn nil\n}\n").functionCount(), 1);
    EXPECT_EQ(analyze("func f() map[string]interface{} {\n\treturn nil\n}\n").functionCount(), 1);
    EXPECT_EQ(analyze("func f() struct{ A int } {\n\treturn struct{ A int }{}\n}\n").functionCount(), 1);
    EXPECT_EQ(analyze("func f() <-chan int {\n\treturn nil\n}\n").functionCount(), 1);
}

TEST(GoParser, DeclarationWithoutABodyIsNotAFunction) {
    EXPECT_EQ(analyze("func ext(x int) int\n").functionCount(), 0);
}

TEST(GoParser, FunctionTypesAreNotFunctions) {
    EXPECT_EQ(analyze("type Handler func(w int, r int) error\n").functionCount(), 0);
    EXPECT_EQ(analyze("var f func(int) int\n").functionCount(), 0);
    EXPECT_EQ(analyze("var ops = []func(){a, b}\n").functionCount(), 0);
    EXPECT_EQ(analyze("var ops = map[string]func() int{\"a\": a}\n").functionCount(), 0);
}

TEST(GoParser, FunctionLiteralsAreFunctionsNamedAfterTheirBinding) {
    auto fm = analyze(
        "func main() {\n"
        "\tgo func() {\n"
        "\t\twork()\n"
        "\t}()\n"
        "\thandler := func(w int) {\n"
        "\t}\n"
        "\t_ = handler\n"
        "}\n");
    EXPECT_EQ(functionNames(fm),
              (std::vector<std::string>{"<anonymous>", "handler", "main"}));
}

TEST(GoParser, FunctionLiteralInAStructFieldTakesTheFieldName) {
    auto fm = analyze("var srv = Server{\n\tHandler: func() {\n\t},\n}\n");
    ASSERT_EQ(fm.functionCount(), 1);
    EXPECT_EQ(fm.functions[0].name, "Handler");
}

TEST(GoParser, EqualityIsNotABinding) {
    auto fm = analyze("func f() {\n\tok := x == func() bool {\n\t\treturn true\n\t}()\n}\n");
    ASSERT_NE(find(fm, "<anonymous>"), nullptr);
}

TEST(GoParser, FunctionReturningAFunctionIsTwoFunctionsNotThree) {
    auto fm = analyze(
        "func mk() func() int {\n"
        "\treturn func() int {\n"
        "\t\treturn 1\n"
        "\t}\n"
        "}\n");
    ASSERT_EQ(fm.functionCount(), 2);
    const FunctionInfo* outer = find(fm, "mk");
    const FunctionInfo* inner = find(fm, "<anonymous>");
    ASSERT_NE(outer, nullptr);
    ASSERT_NE(inner, nullptr);
    EXPECT_EQ(outer->startLine, 1);
    EXPECT_EQ(outer->endLine, 5);
    EXPECT_EQ(inner->startLine, 2);
    EXPECT_EQ(inner->endLine, 4);
}

TEST(GoParser, InterfaceMethodSpecsAreNotFunctions) {
    auto fm = analyze("type Reader interface {\n\tRead(p []byte) (int, error)\n}\n");
    EXPECT_EQ(fm.functionCount(), 0);
}

// ---- complexity and nesting --------------------------------------------------------------

TEST(GoParser, ComplexityCountsTheSameTokensAsTheSlopGate) {
    auto fm = analyze(
        "func f(x int) {\n"
        "\tif x > 0 && x < 10 || x == 5 {\n"
        "\t}\n"
        "\tfor i := 0; i < x; i++ {\n"
        "\t}\n"
        "\tswitch x {\n"
        "\tcase 1:\n"
        "\tcase 2:\n"
        "\tdefault:\n"
        "\t}\n"
        "}\n");
    // 1 + if + && + || + for + switch + 2 cases
    EXPECT_EQ(fm.cyclomaticComplexity, 8);
    EXPECT_EQ(fm.loopCount, 1);
    EXPECT_EQ(fm.conditionCount, 2);
}

TEST(GoParser, SelectCountsItsCasesNotItself) {
    auto fm = analyze("func f() {\n\tselect {\n\tcase <-a:\n\tcase <-b:\n\tdefault:\n\t}\n}\n");
    EXPECT_EQ(fm.cyclomaticComplexity, 3);
}

TEST(GoParser, EqualityAndBitwiseOperatorsAreNotDecisionPoints) {
    auto fm = analyze("func f() int {\n\treturn a == b | c & d\n}\n");
    EXPECT_EQ(fm.cyclomaticComplexity, 1);
}

TEST(GoParser, EmptyFileHasBaselineComplexity) {
    auto fm = analyze("");
    EXPECT_EQ(fm.cyclomaticComplexity, 1);
    EXPECT_EQ(fm.functionCount(), 0);
}

TEST(GoParser, NestingIsTheDeepestBraceDepth) {
    auto fm = analyze("func f() {\n\tif a {\n\t\tfor {\n\t\t}\n\t}\n}\n");
    EXPECT_EQ(fm.maxNestingDepth, 3);
}

// ---- imports -----------------------------------------------------------------------------

TEST(GoParser, SingleImportForms) {
    auto fm = analyze("import \"fmt\"\n");
    ASSERT_EQ(fm.includeCount, 1);
    EXPECT_EQ(fm.includeTargets[0], "fmt");

    EXPECT_EQ(analyze("import f \"fmt\"\n").includeTargets[0], "fmt");
    EXPECT_EQ(analyze("import . \"strings\"\n").includeTargets[0], "strings");
    EXPECT_EQ(analyze("import _ \"embed\"\n").includeTargets[0], "embed");
    EXPECT_EQ(analyze("import `fmt`\n").includeTargets[0], "fmt");
}

TEST(GoParser, ImportGroupGivesOneTargetPerSpec) {
    auto fm = analyze(
        "import (\n"
        "\t\"fmt\"\n"
        "\tstr \"strings\"\n"
        "\t_ \"net/http/pprof\"\n"
        "\t// the util package\n"
        "\t\"github.com/acme/pkg/util\"\n"
        ")\n");
    ASSERT_EQ(fm.includeCount, 4);
    ASSERT_EQ(fm.includeTargets.size(), 4u);
    EXPECT_EQ(fm.includeTargets[0], "fmt");
    EXPECT_EQ(fm.includeTargets[1], "strings");
    EXPECT_EQ(fm.includeTargets[2], "net/http/pprof");
    EXPECT_EQ(fm.includeTargets[3], "github.com/acme/pkg/util");
}

TEST(GoParser, ImportCountAlwaysMatchesTargets) {
    auto fm = analyze("import (\n\t\"a\"\n\t\"b\"\n)\nimport \"c\"\n");
    EXPECT_EQ(static_cast<std::size_t>(fm.includeCount), fm.includeTargets.size());
    EXPECT_EQ(fm.includeCount, 3);
}

// ---- types -------------------------------------------------------------------------------

TEST(GoParser, StructAndInterfaceDeclarations) {
    auto fm = analyze(
        "type Server struct {\n\tAddr string\n}\n"
        "type Store interface {\n\tGet(k string) string\n}\n");
    ASSERT_EQ(fm.classCount(), 2);
    EXPECT_EQ(fm.classes[0].name, "Server");
    EXPECT_EQ(fm.classes[0].kind, ClassInfo::Kind::STRUCT);
    EXPECT_EQ(fm.classes[0].line, 1);
    EXPECT_EQ(fm.classes[1].name, "Store");
    EXPECT_EQ(fm.classes[1].kind, ClassInfo::Kind::CLASS);
}

TEST(GoParser, GroupedGenericAndAliasTypeDeclarations) {
    auto fm = analyze(
        "type (\n"
        "\tA struct{ x int }\n"
        "\tB interface{ M() }\n"
        "\tID int\n"
        "\tC = struct{}\n"
        ")\n"
        "type Stack[T any] struct {\n\titems []T\n}\n");
    ASSERT_EQ(fm.classCount(), 4);
    EXPECT_EQ(fm.classes[0].name, "A");
    EXPECT_EQ(fm.classes[1].name, "B");
    EXPECT_EQ(fm.classes[2].name, "C");
    EXPECT_EQ(fm.classes[3].name, "Stack");
}

TEST(GoParser, TypeSwitchAndOtherTypeDeclarationsAddNoClass) {
    EXPECT_EQ(analyze("func f(x any) {\n\tswitch v := x.(type) {\n\t}\n}\n").classCount(), 0);
    EXPECT_EQ(analyze("type ID int\ntype Handler func()\ntype Grid [3][3]int\n").classCount(), 0);
}

// ---- variables ---------------------------------------------------------------------------

TEST(GoParser, ShortVariableDeclarations) {
    EXPECT_EQ(analyze("func f() {\n\tx := 1\n}\n").variableCount, 1);
    EXPECT_EQ(analyze("func f() {\n\ta, b := g()\n}\n").variableCount, 2);
    EXPECT_EQ(analyze("func f() {\n\t_, err := g()\n}\n").variableCount, 1);
    EXPECT_EQ(analyze("func f() {\n\tfor i, v := range xs {\n\t}\n}\n").variableCount, 2);
}

TEST(GoParser, VarDeclarationsSingleAndGrouped) {
    EXPECT_EQ(analyze("var x int\n").variableCount, 1);
    EXPECT_EQ(analyze("var a, b = 1, 2\n").variableCount, 2);
    EXPECT_EQ(analyze("var _ Iface = (*T)(nil)\n").variableCount, 0);
    EXPECT_EQ(analyze("var (\n\ta int\n\tb, c = 1, 2\n\t_ = 3\n)\n").variableCount, 3);
}

TEST(GoParser, ParametersFieldsConstantsAndAssignmentsAreNotVariables) {
    EXPECT_EQ(analyze("func f(a, b int) {\n\ta = 1\n}\n").variableCount, 0);
    EXPECT_EQ(analyze("type S struct {\n\tx int\n}\n").variableCount, 0);
    EXPECT_EQ(analyze("const k = 1\n").variableCount, 0);
}

// ---- lines and comments ------------------------------------------------------------------

TEST(GoParser, ClassifiesLinesAndCountsTodos) {
    auto fm = analyze(
        "// TODO: a\n"
        "/* FIXME b */\n"
        "package main\n"
        "\n"
        "var s = `x\n"
        "y`\n");
    EXPECT_EQ(fm.totalLines, 7);
    EXPECT_EQ(fm.commentLines, 2);
    EXPECT_EQ(fm.codeLines, 3);   // package, and both lines of the raw string
    EXPECT_EQ(fm.blankLines, 2);  // the empty line and the one after the final newline
    EXPECT_EQ(fm.todoCount, 2);
}

TEST(GoParser, TrailingCommentLeavesTheLineAsCode) {
    auto fm = analyze("x := 1 // note\n");
    EXPECT_EQ(fm.codeLines, 1);
    EXPECT_EQ(fm.commentLines, 0);
}

// ---- robustness --------------------------------------------------------------------------

TEST(GoParser, TruncatedFunctionIsClosedAtTheLastLine) {
    auto fm = analyze("func f() {\n\tif x {");
    ASSERT_EQ(fm.functionCount(), 1);
    EXPECT_GE(fm.functions[0].endLine, fm.functions[0].startLine);
}

TEST(GoParser, BrokenInputDoesNotCrash) {
    for (const char* src : {"func", "func (", "func (a", "func f(", "func f() (", "type", "type (",
                            "import", "import (", "import (\n\"a\"", "var", "var (", "x :=", ":=",
                            "func f() interface{", "func f[", "}", "}}}{{{"}) {
        auto fm = analyze(src);
        EXPECT_EQ(static_cast<std::size_t>(fm.includeCount), fm.includeTargets.size()) << src;
    }
}

TEST(GoParser, RealisticProgram) {
    auto fm = analyze(
        "package main\n"
        "\n"
        "import (\n"
        "\t\"fmt\"\n"
        "\t\"os\"\n"
        ")\n"
        "\n"
        "type Greeter struct{ name string }\n"
        "\n"
        "// Greet says hi.\n"
        "func (g *Greeter) Greet(name string) error {\n"
        "\tif name == \"\" {\n"
        "\t\treturn fmt.Errorf(\"empty\")\n"
        "\t}\n"
        "\tfor i, v := range []int{1, 2, 3} {\n"
        "\t\tfmt.Println(i, v)\n"
        "\t}\n"
        "\tch := make(chan int)\n"
        "\tgo func() { ch <- 1 }()\n"
        "\t<-ch\n"
        "\treturn nil\n"
        "}\n"
        "\n"
        "func main() {\n"
        "\tg := &Greeter{}\n"
        "\tif err := g.Greet(os.Args[0]); err != nil {\n"
        "\t\tos.Exit(1)\n"
        "\t}\n"
        "}\n");
    EXPECT_EQ(fm.includeCount, 2);
    EXPECT_EQ(fm.classCount(), 1);
    EXPECT_EQ(functionNames(fm),
              (std::vector<std::string>{"<anonymous>", "Greeter.Greet", "main"}));
    EXPECT_EQ(fm.variableCount, 5);  // i, v, ch, g, err
    EXPECT_EQ(fm.loopCount, 1);
    EXPECT_EQ(fm.conditionCount, 2);
    EXPECT_EQ(fm.cyclomaticComplexity, 4);  // 1 + two ifs + one for
    EXPECT_EQ(fm.commentLines, 1);
}
