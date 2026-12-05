#pragma once

#include "LexerUtils.h"
#include "Token.h"

#include <string>
#include <vector>

namespace cma {

// Tokenizer for Go source (V3 plan, Phase 5 item 12).
//
// Token conventions, chosen so the shared rule code (SlopRules' decisionPoints(), SecrectRules)
// and the other front-ends' habits keep working:
//
//   * Keywords: exactly the 25 reserved words of the Go spec. Predeclared names (nil, true, false,
//     iota, int, string, error, any, len, make ...) are plain IDENTIFIER tokens, as in the spec.
//   * Strings: "..." (escapes, ends at a newline if unterminated) and `...` (raw, may span lines,
//     no escapes) are both STRING_LITERAL; the token value keeps the delimiters. A rune literal
//     'x' is a CHAR_LITERAL.
//   * Operators are single characters, like the other front-ends, so "&&" and "||" arrive as two
//     consecutive '&' / '|' OPERATOR tokens (SlopRules relies on that). Only the operators the Go
//     parser has to recognise as a unit are kept whole: ":=", "++", "--", "<-", "...".
//   * Automatic semicolons (Go spec, "Semicolons"): when a line's last token is an identifier, a
//     literal, one of break/continue/fallthrough/return, "++", "--", or a closing ')' ']' '}',
//     a SEMICOLON token (value ";") is inserted at the line end. A line comment, or a block
//     comment that contains a newline, counts as a line end; so does end of file. The inserted
//     SEMICOLON comes before the comment token and before the NEWLINE token. Explicit semicolons
//     are ordinary SEMICOLON tokens. The two are not distinguished.
//   * NEWLINE tokens are still emitted for every '\n' outside strings and comments, as in the
//     other lexers, because the parsers classify lines from them.
//   * Bytes >= 0x80 count as identifier characters (Go identifiers may hold any Unicode letter),
//     and a UTF-8 byte order mark at the start of the file is skipped.
class GoLexer {
public:
    explicit GoLexer(const std::string& source);
    [[nodiscard]] std::vector<Token> tokenize();

private:
    Token lexIdentifierOrKeyword();
    Token lexNumber();
    Token lexInterpretedString();
    Token lexRawString();
    Token lexRuneLiteral();
    Token lexLineComment();
    Token lexBlockComment();
    Token lexSymbol();

    char cur()                  const noexcept { return m_stream.cur(); }
    char peekAt(int offset = 1) const noexcept { return m_stream.peekAt(offset); }
    char advance()                noexcept     { return m_stream.advance(); }
    bool atEnd()                const noexcept { return m_stream.atEnd(); }

    [[nodiscard]] static bool isIdentChar(char c) noexcept;
    [[nodiscard]] static bool isIdentStart(char c) noexcept;

    CharStream m_stream;
};

} // namespace cma
