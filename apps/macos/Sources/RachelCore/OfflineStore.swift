import Foundation

/// Small, atomic JSON files that let the app open instantly and survive being offline.
/// Tokens never go here; they live in the Keychain.
public actor OfflineStore {
    public enum Key: String, Sendable {
        case account, conversation, hub, todos, canvas, outbox
    }

    public nonisolated let directory: URL
    private let encoder = JSONEncoder()
    private let decoder = JSONDecoder()

    public init(directory: URL) { self.directory = directory }

    public static func defaultDirectory() -> URL {
        let base =
            FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
        return base.appendingPathComponent("Rachel", isDirectory: true)
    }

    private func file(_ key: Key) -> URL {
        directory.appendingPathComponent("\(key.rawValue).json")
    }

    /// A damaged or outdated cache is treated as absent; the server remains the source of truth.
    public func load<Value: Decodable & Sendable>(_ key: Key, as type: Value.Type = Value.self)
        -> Value?
    {
        guard let data = try? Data(contentsOf: file(key)) else { return nil }
        return try? decoder.decode(Value.self, from: data)
    }

    public func save<Value: Encodable & Sendable>(_ value: Value, for key: Key) throws {
        try Self.makePrivateDirectory(directory)
        try encoder.encode(value).write(to: file(key), options: .atomic)
    }

    public func remove(_ key: Key) { try? FileManager.default.removeItem(at: file(key)) }

    public func wipe() { try? FileManager.default.removeItem(at: directory) }

    static func makePrivateDirectory(_ url: URL) throws {
        try FileManager.default.createDirectory(
            at: url, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    }
}

/// The settled conversation plus the event cursor. They are saved together, so a crash can never
/// leave the cursor ahead of the messages it accounts for.
public struct ConversationLog: Codable, Sendable, Equatable {
    public private(set) var messages: [TimelineMessage] = []
    /// Sequence of the last applied event. Nil means history must be fetched before resuming.
    public private(set) var cursor: Int?
    public private(set) var hasOlder = false

    public init() {}

    /// Inserts or replaces by id and keeps server order. Returns true when the message is new.
    @discardableResult
    public mutating func upsert(_ message: TimelineMessage) -> Bool {
        if let index = messages.lastIndex(where: { $0.id == message.id }) {
            messages[index] = message
            return false
        }
        let index = messages.lastIndex { $0.seq < message.seq }.map { $0 + 1 } ?? 0
        messages.insert(message, at: index)
        return true
    }

    /// Applies a live event. Replays are harmless: a known message is only refreshed, never added.
    @discardableResult
    public mutating func apply(_ frame: RealtimeFrame) -> TimelineMessage? {
        let message: TimelineMessage
        switch frame.event {
        case .messageCreated(let value), .messageUpdated(let value): message = value
        default: return nil
        }
        if let current = cursor { cursor = max(current, frame.seq) }
        let isBeforeLoadedRange = hasOlder && message.seq < (messages.first?.seq ?? 0)
        if isBeforeLoadedRange { return nil }
        return upsert(message) ? message : nil
    }

    /// Forget the cursor until fresh history arrives, so an interrupted resync is always repeated.
    public mutating func invalidateCursor() { cursor = nil }

    /// Starts over from the newest page. Live messages that raced past the page are kept.
    public mutating func reset(to page: MessagePage) {
        let newer = messages.filter { $0.seq > page.latestSeq }
        messages = page.messages
        for message in newer { upsert(message) }
        hasOlder = page.hasMore
        cursor = max(page.latestSeq, newer.last?.seq ?? 0)
    }

    public mutating func prepend(_ page: MessagePage) {
        for message in page.messages { upsert(message) }
        hasOlder = page.hasMore
    }

    /// The part worth keeping on disk.
    public func trimmed(to limit: Int) -> ConversationLog {
        guard messages.count > limit else { return self }
        var copy = self
        copy.messages = Array(messages.suffix(limit))
        copy.hasOlder = true
        return copy
    }
}
