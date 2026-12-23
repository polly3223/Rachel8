import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

public enum ConnectionState: Equatable, Sendable {
    case offline
    case connecting
    case online
    case unpaired
}

public enum RealtimeUpdate: Sendable {
    case state(ConnectionState)
    case frame(RealtimeFrame)
}

/// One connection attempt. A seam, so reconnect behavior can be tested without a network.
public protocol RealtimeSocket: AnyObject, Sendable {
    func open()
    /// The next text frame. Throws when the connection ends.
    func receive() async throws -> Data
    func send(_ text: String) async throws
    func close()
    /// True once the server has said this device's token is no longer accepted.
    var wasRejected: Bool { get }
}

public final class URLSessionSocket: RealtimeSocket {
    private static let maximumMessageBytes = 16 * 1024 * 1024
    private static let unauthorizedCloseCode = 4401
    private let task: URLSessionWebSocketTask

    public init(_ request: URLRequest, session: URLSession = .shared) {
        task = session.webSocketTask(with: request)
        task.maximumMessageSize = Self.maximumMessageBytes
    }

    public func open() { task.resume() }
    public func close() { task.cancel(with: .goingAway, reason: nil) }
    public func send(_ text: String) async throws { try await task.send(.string(text)) }

    public func receive() async throws -> Data {
        switch try await task.receive() {
        case .string(let text): Data(text.utf8)
        case .data(let data): data
        @unknown default: Data()
        }
    }

    public var wasRejected: Bool {
        (task.response as? HTTPURLResponse)?.statusCode == 401
            || task.closeCode.rawValue == Self.unauthorizedCloseCode
    }
}

/// Keeps one WebSocket open for as long as it is started. Every reconnect resumes from the caller's
/// cursor, and because applying a frame is idempotent, a replayed event is harmless.
public actor RealtimeClient {
    public nonisolated let updates: AsyncStream<RealtimeUpdate>
    private nonisolated let continuation: AsyncStream<RealtimeUpdate>.Continuation

    private let api: APIClient
    private let makeSocket: @Sendable (URLRequest) -> any RealtimeSocket
    private var loop: Task<Void, Never>?
    private var socket: (any RealtimeSocket)?
    private var backoff: Task<Void, any Error>?
    private var rejectedToken: String?
    private var lastFrameAt = Date.distantPast

    private static let pingInterval: Duration = .seconds(20)
    private static let silenceLimit: TimeInterval = 50

    public init(
        api: APIClient,
        makeSocket: @escaping @Sendable (URLRequest) -> any RealtimeSocket = {
            URLSessionSocket($0)
        }
    ) {
        self.api = api
        self.makeSocket = makeSocket
        (updates, continuation) = AsyncStream.makeStream(of: RealtimeUpdate.self)
    }

    public func start(cursor: @escaping @Sendable () async -> Int?) {
        guard loop == nil else { return }
        loop = Task { await self.run(cursor: cursor) }
    }

    public func stop() {
        loop?.cancel()
        loop = nil
        backoff?.cancel()
        socket?.close()
        socket = nil
        continuation.yield(.state(.offline))
    }

    /// Call after sleep or a network change: drop a possibly dead socket and skip any backoff.
    public func reconnectNow() {
        backoff?.cancel()
        socket?.close()
    }

    private func run(cursor: @Sendable () async -> Int?) async {
        var failures = 0
        while !Task.isCancelled {
            continuation.yield(.state(.connecting))
            let startedAt = Date()
            do {
                let request = try await api.webSocketRequest(
                    afterSeq: await cursor(), rejecting: rejectedToken)
                rejectedToken = nil
                try await listen(request)
            } catch let error as APIError {
                if case .unauthorized = error { return finishUnpaired() }
                if case .notPaired = error { return finishUnpaired() }
            } catch {
                // Transport failures are expected while asleep or offline; the loop just retries.
            }
            if Task.isCancelled { break }
            continuation.yield(.state(.offline))
            failures = Date().timeIntervalSince(startedAt) > 30 ? 0 : min(failures + 1, 5)
            await pause(seconds: min(30, pow(2, Double(failures))) * Double.random(in: 0.5...1))
        }
    }

    private func finishUnpaired() {
        loop = nil
        continuation.yield(.state(.unpaired))
    }

    private func pause(seconds: Double) async {
        let sleep = Task { try await Task.sleep(for: .seconds(seconds)) }
        backoff = sleep
        await withTaskCancellationHandler {
            _ = try? await sleep.value
        } onCancel: {
            sleep.cancel()
        }
        backoff = nil
    }

    private func listen(_ request: URLRequest) async throws {
        let current = makeSocket(request)
        socket = current
        lastFrameAt = Date()
        current.open()
        let heartbeat = Task { await self.heartbeat(current) }
        defer {
            heartbeat.cancel()
            current.close()
            if socket === current { socket = nil }
        }
        let decoder = JSONDecoder()
        do {
            while !Task.isCancelled {
                let data = try await current.receive()
                lastFrameAt = Date()
                // One undecodable frame must not wedge the connection in a replay loop.
                guard let frame = try? decoder.decode(RealtimeFrame.self, from: data) else { continue }
                if case .hello = frame.event { continuation.yield(.state(.online)) }
                continuation.yield(.frame(frame))
            }
        } catch {
            if current.wasRejected {
                rejectedToken = request.value(forHTTPHeaderField: "Authorization")
                    .map { String($0.dropFirst("Bearer ".count)) }
            }
            throw error
        }
    }

    private func heartbeat(_ current: any RealtimeSocket) async {
        while !Task.isCancelled {
            try? await Task.sleep(for: Self.pingInterval)
            if Task.isCancelled { return }
            if Date().timeIntervalSince(lastFrameAt) > Self.silenceLimit {
                current.close()
                return
            }
            try? await current.send(#"{"type":"ping"}"#)
        }
    }
}
