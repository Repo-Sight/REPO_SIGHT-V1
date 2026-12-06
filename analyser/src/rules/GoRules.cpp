#include "rules/GoRules.h"

#include "parser/GoSyntax.h"

#include <algorithm>
#include <array>
#include <cctype>
#include <cstddef>
#include <initializer_list>
#include <unordered_set>
#include <utility>

namespace cma {

namespace {

constexpr int kLongFunctionThreshold = 100;
constexpr int kDeepNestingThreshold  = 6;
constexpr std::size_t kNpos = go::kNone;

// ---------------------------------------------------------------------------------- violations

Violation makeViolation(const std::string& path, int line, const std::string& ruleId,
                         std::string message, const std::string& severity) {
    Violation v;
    v.path = path; v.line = line; v.ruleId = ruleId; v.language = "go";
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

bool isSignificant(const Token& t) {
    return t.type != TokenType::NEWLINE && !go::isComment(t);
}

std::size_t prevSig(const std::vector<Token>& t, std::size_t i) {
    while (i > 0) {
        --i;
        if (isSignificant(t[i])) return i;
    }
    return kNpos;
}

std::size_t nextSig(const std::vector<Token>& t, std::size_t i) {
    for (++i; i < t.size(); ++i) {
        if (isSignificant(t[i])) return i;
    }
    return kNpos;
}

bool isOp(const Token& t, const char* v) { return t.type == TokenType::OPERATOR && t.value == v; }

bool isComma(const Token& t) { return t.type == TokenType::PUNCTUATION && t.value == ","; }

// Index of the ')' matching the '(' at `open`, or kNpos.
std::size_t matchingParen(const std::vector<Token>& t, std::size_t open) {
    const std::size_t c = go::matchClose(t, open);
    return c >= t.size() ? kNpos : c;
}

// Top-level arguments of the call whose '(' is at `open`: [first, last) token-index ranges of the
// significant tokens, split on commas at depth 1. Empty when the parentheses never close.
std::vector<std::pair<std::size_t, std::size_t>> callArgs(const std::vector<Token>& t, std::size_t open) {
    std::vector<std::pair<std::size_t, std::size_t>> args;
    const std::size_t close = matchingParen(t, open);
    if (close == kNpos) return args;
    int depth = 0;
    std::size_t start = kNpos, last = kNpos;
    for (std::size_t i = open + 1; i < close; ++i) {
        const Token& k = t[i];
        if (!isSignificant(k)) continue;
        const bool opener = k.type == TokenType::OPEN_PAREN || k.type == TokenType::OPEN_BRACKET || k.type == TokenType::OPEN_BRACE;
        const bool closer = k.type == TokenType::CLOSE_PAREN || k.type == TokenType::CLOSE_BRACKET || k.type == TokenType::CLOSE_BRACE;
        if (depth == 0 && isComma(k)) {
            if (start != kNpos) args.emplace_back(start, last + 1);
            start = kNpos;
            continue;
        }
        if (start == kNpos) start = i;
        last = i;
        if (opener) ++depth;
        if (closer) --depth;
    }
    if (start != kNpos) args.emplace_back(start, last + 1);
    return args;
}

bool inSet(const std::string& v, std::initializer_list<const char*> names) {
    for (const char* n : names) {
        if (v == n) return true;
    }
    return false;
}

// `pkg.Name(` where tokens[i] is `pkg` and Name is one of `names`: the index of Name, else kNpos.
// `s.pkg.Name(` is a field chain, not the package, so a '.' before `pkg` rejects it.
std::size_t pkgCall(const std::vector<Token>& t, std::size_t i, const char* pkg,
                    std::initializer_list<const char*> names) {
    if (t[i].type != TokenType::IDENTIFIER || t[i].value != pkg) return kNpos;
    const std::size_t p = prevSig(t, i);
    if (p != kNpos && isOp(t[p], ".")) return kNpos;
    const std::size_t dot = nextSig(t, i);
    if (dot == kNpos || !isOp(t[dot], ".")) return kNpos;
    const std::size_t name = nextSig(t, dot);
    if (name == kNpos || t[name].type != TokenType::IDENTIFIER || !inSet(t[name].value, names)) return kNpos;
    const std::size_t open = nextSig(t, name);
    if (open == kNpos || t[open].type != TokenType::OPEN_PAREN) return kNpos;
    return name;
}

bool hasImport(const FileMetrics& fm, const char* path) {
    return std::find(fm.includeTargets.begin(), fm.includeTargets.end(), path) != fm.includeTargets.end();
}

// A STRING_LITERAL token's value includes its delimiters ("..." or `...`).
std::string unquote(const std::string& s) {
    if (s.size() >= 2 && (s.front() == '"' || s.front() == '`') && s.back() == s.front()) {
        return s.substr(1, s.size() - 2);
    }
    return s;
}

std::string lowered(const std::string& s) {
    std::string out;
    out.reserve(s.size());
    for (char c : s) out += static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
    return out;
}

// Only string literals joined by '+': text nothing outside the source controls.
bool isConstantArgument(const std::vector<Token>& t, std::size_t a, std::size_t b) {
    bool literal = false;
    for (std::size_t k = a; k < b; ++k) {
        if (!isSignificant(t[k])) continue;
        if (t[k].type == TokenType::STRING_LITERAL) literal = true;
        else if (!isOp(t[k], "+")) return false;
    }
    return literal;
}

// ------------------------------------------------------------------------------ text helpers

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
    static const std::array<const char*, 8> needles = {
        "password", "passwd", "secret", "apikey", "api_key",
        "accesskey", "access_key", "authtoken"
    };
    for (const char* needle : needles) {
        if (lower.find(needle) != std::string::npos) return true;
    }
    return false;
}

// A credential has no spaces and is more than a few characters; "Enter your password: " is prose.
bool isPlausibleSecretLiteral(const std::string& raw) {
    const std::string inner = unquote(raw);
    if (inner.size() < 6) return false;
    for (char c : inner) {
        if (std::isspace(static_cast<unsigned char>(c))) return false;
    }
    return true;
}

// SQL text, judged on one string-literal piece.
bool looksLikeSql(const std::string& rawLiteral) {
    std::string s = lowered(unquote(rawLiteral));
    const std::size_t first = s.find_first_not_of(" \t\r\n");
    if (first == std::string::npos) return false;
    s = s.substr(first);
    for (const char* kw : {"select ", "insert ", "update ", "delete ", "replace ", "with "}) {
        if (s.compare(0, std::char_traits<char>::length(kw), kw) == 0) return true;
    }
    return s.find(" where ") != std::string::npos || s.find(" from ") != std::string::npos;
}

bool isShellProgram(const std::string& literal) {
    std::string base = lowered(unquote(literal));
    const std::size_t slash = base.find_last_of("/\\");
    if (slash != std::string::npos) base = base.substr(slash + 1);
    return inSet(base, {"sh", "bash", "zsh", "dash", "ksh", "csh", "tcsh", "fish",
                        "cmd", "cmd.exe", "powershell", "powershell.exe", "pwsh", "pwsh.exe"});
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

// ---------------------------------------------------------------------------- individual rules

// `name = "x"`, `name := "x"`, `var name [T] = "x"`, `Field: "x"` where name looks like a credential.
void checkHardcodedSecret(const std::vector<Token>& t, std::size_t i, const std::string& path,
                          std::vector<Violation>& out) {
    if (!isSuspiciousSecretName(t[i].value)) return;

    std::size_t j = nextSig(t, i);
    if (j == kNpos) return;
    const std::size_t before = prevSig(t, i);

    // var apiKey string = "..."   (the type name sits between the name and '=')
    if (before != kNpos && t[before].type == TokenType::KEYWORD &&
        (t[before].value == "var" || t[before].value == "const") &&
        t[j].type == TokenType::IDENTIFIER) {
        j = nextSig(t, j);
        if (j == kNpos) return;
    }

    bool ok = false;
    if (isOp(t[j], ":=")) {
        ok = true;
    } else if (isOp(t[j], "=")) {
        const std::size_t after = nextSig(t, j);
        ok = after != kNpos && !isOp(t[after], "=");            // '==' compares, it does not assign
    } else if (isOp(t[j], ":")) {
        // a composite-literal entry: Field: "x" (not `case x:` or a label)
        ok = before != kNpos && (t[before].type == TokenType::OPEN_BRACE || isComma(t[before]));
    }
    if (!ok) return;

    const std::size_t v = nextSig(t, j);
    if (v == kNpos || t[v].type != TokenType::STRING_LITERAL || !isPlausibleSecretLiteral(t[v].value)) return;

    // The literal must be the whole value: not `"abc" + suffix` or `"abc".Method()`.
    const std::size_t end = nextSig(t, v);
    const bool terminated = end == kNpos || t[end].type == TokenType::SEMICOLON ||
                            t[end].type == TokenType::CLOSE_PAREN || t[end].type == TokenType::CLOSE_BRACE ||
                            t[end].type == TokenType::END_OF_FILE || isComma(t[end]);
    if (!terminated) return;

    out.push_back(makeSecurityViolation(path, t[i].line, "go-sec-hardcoded-secret",
        "'" + t[i].value + "' is assigned a string literal that looks like a credential "
        "-- review whether this should come from a secret store or environment variable instead",
        "warning"));
}

void checkCommandExec(const std::vector<Token>& t, std::size_t i, const std::string& path,
                      std::vector<Violation>& out) {
    const std::size_t name = pkgCall(t, i, "exec", {"Command", "CommandContext"});
    if (name == kNpos) return;

    const auto args = callArgs(t, nextSig(t, name));
    const std::size_t programIdx = t[name].value == "CommandContext" ? 1 : 0;
    if (args.size() <= programIdx) return;

    const auto [pa, pb] = args[programIdx];
    const bool programIsLiteral = pb - pa == 1 && t[pa].type == TokenType::STRING_LITERAL;

    if (!programIsLiteral) {
        out.push_back(makeSecurityViolation(path, t[i].line, "go-sec-command-exec",
            "exec." + t[name].value + "(...) takes the program to run from a variable -- if any part of it "
            "is untrusted, an attacker chooses what runs; use a fixed program name or an allowlist",
            "warning"));
        return;
    }
    if (!isShellProgram(t[pa].value)) return;
    for (std::size_t k = programIdx + 1; k < args.size(); ++k) {
        if (!isConstantArgument(t, args[k].first, args[k].second)) {
            out.push_back(makeSecurityViolation(path, t[i].line, "go-sec-command-exec",
                "exec." + t[name].value + "(" + t[pa].value + ", ...) runs a shell with an argument that is "
                "not a constant -- shell metacharacters in it are interpreted; pass the arguments to the "
                "program directly, or validate them against an allowlist",
                "warning"));
            return;
        }
    }
}

// db.Query("... " + x), db.Exec(fmt.Sprintf("... %s", x)), and the Context / sqlx spellings.
void checkSqlConcat(const std::vector<Token>& t, std::size_t i, const std::string& path,
                    std::vector<Violation>& out) {
    if (t[i].type != TokenType::IDENTIFIER ||
        !inSet(t[i].value, {"Query", "QueryRow", "Exec", "Prepare", "QueryContext", "QueryRowContext",
                            "ExecContext", "PrepareContext", "Queryx", "QueryRowx", "NamedQuery",
                            "NamedExec", "MustExec"})) return;
    const std::size_t p = prevSig(t, i);
    if (p == kNpos || !isOp(t[p], ".")) return;                    // a method call: db.Query(
    const std::size_t open = nextSig(t, i);
    if (open == kNpos || t[open].type != TokenType::OPEN_PAREN) return;

    const auto args = callArgs(t, open);
    const std::size_t queryIdx = t[i].value.size() > 7 &&
        t[i].value.compare(t[i].value.size() - 7, 7, "Context") == 0 ? 1 : 0;
    if (args.size() <= queryIdx) return;
    const auto [a, b] = args[queryIdx];

    bool sqlLiteral = false, plus = false, operand = false;
    int depth = 0;
    for (std::size_t k = a; k < b; ++k) {
        const Token& k0 = t[k];
        if (!isSignificant(k0)) continue;
        if (k0.type == TokenType::OPEN_PAREN || k0.type == TokenType::OPEN_BRACKET || k0.type == TokenType::OPEN_BRACE) ++depth;
        else if (k0.type == TokenType::CLOSE_PAREN || k0.type == TokenType::CLOSE_BRACKET || k0.type == TokenType::CLOSE_BRACE) --depth;
        else if (depth == 0 && k0.type == TokenType::STRING_LITERAL && looksLikeSql(k0.value)) sqlLiteral = true;
        else if (depth == 0 && isOp(k0, "+")) plus = true;
        else if (depth == 0 && k0.type == TokenType::IDENTIFIER && k0.value != "fmt") operand = true;
    }

    bool flagged = sqlLiteral && plus && operand;                  // "SELECT ... " + id

    // fmt.Sprintf("SELECT ... %s", id) as the query
    if (!flagged && t[a].type == TokenType::IDENTIFIER && t[a].value == "fmt") {
        const std::size_t dot = nextSig(t, a);
        const std::size_t fn = dot == kNpos ? kNpos : nextSig(t, dot);
        if (fn != kNpos && t[fn].type == TokenType::IDENTIFIER && t[fn].value == "Sprintf") {
            const std::size_t sopen = nextSig(t, fn);
            if (sopen != kNpos && t[sopen].type == TokenType::OPEN_PAREN) {
                const auto fargs = callArgs(t, sopen);
                if (fargs.size() >= 2 && fargs[0].second - fargs[0].first == 1 &&
                    t[fargs[0].first].type == TokenType::STRING_LITERAL) {
                    const std::string& f = t[fargs[0].first].value;
                    flagged = looksLikeSql(f) && (f.find("%s") != std::string::npos || f.find("%v") != std::string::npos);
                }
            }
        }
    }
    if (!flagged) return;

    out.push_back(makeSecurityViolation(path, t[i].line, "go-sec-sql-string-concat",
        "SQL passed to " + t[i].value + "(...) is built by string concatenation or fmt.Sprintf -- "
        "use placeholders ($1, ?) and pass the values as arguments", "warning"));
}

void checkWeakHash(const std::vector<Token>& t, std::size_t i, const FileMetrics& fm,
                   const std::string& path, std::vector<Violation>& out) {
    const char* pkg = nullptr;
    if (t[i].value == "md5"  && hasImport(fm, "crypto/md5"))  pkg = "md5";
    if (t[i].value == "sha1" && hasImport(fm, "crypto/sha1")) pkg = "sha1";
    if (pkg == nullptr) return;
    const std::size_t name = pkgCall(t, i, pkg, {"New", "Sum"});
    if (name == kNpos) return;
    out.push_back(makeSecurityViolation(path, t[i].line, "go-sec-weak-hash",
        std::string(pkg) + "." + t[name].value + "(...) is a broken/weak hash -- avoid it for passwords, "
        "signatures, or integrity checks that need collision resistance", "info"));
}

void checkInsecureTls(const std::vector<Token>& t, std::size_t i, const std::string& path,
                      std::vector<Violation>& out) {
    if (t[i].value != "InsecureSkipVerify") return;
    const std::size_t j = nextSig(t, i);
    if (j == kNpos || !(isOp(t[j], ":") || isOp(t[j], "="))) return;
    const std::size_t v = nextSig(t, j);
    if (v == kNpos || t[v].type != TokenType::IDENTIFIER || t[v].value != "true") return;
    out.push_back(makeSecurityViolation(path, t[i].line, "go-sec-insecure-tls",
        "InsecureSkipVerify is true -- the TLS connection no longer checks the server's certificate, "
        "so anyone on the network path can impersonate it", "warning"));
}

void checkWorldWritable(const std::vector<Token>& t, std::size_t i, const std::string& path,
                        std::vector<Violation>& out) {
    std::size_t name = pkgCall(t, i, "os", {"WriteFile", "OpenFile", "Mkdir", "MkdirAll", "Chmod"});
    if (name == kNpos) name = pkgCall(t, i, "ioutil", {"WriteFile"});
    if (name == kNpos) return;
    for (const auto& [a, b] : callArgs(t, nextSig(t, name))) {
        if (b - a != 1 || t[a].type != TokenType::NUMBER_LITERAL || !isWorldWritableMode(t[a].value)) continue;
        out.push_back(makeSecurityViolation(path, t[i].line, "go-sec-world-writable-perm",
            t[i].value + "." + t[name].value + "(...) uses mode " + t[a].value + ", which any user on the "
            "machine can write -- use 0644 for files and 0755 for directories, or tighter", "warning"));
        return;
    }
}

void checkHttpServeNoTimeout(const std::vector<Token>& t, std::size_t i, const FileMetrics& fm,
                             const std::string& path, std::vector<Violation>& out) {
    if (t[i].value != "http" || !hasImport(fm, "net/http")) return;
    const std::size_t name = pkgCall(t, i, "http", {"ListenAndServe", "ListenAndServeTLS", "Serve", "ServeTLS"});
    if (name == kNpos) return;
    out.push_back(makeSecurityViolation(path, t[i].line, "go-sec-http-serve-no-timeout",
        "http." + t[name].value + "(...) runs a server with no read or write timeouts, so a slow client can "
        "hold connections open indefinitely -- build an http.Server with ReadHeaderTimeout and "
        "WriteTimeout and call its ListenAndServe", "info"));
}

// `if err != nil {` immediately followed by `}`. A comment inside means someone decided to ignore
// the error on purpose, so only an empty body is reported (same convention as java-empty-catch-block).
void checkEmptyErrorBranch(const std::vector<Token>& t, std::size_t i, const std::string& path,
                           std::vector<Violation>& out) {
    const std::size_t n = t.size();
    int depth = 0;
    std::size_t brace = kNpos;
    for (std::size_t j = i + 1; j < n; ++j) {
        const TokenType ty = t[j].type;
        if (ty == TokenType::OPEN_PAREN || ty == TokenType::OPEN_BRACKET) ++depth;
        else if (ty == TokenType::CLOSE_PAREN || ty == TokenType::CLOSE_BRACKET) --depth;
        else if (ty == TokenType::OPEN_BRACE && depth == 0) { brace = j; break; }
        else if (ty == TokenType::END_OF_FILE) break;
    }
    if (brace == kNpos) return;

    // ... IDENT(err...) ! = nil {
    const std::size_t nilIdx = prevSig(t, brace);
    const std::size_t eqIdx  = nilIdx == kNpos ? kNpos : prevSig(t, nilIdx);
    const std::size_t bangIdx = eqIdx == kNpos ? kNpos : prevSig(t, eqIdx);
    const std::size_t errIdx = bangIdx == kNpos ? kNpos : prevSig(t, bangIdx);
    if (errIdx == kNpos) return;
    if (!(t[nilIdx].type == TokenType::IDENTIFIER && t[nilIdx].value == "nil" &&
          isOp(t[eqIdx], "=") && isOp(t[bangIdx], "!") &&
          t[errIdx].type == TokenType::IDENTIFIER &&
          lowered(t[errIdx].value).find("err") != std::string::npos)) return;

    std::size_t k = brace + 1;
    while (k < n && t[k].type == TokenType::NEWLINE) ++k;
    if (k >= n || t[k].type != TokenType::CLOSE_BRACE) return;

    out.push_back(makeViolation(path, t[i].line, "go-empty-error-branch",
        "'if " + t[errIdx].value + " != nil' has an empty body -- the error is checked and then silently "
        "ignored; handle it, return it, or say why it is safe to ignore", "warning"));
}

// defer directly inside a loop body. Innermost enclosing construct wins, so a defer inside a
// function literal that sits inside a loop (go func() { defer wg.Done() }()) is not reported.
void checkDeferInLoop(const std::vector<Token>& t, const std::string& path, std::vector<Violation>& out) {
    struct Range { std::size_t open, close; bool isLoop; };
    std::vector<Range> ranges;
    std::unordered_set<std::size_t> claimedBodies;
    const std::size_t n = t.size();
    bool anyDefer = false;

    for (std::size_t i = 0; i < n; ++i) {
        if (t[i].type != TokenType::KEYWORD) continue;

        if (t[i].value == "defer") anyDefer = true;

        if (t[i].value == "func") {
            go::FuncHead head;
            if (go::parseFuncHead(t, i, head) && claimedBodies.insert(head.body).second) {
                const std::size_t close = go::matchClose(t, head.body);
                ranges.push_back({head.body, close, false});
            }

        } else if (t[i].value == "for") {
            // The body '{' is the first one at depth 0 whose '}' is not followed by another '{'
            // (a '{' that is, opens a composite literal in the header: range []int{1, 2} {).
            int depth = 0;
            for (std::size_t j = i + 1; j < n; ++j) {
                const TokenType ty = t[j].type;
                if (ty == TokenType::OPEN_PAREN || ty == TokenType::OPEN_BRACKET) { ++depth; continue; }
                if (ty == TokenType::CLOSE_PAREN || ty == TokenType::CLOSE_BRACKET) { --depth; continue; }
                if (ty == TokenType::END_OF_FILE) break;
                if (ty != TokenType::OPEN_BRACE || depth != 0) continue;
                const std::size_t close = go::matchClose(t, j);
                if (close >= n) break;
                if (close + 1 < n && t[close + 1].type == TokenType::OPEN_BRACE) { j = close; continue; }
                ranges.push_back({j, close, true});
                break;
            }
        }
    }
    if (!anyDefer) return;

    for (std::size_t d = 0; d < n; ++d) {
        if (t[d].type != TokenType::KEYWORD || t[d].value != "defer") continue;
        const Range* best = nullptr;
        for (const Range& r : ranges) {
            if (r.open < d && d < r.close && (best == nullptr || r.open > best->open)) best = &r;
        }
        if (best != nullptr && best->isLoop) {
            out.push_back(makeViolation(path, t[d].line, "go-defer-in-loop",
                "defer inside a loop runs when the function returns, not at the end of each iteration -- "
                "resources pile up until then; move the loop body into its own function or close explicitly",
                "warning"));
        }
    }
}

} // anonymous namespace

std::vector<Violation> checkGoRules(const std::string& path, const std::vector<Token>& tokens,
                                      const FileMetrics& fm) {
    std::vector<Violation> out;
    const std::size_t n = tokens.size();

    const bool mathRand   = hasImport(fm, "math/rand") || hasImport(fm, "math/rand/v2");
    const bool cryptoRand = hasImport(fm, "crypto/rand");
    int randCalls = 0, firstRandLine = 0;

    for (std::size_t i = 0; i < n; ++i) {
        const Token& tok = tokens[i];

        if (tok.type == TokenType::KEYWORD && tok.value == "if") {
            checkEmptyErrorBranch(tokens, i, path, out);
            continue;
        }
        if (tok.type != TokenType::IDENTIFIER) continue;

        checkHardcodedSecret(tokens, i, path, out);
        checkCommandExec(tokens, i, path, out);
        checkSqlConcat(tokens, i, path, out);
        checkWeakHash(tokens, i, fm, path, out);
        checkInsecureTls(tokens, i, path, out);
        checkWorldWritable(tokens, i, path, out);
        checkHttpServeNoTimeout(tokens, i, fm, path, out);

        // go-sec-weak-random: counted here, reported once per file below
        if (mathRand && !cryptoRand &&
            pkgCall(tokens, i, "rand",
                    {"Int", "Intn", "Int31", "Int31n", "Int63", "Int63n", "Uint32", "Uint64", "Float32",
                     "Float64", "Perm", "Shuffle", "Read", "Seed", "N", "IntN", "Uint32N", "Uint64N"}) != kNpos) {
            if (randCalls == 0) firstRandLine = tok.line;
            ++randCalls;
        }
    }

    if (randCalls > 0) {
        out.push_back(makeSecurityViolation(path, firstRandLine, "go-sec-weak-random",
            "math/rand is not cryptographically secure (" + std::to_string(randCalls) +
            (randCalls == 1 ? " call" : " calls") + " in this file) -- use crypto/rand for tokens, keys, "
            "nonces and anything an attacker must not guess", "info"));
    }

    checkDeferInLoop(tokens, path, out);

    // go-long-function
    for (const auto& fn : fm.functions) {
        if (fn.lineCount() > kLongFunctionThreshold) {
            out.push_back(makeViolation(path, fn.startLine, "go-long-function",
                "Function '" + fn.name + "' is " + std::to_string(fn.lineCount()) +
                " lines -- consider splitting it", "info"));
        }
    }

    // go-deep-nesting (file-level)
    if (fm.maxNestingDepth > kDeepNestingThreshold) {
        out.push_back(makeViolation(path, 0, "go-deep-nesting",
            "File reaches nesting depth " + std::to_string(fm.maxNestingDepth) +
            " -- consider extracting helper functions", "info"));
    }

    // go-todo-without-ticket
    for (const auto& tok : tokens) {
        if (!go::isComment(tok)) continue;
        const bool hasTodo = tok.value.find("TODO") != std::string::npos ||
                              tok.value.find("FIXME") != std::string::npos;
        if (!hasTodo || hasTicketReference(tok.value)) continue;
        out.push_back(makeViolation(path, tok.line, "go-todo-without-ticket",
            "TODO/FIXME without a ticket reference (#123 or PROJ-123)", "info"));
    }

    return out;
}

} // namespace cma
