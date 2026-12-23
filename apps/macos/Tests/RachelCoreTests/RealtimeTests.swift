import Foundation
import Testing

@testable import RachelCore

#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// Plays a fixed list of frames, then drops the connection.
final class ScriptedSocket: RealtimeSocket, @unchecked Sendable {
    private let lock = NSLock()
    private var frames: [String]
    let wasRejected: Bool

    init(_ frames: [String], wasRejected: Bool = false) {
        self.frames = frames
        self.wasRejected = wasRejected
    }

    func open() {}
    func close() {}
    func send(_ text: String) async throws {}
    func receive() async throws -> Data {
        let next = lock.withLock { frames.isEmpty ? nil : frames.removeFirst() }
        guard let next else { throw URLError(.networkConnectionLost) }
        return Data(next.utf8)
    }
}

final class SocketScript: @unchecked Sendable {
    private let lock = NSLock()
    private var sockets: [ScriptedSocket]
    private var seen: [String] = []

    init(_ sockets: [ScriptedSocket]) { self.sockets = sockets }

    var requests: [String] { lock.withLock { seen } }

    func next(_ request: URLRequest) -> ScriptedSocket {
        lock.withLock {
            seen.append(request.url?.absoluteString ?? "")
            return sockets.isEmpty ? ScriptedSocket([]) : sockets.removeFirst()
        }
    }
}

@Suite struct RealtimeTests {
    private func client(_ script: SocketScript) async throws -> RealtimeClient {
        let credentials = DeviceCredentials(
            serverURL: try #require(URL(string: "https://api.example.com")), deviceId: "d",
            deviceName: "Mac", accessToken: "a", refreshToken: "r",
            accessTokenExpiresAt: Date().milliseconds + 3_600_000,
            refreshTokenExpiresAt: Date().milliseconds + 3_600_000)
        let api = APIClient(store: MemoryCredentialStore(credentials))
        try await api.restore()
        return RealtimeClient(api: api) { script.next($0) }
    }

    @Test func reconnectsFromTheLatestCursorAndSkipsUnreadableFrames() async throws {
        let hello = #"{"type":"hello","seq":5,"ts":1,"data":{"latestSeq":5,"resync":false}}"#
        let script = SocketScript([
            ScriptedSocket([hello, "not json", #"{"type":"pong","seq":7,"ts":1,"data":{"id":null}}"#]),
            ScriptedSocket([hello]),
        ])
        let client = try await client(script)
        let cursor = Cursor(5)
        await client.start { await cursor.value }
        var hellos = 0
        for await update in client.updates {
            guard case .frame(let frame) = update else { continue }
            await cursor.advance(to: frame.seq)
            if case .hello = frame.event { hellos += 1 }
            if hellos == 2 { break }
        }
        await client.stop()
        #expect(
            script.requests.prefix(2) == [
                "wss://api.example.com/v1/ws?afterSeq=5", "wss://api.example.com/v1/ws?afterSeq=7",
            ])
    }

    private actor Cursor {
        private(set) var value: Int
        init(_ value: Int) { self.value = value }
        func advance(to next: Int) { value = max(value, next) }
    }
}
