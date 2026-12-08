#include "rules/PhpRules.h"

#include "parser/PhpSyntax.h"

#include <algorithm>
#include <array>
#include <cctype>
#include <cstddef>
#include <initializer_list>
#include <utility>

namespace cma {

namespace {

constexpr int kLongFunctionThreshold = 100;
constexpr int kDeepNestingThreshold  = 6;
constexpr std::size_t kNpos = php::kNone;

using php::isComma;
using php::isOp;
using php::isSignificant;
using php::isVariable;
using php::nextSig;
using php::prevSig;

// ---------------------------------------------------------------------------------- violations

Violation makeViolation(const std::string& path, int line, const std::string& ruleId,
                         std::string message, const std::string& severity) {
    Violation v;
    v.path = path; v.line = line; v.ruleId = ruleId; v.language = "php";
    v.message = std::move(message); v.severity = severity;
    return v;
}

Violation makeSecurityViolation(const std::string& path, int line, const std::string& ruleId,
                                  std::string message, const std::string& severity) {
    Violation v = makeViolation(path, line, ruleId, std::move(message), severity);
    v.category = "security";
    return v;
}

// ------------------------------------------------------------------------------ token helpers

std::string lowered(const std::string& s) {
    std::string out;
    out.reserve(s.size());
    for (char c : s) out += static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
    return out;
}

bool inSet(const std::string& v, std::initializer_list<const char*> names) {
    for (const char* n : names) {
        if (v == n) return true;
    }
    return false;
}

bool isOpener(TokenType t) {
    return t == TokenType::OPEN_PAREN || t == TokenType::OPEN_BRACKET || t == TokenType::OPEN_BRACE;
}
bool isCloser(TokenType t) {
    return t == TokenType::CLOSE_PAREN || t == TokenType::CLOSE_BRACKET || t == TokenType::CLOSE_BRACE;
}

// Top-level arguments of the call whose '(' is at `open`: [first, last) token-index ranges of the
// significant tokens, split on commas at depth 1. Empty when the parentheses never close.
std::vector<std::pair<std::size_t, std::size_t>> callArgs(const std::vector<Token>& t, std::size_t open) {
    std::vector<std::pair<std::size_t, std::size_t>> args;
    const std::size_t close = php::matchClose(t, open);
    if (close >= t.size()) return args;
    int depth = 0;
    std::size_t start = kNpos, last = kNpos;
    for (std::size_t i = open + 1; i < close; ++i) {
        const Token& k = t[i];
        if (!isSignificant(k)) continue;
        if (depth == 0 && isComma(k)) {
            if (start != kNpos) args.emplace_back(start, last + 1);
            start = kNpos;
            continue;
        }
        if (start == kNpos) start = i;
        last = i;
        if (isOpener(k.type)) ++depth;
        if (isCloser(k.type)) --depth;
    }
    if (start != kNpos) args.emplace_back(start, last + 1);
    return args;
}

// The lower-cased name of a plain function call `name(` at tokens[i]: not a method (`->name(`,
// `::name(`), not a declaration (`function name(`), not `new Name(`, and not a namespaced name
// (`Acme\exec(` is the project's own function). A leading backslash (`\exec(`) is ignored.
std::string callName(const std::vector<Token>& t, std::size_t i) {
    if (t[i].type != TokenType::IDENTIFIER || isVariable(t[i])) return "";
    const std::size_t open = nextSig(t, i);
    if (open == kNpos || t[open].type != TokenType::OPEN_PAREN) return "";
    const std::size_t p = prevSig(t, i);
    if (p != kNpos) {
        if (isOp(t[p], "->") || isOp(t[p], "?->") || isOp(t[p], "::")) return "";
        if (t[p].type == TokenType::KEYWORD &&
            inSet(t[p].value, {"function", "new", "class", "interface", "trait", "enum", "extends", "implements", "const", "instanceof"})) return "";
        if (isOp(t[p], "&")) {   // function &name(
            const std::size_t pp = prevSig(t, p);
            if (pp != kNpos && php::isKeyword(t[pp], "function")) return "";
        }
    }
    std::string name = t[i].value;
    if (!name.empty() && name.front() == '\\') name.erase(0, 1);
    if (name.find('\\') != std::string::npos) return "";
    return lowered(name);
}

// The lower-cased name of a method or static call `->name(` / `::name(` at tokens[i].
std::string methodName(const std::vector<Token>& t, std::size_t i) {
    if (t[i].type != TokenType::IDENTIFIER || isVariable(t[i])) return "";
    const std::size_t open = nextSig(t, i);
    if (open == kNpos || t[open].type != TokenType::OPEN_PAREN) return "";
    const std::size_t p = prevSig(t, i);
    if (p == kNpos) return "";
    if (!(isOp(t[p], "->") || isOp(t[p], "?->") || isOp(t[p], "::"))) return "";
    return lowered(t[i].value);
}

bool isPlainFalse(const Token& t) {
    return (t.type == TokenType::IDENTIFIER && lowered(t.value) == "false") ||
           (t.type == TokenType::NUMBER_LITERAL && t.value == "0");
}

// ------------------------------------------------------------------------------ text helpers

// The text of a string literal token without its delimiters. Heredoc / nowdoc lose the opening
// line and the closing identifier.
std::string literalText(const std::string& raw) {
    if (raw.size() >= 2 && (raw.front() == '\'' || raw.front() == '"' || raw.front() == '`') &&
        raw.back() == raw.front()) {
        return raw.substr(1, raw.size() - 2);
    }
    if (raw.rfind("<<<", 0) == 0) {
        const std::size_t nl = raw.find('\n');
        if (nl == std::string::npos) return "";
        const std::size_t last = raw.rfind('\n');
        return last > nl ? raw.substr(nl + 1, last - nl - 1) : "";
    }
    return raw;
}

bool isNowdoc(const std::string& raw) {
    if (raw.rfind("<<<", 0) != 0) return false;
    std::size_t i = 3;
    while (i < raw.size() && (raw[i] == ' ' || raw[i] == '\t')) ++i;
    return i < raw.size() && raw[i] == '\'';
}

// Does a double-quoted / backtick / heredoc literal interpolate a variable? Interpolating
// `$wpdb->prefix` is how WordPress writes table names and is not treated as user input.
bool hasInterpolation(const std::string& raw) {
    if (raw.empty() || raw.front() == '\'' || isNowdoc(raw)) return false;
    const std::string s = literalText(raw);
    for (std::size_t i = 0; i + 1 < s.size(); ++i) {
        if (s[i] == '\\') { ++i; continue; }
        const bool braced = s[i] == '{' && s[i + 1] == '$';
        const bool plain  = s[i] == '$' && (std::isalpha(static_cast<unsigned char>(s[i + 1])) || s[i + 1] == '_');
        if (!braced && !plain) continue;
        const std::size_t from = braced ? i + 1 : i;
        if (s.compare(from, 7, "$wpdb->") == 0) continue;
        return true;
    }
    return false;
}

bool hasTicketReference(const std::string& text) {
    for (std::size_t i = 0; i < text.size(); ++i) {
        if (text[i] == '#' && i + 1 < text.size() &&
            std::isdigit(static_cast<unsigned char>(text[i + 1]))) {
            return true;
        }
    }
    for (std::size_t i = 0; i < text.size(); ++i) {
        if (std::isupper(static_cast<unsigned char>(text[i]))) {
            std::size_t j = i;
            while (j < text.size() && std::isupper(static_cast<unsigned char>(text[j]))) ++j;
            if (j < text.size() && text[j] == '-' && j + 1 < text.size() &&
                std::isdigit(static_cast<unsigned char>(text[j + 1]))) {
                return true;
            }
            i = j;
        }
    }
    return false;
}

bool isSuspiciousSecretName(const std::string& name) {
    const std::string lower = lowered(name);
    static const std::array<const char*, 9> needles = {
        "password", "passwd", "secret", "apikey", "api_key",
        "accesskey", "access_key", "authtoken", "auth_token"
    };
    for (const char* needle : needles) {
        if (lower.find(needle) != std::string::npos) return true;
    }
    return false;
}

// A credential has no spaces and is more than a few characters; "Enter your password: " is prose.
// A value that is only the key's own name, or a validation rule ("required|min:8"), is not one.
bool isPlausibleSecretLiteral(const std::string& raw, const std::string& keyName) {
    if (raw.empty() || (raw.front() != '\'' && raw.front() != '"')) return false;
    if (hasInterpolation(raw)) return false;
    const std::string inner = literalText(raw);
    if (inner.size() < 6) return false;
    for (char c : inner) {
        if (std::isspace(static_cast<unsigned char>(c)) || c == '|') return false;
    }
    return lowered(inner) != lowered(keyName);
}

// SQL text, judged on one string-literal piece.
bool looksLikeSql(const std::string& rawLiteral) {
    std::string s = lowered(literalText(rawLiteral));
    const std::size_t first = s.find_first_not_of(" \t\r\n");
    if (first == std::string::npos) return false;
    s = s.substr(first);
    for (const char* kw : {"select ", "insert ", "update ", "delete ", "replace ", "with "}) {
        if (s.compare(0, std::char_traits<char>::length(kw), kw) == 0) return true;
    }
    return s.find(" where ") != std::string::npos || s.find(" from ") != std::string::npos;
}

// 0666, 0o777, 0662 ... : an octal literal with the "other" write bit set.
bool isWorldWritableMode(const std::string& literal) {
    std::string v;
    for (char c : literal) {
        if (c != '_') v += c;
    }
    std::size_t i = 0;
    if (v.size() >= 2 && v[0] == '0' && (v[1] == 'o' || v[1] == 'O')) i = 2;
    else if (!v.empty() && v[0] == '0') i = 1;
    else return false;
    if (i >= v.size()) return false;
    unsigned mode = 0;
    for (; i < v.size(); ++i) {
        if (v[i] < '0' || v[i] > '7') return false;
        mode = mode * 8 + static_cast<unsigned>(v[i] - '0');
        if (mode > 07777) return false;
    }
    return (mode & 02u) != 0;
}

bool isUserInputVariable(const Token& tok) {
    return tok.type == TokenType::IDENTIFIER &&
           inSet(tok.value, {"$_GET", "$_POST", "$_REQUEST", "$_COOKIE"});
}

// ---------------------------------------------------------------------------- individual rules

// `$password = "x"`.
void checkSecretVariable(const std::vector<Token>& t, std::size_t i, const std::string& path,
                         std::vector<Violation>& out) {
    if (!isVariable(t[i]) || !isSuspiciousSecretName(t[i].value)) return;
    const std::size_t eq = nextSig(t, i);
    if (eq == kNpos || !isOp(t[eq], "=")) return;
    const std::size_t after = nextSig(t, eq);
    if (after == kNpos || isOp(t[after], "=")) return;               // '==' compares

    const std::string name = t[i].value.substr(1);
    if (t[after].type != TokenType::STRING_LITERAL || !isPlausibleSecretLiteral(t[after].value, name)) return;
    const std::size_t end = nextSig(t, after);
    const bool terminated = end == kNpos || t[end].type == TokenType::SEMICOLON || isComma(t[end]) ||
                            t[end].type == TokenType::CLOSE_PAREN || t[end].type == TokenType::CLOSE_BRACKET ||
                            t[end].type == TokenType::END_OF_FILE;
    if (!terminated) return;
    out.push_back(makeSecurityViolation(path, t[i].line, "php-sec-hardcoded-secret",
        "'" + t[i].value + "' is assigned a string literal that looks like a credential "
        "-- review whether this should come from a secret store or environment variable instead",
        "warning"));
}

// `->password = "x"`, `const API_KEY = "x"`.
void checkSecretName(const std::vector<Token>& t, std::size_t i, const std::string& path,
                     std::vector<Violation>& out) {
    if (t[i].type != TokenType::IDENTIFIER || isVariable(t[i]) || !isSuspiciousSecretName(t[i].value)) return;
    const std::size_t p = prevSig(t, i);
    if (p == kNpos) return;
    const bool member = isOp(t[p], "->") || isOp(t[p], "?->");
    const bool constant = php::isKeyword(t[p], "const");
    if (!member && !constant) return;
    const std::size_t eq = nextSig(t, i);
    if (eq == kNpos || !isOp(t[eq], "=")) return;
    const std::size_t v = nextSig(t, eq);
    if (v == kNpos || isOp(t[v], "=")) return;
    if (t[v].type != TokenType::STRING_LITERAL || !isPlausibleSecretLiteral(t[v].value, t[i].value)) return;
    const std::size_t end = nextSig(t, v);
    if (end != kNpos && t[end].type != TokenType::SEMICOLON && !isComma(t[end])) return;
    out.push_back(makeSecurityViolation(path, t[i].line, "php-sec-hardcoded-secret",
        "'" + t[i].value + "' is assigned a string literal that looks like a credential "
        "-- review whether this should come from a secret store or environment variable instead",
        "warning"));
}

// `'password' => "x"` and define('DB_PASSWORD', "x").
void checkSecretKey(const std::vector<Token>& t, std::size_t i, const std::string& path,
                    std::vector<Violation>& out) {
    if (t[i].type != TokenType::STRING_LITERAL || hasInterpolation(t[i].value)) return;
    const std::string key = literalText(t[i].value);
    if (!isSuspiciousSecretName(key)) return;
    if (t[i].value.front() != '\'' && t[i].value.front() != '"') return;
    const std::size_t arrow = nextSig(t, i);
    if (arrow == kNpos || !isOp(t[arrow], "=>")) return;
    const std::size_t v = nextSig(t, arrow);
    if (v == kNpos || t[v].type != TokenType::STRING_LITERAL || !isPlausibleSecretLiteral(t[v].value, key)) return;
    const std::size_t end = nextSig(t, v);
    const bool terminated = end == kNpos || isComma(t[end]) || t[end].type == TokenType::CLOSE_BRACKET ||
                            t[end].type == TokenType::CLOSE_PAREN || t[end].type == TokenType::SEMICOLON;
    if (!terminated) return;
    out.push_back(makeSecurityViolation(path, t[i].line, "php-sec-hardcoded-secret",
        "The key '" + key + "' is set to a string literal that looks like a credential "
        "-- review whether this should come from a secret store or environment variable instead",
        "warning"));
}

void checkDefineSecret(const std::vector<Token>& t, std::size_t i, const std::string& path,
                       std::vector<Violation>& out) {
    if (callName(t, i) != "define") return;
    const auto args = callArgs(t, nextSig(t, i));
    if (args.size() < 2) return;
    const auto [ka, kb] = args[0];
    const auto [va, vb] = args[1];
    if (kb - ka != 1 || t[ka].type != TokenType::STRING_LITERAL || hasInterpolation(t[ka].value)) return;
    const std::string key = literalText(t[ka].value);
    if (!isSuspiciousSecretName(key)) return;
    if (vb - va != 1 || t[va].type != TokenType::STRING_LITERAL || !isPlausibleSecretLiteral(t[va].value, key)) return;
    out.push_back(makeSecurityViolation(path, t[i].line, "php-sec-hardcoded-secret",
        "define('" + key + "', ...) sets a constant named like a credential to a string literal "
        "-- review whether this should come from a secret store or environment variable instead",
        "warning"));
}

bool hasSanitizerCall(const std::vector<Token>& t, std::size_t a, std::size_t b,
                      std::initializer_list<const char*> names) {
    for (std::size_t k = a; k < b; ++k) {
        if (t[k].type != TokenType::IDENTIFIER || isVariable(t[k])) continue;
        const std::string low = lowered(t[k].value);
        if (inSet(low, names)) return true;
    }
    return false;
}

void checkCommandExec(const std::vector<Token>& t, std::size_t i, const std::string& path,
                      std::vector<Violation>& out) {
    const std::string name = callName(t, i);
    if (!inSet(name, {"exec", "shell_exec", "system", "passthru", "popen", "proc_open", "pcntl_exec"})) return;
    const auto args = callArgs(t, nextSig(t, i));
    if (args.empty()) return;
    const auto [a, b] = args[0];

    // proc_open(['prog', $arg]) with an array runs no shell.
    if (t[a].type == TokenType::OPEN_BRACKET || php::isKeyword(t[a], "array")) return;
    if (hasSanitizerCall(t, a, b, {"escapeshellarg", "escapeshellcmd"})) return;

    bool dynamic = false;
    for (std::size_t k = a; k < b; ++k) {
        if (isVariable(t[k]) || (t[k].type == TokenType::STRING_LITERAL && hasInterpolation(t[k].value))) {
            dynamic = true;
            break;
        }
    }
    if (!dynamic) return;
    out.push_back(makeSecurityViolation(path, t[i].line, "php-sec-command-exec",
        t[i].value + "(...) builds the command from a variable -- if any part of it is untrusted, an "
        "attacker adds commands of their own; use a fixed command, escapeshellarg() on every value, "
        "or proc_open with an argument array", "warning"));
}

void checkBacktick(const Token& tok, const std::string& path, std::vector<Violation>& out) {
    if (tok.type != TokenType::STRING_LITERAL || tok.value.empty() || tok.value.front() != '`') return;
    if (!hasInterpolation(tok.value)) return;
    out.push_back(makeSecurityViolation(path, tok.line, "php-sec-command-exec",
        "A `backtick` command interpolates a variable -- if any part of it is untrusted, an attacker "
        "adds commands of their own; use escapeshellarg() on every value or avoid the shell", "warning"));
}

void checkEval(const std::vector<Token>& t, std::size_t i, const std::string& path,
               std::vector<Violation>& out) {
    const std::string name = callName(t, i);
    if (name != "eval" && name != "create_function") return;
    out.push_back(makeSecurityViolation(path, t[i].line, "php-sec-eval",
        name + "(...) runs a string as PHP code -- if any part of it can come from a user, a file or "
        "the network, an attacker runs their own code with the application's permissions", "warning"));
}

// $db->query("SELECT ... " . $id), mysqli_query($c, "SELECT ... $id"), $wpdb->get_results("... $x").
void checkSqlConcat(const std::vector<Token>& t, std::size_t i, const std::string& path,
                    std::vector<Violation>& out) {
    std::string name = callName(t, i);
    bool rawStyle = false;
    if (!name.empty()) {
        if (!inSet(name, {"mysqli_query", "mysql_query", "mysqli_real_query", "mysqli_multi_query",
                          "mysqli_prepare", "pg_query", "pg_prepare", "sqlite_query", "sqlite_exec"})) return;
    } else {
        name = methodName(t, i);
        if (!inSet(name, {"query", "exec", "prepare", "real_query", "multi_query", "get_results", "get_row",
                          "get_var", "get_col", "statement", "unprepared", "raw", "whereraw", "selectraw",
                          "orderbyraw", "havingraw"})) return;
        rawStyle = name.size() >= 3 && name.compare(name.size() - 3, 3, "raw") == 0;
    }

    bool flagged = false;
    for (const auto& [a, b] : callArgs(t, nextSig(t, i))) {
        bool sqlLiteral = false, interpolated = false, plus = false, operand = false;
        int depth = 0;
        for (std::size_t k = a; k < b; ++k) {
            const Token& k0 = t[k];
            if (!isSignificant(k0)) continue;
            if (isOpener(k0.type)) { ++depth; continue; }
            if (isCloser(k0.type)) { --depth; continue; }
            if (depth != 0) continue;
            if (k0.type == TokenType::STRING_LITERAL) {
                if (rawStyle || looksLikeSql(k0.value)) {
                    sqlLiteral = true;
                    if (hasInterpolation(k0.value)) interpolated = true;
                }
            } else if (isOp(k0, ".")) {
                plus = true;
            } else if (isVariable(k0)) {
                // `$wpdb->prefix` and `$this->table` read a property, not request data.
                const std::size_t nx = nextSig(t, k);
                if (nx == kNpos || !(isOp(t[nx], "->") || isOp(t[nx], "?->") || isOp(t[nx], "::"))) operand = true;
            }
        }
        if (sqlLiteral && (interpolated || (plus && operand))) { flagged = true; break; }
    }
    if (!flagged) return;
    out.push_back(makeSecurityViolation(path, t[i].line, "php-sec-sql-string-concat",
        "SQL passed to " + t[i].value + "(...) is built by string concatenation or variable interpolation -- "
        "use prepared statements with bound parameters instead", "warning"));
}

void checkUnserialize(const std::vector<Token>& t, std::size_t i, const std::string& path,
                      std::vector<Violation>& out) {
    if (callName(t, i) != "unserialize") return;
    const std::size_t open = nextSig(t, i);
    const auto args = callArgs(t, open);
    if (args.empty()) return;
    const auto [a, b] = args[0];
    if (b - a == 1 && t[a].type == TokenType::STRING_LITERAL && !hasInterpolation(t[a].value)) return;
    const std::size_t close = php::matchClose(t, open);
    for (std::size_t k = open; k < close && k < t.size(); ++k) {
        if (t[k].type == TokenType::STRING_LITERAL && literalText(t[k].value) == "allowed_classes") return;
    }
    out.push_back(makeSecurityViolation(path, t[i].line, "php-sec-unserialize",
        "unserialize(...) on data that is not a literal -- an attacker who controls the string can "
        "instantiate any loaded class (object injection); pass ['allowed_classes' => false] or use "
        "json_decode", "warning"));
}

void checkFileInclusion(const std::vector<Token>& t, std::size_t i, const std::string& path,
                        std::vector<Violation>& out) {
    if (!(php::isKeyword(t[i], "include") || php::isKeyword(t[i], "include_once") ||
          php::isKeyword(t[i], "require") || php::isKeyword(t[i], "require_once"))) return;
    bool variable = false, request = false;
    for (std::size_t k = i + 1; k < t.size(); ++k) {
        if (t[k].type == TokenType::SEMICOLON || t[k].type == TokenType::END_OF_FILE) break;
        if (isVariable(t[k])) {
            variable = true;
            if (isUserInputVariable(t[k]) || t[k].value == "$_SERVER" || t[k].value == "$_FILES") request = true;
        }
    }
    if (!variable) return;
    out.push_back(makeSecurityViolation(path, t[i].line, "php-sec-file-inclusion",
        t[i].value + " takes its path from a variable" +
        std::string(request ? " fed by request data" : "") +
        " -- an attacker who controls it can include any file (or, with allow_url_include, a remote "
        "one); use a fixed path or an allowlist", "warning"));
}

void checkXssEcho(const std::vector<Token>& t, std::size_t i, const std::string& path,
                  std::vector<Violation>& out) {
    if (!(php::isKeyword(t[i], "echo") || php::isKeyword(t[i], "print"))) return;
    std::size_t end = i + 1;
    bool input = false;
    while (end < t.size() && t[end].type != TokenType::SEMICOLON && t[end].type != TokenType::END_OF_FILE) {
        if (isUserInputVariable(t[end])) input = true;
        ++end;
    }
    if (!input) return;
    if (hasSanitizerCall(t, i + 1, end, {"htmlspecialchars", "htmlentities", "esc_html", "esc_attr", "esc_url",
                                         "esc_js", "e", "h", "strip_tags", "intval", "floatval", "absint",
                                         "json_encode", "urlencode", "rawurlencode", "number_format",
                                         "filter_var", "filter_input", "sanitize_text_field", "wp_kses",
                                         "wp_kses_post"})) return;
    for (std::size_t k = i + 1; k + 1 < end; ++k) {          // a cast: (int) $_GET['id']
        if (t[k].type == TokenType::IDENTIFIER && inSet(lowered(t[k].value), {"int", "integer", "float", "double"}) &&
            t[k - 1].type == TokenType::OPEN_PAREN && t[k + 1].type == TokenType::CLOSE_PAREN) return;
    }
    out.push_back(makeSecurityViolation(path, t[i].line, "php-sec-xss-echo",
        t[i].value + " writes request data into the page with no escaping -- an attacker can inject "
        "script (cross-site scripting); wrap it in htmlspecialchars($value, ENT_QUOTES, 'UTF-8')",
        "warning"));
}

void checkWeakHash(const std::vector<Token>& t, std::size_t i, const std::string& path,
                   std::vector<Violation>& out) {
    const std::string name = callName(t, i);
    if (name.empty()) return;
    std::string algo;
    if (inSet(name, {"md5", "sha1", "md5_file", "sha1_file"})) {
        algo = name.compare(0, 3, "md5") == 0 ? "md5" : "sha1";
    } else if (inSet(name, {"hash", "hash_file", "hash_hmac", "hash_init"})) {
        const auto args = callArgs(t, nextSig(t, i));
        if (args.empty()) return;
        const auto [a, b] = args[0];
        if (b - a != 1 || t[a].type != TokenType::STRING_LITERAL) return;
        const std::string v = lowered(literalText(t[a].value));
        if (v != "md5" && v != "sha1") return;
        algo = v;
    } else {
        return;
    }
    out.push_back(makeSecurityViolation(path, t[i].line, "php-sec-weak-hash",
        t[i].value + "(...) uses " + algo + ", a broken/weak hash -- avoid it for passwords, signatures, "
        "or integrity checks that need collision resistance", "info"));
}

void checkInsecureTls(const std::vector<Token>& t, std::size_t i, const std::string& path,
                      std::vector<Violation>& out) {
    std::string what;
    std::size_t valueIdx = kNpos;

    if (t[i].type == TokenType::IDENTIFIER && inSet(t[i].value, {"CURLOPT_SSL_VERIFYPEER", "CURLOPT_SSL_VERIFYHOST"})) {
        const std::size_t sep = nextSig(t, i);
        if (sep == kNpos || !(isOp(t[sep], "=>") || isComma(t[sep]))) return;
        valueIdx = nextSig(t, sep);
        what = t[i].value;
    } else if (t[i].type == TokenType::STRING_LITERAL && !t[i].value.empty() &&
               (t[i].value.front() == '\'' || t[i].value.front() == '"') &&
               inSet(literalText(t[i].value), {"verify_peer", "verify_peer_name", "verify"})) {
        const std::size_t sep = nextSig(t, i);
        if (sep == kNpos || !isOp(t[sep], "=>")) return;
        valueIdx = nextSig(t, sep);
        what = literalText(t[i].value);
        // Guzzle's 'verify' accepts only false to turn checking off; 0 would be a path.
        if (what == "verify" && !(valueIdx != kNpos && t[valueIdx].type == TokenType::IDENTIFIER &&
                                  lowered(t[valueIdx].value) == "false")) return;
    } else {
        return;
    }
    if (valueIdx == kNpos || !isPlainFalse(t[valueIdx])) return;
    out.push_back(makeSecurityViolation(path, t[i].line, "php-sec-insecure-tls",
        what + " is switched off -- the TLS connection no longer checks the server's certificate, so "
        "anyone on the network path can impersonate it", "warning"));
}

void checkWorldWritable(const std::vector<Token>& t, std::size_t i, const std::string& path,
                        std::vector<Violation>& out) {
    const std::string name = callName(t, i);
    if (name != "chmod" && name != "mkdir") return;
    for (const auto& [a, b] : callArgs(t, nextSig(t, i))) {
        if (b - a != 1 || t[a].type != TokenType::NUMBER_LITERAL || !isWorldWritableMode(t[a].value)) continue;
        out.push_back(makeSecurityViolation(path, t[i].line, "php-sec-world-writable-perm",
            t[i].value + "(...) uses mode " + t[a].value + ", which any user on the machine can write "
            "-- use 0644 for files and 0755 for directories, or tighter", "warning"));
        return;
    }
}

// `catch (...) {` immediately followed by `}`. A comment inside means someone decided to ignore
// the error on purpose, so only an empty body is reported (same convention as java-empty-catch-block).
void checkEmptyCatch(const std::vector<Token>& t, std::size_t i, const std::string& path,
                     std::vector<Violation>& out) {
    if (!php::isKeyword(t[i], "catch")) return;
    const std::size_t open = nextSig(t, i);
    if (open == kNpos || t[open].type != TokenType::OPEN_PAREN) return;
    const std::size_t close = php::matchClose(t, open);
    if (close >= t.size()) return;
    const std::size_t brace = nextSig(t, close);
    if (brace == kNpos || t[brace].type != TokenType::OPEN_BRACE) return;
    std::size_t k = brace + 1;
    while (k < t.size() && t[k].type == TokenType::NEWLINE) ++k;
    if (k >= t.size() || t[k].type != TokenType::CLOSE_BRACE) return;
    out.push_back(makeViolation(path, t[i].line, "php-empty-catch-block",
        "Empty catch block -- the exception is caught and silently ignored; handle it, log it, or say "
        "why it is safe to ignore", "warning"));
}

} // anonymous namespace

std::vector<Violation> checkPhpRules(const std::string& path, const std::vector<Token>& tokens,
                                     const FileMetrics& fm) {
    std::vector<Violation> out;
    const std::size_t n = tokens.size();

    int randCalls = 0, firstRandLine = 0;
    bool secureRandom = false;
    int lastSuppressLine = 0;

    for (std::size_t i = 0; i < n; ++i) {
        const Token& tok = tokens[i];

        switch (tok.type) {
        case TokenType::KEYWORD:
            checkFileInclusion(tokens, i, path, out);
            checkXssEcho(tokens, i, path, out);
            checkEmptyCatch(tokens, i, path, out);
            break;

        case TokenType::STRING_LITERAL:
            checkBacktick(tok, path, out);
            checkSecretKey(tokens, i, path, out);
            checkInsecureTls(tokens, i, path, out);
            break;

        case TokenType::PUNCTUATION:
            if (tok.value == "@") {
                const std::size_t nx = nextSig(tokens, i);
                if (nx != kNpos && tok.line != lastSuppressLine &&
                    (tokens[nx].type == TokenType::IDENTIFIER || tokens[nx].type == TokenType::OPEN_PAREN)) {
                    lastSuppressLine = tok.line;
                    out.push_back(makeViolation(path, tok.line, "php-error-suppression",
                        "The @ operator hides every error this expression raises, including real "
                        "failures -- check the result and handle the error instead", "info"));
                }
            }
            break;

        case TokenType::IDENTIFIER: {
            if (isVariable(tok)) {
                checkSecretVariable(tokens, i, path, out);
                break;
            }
            checkSecretName(tokens, i, path, out);
            checkDefineSecret(tokens, i, path, out);
            checkCommandExec(tokens, i, path, out);
            checkEval(tokens, i, path, out);
            checkSqlConcat(tokens, i, path, out);
            checkUnserialize(tokens, i, path, out);
            checkWeakHash(tokens, i, path, out);
            checkInsecureTls(tokens, i, path, out);
            checkWorldWritable(tokens, i, path, out);

            const std::string name = callName(tokens, i);
            if (inSet(name, {"random_int", "random_bytes", "openssl_random_pseudo_bytes"})) secureRandom = true;
            if (inSet(name, {"rand", "mt_rand", "srand", "mt_srand", "array_rand", "shuffle", "str_shuffle",
                             "uniqid", "lcg_value"})) {
                if (randCalls == 0) firstRandLine = tok.line;
                ++randCalls;
            }
            break;
        }

        default:
            break;
        }
    }

    // php-sec-weak-random: counted above, reported once per file.
    if (randCalls > 0 && !secureRandom) {
        out.push_back(makeSecurityViolation(path, firstRandLine, "php-sec-weak-random",
            "rand()/mt_rand() and friends are not cryptographically secure (" + std::to_string(randCalls) +
            (randCalls == 1 ? " call" : " calls") + " in this file) -- use random_int() or random_bytes() "
            "for tokens, keys, nonces and anything an attacker must not guess", "info"));
    }

    // php-long-function
    for (const auto& fn : fm.functions) {
        if (fn.lineCount() > kLongFunctionThreshold) {
            out.push_back(makeViolation(path, fn.startLine, "php-long-function",
                "Function '" + fn.name + "' is " + std::to_string(fn.lineCount()) +
                " lines -- consider splitting it", "info"));
        }
    }

    // php-deep-nesting (file-level)
    if (fm.maxNestingDepth > kDeepNestingThreshold) {
        out.push_back(makeViolation(path, 0, "php-deep-nesting",
            "File reaches nesting depth " + std::to_string(fm.maxNestingDepth) +
            " -- consider extracting helper functions", "info"));
    }

    // php-todo-without-ticket
    for (const auto& tok : tokens) {
        if (!php::isComment(tok)) continue;
        const bool hasTodo = tok.value.find("TODO") != std::string::npos ||
                              tok.value.find("FIXME") != std::string::npos;
        if (!hasTodo || hasTicketReference(tok.value)) continue;
        out.push_back(makeViolation(path, tok.line, "php-todo-without-ticket",
            "TODO/FIXME without a ticket reference (#123 or PROJ-123)", "info"));
    }

    return out;
}

} // namespace cma
