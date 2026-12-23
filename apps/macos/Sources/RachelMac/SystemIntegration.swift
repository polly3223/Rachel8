import AppKit
import Carbon.HIToolbox
import Observation
import RachelBrand
import RachelCore
import SwiftUI
@preconcurrency import UserNotifications

// MARK: - Global shortcut

enum HotKeyChoice: String, CaseIterable, Identifiable {
    case optionSpace, controlOptionSpace, commandShiftSpace, off

    var id: String { rawValue }

    var title: String {
        switch self {
        case .optionSpace: "Option + Space"
        case .controlOptionSpace: "Control + Option + Space"
        case .commandShiftSpace: "Command + Shift + Space"
        case .off: "Off"
        }
    }

    var modifiers: UInt32? {
        switch self {
        case .optionSpace: UInt32(optionKey)
        case .controlOptionSpace: UInt32(controlKey | optionKey)
        case .commandShiftSpace: UInt32(cmdKey | shiftKey)
        case .off: nil
        }
    }
}

/// Carbon hot keys work system-wide without the Accessibility permission.
@MainActor
final class GlobalHotKey {
    private static let signature: OSType = 0x5243_484C
    private var action: (() -> Void)?
    private var hotKey: EventHotKeyRef?
    private var handler: EventHandlerRef?

    /// Returns false when another app already owns the combination.
    func register(_ choice: HotKeyChoice, action: @escaping () -> Void) -> Bool {
        unregister()
        self.action = action
        guard let modifiers = choice.modifiers else { return true }
        guard installHandler() else { return false }
        let id = EventHotKeyID(signature: Self.signature, id: 1)
        let status = RegisterEventHotKey(
            UInt32(kVK_Space), modifiers, id, GetApplicationEventTarget(), 0, &hotKey)
        return status == noErr
    }

    private func unregister() {
        if let hotKey { UnregisterEventHotKey(hotKey) }
        hotKey = nil
    }

    /// Installed once and kept: this object lives as long as the app.
    private func installHandler() -> Bool {
        guard handler == nil else { return true }
        var event = EventTypeSpec(
            eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
        let callback: EventHandlerUPP = { _, _, context in
            guard let context else { return OSStatus(eventNotHandledErr) }
            let owner = Unmanaged<GlobalHotKey>.fromOpaque(context).takeUnretainedValue()
            // Carbon delivers application events on the main thread.
            MainActor.assumeIsolated { owner.action?() }
            return noErr
        }
        let status = InstallEventHandler(
            GetApplicationEventTarget(), callback, 1, &event,
            Unmanaged.passUnretained(self).toOpaque(), &handler)
        return status == noErr
    }
}

// MARK: - Notifications

@MainActor
final class NotificationBridge: NSObject, UNUserNotificationCenterDelegate {
    var onOpen: (() -> Void)?
    /// The notification center traps when the process has no bundle, as with `swift run`.
    private let isAvailable = Bundle.main.bundleIdentifier != nil

    func activate() {
        guard isAvailable else { return }
        let center = UNUserNotificationCenter.current()
        center.delegate = self
        // Explicitly nonisolated: the system answers on a background queue.
        center.requestAuthorization(options: [.alert, .sound]) { @Sendable _, _ in }
    }

    func post(_ item: AppNotification) {
        guard isAvailable else { return }
        let content = UNMutableNotificationContent()
        content.title = item.title
        content.body = item.body
        content.sound = .default
        let request = UNNotificationRequest(identifier: item.id, content: content, trigger: nil)
        UNUserNotificationCenter.current().add(request) { @Sendable _ in }
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter, willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        completionHandler([.banner, .sound])
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        Task { @MainActor in self.onOpen?() }
        completionHandler()
    }
}

// MARK: - Menu bar

@MainActor
final class StatusItemController: NSObject, NSMenuDelegate {
    private let model: AppModel
    private let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)

    init(model: AppModel) {
        self.model = model
        super.init()
        let menu = NSMenu()
        menu.delegate = self
        item.menu = menu
        item.button?.image = Self.mark
        item.button?.imagePosition = .imageLeading
        observe()
    }

    /// A template, so the menu bar colors it to suit the wallpaper behind it.
    private static let mark: NSImage? = {
        let image =
            BrandAssets.monochromeLogo.flatMap(NSImage.init(contentsOf:))
            ?? NSImage(systemSymbolName: "bubble.left.and.bubble.right", accessibilityDescription: nil)
        image?.size = NSSize(width: 17, height: 17)
        image?.isTemplate = true
        image?.accessibilityDescription = "Rachel"
        return image
    }()

    /// Redraws once per change; observation has to be renewed after each one.
    private func observe() {
        withObservationTracking {
            refresh()
        } onChange: { [weak self] in
            Task { @MainActor in self?.observe() }
        }
    }

    private func refresh() {
        let count = model.store.activeRuns.count
        item.button?.title = count > 0 ? " \(count)" : ""
        item.button?.toolTip = statusText
    }

    private var statusText: String {
        switch model.store.phase {
        case .loading: return "Rachel is starting"
        case .unpaired: return "Not paired"
        case .ready: break
        }
        let count = model.store.activeRuns.count
        if model.store.connection != .online { return "Offline" }
        if count == 0 { return "Idle" }
        return count == 1 ? "Working on 1 task" : "Working on \(count) tasks"
    }

    func menuNeedsUpdate(_ menu: NSMenu) {
        menu.removeAllItems()
        menu.addItem(withTitle: statusText, action: nil, keyEquivalent: "")
        for run in model.store.activeRuns.prefix(5) {
            let entry = NSMenuItem(title: run.label, action: nil, keyEquivalent: "")
            entry.indentationLevel = 1
            menu.addItem(entry)
        }
        menu.addItem(.separator())
        add("Show Window", #selector(showWindow), to: menu)
        add("Quick Ask", #selector(quickAsk), to: menu)
        menu.addItem(.separator())
        add("Quit Rachel", #selector(quit), to: menu)
    }

    private func add(_ title: String, _ action: Selector, to menu: NSMenu) {
        let entry = NSMenuItem(title: title, action: action, keyEquivalent: "")
        entry.target = self
        menu.addItem(entry)
    }

    @objc private func showWindow() { model.showMainWindow() }
    @objc private func quickAsk() { model.toggleQuickAsk() }
    @objc private func quit() { NSApp.terminate(nil) }
}

// MARK: - Quick Ask

private final class KeyablePanel: NSPanel {
    override var canBecomeKey: Bool { true }
}

/// A small floating field over whatever app is in front.
@MainActor
final class QuickAskController: NSObject, NSWindowDelegate {
    private let model: AppModel
    private let panel: NSPanel

    init(model: AppModel) {
        self.model = model
        panel = KeyablePanel(
            contentRect: NSRect(x: 0, y: 0, width: 620, height: 64),
            styleMask: [.titled, .fullSizeContentView, .nonactivatingPanel], backing: .buffered,
            defer: true)
        super.init()
        panel.titleVisibility = .hidden
        panel.titlebarAppearsTransparent = true
        panel.isMovableByWindowBackground = true
        panel.isFloatingPanel = true
        panel.level = .floating
        panel.hidesOnDeactivate = false
        panel.isReleasedWhenClosed = false
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .transient]
        for button in [NSWindow.ButtonType.closeButton, .miniaturizeButton, .zoomButton] {
            panel.standardWindowButton(button)?.isHidden = true
        }
        panel.delegate = self
    }

    func toggle() {
        if panel.isVisible {
            panel.orderOut(nil)
            return
        }
        guard model.store.phase == .ready else {
            model.showMainWindow()
            return
        }
        // A fresh view each time starts empty and focused.
        let view = QuickAskView(
            onSubmit: { [weak self] text in self?.submit(text) },
            onCancel: { [weak self] in self?.panel.orderOut(nil) })
        let content = NSHostingView(rootView: view)
        // Without this the hidden title bar adds an empty strip under the field.
        content.safeAreaRegions = []
        panel.contentView = content
        if let screen = NSScreen.main?.visibleFrame {
            panel.setFrameTopLeftPoint(
                NSPoint(x: screen.midX - panel.frame.width / 2, y: screen.maxY - screen.height * 0.22))
        }
        panel.makeKeyAndOrderFront(nil)
    }

    private func submit(_ text: String) {
        panel.orderOut(nil)
        Task { await model.store.send(text) }
    }

    func windowDidResignKey(_ notification: Notification) { panel.orderOut(nil) }
}

private struct QuickAskView: View {
    let onSubmit: (String) -> Void
    let onCancel: () -> Void
    @State private var text = ""
    @FocusState private var isFocused: Bool

    var body: some View {
        HStack(spacing: 14) {
            HintedField(title: "Ask Rachel", hint: "Ask Rachel", text: $text)
                .font(Typography.text(20))
                .focused($isFocused)
                .onSubmit(submit)
            Button("Send", systemImage: "arrow.up", action: submit)
                .buttonStyle(RoundButtonStyle(size: 30, isProminent: !message.isEmpty))
                .disabled(message.isEmpty)
        }
        .padding(.leading, 22)
        .padding(.trailing, 16)
        .frame(width: 620, height: 64)
        .background {
            // Mostly solid: with less, shapes behind the panel show through as stains.
            Theme.raised.opacity(0.88).background { VisualEffect(material: .popover) }
        }
        .rachelStyle()
        .ignoresSafeArea()
        .onExitCommand(perform: onCancel)
        .onAppear { isFocused = true }
    }

    private var message: String { text.trimmingCharacters(in: .whitespacesAndNewlines) }

    private func submit() { if !message.isEmpty { onSubmit(message) } }
}
