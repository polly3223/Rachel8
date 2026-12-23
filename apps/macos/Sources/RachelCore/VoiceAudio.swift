#if canImport(AVFoundation)
import AVFoundation
import Foundation
import Observation

public enum VoiceError: LocalizedError {
    case microphoneDenied
    case cannotRecord

    public var errorDescription: String? {
        switch self {
        case .microphoneDenied:
            "Microphone access is off. Turn it on in System Settings, Privacy & Security."
        case .cannotRecord: "Recording could not start."
        }
    }
}

public struct VoiceRecording: Sendable {
    public let url: URL
    public let duration: TimeInterval
}

/// Records one voice message at a time as compact AAC, with live levels for the meter.
@MainActor
@Observable
public final class VoiceRecorder {
    public private(set) var isRecording = false
    public private(set) var elapsed: TimeInterval = 0
    /// Recent loudness from 0 to 1, oldest first.
    public private(set) var levels: [Float] = []

    @ObservationIgnored private var recorder: AVAudioRecorder?
    @ObservationIgnored private var meter: Task<Void, Never>?
    @ObservationIgnored private var isStarting = false

    private static let visibleLevels = 48

    public init() {}

    public func start() async throws {
        guard !isRecording, !isStarting else { return }
        isStarting = true
        defer { isStarting = false }
        guard await AVCaptureDevice.requestAccess(for: .audio) else {
            throw VoiceError.microphoneDenied
        }
        #if os(iOS)
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.playAndRecord, mode: .spokenAudio, options: [.defaultToSpeaker])
        try session.setActive(true)
        #endif
        let url = FileManager.default.temporaryDirectory
            .appendingPathComponent("voice-\(UUID().uuidString.lowercased()).m4a")
        let settings: [String: Any] = [
            AVFormatIDKey: Int(kAudioFormatMPEG4AAC),
            AVSampleRateKey: 44_100.0,
            AVNumberOfChannelsKey: 1,
            AVEncoderBitRateKey: 64_000,
        ]
        let recorder = try AVAudioRecorder(url: url, settings: settings)
        recorder.isMeteringEnabled = true
        guard recorder.record() else { throw VoiceError.cannotRecord }
        self.recorder = recorder
        elapsed = 0
        levels = []
        isRecording = true
        meter = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(60))
                self?.sample()
            }
        }
    }

    private func sample() {
        guard let recorder, isRecording else { return }
        recorder.updateMeters()
        elapsed = recorder.currentTime
        let decibels = recorder.averagePower(forChannel: 0)
        levels.append(max(0, min(1, (decibels + 50) / 50)))
        if levels.count > Self.visibleLevels { levels.removeFirst(levels.count - Self.visibleLevels) }
    }

    /// Nil when the recording is too short to contain speech.
    public func finish() -> VoiceRecording? {
        guard let recorder else { return nil }
        let duration = recorder.currentTime
        let url = recorder.url
        end()
        if duration >= 0.5 { return VoiceRecording(url: url, duration: duration) }
        try? FileManager.default.removeItem(at: url)
        return nil
    }

    public func cancel() {
        guard let url = recorder?.url else { return }
        end()
        try? FileManager.default.removeItem(at: url)
    }

    private func end() {
        meter?.cancel()
        meter = nil
        recorder?.stop()
        recorder = nil
        isRecording = false
        levels = []
        elapsed = 0
    }
}

/// One shared player: starting a voice message pauses whichever was playing.
@MainActor
@Observable
public final class VoicePlayer {
    public private(set) var currentId: String?
    public private(set) var isPlaying = false
    public private(set) var position: TimeInterval = 0
    public private(set) var duration: TimeInterval = 0
    public private(set) var rate: Float = 1

    public static let rates: [Float] = [1, 1.5, 2]

    @ObservationIgnored private var player: AVAudioPlayer?
    @ObservationIgnored private var ticker: Task<Void, Never>?

    public init() {}

    public func toggle(id: String, url: URL) throws {
        if currentId == id, let player {
            if player.isPlaying { pause() } else { resume(player) }
            return
        }
        try load(id: id, url: url)
        if let player { resume(player) }
    }

    private func load(id: String, url: URL) throws {
        stop()
        #if os(iOS)
        try AVAudioSession.sharedInstance().setCategory(.playback, mode: .spokenAudio)
        try AVAudioSession.sharedInstance().setActive(true)
        #endif
        let player = try AVAudioPlayer(contentsOf: url)
        player.enableRate = true
        player.prepareToPlay()
        self.player = player
        currentId = id
        duration = player.duration
        position = 0
    }

    private func resume(_ player: AVAudioPlayer) {
        player.rate = rate
        isPlaying = player.play()
        ticker?.cancel()
        // Polling keeps playback state on the main actor without a cross-thread delegate.
        ticker = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(50))
                guard let self, self.isPlaying else { return }
                self.tick()
            }
        }
    }

    private func tick() {
        guard let player else { return }
        if player.isPlaying {
            position = player.currentTime
        } else {
            isPlaying = false
            position = 0
            player.currentTime = 0
        }
    }

    public func pause() {
        player?.pause()
        isPlaying = false
        ticker?.cancel()
    }

    public func stop() {
        ticker?.cancel()
        player?.stop()
        player = nil
        currentId = nil
        isPlaying = false
        position = 0
        duration = 0
    }

    /// Seeks to a fraction of the message, loading it first when it is not the current one.
    public func seek(id: String, url: URL, to fraction: Double) throws {
        if currentId != id { try load(id: id, url: url) }
        guard let player else { return }
        // Seeking to the very end would read as finished before the user lets go.
        let target = max(0, min(player.duration - 0.05, player.duration * fraction))
        player.currentTime = target
        position = target
    }

    public func cycleRate() {
        let index = Self.rates.firstIndex(of: rate) ?? 0
        rate = Self.rates[(index + 1) % Self.rates.count]
        player?.rate = rate
    }
}

public enum Waveform {
    /// Peak loudness per bar, normalized so quiet recordings remain readable.
    public static func load(_ url: URL, bars: Int = 44) async -> [Float] {
        await Task.detached(priority: .utility) { (try? read(url, bars: bars)) ?? [] }.value
    }

    private static func read(_ url: URL, bars: Int) throws -> [Float] {
        let file = try AVAudioFile(forReading: url)
        let framesPerBar = AVAudioFrameCount(max(1, file.length / AVAudioFramePosition(max(1, bars))))
        let window = min(framesPerBar, 65_536)
        guard file.length > 0,
            let buffer = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: window)
        else { return [] }
        var peaks: [Float] = []
        for bar in 0..<bars {
            let start = AVAudioFramePosition(bar) * AVAudioFramePosition(framesPerBar)
            guard start < file.length else { break }
            file.framePosition = start
            try file.read(into: buffer, frameCount: window)
            guard let samples = buffer.floatChannelData?[0] else { break }
            var peak: Float = 0
            for index in 0..<Int(buffer.frameLength) { peak = max(peak, abs(samples[index])) }
            peaks.append(peak)
        }
        let loudest = max(peaks.max() ?? 0, 0.01)
        return peaks.map { max(0.08, $0 / loudest) }
    }
}
#endif
