import Foundation
import Observation

public struct AppNotification: Sendable, Equatable {
    public let id: String
    public let title: String
    /// Already redacted and shortened.
    public let body: String
}

/// The single observable source of truth for every screen, on every Apple platform.
@MainActor
@Observable
public final class RachelStore {
    public enum Phase: Equatable, Sendable {
        case loading
        case unpaired(reason: String?)
        case ready
    }

    private struct Account: Codable, Sendable { let serverURL: URL }

    public private(set) var phase: Phase = .loading
    public private(set) var connection: ConnectionState = .offline
    public private(set) var conversation = ConversationLog()
    public private(set) var isLoadingOlder = false
    public private(set) var hub: HubSnapshot?
    public private(set) var running: [RunningItem] = []
    public private(set) var canvas: CanvasState?
    public private(set) var outbox: [OutboxEntry] = []
    public private(set) var transferProgress: [String: Double] = [:]
    public private(set) var serverURL: URL?
    public private(set) var deviceName = ""
    /// The last problem worth telling the user about. Views present and clear it.
    public var notice: String?

    /// Called for replies and finished work that arrive live. The app decides whether to alert.
    @ObservationIgnored public var onNotification: (@MainActor (AppNotification) -> Void)?

    public let api: APIClient
    public let media: MediaTransferClient
    public let queue: OutboxQueue

    private var savedTodos = TodoDocument.empty
    @ObservationIgnored private let cache: OfflineStore
    @ObservationIgnored private let realtime: RealtimeClient
    @ObservationIgnored private let platform: String
    @ObservationIgnored private var hasStarted = false
    @ObservationIgnored private var hasLiveActivity = false
    @ObservationIgnored private var saveTask: Task<Void, Never>?
    @ObservationIgnored private var listeners: [Task<Void, Never>] = []

    private static let cachedMessages = 400
    private static let pageSize = 100
    private static let notificationWindow: TimeInterval = 15 * 60

    public init(
        credentials: any CredentialStoring,
        directory: URL = OfflineStore.defaultDirectory(),
        mediaDirectory: URL = MediaTransferClient.defaultCacheDirectory(),
        platform: String = "macos",
        realtime: (@Sendable (APIClient) -> RealtimeClient)? = nil
    ) {
        self.platform = platform
        api = APIClient(store: credentials)
        cache = OfflineStore(directory: directory)
        media = MediaTransferClient(api: api, cacheDirectory: mediaDirectory)
        queue = OutboxQueue(
            store: cache, transport: LiveOutboxTransport(api: api, media: media))
        self.realtime = realtime?(api) ?? RealtimeClient(api: api)
    }

    // MARK: Derived state

    public var messages: [TimelineMessage] { conversation.messages }

    /// Queued messages, minus any whose server copy already arrived over the live connection.
    public var pendingMessages: [OutboxEntry] {
        let queued = outbox.filter { $0.message != nil }
        guard !queued.isEmpty else { return [] }
        let settled = Set(conversation.messages.suffix(200).compactMap(\.clientMessageId))
        return queued.filter { !settled.contains($0.id) }
    }

    /// The server's list with queued edits already applied, so offline changes show at once.
    public var todos: TodoDocument { savedTodos.applying(outbox.compactMap(\.todo)) }

    public var hasPendingTodos: Bool { outbox.contains { $0.todo != nil } }

    public var activeRuns: [RunningItem] { running.filter(\.isRunning) }

    /// The chat turn that Stop refers to.
    public var activeChatRun: RunningItem? {
        activeRuns.first { $0.kind == .chat } ?? running.first { $0.kind == .chat }
    }

    // MARK: Lifecycle

    /// Shows cached state first, then connects.
    public func start() async {
        guard !hasStarted else { return }
        hasStarted = true
        listen()
        let restored: DeviceCredentials?
        do {
            restored = try await api.restore()
        } catch {
            phase = .unpaired(reason: error.localizedDescription)
            return
        }
        guard let restored else {
            phase = .unpaired(reason: nil)
            return
        }
        await loadCache()
        await queue.restore()
        await connect(restored)
        await media.prune()
    }

    public func pair(server: String, code: String, deviceName: String) async throws {
        let name = deviceName.trimmingCharacters(in: .whitespacesAndNewlines)
        try await api.pair(
            server: server, code: code.trimmingCharacters(in: .whitespacesAndNewlines),
            deviceName: String((name.isEmpty ? "Mac" : name).prefix(80)), platform: platform)
        guard let credentials = await api.currentCredentials() else { throw APIError.notPaired }
        // Another server's conversation and queued work must never mix with this one's.
        let account: Account? = await cache.load(.account)
        if let account, account.serverURL != credentials.serverURL { await clearLocalData() }
        await loadCache()
        await queue.restore()
        await connect(credentials)
    }

    public func unpair() async {
        await realtime.stop()
        do {
            try await api.unpair()
        } catch {
            notice = error.localizedDescription
        }
        await clearLocalData()
        phase = .unpaired(reason: nil)
    }

    /// After the Mac wakes or the network changes.
    public func reconnect() {
        guard phase == .ready else { return }
        Task { await realtime.reconnectNow() }
    }

    /// Flush what is only in memory, for example before quitting.
    public func persistNow() async {
        saveTask?.cancel()
        await save()
    }

    private func connect(_ credentials: DeviceCredentials) async {
        serverURL = credentials.serverURL
        deviceName = credentials.deviceName
        try? await cache.save(Account(serverURL: credentials.serverURL), for: .account)
        phase = .ready
        await realtime.start { [weak self] in await self?.conversation.cursor }
    }

    private func clearLocalData() async {
        saveTask?.cancel()
        await queue.clear()
        await media.clearCache()
        await cache.wipe()
        conversation = ConversationLog()
        savedTodos = .empty
        hub = nil
        canvas = nil
        running = []
        transferProgress = [:]
        serverURL = nil
    }

    private func loadCache() async {
        if let saved: ConversationLog = await cache.load(.conversation), conversation.messages.isEmpty {
            conversation = saved
        }
        if let saved: HubSnapshot = await cache.load(.hub) { hub = saved }
        if let saved: TodoDocument = await cache.load(.todos) { savedTodos = saved }
        if let saved: CanvasState = await cache.load(.canvas) { canvas = saved }
    }

    private func scheduleSave() {
        saveTask?.cancel()
        saveTask = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(500))
            if !Task.isCancelled { await self?.save() }
        }
    }

    private func save() async {
        guard phase == .ready else { return }
        try? await cache.save(conversation.trimmed(to: Self.cachedMessages), for: .conversation)
        try? await cache.save(savedTodos, for: .todos)
        if let hub { try? await cache.save(hub, for: .hub) }
        if let canvas { try? await cache.save(canvas, for: .canvas) }
    }

    // MARK: Live updates

    private func listen() {
        let updates = realtime.updates
        let events = queue.events
        let progress = media.progress
        listeners = [
            Task { [weak self] in
                for await update in updates { await self?.handle(update) }
            },
            Task { [weak self] in
                for await event in events { self?.handle(event) }
            },
            Task { [weak self] in
                for await item in progress { self?.record(item) }
            },
        ]
    }

    private func record(_ item: TransferProgress) {
        transferProgress[item.id] = item.fraction >= 1 ? nil : item.fraction
    }

    private func handle(_ update: RealtimeUpdate) async {
        switch update {
        case .state(let state):
            connection = state
            if state != .online { hasLiveActivity = false }
            if state == .unpaired { await handleRevocation() }
            if state == .online { await queue.kick() }
        case .frame(let frame):
            await handle(frame)
        }
    }

    /// Queued work and history stay on this Mac so pairing again continues where it stopped.
    private func handleRevocation() async {
        await save()
        try? await api.forgetCredentials()
        phase = .unpaired(reason: APIError.unauthorized.localizedDescription)
    }

    private func handle(_ frame: RealtimeFrame) async {
        switch frame.event {
        case .hello(_, let resync):
            if resync { conversation.invalidateCursor() }
            Task { await self.refresh() }
        case .messageCreated, .messageUpdated:
            if let added = conversation.apply(frame) { notifyIfNeeded(added) }
            scheduleSave()
        case .activity(let items):
            applyActivity(items)
        case .hub(let snapshot):
            let todosChanged = snapshot.todos != hub?.todos
            adopt(snapshot)
            if todosChanged { Task { await self.refreshTodos() } }
        case .canvas(let summary):
            if summary?.revision != canvas?.canvas?.revision { Task { await self.refreshCanvas() } }
        case .pong, .unknown:
            break
        }
    }

    private func notifyIfNeeded(_ message: TimelineMessage) {
        guard message.role != .user, message.kind != .progress,
            Date().timeIntervalSince(message.createdAt.millisecondsDate) < Self.notificationWindow
        else { return }
        var body = SecretRedactor.preview(message.text)
        if body.isEmpty { body = message.kind == .voice ? "Voice message" : "Sent an attachment" }
        let title = message.kind == .question ? "Rachel has a question" : "Rachel"
        onNotification?(AppNotification(id: message.id, title: title, body: body))
    }

    private func applyActivity(_ items: [RunningItem]) {
        let previous = running
        running = items
        // Only compare snapshots from one connection; after a gap a missing worker proves nothing.
        defer { hasLiveActivity = connection == .online }
        guard hasLiveActivity else { return }
        let current = Set(items.map(\.id))
        for item in previous
        where item.kind == .worker && item.isRunning && !item.stopped && !current.contains(item.id) {
            onNotification?(
                AppNotification(
                    id: "\(item.id):\(item.runId)", title: "Worker finished",
                    body: SecretRedactor.preview(item.label)))
        }
    }

    // MARK: Loading

    public func refresh() async {
        async let history: Void = loadHistoryIfNeeded()
        async let hub: Void = refreshHub()
        async let todos: Void = refreshTodos()
        async let canvas: Void = refreshCanvas()
        _ = await (history, hub, todos, canvas)
    }

    private func loadHistoryIfNeeded() async {
        guard conversation.cursor == nil else { return }
        do {
            conversation.reset(to: try await api.messages(limit: Self.pageSize))
            scheduleSave()
        } catch {
            // Without a cursor the next connection simply asks for history again.
            await realtime.reconnectNow()
        }
    }

    public func loadOlder() async {
        guard !isLoadingOlder, conversation.hasOlder, let first = messages.first else { return }
        isLoadingOlder = true
        defer { isLoadingOlder = false }
        do {
            conversation.prepend(try await api.messages(beforeSeq: first.seq, limit: Self.pageSize))
        } catch {
            report(error)
        }
    }

    public func refreshHub() async {
        guard let snapshot = try? await api.hub() else { return }
        adopt(snapshot)
    }

    /// A snapshot may be older than the live activity stream, which wins while it is flowing.
    private func adopt(_ snapshot: HubSnapshot) {
        hub = snapshot
        if !hasLiveActivity { running = snapshot.status.running }
        scheduleSave()
    }

    public func refreshTodos() async {
        guard let document = try? await api.todos() else { return }
        savedTodos = document
        scheduleSave()
    }

    public func refreshCanvas() async {
        guard let state = try? await api.canvas() else { return }
        canvas = state
        scheduleSave()
    }

    /// Connection problems already show in the status indicator, so they do not interrupt.
    public func report(_ error: any Error) {
        if error is CancellationError { return }
        if let error = error as? URLError {
            notice = error.code == .cancelled ? nil : "The server cannot be reached right now."
            return
        }
        notice = error.localizedDescription
    }

    @discardableResult
    private func attempt(_ work: () async throws -> Void) async -> Bool {
        do {
            try await work()
            return true
        } catch {
            report(error)
            return false
        }
    }

    // MARK: Chat

    /// Accepts the message once it is safely queued. Returns false if it could not be stored.
    @discardableResult
    public func send(
        _ text: String, attachments: [OutgoingAttachment] = [], replyTo: String? = nil
    ) async -> Bool {
        let body = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !body.isEmpty || !attachments.isEmpty else { return false }
        let message = OutgoingMessage(
            clientMessageId: UUID().uuidString.lowercased(), text: body, attachments: attachments,
            replyToMessageId: replyTo, createdAt: Date().milliseconds)
        return await attempt { try await queue.enqueue(.message(message)) }
    }

    /// Starts uploading while the user is still typing. Failures are retried when sending.
    public func prepareUpload(_ attachment: OutgoingAttachment) {
        transferProgress[attachment.id] = 0
        let source = queue.file(for: attachment)
        Task {
            _ = try? await media.upload(attachment, from: source)
            transferProgress[attachment.id] = nil
        }
    }

    public func discardDraft(_ attachment: OutgoingAttachment) {
        queue.discardFile(attachment)
        transferProgress[attachment.id] = nil
        Task { await media.cancelUpload(attachment.id) }
    }

    public func retry(_ entry: OutboxEntry) { Task { await queue.retry(entry.id) } }
    public func discard(_ entry: OutboxEntry) { Task { await queue.discard(entry.id) } }

    public func retryTelegramDelivery(_ message: TimelineMessage) async {
        guard let runId = message.runId else { return }
        await attempt { try await api.retryDelivery(runId) }
    }

    // MARK: Runs and workers

    public func stop(_ item: RunningItem) async {
        await attempt {
            if let workerId = item.workerId {
                try await api.stopWorker(workerId)
            } else {
                try await api.stopRun(item.runId)
            }
        }
        await refreshHub()
    }

    public func resume(runId: Int) async {
        await attempt { try await api.resumeRun(runId) }
        await refreshHub()
    }

    // MARK: To-dos

    public func addTodo(_ text: String, section: String?) async {
        let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        let localId = "local-\(UUID().uuidString.lowercased())"
        await queueTodo(.add(localId: localId, text: text, section: section))
    }

    public func setTodo(_ item: TodoItem, done: Bool) async {
        await queueTodo(.update(id: item.id, patch: TodoPatch(done: done)))
    }

    /// Clearing the text is not a delete; that needs an explicit action.
    public func editTodo(_ item: TodoItem, text: String) async {
        let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, text != item.text else { return }
        await queueTodo(.update(id: item.id, patch: TodoPatch(text: text)))
    }

    public func deleteTodo(_ item: TodoItem) async { await queueTodo(.delete(id: item.id)) }

    private func queueTodo(_ command: TodoCommand) async {
        await attempt { try await queue.enqueue(.todo(command)) }
    }

    private func handle(_ event: OutboxEvent) {
        switch event {
        case .entries(let entries):
            outbox = entries
        case .delivered(let response):
            conversation.upsert(response.message)
            scheduleSave()
        case .todos(let document):
            savedTodos = document
            scheduleSave()
        case .rejected(let reason):
            notice = "A to-do change could not be saved. \(reason)"
            Task { await self.refreshTodos() }
        }
    }

    // MARK: Settings and canvas

    public func setEffort(_ effort: ReasoningEffort) async {
        await attempt { try await api.setEffort(effort) }
        await refreshHub()
    }

    public func setVoiceReplies(_ enabled: Bool) async {
        await attempt { try await api.setVoiceReplies(enabled) }
        await refreshHub()
    }

    public func activateCanvas(_ slug: String) async {
        await attempt {
            canvas = try await api.activateCanvas(slug)
            scheduleSave()
        }
    }
}
