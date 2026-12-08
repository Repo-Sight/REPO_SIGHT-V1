// Unit tests for PhpLexer (V3 plan, Phase 5 item 13). One TEST() per behavior, GoogleTest.
// Order-sensitive checks use shape(): one character per token.
//   K keyword  I identifier  N number  S string  O operator  P punctuation  H html / tag
//   ( ) { } [ ] brackets  ; semicolon  C line comment  B block comment  n newline  $ end of file

#include "lexer/PhpLexer.h"

#include <gtest/gtest.h>

#include <string>
#include <vector>

using namespace cma;

namespace {

std::vector<Token> lex(const std::string& src) {
    PhpLexer lexer(src);
    return lexer.tokenize();
}

char shapeOf(TokenType t) {
    switch (t) {
        case TokenType::KEYWORD:        return 'K';
        case TokenType::IDENTIFIER:     return 'I';
        case TokenType::NUMBER_LITERAL: return 'N';
        case TokenType::STRING_LITERAL: return 'S';
        case TokenType::OPERATOR:       return 'O';
        case TokenType::PUNCTUATION:    return 'P';
        case TokenType::PREPROCESSOR:   return 'H';
        case TokenType::OPEN_PAREN:     return '(';
        case TokenType::CLOSE_PAREN:    return ')';
        case TokenType::OPEN_BRACE:     return '{';
        case TokenType::CLOSE_BRACE:    return '}';
        case TokenType::OPEN_BRACKET:   return '[';
        case TokenType::CLOSE_BRACKET:  return ']';
        case TokenType::SEMICOLON:      return ';';
        case TokenType::LINE_COMMENT:   return 'C';
        case TokenType::BLOCK_COMMENT:  return 'B';
        case TokenType::NEWLINE:        return 'n';
        case TokenType::END_OF_FILE:    return '$';
        default:                        return '?';
    }
}

std::string shape(const std::vector<Token>& tokens) {
    std::string s;
    for (const auto& t : tokens) s += shapeOf(t.type);
    return s;
}

// Significant PHP tokens only (no newlines, comments, tags or end marker), as "value" strings.
std::vector<std::string> values(const std::string& phpBody) {
    std::vector<std::string> out;
    for (const auto& t : lex("<?php " + phpBody)) {
        if (t.type == TokenType::NEWLINE || t.type == TokenType::END_OF_FILE ||
            t.type == TokenType::LINE_COMMENT || t.type == TokenType::BLOCK_COMMENT ||
            t.type == TokenType::PREPROCESSOR) continue;
        out.push_back(t.value);
    }
    return out;
}

// The first token after the open tag.
Token first(const std::string& phpBody) {
    for (const auto& t : lex("<?php " + phpBody)) {
        if (t.type != TokenType::PREPROCESSOR && t.type != TokenType::NEWLINE) { return t; }
    }
    return {};
}

} // namespace

TEST(PhpLexer, EmptyInputIsJustEndOfFile) {
    EXPECT_EQ(shape(lex("")), "$");
}

TEST(PhpLexer, InlineHtmlOutsideTagsIsOneTokenPerRun) {
    const auto t = lex("<h1>hi</h1>\n<?php echo 1; ?>\n<p>x</p>");
    int html = 0;
    for (const auto& k : t) {
        if (k.type == TokenType::PREPROCESSOR && k.value != "<?php" && k.value != "?>") ++html;
    }
    EXPECT_EQ(html, 2);
    EXPECT_EQ(t.front().type, TokenType::PREPROCESSOR);
    EXPECT_EQ(t.front().value, "<h1>hi</h1>\n");
}

TEST(PhpLexer, TagsAreTokensAndCloseTagImpliesSemicolon) {
    EXPECT_EQ(shape(lex("<?php echo 1 ?>")), "HKN" "H;$");
    const auto t = lex("<?php echo 1 ?>");
    EXPECT_EQ(t[0].value, "<?php");
    EXPECT_EQ(t[3].value, "?>");
    EXPECT_EQ(t[4].value, ";");
}

TEST(PhpLexer, ShortEchoTagEmitsEcho) {
    const auto t = lex("<?= $title ?>");
    ASSERT_GE(t.size(), 4u);
    EXPECT_EQ(t[0].value, "<?=");
    EXPECT_EQ(t[1].type, TokenType::KEYWORD);
    EXPECT_EQ(t[1].value, "echo");
    EXPECT_EQ(t[2].value, "$title");
}

TEST(PhpLexer, WhitespaceOnlyHtmlEmitsNoHtmlToken) {
    const auto t = lex("<?php $a = 1; ?>\n<?php $b = 2;");
    for (const auto& k : t) {
        if (k.type == TokenType::PREPROCESSOR) { EXPECT_TRUE(k.value == "<?php" || k.value == "?>"); }
    }
}

TEST(PhpLexer, OpenTagNeedsWhitespaceAfterPhp) {
    // "<?phpx" is not an open tag: the whole file is HTML.
    const auto t = lex("<?phpx echo 1;");
    ASSERT_EQ(t.size(), 2u);
    EXPECT_EQ(t[0].type, TokenType::PREPROCESSOR);
    EXPECT_EQ(t[0].value, "<?phpx echo 1;");
}

TEST(PhpLexer, VariableKeepsItsDollar) {
    const Token t = first("$user_name = 1;");
    EXPECT_EQ(t.type, TokenType::IDENTIFIER);
    EXPECT_EQ(t.value, "$user_name");
}

TEST(PhpLexer, VariableVariableIsDollarThenVariable) {
    const auto v = values("$$name");
    ASSERT_EQ(v.size(), 2u);
    EXPECT_EQ(v[0], "$");
    EXPECT_EQ(v[1], "$name");
    EXPECT_EQ(first("$$name").type, TokenType::PUNCTUATION);
}

TEST(PhpLexer, NamespacedNameIsOneIdentifier) {
    const auto v = values("\\Foo\\Bar::baz();");
    ASSERT_GE(v.size(), 3u);
    EXPECT_EQ(v[0], "\\Foo\\Bar");
    EXPECT_EQ(v[1], "::");
    EXPECT_EQ(v[2], "baz");
    EXPECT_EQ(first("namespace\\Foo\\f();").value, "namespace\\Foo\\f");
}

TEST(PhpLexer, BackslashBeforeBraceIsPunctuation) {
    const auto t = lex("<?php use Foo\\{A, B};");
    std::string s = shape(t);
    EXPECT_NE(s.find("KIP{"), std::string::npos) << s;
}

TEST(PhpLexer, KeywordsAreCaseInsensitiveAndStoredLowerCase) {
    const auto v = values("IF ($a) { } ELSE { }");
    EXPECT_EQ(v[0], "if");
    EXPECT_EQ(first("IF").type, TokenType::KEYWORD);
    EXPECT_EQ(first("Function f() {}").value, "function");
}

TEST(PhpLexer, SpecialNamesStayIdentifiers) {
    for (const char* w : {"true", "false", "null", "self", "parent", "exit", "die", "eval"}) {
        EXPECT_EQ(first(w).type, TokenType::IDENTIFIER) << w;
    }
}

TEST(PhpLexer, ReservedWordAfterAccessOperatorIsIdentifier) {
    for (const char* src : {"$a->list;", "$a?->print;", "Foo::class;", "Foo::new();"}) {
        const auto t = lex(std::string("<?php ") + src);
        bool sawKeyword = false;
        for (const auto& k : t) {
            if (k.type == TokenType::KEYWORD) sawKeyword = true;
        }
        EXPECT_FALSE(sawKeyword) << src;
    }
}

TEST(PhpLexer, MethodNamedLikeAKeywordIsIdentifier) {
    const auto t = lex("<?php class A { public function list() {} function &print() {} }");
    int keywordList = 0, keywordPrint = 0;
    for (const auto& k : t) {
        if (k.type == TokenType::KEYWORD && k.value == "list") ++keywordList;
        if (k.type == TokenType::KEYWORD && k.value == "print") ++keywordPrint;
    }
    EXPECT_EQ(keywordList, 0);
    EXPECT_EQ(keywordPrint, 0);
}

TEST(PhpLexer, EnumIsAKeywordOnlyBeforeAName) {
    EXPECT_EQ(first("enum Suit { }").type, TokenType::KEYWORD);
    EXPECT_EQ(first("enum(1);").type, TokenType::IDENTIFIER);
}

TEST(PhpLexer, ThreeCommentStyles) {
    const auto t = lex("<?php // a\n# b\n/* c\nd */ $x;");
    EXPECT_EQ(shape(t), "HCnCnBI;$");
    EXPECT_EQ(t.back().line, 4);
}

TEST(PhpLexer, LineCommentStopsBeforeCloseTag) {
    const auto t = lex("<?php // note ?>html");
    EXPECT_EQ(shape(t), "HCH;H$");
    EXPECT_EQ(t[1].value, "// note ");
    EXPECT_EQ(t[4].value, "html");
}

TEST(PhpLexer, AttributeOpenerIsABracketToken) {
    const Token t = first("#[Route('/x')] function f() {}");
    EXPECT_EQ(t.type, TokenType::OPEN_BRACKET);
    EXPECT_EQ(t.value, "#[");
}

TEST(PhpLexer, SingleQuotedStringsOnlyEscapeQuoteAndBackslash) {
    EXPECT_EQ(values("'it\\'s';").front(), "'it\\'s'");
    EXPECT_EQ(shape(lex("<?php 'a\\\\' . 'b';")), "HSOS;$");   // the backslash pair closes nothing
    EXPECT_EQ(values("'a\\nb';").front(), "'a\\nb'");           // \n stays two characters
}

TEST(PhpLexer, DoubleQuotedInterpolationMayNestQuotes) {
    const auto t = lex("<?php echo \"{$a[\"k\"]} and {$b['x']}\"; $z;");
    EXPECT_EQ(shape(t), "HKS;I;$");
    EXPECT_EQ(t[2].value, "\"{$a[\"k\"]} and {$b['x']}\"");
}

TEST(PhpLexer, StringsMaySpanLinesAndKeepTheirStartLine) {
    const auto t = lex("<?php $a = 'one\ntwo'; $b;");
    int line = 0;
    for (const auto& k : t) {
        if (k.type == TokenType::STRING_LITERAL) { line = k.line; }
        if (k.value == "$b") { EXPECT_EQ(k.line, 2); }
    }
    EXPECT_EQ(line, 1);
}

TEST(PhpLexer, BacktickIsAStringStartingWithBacktick) {
    const Token t = first("`ls $dir`;");
    EXPECT_EQ(t.type, TokenType::STRING_LITERAL);
    EXPECT_EQ(t.value, "`ls $dir`");
}

TEST(PhpLexer, HeredocAndNowdocAreOneStringEach) {
    const auto h = lex("<?php $a = <<<EOT\nHello {$x}\nEOT;\n$b;");
    EXPECT_EQ(shape(h), "HIOS;nI;$") << shape(h);
    EXPECT_EQ(h[3].value, "<<<EOT\nHello {$x}\nEOT");

    const auto n = lex("<?php $a = <<<'EOT'\nraw $x\nEOT;");
    EXPECT_EQ(n[3].type, TokenType::STRING_LITERAL);
    EXPECT_EQ(n[3].value, "<<<'EOT'\nraw $x\nEOT");
}

TEST(PhpLexer, HeredocClosingMarkerMayBeIndented) {
    const auto t = lex("<?php f(<<<TXT\n    a\n    TXT\n);");
    EXPECT_EQ(t[2].type, TokenType::OPEN_PAREN);
    EXPECT_EQ(t[3].type, TokenType::STRING_LITERAL);
    EXPECT_EQ(t[3].value, "<<<TXT\n    a\n    TXT");
    EXPECT_EQ(t[4].type, TokenType::NEWLINE);
    EXPECT_EQ(t[5].type, TokenType::CLOSE_PAREN);
}

TEST(PhpLexer, HeredocWordInsideBodyDoesNotClose) {
    const auto t = lex("<?php $a = <<<EOT\nEOTX is text\nEOT;");
    EXPECT_EQ(t[3].value, "<<<EOT\nEOTX is text\nEOT");
}

TEST(PhpLexer, Numbers) {
    for (const char* n : {"42", "0x1F", "0b101", "0o17", "017", "1_000_000", "1.5", "1.5e-3", "2E+8", ".5"}) {
        const auto v = values(std::string(n) + ";");
        ASSERT_EQ(v.size(), 2u) << n;
        EXPECT_EQ(v[0], n);
        EXPECT_EQ(first(n).type, TokenType::NUMBER_LITERAL);
    }
}

TEST(PhpLexer, DotNextToANumberIsConcatenation) {
    EXPECT_EQ(shape(lex("<?php 1 . 2;")), "HNON;$");
    EXPECT_EQ(shape(lex("<?php 'a'.1;")), "HSN;$");   // ".1" lexes as a float, as in PHP
    const auto v = values("[...$a];");
    EXPECT_EQ(v[1], "...");
}

TEST(PhpLexer, OperatorsAreSingleCharactersExceptTheListed) {
    EXPECT_EQ(values("$a && $b;").size(), 5u);        // $a & & $b ;
    EXPECT_EQ(values("$a || $b;").size(), 5u);
    EXPECT_EQ(values("$a ?? $b;").size(), 5u);        // $a ? ? $b ;
    EXPECT_EQ(values("$a?->b;")[1], "?->");
    EXPECT_EQ(values("$a->b;")[1], "->");
    EXPECT_EQ(values("A::b;")[1], "::");
    EXPECT_EQ(values("[1 => 2];")[2], "=>");
    EXPECT_EQ(values("$a <=> $b;")[1], "<=>");
    EXPECT_EQ(values("$a++;")[1], "++");
}

TEST(PhpLexer, QuestionMarkIsPunctuationOnlyAsANullableType) {
    for (const char* src : {"function f(?int $a) {}", "function f(): ?string {}", "class A { private ?Foo $x; }",
                            "function f($a, ?\\Foo\\Bar $b) {}"}) {
        for (const auto& t : lex(std::string("<?php ") + src)) {
            if (t.value == "?") { EXPECT_EQ(t.type, TokenType::PUNCTUATION) << src; }
        }
    }
    for (const char* src : {"$a ? 1 : 2;", "$a ?: $b;", "$a ?? $b;", "$a ?foo() : bar();"}) {
        int ops = 0;
        for (const auto& t : lex(std::string("<?php ") + src)) {
            if (t.value == "?") { EXPECT_EQ(t.type, TokenType::OPERATOR) << src; ++ops; }
        }
        EXPECT_GE(ops, 1) << src;
    }
}

TEST(PhpLexer, LineAndColumnNumbers) {
    const auto t = lex("<?php\n$a = 1;\n  $b = 2;\n");
    for (const auto& k : t) {
        if (k.value == "$a") { EXPECT_EQ(k.line, 2); EXPECT_EQ(k.col, 1); }
        if (k.value == "$b") { EXPECT_EQ(k.line, 3); EXPECT_EQ(k.col, 3); }
    }
}

TEST(PhpLexer, ByteOrderMarkIsSkipped) {
    const auto t = lex("\xEF\xBB\xBF<?php $a;");
    EXPECT_EQ(t.front().value, "<?php");
}

TEST(PhpLexer, CloseTagSwallowsOneNewline) {
    const auto t = lex("<?php $a; ?>\n<b>x</b>");
    int newlinesBeforeHtml = 0;
    for (const auto& k : t) {
        if (k.type == TokenType::NEWLINE) ++newlinesBeforeHtml;
        if (k.type == TokenType::PREPROCESSOR && k.value == "<b>x</b>") break;
    }
    EXPECT_EQ(newlinesBeforeHtml, 1);
}

TEST(PhpLexer, UnterminatedInputNeverCrashesAndAlwaysEndsWithEof) {
    for (const char* src : {"<?php 'abc", "<?php \"abc", "<?php \"{$a", "<?php /* x", "<?php <<<EOT\nabc",
                            "<?php $", "<?php #[", "<?php `ls", "<?php \"{$a[\"b", "<?php 0x", "<?php \\", "<?php ?"}) {
        const auto t = lex(src);
        ASSERT_FALSE(t.empty()) << src;
        EXPECT_EQ(t.back().type, TokenType::END_OF_FILE) << src;
    }
}

TEST(PhpLexer, DeeplyNestedInterpolationIsBounded) {
    std::string src = "<?php \"";
    for (int i = 0; i < 40; ++i) src += "{$a[\"";
    const auto t = lex(src);
    EXPECT_EQ(t.back().type, TokenType::END_OF_FILE);
}
