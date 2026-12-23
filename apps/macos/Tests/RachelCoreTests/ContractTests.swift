import Foundation
import Testing

@testable import RachelCore

/// Payloads captured from the real server. The backend checks the same file in
/// `src/native/contract.test.ts`, so either side drifting breaks a test.
struct Contract {
    private let root: [String: Any]

    init() throws {
        let url = try #require(
            Bundle.module.url(forResource: "Fixtures/contract", withExtension: "json"))
        let json = try JSONSerialization.jsonObject(with: Data(contentsOf: url))
        root = try #require(json as? [String: Any])
    }

    func data(_ path: String...) throws -> Data {
        var value: Any = root
        for key in path { value = try #require((value as? [String: Any])?[key]) }
        return try JSONSerialization.data(withJSONObject: value)
    }

    func decode<Value: Decodable>(_ type: Value.Type, _ path: String...) throws -> Value {
        var value: Any = root
        for key in path { value = try #require((value as? [String: Any])?[key]) }
        return try JSONDecoder().decode(
            type, from: JSONSerialization.data(withJSONObject: value))
    }

    /// Decoding then encoding must keep every field the server sent, apart from explicit nulls.
    func expectLossless<Value: Codable>(_ type: Value.Type, _ key: String) throws {
        let source = try data(key)
        let encoded = try JSONEncoder().encode(JSONDecoder().decode(type, from: source))
        let before = Self.withoutNulls(try JSONSerialization.jsonObject(with: source))
        let after = Self.withoutNulls(try JSONSerialization.jsonObject(with: encoded))
        #expect(
            (before as? NSDictionary) == (after as? NSDictionary), "\(key) lost or changed a field")
    }

    private static func withoutNulls(_ value: Any) -> Any {
        if let object = value as? [String: Any] {
            return object.filter { !($0.value is NSNull) }.mapValues(withoutNulls) as NSDictionary
        }
        if let list = value as? [Any] { return list.map(withoutNulls) as NSArray }
        return value
    }
}

@Suite struct ContractTests {
    let contract: Contract
    init() throws { contract = try Contract() }

    @Test func everyResponseDecodesWithoutLosingFields() throws {
        try contract.expectLossless(TokenGrant.self, "pair")
        try contract.expectLossless(DeviceList.self, "devices")
        try contract.expectLossless(MessagePage.self, "messages")
        try contract.expectLossless(SendMessageResponse.self, "sent")
        try contract.expectLossless(UploadStatus.self, "uploadCreated")
        try contract.expectLossless(UploadStatus.self, "uploadFinished")
        try contract.expectLossless(MediaEnvelope.self, "uploadCompleted")
        try contract.expectLossless(HubSnapshot.self, "hub")
        try contract.expectLossless(WorkerList.self, "workers")
        try contract.expectLossless(WorkerEnvelope.self, "worker")
        try contract.expectLossless(TodoEnvelope.self, "todos")
        try contract.expectLossless(TodoMutation.self, "todoAdded")
        try contract.expectLossless(TodoMutation.self, "todoDeleted")
        try contract.expectLossless(CanvasState.self, "canvas")
        try contract.expectLossless(CanvasVersionDocument.self, "canvasVersion")
        try contract.expectLossless(MemoryResults.self, "memorySearch")
        try contract.expectLossless(MemoryItems.self, "memoryItems")
        try contract.expectLossless(MemoryDocument.self, "memoryDocument")
    }

    @Test func messagesKeepTheirMeaning() throws {
        let page = try contract.decode(MessagePage.self, "messages")
        #expect(page.messages.map(\.role) == [.user, .assistant])
        let voice = try #require(page.messages.first)
        #expect(voice.kind == .voice && voice.source == .native)
        #expect(voice.attachments.first?.durationSeconds == 1.5)
        #expect(page.messages.last?.delivery.telegram.state == .sent)
        #expect(voice.createdAt.millisecondsDate.milliseconds == voice.createdAt)
    }

    @Test func activatingACanvasReturnsTheFullState() throws {
        let state = try contract.decode(CanvasState.self, "canvasActivated")
        #expect(state.html == "<h1>Roadmap</h1>")
        #expect(state.versions.first?.version == 1)
    }

    @Test func liveEventsDecode() throws {
        func frame(_ name: String) throws -> RealtimeFrame {
            try contract.decode(RealtimeFrame.self, "events", name)
        }
        guard case .hello(_, let resync) = try frame("hello").event else {
            Issue.record("hello")
            return
        }
        #expect(!resync)
        guard case .messageCreated(let created) = try frame("created").event,
            case .messageUpdated(let updated) = try frame("updated").event
        else {
            Issue.record("message events")
            return
        }
        #expect(created.id == updated.id)
        #expect(try frame("updated").seq > updated.seq)
        guard case .activity(let running) = try frame("activity").event,
            case .hub(let hub) = try frame("hub").event,
            case .canvas(let canvas) = try frame("canvas").event,
            case .pong = try frame("pong").event
        else {
            Issue.record("state events")
            return
        }
        #expect(running.first?.kind == .worker && running.first?.isRunning == true)
        #expect(hub.latestSeq == nil && hub.status.voice.quota?.percentUsed == 10.5)
        #expect(canvas?.title == "Roadmap")
    }

    @Test func errorsCarryTheirRecoveryDetails() throws {
        let upload = try contract.decode(ErrorBody.self, "uploadConflict")
        #expect(upload.code == "conflict" && upload.offset == 0)
        let memory = try contract.decode(ErrorBody.self, "memoryConflict")
        #expect(memory.currentEtag?.isEmpty == false)
        #expect(try contract.decode(ErrorBody.self, "unauthorized").code == "unauthorized")
    }

    @Test func unknownValuesFromANewerServerDoNotBreakTheTimeline() throws {
        let text = String(decoding: try contract.data("sent", "message"), as: UTF8.self)
            .replacingOccurrences(of: #""kind":"voice""#, with: #""kind":"hologram""#)
        let message = try JSONDecoder().decode(TimelineMessage.self, from: Data(text.utf8))
        #expect(message.kind == .text)
        #expect(message.attachments.first?.kind == .file)
        let frame = #"{"type":"future.event","seq":9,"ts":1,"data":{"x":1}}"#
        let decoded = try JSONDecoder().decode(RealtimeFrame.self, from: Data(frame.utf8))
        guard case .unknown("future.event") = decoded.event else {
            Issue.record("unknown event")
            return
        }
    }
}
