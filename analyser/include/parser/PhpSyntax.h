#pragma once

#include "lexer/Token.h"

#include <cstddef>
#include <vector>

namespace cma::php {

// Token-index helpers over PhpLexer output, shared by PhpParser (metrics) and PhpRules (findings)
// so both agree on where a function body is. Everything works on indices into the token vector
// and returns tokens.size() (or kNone) when nothing fits; none of it throws.

inline constexpr std::size_t kNone = static_cast<std::size_t>(-1);

inline bool isComment(const Token& t) noexcept {
    return t.type == TokenType::LINE_COMMENT || t.type == TokenType::BLOCK_COMMENT;
}

inline bool isSignificant(const Token& t) noexcept {
    return t.type != TokenType::NEWLINE && !isComment(t);
}

inline bool isOp(const Token& t, const char* v) noexcept {
    return t.type == TokenType::OPERATOR && t.value == v;
}

inline bool isComma(const Token& t) noexcept {
    return t.type == TokenType::PUNCTUATION && t.value == ",";
}

inline bool isKeyword(const Token& t, const char* v) noexcept {
    return t.type == TokenType::KEYWORD && t.value == v;
}

// `$name` (the lexer keeps the '$' in the value).
inline bool isVariable(const Token& t) noexcept {
    return t.type == TokenType::IDENTIFIER && t.value.size() > 1 && t.value[0] == '$';
}

inline std::size_t prevSig(const std::vector<Token>& t, std::size_t i) {
    while (i > 0) {
        --i;
        if (isSignificant(t[i])) return i;
    }
    return kNone;
}

inline std::size_t nextSig(const std::vector<Token>& t, std::size_t i) {
    for (++i; i < t.size(); ++i) {
        if (isSignificant(t[i])) return i;
    }
    return kNone;
}

// Index of the closer matching the '(' '[' or '{' at openIdx, or tokens.size().
inline std::size_t matchClose(const std::vector<Token>& t, std::size_t openIdx) {
    const std::size_t n = t.size();
    if (openIdx >= n) return n;

    const TokenType open = t[openIdx].type;
    TokenType close;
    if      (open == TokenType::OPEN_PAREN)   close = TokenType::CLOSE_PAREN;
    else if (open == TokenType::OPEN_BRACKET) close = TokenType::CLOSE_BRACKET;
    else if (open == TokenType::OPEN_BRACE)   close = TokenType::CLOSE_BRACE;
    else return n;

    int depth = 1;
    for (std::size_t i = openIdx + 1; i < n; ++i) {
        if (t[i].type == open)  ++depth;
        if (t[i].type == close) { if (--depth == 0) return i; }
        if (t[i].type == TokenType::END_OF_FILE) break;
    }
    return n;
}

// From just after a parameter list (and any `use (...)` of a closure): the index of the body '{',
// or tokens.size() when what follows is not a body (an abstract or interface method ends in ';').
// A return type sits in between: `: ?int`, `: A|B`, `: static`, `: (A&B)|null`.
inline std::size_t findBody(const std::vector<Token>& t, std::size_t i) {
    const std::size_t n = t.size();
    while (i < n) {
        const Token& tok = t[i];
        switch (tok.type) {
            case TokenType::NEWLINE:
            case TokenType::LINE_COMMENT:
            case TokenType::BLOCK_COMMENT:
            case TokenType::IDENTIFIER:
                ++i;
                break;

            case TokenType::OPEN_BRACE:
                return i;

            case TokenType::OPEN_PAREN: {   // `use (...)` or a DNF type `(A&B)|null`
                const std::size_t close = matchClose(t, i);
                if (close >= n) return n;
                i = close + 1;
                break;
            }

            case TokenType::KEYWORD:
                // use, static, array, callable ... all can appear in a closure header or a type.
                ++i;
                break;

            case TokenType::PUNCTUATION:    // the nullable '?'
                if (tok.value == "?") { ++i; break; }
                return n;

            case TokenType::OPERATOR:       // ':' '|' '&'
                if (tok.value == ":" || tok.value == "|" || tok.value == "&") { ++i; break; }
                return n;

            default:
                return n;                   // ';' ',' ')' '}' '=' ... : no body
        }
    }
    return n;
}

// The parts of a `function` header that PhpParser and PhpRules both need.
struct FuncHead {
    std::size_t nameIdx    = kNone;  // identifier after `function` (and an optional '&'); kNone for a closure
    std::size_t paramsOpen = kNone;
    std::size_t body       = kNone;  // the body '{'
};

// True when the `function` keyword at funcIdx starts a declaration, method or closure that has a
// body. An abstract or interface method (no body) and `use function ...` are not.
inline bool parseFuncHead(const std::vector<Token>& t, std::size_t funcIdx, FuncHead& head) {
    const std::size_t n = t.size();
    if (funcIdx >= n) return false;

    std::size_t j = nextSig(t, funcIdx);
    if (j == kNone) return false;
    if (isOp(t[j], "&")) {                       // function &name(...)
        j = nextSig(t, j);
        if (j == kNone) return false;
    }

    FuncHead h;
    if (t[j].type == TokenType::IDENTIFIER) {
        h.nameIdx = j;
        j = nextSig(t, j);
        if (j == kNone) return false;
    }
    if (t[j].type != TokenType::OPEN_PAREN) return false;
    h.paramsOpen = j;

    const std::size_t paramsClose = matchClose(t, h.paramsOpen);
    if (paramsClose >= n) return false;

    h.body = findBody(t, paramsClose + 1);
    if (h.body >= n) return false;

    head = h;
    return true;
}

} // namespace cma::php
