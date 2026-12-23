import Foundation
import Testing

@testable import RachelCore

@Suite struct SecretRedactorTests {
    /// Joined at runtime, so secret scanners do not mistake these samples for real credentials.
    @Test(arguments: [
        ["rna_", "abcdefgh12345678.zyx"], ["sk-", "proj-abcdefghijklmnop1234"],
        ["ghp_", "abcdefghijklmnop1234567"], ["xoxb-", "1234567890-abcdef"],
        ["AKIA", "ABCDEFGHIJKLMNOP"], ["123456789:", "AABBCCDDEEFFGGHHIIJJKKLLMMNNOOPPQQrr"],
        ["eyJ", "hbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2lnbmF0dXJl"],
    ])
    func tokensAreMasked(_ parts: [String]) {
        let secret = parts.joined()
        let result = SecretRedactor.redact("Use \(secret) now")
        #expect(result == "Use [redacted] now")
    }

    @Test(arguments: [
        ("password: hunter22", "hunter22"), ("**Password:** hunter22", "hunter22"),
        (#"{"api_key": "abcd1234"}"#, "abcd1234"), ("the password is hunter22", "hunter22"),
        ("Authorization: Bearer abcdefghijklmnop", "abcdefghijklmnop"),
        ("postgres://app:s3cretpw@db/app", "s3cretpw"),
        ("https://api.example.com/x?token=abc123&y=1", "abc123"),
        ("-----BEGIN PRIVATE " + "KEY-----\nMIIabc\n-----END PRIVATE KEY-----", "MIIabc"),
    ])
    func labelledValuesAreMasked(_ text: String, _ secret: String) {
        let result = SecretRedactor.redact(text)
        #expect(!result.contains(secret))
        #expect(result.contains(SecretRedactor.mask))
    }

    @Test(arguments: [
        "The meeting is at 10:30 on 2026-01-02.", "The token is valid again.",
        "See https://example.com/docs/getting-started", "Version 1.2.3 uses 4096 tokens",
    ])
    func ordinaryTextIsUntouched(_ text: String) {
        #expect(SecretRedactor.redact(text) == text)
    }

    @Test func previewsAreShortPlainAndCannotLeakHalfASecret() {
        let text = "# Done\n\n**All set**, see [the doc](https://example.com).\n\n```\ncode\n```"
        #expect(SecretRedactor.preview(text) == "Done All set, see the doc. [code]")
        let long = String(repeating: "word ", count: 12) + "sk-abcdefghijklmnopqrstuvwxyz"
        let preview = SecretRedactor.preview(long, limit: 70)
        #expect(preview.count <= 70 && !preview.contains("sk-"))
    }
}

@Suite struct MarkdownTests {
    @Test func tablesKeepAlignmentEscapedPipesAndShortRows() {
        let blocks = MarkdownBlockParser.parse(
            """
            Intro
            | Name | Qty | Note |
            |:-----|----:|:----:|
            | a \\| b | 1 | `x|y` |
            | short |
            After
            """)
        #expect(
            blocks == [
                .paragraph("Intro"),
                .table(
                    MarkdownTable(
                        header: ["Name", "Qty", "Note"], alignments: [.leading, .trailing, .center],
                        rows: [["a | b", "1", "`x|y`"], ["short", "", ""]])),
                .paragraph("After"),
            ])
    }

    @Test func aPipeInProseIsNotATable() {
        #expect(MarkdownBlockParser.parse("a | b\nnext") == [.paragraph("a | b\nnext")])
    }

    @Test func codeKeepsItsExactTextAndMayBeUnclosed() {
        let blocks = MarkdownBlockParser.parse(
            "```Swift title\nlet a = 1\n\n# not a heading\n```\n~~~\n```\n~~~\n```py\nx = 1")
        #expect(
            blocks == [
                .code(language: "swift", text: "let a = 1\n\n# not a heading"),
                .code(language: nil, text: "```"),
                .code(language: "py", text: "x = 1"),
            ])
    }

    @Test func listsNestAndContinue() {
        let blocks = MarkdownBlockParser.parse(
            "- one\n  more\n    - deep\n- [x] done\n\n1. first\n2) second\n\nText")
        #expect(
            blocks == [
                .list([
                    MarkdownListItem(marker: .bullet, depth: 0, text: "one\nmore"),
                    MarkdownListItem(marker: .bullet, depth: 1, text: "deep"),
                    MarkdownListItem(marker: .task(done: true), depth: 0, text: "done"),
                    MarkdownListItem(marker: .number(1), depth: 0, text: "first"),
                    MarkdownListItem(marker: .number(2), depth: 0, text: "second"),
                ]),
                .paragraph("Text"),
            ])
    }

    @Test func headingsQuotesDividersAndMath() {
        let blocks = MarkdownBlockParser.parse(
            "## Title ##\n#hashtag\n> quoted\n> - item\n\n---\n$$x^2$$\n\\[\na = b\n\\]\n$$ open")
        #expect(
            blocks == [
                .heading(level: 2, text: "Title"), .paragraph("#hashtag"),
                .quote([
                    .paragraph("quoted"),
                    .list([MarkdownListItem(marker: .bullet, depth: 0, text: "item")]),
                ]),
                .divider, .math("x^2"), .math("a = b"), .paragraph("$$ open"),
            ])
    }

    @Test func hostileInputTerminates() {
        let deep = String(repeating: "> ", count: 5_000) + "x"
        #expect(!MarkdownBlockParser.parse(deep).isEmpty)
        #expect(!MarkdownBlockParser.parse(String(repeating: "- ", count: 5_000)).isEmpty)
        #expect(!MathText.render(String(repeating: "{", count: 20_000)).isEmpty)
        #expect(!MathText.render(String(repeating: "\\frac", count: 20_000)).isEmpty)
        #expect(!MathText.render(String(repeating: "^", count: 20_000) + "x").isEmpty)
    }

    @Test func mathReadsNaturally() {
        #expect(MathText.render(#"E = mc^2"#) == "E = mc²")
        #expect(MathText.render(#"\frac{a+b}{2} \leq \sqrt{x_1}"#) == "(a+b)/2 ≤ √x₁")
        #expect(MathText.render(#"\text{rate}^{abc} \unknown"#) == #"rate^(abc) \unknown"#)
    }

    @Test func highlightingNeverChangesTheCode() {
        let samples = [
            ("swift", "let a = \"x\\\"y\" // note\n/* b */ func go(_ n: Int) -> URL { 0x1F }"),
            ("python", "# hi\ndef f(x):\n    return 'it' + \"unterminated\n"),
            ("sql", "SELECT * FROM t -- all\n"), ("text", "plain // text"), ("", ""),
            ("js", "const u = `a\nb`; // https://example.com\n/*"),
        ]
        for (language, code) in samples {
            let tokens = CodeHighlighter.tokens(code, language: language)
            #expect(tokens.map(\.text).joined() == code)
        }
        let kinds = CodeHighlighter.tokens(samples[0].1, language: "swift").map(\.kind)
        #expect(Set(kinds) == [.keyword, .plain, .string, .comment, .type, .number])
    }
}

@Suite struct SmallHelpersTests {
    @Test func serverAddressesRequireTLSExceptOnThisMachine() throws {
        #expect(
            try APIClient.normalizeServerURL(" api.example.com/ ").absoluteString
                == "https://api.example.com")
        #expect(
            try APIClient.normalizeServerURL("http://localhost:8080").absoluteString
                == "http://localhost:8080")
        #expect(
            try APIClient.normalizeServerURL("https://user:pw@api.example.com/base/?q=1")
                .absoluteString == "https://api.example.com/base")
        for bad in ["http://api.example.com", "ftp://api.example.com", "", "https://"] {
            #expect(throws: APIError.self) { try APIClient.normalizeServerURL(bad) }
        }
    }

    @Test func fileNamesCannotEscapeTheirFolder() {
        #expect(!SafeFileName.make("../../etc/passwd").contains("/"))
        #expect(SafeFileName.make("..") == "file")
        #expect(SafeFileName.make(".hidden") == "hidden")
        let long = SafeFileName.make(String(repeating: "é", count: 400) + ".pdf")
        #expect(long.hasSuffix(".pdf") && long.utf8.count < 200)
    }

    @Test func pathSegmentsAreFullyEscaped() {
        #expect(percentEncode("a/b+c d&e") == "a%2Fb%2Bc%20d%26e")
    }
}

@Suite struct CanvasDocumentTests {
    @Test func thePolicyAlwaysComesBeforeAnyPageContent() throws {
        let page = #"<!DOCTYPE html><HTML lang="en" data-theme='light'><script>x()</script><head></head></HTML>"#
        for html in [page, "<h1>Hi</h1>", "<script>y()</script><html><body></body></html>"] {
            let result = CanvasDocument.build(html, isDark: true)
            let policy = try #require(result.range(of: "Content-Security-Policy"))
            if let script = result.range(of: "<script") { #expect(policy.lowerBound < script.lowerBound) }
            #expect(result.contains(#"data-theme="dark""#) && !result.contains("data-theme='light'"))
        }
        #expect(CanvasDocument.build(page, isDark: false).contains(#"<html lang="en" data-theme="light">"#))
    }

    @Test func onlyWebLinksLeaveTheApp() {
        #expect(CanvasDocument.externalURL("https://example.com/a") != nil)
        for bad in ["file:///etc/passwd", "javascript:alert(1)", "https://", "x-app://run"] {
            #expect(CanvasDocument.externalURL(bad) == nil)
        }
    }
}

@Suite struct InlineMathTests {
    @Test(arguments: [
        ("Area $x^2$ and \\(y_1\\)", "Area x² and y₁"), ("It costs $5 or $10", "It costs $5 or $10"),
        ("`$a_b$` stays", "`$a_b$` stays"), ("$PATH_A and $PATH_B", "$PATH_A and $PATH_B"),
        ("$a*b=c$", #"a\*b=c"#),
    ])
    func mathInProse(_ source: String, _ expected: String) {
        #expect(MathText.renderInline(source) == expected)
    }
}
