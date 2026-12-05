#pragma once

#include "BraceBlockAnalyzer.h"
#include "ParseResult.h"
#include "lexer/Token.h"

#include <cstddef>
#include <string>
#include <unordered_set>
#include <vector>

namespace cma {

// Structural analyzer for Go (V3 plan, Phase 5 item 12). Takes GoLexer's tokens (automatic
// semicolons already inserted) and fills the same FileMetrics contract as every other parser.
//
// What it recognises:
//   * Functions, found from the `func` keyword, not from "identifier followed by '('":
//       - declarations: `func Name(...) ... {`, generic `func Name[T any](...)`;
//       - methods: `func (r *T) Name(...) {` are named "T.Name" (receiver type, pointer and type
//         arguments stripped), so two Close methods on different types stay distinct;
//       - function literals: named after the `name :=`, `name =` or `Field:` they are bound to, else
//         "<anonymous>" (JavaScript and C# do the same for lambdas).
//     A function type (`type H func(int) error`, a `func` parameter, `[]func(){...}`) and a
//     declaration with no body are not functions. A function that returns a function type
//     (`func mk() func() int {`) is one function, not two.
//   * Types: `type Name struct` is STRUCT, `type Name interface` is CLASS (as Java treats
//     interfaces), including grouped `type ( ... )` blocks, generics and `=` aliases. Other type
//     declarations (`type ID int`, function types) are not recorded.
//   * Imports: every import spec is one includeTargets entry holding the path without its quotes,
//     whatever its alias (`_`, `.`, a name) and whether it sits in an `import ( ... )` group.
//   * Variables: names introduced by `:=` and `var` (single or grouped), without `_`. Parameters,
//     struct fields and `const` are not counted.
//   * Complexity (shared with SlopRules::decisionPoints, which counts the same tokens): +1 for
//     for, if, switch, each case, and each && or ||. `select` itself is not counted, its cases are.
//     This is not gocyclo's rule (it skips switch), but keeps the parser and the slop gate equal.
//   * Nesting is the deepest brace depth, as in the other brace-language parsers.
class GoParser {
public:
    explicit GoParser(const std::vector<Token>& tokens, int totalLines);

    [[nodiscard]] FileMetrics analyze();

private:
    struct PendingFunction {
        FunctionInfo info;
        int          bodyBraceDepth = 0;
    };

    void classifyLines();
    void walkTokens();
    void handleKeyword(std::size_t idx);

    void tryBeginFunction(std::size_t funcIdx);
    void handleImport(std::size_t kwIdx);
    void handleTypeDecl(std::size_t kwIdx);
    void tryRecordType(std::size_t nameIdx);
    void handleVarDecl(std::size_t kwIdx);
    void handleShortVarDecl(std::size_t opIdx);

    // Index of the matching closer for the '(' '[' or '{' at openIdx, or m_tokens.size().
    [[nodiscard]] std::size_t matchClose(std::size_t openIdx) const;
    // From just after a parameter list: index of the body '{', or m_tokens.size() when what
    // follows is not a function body (a function type, or a declaration without one).
    [[nodiscard]] std::size_t findBody(std::size_t afterParams) const;
    // First token of each entry in a `( ... )` group, entries separated by ';'.
    [[nodiscard]] std::vector<std::size_t> groupEntryStarts(std::size_t openParenIdx) const;
    // Identifiers in `a, b, c` starting at startIdx, without `_`.
    [[nodiscard]] int countNameList(std::size_t startIdx) const;
    [[nodiscard]] std::string receiverTypeName(std::size_t openIdx, std::size_t closeIdx) const;
    [[nodiscard]] std::string anonymousName(std::size_t funcIdx) const;

    [[nodiscard]] int countTodos(const std::string& commentText) const;

    const std::vector<Token>& m_tokens;
    int                        m_totalLines;
    FileMetrics                m_result;

    BraceBlockAnalyzer            m_braceAnalyzer;
    std::vector<PendingFunction>  m_fnStack;
    // Body '{' tokens already owned by a function, so a `func` type in a result list
    // (`func mk() func() int {`) does not claim the outer function's body a second time.
    std::unordered_set<std::size_t> m_claimedBodies;

    enum class LineType { BLANK, COMMENT, CODE };
    std::vector<LineType> m_lineTypes;
};

} // namespace cma
