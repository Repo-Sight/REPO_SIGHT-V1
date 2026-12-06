#pragma once

#include "lexer/Token.h"

#include <cstddef>
#include <vector>

namespace cma::go {

// Token-index helpers over GoLexer output, shared by GoParser (metrics) and GoRules (findings) so
// both agree on where a function body is. Everything works on indices into the token vector and
// returns tokens.size() (or kNone) when nothing fits; none of it throws.

inline constexpr std::size_t kNone = static_cast<std::size_t>(-1);

inline bool isComment(const Token& t) noexcept {
    return t.type == TokenType::LINE_COMMENT || t.type == TokenType::BLOCK_COMMENT;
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

// From just after a parameter list: the index of the body '{', or tokens.size() when what follows
// is not a function body (a function type, or a declaration without one).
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

            case TokenType::OPEN_PAREN:      // result list `(int, error)`
            case TokenType::OPEN_BRACKET: {  // `[]T`, `[N]T`, `map[K]V`
                const std::size_t close = matchClose(t, i);
                if (close >= n) return n;
                i = close + 1;
                break;
            }

            case TokenType::KEYWORD:
                if (tok.value == "interface" || tok.value == "struct") {
                    // `interface{}` / `struct{...}` as a result type: its braces are not the body.
                    ++i;
                    while (i < n && isComment(t[i])) ++i;
                    if (i < n && t[i].type == TokenType::OPEN_BRACE) {
                        const std::size_t close = matchClose(t, i);
                        if (close >= n) return n;
                        i = close + 1;
                    }
                    break;
                }
                if (tok.value == "func" || tok.value == "chan" || tok.value == "map") {
                    ++i;
                    break;
                }
                return n;

            case TokenType::OPERATOR:
                if (tok.value == "." || tok.value == "*" || tok.value == "<-" || tok.value == "~") {
                    ++i;
                    break;
                }
                return n;

            default:
                return n;  // ';' ',' ')' '}' '=' ... : nothing that can be part of a result type
        }
    }
    return n;
}

// The parts of a `func` header that GoParser and GoRules both need.
struct FuncHead {
    std::size_t nameIdx    = kNone;  // identifier after `func` or the receiver; kNone for a literal
    std::size_t recvOpen   = kNone;  // '(' and ')' of a method receiver; kNone for a plain function
    std::size_t recvClose  = kNone;
    std::size_t paramsOpen = kNone;
    std::size_t body       = kNone;  // the body '{'
};

// True when the `func` keyword at funcIdx starts a declaration or literal that has a body.
// A function type (`type H func()`, a `func` parameter, `[]func(){...}`) and a declaration with
// no body are not; nor is the `func` type in a result list (`func mk() func() int {`) the outer
// function's body a second time, which the caller sees as a body index it already owns.
inline bool parseFuncHead(const std::vector<Token>& t, std::size_t funcIdx, FuncHead& head) {
    const std::size_t n = t.size();
    if (funcIdx >= n) return false;

    // `[]func(){...}` and `map[K]func(){...}`: a function type in a composite literal, whose '{'
    // opens the literal, not a body.
    if (funcIdx > 0 && t[funcIdx - 1].type == TokenType::CLOSE_BRACKET) return false;

    const std::size_t j = funcIdx + 1;
    if (j >= n) return false;

    FuncHead h;
    if (t[j].type == TokenType::IDENTIFIER) {
        // func Name(...)  or  func Name[T any](...)
        h.nameIdx    = j;
        h.paramsOpen = j + 1;
        if (h.paramsOpen < n && t[h.paramsOpen].type == TokenType::OPEN_BRACKET) {
            const std::size_t close = matchClose(t, h.paramsOpen);
            if (close >= n) return false;
            h.paramsOpen = close + 1;
        }
    } else if (t[j].type == TokenType::OPEN_PAREN) {
        const std::size_t close = matchClose(t, j);
        if (close >= n) return false;
        if (close + 2 < n &&
            t[close + 1].type == TokenType::IDENTIFIER &&
            t[close + 2].type == TokenType::OPEN_PAREN) {
            // func (r T) Name(...)
            h.recvOpen   = j;
            h.recvClose  = close;
            h.nameIdx    = close + 1;
            h.paramsOpen = close + 2;
        } else {
            // func(...) ...  a literal (or a function type, which findBody() rejects)
            h.paramsOpen = j;
        }
    } else {
        return false;
    }

    if (h.paramsOpen >= n || t[h.paramsOpen].type != TokenType::OPEN_PAREN) return false;
    const std::size_t paramsClose = matchClose(t, h.paramsOpen);
    if (paramsClose >= n) return false;

    h.body = findBody(t, paramsClose + 1);
    if (h.body >= n) return false;

    head = h;
    return true;
}

} // namespace cma::go
