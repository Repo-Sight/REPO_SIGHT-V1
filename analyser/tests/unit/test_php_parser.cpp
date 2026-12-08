// Unit tests for PhpParser (V3 plan, Phase 5 item 13). One TEST() per behavior, GoogleTest.
// Source goes through PhpLexer first, so these also pin the lexer/parser contract (tags,
// single-character && and ||, the nullable-type '?').

#include "lexer/PhpLexer.h"
#include "parser/PhpParser.h"

#include <gtest/gtest.h>

#include <string>
#include <vector>

using namespace cma;

namespace {

FileMetrics analyze(const std::string& src) {
    PhpLexer lexer(src);
    auto tokens = lexer.tokenize();
    int lineCount = 1;
    for (char c : src) {
        if (c == '\n') ++lineCount;
    }
    PhpParser parser(tokens, lineCount);
    return parser.analyze();
}

// A snippet wrapped in an open tag.
FileMetrics parsePhp(const std::string& body) { return analyze("<?php\n" + body); }

std::vector<std::string> functionNames(const FileMetrics& fm) {
    std::vector<std::string> names;
    for (const auto& f : fm.functions) names.push_back(f.name);
    return names;
}

bool hasFunction(const FileMetrics& fm, const std::string& name) {
    for (const auto& f : fm.functions) {
        if (f.name == name) return true;
    }
    return false;
}

const FunctionInfo* findFunction(const FileMetrics& fm, const std::string& name) {
    for (const auto& f : fm.functions) {
        if (f.name == name) return &f;
    }
    return nullptr;
}

} // namespace

// ---------------------------------------------------------------------------------- functions

TEST(PhpParser, FindsAFunctionAndItsLines) {
    const auto fm = parsePhp("function add($a, $b) {\n    return $a + $b;\n}\n");
    ASSERT_EQ(fm.functions.size(), 1u);
    EXPECT_EQ(fm.functions[0].name, "add");
    EXPECT_EQ(fm.functions[0].startLine, 2);
    EXPECT_EQ(fm.functions[0].endLine, 4);
    EXPECT_EQ(fm.functions[0].lineCount(), 3);
}

TEST(PhpParser, MethodsAreNamedAfterTheirClass) {
    const auto fm = parsePhp("class A { public function save() { } }\nclass B { public function save() { } }\n");
    EXPECT_TRUE(hasFunction(fm, "A::save"));
    EXPECT_TRUE(hasFunction(fm, "B::save"));
    EXPECT_EQ(fm.functions.size(), 2u);
}

TEST(PhpParser, TraitInterfaceAndEnumBodiesNameTheirMethods) {
    const auto fm = parsePhp(
        "trait T { function a() {} }\n"
        "interface I { function b(); }\n"
        "enum E: string { case X = 'x'; public function label(): string { return 'l'; } }\n");
    EXPECT_TRUE(hasFunction(fm, "T::a"));
    EXPECT_TRUE(hasFunction(fm, "E::label"));
    EXPECT_FALSE(hasFunction(fm, "I::b")) << "an interface method has no body";
}

TEST(PhpParser, AbstractMethodIsNotAFunction) {
    const auto fm = parsePhp("abstract class A { abstract public function f(int $x): ?string;\n"
                        "    public function g(): static { return $this; } }\n");
    EXPECT_EQ(functionNames(fm), std::vector<std::string>{"A::g"});
}

TEST(PhpParser, ReturnTypesDoNotHideTheBody) {
    const auto fm = parsePhp(
        "function a(): int|string { return 1; }\n"
        "function b(): ?array { return []; }\n"
        "function c(): (A&B)|null { return null; }\n"
        "function d(): \\Foo\\Bar { return new \\Foo\\Bar(); }\n"
        "function e(): static|self { return $x; }\n");
    EXPECT_EQ(fm.functions.size(), 5u) << "found: " << functionNames(fm).size();
}

TEST(PhpParser, ClosuresAreNamedAfterTheVariableOrAnonymous) {
    const auto fm = parsePhp("$handler = function ($x) use (&$y) { return $x; };\n"
                        "$other = static function () { };\n"
                        "run(function () { });\n");
    EXPECT_TRUE(hasFunction(fm, "handler"));
    EXPECT_TRUE(hasFunction(fm, "other"));
    EXPECT_TRUE(hasFunction(fm, "<anonymous>"));
}

TEST(PhpParser, ArrowFunctionsAreNotFunctionsButTheirBranchesCount) {
    const auto fm = parsePhp("function f($xs) { return array_map(fn($x) => $x ? 1 : 2, $xs); }\n");
    EXPECT_EQ(fm.functions.size(), 1u);
    EXPECT_EQ(fm.cyclomaticComplexity, 2);   // 1 + the ternary inside fn()
}

TEST(PhpParser, NestedFunctionsAreAllFound) {
    const auto fm = parsePhp("function outer() {\n    function inner() {\n    }\n}\n");
    EXPECT_TRUE(hasFunction(fm, "outer"));
    EXPECT_TRUE(hasFunction(fm, "inner"));
    EXPECT_EQ(findFunction(fm, "outer")->endLine, 5);
    EXPECT_EQ(findFunction(fm, "inner")->endLine, 4);
}

TEST(PhpParser, AnonymousClassMethodsAreFound) {
    const auto fm = parsePhp("$o = new class { public function run() { } };\n");
    EXPECT_TRUE(hasFunction(fm, "run"));
    EXPECT_TRUE(fm.classes.empty());
}

TEST(PhpParser, MethodsNamedLikeKeywordsAreFound) {
    const auto fm = parsePhp("class A { public function list() {} public function print() {} }\n");
    EXPECT_TRUE(hasFunction(fm, "A::list"));
    EXPECT_TRUE(hasFunction(fm, "A::print"));
}

TEST(PhpParser, TruncatedSourceClosesTheOpenFunction) {
    const auto fm = parsePhp("function f() {\n    $a = 1;\n");
    ASSERT_EQ(fm.functions.size(), 1u);
    EXPECT_GE(fm.functions[0].endLine, 3);
}

// -------------------------------------------------------------------------------------- types

TEST(PhpParser, RecordsTypesWithTheirKind) {
    const auto fm = parsePhp("class A {}\nabstract class B {}\nfinal class C {}\ninterface D {}\ntrait E {}\nenum F {}\n");
    ASSERT_EQ(fm.classes.size(), 6u);
    EXPECT_EQ(fm.classes[0].name, "A");
    EXPECT_EQ(fm.classes[0].kind, ClassInfo::Kind::CLASS);
    EXPECT_EQ(fm.classes[3].kind, ClassInfo::Kind::CLASS);
    EXPECT_EQ(fm.classes[5].name, "F");
    EXPECT_EQ(fm.classes[5].kind, ClassInfo::Kind::ENUM);
    EXPECT_EQ(fm.classes[1].line, 3);
}

TEST(PhpParser, ClassConstantAndInstanceofAreNotDeclarations) {
    const auto fm = parsePhp("$n = Foo::class;\nif ($x instanceof Foo) { }\n");
    EXPECT_TRUE(fm.classes.empty());
}

TEST(PhpParser, ExtendsAndImplementsDoNotHideTheBody) {
    const auto fm = parsePhp("class A extends B implements C, D { function f() {} }\n");
    EXPECT_TRUE(hasFunction(fm, "A::f"));
}

TEST(PhpParser, RecordsNamespaces) {
    EXPECT_EQ(parsePhp("namespace App\\Models;\nclass A {}\n").namespaces, std::vector<std::string>{"App\\Models"});
    EXPECT_EQ(parsePhp("namespace App { class A {} }\n").namespaces, std::vector<std::string>{"App"});
    EXPECT_TRUE(parsePhp("namespace { class A {} }\n").namespaces.empty());
    EXPECT_TRUE(parsePhp("$f = namespace\\foo();\n").namespaces.empty());
}

// ------------------------------------------------------------------------------------ imports

TEST(PhpParser, UseStatementsGiveFullyQualifiedNames) {
    const auto fm = parsePhp("use App\\Models\\User;\nuse \\Lib\\Thing as T;\nuse A\\B, C\\D;\n");
    ASSERT_EQ(fm.includeTargets.size(), 4u);
    EXPECT_EQ(fm.includeTargets[0], "App\\Models\\User");
    EXPECT_EQ(fm.includeTargets[1], "Lib\\Thing");
    EXPECT_EQ(fm.includeTargets[2], "A\\B");
    EXPECT_EQ(fm.includeTargets[3], "C\\D");
    EXPECT_EQ(fm.includeCount, 4);
}

TEST(PhpParser, GroupUseExpandsEveryName) {
    const auto fm = parsePhp("use App\\{Order, Invoice as Inv, Sub\\Item};\nuse function App\\{f, g};\n");
    const std::vector<std::string> want = {"App\\Order", "App\\Invoice", "App\\Sub\\Item", "App\\f", "App\\g"};
    EXPECT_EQ(fm.includeTargets, want);
}

TEST(PhpParser, UseFunctionAndConstAreRecordedByName) {
    const auto fm = parsePhp("use function App\\helpers\\fmt;\nuse const App\\LIMIT;\n");
    const std::vector<std::string> want = {"App\\helpers\\fmt", "App\\LIMIT"};
    EXPECT_EQ(fm.includeTargets, want);
}

TEST(PhpParser, ClosureUseAndTraitUseAreNotImports) {
    const auto fm = parsePhp("class A { use SomeTrait; use Other { x as y; }\n"
                        "    function f() { return function () use ($a, &$b) { }; } }\n");
    EXPECT_TRUE(fm.includeTargets.empty());
    EXPECT_EQ(fm.includeCount, 0);
}

TEST(PhpParser, UseInsideNamespaceBracesIsAnImport) {
    const auto fm = parsePhp("namespace App { use Lib\\Thing; class A {} }\n");
    EXPECT_EQ(fm.includeTargets, std::vector<std::string>{"Lib\\Thing"});
}

TEST(PhpParser, RequireWithALiteralPathIsRecordedWithoutALeadingSlash) {
    const auto fm = parsePhp("require_once __DIR__ . '/lib/db.php';\n"
                        "include 'config.php';\n"
                        "require dirname(__FILE__) . \"/x/y.php\";\n"
                        "include_once('inc/a.php');\n");
    const std::vector<std::string> want = {"lib/db.php", "config.php", "x/y.php", "inc/a.php"};
    EXPECT_EQ(fm.includeTargets, want);
    EXPECT_EQ(fm.includeCount, 4);
}

TEST(PhpParser, DynamicIncludeNamesNoFile) {
    const auto fm = parsePhp("require $path;\n"
                        "include $dir . '/x.php';\n"
                        "include \"views/$name.php\";\n"
                        "require get_path() . '/x.php';\n");
    EXPECT_TRUE(fm.includeTargets.empty());
    EXPECT_EQ(fm.includeCount, 0);
}

// ------------------------------------------------------------------------------- complexity

TEST(PhpParser, EachDecisionAddsOne) {
    // base 1, if, elseif, for, foreach, while, switch, 2 cases, match, catch, and, or, xor,
    // &&, ||, ternary, ??  => 1 + 17
    const auto fm = parsePhp(
        "if ($a) { } elseif ($b) { }\n"
        "for (;;) { } foreach ($x as $y) { } while ($z) { }\n"
        "switch ($s) { case 1: break; case 2: break; }\n"
        "$m = match($s) { 1 => 'a', default => 'b' };\n"
        "try { } catch (E $e) { }\n"
        "$r = $a and $b or $c xor $d;\n"
        "$t = $a && $b || $c;\n"
        "$u = $a ? 1 : 2;\n"
        "$v = $a ?? $b;\n");
    EXPECT_EQ(fm.cyclomaticComplexity, 18);
}

TEST(PhpParser, DoWhileCountsOnce) {
    const auto fm = parsePhp("do { $i++; } while ($i < 3);\n");
    EXPECT_EQ(fm.loopCount, 1);
    EXPECT_EQ(fm.cyclomaticComplexity, 2);
}

TEST(PhpParser, ElvisAndNullCoalesceAssignCountOnce) {
    EXPECT_EQ(parsePhp("$a = $b ?: $c;\n").cyclomaticComplexity, 2);
    EXPECT_EQ(parsePhp("$a ?" "?= $c;\n").cyclomaticComplexity, 2);
}

TEST(PhpParser, NullableTypesNullsafeAndUnionTypesAreNotBranches) {
    const auto fm = parsePhp("function f(?int $a, int|string $b, ?Foo $c = null): ?array { return $a?->x; }\n"
                        "class A { private ?string $p = null; public int|float $q = 1; }\n");
    EXPECT_EQ(fm.cyclomaticComplexity, 1);
}

TEST(PhpParser, CountsLoopsConditionsAndTries) {
    const auto fm = parsePhp("if ($a) {} elseif ($b) {} switch ($c) {}\nfor (;;) {} foreach ($x as $y) {} while (1) {}\ntry {} catch (E $e) {}\n");
    EXPECT_EQ(fm.conditionCount, 3);
    EXPECT_EQ(fm.loopCount, 3);
    EXPECT_EQ(fm.tryCatchCount, 1);
}

// ----------------------------------------------------------------------------- variables

TEST(PhpParser, VariablesAreDistinctTargetsOfAPlainAssignmentPerScope) {
    const auto fm = parsePhp("$a = 1; $a = 2; $b = 3;\n"
                        "function f($p) { $x = 1; $x = 2; $y = 3; $this->z = 4; $arr['k'] = 5; $x .= 'a'; if ($x == 1) {} if ($x === 2) {} }\n");
    EXPECT_EQ(fm.variableCount, 2 + 2);   // file: $a $b; f: $x $y
}

TEST(PhpParser, StaticPropertyAndThisAreNotVariables) {
    const auto fm = parsePhp("class A { function f() { self::$count = 1; static::$n = 2; $this = 3; } }\n");
    EXPECT_EQ(fm.variableCount, 0);
}

// ---------------------------------------------------------------------------- lines, nesting

TEST(PhpParser, ClassifiesLines) {
    const auto fm = analyze("<?php\n// c\n\n/* a\nb */\n$a = 1;\n");
    EXPECT_EQ(fm.totalLines, 7);
    EXPECT_EQ(fm.commentLines, 3);
    EXPECT_EQ(fm.codeLines, 2);      // "<?php" and "$a = 1;"
    EXPECT_EQ(fm.blankLines, 2);     // the empty line and the empty final line
}

TEST(PhpParser, InlineHtmlLinesAreCode) {
    const auto fm = analyze("<html>\n<body>\n<?php echo 1; ?>\n</body>\n");
    EXPECT_EQ(fm.codeLines, 4);
}

TEST(PhpParser, MultiLineStringsAndHeredocsAreCode) {
    const auto fm = analyze("<?php\n$a = <<<EOT\n\n// not a comment\nEOT;\n");
    EXPECT_EQ(fm.commentLines, 0);
    EXPECT_EQ(fm.codeLines, 5);
}

TEST(PhpParser, NestingIsTheDeepestBraceDepth) {
    EXPECT_EQ(parsePhp("class A { function f() { if ($a) { while ($b) { } } } }\n").maxNestingDepth, 4);
    EXPECT_EQ(parsePhp("$s = \"{$a} {$b}\";\n").maxNestingDepth, 0) << "braces inside strings do not nest";
}

TEST(PhpParser, CountsTodoAndFixmeInAnyCommentStyle) {
    const auto fm = parsePhp("// TODO a\n# FIXME b\n/* TODO c\n TODO d */\n$s = 'TODO not a comment';\n");
    EXPECT_EQ(fm.todoCount, 4);
}

TEST(PhpParser, EmptyAndHtmlOnlyFilesAreSafe) {
    EXPECT_EQ(analyze("").functions.size(), 0u);
    EXPECT_EQ(analyze("<p>just html</p>").cyclomaticComplexity, 1);
    EXPECT_NO_THROW(analyze("<?php function"));
    EXPECT_NO_THROW(analyze("<?php class"));
    EXPECT_NO_THROW(analyze("<?php use"));
    EXPECT_NO_THROW(analyze("<?php use A\\{"));
    EXPECT_NO_THROW(analyze("<?php require"));
}
