#pragma once

#include "BraceBlockAnalyzer.h"
#include "ParseResult.h"
#include "PhpSyntax.h"
#include "lexer/Token.h"

#include <cstddef>
#include <string>
#include <unordered_map>
#include <unordered_set>
#include <vector>

namespace cma {

// Structural analyzer for PHP (V3 plan, Phase 5 item 13). Takes PhpLexer's tokens and fills the
// same FileMetrics contract as every other parser.
//
// What it recognises:
//   * Functions, found from the `function` keyword:
//       - declarations `function name(...) { }`;
//       - methods, named "Class::name" (class, interface, trait and enum bodies), so two `save`
//         methods on different classes stay distinct;
//       - closures `function (...) use (...) { }`, named after the `$var =` they are assigned to,
//         else "<anonymous>".
//     An abstract or interface method (it ends in ';') is not a function. Arrow functions
//     (`fn($x) => ...`) are not functions either: they have no body of their own, and their
//     branches count towards the function around them.
//   * Types: `class`, `abstract class`, `final class`, `interface` and `trait` are CLASS, `enum`
//     is ENUM. An anonymous class (`new class { }`) is not recorded, but its methods are still
//     found. Namespaces go to FileMetrics::namespaces (not to classes).
//   * Imports (includeTargets), one per name:
//       - `use A\B;`, `use A\B as C;`, `use A\{B, C\D};`, `use function A\f;`, `use const A\X;`
//         give the fully qualified name without a leading backslash;
//       - `require`, `require_once`, `include` and `include_once` with a path built only from
//         string literals (and __DIR__, __FILE__, dirname(), constants) give that path, without a
//         leading '/'. An include that builds its path from a variable names no file and is not
//         recorded.
//     A closure's `use ($x)` and a trait `use T;` inside a class body are not imports.
//   * Variables: distinct `$name` targets of a plain `=` assignment in each function (and in the
//     file body), without `$this`. Parameters, properties and constants are not counted.
//   * Complexity (shared with SlopRules::decisionPoints, which counts the same tokens): +1 for
//     if, elseif, for, foreach, while, switch, each case, match, catch, and, or, xor, each && or
//     ||, each ternary '?' and each ??. A `do` adds nothing: its closing `while` is the loop.
//     The arms of a `match` are not counted, only the match.
//   * Nesting is the deepest brace depth, as in the other brace-language parsers. The alternative
//     syntax (`if (...): ... endif;`) has no braces, so templates written in it read as flat.
class PhpParser {
public:
    explicit PhpParser(const std::vector<Token>& tokens, int totalLines);

    [[nodiscard]] FileMetrics analyze();

private:
    struct PendingFunction {
        FunctionInfo                   info;
        int                            bodyBraceDepth = 0;
        std::unordered_set<std::string> variables;
    };
    struct OpenClass {
        std::string name;   // empty for an anonymous class
        int         bodyDepth = 0;
    };

    void classifyLines();
    void walkTokens();
    void handleKeyword(std::size_t idx);

    void tryBeginFunction(std::size_t funcIdx);
    void handleTypeDecl(std::size_t kwIdx);
    void handleNamespace(std::size_t kwIdx);
    void handleUse(std::size_t kwIdx);
    void handleInclude(std::size_t kwIdx);
    void handleAssignment(std::size_t eqIdx);

    [[nodiscard]] std::size_t findClassBody(std::size_t fromIdx) const;
    [[nodiscard]] std::string closureName(std::size_t funcIdx) const;
    [[nodiscard]] int countTodos(const std::string& commentText) const;
    void addImport(std::string name);

    const std::vector<Token>& m_tokens;
    int                        m_totalLines;
    FileMetrics                m_result;

    BraceBlockAnalyzer             m_braceAnalyzer;
    std::vector<PendingFunction>   m_fnStack;
    std::vector<OpenClass>         m_classStack;
    // Body '{' index -> class name, filled when the class keyword is seen.
    std::unordered_map<std::size_t, std::string> m_classBodies;
    std::unordered_set<std::string> m_fileVariables;

    enum class LineType { BLANK, COMMENT, CODE };
    std::vector<LineType> m_lineTypes;
};

} // namespace cma
