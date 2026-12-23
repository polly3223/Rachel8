import Foundation
import Testing

@testable import RachelCore

func temporaryDirectory() -> URL {
    FileManager.default.temporaryDirectory
        .appendingPathComponent("rachel-core-\(UUID().uuidString)", isDirectory: true)
}

func makeMessage(_ seq: Int, id: String? = nil, clientId: String? = nil, text: String = "")
    -> TimelineMessage
{
    let sent = ChannelDelivery(state: .sent, attempts: 1, messageId: nil, error: nil)
    return TimelineMessage(
        seq: seq, id: id ?? "m\(seq)", clientMessageId: clientId, role: .assistant,
        source: .rachel, kind: .text, text: text, attachments: [], runId: nil,
        replyToMessageId: nil, delivery: MessageDelivery(native: sent, telegram: sent),
        createdAt: seq)
}

func makeFrame(_ seq: Int, _ message: TimelineMessage, type: String = "message.created") throws
    -> RealtimeFrame
{
    let body = String(decoding: try JSONEncoder().encode(message), as: UTF8.self)
    let text = #"{"type":"\#(type)","seq":\#(seq),"ts":1,"data":{"message":\#(body)}}"#
    return try JSONDecoder().decode(RealtimeFrame.self, from: Data(text.utf8))
}

@Suite struct ConversationLogTests {
    private func log(_ seqs: ClosedRange<Int>, hasMore: Bool = false) -> ConversationLog {
        var log = ConversationLog()
        log.reset(
            to: MessagePage(
                messages: seqs.map { makeMessage($0) }, hasMore: hasMore, latestSeq: seqs.upperBound))
        return log
    }

    @Test func replayedEventsNeverDuplicateAndTheCursorOnlyMovesForward() throws {
        var log = log(1...3)
        let created = try makeFrame(4, makeMessage(4))
        #expect(log.apply(created)?.id == "m4")
        #expect(log.apply(created) == nil)
        #expect(log.apply(try makeFrame(2, makeMessage(2))) == nil)
        #expect(log.messages.map(\.seq) == [1, 2, 3, 4])
        #expect(log.cursor == 4)
    }

    @Test func updatesReplaceInPlaceAndAdvanceTheCursor() throws {
        var log = log(1...3)
        let edited = makeMessage(2, text: "edited")
        #expect(log.apply(try makeFrame(9, edited, type: "message.updated")) == nil)
        #expect(log.messages.map(\.text) == ["", "edited", ""])
        #expect(log.cursor == 9)
    }

    @Test func outOfOrderArrivalKeepsServerOrder() {
        var log = log(1...2)
        log.upsert(makeMessage(9))
        log.upsert(makeMessage(5))
        #expect(log.messages.map(\.seq) == [1, 2, 5, 9])
    }

    @Test func updatesToUnloadedHistoryAreIgnoredButCounted() throws {
        var log = log(50...52, hasMore: true)
        #expect(log.apply(try makeFrame(60, makeMessage(3), type: "message.updated")) == nil)
        #expect(log.messages.count == 3 && log.cursor == 60)
    }

    @Test func aResyncStaysPendingUntilHistoryArrives() throws {
        var log = log(1...3)
        log.invalidateCursor()
        log.apply(try makeFrame(101, makeMessage(101)))
        #expect(log.cursor == nil)
        log.reset(
            to: MessagePage(
                messages: [makeMessage(99), makeMessage(100)], hasMore: true, latestSeq: 100))
        #expect(log.messages.map(\.seq) == [99, 100, 101])
        #expect(log.cursor == 101 && log.hasOlder)
    }

    @Test func trimmingKeepsTheNewestAndRemembersThereIsMore() {
        let trimmed = log(1...10).trimmed(to: 4)
        #expect(trimmed.messages.map(\.seq) == [7, 8, 9, 10])
        #expect(trimmed.hasOlder && trimmed.cursor == 10)
    }
}

/// Records every call and fails on demand.
actor FakeTransport: OutboxTransport {
    enum Call: Equatable {
        case upload(String)
        case send(String, [String])
        case todo(TodoCommand)
    }
    private(set) var calls: [Call] = []
    private var outcomes: [(any Error)?] = []

    /// One outcome per upcoming call; nil succeeds, and so does everything after the last one.
    func failNext(_ errors: (any Error)?...) { outcomes = errors }

    private func check() throws {
        if !outcomes.isEmpty, let error = outcomes.removeFirst() { throw error }
    }

    func upload(_ attachment: OutgoingAttachment, from file: URL) async throws -> MediaItem {
        calls.append(.upload(attachment.id))
        try check()
        return MediaItem(
            id: "media-\(attachment.fileName)", kind: attachment.kind,
            fileName: attachment.fileName, mimeType: attachment.mimeType,
            sizeBytes: attachment.sizeBytes, durationSeconds: nil, transcript: nil, state: .ready,
            url: "")
    }

    func send(_ request: SendMessageRequest) async throws -> SendMessageResponse {
        calls.append(.send(request.clientMessageId, request.attachmentIds))
        try check()
        return SendMessageResponse(
            message: makeMessage(calls.count, clientId: request.clientMessageId), duplicate: false,
            disposition: .queued)
    }

    func apply(_ command: TodoCommand, requestId: String) async throws
        -> (item: TodoItem?, todos: TodoDocument)?
    {
        calls.append(.todo(command))
        try check()
        guard case .add(_, let text, _) = command else { return (nil, .empty) }
        return (TodoItem(id: "server-id", text: text, done: false, section: "Work"), .empty)
    }
}

@Suite struct OutboxTests {
    let directory = temporaryDirectory()
    let transport = FakeTransport()

    private func queue() -> OutboxQueue {
        OutboxQueue(store: OfflineStore(directory: directory), transport: transport)
    }

    private func message(_ id: String, attachments: [OutgoingAttachment] = [])
        -> OutboxEntry.Payload
    {
        .message(
            OutgoingMessage(
                clientMessageId: id, text: "Hi", attachments: attachments, replyToMessageId: nil,
                createdAt: 1))
    }

    /// Follows the queue's events until its state satisfies the condition.
    private func entries(
        of queue: OutboxQueue, until isReady: @Sendable @escaping ([OutboxEntry]) -> Bool
    ) async throws -> [OutboxEntry] {
        try await withThrowingTaskGroup(of: [OutboxEntry]?.self) { group in
            group.addTask {
                for await event in queue.events {
                    if case .entries(let entries) = event, isReady(entries) { return entries }
                }
                return nil
            }
            group.addTask {
                try await Task.sleep(for: .seconds(5))
                return nil
            }
            let first = try await group.next() ?? nil
            group.cancelAll()
            return try #require(first)
        }
    }

    @Test func offlineMessagesSurviveARelaunchAndKeepIdAndOrder() async throws {
        await transport.failNext(URLError(.notConnectedToInternet))
        let first = queue()
        try await first.enqueue(message("client-0001"))
        try await first.enqueue(message("client-0002"))
        let waiting = try await entries(of: first) { $0.count == 2 && $0[0].attempts == 1 }
        #expect(waiting.allSatisfy { $0.state == .waiting })
        await first.stop()

        let second = queue()
        await second.restore()
        await second.kick()
        _ = try await entries(of: second) { $0.isEmpty }
        // The first attempt may have reached the server, so the same id is sent again.
        let calls = await transport.calls
        #expect(
            calls == [
                .send("client-0001", []), .send("client-0001", []), .send("client-0002", []),
            ])
        let third = queue()
        await third.restore()
        #expect(try await entries(of: third) { _ in true }.isEmpty)
    }

    @Test func aFinishedUploadIsNotRepeatedWhenSendingFails() async throws {
        let queue = queue()
        let source = temporaryDirectory()
        try Data("hello".utf8).write(to: source)
        let attachment = try queue.stage(source, fileName: "../../notes.txt")
        #expect(attachment.fileName == "-..-notes.txt" || !attachment.fileName.contains("/"))
        #expect(attachment.mimeType == "text/plain" && attachment.sizeBytes == 5)
        try FileManager.default.removeItem(at: source)

        let media = "media-\(attachment.fileName)"
        await transport.failNext(nil, URLError(.networkConnectionLost))
        try await queue.enqueue(message("client-0001", attachments: [attachment]))
        _ = try await entries(of: queue) { $0.first?.attempts == 1 }
        await queue.kick()
        _ = try await entries(of: queue) { $0.isEmpty }
        let send = FakeTransport.Call.send("client-0001", [media])
        #expect(await transport.calls == [.upload(attachment.id), send, send])
        #expect(!FileManager.default.fileExists(atPath: queue.file(for: attachment).path))
    }

    @Test func aRejectedMessageWaitsForTheUserWithoutBlockingTheNext() async throws {
        await transport.failNext(
            APIError.server(
                status: 400, code: "bad_request", message: "Too long.", offset: nil,
                currentEtag: nil))
        let queue = queue()
        try await queue.enqueue(message("client-0001"))
        try await queue.enqueue(message("client-0002"))
        let left = try await entries(of: queue) { $0.count == 1 && $0[0].state == .failed }
        #expect(left[0].id == "client-0001" && left[0].error == "Too long.")
        await queue.retry("client-0001")
        _ = try await entries(of: queue) { $0.isEmpty }
        #expect(await transport.calls.count == 3)
    }

    @Test func editsToAnItemCreatedOfflineFollowItsServerId() async throws {
        await transport.failNext(URLError(.notConnectedToInternet))
        let queue = queue()
        try await queue.enqueue(.todo(.add(localId: "local-1", text: "Call", section: nil)))
        _ = try await entries(of: queue) { $0.first?.attempts == 1 }
        try await queue.enqueue(.todo(.update(id: "local-1", patch: TodoPatch(done: true))))
        _ = try await entries(of: queue) { $0.isEmpty }
        // An edit made from a screen that still shows the old id lands on the same item.
        try await queue.enqueue(.todo(.delete(id: "local-1")))
        _ = try await entries(of: queue) { $0.count == 1 }
        _ = try await entries(of: queue) { $0.isEmpty }
        let calls = await transport.calls
        #expect(calls.suffix(2) == [
            .todo(.update(id: "server-id", patch: TodoPatch(done: true))),
            .todo(.delete(id: "server-id")),
        ])
    }

    @Test func aMissingFileFailsClearly() async throws {
        let queue = queue()
        let source = temporaryDirectory()
        try Data("x".utf8).write(to: source)
        let attachment = try queue.stage(source, fileName: "a.png")
        #expect(attachment.kind == .image)
        queue.discardFile(attachment)
        try await queue.enqueue(message("client-0001", attachments: [attachment]))
        let failed = try await entries(of: queue) { $0.first?.state == .failed }
        #expect(failed[0].error == "a.png is no longer available on this device.")
        #expect(await transport.calls.isEmpty)
    }
}

@Suite struct TodoOverlayTests {
    private let document = TodoDocument(
        etag: "e", lastUpdated: "", openCount: 2,
        sections: [
            TodoSection(title: "Work", items: [TodoItem(id: "a", text: "A", done: false, section: "Work")]),
            TodoSection(title: "Home", items: [TodoItem(id: "b", text: "B", done: false, section: "Home")]),
        ],
        done: [TodoItem(id: "z", text: "Z", done: true, section: "Done")])

    @Test func queuedEditsShowImmediately() {
        let result = document.applying([
            .add(localId: "local-1", text: "New", section: "home"),
            .update(id: "a", patch: TodoPatch(done: true)),
            .update(id: "b", patch: TodoPatch(text: "B2")),
            .update(id: "local-1", patch: TodoPatch(text: "Newer")),
        ])
        #expect(result.sections.map { $0.items.map(\.text) } == [[], ["B2", "Newer"]])
        #expect(result.done.map(\.id) == ["a", "z"])
        #expect(result.openCount == 2)
    }

    @Test func reopeningAndDeleting() {
        let result = document.applying([
            .update(id: "z", patch: TodoPatch(done: false)), .delete(id: "a"), .delete(id: "gone"),
        ])
        #expect(result.sections[0].items.map(\.id) == ["z"])
        #expect(result.done.isEmpty)
    }
}
