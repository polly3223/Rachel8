import AppKit
import RachelBrand
import RachelCore
import SwiftUI

struct ComposerView: View {
    @Environment(AppModel.self) private var model
    @Environment(RachelStore.self) private var store
    @State private var textHeight = ComposerTextView.minimumHeight

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let target = model.replyTarget { ReplyChip(message: target) }
            if !model.attachments.isEmpty { attachmentRow }
            if model.recorder.isRecording { RecordingBar() } else { inputRow }
        }
        .padding(7)
        .background(Theme.raised, in: .rect(cornerRadius: 21, style: .continuous))
        .floating(cornerRadius: 21)
        .animation(.snappy(duration: 0.2), value: model.replyTarget?.id)
        .animation(.snappy(duration: 0.2), value: model.attachments.map(\.id))
    }

    private var attachmentRow: some View {
        ScrollView(.horizontal) {
            HStack(spacing: 6) {
                ForEach(model.attachments) { AttachmentChip(attachment: $0) }
            }
        }
        .scrollIndicators(.hidden)
        .clipShape(.rect(cornerRadius: 14))
    }

    private var inputRow: some View {
        @Bindable var model = model
        return HStack(alignment: .bottom, spacing: 6) {
            Menu {
                Button("Attach Files...", systemImage: "paperclip") { model.chooseFiles() }
                Button("Capture Screenshot", systemImage: "camera.viewfinder") {
                    Task { await model.captureScreenshot() }
                }
            } label: {
                Label("Attach", systemImage: "plus")
            }
            .menuStyle(.button)
            .menuIndicator(.hidden)
            .buttonStyle(.icon)
            .fixedSize()
            .help("Attach files or a screenshot")

            ZStack(alignment: .topLeading) {
                if model.draft.isEmpty {
                    Text(placeholder)
                        .font(Theme.message)
                        .foregroundStyle(Theme.faint)
                        .frame(height: ComposerTextView.minimumHeight)
                        .allowsHitTesting(false)
                }
                ComposerTextField(
                    text: $model.draft, height: $textHeight, focusRequest: model.focusRequest,
                    onSend: { Task { await model.sendDraft() } },
                    onFiles: { model.attach($0) },
                    onImage: { model.attachImage($0, fileExtension: $1) })
                    .frame(height: min(max(textHeight, ComposerTextView.minimumHeight), 220))
            }

            if !model.canSend {
                Button("Record Voice Message", systemImage: "mic") {
                    Task { await model.startRecording() }
                }
                .buttonStyle(.icon)
                .help("Record a voice message")
            }
            if let run = store.activeChatRun { StopButton(item: run, size: 28) }
            if model.canSend || store.activeChatRun == nil {
                Button("Send", systemImage: "arrow.up") { Task { await model.sendDraft() } }
                    .buttonStyle(RoundButtonStyle(isProminent: model.canSend))
                    .disabled(!model.canSend)
                    .opacity(model.canSend ? 1 : 0.45)
                    .help(store.activeChatRun == nil ? "Send (Return)" : "Add to the current work (Return)")
            }
        }
    }

    private var placeholder: String {
        store.activeChatRun == nil ? "Message Rachel" : "Add to the current work"
    }
}

private struct ReplyChip: View {
    let message: TimelineMessage
    @Environment(AppModel.self) private var model

    var body: some View {
        HStack(spacing: 9) {
            Capsule().fill(Theme.accent).frame(width: 2.5, height: 28)
            VStack(alignment: .leading, spacing: 1) {
                Text(message.role == .user ? "You" : "Rachel").font(Typography.text(11.5, .semibold))
                Text(MessageSummary.text(message)).font(Typography.text(12)).foregroundStyle(Theme.secondary)
                    .lineLimit(1)
            }
            Spacer(minLength: 0)
            Button("Cancel Reply", systemImage: "xmark") { model.replyTarget = nil }
                .buttonStyle(.icon(size: 22))
        }
        .padding(.leading, 9)
        .padding(.trailing, 3)
        .padding(.top, 3)
    }
}

private struct AttachmentChip: View {
    let attachment: OutgoingAttachment
    @Environment(AppModel.self) private var model
    @Environment(RachelStore.self) private var store

    var body: some View {
        HStack(spacing: 9) {
            if attachment.kind == .image {
                LocalImage(url: store.queue.file(for: attachment), maxPixels: 96)
                    .frame(width: 36, height: 36)
                    .clipShape(.rect(cornerRadius: 8))
            } else {
                Image(systemName: attachment.kind.symbol)
                    .foregroundStyle(Theme.accentText)
                    .frame(width: 36, height: 36)
                    .background(Theme.wash, in: .rect(cornerRadius: 8))
            }
            VStack(alignment: .leading, spacing: 2) {
                Text(attachment.fileName).font(Typography.text(12, .medium)).lineLimit(1)
                    .truncationMode(.middle)
                if let progress = store.transferProgress[attachment.id] {
                    ProgressView(value: progress).controlSize(.mini)
                } else {
                    Text(attachment.sizeBytes.fileSize).font(Typography.mono(10.5)).foregroundStyle(Theme.faint)
                }
            }
            .frame(maxWidth: 150, alignment: .leading)
            Button("Remove", systemImage: "xmark") { model.remove(attachment) }
                .buttonStyle(.icon(size: 20))
        }
        .padding(5)
        .padding(.trailing, 2)
        .background(Theme.fill, in: .rect(cornerRadius: 13))
    }
}

private struct RecordingBar: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        HStack(spacing: 10) {
            Button("Cancel Recording", systemImage: "xmark") { model.recorder.cancel() }
                .keyboardShortcut(.cancelAction)
                .buttonStyle(.icon)
                .help("Cancel (Escape)")
            Image(systemName: "circle.fill")
                .font(Typography.symbol(8))
                .foregroundStyle(Theme.negative)
                .symbolEffect(.pulse, options: .repeating)
                .accessibilityHidden(true)
            Text(model.recorder.elapsed.clock).font(Typography.mono(13))
            HStack(alignment: .center, spacing: 2.5) {
                ForEach(Array(model.recorder.levels.enumerated()), id: \.offset) { _, level in
                    Capsule().fill(Theme.waveform).frame(width: 2.5, height: 3 + CGFloat(level) * 20)
                }
            }
            .frame(maxWidth: .infinity, minHeight: 28, alignment: .trailing)
            .clipped()
            .accessibilityHidden(true)
            Button("Send Voice Message", systemImage: "arrow.up") {
                Task { await model.sendRecording() }
            }
            .keyboardShortcut(.defaultAction)
            .buttonStyle(RoundButtonStyle())
            .help("Send (Return)")
        }
    }
}

// MARK: - Text input

/// NSTextView gives exact control over Return, paste and drops, which SwiftUI's field does not.
private struct ComposerTextField: NSViewRepresentable {
    @Binding var text: String
    @Binding var height: CGFloat
    let focusRequest: Int
    let onSend: () -> Void
    let onFiles: ([URL]) -> Void
    let onImage: (Data, String) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeNSView(context: Context) -> NSScrollView {
        let view = ComposerTextView.make()
        view.delegate = context.coordinator
        view.string = text
        let scroll = NSScrollView()
        scroll.drawsBackground = false
        scroll.hasVerticalScroller = true
        scroll.autohidesScrollers = true
        scroll.documentView = view
        return scroll
    }

    func updateNSView(_ scroll: NSScrollView, context: Context) {
        guard let view = scroll.documentView as? ComposerTextView else { return }
        let coordinator = context.coordinator
        coordinator.parent = self
        view.onFiles = onFiles
        view.onImage = onImage
        view.onWidthChange = { [weak coordinator] in coordinator?.measure($0) }
        // Never replace text while an input method is still composing a character.
        if view.string != text && !view.hasMarkedText() {
            view.string = text
            coordinator.measure(view)
        }
        if coordinator.handledFocus != focusRequest {
            coordinator.handledFocus = focusRequest
            Task { @MainActor in view.window?.makeFirstResponder(view) }
        }
    }

    @MainActor
    final class Coordinator: NSObject, NSTextViewDelegate {
        var parent: ComposerTextField
        var handledFocus = -1

        init(_ parent: ComposerTextField) { self.parent = parent }

        func textDidChange(_ notification: Notification) {
            guard let view = notification.object as? ComposerTextView else { return }
            parent.text = view.string
            measure(view)
        }

        /// Deferred, because this can run during a SwiftUI update.
        func measure(_ view: ComposerTextView) {
            let height = view.contentHeight
            Task { @MainActor in
                if self.parent.height != height { self.parent.height = height }
            }
        }

        func textView(_ textView: NSTextView, doCommandBy commandSelector: Selector) -> Bool {
            guard commandSelector == #selector(NSResponder.insertNewline(_:)) else { return false }
            if NSApp.currentEvent?.modifierFlags.contains(.shift) == true {
                textView.insertNewlineIgnoringFieldEditor(nil)
            } else {
                parent.onSend()
            }
            return true
        }
    }
}

private final class ComposerTextView: NSTextView {
    var onFiles: (([URL]) -> Void)?
    var onImage: ((Data, String) -> Void)?
    /// Text wraps differently at another width, and a new field learns its width only here.
    var onWidthChange: ((ComposerTextView) -> Void)?
    /// One line of text, exactly as tall as the buttons beside it.
    static let minimumHeight: CGFloat = 28

    /// A text view does not own the storage it was built with.
    private var ownedStorage: NSTextStorage?

    static func make() -> ComposerTextView {
        let storage = NSTextStorage()
        let layout = NSLayoutManager()
        let container = NSTextContainer(size: NSSize(width: 0, height: CGFloat.greatestFiniteMagnitude))
        container.widthTracksTextView = true
        container.lineFragmentPadding = 0
        storage.addLayoutManager(layout)
        layout.addTextContainer(container)
        let view = ComposerTextView(frame: .zero, textContainer: container)
        view.ownedStorage = storage
        view.isRichText = false
        view.allowsUndo = true
        view.drawsBackground = false
        view.font = Typography.platformText(14).map { $0 as NSFont } ?? .systemFont(ofSize: 14)
        view.textColor = NSColor(Theme.ink)
        view.textContainerInset = NSSize(width: 0, height: 5.5)
        view.insertionPointColor = NSColor(Theme.accent)
        view.isVerticallyResizable = true
        view.isHorizontallyResizable = false
        view.autoresizingMask = [.width]
        view.maxSize = NSSize(
            width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude)
        view.isAutomaticQuoteSubstitutionEnabled = false
        view.isAutomaticDashSubstitutionEnabled = false
        view.setAccessibilityLabel("Message")
        return view
    }

    override func setFrameSize(_ newSize: NSSize) {
        let oldWidth = frame.width
        super.setFrameSize(newSize)
        if frame.width != oldWidth { onWidthChange?(self) }
    }

    var contentHeight: CGFloat {
        guard let layoutManager, let textContainer else { return Self.minimumHeight }
        layoutManager.ensureLayout(for: textContainer)
        return ceil(layoutManager.usedRect(for: textContainer).height + textContainerInset.height * 2)
    }

    /// Listing images here is what enables Paste when the clipboard holds only a screenshot.
    override var readablePasteboardTypes: [NSPasteboard.PasteboardType] {
        super.readablePasteboardTypes + [.fileURL, .png, .tiff]
    }

    /// Dropped files belong to the window, which attaches them instead of typing their paths.
    override var acceptableDragTypes: [NSPasteboard.PasteboardType] { [.string] }

    override func paste(_ sender: Any?) {
        let board = NSPasteboard.general
        let options: [NSPasteboard.ReadingOptionKey: Any] = [.urlReadingFileURLsOnly: true]
        let files = board.readObjects(forClasses: [NSURL.self], options: options) as? [URL] ?? []
        if !files.isEmpty {
            onFiles?(files)
        } else if board.string(forType: .string) == nil, let image = Self.image(on: board) {
            onImage?(image, "png")
        } else {
            pasteAsPlainText(sender)
        }
    }

    private static func image(on board: NSPasteboard) -> Data? {
        if let png = board.data(forType: .png) { return png }
        guard let tiff = board.data(forType: .tiff) else { return nil }
        return NSBitmapImageRep(data: tiff)?.representation(using: .png, properties: [:])
    }
}
