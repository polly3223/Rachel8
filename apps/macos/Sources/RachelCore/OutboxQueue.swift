import Foundation

public struct TodoPatch: Codable, Hashable, Sendable {
    public var text: String?
    public var done: Bool?
    public var section: String?

    public init(text: String? = nil, done: Bool? = nil, section: String? = nil) {
        self.text = text
        self.done = done
        self.section = section
    }
}

public enum TodoCommand: Codable, Hashable, Sendable {
    case add(localId: String, text: String, section: String?)
    case update(id: String, patch: TodoPatch)
    case delete(id: String)

    func resolving(_ aliases: [String: String]) -> TodoCommand {
        func resolve(_ id: String) -> String {
            var current = id
            var seen: Set<String> = []
            while let next = aliases[current], seen.insert(current).inserted { current = next }
            return current
        }
        switch self {
        case .add: return self
        case .update(let id, let patch): return .update(id: resolve(id), patch: patch)
        case .delete(let id): return .delete(id: resolve(id))
        }
    }
}

/// A file copied into the outbox, so it can still be sent if the original is moved or deleted.
public struct OutgoingAttachment: Codable, Hashable, Identifiable, Sendable {
    public let id: String
    public let fileName: String
    public let mimeType: String
    public let kind: MediaKind
    public let sizeBytes: Int
    public let durationSeconds: Double?
    var mediaId: String?
}

public struct OutgoingMessage: Codable, Hashable, Sendable {
    public let clientMessageId: String
    public let text: String
    public var attachments: [OutgoingAttachment]
    public let replyToMessageId: String?
    public let createdAt: Int
}

public struct OutboxEntry: Codable, Hashable, Identifiable, Sendable {
    public enum Payload: Codable, Hashable, Sendable {
        case message(OutgoingMessage)
        case todo(TodoCommand)
    }
    public enum State: String, Codable, Sendable { case waiting, sending, failed }

    public let id: String
    public internal(set) var payload: Payload
    public internal(set) var state: State = .waiting
    public internal(set) var attempts = 0
    public internal(set) var error: String?

    public var message: OutgoingMessage? {
        if case .message(let message) = payload { return message }
        return nil
    }

    public var todo: TodoCommand? {
        if case .todo(let command) = payload { return command }
        return nil
    }
}

public enum OutboxEvent: Sendable {
    case entries([OutboxEntry])
    case delivered(SendMessageResponse)
    case todos(TodoDocument)
    /// A queued to-do edit the server refused for good.
    case rejected(String)
}

/// The network operations the queue needs. Every one of them is safe to repeat.
public protocol OutboxTransport: Sendable {
    func upload(_ attachment: OutgoingAttachment, from file: URL) async throws -> MediaItem
    func send(_ request: SendMessageRequest) async throws -> SendMessageResponse
    func apply(_ command: TodoCommand, requestId: String) async throws
        -> (item: TodoItem?, todos: TodoDocument)?
}

/// Durable, ordered delivery of everything the user does. Entries are written to disk before any
/// network call and carry stable ids, so a crash or a lost response never loses or repeats work.
/// Messages and to-do edits use separate lanes; a large upload does not hold back a checkbox.
public actor OutboxQueue {
    private enum Lane: CaseIterable { case messages, todos }

    public nonisolated let events: AsyncStream<OutboxEvent>
    private nonisolated let continuation: AsyncStream<OutboxEvent>.Continuation
    public nonisolated let filesDirectory: URL

    private let store: OfflineStore
    private let transport: any OutboxTransport
    private var entries: [OutboxEntry] = []
    private var restoration: Task<Void, Never>?
    private var running: [Lane: Task<Void, Never>] = [:]
    private var retries: [Lane: Task<Void, Never>] = [:]
    /// Ids an item had before the server renamed it, so a later edit still finds it.
    private var aliases: [String: String] = [:]

    public init(store: OfflineStore, transport: any OutboxTransport) {
        self.store = store
        self.transport = transport
        filesDirectory = store.directory.appendingPathComponent("outbox-files", isDirectory: true)
        (events, continuation) = AsyncStream.makeStream(of: OutboxEvent.self)
    }

    /// Loads work left over from the last launch. Safe to call repeatedly; it happens once.
    public func restore() async {
        let task = restoration ?? Task { await self.loadSaved() }
        restoration = task
        await task.value
    }

    private func loadSaved() async {
        entries = (await store.load(.outbox, as: [OutboxEntry].self) ?? []).map { entry in
            var entry = entry
            if entry.state == .sending { entry.state = .waiting }
            return entry
        }
        removeOrphanedFiles()
        continuation.yield(.entries(entries))
    }

    // MARK: Attachments

    public nonisolated func file(for attachment: OutgoingAttachment) -> URL {
        filesDirectory.appendingPathComponent(attachment.id, isDirectory: true)
            .appendingPathComponent(SafeFileName.make(attachment.fileName))
    }

    /// Copies a file in. `move` avoids duplicating data the app itself just created.
    public nonisolated func stage(
        _ source: URL, fileName: String? = nil, kind: MediaKind? = nil,
        durationSeconds: Double? = nil, move: Bool = false
    ) throws -> OutgoingAttachment {
        let name = SafeFileName.make(fileName ?? source.lastPathComponent)
        var isFolder: ObjCBool = false
        _ = FileManager.default.fileExists(atPath: source.path, isDirectory: &isFolder)
        if isFolder.boolValue { throw OutboxError.folder(name) }
        let id = UUID().uuidString.lowercased()
        let folder = filesDirectory.appendingPathComponent(id, isDirectory: true)
        try OfflineStore.makePrivateDirectory(folder)
        let target = folder.appendingPathComponent(name)
        do {
            if move {
                try FileManager.default.moveItem(at: source, to: target)
            } else {
                try FileManager.default.copyItem(at: source, to: target)
            }
            let attributes = try FileManager.default.attributesOfItem(atPath: target.path)
            let size = (attributes[.size] as? NSNumber)?.intValue ?? 0
            guard size > 0 else { throw OutboxError.emptyFile(name) }
            let type = MediaType.infer(fileName: name)
            return OutgoingAttachment(
                id: id, fileName: name, mimeType: type.mimeType, kind: kind ?? type.kind,
                sizeBytes: size, durationSeconds: durationSeconds)
        } catch {
            try? FileManager.default.removeItem(at: folder)
            throw error
        }
    }

    public nonisolated func discardFile(_ attachment: OutgoingAttachment) {
        try? FileManager.default.removeItem(
            at: filesDirectory.appendingPathComponent(attachment.id, isDirectory: true))
    }

    /// Files staged in a composer that was never sent have no owner after a relaunch. Recent ones
    /// are spared because they may belong to a composer that is open right now.
    private func removeOrphanedFiles() {
        let cutoff = Date().addingTimeInterval(-600)
        let owned = Set(entries.compactMap(\.message).flatMap(\.attachments).map(\.id))
        let found = try? FileManager.default.contentsOfDirectory(atPath: filesDirectory.path)
        for name in found ?? [] where !owned.contains(name) {
            let url = filesDirectory.appendingPathComponent(name)
            let attributes = try? FileManager.default.attributesOfItem(atPath: url.path)
            guard let modified = attributes?[.modificationDate] as? Date, modified < cutoff else {
                continue
            }
            try? FileManager.default.removeItem(at: url)
        }
    }

    // MARK: Queueing

    /// Returns once the entry is safely on disk.
    @discardableResult
    public func enqueue(_ payload: OutboxEntry.Payload) async throws -> OutboxEntry {
        await restore()
        let id: String
        var resolved = payload
        switch payload {
        case .message(let message): id = message.clientMessageId
        case .todo(let command):
            id = UUID().uuidString.lowercased()
            resolved = .todo(command.resolving(aliases))
        }
        let entry = OutboxEntry(id: id, payload: resolved)
        entries.append(entry)
        do {
            try await persist()
        } catch {
            entries.removeAll { $0.id == id }
            throw error
        }
        continuation.yield(.entries(entries))
        kick()
        return entry
    }

    public func retry(_ id: String) async {
        guard let index = entries.firstIndex(where: { $0.id == id && $0.state == .failed }) else {
            return
        }
        if case .message(var message) = entries[index].payload {
            // Ask the server again: finished uploads are recognized by their stable id.
            for position in message.attachments.indices { message.attachments[position].mediaId = nil }
            entries[index].payload = .message(message)
        }
        entries[index].state = .waiting
        entries[index].error = nil
        await publish()
        kick()
    }

    /// An entry that is being sent right now may already have reached the server, so it stays.
    public func discard(_ id: String) async {
        guard let entry = entries.first(where: { $0.id == id }), entry.state != .sending else {
            return
        }
        entries.removeAll { $0.id == id }
        for attachment in entry.message?.attachments ?? [] { discardFile(attachment) }
        await publish()
    }

    /// Try now: called when the connection returns and after every enqueue.
    public func kick() {
        for lane in Lane.allCases {
            retries[lane]?.cancel()
            retries[lane] = nil
            guard running[lane] == nil, next(in: lane) != nil else { continue }
            running[lane] = Task { await self.drain(lane) }
        }
    }

    public func stop() {
        for task in running.values { task.cancel() }
        for task in retries.values { task.cancel() }
        retries.removeAll()
    }

    public func clear() async {
        stop()
        entries.removeAll()
        aliases.removeAll()
        await store.remove(.outbox)
        try? FileManager.default.removeItem(at: filesDirectory)
        continuation.yield(.entries(entries))
    }

    // MARK: Delivery

    private func next(in lane: Lane) -> OutboxEntry? {
        entries.first { entry in
            entry.state == .waiting && (lane == .messages) == (entry.message != nil)
        }
    }

    private func drain(_ lane: Lane) async {
        defer { running[lane] = nil }
        while !Task.isCancelled, let entry = next(in: lane) {
            set(entry.id) { $0.state = .sending }
            continuation.yield(.entries(entries))
            do {
                try await deliver(entry)
                entries.removeAll { $0.id == entry.id }
                await publish()
            } catch {
                guard await recover(entry, from: error) else {
                    scheduleRetry(lane, attempts: entry.attempts + 1, after: error)
                    return
                }
            }
        }
    }

    /// Returns true when the lane can move on to the next entry.
    private func recover(_ entry: OutboxEntry, from error: any Error) async -> Bool {
        let isPermanent = (error as? APIError)?.isPermanent ?? (error is OutboxError)
        if isPermanent, entry.todo != nil {
            entries.removeAll { $0.id == entry.id }
            continuation.yield(.rejected(error.localizedDescription))
        } else {
            set(entry.id) {
                $0.attempts += 1
                $0.state = isPermanent ? .failed : .waiting
                $0.error = isPermanent ? error.localizedDescription : nil
            }
        }
        await publish()
        return isPermanent
    }

    private func scheduleRetry(_ lane: Lane, attempts: Int, after error: any Error) {
        if case .unauthorized? = error as? APIError { return }
        if case .notPaired? = error as? APIError { return }
        if Task.isCancelled { return }
        let delay = min(60, pow(2, Double(min(attempts, 6))))
        retries[lane] = Task {
            try? await Task.sleep(for: .seconds(delay))
            if !Task.isCancelled { self.kick() }
        }
    }

    private func deliver(_ entry: OutboxEntry) async throws {
        switch entry.payload {
        case .message(let message): try await deliver(message, entryId: entry.id)
        case .todo(let command):
            guard let result = try await transport.apply(command, requestId: entry.id) else { return }
            if let item = result.item { rename(command, to: item.id) }
            continuation.yield(.todos(result.todos))
        }
    }

    private func deliver(_ message: OutgoingMessage, entryId: String) async throws {
        var message = message
        for index in message.attachments.indices where message.attachments[index].mediaId == nil {
            let attachment = message.attachments[index]
            let source = file(for: attachment)
            guard FileManager.default.fileExists(atPath: source.path) else {
                throw OutboxError.missingFile(attachment.fileName)
            }
            message.attachments[index].mediaId = try await transport.upload(attachment, from: source).id
            let progress = message
            set(entryId) { $0.payload = .message(progress) }
            try await persist()
        }
        let response = try await transport.send(
            SendMessageRequest(
                clientMessageId: message.clientMessageId,
                text: message.text,
                attachmentIds: message.attachments.compactMap(\.mediaId),
                replyToMessageId: message.replyToMessageId,
                clientCreatedAt: message.createdAt))
        continuation.yield(.delivered(response))
        for attachment in message.attachments { discardFile(attachment) }
    }

    private func rename(_ command: TodoCommand, to id: String) {
        let previous: String
        switch command {
        case .add(let localId, _, _): previous = localId
        case .update(let oldId, _): previous = oldId
        case .delete: return
        }
        guard previous != id else { return }
        aliases[id] = nil
        aliases[previous] = id
        for index in entries.indices {
            if case .todo(let queued) = entries[index].payload {
                entries[index].payload = .todo(queued.resolving(aliases))
            }
        }
    }

    // MARK: State

    private func set(_ id: String, _ change: (inout OutboxEntry) -> Void) {
        guard let index = entries.firstIndex(where: { $0.id == id }) else { return }
        change(&entries[index])
    }

    private func persist() async throws { try await store.save(entries, for: .outbox) }

    private func publish() async {
        try? await persist()
        continuation.yield(.entries(entries))
    }
}

public enum OutboxError: LocalizedError, Sendable {
    case missingFile(String)
    case emptyFile(String)
    case folder(String)

    public var errorDescription: String? {
        switch self {
        case .missingFile(let name): "\(name) is no longer available on this device."
        case .emptyFile(let name): "\(name) is empty."
        case .folder(let name): "\(name) is a folder. Compress it first, then attach the archive."
        }
    }
}

extension TodoDocument {
    /// What the list looks like once the queued edits land.
    public func applying(_ commands: [TodoCommand]) -> TodoDocument {
        var copy = self
        for command in commands { copy.apply(command) }
        copy.openCount = copy.sections.reduce(0) { $0 + $1.items.count }
        return copy
    }

    public func item(_ id: String) -> TodoItem? {
        sections.flatMap(\.items).first { $0.id == id } ?? done.first { $0.id == id }
    }

    private mutating func remove(_ id: String) {
        for index in sections.indices { sections[index].items.removeAll { $0.id == id } }
        done.removeAll { $0.id == id }
    }

    private mutating func insert(_ item: TodoItem, into title: String?) {
        let index = sections.firstIndex { section in
            title.map { section.title.lowercased() == $0.lowercased() } ?? true
        }
        if let index {
            sections[index].items.append(item)
        } else {
            sections.append(TodoSection(title: title ?? "To-Do", items: [item]))
        }
    }

    private mutating func apply(_ command: TodoCommand) {
        switch command {
        case .add(let localId, let text, let section):
            insert(TodoItem(id: localId, text: text, done: false, section: section ?? ""), into: section)
        case .delete(let id):
            remove(id)
        case .update(let id, let patch):
            update(id, patch)
        }
    }

    private mutating func update(_ id: String, _ patch: TodoPatch) {
        guard var item = item(id) else { return }
        let wasDone = item.done
        let previousSection = item.section
        item.text = patch.text ?? item.text
        item.done = patch.done ?? item.done
        if !item.done { item.section = patch.section ?? (wasDone ? "" : item.section) }
        let staysPut = wasDone == item.done && previousSection == item.section
        if staysPut {
            for index in sections.indices {
                sections[index].items = sections[index].items.map { $0.id == id ? item : $0 }
            }
            done = done.map { $0.id == id ? item : $0 }
            return
        }
        remove(id)
        if item.done {
            done.insert(item, at: 0)
        } else {
            insert(item, into: item.section.isEmpty ? nil : item.section)
        }
    }
}
