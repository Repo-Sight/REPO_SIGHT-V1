#pragma once

#include "LexerUtils.h"
#include "Token.h"

#include <string>
#include <vector>

namespace cma {

// Tokenizer for PHP source (V3 plan, Phase 5 item 13).
//
// A PHP file is HTML with PHP islands, so the lexer has two modes. Outside `<?php ... ?>` (or
// `<?= ... ?>`) text is inline HTML; inside it is PHP.
//
// Token conventions, chosen so the shared rule code (SlopRules' decisionPoints(), SecrectRules)
// and the other front-ends' habits keep working:
//
//   * Inline HTML: one PREPROCESSOR token per run of text (value = the text, may span lines). A
//     run of only whitespace emits NEWLINE tokens and nothing else. The tags themselves are
//     PREPROCESSOR tokens ("<?php", "<?=", "?>"). `<?=` is followed by a KEYWORD "echo", and `?>`
//     by a SEMICOLON, because PHP treats both that way. Short tags (`<?`) are not recognised.
//   * Variables: `$name` is one IDENTIFIER whose value keeps the '$'. A bare '$' (`$$name`,
//     `${expr}`) is PUNCTUATION.
//   * Names: `Foo\Bar`, `\Foo\Bar` and `namespace\Foo` are one IDENTIFIER each, backslashes
//     included. A backslash that does not start a name part (`use Foo\{A, B}`) is PUNCTUATION.
//   * Keywords: the reserved words of the PHP manual, matched case-insensitively and stored in
//     lower case. `true`, `false`, `null`, `self`, `parent`, `exit`, `die` and `eval` are plain
//     IDENTIFIER tokens (the last three behave like calls, which is how the rules read them).
//     `enum` is a keyword only when a name follows. A word right after `->`, `?->` or `::` is
//     always an IDENTIFIER (`$a->list`, `Foo::class`), and so is a method name after `function`.
//   * Strings: '...', "..." and `...` are STRING_LITERAL and keep their delimiters; heredoc and
//     nowdoc (`<<<EOT ... EOT`) are one STRING_LITERAL too. "{$a["k"]}" nests quotes inside the
//     braces and is still one token. Strings may span lines.
//   * Comments: `//`, `#` and `/* */`. A line comment stops at the newline or before `?>`.
//     `#[` is the attribute opener, an OPEN_BRACKET whose value is "#[".
//   * Operators are single characters, like the other front-ends, so "&&", "||" and "??" arrive
//     as two consecutive OPERATOR tokens. Kept whole: "->", "?->", "::", "=>", "...", "++", "--".
//   * '?' is an OPERATOR (ternary, `?:`, and the halves of `??`) except as the nullable-type
//     marker (`?int`, `: ?Foo`, `private ?string $x`), which is PUNCTUATION so it never counts
//     as a branch.
//   * Bytes >= 0x80 count as identifier characters; a UTF-8 byte order mark is skipped.
class PhpLexer {
public:
    explicit PhpLexer(const std::string& source);
    [[nodiscard]] std::vector<Token> tokenize();

private:
    // Inline HTML up to (not including) the next open tag. Returns false at end of input.
    void lexInlineHtml(std::vector<Token>& out);
    bool atOpenTag() const noexcept;

    Token lexVariableOrDollar();
    Token lexName();
    Token lexNumber();
    Token lexSingleQuoted();
    Token lexDoubleQuoted(char quote);
    bool  atHeredoc() const noexcept;
    Token lexHeredoc();
    Token lexLineComment();
    Token lexBlockComment();
    Token lexSymbol(bool nullableType);

    // Consumes a "{$ ... }" interpolation inside a double-quoted string, nested strings included.
    void consumeInterpolation(std::string& out, int depth);

    char cur()                  const noexcept { return m_stream.cur(); }
    char peekAt(int offset = 1) const noexcept { return m_stream.peekAt(offset); }
    char advance()                noexcept     { return m_stream.advance(); }
    bool atEnd()                const noexcept { return m_stream.atEnd(); }

    [[nodiscard]] static bool isIdentChar(char c) noexcept;
    [[nodiscard]] static bool isIdentStart(char c) noexcept;

    CharStream m_stream;
};

} // namespace cma
