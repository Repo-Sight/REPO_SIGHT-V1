#include "parser/PhpParser.h"

#include <algorithm>
#include <cctype>
#include <utility>

namespace cma {

namespace {

using php::kNone;

// 'a.php' or "a.php" -> a.php (no interpolation handling: the caller rejects those).
std::string unquote(const std::string& s) {
    if (s.size() >= 2 && (s.front() == '\'' || s.front() == '"') && s.back() == s.front()) {
        return s.substr(1, s.size() - 2);
    }
    return s;
}

bool isInterpolated(const std::string& s) {
    if (s.empty() || s.front() != '"') return false;
    for (std::size_t i = 0; i + 1 < s.size(); ++i) {
        if (s[i] == '\\') { ++i; continue; }
        if (s[i] == '$' && (std::isalpha(static_cast<unsigned char>(s[i + 1])) || s[i + 1] == '_' || s[i + 1] == '{')) return true;
        if (s[i] == '{' && s[i + 1] == '$') return true;
    }
    return false;
}

std::string lowered(const std::string& s) {
    std::string out;
    out.reserve(s.size());
    for (char c : s) out += static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
    return out;
}

} // namespace

PhpParser::PhpParser(const std::vector<Token>& tokens, int totalLines)
    : m_tokens(tokens)
    , m_totalLines(totalLines)
{
    m_lineTypes.assign(static_cast<std::size_t>(totalLines), LineType::BLANK);
    m_result.totalLines = totalLines;
}

FileMetrics PhpParser::analyze() {
    classifyLines();
    walkTokens();

    for (const auto& lt : m_lineTypes) {
        switch (lt) {
            case LineType::BLANK:   ++m_result.blankLines;   break;
            case LineType::COMMENT: ++m_result.commentLines; break;
            case LineType::CODE:    ++m_result.codeLines;    break;
        }
    }

    m_result.variableCount += static_cast<int>(m_fileVariables.size());
    m_result.maxNestingDepth = m_braceAnalyzer.maxDepth();
    return m_result;
}

void PhpParser::classifyLines() {
    const auto mark = [&](int srcLine, LineType lt) {
        const auto idx = static_cast<std::size_t>(srcLine - 1);
        if (srcLine < 1 || idx >= m_lineTypes.size()) return;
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

        } else if (tok.type == TokenType::STRING_LITERAL || tok.type == TokenType::PREPROCESSOR) {
            // Strings, heredocs and inline HTML can span lines; every line they touch is code.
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

void PhpParser::walkTokens() {
    const std::size_t n = m_tokens.size();
    int lastLine = 0;

    for (std::size_t i = 0; i < n; ++i) {
        const Token& tok = m_tokens[i];
        if (tok.type != TokenType::END_OF_FILE) lastLine = tok.line;

        switch (tok.type) {

        case TokenType::OPEN_BRACE: {
            m_braceAnalyzer.onOpenBrace();
            const auto it = m_classBodies.find(i);
            if (it != m_classBodies.end()) {
                m_classStack.push_back({it->second, m_braceAnalyzer.depth()});
            }
            break;
        }

        case TokenType::CLOSE_BRACE:
            if (!m_fnStack.empty() &&
                m_braceAnalyzer.depth() == m_fnStack.back().bodyBraceDepth) {
                PendingFunction& pf = m_fnStack.back();
                pf.info.endLine = tok.line;
                m_result.variableCount += static_cast<int>(pf.variables.size());
                m_result.functions.push_back(pf.info);
                m_fnStack.pop_back();
            }
            if (!m_classStack.empty() &&
                m_braceAnalyzer.depth() == m_classStack.back().bodyDepth) {
                m_classStack.pop_back();
            }
            m_braceAnalyzer.onCloseBrace();
            break;

        case TokenType::KEYWORD:
            handleKeyword(i);
            break;

        case TokenType::OPERATOR:
            if (tok.value == "=") {
                handleAssignment(i);
            } else if ((tok.value == "&" || tok.value == "|") &&
                       i + 1 < n &&
                       m_tokens[i + 1].type  == TokenType::OPERATOR &&
                       m_tokens[i + 1].value == tok.value) {
                // && and || arrive as two single-character tokens (see PhpLexer.h).
                ++m_result.cyclomaticComplexity;
                ++i;
            } else if (tok.value == "?") {
                // A ternary, or the first half of ??. The nullable-type '?' is PUNCTUATION.
                ++m_result.cyclomaticComplexity;
                if (i + 1 < n && php::isOp(m_tokens[i + 1], "?")) ++i;
            }
            break;

        default:
            break;
        }
    }

    // Truncated source: close whatever is still open at the last line seen.
    while (!m_fnStack.empty()) {
        PendingFunction& pf = m_fnStack.back();
        pf.info.endLine = lastLine;
        m_result.variableCount += static_cast<int>(pf.variables.size());
        m_result.functions.push_back(pf.info);
        m_fnStack.pop_back();
    }
}

void PhpParser::handleKeyword(std::size_t idx) {
    const std::string& v = m_tokens[idx].value;

    if (v == "for" || v == "foreach" || v == "while") {
        ++m_result.loopCount;
        ++m_result.cyclomaticComplexity;

    } else if (v == "if" || v == "elseif" || v == "switch" || v == "match") {
        ++m_result.conditionCount;
        ++m_result.cyclomaticComplexity;

    } else if (v == "case" || v == "and" || v == "or" || v == "xor") {
        ++m_result.cyclomaticComplexity;

    } else if (v == "catch") {
        ++m_result.cyclomaticComplexity;

    } else if (v == "try") {
        ++m_result.tryCatchCount;

    } else if (v == "function") {
        tryBeginFunction(idx);

    } else if (v == "class" || v == "interface" || v == "trait" || v == "enum") {
        handleTypeDecl(idx);

    } else if (v == "namespace") {
        handleNamespace(idx);

    } else if (v == "use") {
        handleUse(idx);

    } else if (v == "require" || v == "require_once" || v == "include" || v == "include_once") {
        handleInclude(idx);
    }
}

std::string PhpParser::closureName(std::size_t funcIdx) const {
    // `$name = function`, `$name = static function`
    std::size_t p = php::prevSig(m_tokens, funcIdx);
    if (p != kNone && php::isKeyword(m_tokens[p], "static")) p = php::prevSig(m_tokens, p);
    if (p != kNone && php::isOp(m_tokens[p], "=")) {
        const std::size_t v = php::prevSig(m_tokens, p);
        if (v != kNone && php::isVariable(m_tokens[v])) return m_tokens[v].value.substr(1);
    }
    return "<anonymous>";
}

void PhpParser::tryBeginFunction(std::size_t funcIdx) {
    php::FuncHead head;
    if (!php::parseFuncHead(m_tokens, funcIdx, head)) return;

    PendingFunction pf;
    if (head.nameIdx != kNone) {
        const std::string& name = m_tokens[head.nameIdx].value;
        const bool isMethod = !m_classStack.empty() &&
                              m_braceAnalyzer.depth() == m_classStack.back().bodyDepth;
        const std::string& cls = isMethod ? m_classStack.back().name : std::string();
        pf.info.name = cls.empty() ? name : cls + "::" + name;
    } else {
        pf.info.name = closureName(funcIdx);
    }
    pf.info.startLine = m_tokens[funcIdx].line;
    pf.bodyBraceDepth = m_braceAnalyzer.depth() + 1;
    m_fnStack.push_back(std::move(pf));
}

// Index of the '{' that opens a class-like body, scanning from just after the keyword; kNone when
// a ';' or the end comes first.
std::size_t PhpParser::findClassBody(std::size_t fromIdx) const {
    const std::size_t n = m_tokens.size();
    for (std::size_t j = fromIdx; j < n; ++j) {
        const Token& t = m_tokens[j];
        if (t.type == TokenType::OPEN_BRACE) return j;
        if (t.type == TokenType::OPEN_PAREN || t.type == TokenType::OPEN_BRACKET) {
            const std::size_t close = php::matchClose(m_tokens, j);
            if (close >= n) return kNone;
            j = close;
            continue;
        }
        if (t.type == TokenType::SEMICOLON || t.type == TokenType::END_OF_FILE) return kNone;
    }
    return kNone;
}

void PhpParser::handleTypeDecl(std::size_t kwIdx) {
    const std::string& kw = m_tokens[kwIdx].value;
    const std::size_t nameIdx = php::nextSig(m_tokens, kwIdx);
    const bool named = nameIdx != kNone &&
                       m_tokens[nameIdx].type == TokenType::IDENTIFIER &&
                       !php::isVariable(m_tokens[nameIdx]);

    const std::size_t body = findClassBody(kwIdx + 1);
    if (body != kNone) m_classBodies[body] = named ? m_tokens[nameIdx].value : std::string();

    if (!named) return;  // `new class { }`
    ClassInfo ci;
    ci.name = m_tokens[nameIdx].value;
    ci.line = m_tokens[nameIdx].line;
    ci.kind = (kw == "enum") ? ClassInfo::Kind::ENUM : ClassInfo::Kind::CLASS;
    m_result.classes.push_back(std::move(ci));
}

void PhpParser::handleNamespace(std::size_t kwIdx) {
    const std::size_t j = php::nextSig(m_tokens, kwIdx);
    if (j == kNone || m_tokens[j].type != TokenType::IDENTIFIER) return;  // `namespace { }`
    std::string name = m_tokens[j].value;
    if (!name.empty() && name.front() == '\\') name.erase(0, 1);
    if (std::find(m_result.namespaces.begin(), m_result.namespaces.end(), name) == m_result.namespaces.end()) {
        m_result.namespaces.push_back(std::move(name));
    }
}

void PhpParser::addImport(std::string name) {
    if (!name.empty() && name.front() == '\\') name.erase(0, 1);
    if (name.empty()) return;
    ++m_result.includeCount;
    m_result.includeTargets.push_back(std::move(name));
}

void PhpParser::handleUse(std::size_t kwIdx) {
    const std::size_t n = m_tokens.size();
    std::size_t k = php::nextSig(m_tokens, kwIdx);
    if (k == kNone) return;

    // function () use ($x) { }
    if (m_tokens[k].type == TokenType::OPEN_PAREN) return;
    // class Foo { use SomeTrait; }
    if (!m_classStack.empty() && m_braceAnalyzer.depth() == m_classStack.back().bodyDepth) return;

    // Skips `as Alias`, returning the index to continue from.
    const auto skipAlias = [&](std::size_t after) {
        const std::size_t a = php::nextSig(m_tokens, after);
        if (a != kNone && php::isKeyword(m_tokens[a], "as")) {
            const std::size_t alias = php::nextSig(m_tokens, a);
            return alias == kNone ? a + 1 : alias + 1;
        }
        return after + 1;
    };

    while (k < n && m_tokens[k].type != TokenType::SEMICOLON && m_tokens[k].type != TokenType::END_OF_FILE) {
        const Token& t = m_tokens[k];
        if (!php::isSignificant(t) || php::isKeyword(t, "function") || php::isKeyword(t, "const") ||
            php::isComma(t)) {
            ++k;
            continue;
        }
        if (t.type != TokenType::IDENTIFIER) { ++k; continue; }

        // Group: use A\B\{C, D as E, F\G};
        const std::size_t bs = php::nextSig(m_tokens, k);
        const std::size_t brace = (bs != kNone && m_tokens[bs].type == TokenType::PUNCTUATION && m_tokens[bs].value == "\\")
                                      ? php::nextSig(m_tokens, bs) : kNone;
        if (brace != kNone && m_tokens[brace].type == TokenType::OPEN_BRACE) {
            std::string prefix = t.value;
            if (!prefix.empty() && prefix.front() == '\\') prefix.erase(0, 1);
            const std::size_t close = php::matchClose(m_tokens, brace);
            const std::size_t end = std::min(close, n);
            for (std::size_t g = brace + 1; g < end; ++g) {
                const Token& e = m_tokens[g];
                if (e.type != TokenType::IDENTIFIER) continue;
                // An alias follows `as`; skip it.
                const std::size_t before = php::prevSig(m_tokens, g);
                if (before != kNone && php::isKeyword(m_tokens[before], "as")) continue;
                addImport(prefix + "\\" + e.value);
            }
            k = (close >= n) ? n : close + 1;
            continue;
        }

        addImport(t.value);
        k = skipAlias(k);
    }
}

void PhpParser::handleInclude(std::size_t kwIdx) {
    const std::size_t n = m_tokens.size();
    std::string path;
    bool dynamic = false, sawLiteral = false;

    for (std::size_t k = kwIdx + 1; k < n; ++k) {
        const Token& t = m_tokens[k];
        if (t.type == TokenType::SEMICOLON || t.type == TokenType::END_OF_FILE) break;
        if (!php::isSignificant(t)) continue;

        if (t.type == TokenType::STRING_LITERAL) {
            if (isInterpolated(t.value)) { dynamic = true; break; }
            path += unquote(t.value);
            sawLiteral = true;
        } else if (php::isVariable(t)) {
            dynamic = true;
            break;
        } else if (t.type == TokenType::IDENTIFIER) {
            const std::size_t nx = php::nextSig(m_tokens, k);
            const bool call = nx != kNone && m_tokens[nx].type == TokenType::OPEN_PAREN;
            const std::string low = lowered(t.value);
            if (call && low != "dirname" && low != "realpath") { dynamic = true; break; }
        }
    }
    if (dynamic || !sawLiteral) return;

    while (!path.empty() && path.front() == '/') path.erase(0, 1);
    if (path.empty()) return;
    ++m_result.includeCount;
    m_result.includeTargets.push_back(std::move(path));
}

void PhpParser::handleAssignment(std::size_t eqIdx) {
    const std::size_t n = m_tokens.size();
    // `==` and `===` arrive as consecutive '=' tokens.
    const std::size_t nx = php::nextSig(m_tokens, eqIdx);
    if (nx != kNone && php::isOp(m_tokens[nx], "=")) return;

    const std::size_t v = php::prevSig(m_tokens, eqIdx);
    if (v == kNone || !php::isVariable(m_tokens[v]) || m_tokens[v].value == "$this") return;
    const std::size_t before = php::prevSig(m_tokens, v);
    if (before != kNone && (php::isOp(m_tokens[before], "->") || php::isOp(m_tokens[before], "?->") ||
                            php::isOp(m_tokens[before], "::"))) return;   // Foo::$count = 1
    (void)n;

    if (!m_fnStack.empty()) m_fnStack.back().variables.insert(m_tokens[v].value);
    else                    m_fileVariables.insert(m_tokens[v].value);
}

int PhpParser::countTodos(const std::string& text) const {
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
