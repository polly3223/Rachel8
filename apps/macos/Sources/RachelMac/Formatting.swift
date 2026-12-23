import Foundation
import RachelCore

extension TimeInterval {
    /// Minutes and seconds, for example 1:05.
    var clock: String {
        let seconds = isFinite ? Int(max(0, self).rounded(.down)) : 0
        return "\(seconds / 60):" + String(format: "%02d", seconds % 60)
    }
}

extension TimeInterval {
    /// How long something has been going on. Units keep it from looking like a time of day.
    var elapsed: String {
        let seconds = isFinite ? Int(max(0, self)) : 0
        if seconds < 60 { return "\(seconds)s" }
        if seconds < 3_600 { return "\(seconds / 60)m" }
        return "\(seconds / 3_600)h \(seconds % 3_600 / 60)m"
    }
}

extension Int {
    var fileSize: String { Int64(self).formatted(.byteCount(style: .file)) }

    /// A server timestamp as short relative text, for example "5 min. ago".
    var relativeTime: String {
        millisecondsDate.formatted(.relative(presentation: .named, unitsStyle: .abbreviated))
    }

    /// When something is due, naming the day only as precisely as needed.
    var dueTime: String {
        let date = millisecondsDate
        let time = date.formatted(.dateTime.hour().minute())
        if Calendar.current.isDateInToday(date) { return time }
        if Calendar.current.isDateInTomorrow(date) { return "Tomorrow \(time)" }
        if date.timeIntervalSinceNow < 6 * 86_400 {
            return "\(date.formatted(.dateTime.weekday(.wide))) \(time)"
        }
        return date.formatted(.dateTime.day().month(.abbreviated).hour().minute())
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
