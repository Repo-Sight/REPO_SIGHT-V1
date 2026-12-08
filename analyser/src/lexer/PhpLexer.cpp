// analyser/src/lexer/PhpLexer.cpp
#include "lexer/PhpLexer.h"

#include <cctype>
#include <unordered_set>

namespace cma {

namespace {

// Reserved words of the PHP manual, lower case. Magic constants (__FILE__) and the type names
// (int, string, iterable ...) are not reserved, so they stay identifiers.
const std::unordered_set<std::string> kKeywords = {
    "abstract", "and", "array", "as", "break", "callable", "case", "catch", "class", "clone",
    "const", "continue", "declare", "default", "do", "echo", "else", "elseif", "empty",
    "enddeclare", "endfor", "endforeach", "endif", "endswitch", "endwhile", "extends", "final",
    "finally", "fn", "for", "foreach", "function", "global", "goto", "if", "implements", "include",
    "include_once", "instanceof", "insteadof", "interface", "isset", "list", "match", "namespace",
    "new", "or", "print", "private", "protected", "public", "readonly", "require", "require_once",
    "return", "static", "switch", "throw", "trait", "try", "unset", "use", "var", "while", "xor",
    "yield"
};

// Modifiers that can sit in front of a nullable property or constant type: `private ?string $x`.
bool isModifier(const std::string& v) noexcept {
    return v == "public" || v == "private" || v == "protected" || v == "static" || v == "var" ||
           v == "readonly" || v == "final" || v == "abstract" || v == "const";
}

std::string lowered(const std::string& s) {
    std::string out;
    out.reserve(s.size());
    for (char c : s) out += static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
    return out;
}

bool isBlank(const std::string& s) {
    for (char c : s) {
        if (!std::isspace(static_cast<unsigned char>(c))) return false;
    }
    return true;
}

} // namespace

PhpLexer::PhpLexer(const std::string& source) : m_stream(source) {}

bool PhpLexer::isIdentStart(char c) noexcept {
    return std::isalpha(static_cast<unsigned char>(c)) || c == '_' ||
           static_cast<unsigned char>(c) >= 0x80;
}

bool PhpLexer::isIdentChar(char c) noexcept {
    return std::isalnum(static_cast<unsigned char>(c)) || c == '_' ||
           static_cast<unsigned char>(c) >= 0x80;
}

bool PhpLexer::atOpenTag() const noexcept {
    if (cur() != '<' || peekAt(1) != '?') return false;
    if (peekAt(2) == '=') return true;
    const char p = static_cast<char>(std::tolower(static_cast<unsigned char>(peekAt(2))));
    const char h = static_cast<char>(std::tolower(static_cast<unsigned char>(peekAt(3))));
    const char p2 = static_cast<char>(std::tolower(static_cast<unsigned char>(peekAt(4))));
    if (p != 'p' || h != 'h' || p2 != 'p') return false;
    const char after = peekAt(5);
    return after == '\0' || std::isspace(static_cast<unsigned char>(after));
}

void PhpLexer::lexInlineHtml(std::vector<Token>& out) {
    const int sl = m_stream.line(), sc = m_stream.col();
    std::string text;
    while (!atEnd() && !atOpenTag()) text += advance();
    if (text.empty()) return;
    if (isBlank(text)) {
        int line = sl;
        for (char c : text) {
            if (c == '\n') out.push_back({TokenType::NEWLINE, "\n", line++, 1});
        }
        return;
    }
    out.push_back({TokenType::PREPROCESSOR, std::move(text), sl, sc});
}

std::vector<Token> PhpLexer::tokenize() {
    std::vector<Token> tokens;
    tokens.reserve(m_stream.size() / 4);

    if (cur() == '\xEF' && peekAt(1) == '\xBB' && peekAt(2) == '\xBF') {
        advance(); advance(); advance();
    }

    // Index of the last significant token (not a comment, not a NEWLINE), or -1.
    long lastSig = -1;
    // Set after the `function` keyword (and an optional '&'): the next word is a name, even when
    // it is a reserved word (`public function list()`).
    bool functionName = false;

    const auto push = [&](Token t) {
        const bool wasFunction = (t.type == TokenType::KEYWORD && t.value == "function");
        const bool isAmp = (t.type == TokenType::OPERATOR && t.value == "&");
        if (!(functionName && isAmp)) functionName = wasFunction;
        tokens.push_back(std::move(t));
        lastSig = static_cast<long>(tokens.size()) - 1;
    };

    // Does a '?' here introduce a nullable type? (see PhpLexer.h)
    const auto nullableTypeHere = [&]() {
        if (!isIdentStart(peekAt(1)) && peekAt(1) != '\\') return false;
        if (lastSig < 0) return false;
        const Token& p = tokens[static_cast<std::size_t>(lastSig)];
        if (p.type == TokenType::OPEN_PAREN) return true;
        if (p.type == TokenType::PUNCTUATION && p.value == ",") return true;
        if (p.type == TokenType::OPERATOR && p.value == ":") return true;
        if (p.type == TokenType::KEYWORD && isModifier(p.value)) return true;
        return false;
    };

    bool html = true;  // a file starts as inline HTML
    while (!atEnd()) {
        if (html) {
            lexInlineHtml(tokens);
            if (atEnd()) break;
            // At an open tag.
            const int sl = m_stream.line(), sc = m_stream.col();
            if (peekAt(2) == '=') {
                advance(); advance(); advance();
                tokens.push_back({TokenType::PREPROCESSOR, "<?=", sl, sc});
                tokens.push_back({TokenType::KEYWORD, "echo", sl, sc});
                lastSig = static_cast<long>(tokens.size()) - 1;
            } else {
                for (int k = 0; k < 5; ++k) advance();  // "<?php"
                tokens.push_back({TokenType::PREPROCESSOR, "<?php", sl, sc});
                lastSig = static_cast<long>(tokens.size()) - 1;
            }
            functionName = false;
            html = false;
            continue;
        }

        const char c = cur();

        if (c == '\n') {
            tokens.push_back({TokenType::NEWLINE, "\n", m_stream.line(), m_stream.col()});
            advance();
            continue;
        }
        if (std::isspace(static_cast<unsigned char>(c))) {
            advance();
            continue;
        }
        if (c == '?' && peekAt() == '>') {
            const int sl = m_stream.line(), sc = m_stream.col();
            advance(); advance();
            tokens.push_back({TokenType::PREPROCESSOR, "?>", sl, sc});
            tokens.push_back({TokenType::SEMICOLON, ";", sl, sc});
            lastSig = static_cast<long>(tokens.size()) - 1;
            functionName = false;
            // PHP swallows a single newline right after the closing tag.
            if (cur() == '\r' && peekAt() == '\n') advance();
            if (cur() == '\n') {
                tokens.push_back({TokenType::NEWLINE, "\n", m_stream.line(), m_stream.col()});
                advance();
            }
            html = true;
            continue;
        }
        if (c == '#' && peekAt() == '[') {
            const int sl = m_stream.line(), sc = m_stream.col();
            advance(); advance();
            push({TokenType::OPEN_BRACKET, "#[", sl, sc});
            continue;
        }
        if (c == '#' || (c == '/' && peekAt() == '/')) {
            tokens.push_back(lexLineComment());
            continue;
        }
        if (c == '/' && peekAt() == '*') {
            tokens.push_back(lexBlockComment());
            continue;
        }
        if (c == '\'') { push(lexSingleQuoted());     continue; }
        if (c == '"')  { push(lexDoubleQuoted('"'));  continue; }
        if (c == '`')  { push(lexDoubleQuoted('`'));  continue; }
        if (c == '<' && atHeredoc()) { push(lexHeredoc()); continue; }
        if (c == '$') { push(lexVariableOrDollar()); continue; }
        if (std::isdigit(static_cast<unsigned char>(c)) ||
            (c == '.' && std::isdigit(static_cast<unsigned char>(peekAt())))) {
            push(lexNumber());
            continue;
        }
        if (isIdentStart(c) || (c == '\\' && isIdentStart(peekAt()))) {
            Token t = lexName();
            const bool plain = t.value.find('\\') == std::string::npos;
            bool afterAccess = false;
            if (lastSig >= 0) {
                const Token& p = tokens[static_cast<std::size_t>(lastSig)];
                afterAccess = p.type == TokenType::OPERATOR &&
                              (p.value == "->" || p.value == "?->" || p.value == "::");
            }
            if (plain && !afterAccess && !functionName) {
                const std::string low = lowered(t.value);
                bool keyword = kKeywords.count(low) != 0;
                if (low == "enum") {
                    // `enum Suit`, not `enum(...)` or `$x->enum`: a name has to follow.
                    std::size_t k = 0;
                    while (peekAt(static_cast<int>(k)) == ' ' || peekAt(static_cast<int>(k)) == '\t') ++k;
                    keyword = k > 0 && isIdentStart(peekAt(static_cast<int>(k)));
                }
                if (keyword) {
                    t.type  = TokenType::KEYWORD;
                    t.value = low;
                }
            }
            if (functionName) functionName = false;
            push(std::move(t));
            continue;
        }

        const bool nullable = (c == '?') && nullableTypeHere();
        push(lexSymbol(nullable));
    }

    tokens.push_back({TokenType::END_OF_FILE, "", m_stream.line(), m_stream.col()});
    return tokens;
}

Token PhpLexer::lexVariableOrDollar() {
    const int sl = m_stream.line(), sc = m_stream.col();
    if (isIdentStart(peekAt())) {
        std::string value;
        value += advance();  // '$'
        while (!atEnd() && isIdentChar(cur())) value += advance();
        return {TokenType::IDENTIFIER, std::move(value), sl, sc};
    }
    advance();
    return {TokenType::PUNCTUATION, "$", sl, sc};
}

// A name with optional namespace parts: Foo, Foo\Bar, \Foo\Bar. A backslash joins parts only when
// a name part follows it, so `Foo\{A, B}` stops after Foo.
Token PhpLexer::lexName() {
    const int sl = m_stream.line(), sc = m_stream.col();
    std::string value;
    if (cur() == '\\') value += advance();
    for (;;) {
        while (!atEnd() && isIdentChar(cur())) value += advance();
        if (cur() == '\\' && isIdentStart(peekAt())) {
            value += advance();
            continue;
        }
        break;
    }
    return {TokenType::IDENTIFIER, std::move(value), sl, sc};
}

// Decimal, 0x / 0b / 0o prefixed, '_' separators, floats and exponents. A '.' belongs to the
// number only as a decimal point followed by a digit, so `1 . 2` and `...` are left alone.
Token PhpLexer::lexNumber() {
    const int sl = m_stream.line(), sc = m_stream.col();
    std::string value;
    bool hex = false, prefixed = false, seenDot = false;
    if (cur() == '0') {
        const char p = peekAt();
        if (p == 'x' || p == 'X') { hex = prefixed = true; value += advance(); value += advance(); }
        else if (p == 'b' || p == 'B' || p == 'o' || p == 'O') { prefixed = true; value += advance(); value += advance(); }
    }
    while (!atEnd()) {
        const char c = cur();
        if (std::isalnum(static_cast<unsigned char>(c)) || c == '_') {
            value += advance();
        } else if (c == '.' && !prefixed && !seenDot && std::isdigit(static_cast<unsigned char>(peekAt()))) {
            seenDot = true;
            value += advance();
        } else if ((c == '+' || c == '-') && !hex && !prefixed && !value.empty() &&
                   (value.back() == 'e' || value.back() == 'E') &&
                   std::isdigit(static_cast<unsigned char>(peekAt()))) {
            value += advance();
        } else {
            break;
        }
    }
    return {TokenType::NUMBER_LITERAL, std::move(value), sl, sc};
}

// '...': only \\ and \' are escapes. May span lines. An unterminated one runs to end of file.
Token PhpLexer::lexSingleQuoted() {
    const int sl = m_stream.line(), sc = m_stream.col();
    std::string value;
    value += advance();
    while (!atEnd() && cur() != '\'') {
        if (cur() == '\\' && (peekAt() == '\\' || peekAt() == '\'')) value += advance();
        value += advance();
    }
    if (!atEnd()) value += advance();
    return {TokenType::STRING_LITERAL, std::move(value), sl, sc};
}

// "{$a["k"]}": the expression inside the braces may hold its own quotes, so it is scanned with
// brace counting and nested string skipping (depth-limited, so hostile input cannot recurse).
void PhpLexer::consumeInterpolation(std::string& out, int depth) {
    int braces = 0;
    while (!atEnd()) {
        const char c = cur();
        if (c == '{') {
            ++braces;
            out += advance();
        } else if (c == '}') {
            out += advance();
            if (--braces <= 0) return;
        } else if ((c == '\'' || c == '"') && depth < 8) {
            out += advance();
            while (!atEnd() && cur() != c) {
                if (cur() == '\\') { out += advance(); if (atEnd()) break; }
                if (c == '"' && cur() == '{' && peekAt() == '$') {
                    consumeInterpolation(out, depth + 1);
                    continue;
                }
                out += advance();
            }
            if (!atEnd()) out += advance();
        } else {
            out += advance();
        }
    }
}

Token PhpLexer::lexDoubleQuoted(char quote) {
    const int sl = m_stream.line(), sc = m_stream.col();
    std::string value;
    value += advance();
    while (!atEnd() && cur() != quote) {
        if (cur() == '\\') {
            value += advance();
            if (!atEnd()) value += advance();
        } else if (cur() == '{' && peekAt() == '$') {
            consumeInterpolation(value, 0);
        } else {
            value += advance();
        }
    }
    if (!atEnd()) value += advance();
    return {TokenType::STRING_LITERAL, std::move(value), sl, sc};
}

// <<<ID, <<<'ID' or <<<"ID" at the end of a line.
bool PhpLexer::atHeredoc() const noexcept {
    if (cur() != '<' || peekAt(1) != '<' || peekAt(2) != '<') return false;
    int k = 3;
    while (peekAt(k) == ' ' || peekAt(k) == '\t') ++k;
    if (peekAt(k) == '\'' || peekAt(k) == '"') ++k;
    return isIdentStart(peekAt(k));
}

Token PhpLexer::lexHeredoc() {
    const int sl = m_stream.line(), sc = m_stream.col();
    std::string value;
    for (int k = 0; k < 3; ++k) value += advance();
    while (cur() == ' ' || cur() == '\t') value += advance();
    char quote = 0;
    if (cur() == '\'' || cur() == '"') { quote = cur(); value += advance(); }
    std::string id;
    while (!atEnd() && isIdentChar(cur())) { id += cur(); value += advance(); }
    if (quote != 0 && cur() == quote) value += advance();

    // Body: lines until one that starts (after optional indentation) with the identifier and is
    // not followed by another identifier character.
    while (!atEnd() && cur() != '\n') value += advance();   // rest of the opening line
    while (!atEnd()) {
        value += advance();                                   // the '\n'
        // Look at the next line without consuming it, using peekAt offsets.
        int k = 0;
        while (peekAt(k) == ' ' || peekAt(k) == '\t') ++k;
        bool match = !id.empty();
        for (std::size_t j = 0; match && j < id.size(); ++j) {
            if (peekAt(k + static_cast<int>(j)) != id[j]) match = false;
        }
        if (match && !isIdentChar(peekAt(k + static_cast<int>(id.size())))) {
            for (int j = 0; j < k + static_cast<int>(id.size()); ++j) value += advance();
            return {TokenType::STRING_LITERAL, std::move(value), sl, sc};
        }
        while (!atEnd() && cur() != '\n') value += advance();
    }
    return {TokenType::STRING_LITERAL, std::move(value), sl, sc};
}

// `//` and `#` comments end at the newline or just before a closing tag.
Token PhpLexer::lexLineComment() {
    const int sl = m_stream.line(), sc = m_stream.col();
    std::string value;
    while (!atEnd() && cur() != '\n' && !(cur() == '?' && peekAt() == '>')) value += advance();
    return {TokenType::LINE_COMMENT, std::move(value), sl, sc};
}

Token PhpLexer::lexBlockComment() {
    const int sl = m_stream.line(), sc = m_stream.col();
    std::string value;
    value += advance(); value += advance();
    while (!atEnd()) {
        if (cur() == '*' && peekAt() == '/') {
            value += advance(); value += advance();
            break;
        }
        value += advance();
    }
    return {TokenType::BLOCK_COMMENT, std::move(value), sl, sc};
}

Token PhpLexer::lexSymbol(bool nullableType) {
    const int sl = m_stream.line(), sc = m_stream.col();
    const char c = cur();
    const char n = peekAt();

    if (nullableType) {
        advance();
        return {TokenType::PUNCTUATION, "?", sl, sc};
    }

    if (c == '<' && n == '=' && peekAt(2) == '>') {  // <=>
        std::string val;
        val += advance(); val += advance(); val += advance();
        return {TokenType::OPERATOR, std::move(val), sl, sc};
    }
    if ((c == '-' && n == '>') || (c == '=' && n == '>') || (c == ':' && n == ':') ||
        (c == '+' && n == '+') || (c == '-' && n == '-')) {
        std::string val;
        val += advance(); val += advance();
        return {TokenType::OPERATOR, std::move(val), sl, sc};
    }
    if (c == '?' && n == '-' && peekAt(2) == '>') {
        std::string val;
        val += advance(); val += advance(); val += advance();
        return {TokenType::OPERATOR, std::move(val), sl, sc};
    }
    if (c == '.' && n == '.' && peekAt(2) == '.') {
        std::string val;
        val += advance(); val += advance(); val += advance();
        return {TokenType::OPERATOR, std::move(val), sl, sc};
    }

    advance();
    const std::string val(1, c);
    switch (c) {
        case '{': return {TokenType::OPEN_BRACE,    val, sl, sc};
        case '}': return {TokenType::CLOSE_BRACE,   val, sl, sc};
        case '(': return {TokenType::OPEN_PAREN,    val, sl, sc};
        case ')': return {TokenType::CLOSE_PAREN,   val, sl, sc};
        case '[': return {TokenType::OPEN_BRACKET,  val, sl, sc};
        case ']': return {TokenType::CLOSE_BRACKET, val, sl, sc};
        case ';': return {TokenType::SEMICOLON,     val, sl, sc};
        case '+': case '-': case '*': case '/': case '%':
        case '=': case '<': case '>': case '!':
        case '&': case '|': case '^': case '~':
        case '?': case ':': case '.':
            return {TokenType::OPERATOR, val, sl, sc};
        default:
            // ',', '@', '\\', '$' and anything stray.
            return {TokenType::PUNCTUATION, val, sl, sc};
    }
}

} // namespace cma
