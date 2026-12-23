import AppKit
import Network
import RachelBrand
import RachelCore
import SwiftUI

@main
struct RachelApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var delegate

    var body: some Scene {
        Window("Rachel", id: MainWindow.id) {
            RootView()
                .environment(delegate.model)
                .environment(delegate.model.store)
                .frame(minWidth: 480, minHeight: 480)
        }
        .defaultSize(width: 1180, height: 780)
        .windowStyle(.hiddenTitleBar)
        .commands { AppCommands(model: delegate.model) }
    }
}

enum MainWindow {
    static let id = "main"
}

struct AppCommands: Commands {
    let model: AppModel

    var body: some Commands {
        CommandGroup(replacing: .newItem) {
            Button("Attach Files...") { model.chooseFiles() }
                .keyboardShortcut("o")
            Button("Capture Screenshot") { Task { await model.captureScreenshot() } }
                .keyboardShortcut("s", modifiers: [.command, .shift])
        }
        CommandGroup(after: .toolbar) {
            Button("Search and Commands") { model.toggleSearch() }
                .keyboardShortcut("k")
            Button("Canvas") { model.toggle(.stage) }
                .keyboardShortcut("1")
            Button("Control Center") { model.toggle(.control) }
                .keyboardShortcut("2")
            Divider()
        }
    }
}

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    let model = AppModel()
    private var statusItem: StatusItemController?
    private let network = NWPathMonitor()

    func applicationWillFinishLaunching(_ notification: Notification) {
        // Before the first window measures its text.
        let missing = BrandFont.allCases.filter { !BrandFont.available.contains($0) }
        if !missing.isEmpty {
            NSLog("Using system fonts, not found: %@", missing.map(\.rawValue).joined(separator: ", "))
        }
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        // Needed when started with `swift run`, where there is no bundle to say so.
        NSApp.setActivationPolicy(.regular)
        statusItem = StatusItemController(model: model)
        model.launch()
        observeConnectivity()
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if !flag { model.showMainWindow() }
        return true
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        model.recorder.cancel()
        Task {
            await model.store.persistNow()
            sender.reply(toApplicationShouldTerminate: true)
        }
        return .terminateLater
    }

    /// A socket can look alive for a while after sleep or a network switch, so replace it at once.
    private func observeConnectivity() {
        NSWorkspace.shared.notificationCenter.addObserver(
            self, selector: #selector(didWake), name: NSWorkspace.didWakeNotification, object: nil)
        let store = model.store
        network.pathUpdateHandler = { @Sendable path in
            guard path.status == .satisfied else { return }
            Task { @MainActor in
                if store.connection != .online { store.reconnect() }
            }
        }
        network.start(queue: DispatchQueue(label: "io.rachel.macos.network"))
    }

    @objc private func didWake() { model.store.reconnect() }
}
