import Foundation

/// A string enum that keeps decoding when a newer server introduces a value this app does not know.
public protocol ForwardCompatibleEnum: RawRepresentable, Codable, Hashable, Sendable
where RawValue == String {
    static var fallback: Self { get }
}

extension ForwardCompatibleEnum {
    public init(from decoder: any Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = Self(rawValue: raw) ?? Self.fallback
    }
}

extension Int {
    /// Every server timestamp is Unix time in milliseconds.
    public var millisecondsDate: Date { Date(timeIntervalSince1970: Double(self) / 1000) }
}

extension Date {
    public var milliseconds: Int { Int(timeIntervalSince1970 * 1000) }
}

// MARK: - Auth

public struct ServerInfo: Codable, Hashable, Sendable {
    public let name: String
    public let apiVersion: Int
    public let latestSeq: Int
    public let maxSingleUploadBytes: Int
    public let maxUploadBytes: Int
    public let chunkSize: Int
}

public struct PairRequest: Codable, Sendable {
    public let code: String
    public let deviceName: String
    public let platform: String
}

public struct TokenGrant: Codable, Sendable {
    public let deviceId: String
    public let accessToken: String
    public let refreshToken: String
    public let accessTokenExpiresAt: Int
    public let refreshTokenExpiresAt: Int
    public let serverInfo: ServerInfo
}

public struct PairedDevice: Codable, Identifiable, Hashable, Sendable {
    public let id: String
    public let name: String
    public let platform: String
    public let createdAt: Int
    public let lastSeenAt: Int
    public let current: Bool
}

struct DeviceList: Codable, Sendable { let devices: [PairedDevice] }

// MARK: - Chat

public enum MessageRole: String, ForwardCompatibleEnum {
    case user, assistant, system
    public static let fallback = MessageRole.assistant
}

public enum MessageSource: String, ForwardCompatibleEnum {
    case telegram, native, rachel, scheduled, system
    public static let fallback = MessageSource.rachel
}

public enum MessageKind: String, ForwardCompatibleEnum {
    case text, voice, attachment, progress, question, notice
    public static let fallback = MessageKind.text
}

public enum DeliveryState: String, ForwardCompatibleEnum {
    case pending, sending, sent, failed, skipped
    public static let fallback = DeliveryState.pending
}

public struct ChannelDelivery: Codable, Hashable, Sendable {
    public let state: DeliveryState
    public let attempts: Int
    public let messageId: Int?
    public let error: String?
}

public struct MessageDelivery: Codable, Hashable, Sendable {
    public let native: ChannelDelivery
    public let telegram: ChannelDelivery
}

public enum MediaKind: String, ForwardCompatibleEnum {
    case image, voice, audio, video, pdf, file
    public static let fallback = MediaKind.file
}

public enum MediaState: String, ForwardCompatibleEnum {
    case uploading, pending, ready, failed
    public static let fallback = MediaState.pending
}

public struct MediaItem: Codable, Identifiable, Hashable, Sendable {
    public let id: String
    public let kind: MediaKind
    public let fileName: String
    public let mimeType: String
    public let sizeBytes: Int
    public let durationSeconds: Double?
    public let transcript: String?
    public let state: MediaState
    public let url: String

    /// Apple players do not reliably open Ogg Opus, so ask the server for its AAC rendition.
    public var needsPlaybackConversion: Bool {
        mimeType == "audio/ogg" || mimeType == "audio/opus"
    }

    public var isHTML: Bool { mimeType == "text/html" }
}

public struct TimelineMessage: Codable, Identifiable, Hashable, Sendable {
    public let seq: Int
    public let id: String
    public let clientMessageId: String?
    public let role: MessageRole
    public let source: MessageSource
    public let kind: MessageKind
    public let text: String
    public let attachments: [MediaItem]
    public let runId: Int?
    public let replyToMessageId: String?
    public let delivery: MessageDelivery
    public let createdAt: Int
}

public struct MessagePage: Codable, Sendable {
    public let messages: [TimelineMessage]
    public let hasMore: Bool
    public let latestSeq: Int
}

public struct SendMessageRequest: Codable, Sendable {
    public let clientMessageId: String
    public let text: String
    public let attachmentIds: [String]
    public let replyToMessageId: String?
    public let clientCreatedAt: Int
}

public enum SendDisposition: String, ForwardCompatibleEnum {
    case queued, steering, command
    public static let fallback = SendDisposition.queued
}

public struct SendMessageResponse: Codable, Sendable {
    public let message: TimelineMessage
    public let duplicate: Bool
    public let disposition: SendDisposition
}

// MARK: - Hub

public enum RunningKind: String, ForwardCompatibleEnum {
    case chat, task, worker
    public static let fallback = RunningKind.task
}

public struct RunningItem: Codable, Identifiable, Hashable, Sendable {
    public let id: String
    public let kind: RunningKind
    public let runId: Int
    public let label: String
    public let state: String
    public let activity: String
    public let createdAt: Int
    public let startedAt: Int?
    public let workerId: Int?
    public let turns: Int?
    public let maxTurns: Int?
    public let stopped: Bool

    public var isRunning: Bool { state == "running" }
}

public struct RunSummary: Codable, Identifiable, Hashable, Sendable {
    public let id: Int
    public let kind: String
    public let key: String
    public let state: String
    public let activity: String
    public let createdAt: Int
    public let startedAt: Int?
    public let workerId: Int?

    public var canResume: Bool { ["interrupted", "failed", "cancelled"].contains(state) }
}

public struct TaskSummary: Codable, Identifiable, Hashable, Sendable {
    public let id: Int
    public let name: String
    public let type: String
    public let cron: String?
    public let timezone: String
    public let nextRun: Int
}

public enum ConnectorState: String, ForwardCompatibleEnum {
    case connected, pending, setup, disabled
    public static let fallback = ConnectorState.setup
}

public struct ConnectorSummary: Codable, Identifiable, Hashable, Sendable {
    public let name: String
    public let type: String
    public let state: ConnectorState
    public let detail: String
    public var id: String { name }
}

public struct VoiceQuota: Codable, Hashable, Sendable {
    public let tier: String
    public let status: String
    public let used: Int
    public let limit: Int
    public let remaining: Int
    public let percentUsed: Double
    public let nextResetAt: Int?
    public let canExtend: Bool
}

public struct VoiceStatus: Codable, Hashable, Sendable {
    public let provider: String
    public let model: String
    public let quota: VoiceQuota?
    public let fetchedAt: Int?
}

public struct QuotaBucket: Codable, Identifiable, Hashable, Sendable {
    public let id: String
    public let name: String
    public let window: String
    public let remainingPercent: Double
    public let resetAt: Int?
}

public struct QuotaGroup: Codable, Identifiable, Hashable, Sendable {
    public let name: String
    public let buckets: [QuotaBucket]
    public var id: String { name }
}

public struct EngineQuota: Codable, Hashable, Sendable {
    public let groups: [QuotaGroup]
    public let fetchedAt: Int?
}

public struct HubStatus: Codable, Hashable, Sendable {
    public let provider: String
    public let model: String
    public let effort: String
    public let voiceReplies: Bool
    public let antigravityQuota: EngineQuota?
    public let voice: VoiceStatus
    public let running: [RunningItem]
    public let recentRuns: [RunSummary]
    public let tasks: [TaskSummary]
    public let connectors: [ConnectorSummary]
}

public struct HubTodoSection: Codable, Hashable, Sendable {
    public let title: String
    public let items: [String]
}

public struct HubTodos: Codable, Hashable, Sendable {
    public let lastUpdated: String
    public let openCount: Int
    public let sections: [HubTodoSection]
    public let recentDone: [String]
}

public struct CanvasSummary: Codable, Hashable, Sendable {
    public let title: String
    public let subtitle: String
    public let updatedAt: Int
    public let sizeBytes: Int
    public let revision: String
}

public struct HubSnapshot: Codable, Hashable, Sendable {
    public let todos: HubTodos
    public let status: HubStatus
    public let canvas: CanvasSummary?
    public let generatedAt: Int
    /// Present on `GET /v1/hub`; live events carry their own sequence instead.
    public let latestSeq: Int?
}

public enum ReasoningEffort: String, Codable, CaseIterable, Identifiable, Sendable {
    case low, medium, high, xhigh
    public var id: String { rawValue }
    public var title: String { self == .xhigh ? "Extra high" : rawValue.capitalized }
}

// MARK: - Workers

public struct WorkerSummary: Codable, Identifiable, Hashable, Sendable {
    public let id: Int
    public let name: String
    public let state: String
    public let activity: String
    public let stopped: Bool
    public let turns: Int
    public let maxTurns: Int
    public let runId: Int
    public let reviewState: String?
    public let heartbeatAt: Int?
}

public struct WorkerArtifact: Codable, Hashable, Sendable {
    public let name: String
    public let path: String
    public let media: MediaItem?
}

public struct WorkerRun: Codable, Identifiable, Hashable, Sendable {
    public let id: Int
    public let state: String
    public let activity: String
    public let requestId: String?
    public let instruction: String
    public let checkpoint: String?
    public let report: String?
    public let artifacts: [WorkerArtifact]
    public let createdAt: Int
    public let startedAt: Int?

    public var canResume: Bool { ["interrupted", "failed", "cancelled"].contains(state) }
}

public struct WorkerDetail: Codable, Identifiable, Hashable, Sendable {
    public let id: Int
    public let name: String
    public let state: String
    public let activity: String
    public let stopped: Bool
    public let turns: Int
    public let maxTurns: Int
    public let runId: Int
    public let reviewState: String?
    public let heartbeatAt: Int?
    public let prompt: String
    public let runs: [WorkerRun]
}

struct WorkerList: Codable, Sendable { let workers: [WorkerSummary] }
struct WorkerEnvelope: Codable, Sendable { let worker: WorkerDetail }

// MARK: - To-dos

public struct TodoSubItem: Codable, Hashable, Sendable {
    public let text: String
    public let done: Bool
}

public struct TodoItem: Codable, Identifiable, Hashable, Sendable {
    public let id: String
    public var text: String
    public var done: Bool
    public var section: String
    public var subItems: [TodoSubItem]

    public init(id: String, text: String, done: Bool, section: String, subItems: [TodoSubItem] = []) {
        self.id = id
        self.text = text
        self.done = done
        self.section = section
        self.subItems = subItems
    }
}

public struct TodoSection: Codable, Hashable, Identifiable, Sendable {
    public let title: String
    public var items: [TodoItem]
    public var id: String { title }
}

public struct TodoDocument: Codable, Hashable, Sendable {
    public var etag: String
    public var lastUpdated: String
    public var openCount: Int
    public var sections: [TodoSection]
    public var done: [TodoItem]

    public static let empty = TodoDocument(
        etag: "", lastUpdated: "", openCount: 0, sections: [], done: [])
}

struct TodoEnvelope: Codable, Sendable { let todos: TodoDocument }
struct TodoMutation: Codable, Sendable {
    let item: TodoItem?
    let todos: TodoDocument
}

// MARK: - Canvas

public struct CanvasVersion: Codable, Identifiable, Hashable, Sendable {
    public let slug: String
    public let group: String
    public let version: Int?
    public let title: String
    public let subtitle: String
    public let updatedAt: Int
    public let sizeBytes: Int
    public let active: Bool
    public var id: String { slug }
}

public struct CanvasState: Codable, Hashable, Sendable {
    public let canvas: CanvasSummary?
    public let html: String?
    public let versions: [CanvasVersion]
}

public struct CanvasVersionDocument: Codable, Hashable, Sendable {
    public let version: CanvasVersion
    public let html: String
}

// MARK: - Memory

public enum MemorySource: String, ForwardCompatibleEnum {
    case core, context, archive, customer, daily, canvas
    public static let fallback = MemorySource.context

    public var title: String {
        switch self {
        case .core: "Core memory"
        case .context: "Topic"
        case .archive: "Archive"
        case .customer: "Customer"
        case .daily: "Daily log"
        case .canvas: "Canvas"
        }
    }
}

public struct MemoryHit: Codable, Hashable, Identifiable, Sendable {
    public let title: String
    public let source: MemorySource
    public let excerpt: String
    /// Nil for documents that live outside the memory folder; only the excerpt is available.
    public let path: String?
    public var id: String { path ?? "\(source.rawValue):\(title)" }

    public init(title: String, source: MemorySource, excerpt: String, path: String?) {
        self.title = title
        self.source = source
        self.excerpt = excerpt
        self.path = path
    }
}

public struct MemoryItem: Codable, Hashable, Identifiable, Sendable {
    public let path: String
    public let title: String
    public let source: MemorySource
    public let updatedAt: Int
    public let sizeBytes: Int
    public let writable: Bool
    public var id: String { path }
}

public struct MemoryDocument: Codable, Hashable, Sendable {
    public let path: String
    public let content: String
    public let etag: String
    public let writable: Bool
    public let updatedAt: Int
}

struct MemoryResults: Codable, Sendable {
    let query: String
    let results: [MemoryHit]
}
struct MemoryItems: Codable, Sendable { let items: [MemoryItem] }
struct MemoryWrite: Codable, Sendable {
    let path: String
    let content: String
    let expectedEtag: String
}

// MARK: - Media transfer

struct CreateUploadRequest: Codable, Sendable {
    let fileName: String
    let mimeType: String
    let sizeBytes: Int
    let kind: MediaKind?
    let durationSeconds: Double?
    let clientUploadId: String
}

struct UploadStatus: Codable, Sendable {
    let uploadId: String
    let offset: Int
    let sizeBytes: Int
    let chunkSize: Int
    let complete: Bool
    let media: MediaItem?
}

struct MediaEnvelope: Codable, Sendable { let media: MediaItem }

// MARK: - Realtime

public enum RealtimeEvent: Sendable {
    case hello(latestSeq: Int, resync: Bool)
    case messageCreated(TimelineMessage)
    case messageUpdated(TimelineMessage)
    case activity([RunningItem])
    case hub(HubSnapshot)
    case canvas(CanvasSummary?)
    case pong
    case unknown(String)
}

public struct RealtimeFrame: Decodable, Sendable {
    public let seq: Int
    public let ts: Int
    public let event: RealtimeEvent

    private enum Key: String, CodingKey { case type, seq, ts, data }
    private struct Hello: Decodable { let latestSeq: Int; let resync: Bool }
    private struct Message: Decodable { let message: TimelineMessage }
    private struct Activity: Decodable { let running: [RunningItem] }
    private struct Hub: Decodable { let hub: HubSnapshot }
    private struct Canvas: Decodable { let canvas: CanvasSummary? }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: Key.self)
        seq = try container.decode(Int.self, forKey: .seq)
        ts = try container.decode(Int.self, forKey: .ts)
        let type = try container.decode(String.self, forKey: .type)
        switch type {
        case "hello":
            let hello = try container.decode(Hello.self, forKey: .data)
            event = .hello(latestSeq: hello.latestSeq, resync: hello.resync)
        case "message.created":
            event = .messageCreated(try container.decode(Message.self, forKey: .data).message)
        case "message.updated":
            event = .messageUpdated(try container.decode(Message.self, forKey: .data).message)
        case "activity.updated":
            event = .activity(try container.decode(Activity.self, forKey: .data).running)
        case "hub.updated":
            event = .hub(try container.decode(Hub.self, forKey: .data).hub)
        case "canvas.updated":
            event = .canvas(try container.decode(Canvas.self, forKey: .data).canvas)
        case "pong":
            event = .pong
        default:
            event = .unknown(type)
        }
    }
}
