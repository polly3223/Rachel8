import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

public enum APIError: LocalizedError, Sendable {
    case notPaired
    case invalidServerURL
    case unauthorized
    case server(status: Int, code: String, message: String, offset: Int?, currentEtag: String?)
    case invalidResponse

    public var errorDescription: String? {
        switch self {
        case .notPaired: "This Mac is not paired with a server."
        case .invalidServerURL: "Enter a secure server address, for example https://api.example.com."
        case .unauthorized: "This device is no longer paired. Pair it again to continue."
        case .server(_, _, let message, _, _): message
        case .invalidResponse: "The server sent an unexpected response."
        }
    }

    public var status: Int? {
        if case .server(let status, _, _, _, _) = self { return status }
        return nil
    }

    /// Definitive rejections will never succeed by retrying the same request.
    public var isPermanent: Bool {
        switch self {
        case .server(let status, _, _, _, _):
            (400..<500).contains(status) && status != 408 && status != 429
        case .invalidServerURL: true
        case .notPaired, .unauthorized, .invalidResponse: false
        }
    }
}

struct ErrorBody: Decodable {
    let error: String
    let code: String?
    let offset: Int?
    let currentEtag: String?
}

struct NoBody: Codable, Sendable {}

/// Percent-encodes one path segment or query value; "/" and "+" must not survive unescaped.
func percentEncode(_ value: String) -> String {
    var allowed = CharacterSet.alphanumerics
    allowed.insert(charactersIn: "-._~")
    return value.addingPercentEncoding(withAllowedCharacters: allowed) ?? value
}

/// Authenticated REST transport. Token refresh is single-flight, so parallel requests that all see
/// an expired token rotate it exactly once.
public actor APIClient {
    private let session: URLSession
    private let store: any CredentialStoring
    private var credentials: DeviceCredentials?
    private var refreshTask: Task<DeviceCredentials, any Error>?
    private let encoder = JSONEncoder()
    private let decoder = JSONDecoder()

    public init(store: any CredentialStoring, session: URLSession = .shared) {
        self.store = store
        self.session = session
    }

    /// Accepts HTTPS anywhere and plain HTTP only for a server on this same machine.
    public static func normalizeServerURL(_ raw: String) throws -> URL {
        var text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if !text.contains("://") { text = "https://\(text)" }
        guard var parts = URLComponents(string: text), let host = parts.host, !host.isEmpty else {
            throw APIError.invalidServerURL
        }
        let isLoopback = ["localhost", "127.0.0.1", "::1", "[::1]"].contains(host.lowercased())
        let scheme = parts.scheme?.lowercased()
        guard scheme == "https" || (scheme == "http" && isLoopback) else {
            throw APIError.invalidServerURL
        }
        parts.scheme = scheme
        parts.user = nil
        parts.password = nil
        parts.query = nil
        parts.fragment = nil
        while parts.path.hasSuffix("/") { parts.path.removeLast() }
        guard let url = parts.url else { throw APIError.invalidServerURL }
        return url
    }

    @discardableResult
    public func restore() throws -> DeviceCredentials? {
        credentials = try store.load()
        return credentials
    }

    public func currentCredentials() -> DeviceCredentials? { credentials }

    // MARK: Pairing

    @discardableResult
    public func pair(
        server: String, code: String, deviceName: String, platform: String
    ) async throws -> ServerInfo {
        let base = try Self.normalizeServerURL(server)
        let body = PairRequest(code: code, deviceName: deviceName, platform: platform)
        let request = try makeRequest(
            base: base, method: "POST", path: "/v1/auth/pair", body: encoder.encode(body))
        let grant: TokenGrant = try decode(try await perform(request))
        var paired = DeviceCredentials(
            serverURL: base, deviceId: "", deviceName: deviceName, accessToken: "",
            refreshToken: "", accessTokenExpiresAt: 0, refreshTokenExpiresAt: 0)
        paired.adopt(grant)
        try store.save(paired)
        credentials = paired
        return grant.serverInfo
    }

    /// Unpairs locally even when the server is unreachable; revocation is best effort.
    public func unpair() async throws {
        if credentials != nil {
            let _: NoBody? = try? await send("POST", "/v1/auth/revoke", body: NoBody())
        }
        credentials = nil
        try store.clear()
    }

    public func forgetCredentials() throws {
        credentials = nil
        try store.clear()
    }

    // MARK: Tokens

    /// A token that is valid now. Pass the rejected one to force a rotation after a 401.
    public func validCredentials(rejecting rejected: String? = nil) async throws -> DeviceCredentials {
        guard let current = credentials else { throw APIError.notPaired }
        let expiresSoon = current.accessTokenExpiresAt <= Date().milliseconds + 60_000
        if !expiresSoon && current.accessToken != rejected { return current }
        if let refreshTask { return try await refreshTask.value }
        let task = Task { try await self.rotate(current) }
        refreshTask = task
        defer { refreshTask = nil }
        return try await task.value
    }

    private func rotate(_ current: DeviceCredentials) async throws -> DeviceCredentials {
        let body = try encoder.encode(["refreshToken": current.refreshToken])
        let request = try makeRequest(
            base: current.serverURL, method: "POST", path: "/v1/auth/refresh", body: body)
        do {
            let grant: TokenGrant = try decode(try await perform(request))
            var next = current
            next.adopt(grant)
            credentials = next
            try store.save(next)
            return next
        } catch let error as APIError where error.status == 401 {
            throw APIError.unauthorized
        }
    }

    // MARK: Requests

    private func makeRequest(
        base: URL, method: String, path: String, query: [String: String] = [:],
        body: Data? = nil, headers: [String: String] = [:]
    ) throws -> URLRequest {
        let suffix = query.sorted { $0.key < $1.key }
            .map { "\(percentEncode($0.key))=\(percentEncode($0.value))" }
            .joined(separator: "&")
        let text = base.absoluteString + path + (suffix.isEmpty ? "" : "?\(suffix)")
        guard let url = URL(string: text) else { throw APIError.invalidServerURL }
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.httpBody = body
        request.timeoutInterval = 60
        request.cachePolicy = .reloadIgnoringLocalCacheData
        if body != nil { request.setValue("application/json", forHTTPHeaderField: "Content-Type") }
        for (name, value) in headers { request.setValue(value, forHTTPHeaderField: name) }
        return request
    }

    private func perform(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let (data, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse else { throw APIError.invalidResponse }
        if (200..<300).contains(http.statusCode) { return (data, http) }
        let body = try? decoder.decode(ErrorBody.self, from: data)
        throw APIError.server(
            status: http.statusCode,
            code: body?.code ?? "http_\(http.statusCode)",
            message: body?.error ?? "The server returned an error (\(http.statusCode)).",
            offset: body?.offset,
            currentEtag: body?.currentEtag)
    }

    private func decode<Response: Decodable>(_ result: (Data, HTTPURLResponse)) throws -> Response {
        do {
            return try decoder.decode(Response.self, from: result.0)
        } catch {
            throw APIError.invalidResponse
        }
    }

    /// Sends an authenticated request, rotating the token once if the server rejects it.
    func raw(
        _ method: String, _ path: String, query: [String: String] = [:], body: Data? = nil,
        headers: [String: String] = [:]
    ) async throws -> (Data, HTTPURLResponse) {
        var active = try await validCredentials()
        for attempt in 0..<2 {
            var request = try makeRequest(
                base: active.serverURL, method: method, path: path, query: query, body: body,
                headers: headers)
            request.setValue("Bearer \(active.accessToken)", forHTTPHeaderField: "Authorization")
            do {
                return try await perform(request)
            } catch let error as APIError where error.status == 401 {
                if attempt == 1 { throw APIError.unauthorized }
                active = try await validCredentials(rejecting: active.accessToken)
            }
        }
        throw APIError.unauthorized
    }

    func send<Response: Decodable & Sendable>(
        _ method: String, _ path: String, query: [String: String] = [:]
    ) async throws -> Response {
        try decode(try await raw(method, path, query: query))
    }

    func send<Body: Encodable & Sendable, Response: Decodable & Sendable>(
        _ method: String, _ path: String, body: Body
    ) async throws -> Response {
        try decode(try await raw(method, path, body: try encoder.encode(body)))
    }

    func webSocketRequest(afterSeq: Int?, rejecting rejected: String?) async throws -> URLRequest {
        let active = try await validCredentials(rejecting: rejected)
        guard var parts = URLComponents(url: active.serverURL, resolvingAgainstBaseURL: false) else {
            throw APIError.invalidServerURL
        }
        parts.scheme = parts.scheme == "http" ? "ws" : "wss"
        parts.path += "/v1/ws"
        if let afterSeq { parts.queryItems = [URLQueryItem(name: "afterSeq", value: "\(afterSeq)")] }
        guard let url = parts.url else { throw APIError.invalidServerURL }
        var request = URLRequest(url: url)
        request.timeoutInterval = 30
        request.setValue("Bearer \(active.accessToken)", forHTTPHeaderField: "Authorization")
        return request
    }

    // MARK: Chat

    public func messages(afterSeq: Int? = nil, beforeSeq: Int? = nil, limit: Int = 100) async throws
        -> MessagePage
    {
        var query = ["limit": "\(limit)"]
        if let afterSeq { query["afterSeq"] = "\(afterSeq)" }
        if let beforeSeq { query["beforeSeq"] = "\(beforeSeq)" }
        return try await send("GET", "/v1/chat/messages", query: query)
    }

    public func sendMessage(_ request: SendMessageRequest) async throws -> SendMessageResponse {
        try await send("POST", "/v1/chat/messages", body: request)
    }

    public func stopRun(_ id: Int) async throws { try await command("/v1/runs/\(id)/stop") }
    public func resumeRun(_ id: Int) async throws { try await command("/v1/runs/\(id)/resume") }
    public func retryDelivery(_ id: Int) async throws {
        try await command("/v1/runs/\(id)/retry-delivery")
    }

    private func command(_ path: String) async throws {
        let _: NoBody = try await send("POST", path, body: NoBody())
    }

    // MARK: Control center

    public func hub() async throws -> HubSnapshot { try await send("GET", "/v1/hub") }

    public func workers() async throws -> [WorkerSummary] {
        let list: WorkerList = try await send("GET", "/v1/workers")
        return list.workers
    }

    public func worker(_ id: Int) async throws -> WorkerDetail {
        let envelope: WorkerEnvelope = try await send("GET", "/v1/workers/\(id)")
        return envelope.worker
    }

    public func messageWorker(_ id: Int, requestId: String, message: String) async throws {
        let body = ["requestId": requestId, "message": message]
        let _: NoBody = try await send("POST", "/v1/workers/\(id)/message", body: body)
    }

    public func stopWorker(_ id: Int) async throws { try await command("/v1/workers/\(id)/stop") }

    public func setEffort(_ effort: ReasoningEffort) async throws {
        let _: NoBody = try await send(
            "POST", "/v1/settings/effort", body: ["effort": effort.rawValue])
    }

    public func setVoiceReplies(_ enabled: Bool) async throws {
        let _: NoBody = try await send(
            "POST", "/v1/settings/voice-replies", body: ["enabled": enabled])
    }

    public func devices() async throws -> [PairedDevice] {
        let list: DeviceList = try await send("GET", "/v1/auth/devices")
        return list.devices
    }

    public func revokeDevice(_ id: String) async throws {
        let _: NoBody = try await send("DELETE", "/v1/auth/devices/\(percentEncode(id))")
    }

    // MARK: To-dos

    public func todos() async throws -> TodoDocument {
        let envelope: TodoEnvelope = try await send("GET", "/v1/todos")
        return envelope.todos
    }

    func addTodo(text: String, section: String?, requestId: String) async throws -> TodoMutation {
        var body = ["text": text, "requestId": requestId]
        if let section { body["section"] = section }
        return try await send("POST", "/v1/todos/items", body: body)
    }

    func updateTodo(_ id: String, patch: TodoPatch) async throws -> TodoMutation {
        try await send("PATCH", "/v1/todos/items/\(percentEncode(id))", body: patch)
    }

    func deleteTodo(_ id: String) async throws -> TodoMutation {
        try await send("DELETE", "/v1/todos/items/\(percentEncode(id))")
    }

    // MARK: Canvas

    public func canvas() async throws -> CanvasState { try await send("GET", "/v1/canvas") }

    public func canvasVersion(_ slug: String) async throws -> CanvasVersionDocument {
        try await send("GET", "/v1/canvas/versions/\(percentEncode(slug))")
    }

    public func activateCanvas(_ slug: String) async throws -> CanvasState {
        try await send("POST", "/v1/canvas/activate", body: ["slug": slug])
    }

    // MARK: Memory

    public func searchMemory(_ query: String, limit: Int = 20) async throws -> [MemoryHit] {
        let results: MemoryResults = try await send(
            "GET", "/v1/memory/search", query: ["q": query, "limit": "\(limit)"])
        return results.results
    }

    public func memoryItems() async throws -> [MemoryItem] {
        let list: MemoryItems = try await send("GET", "/v1/memory/items")
        return list.items
    }

    public func memoryDocument(_ path: String) async throws -> MemoryDocument {
        try await send("GET", "/v1/memory/document", query: ["path": path])
    }

    public func saveMemoryDocument(path: String, content: String, expectedEtag: String) async throws
        -> MemoryDocument
    {
        try await send(
            "PUT", "/v1/memory/document",
            body: MemoryWrite(path: path, content: content, expectedEtag: expectedEtag))
    }
}
