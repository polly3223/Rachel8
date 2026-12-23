import AppKit
import ImageIO
import RachelBrand
import RachelCore
import SwiftUI

struct AttachmentView: View {
    let media: MediaItem

    var body: some View {
        if media.state == .failed {
            Label("\(media.fileName) is not available", systemImage: "exclamationmark.triangle")
                .font(Theme.row)
                .foregroundStyle(Theme.secondary)
                .padding(12)
                .background(Theme.bubble, in: .rect(cornerRadius: 14))
        } else if media.state != .ready {
            HStack(spacing: 8) {
                ProgressView().controlSize(.small)
                Text(media.fileName).font(Theme.row).foregroundStyle(Theme.secondary)
            }
            .padding(12)
            .background(Theme.bubble, in: .rect(cornerRadius: 14))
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
                Rectangle().fill(Theme.fill)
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

/// Width by height, read from the start of the file, so a picture has its place before it is decoded.
@MainActor private enum PictureRatio {
    private static var known: [URL: CGFloat] = [:]

    static func of(_ url: URL) -> CGFloat? {
        if let ratio = known[url] { return ratio }
        guard let source = CGImageSourceCreateWithURL(url as CFURL, nil),
            let info = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
            let width = info[kCGImagePropertyPixelWidth] as? CGFloat,
            let height = info[kCGImagePropertyPixelHeight] as? CGFloat, width > 0, height > 0
        else { return nil }
        // Orientations from 5 up are turned on their side.
        let isTurned = (info[kCGImagePropertyOrientation] as? Int ?? 1) >= 5
        let ratio = isTurned ? height / width : width / height
        known[url] = ratio
        return ratio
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
                    if let file = file ?? store.media.cachedFile(for: media) {
                        LocalImage(url: file, maxPixels: 1_000)
                            .aspectRatio(PictureRatio.of(file), contentMode: .fit)
                    } else {
                        Rectangle().fill(Theme.fill)
                            .frame(width: 240, height: 160)
                            .overlay { ProgressView().controlSize(.small) }
                    }
                }
                .frame(maxWidth: 400, maxHeight: 300)
                .clipShape(.rect(cornerRadius: 16))
                .overlay { RoundedRectangle(cornerRadius: 16).strokeBorder(Theme.hairline) }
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
    @State private var isHovering = false

    var body: some View {
        Button { model.open(.file(media)) } label: {
            HStack(spacing: 11) {
                Image(systemName: media.kind.symbol)
                    .font(Typography.symbol(15))
                    .foregroundStyle(Theme.accentText)
                    .frame(width: 34, height: 34)
                    .background(Theme.wash, in: .rect(cornerRadius: 9))
                VStack(alignment: .leading, spacing: 2) {
                    Text(media.fileName).font(Theme.rowMedium).lineLimit(1).truncationMode(.middle)
                    if let progress = store.transferProgress[media.id] {
                        ProgressView(value: progress).controlSize(.small)
                    } else {
                        Text(media.sizeBytes.fileSize).font(Typography.mono(10.5)).foregroundStyle(Theme.faint)
                    }
                }
                Spacer(minLength: 12)
                Image(systemName: "arrow.up.right")
                    .font(Typography.symbol(11, .semibold))
                    .foregroundStyle(Theme.faint)
                    .opacity(isHovering ? 1 : 0)
            }
            .padding(8)
            .padding(.trailing, 6)
            .frame(width: 300)
            .background(Theme.bubble, in: .rect(cornerRadius: 14))
            .overlay { RoundedRectangle(cornerRadius: 14).strokeBorder(Theme.hairline) }
            .contentShape(.rect)
        }
        .onHover { isHovering = $0 }
        .help("Open beside the chat")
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
            HStack(spacing: 10) {
                Button { Task { await toggle() } } label: {
                    Group {
                        if isLoading {
                            ProgressView().controlSize(.mini)
                        } else {
                            Image(systemName: isPlaying ? "pause.fill" : "play.fill")
                                .contentTransition(.symbolEffect(.replace))
                                .offset(x: isPlaying ? 0 : 1)
                        }
                    }
                }
                .buttonStyle(RoundButtonStyle(size: 32))
                .accessibilityLabel(isPlaying ? "Pause" : "Play")

                WaveformScrubber(bars: bars, progress: progress) { fraction in
                    Task { await seek(to: fraction) }
                }
                .frame(width: 176, height: 26)

                Text((isCurrent ? model.player.position : length).clock)
                    .font(Theme.number)
                    .foregroundStyle(Theme.faint)
                    .frame(minWidth: 28, alignment: .trailing)
                Button { model.player.cycleRate() } label: {
                    Text(rateLabel)
                        .font(Typography.mono(10.5, .medium))
                        .foregroundStyle(Theme.faint)
                        .frame(width: 32, height: 20)
                        .background(Theme.fill, in: .capsule)
                        .contentShape(.capsule)
                }
                .buttonStyle(.plain)
                .help("Playback speed")
                .accessibilityLabel("Playback speed \(rateLabel)")
            }
            .padding(.vertical, 2)
            if let transcript = media.transcript, !transcript.isEmpty {
                Button {
                    withAnimation(.snappy(duration: 0.2)) { isTranscriptShown.toggle() }
                } label: {
                    HStack(spacing: 4) {
                        Text("Transcript")
                        Image(systemName: "chevron.right")
                            .font(Typography.symbol(8, .bold))
                            .rotationEffect(.degrees(isTranscriptShown ? 90 : 0))
                    }
                    .font(Theme.detail)
                    .foregroundStyle(Theme.secondary)
                    .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(isTranscriptShown ? "Hide transcript" : "Show transcript")
                if isTranscriptShown {
                    Text(transcript).font(Theme.row).lineSpacing(2).foregroundStyle(Theme.secondary)
                        .textSelection(.enabled)
                }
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
        "\(Double(model.player.rate).formatted(.number.precision(.fractionLength(0...1))))×"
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
                                ? Theme.waveform : Theme.track)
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
