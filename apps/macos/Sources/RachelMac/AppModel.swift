import AppKit
import Observation
import RachelCore
import UniformTypeIdentifiers

enum SidePane: String {
    case stage, control
}

enum ControlTab: String, CaseIterable, Identifiable {
    case now = "Now"
    case todo = "To-Do"
    case settings = "Settings"
    var id: String { rawValue }
}

/// What the stage beside the chat is showing.
enum StageItem: Equatable {
    case canvas
    case version(CanvasVersionDocument)
    case file(MediaItem)
}

/// Window-level state and actions that involve the Mac itself. Conversation state is in RachelStore.
@MainActor
@Observable
final class AppModel {
    let store = RachelStore(credentials: KeychainCredentialStore())
    let recorder = VoiceRecorder()
    let player = VoicePlayer()
    @ObservationIgnored let notifications = NotificationBridge()

    var pane: SidePane?
    var controlTab = ControlTab.now
    var stageItem: StageItem = .canvas
    var isStageExpanded = false
    var isSearchOpen = false
    var inspectedWorker: Int?

    var draft = ""
    var attachments: [OutgoingAttachment] = []
    var replyTarget: TimelineMessage?
    /// Changes whenever the composer should take keyboard focus.
    private(set) var focusRequest = 0

    var hotKey: HotKeyChoice {
        didSet {
            UserDefaults.standard.set(hotKey.rawValue, forKey: Self.hotKeyDefault)
            registerHotKey()
        }
    }
    private(set) var isHotKeyUnavailable = false

    @ObservationIgnored var openMainWindow: (() -> Void)?
    @ObservationIgnored private let globalHotKey = GlobalHotKey()
    @ObservationIgnored private var quickAsk: QuickAskController?
    private static let hotKeyDefault = "quickAskHotKey"

    init() {
        let saved = UserDefaults.standard.string(forKey: Self.hotKeyDefault)
        hotKey = saved.flatMap(HotKeyChoice.init(rawValue:)) ?? .optionSpace
    }

    func launch() {
        store.onNotification = { [weak self] item in
            // The conversation is already on screen, so an alert would only repeat it.
            guard let self, !self.isConversationVisible else { return }
            self.notifications.post(item)
        }
        notifications.onOpen = { [weak self] in self?.showMainWindow() }
        notifications.activate()
        registerHotKey()
        Task { await store.start() }
    }

    private var isConversationVisible: Bool {
        NSApp.isActive && NSApp.windows.contains { $0.isKeyWindow && !($0 is NSPanel) }
    }

    // MARK: Windows

    func showMainWindow() {
        openMainWindow?()
        NSApp.activate()
        focusComposer()
    }

    func focusComposer() { focusRequest += 1 }

    func toggle(_ target: SidePane) {
        pane = pane == target ? nil : target
        isStageExpanded = false
    }

    func toggleSearch() {
        guard store.phase == .ready else { return }
        isSearchOpen.toggle()
    }

    func open(_ item: StageItem) {
        stageItem = item
        pane = .stage
    }

    func show(_ tab: ControlTab) {
        controlTab = tab
        pane = .control
        isStageExpanded = false
    }

    private func registerHotKey() {
        isHotKeyUnavailable = !globalHotKey.register(hotKey) { [weak self] in self?.toggleQuickAsk() }
    }

    func toggleQuickAsk() {
        let controller = quickAsk ?? QuickAskController(model: self)
        quickAsk = controller
        controller.toggle()
    }

    // MARK: Composer

    var canSend: Bool {
        !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !attachments.isEmpty
    }

    func sendDraft() async {
        guard canSend else { return }
        let text = draft
        let files = attachments
        let reply = replyTarget
        draft = ""
        attachments = []
        replyTarget = nil
        if await store.send(text, attachments: files, replyTo: reply?.id) { return }
        // Nothing was queued, so give the user their message back.
        if draft.isEmpty { draft = text }
        attachments = files + attachments
        replyTarget = replyTarget ?? reply
    }

    func attach(_ urls: [URL]) {
        for url in urls { Task { await attach(url) } }
    }

    /// `isTemporary` files were created for this attachment and are moved instead of copied.
    func attach(_ url: URL, isTemporary: Bool = false) async {
        guard store.phase == .ready else { return }
        let queue = store.queue
        do {
            let attachment = try await Task.detached {
                try queue.stage(url, move: isTemporary)
            }.value
            attachments.append(attachment)
            store.prepareUpload(attachment)
            focusComposer()
        } catch {
            store.report(error)
        }
    }

    func attachImage(_ data: Data, fileExtension: String) {
        let stamp = Date().formatted(.verbatim(
            "\(year: .defaultDigits)-\(month: .twoDigits)-\(day: .twoDigits) \(hour: .twoDigits(clock: .twentyFourHour, hourCycle: .zeroBased)).\(minute: .twoDigits).\(second: .twoDigits)",
            timeZone: .current, calendar: Calendar(identifier: .gregorian)))
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let url = folder.appendingPathComponent("Image \(stamp).\(fileExtension)")
        do {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            try data.write(to: url)
        } catch {
            store.report(error)
            return
        }
        Task {
            await attach(url, isTemporary: true)
            try? FileManager.default.removeItem(at: folder)
        }
    }

    func remove(_ attachment: OutgoingAttachment) {
        attachments.removeAll { $0.id == attachment.id }
        store.discardDraft(attachment)
    }

    func chooseFiles() {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = true
        panel.canChooseDirectories = false
        if panel.runModal() == .OK { attach(panel.urls) }
    }

    func captureScreenshot() async {
        let url = FileManager.default.temporaryDirectory
            .appendingPathComponent("Screenshot \(UUID().uuidString.prefix(8)).png")
        await ScreenCapture.interactive(to: url)
        // Pressing Escape leaves no file behind, and nothing needs to be said about it.
        guard FileManager.default.fileExists(atPath: url.path) else { return }
        await attach(url, isTemporary: true)
        showMainWindow()
    }

    // MARK: Voice

    func startRecording() async {
        player.pause()
        do {
            try await recorder.start()
        } catch {
            store.report(error)
        }
    }

    func sendRecording() async {
        guard let recording = recorder.finish() else { return }
        do {
            let attachment = try store.queue.stage(
                recording.url, fileName: "Voice message.m4a", kind: .voice,
                durationSeconds: recording.duration, move: true)
            await store.send("", attachments: [attachment], replyTo: replyTarget?.id)
            replyTarget = nil
        } catch {
            store.report(error)
        }
    }
}

enum ScreenCapture {
    /// The system's own selection tool. macOS asks for Screen Recording access when needed.
    static func interactive(to url: URL) async {
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            let process = Process()
            process.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
            process.arguments = ["-i", "-x", url.path]
            process.terminationHandler = { @Sendable _ in continuation.resume() }
            do {
                try process.run()
            } catch {
                process.terminationHandler = nil
                continuation.resume()
            }
        }
    }
}
