// Unit tests for the PHP rule catalog (V3 plan, Phase 5 item 13): rules/PhpRules.h plus the PHP
// cases of the slop and secret gates. Everything goes through checkRules(), so the dispatch wiring
// is covered too. Source passes through PhpLexer and PhpParser first, like a real scan.

#include "common/Language.h"
#include "lexer/PhpLexer.h"
#include "parser/PhpParser.h"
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

// `body` is PHP code; the open tag is added.
std::vector<Violation> runPhp(const std::string& body, const std::string& path = "f.php") {
    const std::string src = "<?php\n" + body;
    PhpLexer lexer(src);
    auto tokens = lexer.tokenize();
    PhpParser parser(tokens, lineCount(src));
    auto fm = parser.analyze();
    return checkRules(Language::Php, path, tokens, fm);
}

int count(const std::vector<Violation>& v, const std::string& id) {
    int n = 0;
    for (const auto& x : v) {
        if (x.ruleId == id) ++n;
    }
    return n;
}

int hits(const std::string& body, const std::string& id) { return count(runPhp(body), id); }

} // namespace

// ------------------------------------------------------------------------ hardcoded secrets

TEST(PhpRules, HardcodedSecretInAVariable) {
    EXPECT_EQ(hits("$password = 'hunter2hunter2';\n", "php-sec-hardcoded-secret"), 1);
    EXPECT_EQ(hits("$db_password = \"s3cretvalue\";\n", "php-sec-hardcoded-secret"), 1);
    EXPECT_EQ(hits("class A { private ?string $apiKey = 'abcdef123456'; }\n", "php-sec-hardcoded-secret"), 1);
}

TEST(PhpRules, HardcodedSecretInAnArrayKeyDefineConstAndProperty) {
    EXPECT_EQ(hits("$c = ['host' => 'x', 'password' => 'sup3rs3cret', 'db' => 'y'];\n", "php-sec-hardcoded-secret"), 1);
    EXPECT_EQ(hits("define('DB_PASSWORD', 'sup3rs3cret');\n", "php-sec-hardcoded-secret"), 1);
    EXPECT_EQ(hits("class A { const API_KEY = 'abcdef123456'; }\n", "php-sec-hardcoded-secret"), 1);
    EXPECT_EQ(hits("$this->password = 'topsecret99';\n$cfg->secret = 'topsecret99';\n", "php-sec-hardcoded-secret"), 2);
}

TEST(PhpRules, SecretRuleSkipsNonCredentials) {
    EXPECT_EQ(hits("$password = $_POST['password'];\n", "php-sec-hardcoded-secret"), 0);
    EXPECT_EQ(hits("$password = getenv('DB_PASSWORD');\n", "php-sec-hardcoded-secret"), 0);
    EXPECT_EQ(hits("$password = 'short';\n", "php-sec-hardcoded-secret"), 0);
    EXPECT_EQ(hits("$password = 'Enter your password';\n", "php-sec-hardcoded-secret"), 0);
    EXPECT_EQ(hits("$password = \"pre{$x}fix1234\";\n", "php-sec-hardcoded-secret"), 0);
    EXPECT_EQ(hits("$rules = ['password' => 'required|min:8'];\n", "php-sec-hardcoded-secret"), 0);
    EXPECT_EQ(hits("$k = ['password' => 'password'];\n", "php-sec-hardcoded-secret"), 0);
    EXPECT_EQ(hits("if ($password == 'hunter2hunter2') {}\n", "php-sec-hardcoded-secret"), 0);
    EXPECT_EQ(hits("if ($password === 'hunter2hunter2') {}\n", "php-sec-hardcoded-secret"), 0);
    EXPECT_EQ(hits("$username = 'administrator';\n", "php-sec-hardcoded-secret"), 0);
}

TEST(PhpRules, ProviderTokenSupersedesTheNameBasedFinding) {
    EXPECT_EQ(hits("$k = 'AKIAQ7R2M5K9X3B8WZ4T';\n", "php-sec-secret-token"), 1);
    auto both = runPhp("$awsSecret = 'AKIAQ7R2M5K9X3B8WZ4T';\n");
    EXPECT_EQ(count(both, "php-sec-secret-token"), 1);
    EXPECT_EQ(count(both, "php-sec-hardcoded-secret"), 0);
}

// ------------------------------------------------------------------------------- command exec

TEST(PhpRules, CommandExecWithAVariable) {
    EXPECT_EQ(hits("exec(\"ls \" . $dir);\n", "php-sec-command-exec"), 1);
    EXPECT_EQ(hits("shell_exec($cmd);\n", "php-sec-command-exec"), 1);
    EXPECT_EQ(hits("system(\"convert $file out.png\");\n", "php-sec-command-exec"), 1);
    EXPECT_EQ(hits("passthru('ls ' . $_GET['d']);\n", "php-sec-command-exec"), 1);
    EXPECT_EQ(hits("$p = popen(\"tail -f {$log}\", 'r');\n", "php-sec-command-exec"), 1);
    EXPECT_EQ(hits("\\exec($c);\n", "php-sec-command-exec"), 1);
}

TEST(PhpRules, CommandExecSkipsConstantsEscapedAndArrayForms) {
    EXPECT_EQ(hits("shell_exec('uptime');\n", "php-sec-command-exec"), 0);
    EXPECT_EQ(hits("exec('ls -l ' . '/tmp');\n", "php-sec-command-exec"), 0);
    EXPECT_EQ(hits("exec('convert ' . escapeshellarg($f));\n", "php-sec-command-exec"), 0);
    EXPECT_EQ(hits("proc_open(['git', 'log', $ref], $d, $pipes);\n", "php-sec-command-exec"), 0);
    EXPECT_EQ(hits("$db->exec($sql);\nFoo::system($x);\n", "php-sec-command-exec"), 0);
    EXPECT_EQ(hits("function exec($cmd) { return 1; }\n", "php-sec-command-exec"), 0);
}

TEST(PhpRules, BacktickWithInterpolation) {
    EXPECT_EQ(hits("$o = `ls $dir`;\n", "php-sec-command-exec"), 1);
    EXPECT_EQ(hits("$o = `ls -l`;\n", "php-sec-command-exec"), 0);
}

// -------------------------------------------------------------------------------------- eval

TEST(PhpRules, EvalAndCreateFunction) {
    EXPECT_EQ(hits("eval($code);\n", "php-sec-eval"), 1);
    EXPECT_EQ(hits("$f = create_function('$a', 'return $a;');\n", "php-sec-eval"), 1);
    EXPECT_EQ(hits("$x->eval($a);\nFoo::eval($b);\n", "php-sec-eval"), 0);
}

// --------------------------------------------------------------------------------------- SQL

TEST(PhpRules, SqlBuiltByConcatenationOrInterpolation) {
    EXPECT_EQ(hits("$db->query(\"SELECT * FROM t WHERE n = '\" . $name . \"'\");\n", "php-sec-sql-string-concat"), 1);
    EXPECT_EQ(hits("mysqli_query($c, \"SELECT * FROM t WHERE id = $id\");\n", "php-sec-sql-string-concat"), 1);
    EXPECT_EQ(hits("$wpdb->get_results(\"SELECT * FROM t WHERE a = {$_GET['a']}\");\n", "php-sec-sql-string-concat"), 1);
    EXPECT_EQ(hits("DB::raw('count(*) as c, ' . $col);\n", "php-sec-sql-string-concat"), 1);
    EXPECT_EQ(hits("$q->whereRaw(\"age > $min\");\n", "php-sec-sql-string-concat"), 1);
    EXPECT_EQ(hits("$pdo->prepare(\"DELETE FROM t WHERE id = $id\");\n", "php-sec-sql-string-concat"), 1);
}

TEST(PhpRules, SqlRuleSkipsPlaceholdersConstantsAndTablePrefixes) {
    EXPECT_EQ(hits("$pdo->prepare('SELECT * FROM t WHERE id = ?');\n", "php-sec-sql-string-concat"), 0);
    EXPECT_EQ(hits("$wpdb->prepare(\"SELECT * FROM t WHERE id = %d\", $id);\n", "php-sec-sql-string-concat"), 0);
    EXPECT_EQ(hits("$db->query('SELECT 1');\n", "php-sec-sql-string-concat"), 0);
    EXPECT_EQ(hits("$wpdb->query(\"SELECT * FROM {$wpdb->prefix}posts\");\n", "php-sec-sql-string-concat"), 0);
    EXPECT_EQ(hits("$wpdb->query(\"SELECT * FROM \" . $wpdb->prefix . \"posts\");\n", "php-sec-sql-string-concat"), 0);
    EXPECT_EQ(hits("$db->query('SELECT * FROM t WHERE id = ' . intval($id));\n", "php-sec-sql-string-concat"), 0);
    EXPECT_EQ(hits("$db->query('hello ' . $name);\n", "php-sec-sql-string-concat"), 0) << "not SQL text";
    EXPECT_EQ(hits("$log->query($name . 'x');\n", "php-sec-sql-string-concat"), 0);
}

// ------------------------------------------------------------------------------- unserialize

TEST(PhpRules, UnserializeOfNonLiterals) {
    EXPECT_EQ(hits("$o = unserialize($data);\n", "php-sec-unserialize"), 1);
    EXPECT_EQ(hits("$o = unserialize($_COOKIE['x']);\n", "php-sec-unserialize"), 1);
    EXPECT_EQ(hits("$o = unserialize($d, ['allowed_classes' => false]);\n", "php-sec-unserialize"), 0);
    EXPECT_EQ(hits("$o = unserialize('a:0:{}');\n", "php-sec-unserialize"), 0);
    EXPECT_EQ(hits("$o = $s->unserialize($d);\n", "php-sec-unserialize"), 0);
}

// ----------------------------------------------------------------------------- file inclusion

TEST(PhpRules, FileInclusionWithAVariablePath) {
    EXPECT_EQ(hits("include $page;\n", "php-sec-file-inclusion"), 1);
    EXPECT_EQ(hits("require_once('lib/' . $_GET['m'] . '.php');\n", "php-sec-file-inclusion"), 1);
    EXPECT_EQ(hits("include \"views/$name.php\";\n", "php-sec-file-inclusion"), 0) << "interpolation is inside one string";
    EXPECT_EQ(hits("require __DIR__ . '/vendor/autoload.php';\n", "php-sec-file-inclusion"), 0);
    EXPECT_EQ(hits("include 'header.php';\n", "php-sec-file-inclusion"), 0);
}

TEST(PhpRules, FileInclusionMessageNamesRequestData) {
    const auto v = runPhp("include $_GET['p'];\n");
    ASSERT_EQ(count(v, "php-sec-file-inclusion"), 1);
    for (const auto& x : v) {
        if (x.ruleId == "php-sec-file-inclusion") { EXPECT_NE(x.message.find("request data"), std::string::npos); }
    }
}

// ------------------------------------------------------------------------------------- XSS

TEST(PhpRules, EchoOfRequestData) {
    EXPECT_EQ(hits("echo $_GET['q'];\n", "php-sec-xss-echo"), 1);
    EXPECT_EQ(hits("print \"Hello \" . $_POST['n'];\n", "php-sec-xss-echo"), 1);
    EXPECT_EQ(hits("echo '<input value=\"' . $_REQUEST['v'] . '\">';\n", "php-sec-xss-echo"), 1);
}

TEST(PhpRules, EchoRuleSkipsEscapedCastAndOtherVariables) {
    EXPECT_EQ(hits("echo htmlspecialchars($_GET['q'], ENT_QUOTES);\n", "php-sec-xss-echo"), 0);
    EXPECT_EQ(hits("echo (int) $_GET['id'];\n", "php-sec-xss-echo"), 0);
    EXPECT_EQ(hits("echo intval($_GET['id']);\n", "php-sec-xss-echo"), 0);
    EXPECT_EQ(hits("echo $title;\n", "php-sec-xss-echo"), 0);
    EXPECT_EQ(hits("$q = $_GET['q'];\n", "php-sec-xss-echo"), 0);
}

TEST(PhpRules, ShortEchoTagIsAnEcho) {
    const std::string src = "<p><?= $_GET['x'] ?></p>\n";   // the lexer keeps a reference to it
    PhpLexer lexer(src);
    auto tokens = lexer.tokenize();
    PhpParser parser(tokens, 2);
    auto fm = parser.analyze();
    EXPECT_EQ(count(checkRules(Language::Php, "t.php", tokens, fm), "php-sec-xss-echo"), 1);
}

// ------------------------------------------------------------------------------ crypto & TLS

TEST(PhpRules, WeakHash) {
    EXPECT_EQ(hits("$h = md5($p);\n$g = sha1($p);\n", "php-sec-weak-hash"), 2);
    EXPECT_EQ(hits("$h = hash('md5', $p);\n$g = hash(\"sha1\", $p);\n", "php-sec-weak-hash"), 2);
    EXPECT_EQ(hits("$h = md5_file($f);\n", "php-sec-weak-hash"), 1);
    EXPECT_EQ(hits("$h = hash('sha256', $p);\n$i = password_hash($p, PASSWORD_DEFAULT);\n", "php-sec-weak-hash"), 0);
    EXPECT_EQ(hits("$x->md5($a);\nFoo::sha1($a);\n", "php-sec-weak-hash"), 0);
    EXPECT_EQ(hits("function md5($a) { return $a; }\n", "php-sec-weak-hash"), 0);
}

TEST(PhpRules, WeakRandomIsReportedOncePerFileWithTheCount) {
    const auto v = runPhp("$a = rand(1, 5);\n$b = mt_rand();\n$c = shuffle($xs);\n");
    ASSERT_EQ(count(v, "php-sec-weak-random"), 1);
    for (const auto& x : v) {
        if (x.ruleId == "php-sec-weak-random") {
            EXPECT_EQ(x.line, 2);
            EXPECT_NE(x.message.find("3 calls"), std::string::npos) << x.message;
        }
    }
}

TEST(PhpRules, WeakRandomIsSilentWhenASecureSourceIsUsed) {
    EXPECT_EQ(hits("$a = rand(1, 5);\n$t = bin2hex(random_bytes(16));\n", "php-sec-weak-random"), 0);
    EXPECT_EQ(hits("$a = mt_rand();\n$t = random_int(1, 9);\n", "php-sec-weak-random"), 0);
    EXPECT_EQ(hits("$o->rand();\n", "php-sec-weak-random"), 0);
}

TEST(PhpRules, InsecureTls) {
    EXPECT_EQ(hits("curl_setopt($ch, CURLOPT_SSL_VERIFYPEER, false);\n", "php-sec-insecure-tls"), 1);
    EXPECT_EQ(hits("curl_setopt($ch, CURLOPT_SSL_VERIFYHOST, 0);\n", "php-sec-insecure-tls"), 1);
    EXPECT_EQ(hits("curl_setopt_array($ch, [CURLOPT_SSL_VERIFYPEER => FALSE]);\n", "php-sec-insecure-tls"), 1);
    EXPECT_EQ(hits("$ctx = ['ssl' => ['verify_peer' => false, 'verify_peer_name' => false]];\n", "php-sec-insecure-tls"), 2);
    EXPECT_EQ(hits("$c = new Client(['verify' => false]);\n", "php-sec-insecure-tls"), 1);
}

TEST(PhpRules, TlsRuleSkipsEnabledChecks) {
    EXPECT_EQ(hits("curl_setopt($ch, CURLOPT_SSL_VERIFYPEER, true);\n", "php-sec-insecure-tls"), 0);
    EXPECT_EQ(hits("curl_setopt($ch, CURLOPT_SSL_VERIFYHOST, 2);\n", "php-sec-insecure-tls"), 0);
    EXPECT_EQ(hits("$c = new Client(['verify' => '/etc/ca.pem']);\n", "php-sec-insecure-tls"), 0);
    EXPECT_EQ(hits("$c = new Client(['verify' => 0]);\n", "php-sec-insecure-tls"), 0);
    EXPECT_EQ(hits("curl_setopt($ch, CURLOPT_URL, $u);\n", "php-sec-insecure-tls"), 0);
}

// ------------------------------------------------------------------------------ permissions

TEST(PhpRules, WorldWritablePermissions) {
    EXPECT_EQ(hits("chmod($f, 0777);\n", "php-sec-world-writable-perm"), 1);
    EXPECT_EQ(hits("mkdir($d, 0666, true);\n", "php-sec-world-writable-perm"), 1);
    EXPECT_EQ(hits("chmod($f, 0o777);\n", "php-sec-world-writable-perm"), 1);
    EXPECT_EQ(hits("chmod($f, 0644);\nmkdir($d, 0755);\nchmod($f, 0750);\n", "php-sec-world-writable-perm"), 0);
    EXPECT_EQ(hits("chmod($f, $mode);\nmkdir($d);\n", "php-sec-world-writable-perm"), 0);
    EXPECT_EQ(hits("$f->chmod(0777);\n", "php-sec-world-writable-perm"), 0);
}

// ------------------------------------------------------------------------------- correctness

TEST(PhpRules, EmptyCatchBlock) {
    EXPECT_EQ(hits("try { f(); } catch (\\Exception $e) {}\n", "php-empty-catch-block"), 1);
    EXPECT_EQ(hits("try { f(); } catch (A|B $e) {\n}\n", "php-empty-catch-block"), 1);
    EXPECT_EQ(hits("try { f(); } catch (\\Exception) { }\n", "php-empty-catch-block"), 1);
    EXPECT_EQ(hits("try { f(); } catch (\\Exception $e) { // ignore on purpose\n}\n", "php-empty-catch-block"), 0);
    EXPECT_EQ(hits("try { f(); } catch (\\Exception $e) { log($e); }\n", "php-empty-catch-block"), 0);
}

TEST(PhpRules, ErrorSuppressionIsReportedOncePerLine) {
    EXPECT_EQ(hits("$a = @file_get_contents($u);\n", "php-error-suppression"), 1);
    EXPECT_EQ(hits("$a = @$arr['k'];\n", "php-error-suppression"), 1) << "hides undefined-index notices";
    EXPECT_EQ(hits("$a = @1;\n", "php-error-suppression"), 0);
    EXPECT_EQ(hits("$a = @f(1) . @g(2);\n", "php-error-suppression"), 1);
    EXPECT_EQ(hits("@unlink($f);\n@rmdir($d);\n", "php-error-suppression"), 2);
    EXPECT_EQ(hits("$a = f($b);\n", "php-error-suppression"), 0);
}

// ------------------------------------------------------------------------------------ general

TEST(PhpRules, LongFunctionNeedsMoreThanAHundredLines) {
    const auto fn = [](int bodyLines) {
        std::string s = "function f() {\n";
        for (int i = 0; i < bodyLines; ++i) s += "    $a = 1;\n";
        return s + "}\n";
    };
    EXPECT_EQ(hits(fn(98), "php-long-function"), 0);   // 100 lines
    EXPECT_EQ(hits(fn(99), "php-long-function"), 1);   // 101 lines
}

TEST(PhpRules, DeepNestingIsMeasuredOnTheFile) {
    std::string deep = "function f() {\n";
    for (int i = 0; i < 6; ++i) deep += "if ($a) {\n";
    for (int i = 0; i < 6; ++i) deep += "}\n";
    deep += "}\n";
    EXPECT_EQ(hits(deep, "php-deep-nesting"), 1);     // depth 7
    EXPECT_EQ(hits("function f() { if ($a) { if ($b) { } } }\n", "php-deep-nesting"), 0);
}

TEST(PhpRules, TodoNeedsATicket) {
    EXPECT_EQ(hits("// TODO: later\n", "php-todo-without-ticket"), 1);
    EXPECT_EQ(hits("# FIXME this\n", "php-todo-without-ticket"), 1);
    EXPECT_EQ(hits("/* TODO fix */\n", "php-todo-without-ticket"), 1);
    EXPECT_EQ(hits("// TODO(#123): later\n", "php-todo-without-ticket"), 0);
    EXPECT_EQ(hits("// FIXME PROJ-45 later\n", "php-todo-without-ticket"), 0);
}

TEST(PhpRules, ComplexFunctionGateUsesTheSameCountAsTheParser) {
    // Limit is 10: a function starts at 1, so ten `if`s make 11 and trip it, nine make 10 and do not.
    const auto withIfs = [](int ifs) {
        std::string src = "function f($a) {\n";
        for (int i = 0; i < ifs; ++i) src += "    if ($a > " + std::to_string(i) + ") {\n    }\n";
        return src + "}\n";
    };
    EXPECT_EQ(hits(withIfs(9), "php-complex-function"), 0);
    EXPECT_EQ(hits(withIfs(10), "php-complex-function"), 1);
    EXPECT_EQ(hits("function g($a) {\n    if ($a > 0 && $a < 5 || $a == 9) {\n    }\n}\n", "php-complex-function"), 0);
}

TEST(PhpRules, ComplexFunctionGateCountsEveryPhpDecision) {
    std::string src = "function f($a) {\n";
    src += "    if ($a) {} elseif ($a) {}\n";                                  // 2
    src += "    switch ($a) { case 1: break; case 2: break; }\n";               // switch + 2 cases = 3 -> 5
    src += "    foreach ($a as $b) {}\n    while ($a) {}\n    for (;;) {}\n";   // 3 -> 8
    src += "    $x = $a ? 1 : 2;\n    $y = $a ?? 3;\n";                       // 2 -> 10
    src += "    $z = match($a) { 1 => 2, default => 3 };\n";                    // 1 -> 11, base 1 = 12
    src += "}\n";
    EXPECT_EQ(hits(src, "php-complex-function"), 1);
    // do { } while : the while is the loop, the do adds nothing.
    std::string loops = "function g($a) {\n";
    for (int i = 0; i < 9; ++i) loops += "    do { $a++; } while ($a < 3);\n";    // 9 -> base 1 = 10, not over the limit
    loops += "}\n";
    EXPECT_EQ(hits(loops, "php-complex-function"), 0);
}

TEST(PhpRules, NullableTypesDoNotCountAsBranchesInTheGate) {
    std::string src = "function f(?int $a, ?string $b, ?array $c, ?Foo $d): ?bool {\n";
    for (int i = 0; i < 9; ++i) src += "    if ($a > " + std::to_string(i) + ") {}\n";
    src += "}\n";
    EXPECT_EQ(hits(src, "php-complex-function"), 0);   // 10, not 15
}

TEST(PhpRules, PlaceholderGate) {
    EXPECT_EQ(hits("// rest of the code remains the same\nfunction g() {}\n", "php-unreviewed-placeholder"), 1);
    EXPECT_EQ(hits("# the rest of the list is sorted\nfunction g() {}\n", "php-unreviewed-placeholder"), 0);
}

TEST(PhpRules, EveryFindingCarriesPathLanguageAndSeverity) {
    auto v = runPhp("try { f(); } catch (\\Exception $e) {}\nmd5($a);\n// TODO: x\n", "src/a.php");
    ASSERT_FALSE(v.empty());
    for (const auto& x : v) {
        EXPECT_EQ(x.path, "src/a.php");
        EXPECT_EQ(x.language, "php");
        EXPECT_TRUE(x.severity == "info" || x.severity == "warning") << x.severity;
        EXPECT_EQ(x.ruleId.rfind("php-", 0), 0u) << x.ruleId;
        EXPECT_EQ(x.category == "security", x.ruleId.find("-sec-") != std::string::npos) << x.ruleId;
    }
}

TEST(PhpRules, CleanModernCodeProducesNoFindings) {
    const auto v = runPhp(
        "declare(strict_types=1);\n"
        "namespace App;\n"
        "use Psr\\Log\\LoggerInterface;\n"
        "final class Greeter\n{\n"
        "    public function __construct(private readonly LoggerInterface $log, private ?string $name = null) {}\n"
        "    public function greet(string $who): string\n    {\n"
        "        $this->log->info('greeting');\n"
        "        return 'Hello, ' . htmlspecialchars($who, ENT_QUOTES) . ($this->name ?? '');\n"
        "    }\n}\n");
    EXPECT_TRUE(v.empty()) << v.size() << " finding(s), first: " << (v.empty() ? "" : v[0].ruleId);
}
