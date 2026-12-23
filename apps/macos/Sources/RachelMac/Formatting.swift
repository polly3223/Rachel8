import Foundation
import RachelCore

extension TimeInterval {
    /// Minutes and seconds, for example 1:05.
    var clock: String {
        let seconds = isFinite ? Int(max(0, self).rounded(.down)) : 0
        return "\(seconds / 60):" + String(format: "%02d", seconds % 60)
    }
}

extension Int {
    var fileSize: String { Int64(self).formatted(.byteCount(style: .file)) }

    /// A server timestamp as short relative text, for example "5 min. ago".
    var relativeTime: String {
        millisecondsDate.formatted(.relative(presentation: .named, unitsStyle: .abbreviated))
    }

    var dateAndTime: String { millisecondsDate.formatted(date: .abbreviated, time: .shortened) }
}

extension MediaKind {
    var symbol: String {
        switch self {
        case .image: "photo"
        case .voice, .audio: "waveform"
        case .video: "film"
        case .pdf: "doc.richtext"
        case .file: "doc"
        }
    }
}

enum MessageSummary {
    /// One plain line that stands in for a message, for example in a reply quote.
    static func text(_ message: TimelineMessage) -> String {
        let text = MarkdownBlockParser.plainText(String(message.text.prefix(600)))
        if !text.isEmpty { return text }
        if message.kind == .voice { return "Voice message" }
        return message.attachments.first?.fileName ?? "Message"
    }
}
