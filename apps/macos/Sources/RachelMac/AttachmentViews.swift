import AppKit
import ImageIO
import RachelCore
import SwiftUI

struct AttachmentView: View {
    let media: MediaItem

    var body: some View {
        if media.state == .failed {
            Label("\(media.fileName) is not available", systemImage: "exclamationmark.triangle")
                .foregroundStyle(.secondary)
        } else if media.state != .ready {
            HStack(spacing: 8) {
                ProgressView().controlSize(.small)
                Text(media.fileName).foregroundStyle(.secondary)
            }
        } else {
            switch media.kind {
            case .image: InlineImage(media: media)
            case .voice, .audio: VoiceMessageView(media: media)
            case .pdf, .video, .file: FileCard(media: media)
            }
        }
    }
}

/// Decodes off the main thread at display size, so large screenshots do not stall scrolling.
struct LocalImage: View {
    let url: URL
    let maxPixels: Int
    @State private var image: CGImage?

    var body: some View {
        Group {
            if let image {
                Image(decorative: image, scale: 2).resizable().scaledToFit()
            } else {
                Rectangle().fill(.quaternary)
            }
        }
        .task(id: url) { image = await Self.thumbnail(url, maxPixels: maxPixels) }
    }

    /// Nonisolated and async, so it runs off the main thread.
    private nonisolated static func thumbnail(_ url: URL, maxPixels: Int) async -> sending CGImage? {
        guard let source = CGImageSourceCreateWithURL(url as CFURL, nil) else { return nil }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: maxPixels,
        ]
        return CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary)
    }
}

private struct InlineImage: View {
    let media: MediaItem
    @Environment(AppModel.self) private var model
    @Environment(RachelStore.self) private var store
    @State private var file: URL?
    @State private var hasFailed = false

    var body: some View {
        if hasFailed {
            FileCard(media: media)
        } else {
            Button { model.open(.file(media)) } label: {
                Group {
                    if let file {
                        LocalImage(url: file, maxPixels: 1_000)
                    } else {
                        Rectangle().fill(.quaternary)
                            .frame(width: 240, height: 160)
                            .overlay { ProgressView().controlSize(.small) }
                    }
                }
                .frame(maxWidth: 420, maxHeight: 320, alignment: .leading)
                .clipShape(.rect(cornerRadius: 10))
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Image, \(media.fileName)")
            .task(id: media.id) {
                do {
                    file = try await store.media.file(for: media)
                } catch is CancellationError {
                    return
                } catch {
                    hasFailed = true
                }
            }
        }
    }
}

struct FileCard: View {
    let media: MediaItem
    @Environment(AppModel.self) private var model
    @Environment(RachelStore.self) private var store

    var body: some View {
        Button { model.open(.file(media)) } label: {
            HStack(spacing: 12) {
                Image(systemName: media.kind.symbol).font(.title2).foregroundStyle(.tint)
                VStack(alignment: .leading, spacing: 2) {
                    Text(media.fileName).lineLimit(1).truncationMode(.middle)
                    if let progress = store.transferProgress[media.id] {
                        ProgressView(value: progress).controlSize(.small)
                    } else {
                        Text(media.sizeBytes.fileSize).font(.caption).foregroundStyle(.secondary)
                    }
                }
                Spacer(minLength: 12)
                Text("Open").font(.callout).foregroundStyle(.tint)
            }
            .padding(12)
            .frame(maxWidth: 360)
            .background(.quaternary.opacity(0.4), in: .rect(cornerRadius: 12))
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Open \(media.fileName)")
    }
}

struct VoiceMessageView: View {
    let media: MediaItem
    @Environment(AppModel.self) private var model
    @Environment(RachelStore.self) private var store
    @State private var bars: [Float] = []
    @State private var isLoading = false
    @State private var isTranscriptShown = false

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 12) {
                Button { Task { await toggle() } } label: {
                    Group {
                        if isLoading {
                            ProgressView().controlSize(.small)
                        } else {
                            Image(systemName: isPlaying ? "pause.circle.fill" : "play.circle.fill")
                                .font(.system(size: 30))
                                .foregroundStyle(.tint)
                        }
                    }
                    .frame(width: 32, height: 32)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(isPlaying ? "Pause" : "Play")

                WaveformScrubber(bars: bars, progress: progress) { fraction in
                    Task { await seek(to: fraction) }
                }
                .frame(width: 190, height: 28)

                Text((isCurrent ? model.player.position : length).clock)
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(.secondary)
                Button(rateLabel) { model.player.cycleRate() }
                    .buttonStyle(.plain)
                    .font(.caption.weight(.semibold))
                    .frame(width: 32)
                    .accessibilityLabel("Playback speed \(rateLabel)")
            }
            if let transcript = media.transcript, !transcript.isEmpty {
                Button(isTranscriptShown ? "Hide transcript" : "Show transcript") {
                    isTranscriptShown.toggle()
                }
                .buttonStyle(.plain)
                .font(.caption)
                .foregroundStyle(.secondary)
                if isTranscriptShown { Text(transcript).font(.callout).textSelection(.enabled) }
            }
        }
        .task(id: media.id) {
            guard let file = try? await store.media.file(for: media) else { return }
            bars = await Waveform.load(file)
        }
    }

    private var isCurrent: Bool { model.player.currentId == media.id }
    private var isPlaying: Bool { isCurrent && model.player.isPlaying }
    private var length: TimeInterval { media.durationSeconds ?? (isCurrent ? model.player.duration : 0) }
    private var progress: Double {
        guard isCurrent, model.player.duration > 0 else { return 0 }
        return model.player.position / model.player.duration
    }
    private var rateLabel: String {
        "\(Double(model.player.rate).formatted(.number.precision(.fractionLength(0...1))))x"
    }

    private func withFile(_ action: (URL) throws -> Void) async {
        isLoading = store.media.cachedFile(for: media) == nil
        defer { isLoading = false }
        do {
            try action(try await store.media.file(for: media))
        } catch {
            store.report(error)
        }
    }

    private func toggle() async {
        await withFile { try model.player.toggle(id: media.id, url: $0) }
    }

    private func seek(to fraction: Double) async {
        await withFile { try model.player.seek(id: media.id, url: $0, to: fraction) }
    }
}

private struct WaveformScrubber: View {
    let bars: [Float]
    let progress: Double
    let onSeek: (Double) -> Void

    var body: some View {
        GeometryReader { geometry in
            HStack(alignment: .center, spacing: 2) {
                let shown = bars.isEmpty ? Array(repeating: Float(0.12), count: 44) : bars
                ForEach(Array(shown.enumerated()), id: \.offset) { index, level in
                    Capsule()
                        .fill(
                            Double(index) / Double(shown.count) < progress
                                ? AnyShapeStyle(.tint) : AnyShapeStyle(.tertiary))
                        .frame(height: max(3, CGFloat(level) * geometry.size.height))
                }
            }
            .frame(maxHeight: .infinity)
            .contentShape(.rect)
            .gesture(
                DragGesture(minimumDistance: 0).onChanged { value in
                    onSeek(max(0, min(1, value.location.x / max(1, geometry.size.width))))
                })
        }
        .accessibilityElement()
        .accessibilityLabel("Position")
        .accessibilityValue(progress.formatted(.percent.precision(.fractionLength(0))))
        .accessibilityAdjustableAction { direction in
            switch direction {
            case .increment: onSeek(min(1, progress + 0.1))
            case .decrement: onSeek(max(0, progress - 0.1))
            @unknown default: break
            }
        }
    }
}
