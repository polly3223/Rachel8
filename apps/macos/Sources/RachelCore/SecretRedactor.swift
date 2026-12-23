import Foundation

/// Removes credentials from text that leaves the conversation, such as notifications and logs.
public enum SecretRedactor {
    public static let mask = "[redacted]"

    private static let tokens = compile([
        #"\brn[ar]_[A-Za-z0-9._-]{8,}"#,
        #"\b(?:sk|pk|rk)[-_][A-Za-z0-9_-]{12,}"#,
        #"\bgh[pousr]_[A-Za-z0-9]{16,}"#,
        #"\bgithub_pat_[A-Za-z0-9_]{16,}"#,
        #"\bxox[abeoprs]-[A-Za-z0-9-]{10,}"#,
        #"\b(?:AKIA|ASIA)[A-Z0-9]{16}\b"#,
        #"\bAIza[A-Za-z0-9_-]{30,}"#,
        #"\b\d{8,10}:[A-Za-z0-9_-]{30,}"#,
        #"\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}"#,
        #"-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|\z)"#,
    ])
    /// The label stays readable; only the value after it is masked.
    private static let labelled = compile([
        #"(\b(?:bearer|basic)\s+)[A-Za-z0-9+/._~=-]{12,}"#,
        #"((?:password|passwd|passphrase|secret|token|api[ _-]?key|access[ _-]?key|client[ _-]?secret|pairing code)["'*`]*\s*(?:[:=]|\bis\b(?=\S*\s+\S*\d))["'*`\s]*)[^\s"'`,;]{4,}"#,
        #"(\b[a-z][a-z0-9+.-]*://[^\s:/@]+:)[^\s@/]+(?=@)"#,
        #"([?&](?:token|key|secret|sig|signature|password|access_token|api_key|code)=)[^&\s#]+"#,
    ])

    private static func compile(_ patterns: [String]) -> [NSRegularExpression] {
        patterns.compactMap { try? NSRegularExpression(pattern: $0, options: [.caseInsensitive]) }
    }

    public static func redact(_ text: String) -> String {
        var result = text
        for regex in tokens { result = replace(regex, in: result, with: mask) }
        for regex in labelled { result = replace(regex, in: result, with: "$1\(mask)") }
        return result
    }

    private static func replace(_ regex: NSRegularExpression, in text: String, with template: String)
        -> String
    {
        regex.stringByReplacingMatches(
            in: text, range: NSRange(text.startIndex..., in: text), withTemplate: template)
    }

    /// One short, plain, redacted line for a notification body.
    public static func preview(_ text: String, limit: Int = 180) -> String {
        // Redact before shortening, otherwise half a secret could slip through.
        let plain = MarkdownBlockParser.plainText(redact(text))
        guard plain.count > limit else { return plain }
        return plain.prefix(limit - 3).trimmingCharacters(in: .whitespaces) + "..."
    }
}
