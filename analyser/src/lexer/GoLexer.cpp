// analyser/src/lexer/GoLexer.cpp
#include "lexer/GoLexer.h"

#include <cctype>
#include <unordered_set>

namespace cma {

namespace {

// The 25 reserved words of the Go spec. Nothing else is a keyword (see GoLexer.h).
const std::unordered_set<std::string> kKeywords = {
    "break", "case", "chan", "const", "continue",
    "default", "defer", "else", "fallthrough", "for",
    "func", "go", "goto", "if", "import",
    "interface", "map", "package", "range", "return",
    "select", "struct", "switch", "type", "var"
};

// Go spec, "Semicolons": a semicolon is inserted after a line's final token when that token ends
// a statement.
bool endsStatement(const Token& t) noexcept {
    switch (t.type) {
        case TokenType::IDENTIFIER:
        case TokenType::NUMBER_LITERAL:
        case TokenType::STRING_LITERAL:
        case TokenType::CHAR_LITERAL:
        case TokenType::CLOSE_PAREN:
        case TokenType::CLOSE_BRACKET:
        case TokenType::CLOSE_BRACE:
            return true;
        case TokenType::KEYWORD:
            return t.value == "break" || t.value == "continue" ||
                   t.value == "fallthrough" || t.value == "return";
        case TokenType::OPERATOR:
            return t.value == "++" || t.value == "--";
        default:
            return false;
    }
}

} // namespace

GoLexer::GoLexer(const std::string& source) : m_stream(source) {}

bool GoLexer::isIdentStart(char c) noexcept {
    return std::isalpha(static_cast<unsigned char>(c)) || c == '_' ||
           static_cast<unsigned char>(c) >= 0x80;
}

bool GoLexer::isIdentChar(char c) noexcept {
    return std::isalnum(static_cast<unsigned char>(c)) || c == '_' ||
           static_cast<unsigned char>(c) >= 0x80;
}

std::vector<Token> GoLexer::tokenize() {
    std::vector<Token> tokens;
    tokens.reserve(m_stream.size() / 4);

    // UTF-8 byte order mark: not part of the program.
    if (cur() == '\xEF' && peekAt(1) == '\xBB' && peekAt(2) == '\xBF') {
        advance(); advance(); advance();
    }

    bool needSemi = false;  // the last significant token ends a statement

    const auto emitSemi = [&](int line, int col) {
        tokens.push_back({TokenType::SEMICOLON, ";", line, col});
        needSemi = false;
    };
    // Every token except comments and NEWLINE goes through here, so needSemi always describes the
    // last significant token.
    const auto push = [&](Token t) {
        needSemi = endsStatement(t);
        tokens.push_back(std::move(t));
    };

    while (!atEnd()) {
        const char c = cur();

        if (c == '\n') {
            if (needSemi) emitSemi(m_stream.line(), m_stream.col());
            tokens.push_back({TokenType::NEWLINE, "\n", m_stream.line(), m_stream.col()});
            advance();
            continue;
        }
        if (std::isspace(static_cast<unsigned char>(c))) {
            advance();
            continue;
        }
        if (c == '/' && peekAt() == '/') {
            const int sl = m_stream.line(), sc = m_stream.col();
            Token t = lexLineComment();
            if (needSemi) emitSemi(sl, sc);   // a line comment ends the line
            tokens.push_back(std::move(t));
            continue;
        }
        if (c == '/' && peekAt() == '*') {
            const int sl = m_stream.line(), sc = m_stream.col();
            Token t = lexBlockComment();
            // A block comment acts as a newline only if it spans one; otherwise as a space.
            if (needSemi && t.value.find('\n') != std::string::npos) emitSemi(sl, sc);
            tokens.push_back(std::move(t));
            continue;
        }
        if (c == '"')  { push(lexInterpretedString()); continue; }
        if (c == '`')  { push(lexRawString());         continue; }
        if (c == '\'') { push(lexRuneLiteral());       continue; }
        if (std::isdigit(static_cast<unsigned char>(c)) ||
            (c == '.' && std::isdigit(static_cast<unsigned char>(peekAt())))) {
            push(lexNumber());
            continue;
        }
        if (isIdentStart(c)) { push(lexIdentifierOrKeyword()); continue; }

        push(lexSymbol());
    }

    if (needSemi) emitSemi(m_stream.line(), m_stream.col());  // end of file ends the line
    tokens.push_back({TokenType::END_OF_FILE, "", m_stream.line(), m_stream.col()});
    return tokens;
}

Token GoLexer::lexIdentifierOrKeyword() {
    const int sl = m_stream.line(), sc = m_stream.col();
    std::string value;
    while (!atEnd() && isIdentChar(cur())) value += advance();
    const TokenType type = (kKeywords.count(value) != 0) ? TokenType::KEYWORD
                                                         : TokenType::IDENTIFIER;
    return {type, std::move(value), sl, sc};
}

// Decimal, 0x / 0b / 0o prefixed, '_' digit separators, floats (1.5, .5, 1e+9, 0x1p-2) and the
// imaginary suffix (2i). A sign belongs to the number only right after an exponent marker: 'e' in
// a decimal, 'p' in a hex float. In hex 'e' is a digit, so 0xE+1 is 0xE, '+', 1.
Token GoLexer::lexNumber() {
    const int sl = m_stream.line(), sc = m_stream.col();
    std::string value;
    bool hex = false;
    if (cur() == '0') {
        const char p = peekAt();
        if (p == 'x' || p == 'X') {
            hex = true;
            value += advance(); value += advance();
        } else if (p == 'b' || p == 'B' || p == 'o' || p == 'O') {
            value += advance(); value += advance();
        }
    }
    while (!atEnd()) {
        const char c = cur();
        if (std::isalnum(static_cast<unsigned char>(c)) || c == '_' || c == '.') {
            value += advance();
        } else if ((c == '+' || c == '-') && !value.empty()) {
            const char last = value.back();
            const bool exponent = hex ? (last == 'p' || last == 'P')
                                      : (last == 'e' || last == 'E');
            if (!exponent) break;
            value += advance();
        } else {
            break;
        }
    }
    return {TokenType::NUMBER_LITERAL, std::move(value), sl, sc};
}

Token GoLexer::lexInterpretedString() {
    const int sl = m_stream.line(), sc = m_stream.col();
    std::string value;
    value += advance();  // opening "
    while (!atEnd() && cur() != '"') {
        if (cur() == '\\') {
            value += advance();
            if (!atEnd() && cur() != '\n') value += advance();
        } else if (cur() == '\n') {
            break;  // unterminated: stop at the line end, leave the newline for the main loop
        } else {
            value += advance();
        }
    }
    if (!atEnd() && cur() == '"') value += advance();
    return {TokenType::STRING_LITERAL, std::move(value), sl, sc};
}

// `...`: no escapes, may span lines. An unterminated one runs to end of file.
Token GoLexer::lexRawString() {
    const int sl = m_stream.line(), sc = m_stream.col();
    std::string value;
    value += advance();  // opening `
    while (!atEnd() && cur() != '`') value += advance();
    if (!atEnd()) value += advance();
    return {TokenType::STRING_LITERAL, std::move(value), sl, sc};
}

Token GoLexer::lexRuneLiteral() {
    const int sl = m_stream.line(), sc = m_stream.col();
    std::string value;
    value += advance();  // opening '
    while (!atEnd() && cur() != '\'') {
        if (cur() == '\\') {
            value += advance();
            if (!atEnd() && cur() != '\n') value += advance();
        } else if (cur() == '\n') {
            break;
        } else {
            value += advance();
        }
    }
    if (!atEnd() && cur() == '\'') value += advance();
    return {TokenType::CHAR_LITERAL, std::move(value), sl, sc};
}

Token GoLexer::lexLineComment() {
    const int sl = m_stream.line(), sc = m_stream.col();
    std::string value;
    while (!atEnd() && cur() != '\n') value += advance();
    return {TokenType::LINE_COMMENT, std::move(value), sl, sc};
}

// Go block comments do not nest.
Token GoLexer::lexBlockComment() {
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

Token GoLexer::lexSymbol() {
    const int sl = m_stream.line(), sc = m_stream.col();
    const char c = cur();
    const char n = peekAt();

    // The few multi-character operators the parser reads as one unit (see GoLexer.h).
    if ((c == ':' && n == '=') || (c == '+' && n == '+') ||
        (c == '-' && n == '-') || (c == '<' && n == '-')) {
        std::string val;
        val += advance(); val += advance();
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
            // ',' and anything stray ('@', '#', '$', '\\').
            return {TokenType::PUNCTUATION, val, sl, sc};
    }
}

} // namespace cma
