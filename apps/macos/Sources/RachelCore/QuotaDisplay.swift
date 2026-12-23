import Foundation

// The same reading of the quota as the Status tab in Rachel Hub (src/miniapp/web/status.ts).

extension EngineQuota {
    /// The group that limits the model in use. The other groups say nothing about the current work.
    public func activeGroup(for model: String) -> QuotaGroup? {
        let thirdParty = ["claude", "gpt"]
        let names = thirdParty.contains { model.localizedCaseInsensitiveContains($0) } ? thirdParty : ["gemini"]
        return groups.first { group in names.contains { group.name.localizedCaseInsensitiveContains($0) } }
            ?? groups.first
    }
}

extension QuotaGroup {
    /// "Gemini Models" reads as "Gemini" where the section already says what it is about.
    public var shortName: String {
        let suffix = " models"
        return name.lowercased().hasSuffix(suffix) ? String(name.dropLast(suffix.count)) : name
    }

    /// The five-hour window first, then the week, then anything else in the order it came.
    public var orderedBuckets: [QuotaBucket] {
        buckets.enumerated()
            .sorted { ($0.element.windowOrder, $0.offset) < ($1.element.windowOrder, $1.offset) }
            .map(\.element)
    }
}

extension QuotaBucket {
    public var label: String {
        switch window {
        case "5h": "5-hour"
        case "weekly": "Weekly"
        default: name
        }
    }

    fileprivate var windowOrder: Int {
        switch window {
        case "5h": 0
        case "weekly": 1
        default: 2
        }
    }
}

extension VoiceQuota {
    public var remainingPercent: Double { limit > 0 ? Double(remaining) / Double(limit) * 100 : 0 }

    /// What is left in short form, for example "24.2k left".
    public var compactLeft: String {
        guard limit > 0 else { return "Credits" }
        guard remaining >= 1_000 else { return "\(max(0, remaining)) left" }
        let thousands = String(format: "%.1f", Double(remaining) / 1_000)
        return "\(thousands.hasSuffix(".0") ? String(thousands.dropLast(2)) : thousands)k left"
    }
}

public enum QuotaLevel: Sendable {
    case ok, low, critical

    public init(remainingPercent: Double) {
        self = remainingPercent <= 10 ? .critical : remainingPercent <= 30 ? .low : .ok
    }
}

public enum QuotaReset {
    /// The exact moment, for example "Resets today 13:15" or "Resets Dec 26, 15:00".
    public static func text(at timestamp: Int?, now: Date = .now, timeZone: TimeZone = .current) -> String? {
        guard let timestamp, timestamp > 0 else { return nil }
        let date = Date(timeIntervalSince1970: Double(timestamp) / 1_000)
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = timeZone
        let time = calendar.dateComponents([.hour, .minute], from: date)
        let clock = String(format: "%02d:%02d", time.hour ?? 0, time.minute ?? 0)
        if calendar.isDate(date, inSameDayAs: now) { return "Resets today \(clock)" }
        if let tomorrow = calendar.date(byAdding: .day, value: 1, to: now),
            calendar.isDate(date, inSameDayAs: tomorrow)
        {
            return "Resets tomorrow \(clock)"
        }
        let day = DateFormatter()
        day.locale = Locale(identifier: "en_US_POSIX")
        day.timeZone = timeZone
        day.dateFormat = "MMM d"
        return "Resets \(day.string(from: date)), \(clock)"
    }
}
