import Foundation

public struct CodeToken: Hashable, Sendable {
    public enum Kind: Hashable, Sendable { case plain, keyword, string, comment, number, type }
    public let kind: Kind
    public let text: String
}

/// A small lexer that is good enough for reading code in a chat, without a grammar per language.
public enum CodeHighlighter {
    private struct Syntax {
        var lineComments: [String] = ["//"]
        var hasBlockComments = true
        var keywords: Set<String>
        var ignoresCase = false
    }

    private static func words(_ text: String) -> Set<String> {
        Set(text.split(separator: " ").map(String.init))
    }

    private static let common = words(
        """
        abstract actor as async await bool boolean break case catch char class const continue default \
        defer delete do double else enum export extends extension false final finally float fn for \
        func function guard if impl implements import in init int interface internal is let long match \
        mod mut namespace new nil null number override package private protocol pub public return self \
        static string struct super switch template this throw throws trait true try type typeof \
        undefined union unsafe use using var void where while yield
        """)
    private static let python = words(
        """
        False None True and as assert async await break class continue def del elif else except \
        finally for from global if import in is lambda match nonlocal not or pass raise return self \
        try while with yield
        """)
    private static let shell = words(
        """
        case do done elif else esac export fi for function if in local return set then unset until \
        while cd echo exit source sudo
        """)
    private static let sql = words(
        """
        add all alter and as asc begin between by case commit create delete desc distinct drop else \
        end exists from full group having if in index inner insert into is join key left like limit \
        not null offset on or order outer primary references returning right rollback select set \
        table then union unique update values view when where with
        """)
    private static let plainLanguages: Set<String> = [
        "", "text", "txt", "plain", "plaintext", "output", "log", "diff", "markdown", "md",
    ]

    private static func syntax(for language: String) -> Syntax? {
        switch language {
        case "python", "py", "ruby", "rb":
            Syntax(lineComments: ["#"], hasBlockComments: false, keywords: python)
        case "bash", "sh", "zsh", "shell", "console", "fish", "make", "makefile", "dockerfile":
            Syntax(lineComments: ["#"], hasBlockComments: false, keywords: shell)
        case "yaml", "yml", "toml", "ini", "env", "conf":
            Syntax(
                lineComments: ["#"], hasBlockComments: false,
                keywords: ["true", "false", "null", "yes", "no"])
        case "sql", "sqlite", "postgres", "postgresql", "mysql":
            Syntax(lineComments: ["--"], keywords: sql, ignoresCase: true)
        case "json", "jsonc", "json5": Syntax(keywords: ["true", "false", "null"])
        case "css", "scss": Syntax(lineComments: [], keywords: [])
        case "html", "xml", "svg", "vue": Syntax(lineComments: [], hasBlockComments: false, keywords: [])
        default: plainLanguages.contains(language) ? nil : Syntax(keywords: common)
        }
    }

    public static func tokens(_ code: String, language: String?) -> [CodeToken] {
        // Highlighting is a nicety; very large blocks stay plain and fast.
        guard let syntax = syntax(for: language ?? ""), code.utf8.count <= 60_000 else {
            return code.isEmpty ? [] : [CodeToken(kind: .plain, text: code)]
        }
        var lexer = Lexer(Array(code), syntax)
        return lexer.run()
    }

    private struct Lexer {
        let source: [Character]
        let syntax: Syntax
        var index = 0
        var plain = ""
        var tokens: [CodeToken] = []

        init(_ source: [Character], _ syntax: Syntax) {
            self.source = source
            self.syntax = syntax
        }

        mutating func run() -> [CodeToken] {
            while index < source.count {
                let character = source[index]
                if let end = commentEnd() {
                    emit(.comment, to: end)
                } else if character == "\"" || character == "'" || character == "`" {
                    emit(.string, to: stringEnd(character))
                } else if character.isASCII && character.isNumber {
                    emit(.number, to: end { $0.isLetter || $0.isNumber || $0 == "." || $0 == "_" })
                } else if character.isLetter || character == "_" {
                    let stop = end { $0.isLetter || $0.isNumber || $0 == "_" }
                    emit(kind(of: String(source[index..<stop])), to: stop)
                } else {
                    plain.append(character)
                    index += 1
                }
            }
            flush()
            return tokens
        }

        private func kind(of word: String) -> CodeToken.Kind {
            if syntax.keywords.contains(syntax.ignoresCase ? word.lowercased() : word) {
                return .keyword
            }
            let looksLikeType = word.first?.isUppercase == true && word.contains { $0.isLowercase }
            return looksLikeType && !syntax.keywords.isEmpty ? .type : .plain
        }

        private mutating func emit(_ kind: CodeToken.Kind, to end: Int) {
            let text = String(source[index..<end])
            index = end
            if kind == .plain {
                plain += text
                return
            }
            flush()
            tokens.append(CodeToken(kind: kind, text: text))
        }

        private mutating func flush() {
            if !plain.isEmpty { tokens.append(CodeToken(kind: .plain, text: plain)) }
            plain = ""
        }

        private func end(while matches: (Character) -> Bool) -> Int {
            var end = index
            while end < source.count, matches(source[end]) { end += 1 }
            return end
        }

        private func starts(with text: String) -> Bool {
            var position = index
            for character in text {
                guard position < source.count, source[position] == character else { return false }
                position += 1
            }
            return true
        }

        private func commentEnd() -> Int? {
            if syntax.hasBlockComments, starts(with: "/*") {
                var end = index + 2
                while end < source.count {
                    if source[end] == "/", source[end - 1] == "*", end > index + 2 { return end + 1 }
                    end += 1
                }
                return source.count
            }
            for mark in syntax.lineComments where starts(with: mark) {
                // "#" inside a word or "//" inside a URL is not a comment.
                if index > 0, !source[index - 1].isWhitespace, mark == "#" || source[index - 1] == ":" {
                    continue
                }
                return end { $0 != "\n" }
            }
            return nil
        }

        /// Quotes close on their own line, except backticks. An apostrophe stays harmless that way.
        private func stringEnd(_ quote: Character) -> Int {
            var end = index + 1
            while end < source.count {
                if source[end] == "\\" {
                    end += 2
                    continue
                }
                if source[end] == quote { return end + 1 }
                if source[end] == "\n", quote != "`" { return end }
                end += 1
            }
            return source.count
        }
    }
}
