#include "parser/GoParser.h"

#include <utility>

namespace cma {

namespace {

bool isComment(const Token& t) noexcept {
    return t.type == TokenType::LINE_COMMENT || t.type == TokenType::BLOCK_COMMENT;
}

bool isOpener(TokenType t) noexcept {
    return t == TokenType::OPEN_PAREN || t == TokenType::OPEN_BRACKET || t == TokenType::OPEN_BRACE;
}

bool isCloser(TokenType t) noexcept {
    return t == TokenType::CLOSE_PAREN || t == TokenType::CLOSE_BRACKET || t == TokenType::CLOSE_BRACE;
}

bool isComma(const Token& t) noexcept {
    return t.type == TokenType::PUNCTUATION && t.value == ",";
}

// "net/http" or `net/http` -> net/http
std::string unquote(const std::string& s) {
    if (s.size() >= 2 && (s.front() == '"' || s.front() == '`') && s.back() == s.front()) {
        return s.substr(1, s.size() - 2);
    }
    return s;
}

} // namespace

GoParser::GoParser(const std::vector<Token>& tokens, int totalLines)
    : m_tokens(tokens)
    , m_totalLines(totalLines)
{
    m_lineTypes.assign(static_cast<std::size_t>(totalLines), LineType::BLANK);
    m_result.totalLines = totalLines;
}

FileMetrics GoParser::analyze() {
    classifyLines();
    walkTokens();

    for (const auto& lt : m_lineTypes) {
        switch (lt) {
            case LineType::BLANK:   ++m_result.blankLines;   break;
            case LineType::COMMENT: ++m_result.commentLines; break;
            case LineType::CODE:    ++m_result.codeLines;    break;
        }
    }

    m_result.maxNestingDepth = m_braceAnalyzer.maxDepth();
    return m_result;
}

void GoParser::classifyLines() {
    const auto mark = [&](int srcLine, LineType lt) {
        const auto idx = static_cast<std::size_t>(srcLine - 1);
        if (idx >= m_lineTypes.size()) return;
        if (lt == LineType::CODE ||
            (lt == LineType::COMMENT && m_lineTypes[idx] == LineType::BLANK)) {
            m_lineTypes[idx] = lt;
        }
    };

    for (const auto& tok : m_tokens) {
        if (tok.type == TokenType::END_OF_FILE || tok.type == TokenType::NEWLINE)
            continue;

        if (tok.type == TokenType::LINE_COMMENT) {
            mark(tok.line, LineType::COMMENT);
            m_result.todoCount += countTodos(tok.value);

        } else if (tok.type == TokenType::BLOCK_COMMENT) {
            int line = tok.line;
            for (char c : tok.value) {
                mark(line, LineType::COMMENT);
                if (c == '\n') ++line;
            }
            m_result.todoCount += countTodos(tok.value);

        } else if (tok.type == TokenType::STRING_LITERAL) {
            // A raw string can span lines; every line it touches is code.
            int line = tok.line;
            for (char c : tok.value) {
                mark(line, LineType::CODE);
                if (c == '\n') ++line;
            }

        } else {
            mark(tok.line, LineType::CODE);
        }
    }
}

void GoParser::walkTokens() {
    const std::size_t n = m_tokens.size();
    int lastLine = 0;

    for (std::size_t i = 0; i < n; ++i) {
        const Token& tok = m_tokens[i];
        if (tok.type != TokenType::END_OF_FILE) lastLine = tok.line;

        switch (tok.type) {

        case TokenType::OPEN_BRACE:
            m_braceAnalyzer.onOpenBrace();
            break;

        case TokenType::CLOSE_BRACE:
            if (!m_fnStack.empty() &&
                m_braceAnalyzer.depth() == m_fnStack.back().bodyBraceDepth) {
                m_fnStack.back().info.endLine = tok.line;
                m_result.functions.push_back(m_fnStack.back().info);
                m_fnStack.pop_back();
            }
            m_braceAnalyzer.onCloseBrace();
            break;

        case TokenType::KEYWORD:
            handleKeyword(i);
            break;

        case TokenType::OPERATOR:
            if (tok.value == ":=") {
                handleShortVarDecl(i);
            } else if ((tok.value == "&" || tok.value == "|") &&
                       i + 1 < n &&
                       m_tokens[i + 1].type  == TokenType::OPERATOR &&
                       m_tokens[i + 1].value == tok.value) {
                // && and || arrive as two single-character tokens (see GoLexer.h).
                ++m_result.cyclomaticComplexity;
                ++i;
            }
            break;

        default:
            break;
        }
    }

    // Truncated source: close whatever is still open at the last line seen.
    while (!m_fnStack.empty()) {
        m_fnStack.back().info.endLine = lastLine;
        m_result.functions.push_back(m_fnStack.back().info);
        m_fnStack.pop_back();
    }
}

void GoParser::handleKeyword(std::size_t idx) {
    const std::string& v = m_tokens[idx].value;

    if (v == "for") {
        ++m_result.loopCount;
        ++m_result.cyclomaticComplexity;

    } else if (v == "if" || v == "switch") {
        ++m_result.conditionCount;
        ++m_result.cyclomaticComplexity;

    } else if (v == "case") {
        ++m_result.cyclomaticComplexity;

    } else if (v == "func") {
        tryBeginFunction(idx);

    } else if (v == "type") {
        handleTypeDecl(idx);

    } else if (v == "var") {
        handleVarDecl(idx);

    } else if (v == "import") {
        handleImport(idx);
    }
}

std::size_t GoParser::matchClose(std::size_t openIdx) const {
    const std::size_t n = m_tokens.size();
    if (openIdx >= n) return n;

    TokenType open = m_tokens[openIdx].type;
    TokenType close;
    if      (open == TokenType::OPEN_PAREN)   close = TokenType::CLOSE_PAREN;
    else if (open == TokenType::OPEN_BRACKET) close = TokenType::CLOSE_BRACKET;
    else if (open == TokenType::OPEN_BRACE)   close = TokenType::CLOSE_BRACE;
    else return n;

    int depth = 1;
    for (std::size_t i = openIdx + 1; i < n; ++i) {
        if (m_tokens[i].type == open)  ++depth;
        if (m_tokens[i].type == close) { if (--depth == 0) return i; }
        if (m_tokens[i].type == TokenType::END_OF_FILE) break;
    }
    return n;
}

std::size_t GoParser::findBody(std::size_t i) const {
    const std::size_t n = m_tokens.size();

    while (i < n) {
        const Token& t = m_tokens[i];
        switch (t.type) {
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
                const std::size_t close = matchClose(i);
                if (close >= n) return n;
                i = close + 1;
                break;
            }

            case TokenType::KEYWORD:
                if (t.value == "interface" || t.value == "struct") {
                    // `interface{}` / `struct{...}` as a result type: its braces are not the body.
                    ++i;
                    while (i < n && isComment(m_tokens[i])) ++i;
                    if (i < n && m_tokens[i].type == TokenType::OPEN_BRACE) {
                        const std::size_t close = matchClose(i);
                        if (close >= n) return n;
                        i = close + 1;
                    }
                    break;
                }
                if (t.value == "func" || t.value == "chan" || t.value == "map") {
                    ++i;
                    break;
                }
                return n;

            case TokenType::OPERATOR:
                if (t.value == "." || t.value == "*" || t.value == "<-" || t.value == "~") {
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

std::string GoParser::receiverTypeName(std::size_t openIdx, std::size_t closeIdx) const {
    // The receiver type is the last identifier outside any [type arguments]:
    // (s *Server) -> Server, (Server) -> Server, (s *Stack[T]) -> Stack.
    std::string name;
    int bracketDepth = 0;
    for (std::size_t i = openIdx + 1; i < closeIdx; ++i) {
        const Token& t = m_tokens[i];
        if (t.type == TokenType::OPEN_BRACKET)  ++bracketDepth;
        else if (t.type == TokenType::CLOSE_BRACKET) { if (bracketDepth > 0) --bracketDepth; }
        else if (t.type == TokenType::IDENTIFIER && bracketDepth == 0) name = t.value;
    }
    return name;
}

std::string GoParser::anonymousName(std::size_t funcIdx) const {
    // `name := func`, `name = func`, `Field: func`
    if (funcIdx >= 2) {
        const Token& op = m_tokens[funcIdx - 1];
        if (op.type == TokenType::OPERATOR &&
            (op.value == ":=" || op.value == "=" || op.value == ":") &&
            m_tokens[funcIdx - 2].type == TokenType::IDENTIFIER) {
            return m_tokens[funcIdx - 2].value;
        }
    }
    return "<anonymous>";
}

void GoParser::tryBeginFunction(std::size_t funcIdx) {
    const std::size_t n = m_tokens.size();

    // `[]func(){...}` and `map[K]func(){...}`: a function type inside a composite literal, whose
    // '{' opens the literal, not a body.
    if (funcIdx > 0 && m_tokens[funcIdx - 1].type == TokenType::CLOSE_BRACKET) return;

    const std::size_t j = funcIdx + 1;
    if (j >= n) return;

    std::string name;
    std::string receiver;
    std::size_t paramsOpen = n;

    if (m_tokens[j].type == TokenType::IDENTIFIER) {
        // func Name(...)  or  func Name[T any](...)
        name = m_tokens[j].value;
        paramsOpen = j + 1;
        if (paramsOpen < n && m_tokens[paramsOpen].type == TokenType::OPEN_BRACKET) {
            const std::size_t close = matchClose(paramsOpen);
            if (close >= n) return;
            paramsOpen = close + 1;
        }
    } else if (m_tokens[j].type == TokenType::OPEN_PAREN) {
        const std::size_t close = matchClose(j);
        if (close >= n) return;
        if (close + 2 < n &&
            m_tokens[close + 1].type == TokenType::IDENTIFIER &&
            m_tokens[close + 2].type == TokenType::OPEN_PAREN) {
            // func (r T) Name(...)
            receiver   = receiverTypeName(j, close);
            name       = m_tokens[close + 1].value;
            paramsOpen = close + 2;
        } else {
            // func(...) ...  a literal (or a function type, which findBody() rejects)
            name       = anonymousName(funcIdx);
            paramsOpen = j;
        }
    } else {
        return;
    }

    if (paramsOpen >= n || m_tokens[paramsOpen].type != TokenType::OPEN_PAREN) return;
    const std::size_t paramsClose = matchClose(paramsOpen);
    if (paramsClose >= n) return;

    const std::size_t body = findBody(paramsClose + 1);
    if (body >= n) return;
    if (!m_claimedBodies.insert(body).second) return;

    PendingFunction pf;
    pf.info.name      = receiver.empty() ? name : receiver + "." + name;
    pf.info.startLine = m_tokens[funcIdx].line;
    pf.bodyBraceDepth = m_braceAnalyzer.depth() + 1;
    m_fnStack.push_back(std::move(pf));
}

void GoParser::handleImport(std::size_t kwIdx) {
    const std::size_t n = m_tokens.size();
    std::size_t j = kwIdx + 1;
    while (j < n && isComment(m_tokens[j])) ++j;
    if (j >= n) return;

    const auto add = [&](const Token& t) {
        ++m_result.includeCount;
        m_result.includeTargets.push_back(unquote(t.value));
    };

    if (m_tokens[j].type == TokenType::OPEN_PAREN) {
        // import ( alias "path" ... ): every string at the group level is one spec.
        std::size_t close = matchClose(j);
        if (close > n) close = n;
        for (std::size_t k = j + 1; k < close; ++k) {
            if (m_tokens[k].type == TokenType::STRING_LITERAL) add(m_tokens[k]);
        }
        return;
    }

    // import [alias | _ | .] "path"
    while (j < n && (m_tokens[j].type == TokenType::IDENTIFIER ||
                     (m_tokens[j].type == TokenType::OPERATOR && m_tokens[j].value == "."))) {
        ++j;
    }
    if (j < n && m_tokens[j].type == TokenType::STRING_LITERAL) add(m_tokens[j]);
}

std::vector<std::size_t> GoParser::groupEntryStarts(std::size_t openIdx) const {
    std::vector<std::size_t> starts;
    const std::size_t n = m_tokens.size();
    std::size_t close = matchClose(openIdx);
    if (close > n) close = n;

    int  depth   = 0;
    bool atStart = true;
    for (std::size_t k = openIdx + 1; k < close; ++k) {
        const Token& t = m_tokens[k];
        if (t.type == TokenType::NEWLINE || isComment(t)) continue;

        if (isOpener(t.type)) {
            if (depth == 0) atStart = false;
            ++depth;
        } else if (isCloser(t.type)) {
            if (depth > 0) --depth;
        } else if (t.type == TokenType::SEMICOLON) {
            if (depth == 0) atStart = true;
        } else if (depth == 0 && atStart) {
            starts.push_back(k);
            atStart = false;
        }
    }
    return starts;
}

void GoParser::handleTypeDecl(std::size_t kwIdx) {
    const std::size_t j = kwIdx + 1;
    if (j >= m_tokens.size()) return;

    if (m_tokens[j].type == TokenType::OPEN_PAREN) {
        for (const std::size_t s : groupEntryStarts(j)) tryRecordType(s);
    } else {
        tryRecordType(j);  // a no-op for `.(type)`: the next token is ')'
    }
}

void GoParser::tryRecordType(std::size_t nameIdx) {
    const std::size_t n = m_tokens.size();
    if (nameIdx >= n || m_tokens[nameIdx].type != TokenType::IDENTIFIER) return;

    std::size_t k = nameIdx + 1;
    if (k < n && m_tokens[k].type == TokenType::OPEN_BRACKET) {  // [T any] or an array length
        const std::size_t close = matchClose(k);
        if (close >= n) return;
        k = close + 1;
    }
    if (k < n && m_tokens[k].type == TokenType::OPERATOR && m_tokens[k].value == "=") ++k;  // alias
    if (k >= n || m_tokens[k].type != TokenType::KEYWORD) return;

    ClassInfo ci;
    ci.name = m_tokens[nameIdx].value;
    ci.line = m_tokens[nameIdx].line;
    if      (m_tokens[k].value == "struct")    ci.kind = ClassInfo::Kind::STRUCT;
    else if (m_tokens[k].value == "interface") ci.kind = ClassInfo::Kind::CLASS;
    else return;
    m_result.classes.push_back(std::move(ci));
}

int GoParser::countNameList(std::size_t startIdx) const {
    const std::size_t n = m_tokens.size();
    int count = 0;
    std::size_t k = startIdx;
    while (k < n && m_tokens[k].type == TokenType::IDENTIFIER) {
        if (m_tokens[k].value != "_") ++count;
        if (k + 1 < n && isComma(m_tokens[k + 1])) { k += 2; continue; }
        break;
    }
    return count;
}

void GoParser::handleVarDecl(std::size_t kwIdx) {
    std::size_t j = kwIdx + 1;
    while (j < m_tokens.size() && isComment(m_tokens[j])) ++j;
    if (j >= m_tokens.size()) return;

    if (m_tokens[j].type == TokenType::OPEN_PAREN) {
        for (const std::size_t s : groupEntryStarts(j)) m_result.variableCount += countNameList(s);
    } else {
        m_result.variableCount += countNameList(j);
    }
}

void GoParser::handleShortVarDecl(std::size_t opIdx) {
    // Walk back over `a, b, c :=`.
    int count = 0;
    std::size_t k = opIdx;
    while (k > 0) {
        --k;
        const Token& t = m_tokens[k];
        if (isComment(t)) continue;
        if (t.type != TokenType::IDENTIFIER) break;
        if (t.value != "_") ++count;
        if (k > 0 && isComma(m_tokens[k - 1])) { --k; continue; }
        break;
    }
    m_result.variableCount += count;
}

int GoParser::countTodos(const std::string& text) const {
    int count = 0;
    for (std::size_t pos = 0;
         (pos = text.find("TODO", pos)) != std::string::npos;
         pos += 4) { ++count; }
    for (std::size_t pos = 0;
         (pos = text.find("FIXME", pos)) != std::string::npos;
         pos += 5) { ++count; }
    return count;
}

} // namespace cma
