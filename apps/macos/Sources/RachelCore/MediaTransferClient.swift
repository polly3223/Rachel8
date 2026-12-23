import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// Turns any server or user supplied name into a single harmless path component.
public enum SafeFileName {
    public static func make(_ raw: String) -> String {
        let forbidden = CharacterSet(charactersIn: "/\\:").union(.controlCharacters)
        let cleaned = raw.components(separatedBy: forbidden).joined(separator: "-")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let visible = String(cleaned.drop { $0 == "." })
        guard !visible.isEmpty else { return "file" }
        guard visible.utf8.count > 200 else { return visible }
        let suffix = (visible as NSString).pathExtension.prefix(16)
        let stem = String(visible.prefix(48))
        return suffix.isEmpty ? stem : "\(stem).\(suffix)"
    }
}

public struct MediaType: Sendable {
    public let mimeType: String
    public let kind: MediaKind

    private static let known: [String: (String, MediaKind)] = [
        "png": ("image/png", .image), "jpg": ("image/jpeg", .image), "jpeg": ("image/jpeg", .image),
        "gif": ("image/gif", .image), "webp": ("image/webp", .image), "heic": ("image/heic", .image),
        "tiff": ("image/tiff", .image), "tif": ("image/tiff", .image), "bmp": ("image/bmp", .image),
        "pdf": ("application/pdf", .pdf),
        "mp3": ("audio/mpeg", .audio), "m4a": ("audio/mp4", .audio), "aac": ("audio/aac", .audio),
        "wav": ("audio/wav", .audio), "flac": ("audio/flac", .audio), "ogg": ("audio/ogg", .audio),
        "aiff": ("audio/aiff", .audio), "caf": ("audio/x-caf", .audio),
        "mp4": ("video/mp4", .video), "mov": ("video/quicktime", .video),
        "m4v": ("video/x-m4v", .video), "webm": ("video/webm", .video),
        "txt": ("text/plain", .file), "md": ("text/markdown", .file), "csv": ("text/csv", .file),
        "html": ("text/html", .file), "json": ("application/json", .file),
        "zip": ("application/zip", .file),
    ]

    public static func infer(fileName: String) -> MediaType {
        let suffix = (fileName as NSString).pathExtension.lowercased()
        let match = known[suffix] ?? ("application/octet-stream", .file)
        return MediaType(mimeType: match.0, kind: match.1)
    }
}

public struct TransferProgress: Sendable {
    /// The attachment id for uploads, the media id for downloads.
    public let id: String
    public let fraction: Double
}

/// Resumable uploads and downloads. Both continue from the last confirmed byte after a dropped
/// connection, and concurrent callers for the same file share one transfer.
public actor MediaTransferClient {
    public nonisolated let progress: AsyncStream<TransferProgress>
    private nonisolated let continuation: AsyncStream<TransferProgress>.Continuation

    private let api: APIClient
    private let cache: URL
    private var uploads: [String: Task<MediaItem, any Error>] = [:]
    private var downloads: [String: Task<URL, any Error>] = [:]

    private static let largeFile = 32 * 1024 * 1024
    private static let smallChunk = 1024 * 1024
    private static let downloadChunk = 4 * 1024 * 1024

    public init(api: APIClient, cacheDirectory: URL) {
        self.api = api
        cache = cacheDirectory
        (progress, continuation) = AsyncStream.makeStream(
            of: TransferProgress.self, bufferingPolicy: .bufferingNewest(64))
    }

    public static func defaultCacheDirectory() -> URL {
        let base =
            FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
        return base.appendingPathComponent("Rachel/media", isDirectory: true)
    }

    // MARK: Upload

    public func upload(_ attachment: OutgoingAttachment, from file: URL) async throws -> MediaItem {
        if let active = uploads[attachment.id] { return try await active.value }
        let task = Task { try await self.performUpload(attachment, from: file) }
        uploads[attachment.id] = task
        // Repeating a finished upload is cheap: the server recognizes the attachment id.
        defer { uploads[attachment.id] = nil }
        return try await task.value
    }

    public func cancelUpload(_ id: String) {
        uploads[id]?.cancel()
        uploads[id] = nil
    }

    private func performUpload(_ attachment: OutgoingAttachment, from file: URL) async throws
        -> MediaItem
    {
        var status: UploadStatus = try await api.send(
            "POST", "/v1/media/uploads",
            body: CreateUploadRequest(
                fileName: attachment.fileName, mimeType: attachment.mimeType,
                sizeBytes: attachment.sizeBytes, kind: attachment.kind,
                durationSeconds: attachment.durationSeconds, clientUploadId: attachment.id))
        if let media = status.media { return media }
        let handle = try FileHandle(forReadingFrom: file)
        defer { try? handle.close() }
        let chunkSize =
            attachment.sizeBytes > Self.largeFile
            ? status.chunkSize : min(status.chunkSize, Self.smallChunk)
        var conflicts = 0
        while status.offset < status.sizeBytes {
            try Task.checkCancellation()
            report(attachment.id, status.offset, status.sizeBytes)
            try handle.seek(toOffset: UInt64(status.offset))
            guard let chunk = try handle.read(upToCount: chunkSize), !chunk.isEmpty else {
                throw OutboxError.missingFile(attachment.fileName)
            }
            do {
                let (data, _) = try await api.raw(
                    "PATCH", "/v1/media/uploads/\(percentEncode(status.uploadId))", body: chunk,
                    headers: [
                        "Content-Type": "application/octet-stream",
                        "Upload-Offset": "\(status.offset)",
                    ])
                status = try JSONDecoder().decode(UploadStatus.self, from: data)
            } catch APIError.server(409, _, _, .some, _) where conflicts < 5 {
                // The server holds the truth, for example when only a response was lost.
                conflicts += 1
                status = try await api.send(
                    "GET", "/v1/media/uploads/\(percentEncode(status.uploadId))")
            }
        }
        let finished: MediaEnvelope = try await api.send(
            "POST", "/v1/media/uploads/\(percentEncode(status.uploadId))/complete", body: NoBody())
        report(attachment.id, 1, 1)
        keepLocalCopy(of: file, for: finished.media)
        return finished.media
    }

    private func report(_ id: String, _ done: Int, _ total: Int) {
        continuation.yield(
            TransferProgress(id: id, fraction: total > 0 ? Double(done) / Double(total) : 1))
    }

    /// What was just sent should not have to be downloaded again to be shown.
    private func keepLocalCopy(of file: URL, for media: MediaItem) {
        let target = location(for: media, playable: false)
        guard !FileManager.default.fileExists(atPath: target.path) else { return }
        try? OfflineStore.makePrivateDirectory(target.deletingLastPathComponent())
        try? FileManager.default.copyItem(at: file, to: target)
    }

    // MARK: Download

    private nonisolated func location(for media: MediaItem, playable: Bool) -> URL {
        let folder = cache.appendingPathComponent(SafeFileName.make(media.id), isDirectory: true)
        return folder.appendingPathComponent(
            playable ? "playable.m4a" : SafeFileName.make(media.fileName))
    }

    /// A finished local copy, or nil. Never touches the network.
    public nonisolated func cachedFile(for media: MediaItem) -> URL? {
        let url = location(for: media, playable: media.needsPlaybackConversion)
        return FileManager.default.fileExists(atPath: url.path) ? url : nil
    }

    /// A complete local file, downloaded if needed. Voice notes arrive in a format AVFoundation plays.
    public func file(for media: MediaItem, original: Bool = false) async throws -> URL {
        let playable = media.needsPlaybackConversion && !original
        let target = location(for: media, playable: playable)
        if FileManager.default.fileExists(atPath: target.path) {
            try? FileManager.default.setAttributes(
                [.modificationDate: Date()], ofItemAtPath: target.path)
            return target
        }
        if let active = downloads[target.path] { return try await active.value }
        let task = Task { try await self.download(media, playable: playable, to: target) }
        downloads[target.path] = task
        defer { downloads[target.path] = nil }
        return try await task.value
    }

    private func download(_ media: MediaItem, playable: Bool, to target: URL) async throws -> URL {
        let files = FileManager.default
        try OfflineStore.makePrivateDirectory(target.deletingLastPathComponent())
        let partial = target.appendingPathExtension("part")
        if !files.fileExists(atPath: partial.path) {
            _ = files.createFile(atPath: partial.path, contents: nil)
        }
        let handle = try FileHandle(forWritingTo: partial)
        defer { try? handle.close() }
        var offset = Int(try handle.seekToEnd())
        var total = Int.max
        while offset < total {
            try Task.checkCancellation()
            let end = offset + Self.downloadChunk - 1
            do {
                let (data, response) = try await api.raw(
                    "GET", "/v1/media/\(percentEncode(media.id))",
                    query: playable ? ["format": "m4a"] : [:],
                    headers: ["Range": "bytes=\(offset)-\(end)"])
                if response.statusCode == 200 {
                    // The server sent the whole file instead of a slice.
                    try handle.truncate(atOffset: 0)
                    offset = 0
                    total = data.count
                } else {
                    guard let size = Self.totalSize(response), !data.isEmpty else {
                        throw APIError.invalidResponse
                    }
                    total = size
                }
                try handle.write(contentsOf: data)
                offset += data.count
                report(media.id, offset, total)
            } catch let error as APIError where error.status == 416 {
                // An empty file, or a partial copy that no longer matches: start over at most once.
                if offset == 0 { break }
                try handle.truncate(atOffset: 0)
                offset = 0
            }
        }
        try files.moveItem(at: partial, to: target)
        return target
    }

    static func totalSize(_ response: HTTPURLResponse) -> Int? {
        response.value(forHTTPHeaderField: "Content-Range")?
            .split(separator: "/").last.flatMap { Int($0) }
    }

    /// Drops the least recently used files once the cache outgrows its budget.
    public func prune(limitBytes: Int = 2 * 1024 * 1024 * 1024) {
        let files = FileManager.default
        guard let folders = try? files.contentsOfDirectory(atPath: cache.path) else { return }
        var entries: [(url: URL, size: Int, used: Date)] = []
        for name in folders {
            let folder = cache.appendingPathComponent(name)
            var size = 0
            var used = Date.distantPast
            for file in (try? files.contentsOfDirectory(atPath: folder.path)) ?? [] {
                let path = folder.appendingPathComponent(file).path
                guard let info = try? files.attributesOfItem(atPath: path) else { continue }
                size += (info[.size] as? NSNumber)?.intValue ?? 0
                used = max(used, info[.modificationDate] as? Date ?? .distantPast)
            }
            entries.append((folder, size, used))
        }
        var total = entries.reduce(0) { $0 + $1.size }
        for entry in entries.sorted(by: { $0.used < $1.used }) where total > limitBytes {
            try? files.removeItem(at: entry.url)
            total -= entry.size
        }
    }

    public func clearCache() {
        for task in downloads.values { task.cancel() }
        for task in uploads.values { task.cancel() }
        uploads.removeAll()
        try? FileManager.default.removeItem(at: cache)
    }
}

/// Production transport: the REST API plus resumable media.
public struct LiveOutboxTransport: OutboxTransport {
    let api: APIClient
    let media: MediaTransferClient

    public init(api: APIClient, media: MediaTransferClient) {
        self.api = api
        self.media = media
    }

    public func upload(_ attachment: OutgoingAttachment, from file: URL) async throws -> MediaItem {
        try await media.upload(attachment, from: file)
    }

    public func send(_ request: SendMessageRequest) async throws -> SendMessageResponse {
        try await api.sendMessage(request)
    }

    public func apply(_ command: TodoCommand, requestId: String) async throws
        -> (item: TodoItem?, todos: TodoDocument)?
    {
        let result: TodoMutation
        switch command {
        case .add(_, let text, let section):
            result = try await api.addTodo(text: text, section: section, requestId: requestId)
        case .update(let id, let patch):
            result = try await api.updateTodo(id, patch: patch)
        case .delete(let id):
            do {
                result = try await api.deleteTodo(id)
            } catch let error as APIError where error.status == 404 {
                return nil  // Already gone, which is what was asked for.
            }
        }
        return (result.item, result.todos)
    }
}
