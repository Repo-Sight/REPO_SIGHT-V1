#pragma once

#include "lexer/Token.h"
#include "parser/ParseResult.h"
#include "metrics/ViolationReport.h"

#include <string>
#include <vector>

namespace cma {

// PHP rule catalog (V3 plan, Phase 5 item 13). Operates on PhpLexer's token stream and the
// FileMetrics PhpParser computed, like every other catalog; token-based, no data-flow, so each
// security rule matches a call or literal shape, not tainted input. The language-independent
// slop gates (php-complex-function, php-unreviewed-placeholder) and provider-token scrubbing
// (php-sec-secret-token) are added by RuleDispatch.h.
//
// Security (category "security"):
//   php-sec-hardcoded-secret      $password = "literal", 'password' => "literal", define('X_PASSWORD',
//                                 "literal"), const X_PASSWORD = "literal", ->password = "literal"
//                                 where the name looks like a credential; literals with spaces are prose
//   php-sec-command-exec          exec / shell_exec / system / passthru / popen / proc_open /
//                                 pcntl_exec with a first argument that holds a variable or an
//                                 interpolated string (and no escapeshellarg / escapeshellcmd), and
//                                 `backtick` commands with an interpolated variable
//   php-sec-eval                  eval(...) and create_function(...)
//   php-sec-sql-string-concat     query / exec / prepare / get_results ... and mysqli_query / pg_query
//                                 whose SQL is joined with "." to a variable or has a variable inside
//                                 the double-quoted string
//   php-sec-unserialize           unserialize() of anything but a literal, with no allowed_classes
//   php-sec-file-inclusion        include / require (_once) whose path holds a variable
//   php-sec-weak-hash             md5 / sha1 (and their _file forms) and hash('md5' | 'sha1', ...)
//   php-sec-weak-random           rand / mt_rand / shuffle / uniqid ... in a file that never calls
//                                 random_int, random_bytes or openssl_random_pseudo_bytes; one
//                                 finding per file, at the first call, with the call count
//   php-sec-insecure-tls          CURLOPT_SSL_VERIFYPEER / VERIFYHOST set to false or 0, and
//                                 'verify_peer', 'verify_peer_name' or Guzzle's 'verify' set to false
//   php-sec-world-writable-perm   chmod / mkdir with a literal mode whose "other" write bit is set
//   php-sec-xss-echo              echo / print / <?= of $_GET, $_POST, $_REQUEST or $_COOKIE with no
//                                 escaping or cast in the same statement
// Correctness:
//   php-empty-catch-block         `catch (...) { }` with nothing inside, not even a comment
//   php-error-suppression         the @ operator in front of an expression (one finding per line)
// General:
//   php-long-function             functions[].lineCount() > 100
//   php-deep-nesting              file-level maxNestingDepth > 6
//   php-todo-without-ticket       TODO/FIXME with no #123 or PROJ-123 reference
[[nodiscard]] std::vector<Violation> checkPhpRules(
    const std::string& path, const std::vector<Token>& tokens, const FileMetrics& fm);

} // namespace cma
