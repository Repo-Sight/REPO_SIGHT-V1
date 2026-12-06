#pragma once

#include "lexer/Token.h"
#include "parser/ParseResult.h"
#include "metrics/ViolationReport.h"

#include <string>
#include <vector>

namespace cma {

// Go rule catalog (V3 plan, Phase 5 item 12). Operates on GoLexer's token stream and the
// FileMetrics GoParser computed, like every other catalog; token-based, no data-flow, so each
// security rule matches a call or literal shape, not tainted input. The language-independent
// slop gates (go-complex-function, go-unreviewed-placeholder) and provider-token scrubbing
// (go-sec-secret-token) are added by RuleDispatch.h.
//
// Security (category "security"):
//   go-sec-hardcoded-secret      NAME = "literal" / NAME := "literal" / Field: "literal" where NAME
//                                looks like a credential; literals with spaces are prose, skipped
//   go-sec-command-exec          exec.Command / exec.CommandContext whose program is not a string
//                                literal, or that runs a shell (sh, bash, cmd, powershell ...)
//                                with an argument that is not a constant
//   go-sec-sql-string-concat     database/sql-style Query / QueryRow / Exec / Prepare (+Context,
//                                sqlx variants) whose SQL is built with "..." + x or fmt.Sprintf
//                                and %s / %v
//   go-sec-weak-hash             md5.New/Sum and sha1.New/Sum (file imports crypto/md5 or sha1)
//   go-sec-weak-random           math/rand (or v2) calls in a file that does not import crypto/rand;
//                                one finding per file, at the first call, with the call count
//   go-sec-insecure-tls          InsecureSkipVerify set to true
//   go-sec-world-writable-perm   os.WriteFile / OpenFile / Mkdir / MkdirAll / Chmod (and
//                                ioutil.WriteFile) with a literal mode whose "other" write bit is set
//   go-sec-http-serve-no-timeout http.ListenAndServe / ListenAndServeTLS / Serve / ServeTLS, which
//                                use a server with no read or write timeouts
// Correctness:
//   go-empty-error-branch        `if err != nil { }` with nothing inside, not even a comment
//   go-defer-in-loop             defer directly in a loop body (not inside a nested function
//                                literal): it runs when the function returns, not per iteration
// General:
//   go-long-function             functions[].lineCount() > 100
//   go-deep-nesting              file-level maxNestingDepth > 6
//   go-todo-without-ticket       TODO/FIXME with no #123 or PROJ-123 reference
[[nodiscard]] std::vector<Violation> checkGoRules(
    const std::string& path, const std::vector<Token>& tokens, const FileMetrics& fm);

} // namespace cma
