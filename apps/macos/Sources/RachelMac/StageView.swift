import AVKit
import AppKit
import PDFKit
import RachelBrand
import RachelCore
import SwiftUI
import UniformTypeIdentifiers
import WebKit

/// Canvases, documents and images, beside the chat or across the whole window.
struct StageView: View {
    let isCovering: Bool
    @Environment(AppModel.self) private var model
    @Environment(RachelStore.self) private var store

    var body: some View {
        VStack(spacing: 0) {
            PaneHeader(isCovering: isCovering) {
                title
                Spacer(minLength: 4)
                if let document { DocumentActions(document: document) }
                Button(
                    model.isStageExpanded ? "Show Chat" : "Expand",
                    systemImage: model.isStageExpanded
                        ? "arrow.down.right.and.arrow.up.left" : "arrow.up.left.and.arrow.down.right"
                ) { model.isStageExpanded.toggle() }
                    .buttonStyle(.icon)
                    .help(model.isStageExpanded ? "Show the chat" : "Use the whole window")
                Rectangle().fill(Theme.hairline).frame(width: 1, height: 16).padding(.leading, 2)
            }
            Hairline()
            content
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .overlay(alignment: .bottom) {
                    if case .version(let version) = model.stageItem { VersionBar(version: version.version) }
                }
        }
        .background(Theme.canvas)
    }

    @ViewBuilder private var title: some View {
        switch model.stageItem {
        case .canvas, .version: CanvasPicker()
        case .file(let media):
            Button("Back to Canvas", systemImage: "chevron.left") { model.stageItem = .canvas }
                .buttonStyle(.icon(size: 24))
                .help("Back to the canvas")
                .padding(.leading, -6)
            Text(media.fileName).font(Typography.text(13, .semibold)).lineLimit(1)
                .truncationMode(.middle)
                .help(media.fileName)
        }
    }

    @ViewBuilder private var content: some View {
        switch model.stageItem {
        case .canvas:
            if let html = store.canvas?.html {
                CanvasWebView(html: html)
            } else {
                EmptyPane(
                    symbol: "rectangle.on.rectangle.angled", title: "No canvas yet",
                    detail: "Ask Rachel for a page, a plan or a dashboard.")
            }
        case .version(let version): CanvasWebView(html: version.html)
        case .file(let media): MediaStage(media: media).id(media.id)
        }
    }

    private var document: StageDocument? {
        switch model.stageItem {
        case .canvas:
            guard let canvas = store.canvas, let html = canvas.html else { return nil }
            return .html(name: canvas.canvas?.title ?? "Canvas", text: html)
        case .version(let version): return .html(name: version.version.title, text: version.html)
        case .file(let media): return .file(media)
        }
    }
}

struct EmptyPane: View {
    let symbol: String
    let title: String
    let detail: String

    var body: some View {
        VStack(spacing: 5) {
            Image(systemName: symbol)
                .font(Typography.symbol(26, .light))
                .foregroundStyle(Theme.faint)
                .padding(.bottom, 8)
            Text(title).titleFont(14)
            Text(detail).font(Theme.row).foregroundStyle(Theme.secondary).multilineTextAlignment(.center)
        }
        .padding(32)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

/// Floats over an older version, so reading one never moves the page.
private struct VersionBar: View {
    let version: CanvasVersion
    @Environment(AppModel.self) private var model
    @Environment(RachelStore.self) private var store

    var body: some View {
        HStack(spacing: 6) {
            Text(version.version.map { "Viewing v\($0)" } ?? "Viewing a saved version")
                .font(Typography.text(12))
                .foregroundStyle(Theme.secondary)
                .padding(.trailing, 6)
            Button("Back to Current") { model.stageItem = .canvas }.buttonStyle(.quiet)
            Button("Make Current") {
                Task {
                    await store.activateCanvas(version.slug)
                    model.stageItem = .canvas
                }
            }
            .buttonStyle(.quiet(.prominent))
        }
        .lineLimit(1)
        .padding(.leading, 14)
        .padding(.trailing, 6)
        .padding(.vertical, 6)
        .background(.regularMaterial, in: .capsule)
        .floating(cornerRadius: 18, shadow: 0.16)
        .padding(16)
    }
}

private struct CanvasPicker: View {
    @Environment(AppModel.self) private var model
    @Environment(RachelStore.self) private var store
    @State private var isHovering = false

    var body: some View {
        let versions = store.canvas?.versions ?? []
        Menu {
            Button("Current") { model.stageItem = .canvas }
            if !versions.isEmpty { Divider() }
            ForEach(groups(versions), id: \.name) { group in
                if group.versions.count == 1, let only = group.versions.first {
                    Button(label(only)) { open(only) }
                } else {
                    Menu(group.versions.first?.title ?? group.name) {
                        ForEach(group.versions) { version in
                            Button(label(version)) { open(version) }
                        }
                    }
                }
            }
        } label: {
            HStack(spacing: 6) {
                Text(title).font(Typography.text(13, .semibold)).lineLimit(1)
                if let number {
                    Text(verbatim: "v\(number)")
                        .font(Theme.number)
                        .foregroundStyle(Theme.faint)
                        .fixedSize()
                }
                Image(systemName: "chevron.down")
                    .font(Typography.symbol(9, .bold))
                    .foregroundStyle(Theme.faint)
            }
            .padding(.vertical, 5)
            .padding(.horizontal, 8)
            .background(isHovering ? Theme.hover : .clear, in: .rect(cornerRadius: 7))
            .contentShape(.rect)
        }
        .menuStyle(.button)
        .buttonStyle(.plain)
        .menuIndicator(.hidden)
        .padding(.leading, -8)
        .onHover { isHovering = $0 }
        .disabled(versions.isEmpty)
        .help(title)
        .accessibilityLabel("Canvas version")
    }

    private var shown: CanvasVersion? {
        if case .version(let document) = model.stageItem { return document.version }
        return store.canvas?.versions.first(where: \.active)
    }

    private var title: String {
        if case .version(let document) = model.stageItem { return document.version.title }
        return store.canvas?.canvas?.title ?? "Canvas"
    }

    private var number: Int? { shown?.version }

    private func label(_ version: CanvasVersion) -> String {
        let suffix = version.version.map { " v\($0)" } ?? ""
        return version.title + suffix + (version.active ? " (current)" : "")
    }

    /// Versions of one canvas stay together, in the server's order.
    private func groups(_ versions: [CanvasVersion]) -> [(name: String, versions: [CanvasVersion])] {
        var order: [String] = []
        var members: [String: [CanvasVersion]] = [:]
        for version in versions {
            if members[version.group] == nil { order.append(version.group) }
            members[version.group, default: []].append(version)
        }
        return order.map { ($0, members[$0] ?? []) }
    }

    private func open(_ version: CanvasVersion) {
        Task {
            do {
                model.stageItem = .version(try await store.api.canvasVersion(version.slug))
            } catch {
                store.report(error)
            }
        }
    }
}

// MARK: - Files

private struct MediaStage: View {
    let media: MediaItem
    @Environment(RachelStore.self) private var store
    @State private var file: URL?
    @State private var text: String?
    @State private var error: String?

    private static let maximumTextBytes = 2_000_000

    var body: some View {
        Group {
            if let file {
                viewer(file)
            } else if let error {
                EmptyPane(
                    symbol: "exclamationmark.triangle", title: "Could not open this file", detail: error)
            } else {
                ProgressView(value: store.transferProgress[media.id]).frame(width: 200)
            }
        }
        .task {
            do {
                let url = try await store.media.file(for: media, original: media.kind == .file)
                if isText { text = Self.read(url) }
                file = url
            } catch is CancellationError {
                return
            } catch {
                self.error = error.localizedDescription
            }
        }
    }

    private var isText: Bool {
        media.sizeBytes <= Self.maximumTextBytes
            && (media.mimeType.hasPrefix("text/") || media.mimeType == "application/json")
    }

    private static func read(_ url: URL) -> String? {
        (try? Data(contentsOf: url)).map { String(decoding: $0, as: UTF8.self) }
    }

    @ViewBuilder private func viewer(_ file: URL) -> some View {
        switch media.kind {
        case .image: ZoomableImage(url: file)
        case .pdf: PDFDocumentView(url: file)
        case .video: MoviePlayer(url: file)
        case .voice, .audio: VoiceMessageView(media: media).padding()
        case .file:
            if let text, media.isHTML {
                CanvasWebView(html: text)
            } else if let text {
                ScrollView {
                    Group {
                        if media.mimeType == "text/markdown" {
                            RichText(source: text).font(Theme.message)
                        } else {
                            Text(text).font(Theme.code).lineSpacing(3)
                                .textSelection(.enabled)
                        }
                    }
                    .frame(maxWidth: 680, alignment: .leading)
                    .frame(maxWidth: .infinity)
                    .padding(28)
                }
            } else {
                VStack(spacing: 14) {
                    EmptyPane(
                        symbol: media.kind.symbol, title: media.fileName, detail: media.sizeBytes.fileSize
                    )
                    .fixedSize(horizontal: false, vertical: true)
                    Button("Show in Finder") { NSWorkspace.shared.activateFileViewerSelecting([file]) }
                        .buttonStyle(.quiet)
                }
            }
        }
    }
}

private struct PDFDocumentView: NSViewRepresentable {
    let url: URL

    func makeNSView(context: Context) -> PDFView {
        let view = PDFView()
        view.autoScales = true
        view.displayMode = .singlePageContinuous
        view.backgroundColor = .clear
        return view
    }

    func updateNSView(_ view: PDFView, context: Context) {
        if view.document?.documentURL != url { view.document = PDFDocument(url: url) }
    }
}

private struct MoviePlayer: NSViewRepresentable {
    let url: URL

    func makeNSView(context: Context) -> AVPlayerView {
        let view = AVPlayerView()
        view.controlsStyle = .floating
        view.player = AVPlayer(url: url)
        return view
    }

    func updateNSView(_ view: AVPlayerView, context: Context) {}

    static func dismantleNSView(_ view: AVPlayerView, coordinator: ()) { view.player?.pause() }
}

/// Fits the pane at first; pinch or use the scroll view's magnification to look closer.
private struct ZoomableImage: NSViewRepresentable {
    let url: URL

    func makeNSView(context: Context) -> NSScrollView {
        let scroll = FittingScrollView()
        scroll.contentView = CenteringClipView()
        scroll.drawsBackground = false
        scroll.hasVerticalScroller = true
        scroll.hasHorizontalScroller = true
        scroll.autohidesScrollers = true
        scroll.allowsMagnification = true
        scroll.minMagnification = 0.05
        scroll.maxMagnification = 12
        let view = NSImageView()
        view.imageScaling = .scaleNone
        if let image = NSImage(contentsOf: url) {
            view.image = image
            view.frame = NSRect(origin: .zero, size: image.size)
        }
        scroll.documentView = view
        return scroll
    }

    func updateNSView(_ view: NSScrollView, context: Context) {}
}

private final class FittingScrollView: NSScrollView {
    private var fittedSize = NSSize.zero

    /// Refits when the pane is resized, unless the user has zoomed.
    override func layout() {
        super.layout()
        guard let content = documentView?.frame.size, content.width > 0, content.height > 0,
            bounds.width > 0, bounds.height > 0, bounds.size != fittedSize
        else { return }
        let previousFit = fit(content, in: fittedSize)
        let isUntouched = fittedSize == .zero || abs(magnification - previousFit) < 0.01
        fittedSize = bounds.size
        if isUntouched { magnification = fit(content, in: bounds.size) }
    }

    private func fit(_ content: NSSize, in size: NSSize) -> CGFloat {
        let scale = min(size.width / content.width, size.height / content.height, 1)
        return max(minMagnification, scale)
    }
}

private final class CenteringClipView: NSClipView {
    override func constrainBoundsRect(_ proposedBounds: NSRect) -> NSRect {
        var rect = super.constrainBoundsRect(proposedBounds)
        guard let content = documentView?.frame else { return rect }
        if rect.width > content.width { rect.origin.x = (content.width - rect.width) / 2 }
        if rect.height > content.height { rect.origin.y = (content.height - rect.height) / 2 }
        return rect
    }
}

// MARK: - Share, save, copy

enum StageDocument {
    case html(name: String, text: String)
    case file(MediaItem)

    var fileName: String {
        switch self {
        case .html(let name, _): SafeFileName.make("\(name).html")
        case .file(let media): SafeFileName.make(media.fileName)
        }
    }

    /// A real file that can be handed to another app.
    @MainActor func export(from store: RachelStore) async throws -> URL {
        switch self {
        case .file(let media): return try await store.media.file(for: media, original: true)
        case .html(_, let text):
            let folder = FileManager.default.temporaryDirectory
                .appendingPathComponent("canvas-\(UUID().uuidString)", isDirectory: true)
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            let url = folder.appendingPathComponent(fileName)
            try Data(text.utf8).write(to: url)
            return url
        }
    }
}

private struct DocumentActions: View {
    let document: StageDocument
    @Environment(RachelStore.self) private var store
    @State private var shareRequest: ShareRequest?

    var body: some View {
        Menu {
            Button("Copy", systemImage: "square.on.square") { run(copy) }
            Button("Save a Copy...", systemImage: "square.and.arrow.down") { run(save) }
            Button("Share...", systemImage: "square.and.arrow.up") {
                run { shareRequest = ShareRequest(url: $0) }
            }
        } label: {
            Label("Copy, save or share", systemImage: "square.and.arrow.up")
        }
        .menuStyle(.button)
        .menuIndicator(.hidden)
        .buttonStyle(.icon)
        .fixedSize()
        .help("Copy, save or share")
        .background { SharingAnchor(request: shareRequest) }
    }

    private func run(_ action: @escaping @MainActor (URL) throws -> Void) {
        Task {
            do {
                try action(try await document.export(from: store))
            } catch {
                store.report(error)
            }
        }
    }

    private func copy(_ url: URL) {
        let board = NSPasteboard.general
        board.clearContents()
        switch document {
        case .html(_, let text): board.setString(text, forType: .string)
        case .file(let media):
            if media.kind == .image, let image = NSImage(contentsOf: url) {
                board.writeObjects([image])
            } else {
                board.writeObjects([url as NSURL])
            }
        }
    }

    private func save(_ url: URL) throws {
        let panel = NSSavePanel()
        panel.nameFieldStringValue = document.fileName
        panel.canCreateDirectories = true
        guard panel.runModal() == .OK, let target = panel.url else { return }
        // The panel has already asked before replacing an existing file.
        if FileManager.default.fileExists(atPath: target.path) {
            _ = try FileManager.default.replaceItemAt(target, withItemAt: duplicate(url))
        } else {
            try FileManager.default.copyItem(at: url, to: target)
        }
    }

    /// Replacing consumes its source, and the source here is the shared cache.
    private func duplicate(_ url: URL) throws -> URL {
        let copy = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.copyItem(at: url, to: copy)
        return copy
    }
}

struct ShareRequest: Equatable {
    let id = UUID()
    let url: URL
}

/// The system share picker needs an AppKit view to point at.
private struct SharingAnchor: NSViewRepresentable {
    let request: ShareRequest?

    @MainActor final class Coordinator { var handled: UUID? }

    func makeCoordinator() -> Coordinator { Coordinator() }
    func makeNSView(context: Context) -> NSView { NSView() }

    func updateNSView(_ view: NSView, context: Context) {
        guard let request, context.coordinator.handled != request.id else { return }
        context.coordinator.handled = request.id
        Task { @MainActor in
            NSSharingServicePicker(items: [request.url])
                .show(relativeTo: view.bounds, of: view, preferredEdge: .minY)
        }
    }
}

// MARK: - Canvas web view

/// Shows untrusted HTML with no network, no storage and no way out except a clicked web link.
struct CanvasWebView: NSViewRepresentable {
    let html: String
    @Environment(\.colorScheme) private var colorScheme

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeNSView(context: Context) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
        let world = WKContentWorld.world(name: "rachel")
        configuration.userContentController.addUserScript(
            WKUserScript(
                source: CanvasDocument.linkScript, injectionTime: .atDocumentStart,
                forMainFrameOnly: true, in: world))
        configuration.userContentController.add(
            context.coordinator, contentWorld: world, name: CanvasDocument.messageHandler)
        let view = WKWebView(frame: .zero, configuration: configuration)
        view.navigationDelegate = context.coordinator
        view.uiDelegate = context.coordinator
        view.allowsMagnification = true
        view.allowsBackForwardNavigationGestures = false
        view.underPageBackgroundColor = NSColor(Theme.canvas)
        // A page without a background of its own shows the app's, not the browser's gray.
        if view.responds(to: Selector(("_setDrawsBackground:"))) {
            view.setValue(false, forKey: "drawsBackground")
        }
        return view
    }

    func updateNSView(_ view: WKWebView, context: Context) {
        let isDark = colorScheme == .dark
        let coordinator = context.coordinator
        if coordinator.html != html {
            coordinator.html = html
            coordinator.isDark = isDark
            view.loadHTMLString(CanvasDocument.build(html, isDark: isDark), baseURL: nil)
        } else if coordinator.isDark != isDark {
            coordinator.isDark = isDark
            view.evaluateJavaScript(
                CanvasDocument.themeScript(isDark: isDark), completionHandler: nil)
        }
    }

    static func dismantleNSView(_ view: WKWebView, coordinator: Coordinator) {
        view.stopLoading()
        view.configuration.userContentController.removeAllScriptMessageHandlers()
    }

    @MainActor
    final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
        var html: String?
        var isDark = false

        func webView(
            _ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction
        ) async -> WKNavigationActionPolicy {
            let url = navigationAction.request.url
            if navigationAction.navigationType == .linkActivated {
                if let link = url.flatMap({ CanvasDocument.externalURL($0.absoluteString) }) {
                    NSWorkspace.shared.open(link)
                    return .cancel
                }
            }
            // Local HTML loads as about:blank, and so do links to a section of the same page.
            // Any other address is the page trying to navigate itself.
            let address = url?.absoluteString ?? ""
            let isLocal = address == "about:blank" || address.hasPrefix("about:blank#")
            return isLocal && navigationAction.targetFrame?.isMainFrame == true ? .allow : .cancel
        }

        func webView(
            _ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
            for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures
        ) -> WKWebView? {
            if navigationAction.navigationType == .linkActivated,
                let link = navigationAction.request.url.flatMap({
                    CanvasDocument.externalURL($0.absoluteString)
                })
            {
                NSWorkspace.shared.open(link)
            }
            return nil
        }

        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
            guard let html else { return }
            webView.loadHTMLString(CanvasDocument.build(html, isDark: isDark), baseURL: nil)
        }

        func userContentController(
            _ userContentController: WKUserContentController, didReceive message: WKScriptMessage
        ) {
            guard let body = message.body as? [String: Any],
                body["type"] as? String == CanvasDocument.openLinkMessage,
                let link = (body["url"] as? String).flatMap(CanvasDocument.externalURL)
            else { return }
            NSWorkspace.shared.open(link)
        }
    }
}
