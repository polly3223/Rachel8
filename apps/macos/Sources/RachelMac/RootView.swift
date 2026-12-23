import AppKit
import RachelBrand
import RachelCore
import SwiftUI
import UniformTypeIdentifiers

struct RootView: View {
    @Environment(AppModel.self) private var model
    @Environment(RachelStore.self) private var store
    @Environment(\.openWindow) private var openWindow
    @State private var isFullScreen = false

    var body: some View {
        Group {
            switch store.phase {
            case .loading: ProgressView().controlSize(.small)
            case .unpaired(let reason): PairingView(reason: reason)
            case .ready: WorkspaceView()
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Theme.canvas)
        .overlay(alignment: .top) { NoticeBanner() }
        .ignoresSafeArea(.container, edges: .top)
        .background { WindowChrome() }
        .rachelStyle()
        .environment(\.windowControlsInset, isFullScreen ? 20 : 92)
        .environment(\.openURL, OpenURLAction { url in
            InlineMarkdown.isSafeLink(url) ? .systemAction : .discarded
        })
        .onReceive(NotificationCenter.default.publisher(for: NSWindow.willEnterFullScreenNotification)) {
            _ in isFullScreen = true
        }
        .onReceive(NotificationCenter.default.publisher(for: NSWindow.willExitFullScreenNotification)) {
            _ in isFullScreen = false
        }
        .onAppear {
            let action = openWindow
            model.openMainWindow = { action(id: MainWindow.id) }
        }
    }
}

extension EnvironmentValues {
    /// Room the close, minimize and zoom buttons need at the leading edge of a header.
    @Entry var windowControlsInset: CGFloat = 92
}

/// The content draws its own headers. An empty toolbar gives the title bar their height, so the
/// system still centers the window buttons, drags the window and zooms it on a double click.
private struct WindowChrome: NSViewRepresentable {
    func makeNSView(context: Context) -> NSView { ChromeView() }
    func updateNSView(_ view: NSView, context: Context) {}

    private final class ChromeView: NSView {
        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            guard let window, window.toolbar == nil else { return }
            let toolbar = NSToolbar()
            window.toolbar = toolbar
            window.toolbarStyle = .unified
        }
    }
}

/// Chat, with the canvas or the control center beside it.
struct WorkspaceView: View {
    @Environment(AppModel.self) private var model
    @AppStorage("sidePaneWidth") private var savedWidth = 460.0
    @State private var draggedWidth: Double?
    @State private var dragOrigin: Double?
    @State private var isDropTarget = false

    private static let minimumChat = 420.0
    private static let paneRange = 340.0...1_400.0

    var body: some View {
        GeometryReader { geometry in
            let total = geometry.size.width
            let width = paneWidth(in: total)
            let isNarrow = total < Self.minimumChat + Self.paneRange.lowerBound
            let isCovering = isNarrow || (model.isStageExpanded && model.pane == .stage)
            ZStack(alignment: .trailing) {
                // The chat keeps its place under an expanded pane instead of being rebuilt later.
                ChatView()
                    .padding(.trailing, model.pane == nil || isNarrow ? 0 : width)
                    .accessibilityHidden(model.pane != nil && isCovering)
                if let pane = model.pane {
                    SidePaneView(pane: pane, isCovering: isCovering)
                        .frame(width: isCovering ? total : width)
                        .overlay(alignment: .leading) {
                            if !isCovering { divider(in: total) }
                        }
                        .transition(.move(edge: .trailing))
                }
            }
            .overlay(alignment: .topTrailing) { WindowActions() }
        }
        .animation(Theme.resize, value: model.pane)
        .animation(Theme.resize, value: model.isStageExpanded)
        .onDrop(of: [.fileURL, .image], isTargeted: $isDropTarget) { providers in
            DroppedFiles.load(providers, into: model)
        }
        .overlay {
            DropHint()
                .opacity(isDropTarget ? 1 : 0)
                .animation(.easeOut(duration: 0.15), value: isDropTarget)
        }
        .overlay {
            ZStack {
                if model.isSearchOpen { MemorySearchView().transition(.opacity) }
            }
            .animation(.easeOut(duration: 0.14), value: model.isSearchOpen)
        }
        .sheet(item: inspectedWorker) { worker in WorkerInspector(workerId: worker.id) }
    }

    private func paneWidth(in total: Double) -> Double {
        let widest = max(Self.paneRange.lowerBound, total - Self.minimumChat)
        return min(max(draggedWidth ?? savedWidth, Self.paneRange.lowerBound), widest)
    }

    /// One visible pixel with a comfortable grab area. A double click restores the default width.
    private func divider(in total: Double) -> some View {
        Rectangle().fill(Theme.hairline)
            .frame(width: 1)
            .overlay {
                ResizeHandle(
                    onDrag: { distance in
                        let origin = dragOrigin ?? paneWidth(in: total)
                        dragOrigin = origin
                        draggedWidth = origin - distance
                    },
                    onEnd: {
                        if draggedWidth != nil { savedWidth = paneWidth(in: total) }
                        draggedWidth = nil
                        dragOrigin = nil
                    },
                    onReset: { withAnimation(Theme.resize) { savedWidth = 460 } }
                )
                .frame(width: 11)
                .pointerStyle(.columnResize)
            }
            .accessibilityHidden(true)
    }

    private struct WorkerReference: Identifiable { let id: Int }

    private var inspectedWorker: Binding<WorkerReference?> {
        Binding(
            get: { model.inspectedWorker.map(WorkerReference.init) },
            set: { model.inspectedWorker = $0?.id })
    }
}

/// Tracks the mouse in AppKit, so the divider also answers the first click into an inactive window.
private struct ResizeHandle: NSViewRepresentable {
    /// Horizontal distance from where the mouse went down.
    let onDrag: (Double) -> Void
    let onEnd: () -> Void
    let onReset: () -> Void

    func makeNSView(context: Context) -> HandleView { HandleView() }

    func updateNSView(_ view: HandleView, context: Context) { view.handle = self }

    final class HandleView: NSView {
        var handle: ResizeHandle?
        private var start: Double?

        override var mouseDownCanMoveWindow: Bool { false }
        override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

        override func mouseDown(with event: NSEvent) {
            if event.clickCount == 2 { handle?.onReset() } else { start = event.locationInWindow.x }
        }

        override func mouseDragged(with event: NSEvent) {
            if let start { handle?.onDrag(event.locationInWindow.x - start) }
        }

        override func mouseUp(with event: NSEvent) {
            if start != nil { handle?.onEnd() }
            start = nil
        }
    }
}

private struct SidePaneView: View {
    let pane: SidePane
    let isCovering: Bool

    var body: some View {
        Group {
            switch pane {
            case .stage: StageView(isCovering: isCovering)
            case .control: ControlCenterView(isCovering: isCovering)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

/// Always in the same corner, so opening a pane never moves the button that closes it.
private struct WindowActions: View {
    @Environment(AppModel.self) private var model

    static let width: CGFloat = 112

    var body: some View {
        HStack(spacing: 4) {
            Button("Search", systemImage: "magnifyingglass") { model.toggleSearch() }
                .buttonStyle(.icon)
                .help("Search and commands (Command K)")
            Button("Canvas", systemImage: "sidebar.right") { model.toggle(.stage) }
                .buttonStyle(.icon(isActive: model.pane == .stage))
                .help("Canvas and files (Command 1)")
                .accessibilityAddTraits(model.pane == .stage ? .isSelected : [])
            Button("Control Center", systemImage: "switch.2") { model.toggle(.control) }
                .buttonStyle(.icon(isActive: model.pane == .control))
                .help("Control center (Command 2)")
                .accessibilityAddTraits(model.pane == .control ? .isSelected : [])
        }
        .padding(.trailing, 12)
        .frame(height: Theme.headerHeight)
    }
}

/// The header of a side pane, laid out around the window buttons and the shared actions.
struct PaneHeader<Content: View>: View {
    let isCovering: Bool
    @ViewBuilder let content: Content
    @Environment(\.windowControlsInset) private var controlsInset

    var body: some View {
        HStack(spacing: 6) { content }
            .padding(.leading, isCovering ? controlsInset : 16)
            .padding(.trailing, WindowActions.width)
            .frame(maxWidth: .infinity, alignment: .leading)
            .frame(height: Theme.headerHeight)
            // A scroll view reaches under the title bar on recent systems and would take the clicks.
            .zIndex(1)
    }
}

private struct NoticeBanner: View {
    @Environment(RachelStore.self) private var store

    var body: some View {
        ZStack {
            if let notice = store.notice {
                HStack(spacing: 10) {
                    Image(systemName: "exclamationmark.circle").foregroundStyle(Theme.caution)
                    Text(notice).font(Theme.row).lineLimit(3)
                    Button("Dismiss", systemImage: "xmark") { store.notice = nil }
                        .buttonStyle(.icon(size: 20))
                }
                .padding(.leading, 14)
                .padding(.trailing, 8)
                .padding(.vertical, 8)
                .background(.regularMaterial, in: .rect(cornerRadius: 14))
                .floating(cornerRadius: 14, shadow: 0.14)
                .frame(maxWidth: 460)
                .padding(.top, Theme.headerHeight + 4)
                .transition(.move(edge: .top).combined(with: .opacity))
                .task(id: notice) {
                    try? await Task.sleep(for: .seconds(7))
                    if !Task.isCancelled { store.notice = nil }
                }
            }
        }
        .animation(.snappy(duration: 0.25), value: store.notice)
    }
}

private struct DropHint: View {
    var body: some View {
        RoundedRectangle(cornerRadius: 18, style: .continuous)
            .fill(Theme.wash)
            .background(Theme.canvas.opacity(0.85), in: .rect(cornerRadius: 18))
            .overlay {
                RoundedRectangle(cornerRadius: 18, style: .continuous)
                    .strokeBorder(Theme.accent, lineWidth: 1.5)
            }
            .overlay {
                VStack(spacing: 8) {
                    Image(systemName: "arrow.down.doc").font(Typography.symbol(26, .light))
                    Text("Drop to attach").font(Typography.text(14, .medium))
                }
                .foregroundStyle(Theme.accentText)
            }
            .padding(10)
            .allowsHitTesting(false)
            .accessibilityHidden(true)
    }
}

@MainActor
enum DroppedFiles {
    /// Files arrive as URLs. Images dragged from a browser or a screenshot thumbnail are only data.
    static func load(_ providers: [NSItemProvider], into model: AppModel) -> Bool {
        var isAccepted = false
        for provider in providers {
            if provider.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) {
                isAccepted = true
                _ = provider.loadObject(ofClass: URL.self) { @Sendable url, _ in
                    guard let url else { return }
                    Task { @MainActor in await model.attach(url) }
                }
            } else if provider.hasItemConformingToTypeIdentifier(UTType.image.identifier) {
                isAccepted = true
                _ = provider.loadFileRepresentation(
                    forTypeIdentifier: UTType.image.identifier
                ) { @Sendable url, _ in
                    // The file disappears when this callback returns, so keep a copy first.
                    guard let url, let copy = keep(url) else { return }
                    Task { @MainActor in await model.attach(copy, isTemporary: true) }
                }
            }
        }
        return isAccepted
    }

    private nonisolated static func keep(_ url: URL) -> URL? {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let target = folder.appendingPathComponent(url.lastPathComponent)
        do {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            try FileManager.default.copyItem(at: url, to: target)
            return target
        } catch {
            return nil
        }
    }
}
