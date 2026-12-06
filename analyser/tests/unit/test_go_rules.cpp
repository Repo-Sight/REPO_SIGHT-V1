// Unit tests for the Go rule catalog (V3 plan, Phase 5 item 12): rules/GoRules.h plus the Go cases
// of the slop and secret gates. Everything goes through checkRules(), so the dispatch wiring is
// covered too. Source passes through GoLexer and GoParser first, like a real scan.

#include "common/Language.h"
#include "lexer/GoLexer.h"
#include "parser/GoParser.h"
#include "rules/RuleDispatch.h"

#include <gtest/gtest.h>

#include <string>
#include <vector>

using namespace cma;

namespace {

int lineCount(const std::string& src) {
    int lc = 1;
    for (char c : src) {
        if (c == '\n') ++lc;
    }
    return lc;
}

std::vector<Violation> runGo(const std::string& src, const std::string& path = "f.go") {
    GoLexer lexer(src);
    auto tokens = lexer.tokenize();
    GoParser parser(tokens, lineCount(src));
    auto fm = parser.analyze();
    return checkRules(Language::Go, path, tokens, fm);
}

int count(const std::vector<Violation>& v, const std::string& id) {
    int n = 0;
    for (const auto& x : v) {
        if (x.ruleId == id) ++n;
    }
    return n;
}

const Violation* first(const std::vector<Violation>& v, const std::string& id) {
    for (const auto& x : v) {
        if (x.ruleId == id) return &x;
    }
    return nullptr;
}

} // namespace

// ---- go-sec-hardcoded-secret -------------------------------------------------------------

TEST(GoRules, HardcodedSecretForms) {
    const char* flagged[] = {
        "func f() {\n\tpassword := \"hunter2hunter2\"\n}\n",
        "var apiKey = \"abcdef123456\"\n",
        "var apiKey string = \"abcdef123456\"\n",
        "const DBPassword = \"s3cretvalue\"\n",
        "func f() {\n\tcfg.Password = \"hunter2hunter2\"\n}\n",
        "var c = Config{\n\tPassword: \"hunter2hunter2\",\n}\n",
    };
    for (const char* src : flagged) {
        auto v = runGo(src);
        EXPECT_EQ(count(v, "go-sec-hardcoded-secret"), 1) << src;
    }
}

TEST(GoRules, HardcodedSecretIsASecurityFindingOnTheNameLine) {
    auto v = runGo("package main\n\nvar secretKey = \"abcdef123456\"\n");
    const Violation* x = first(v, "go-sec-hardcoded-secret");
    ASSERT_NE(x, nullptr);
    EXPECT_EQ(x->category, "security");
    EXPECT_EQ(x->language, "go");
    EXPECT_EQ(x->line, 3);
}

TEST(GoRules, HardcodedSecretNegatives) {
    const char* clean[] = {
        "func f() {\n\tpassword := os.Getenv(\"DB_PASSWORD\")\n}\n",
        "func f() {\n\tpasswordPrompt := \"Enter your password: \"\n}\n",   // prose, has spaces
        "func f() {\n\tpassword := \"abc\"\n}\n",                         // too short
        "func f() {\n\tif password == \"hunter2hunter2\" {\n\t}\n}\n",      // a comparison
        "func f() {\n\tpassword := \"hunter2hunter2\" + suffix\n}\n",       // not the whole value
        "func f() {\n\tswitch x {\n\tcase secret:\n\t\treturn \"abcdefgh\"\n\t}\n}\n",
        "type Config struct {\n\tPassword string\n}\n",
    };
    for (const char* src : clean) {
        EXPECT_EQ(count(runGo(src), "go-sec-hardcoded-secret"), 0) << src;
    }
}

// ---- go-sec-command-exec -----------------------------------------------------------------

TEST(GoRules, CommandExecFlagsVariablePrograms) {
    EXPECT_EQ(count(runGo("func f() {\n\texec.Command(name, \"x\")\n}\n"), "go-sec-command-exec"), 1);
    EXPECT_EQ(count(runGo("func f() {\n\texec.CommandContext(ctx, bin)\n}\n"), "go-sec-command-exec"), 1);
}

TEST(GoRules, CommandExecFlagsShellsWithNonConstantArguments) {
    EXPECT_EQ(count(runGo("func f() {\n\texec.Command(\"sh\", \"-c\", cmd)\n}\n"), "go-sec-command-exec"), 1);
    EXPECT_EQ(count(runGo("func f() {\n\texec.Command(\"/bin/bash\", \"-c\", \"ls \"+dir)\n}\n"), "go-sec-command-exec"), 1);
    EXPECT_EQ(count(runGo("func f() {\n\texec.Command(\"powershell.exe\", \"-Command\", x)\n}\n"), "go-sec-command-exec"), 1);
}

TEST(GoRules, CommandExecIgnoresFixedCommandsAndFieldChains) {
    EXPECT_EQ(count(runGo("func f() {\n\texec.Command(\"git\", \"status\")\n}\n"), "go-sec-command-exec"), 0);
    EXPECT_EQ(count(runGo("func f() {\n\texec.Command(\"git\", \"log\", ref)\n}\n"), "go-sec-command-exec"), 0);
    EXPECT_EQ(count(runGo("func f() {\n\texec.Command(\"sh\", \"-c\", \"echo hi\")\n}\n"), "go-sec-command-exec"), 0);
    EXPECT_EQ(count(runGo("func f() {\n\texec.CommandContext(ctx, \"ls\", dir)\n}\n"), "go-sec-command-exec"), 0);
    EXPECT_EQ(count(runGo("func f() {\n\ts.exec.Command(x)\n}\n"), "go-sec-command-exec"), 0);
}

// ---- go-sec-sql-string-concat ------------------------------------------------------------

TEST(GoRules, SqlConcatFlagsBuiltQueries) {
    EXPECT_EQ(count(runGo("func f() {\n\tdb.Query(\"SELECT * FROM users WHERE id = \" + id)\n}\n"), "go-sec-sql-string-concat"), 1);
    EXPECT_EQ(count(runGo("func f() {\n\tdb.Exec(fmt.Sprintf(\"DELETE FROM t WHERE name = '%s'\", name))\n}\n"), "go-sec-sql-string-concat"), 1);
    EXPECT_EQ(count(runGo("func f() {\n\tdb.QueryContext(ctx, \"SELECT * FROM t WHERE a = '\"+a+\"'\")\n}\n"), "go-sec-sql-string-concat"), 1);
}

TEST(GoRules, SqlConcatIgnoresPlaceholdersConstantsAndNonSql) {
    EXPECT_EQ(count(runGo("func f() {\n\tdb.Query(\"SELECT * FROM users WHERE id = $1\", id)\n}\n"), "go-sec-sql-string-concat"), 0);
    EXPECT_EQ(count(runGo("func f() {\n\tdb.Query(q)\n}\n"), "go-sec-sql-string-concat"), 0);
    EXPECT_EQ(count(runGo("func f() {\n\tlog.Query(\"hello \" + name)\n}\n"), "go-sec-sql-string-concat"), 0);
    EXPECT_EQ(count(runGo("func f() {\n\tdb.Exec(fmt.Sprintf(\"UPDATE t SET n = %d\", n))\n}\n"), "go-sec-sql-string-concat"), 0);
    EXPECT_EQ(count(runGo("func f() {\n\tdb.Query(\"SELECT a, \" + \"b FROM t WHERE x = 1\")\n}\n"), "go-sec-sql-string-concat"), 0);
}

// ---- go-sec-weak-hash --------------------------------------------------------------------

TEST(GoRules, WeakHashNeedsTheImport) {
    EXPECT_EQ(count(runGo("import \"crypto/md5\"\nfunc f() {\n\th := md5.New()\n\t_ = md5.Sum(b)\n}\n"), "go-sec-weak-hash"), 2);
    EXPECT_EQ(count(runGo("import \"crypto/sha1\"\nfunc f() {\n\t_ = sha1.Sum(b)\n}\n"), "go-sec-weak-hash"), 1);
    EXPECT_EQ(count(runGo("func f() {\n\t_ = md5.Sum(b)\n}\n"), "go-sec-weak-hash"), 0);
    EXPECT_EQ(count(runGo("import \"crypto/sha256\"\nfunc f() {\n\t_ = sha256.Sum256(b)\n}\n"), "go-sec-weak-hash"), 0);
}

// ---- go-sec-weak-random ------------------------------------------------------------------

TEST(GoRules, WeakRandomIsOneFindingPerFileWithACount) {
    auto v = runGo("import \"math/rand\"\nfunc f() {\n\t_ = rand.Intn(5)\n\t_ = rand.Int()\n\trand.Seed(1)\n}\n");
    EXPECT_EQ(count(v, "go-sec-weak-random"), 1);
    const Violation* x = first(v, "go-sec-weak-random");
    ASSERT_NE(x, nullptr);
    EXPECT_EQ(x->line, 3);
    EXPECT_NE(x->message.find("3 calls"), std::string::npos);
}

TEST(GoRules, WeakRandomSkipsCryptoRandAndAmbiguousFiles) {
    EXPECT_EQ(count(runGo("import \"crypto/rand\"\nfunc f() {\n\trand.Read(b)\n}\n"), "go-sec-weak-random"), 0);
    EXPECT_EQ(count(runGo("import (\n\t\"crypto/rand\"\n\t\"math/rand\"\n)\nfunc f() {\n\trand.Intn(5)\n}\n"), "go-sec-weak-random"), 0);
    EXPECT_EQ(count(runGo("func f() {\n\trand.Intn(5)\n}\n"), "go-sec-weak-random"), 0);
}

// ---- go-sec-insecure-tls -----------------------------------------------------------------

TEST(GoRules, InsecureTls) {
    EXPECT_EQ(count(runGo("var c = &tls.Config{InsecureSkipVerify: true}\n"), "go-sec-insecure-tls"), 1);
    EXPECT_EQ(count(runGo("func f() {\n\tcfg.InsecureSkipVerify = true\n}\n"), "go-sec-insecure-tls"), 1);
    EXPECT_EQ(count(runGo("var c = &tls.Config{InsecureSkipVerify: false}\n"), "go-sec-insecure-tls"), 0);
    EXPECT_EQ(count(runGo("var c = &tls.Config{InsecureSkipVerify: verify}\n"), "go-sec-insecure-tls"), 0);
}

// ---- go-sec-world-writable-perm ----------------------------------------------------------

TEST(GoRules, WorldWritablePermissions) {
    EXPECT_EQ(count(runGo("func f() {\n\tos.WriteFile(p, d, 0666)\n}\n"), "go-sec-world-writable-perm"), 1);
    EXPECT_EQ(count(runGo("func f() {\n\tos.MkdirAll(p, 0o777)\n}\n"), "go-sec-world-writable-perm"), 1);
    EXPECT_EQ(count(runGo("func f() {\n\tos.OpenFile(p, os.O_RDWR, 0662)\n}\n"), "go-sec-world-writable-perm"), 1);
    EXPECT_EQ(count(runGo("func f() {\n\tioutil.WriteFile(p, d, 0777)\n}\n"), "go-sec-world-writable-perm"), 1);
}

TEST(GoRules, TightPermissionsAndOtherCallsAreFine) {
    EXPECT_EQ(count(runGo("func f() {\n\tos.WriteFile(p, d, 0644)\n}\n"), "go-sec-world-writable-perm"), 0);
    EXPECT_EQ(count(runGo("func f() {\n\tos.Chmod(p, 0600)\n}\n"), "go-sec-world-writable-perm"), 0);
    EXPECT_EQ(count(runGo("func f() {\n\tos.Mkdir(p, 0)\n}\n"), "go-sec-world-writable-perm"), 0);
    EXPECT_EQ(count(runGo("func f() {\n\tother.WriteFile(p, d, 0666)\n}\n"), "go-sec-world-writable-perm"), 0);
}

// ---- go-sec-http-serve-no-timeout --------------------------------------------------------

TEST(GoRules, HttpServeWithoutTimeouts) {
    const std::string imp = "import \"net/http\"\n";
    EXPECT_EQ(count(runGo(imp + "func main() {\n\thttp.ListenAndServe(\":8080\", nil)\n}\n"), "go-sec-http-serve-no-timeout"), 1);
    EXPECT_EQ(count(runGo(imp + "func main() {\n\tsrv.ListenAndServe()\n}\n"), "go-sec-http-serve-no-timeout"), 0);
    EXPECT_EQ(count(runGo("func main() {\n\thttp.ListenAndServe(\":8080\", nil)\n}\n"), "go-sec-http-serve-no-timeout"), 0);
}

// ---- go-empty-error-branch ---------------------------------------------------------------

TEST(GoRules, EmptyErrorBranch) {
    EXPECT_EQ(count(runGo("func f() {\n\tif err != nil {\n\t}\n}\n"), "go-empty-error-branch"), 1);
    EXPECT_EQ(count(runGo("func f() {\n\tif err != nil {}\n}\n"), "go-empty-error-branch"), 1);
    EXPECT_EQ(count(runGo("func f() {\n\tif err := g(); err != nil {\n\t}\n}\n"), "go-empty-error-branch"), 1);
}

TEST(GoRules, EmptyErrorBranchNegatives) {
    EXPECT_EQ(count(runGo("func f() {\n\tif err != nil {\n\t\treturn err\n\t}\n}\n"), "go-empty-error-branch"), 0);
    EXPECT_EQ(count(runGo("func f() {\n\tif err != nil {\n\t\t// best effort\n\t}\n}\n"), "go-empty-error-branch"), 0);
    EXPECT_EQ(count(runGo("func f() {\n\tif x != nil {\n\t}\n}\n"), "go-empty-error-branch"), 0);
    EXPECT_EQ(count(runGo("func f() {\n\tif err == nil {\n\t}\n}\n"), "go-empty-error-branch"), 0);
}

// ---- go-defer-in-loop --------------------------------------------------------------------

TEST(GoRules, DeferInLoop) {
    EXPECT_EQ(count(runGo("func f() {\n\tfor _, p := range files {\n\t\tfh, _ := os.Open(p)\n\t\tdefer fh.Close()\n\t}\n}\n"), "go-defer-in-loop"), 1);
    EXPECT_EQ(count(runGo("func f() {\n\tfor _, x := range []int{1, 2} {\n\t\tdefer g(x)\n\t}\n}\n"), "go-defer-in-loop"), 1);
    EXPECT_EQ(count(runGo("func f() {\n\tfor i := 0; i < 3; i++ {\n\t\tdefer g(i)\n\t}\n}\n"), "go-defer-in-loop"), 1);
}

TEST(GoRules, DeferInLoopReportsTheDeferLine) {
    auto v = runGo("func f() {\n\tfor {\n\t\tx()\n\t\tdefer g()\n\t}\n}\n");
    const Violation* x = first(v, "go-defer-in-loop");
    ASSERT_NE(x, nullptr);
    EXPECT_EQ(x->line, 4);
}

TEST(GoRules, DeferOutsideLoopsOrInNestedFunctionsIsFine) {
    EXPECT_EQ(count(runGo("func f() {\n\tdefer g()\n}\n"), "go-defer-in-loop"), 0);
    EXPECT_EQ(count(runGo("func f() {\n\tfor {\n\t}\n\tdefer g()\n}\n"), "go-defer-in-loop"), 0);
    EXPECT_EQ(count(runGo("func f() {\n\tfor _, p := range files {\n\t\tfunc() {\n\t\t\tdefer g(p)\n\t\t}()\n\t}\n}\n"), "go-defer-in-loop"), 0);
    EXPECT_EQ(count(runGo("func f() {\n\tfor i := 0; i < n; i++ {\n\t\tgo func() {\n\t\t\tdefer wg.Done()\n\t\t}()\n\t}\n}\n"), "go-defer-in-loop"), 0);
}

TEST(GoRules, DeferInALoopInsideANestedFunctionIsStillReported) {
    EXPECT_EQ(count(runGo("func f() {\n\tfor {\n\t\tfunc() {\n\t\t\tfor {\n\t\t\t\tdefer g()\n\t\t\t}\n\t\t}()\n\t}\n}\n"), "go-defer-in-loop"), 1);
}

// ---- general rules -----------------------------------------------------------------------

namespace {
std::string functionOfLines(int totalLines) {
    std::string s = "func f() {\n";
    for (int i = 0; i < totalLines - 2; ++i) s += "\tx()\n";
    s += "}\n";
    return s;
}
std::string nestedIfs(int depth) {
    std::string s = "func f() {\n";
    for (int i = 0; i < depth; ++i) s += "if a {\n";
    for (int i = 0; i < depth; ++i) s += "}\n";
    s += "}\n";
    return s;
}
} // namespace

TEST(GoRules, LongFunctionThreshold) {
    EXPECT_EQ(count(runGo(functionOfLines(100)), "go-long-function"), 0);
    EXPECT_EQ(count(runGo(functionOfLines(101)), "go-long-function"), 1);
}

TEST(GoRules, DeepNestingThreshold) {
    EXPECT_EQ(count(runGo(nestedIfs(5)), "go-deep-nesting"), 0);   // depth 6
    EXPECT_EQ(count(runGo(nestedIfs(6)), "go-deep-nesting"), 1);   // depth 7
}

TEST(GoRules, TodoWithoutTicket) {
    EXPECT_EQ(count(runGo("// TODO: fix\nvar x = 1\n"), "go-todo-without-ticket"), 1);
    EXPECT_EQ(count(runGo("// TODO(#123): fix\nvar x = 1\n"), "go-todo-without-ticket"), 0);
    EXPECT_EQ(count(runGo("/* FIXME PROJ-9 */\nvar x = 1\n"), "go-todo-without-ticket"), 0);
}

// ---- slop and secret gates ---------------------------------------------------------------

TEST(GoRules, ComplexFunctionGate) {
    // Limit is 10: a function starts at 1, so ten `if`s make 11 and trip it, nine make 10 and do not.
    const auto withIfs = [](int ifs) {
        std::string src = "func f(a int) {\n";
        for (int i = 0; i < ifs; ++i) src += "\tif a > " + std::to_string(i) + " {\n\t}\n";
        return src + "}\n";
    };
    EXPECT_EQ(count(runGo(withIfs(9)), "go-complex-function"), 0);
    EXPECT_EQ(count(runGo(withIfs(10)), "go-complex-function"), 1);
    EXPECT_EQ(count(runGo("func g(a int) {\n\tif a > 0 && a < 5 || a == 9 {\n\t}\n}\n"), "go-complex-function"), 0);
}

TEST(GoRules, ComplexFunctionCountsLogicalOperatorsCasesAndLoops) {
    std::string src = "func f(a int) {\n";
    src += "\tswitch a {\n\tcase 1:\n\tcase 2:\n\tcase 3:\n\tcase 4:\n\tcase 5:\n\t}\n";   // switch + 5 cases = 6
    src += "\tfor i := 0; i < a; i++ {\n\t}\n";                                         // for = 7
    src += "\tif a > 0 && a < 5 || a == 9 {\n\t}\n";                                   // if + && + || = 10
    src += "\tif a > 1 {\n\t}\n";                                                      // 11, plus the base 1 = 12
    src += "}\n";
    EXPECT_EQ(count(runGo(src), "go-complex-function"), 1);
}

TEST(GoRules, PlaceholderGate) {
    EXPECT_EQ(count(runGo("// rest of the code remains the same\nfunc g() {}\n"), "go-unreviewed-placeholder"), 1);
    EXPECT_EQ(count(runGo("// the rest of the list is sorted\nfunc g() {}\n"), "go-unreviewed-placeholder"), 0);
}

TEST(GoRules, ProviderTokenSupersedesTheNameBasedFinding) {
    EXPECT_EQ(count(runGo("var k = \"AKIAQ7R2M5K9X3B8WZ4T\"\n"), "go-sec-secret-token"), 1);
    EXPECT_EQ(count(runGo("var k = `AKIAQ7R2M5K9X3B8WZ4T`\n"), "go-sec-secret-token"), 1);
    auto both = runGo("var awsSecret = \"AKIAQ7R2M5K9X3B8WZ4T\"\n");
    EXPECT_EQ(count(both, "go-sec-secret-token"), 1);
    EXPECT_EQ(count(both, "go-sec-hardcoded-secret"), 0);
}

TEST(GoRules, EveryFindingCarriesPathLanguageAndSeverity) {
    auto v = runGo("func f() {\n\tif err != nil {\n\t}\n}\n// TODO: x\n", "pkg/a.go");
    ASSERT_FALSE(v.empty());
    for (const auto& x : v) {
        EXPECT_EQ(x.path, "pkg/a.go");
        EXPECT_EQ(x.language, "go");
        EXPECT_TRUE(x.severity == "info" || x.severity == "warning") << x.severity;
    }
}

TEST(GoRules, CleanCodeProducesNoFindings) {
    auto v = runGo(
        "package main\n\n"
        "import (\n\t\"fmt\"\n\t\"os\"\n)\n\n"
        "func main() {\n"
        "\tname, err := os.Hostname()\n"
        "\tif err != nil {\n\t\tfmt.Println(err)\n\t\treturn\n\t}\n"
        "\tfmt.Println(name)\n"
        "}\n");
    EXPECT_TRUE(v.empty());
}
