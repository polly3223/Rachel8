import AppKit
import RachelCore
import SwiftUI
import UniformTypeIdentifiers

struct RootView: View {
    @Environment(AppModel.self) private var model
    @Environment(RachelStore.self) private var store
    @Environment(\.openWindow) private var openWindow

    var body: some View {
        Group {
            switch store.phase {
            case .loading: ProgressView().controlSize(.small)
            case .unpaired(let reason): PairingView(reason: reason)
            case .ready: WorkspaceView()
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color(nsColor: .textBackgroundColor))
        .overlay(alignment: .top) { NoticeBanner() }
        .environment(\.openURL, OpenURLAction { url in
            InlineMarkdown.isSafeLink(url) ? .systemAction : .discarded
        })
        .onAppear {
            let action = openWindow
            model.openMainWindow = { action(id: MainWindow.id) }
        }
    }
}

/// Chat, with the canvas or the control center beside it.
struct WorkspaceView: View {
    @Environment(AppModel.self) private var model
    @State private var isDropTarget = false

    var body: some View {
        @Bindable var model = model
        HSplitView {
            if !(model.isStageExpanded && model.pane == .stage) {
                ChatView()
                    .frame(minWidth: 420, maxWidth: .infinity, maxHeight: .infinity)
                    .layoutPriority(1)
            }
            if let pane = model.pane {
                Group {
                    switch pane {
                    case .stage: StageView()
                    case .control: ControlCenterView()
                    }
                }
                .frame(minWidth: 340, idealWidth: 480, maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .toolbar { toolbar }
        .onDrop(of: [.fileURL, .image], isTargeted: $isDropTarget) { providers in
            DroppedFiles.load(providers, into: model)
        }
        .overlay { if isDropTarget { DropHint() } }
        .overlay { if model.isSearchOpen { MemorySearchView() } }
        .sheet(item: inspectedWorker) { worker in WorkerInspector(workerId: worker.id) }
    }

    private struct WorkerReference: Identifiable { let id: Int }

    private var inspectedWorker: Binding<WorkerReference?> {
        Binding(
            get: { model.inspectedWorker.map(WorkerReference.init) },
            set: { model.inspectedWorker = $0?.id })
    }

    @ToolbarContentBuilder private var toolbar: some ToolbarContent {
        ToolbarItem(placement: .navigation) { ConnectionLabel() }
        ToolbarItemGroup(placement: .primaryAction) {
            Button("Search Memory", systemImage: "magnifyingglass") { model.toggleSearch() }
                .help("Search memory (Command K)")
            Toggle(isOn: paneBinding(.stage)) {
                Label("Canvas", systemImage: "rectangle.righthalf.inset.filled")
            }
            .help("Canvas and files (Command 1)")
            Toggle(isOn: paneBinding(.control)) {
                Label("Control Center", systemImage: "slider.horizontal.3")
            }
            .help("Control center (Command 2)")
        }
    }

    private func paneBinding(_ pane: SidePane) -> Binding<Bool> {
        Binding(get: { model.pane == pane }, set: { _ in model.toggle(pane) })
    }
}

private struct ConnectionLabel: View {
    @Environment(RachelStore.self) private var store

    var body: some View {
        HStack(spacing: 8) {
            Text("Rachel").font(.headline)
            if store.connection != .online {
                Text(store.connection == .connecting ? "Connecting" : "Offline")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        }
        .padding(.horizontal, 6)
    }
}

private struct NoticeBanner: View {
    @Environment(RachelStore.self) private var store

    var body: some View {
        if let notice = store.notice {
            HStack(spacing: 10) {
                Text(notice).font(.callout).lineLimit(3)
                Button("Dismiss", systemImage: "xmark") { store.notice = nil }
                    .labelStyle(.iconOnly)
                    .buttonStyle(.plain)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .background(.regularMaterial, in: .rect(cornerRadius: 10))
            .shadow(color: .black.opacity(0.12), radius: 8, y: 2)
            .padding(12)
            .task(id: notice) {
                try? await Task.sleep(for: .seconds(7))
                if !Task.isCancelled { store.notice = nil }
            }
        }
    }
}

private struct DropHint: View {
    var body: some View {
        RoundedRectangle(cornerRadius: 12)
            .strokeBorder(Color.accentColor, style: StrokeStyle(lineWidth: 2, dash: [8, 6]))
            .background(.background.opacity(0.85), in: .rect(cornerRadius: 12))
            .overlay { Label("Drop to attach", systemImage: "paperclip").font(.title3) }
            .padding(12)
            .allowsHitTesting(false)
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
