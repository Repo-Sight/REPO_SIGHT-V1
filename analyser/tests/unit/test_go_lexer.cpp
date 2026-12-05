// Unit tests for GoLexer (V3 plan, Phase 5 item 12). One TEST() per behavior, GoogleTest, same
// layout as test_java_lexer.cpp. Order-sensitive checks use shape(): one character per token.
//   K keyword  I identifier  N number  S string  R rune  O operator  P punctuation
//   ( ) { } [ ] brackets  ; semicolon  C line comment  B block comment  n newline  $ end of file

#include "lexer/GoLexer.h"

#include <gtest/gtest.h>

#include <string>
#include <vector>

using namespace cma;

namespace {

std::vector<Token> lex(const std::string& src) {
    GoLexer lexer(src);
    return lexer.tokenize();
}

char shapeOf(TokenType t) {
    switch (t) {
        case TokenType::KEYWORD:        return 'K';
        case TokenType::IDENTIFIER:     return 'I';
        case TokenType::NUMBER_LITERAL: return 'N';
        case TokenType::STRING_LITERAL: return 'S';
        case TokenType::CHAR_LITERAL:   return 'R';
        case TokenType::OPERATOR:       return 'O';
        case TokenType::PUNCTUATION:    return 'P';
        case TokenType::OPEN_BRACE:     return '{';
        case TokenType::CLOSE_BRACE:    return '}';
        case TokenType::OPEN_PAREN:     return '(';
        case TokenType::CLOSE_PAREN:    return ')';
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

std::string shape(const std::vector<Token>& toks) {
    std::string s;
    for (const Token& t : toks) s += shapeOf(t.type);
    return s;
}

int count(const std::vector<Token>& toks, TokenType type) {
    int n = 0;
    for (const Token& t : toks) {
        if (t.type == type) ++n;
    }
    return n;
}

} // namespace

// ---- keywords and identifiers ------------------------------------------------------------

TEST(GoLexer, AllTwentyFiveReservedWordsAreKeywords) {
    auto toks = lex("break default func interface select case defer go map struct chan else goto "
                    "package switch const fallthrough if range type continue for import return var");
    ASSERT_EQ(toks.size(), 26u);  // 25 keywords + end of file (no statement-ending token at the end)
    for (std::size_t i = 0; i + 1 < toks.size(); ++i) {
        EXPECT_EQ(toks[i].type, TokenType::KEYWORD) << "token: " << toks[i].value;
    }
}

TEST(GoLexer, PredeclaredNamesAreIdentifiersNotKeywords) {
    auto toks = lex("nil true false iota int string error any len make");
    for (std::size_t i = 0; i < 10; ++i) {
        EXPECT_EQ(toks[i].type, TokenType::IDENTIFIER) << "token: " << toks[i].value;
    }
}

TEST(GoLexer, NonAsciiLettersFormOneIdentifier) {
    auto toks = lex("\xCF\x80 := 1");
    EXPECT_EQ(toks[0].type, TokenType::IDENTIFIER);
    EXPECT_EQ(toks[0].value, "\xCF\x80");
}

TEST(GoLexer, ByteOrderMarkIsSkipped) {
    auto toks = lex(std::string("\xEF\xBB\xBF") + "package main\n");
    EXPECT_EQ(toks[0].type, TokenType::KEYWORD);
    EXPECT_EQ(toks[0].value, "package");
}

// ---- strings and runes -------------------------------------------------------------------

TEST(GoLexer, InterpretedStringKeepsEscapedQuote) {
    auto toks = lex(R"("a\"b" x)");
    EXPECT_EQ(shape(toks), "SI;$");
    EXPECT_EQ(toks[0].value, R"("a\"b")");
}

TEST(GoLexer, UnterminatedInterpretedStringStopsAtTheLineEnd) {
    EXPECT_EQ(shape(lex("\"abc\nx")), "S;nI;$");
}

TEST(GoLexer, RawStringSpansLinesAndKeepsLineNumbersRight) {
    auto toks = lex("s := `a\nb`\nt := 1\n");
    EXPECT_EQ(shape(toks), "IOS;nION;n$");
    EXPECT_EQ(toks[2].value, "`a\nb`");
    EXPECT_EQ(toks[2].line, 1);
    for (const Token& t : toks) {
        if (t.value == "t") { EXPECT_EQ(t.line, 3); }
    }
}

TEST(GoLexer, BackslashIsNotAnEscapeInARawString) {
    auto toks = lex("`a\\` x");
    EXPECT_EQ(toks[0].type, TokenType::STRING_LITERAL);
    EXPECT_EQ(toks[0].value, "`a\\`");
    EXPECT_EQ(toks[1].type, TokenType::IDENTIFIER);
}

TEST(GoLexer, StructTagIsARawStringLiteral) {
    auto toks = lex("ID int `json:\"id\"`\n");
    EXPECT_EQ(shape(toks), "IIS;n$");
    EXPECT_EQ(toks[2].value.front(), '`');
}

TEST(GoLexer, RuneLiteralsIncludingEscapesAndMultiByte) {
    auto toks = lex(R"('a' '\'' '\n' '世')");
    EXPECT_EQ(shape(toks), "RRRR;$");
    EXPECT_EQ(toks[1].value, R"('\'')");
}

// ---- numbers -----------------------------------------------------------------------------

TEST(GoLexer, NumberForms) {
    auto toks = lex("0x1F 0b101 0o17 1_000 3.14 1e+9 .5 2i 0x1p-2");
    EXPECT_EQ(shape(toks), "NNNNNNNNN;$");
    EXPECT_EQ(toks[5].value, "1e+9");
    EXPECT_EQ(toks[6].value, ".5");
    EXPECT_EQ(toks[8].value, "0x1p-2");
}

TEST(GoLexer, SignAfterAHexDigitEIsAnOperator) {
    auto toks = lex("0xE+1");
    EXPECT_EQ(shape(toks), "NON;$");
    EXPECT_EQ(toks[0].value, "0xE");
    EXPECT_EQ(toks[1].value, "+");
}

TEST(GoLexer, MemberAccessIsNotANumber) {
    EXPECT_EQ(shape(lex("x.y 1.5")), "IOIN;$");
}

// ---- operators ---------------------------------------------------------------------------

TEST(GoLexer, GoOperatorsStayWhole) {
    auto toks = lex(":= ++ -- <- ...");
    ASSERT_EQ(toks.size(), 6u);  // five operators + end of file; "..." does not end a statement
    EXPECT_EQ(toks[0].value, ":=");
    EXPECT_EQ(toks[1].value, "++");
    EXPECT_EQ(toks[2].value, "--");
    EXPECT_EQ(toks[3].value, "<-");
    EXPECT_EQ(toks[4].value, "...");
    for (std::size_t i = 0; i < 5; ++i) EXPECT_EQ(toks[i].type, TokenType::OPERATOR);
}

TEST(GoLexer, LogicalOperatorsArriveAsTwoSingleCharacterTokens) {
    // SlopRules::decisionPoints() reads && and || as two consecutive tokens, for every language.
    auto toks = lex("a && b || c");
    EXPECT_EQ(shape(toks), "IOOIOOI;$");
    EXPECT_EQ(toks[1].value, "&");
    EXPECT_EQ(toks[2].value, "&");
    EXPECT_EQ(toks[4].value, "|");
    EXPECT_EQ(toks[5].value, "|");
}

TEST(GoLexer, GenericsSyntax) {
    EXPECT_EQ(shape(lex("func Map[T any](xs []T) []T {")), "KI[II](I[]I)[]I{$");
    EXPECT_EQ(shape(lex("~int")), "OI;$");
}

// ---- automatic semicolons ----------------------------------------------------------------

TEST(GoLexer, SemicolonInsertedAtTheEndOfAStatementLine) {
    EXPECT_EQ(shape(lex("x := 1\ny := 2\n")), "ION;nION;n$");
}

TEST(GoLexer, NoSemicolonAfterOpenersCommasOrOperators) {
    EXPECT_EQ(shape(lex("f(a,\n b)\n")), "I(IPnI);n$");
    EXPECT_EQ(shape(lex("x := a +\n b\n")), "IOIOnI;n$");
    EXPECT_EQ(shape(lex("if x {\n}\n")), "KI{n};n$");
}

TEST(GoLexer, SemicolonAfterReturnBreakContinueFallthrough) {
    EXPECT_EQ(shape(lex("return\nbreak\ncontinue\nfallthrough\n")), "K;nK;nK;nK;n$");
}

TEST(GoLexer, NoSemicolonAfterOtherKeywords) {
    EXPECT_EQ(shape(lex("else\n")), "Kn$");
    EXPECT_EQ(shape(lex("func\n")), "Kn$");
}

TEST(GoLexer, SemicolonAfterIncrementDecrementAndClosers) {
    EXPECT_EQ(shape(lex("x++\ny--\n")), "IO;nIO;n$");
    EXPECT_EQ(shape(lex("a[0]\n")), "I[N];n$");
}

TEST(GoLexer, EndOfFileEndsTheLine) {
    EXPECT_EQ(shape(lex("return")), "K;$");
}

TEST(GoLexer, BlankLinesDoNotInsertExtraSemicolons) {
    EXPECT_EQ(shape(lex("x\n\n\ny\n")), "I;nnnI;n$");
}

TEST(GoLexer, ExplicitSemicolonsInAForHeaderAreKept) {
    EXPECT_EQ(shape(lex("for i := 0; i < n; i++ {")), "KION;IOI;IO{$");
}

TEST(GoLexer, CrLfLineEndingsWork) {
    EXPECT_EQ(count(lex("x := 1\r\ny := 2\r\n"), TokenType::SEMICOLON), 2);
}

TEST(GoLexer, LineCommentEndsTheLineAndTheSemicolonComesFirst) {
    EXPECT_EQ(shape(lex("x := 1 // note\n")), "ION;Cn$");
    EXPECT_EQ(shape(lex("if x { // open\n")), "KI{Cn$");
}

TEST(GoLexer, InlineBlockCommentIsASpace) {
    EXPECT_EQ(shape(lex("x /* c */ := 1\n")), "IBON;n$");
}

TEST(GoLexer, BlockCommentSpanningALineActsAsANewline) {
    auto toks = lex("x /* a\nb */ y\n");
    EXPECT_EQ(shape(toks), "I;BI;n$");
    EXPECT_EQ(toks[3].line, 2);
}

TEST(GoLexer, InsertedSemicolonSitsWhereTheLineEnds) {
    auto toks = lex("x := 1\n");
    ASSERT_EQ(toks[3].type, TokenType::SEMICOLON);
    EXPECT_EQ(toks[3].line, 1);
    EXPECT_EQ(toks[3].col, 7);
    EXPECT_EQ(toks[1].col, 3);  // ':=' starts at column 3

    auto withComment = lex("x // c\n");
    ASSERT_EQ(withComment[1].type, TokenType::SEMICOLON);
    EXPECT_EQ(withComment[1].col, withComment[2].col);  // same spot as the comment it precedes
}

// ---- robustness and realistic input ------------------------------------------------------

TEST(GoLexer, EmptyAndWhitespaceOnlyInput) {
    EXPECT_EQ(shape(lex("")), "$");
    EXPECT_EQ(shape(lex("   \t  ")), "$");
}

TEST(GoLexer, UnterminatedConstructsDoNotCrash) {
    EXPECT_EQ(shape(lex("`abc")), "S;$");
    EXPECT_EQ(shape(lex("x /* abc")), "IB;$");
    EXPECT_EQ(shape(lex("'")), "R;$");
    EXPECT_EQ(shape(lex("\"")), "S;$");
}

TEST(GoLexer, RealisticFunctionTokenizesCleanly) {
    const std::string src =
        "package main\n"
        "\n"
        "import (\n"
        "\t\"fmt\"\n"
        "\t\"os\"\n"
        ")\n"
        "\n"
        "// Greet says hi.\n"
        "func (g *Greeter) Greet(name string) error {\n"
        "\tif name == \"\" {\n"
        "\t\treturn fmt.Errorf(\"empty\")\n"
        "\t}\n"
        "\tfor i, v := range []int{1, 2, 3} {\n"
        "\t\tfmt.Println(i, v)\n"
        "\t}\n"
        "\tch := make(chan int)\n"
        "\tgo func() { ch <- 1 }()\n"
        "\t<-ch\n"
        "\treturn nil\n"
        "}\n";
    auto toks = lex(src);
    EXPECT_EQ(count(toks, TokenType::UNKNOWN), 0);
    EXPECT_EQ(count(toks, TokenType::OPEN_BRACE),   count(toks, TokenType::CLOSE_BRACE));
    EXPECT_EQ(count(toks, TokenType::OPEN_PAREN),   count(toks, TokenType::CLOSE_PAREN));
    EXPECT_EQ(count(toks, TokenType::OPEN_BRACKET), count(toks, TokenType::CLOSE_BRACKET));
    EXPECT_EQ(toks.front().value, "package");
    EXPECT_EQ(toks.back().type, TokenType::END_OF_FILE);

    bool sawRange = false, sawChan = false, sawGo = false, sawArrow = false;
    for (const Token& t : toks) {
        if (t.type == TokenType::KEYWORD && t.value == "range") sawRange = true;
        if (t.type == TokenType::KEYWORD && t.value == "chan")  sawChan = true;
        if (t.type == TokenType::KEYWORD && t.value == "go")    sawGo = true;
        if (t.type == TokenType::OPERATOR && t.value == "<-")   sawArrow = true;
    }
    EXPECT_TRUE(sawRange);
    EXPECT_TRUE(sawChan);
    EXPECT_TRUE(sawGo);
    EXPECT_TRUE(sawArrow);
}
