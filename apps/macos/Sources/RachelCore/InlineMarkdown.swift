#if canImport(Darwin)
import Foundation

/// Inline styling for one block of text: emphasis, code, links, math and bare web addresses.
public enum InlineMarkdown {
    private static let detector = try? NSDataDetector(
        types: NSTextCheckingResult.CheckingType.link.rawValue)

    public static func attributed(_ source: String) -> AttributedString {
        let options = AttributedString.MarkdownParsingOptions(
            interpretedSyntax: .inlineOnlyPreservingWhitespace,
            failurePolicy: .returnPartiallyParsedIfPossible)
        let text = MathText.renderInline(source)
        guard var result = try? AttributedString(markdown: text, options: options) else {
            return AttributedString(source)
        }
        linkBareAddresses(in: &result)
        return result
    }

    private static func linkBareAddresses(in result: inout AttributedString) {
        let plain = String(result.characters)
        guard plain.contains("://") || plain.contains("www."), let detector else { return }
        let matches = detector.matches(in: plain, range: NSRange(plain.startIndex..., in: plain))
        for match in matches {
            guard let url = match.url, let range = Range(match.range, in: plain) else { continue }
            let start = plain.distance(from: plain.startIndex, to: range.lowerBound)
            let length = plain.distance(from: range.lowerBound, to: range.upperBound)
            let lower = result.characters.index(result.startIndex, offsetBy: start)
            let upper = result.characters.index(lower, offsetBy: length)
            let hasLink = result[lower..<upper].runs.contains { $0.link != nil }
            if !hasLink { result[lower..<upper].link = url }
        }
    }

    /// Links in messages may open web pages and compose mail, never local files or other apps.
    public static func isSafeLink(_ url: URL) -> Bool {
        ["http", "https", "mailto", "tel"].contains(url.scheme?.lowercased() ?? "")
    }
}
#endif
