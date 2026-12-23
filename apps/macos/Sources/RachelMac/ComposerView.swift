import AppKit
import RachelCore
import SwiftUI

struct ComposerView: View {
    @Environment(AppModel.self) private var model
    @Environment(RachelStore.self) private var store
    @State private var textHeight: CGFloat = 22

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let target = model.replyTarget { ReplyChip(message: target) }
            if !model.attachments.isEmpty { attachmentRow }
            if model.recorder.isRecording { RecordingBar() } else { inputRow }
        }
        .padding(10)
        .background(Color(nsColor: .controlBackgroundColor), in: .rect(cornerRadius: 16))
        .overlay {
            RoundedRectangle(cornerRadius: 16).strokeBorder(Color(nsColor: .separatorColor))
        }
    }

    private var attachmentRow: some View {
        ScrollView(.horizontal) {
            HStack(spacing: 8) {
                ForEach(model.attachments) { AttachmentChip(attachment: $0) }
            }
        }
        .scrollIndicators(.hidden)
    }

    private var inputRow: some View {
        @Bindable var model = model
        return HStack(alignment: .bottom, spacing: 8) {
            Menu {
                Button("Attach Files...", systemImage: "paperclip") { model.chooseFiles() }
                Button("Capture Screenshot", systemImage: "camera.viewfinder") {
                    Task { await model.captureScreenshot() }
                }
            } label: {
                Image(systemName: "plus.circle").font(.title2)
            }
            .menuStyle(.borderlessButton)
            .menuIndicator(.hidden)
            .fixedSize()
            .accessibilityLabel("Attach")

            ZStack(alignment: .topLeading) {
                if model.draft.isEmpty {
                    Text(store.activeChatRun == nil ? "Message Rachel" : "Add to the current work")
                        .foregroundStyle(.tertiary)
                        .padding(.top, 3)
                        .allowsHitTesting(false)
                }
                ComposerTextField(
                    text: $model.draft, height: $textHeight, focusRequest: model.focusRequest,
                    onSend: { Task { await model.sendDraft() } },
                    onFiles: { model.attach($0) },
                    onImage: { model.attachImage($0, fileExtension: $1) })
                    .frame(height: min(max(textHeight, 22), 220))
            }

            if model.canSend {
                Button("Send", systemImage: "arrow.up.circle.fill") {
                    Task { await model.sendDraft() }
                }
                .foregroundStyle(.tint)
                .help("Send (Return)")
                .composerButton()
            } else {
                Button("Record Voice Message", systemImage: "mic") {
                    Task { await model.startRecording() }
                }
                .help("Record a voice message")
                .composerButton()
            }
        }
    }
}

extension View {
    fileprivate func composerButton() -> some View {
        labelStyle(.iconOnly).buttonStyle(.plain).font(.title2)
    }
}

private struct ReplyChip: View {
    let message: TimelineMessage
    @Environment(AppModel.self) private var model

    var body: some View {
        HStack(spacing: 8) {
            Capsule().fill(.tint).frame(width: 3, height: 28)
            VStack(alignment: .leading, spacing: 1) {
                Text(message.role == .user ? "You" : "Rachel").font(.caption.weight(.semibold))
                Text(MessageSummary.text(message)).font(.caption).foregroundStyle(.secondary).lineLimit(1)
            }
            Spacer()
            Button("Cancel Reply", systemImage: "xmark.circle.fill") { model.replyTarget = nil }
                .labelStyle(.iconOnly)
                .buttonStyle(.plain)
                .foregroundStyle(.secondary)
        }
    }
}

private struct AttachmentChip: View {
    let attachment: OutgoingAttachment
    @Environment(AppModel.self) private var model
    @Environment(RachelStore.self) private var store

    var body: some View {
        HStack(spacing: 8) {
            if attachment.kind == .image {
                LocalImage(url: store.queue.file(for: attachment), maxPixels: 80)
                    .frame(width: 32, height: 32)
                    .clipShape(.rect(cornerRadius: 6))
            } else {
                Image(systemName: attachment.kind.symbol).foregroundStyle(.secondary)
            }
            VStack(alignment: .leading, spacing: 2) {
                Text(attachment.fileName).font(.caption).lineLimit(1).truncationMode(.middle)
                if let progress = store.transferProgress[attachment.id] {
                    ProgressView(value: progress).controlSize(.mini)
                } else {
                    Text(attachment.sizeBytes.fileSize).font(.caption2).foregroundStyle(.secondary)
                }
            }
            .frame(maxWidth: 150, alignment: .leading)
            Button("Remove", systemImage: "xmark.circle.fill") { model.remove(attachment) }
                .labelStyle(.iconOnly)
                .buttonStyle(.plain)
                .foregroundStyle(.secondary)
        }
        .padding(6)
        .background(.quaternary.opacity(0.5), in: .rect(cornerRadius: 10))
    }
}

private struct RecordingBar: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        HStack(spacing: 12) {
            Button("Cancel Recording", systemImage: "trash") { model.recorder.cancel() }
                .keyboardShortcut(.cancelAction)
                .help("Cancel (Escape)")
                .composerButton()
            Circle().fill(.red).frame(width: 8, height: 8)
            Text(model.recorder.elapsed.clock).monospacedDigit()
            HStack(alignment: .center, spacing: 2) {
                ForEach(Array(model.recorder.levels.enumerated()), id: \.offset) { _, level in
                    Capsule().fill(.tint).frame(width: 3, height: 3 + CGFloat(level) * 20)
                }
            }
            .frame(maxWidth: .infinity, minHeight: 24, alignment: .trailing)
            .clipped()
            .accessibilityHidden(true)
            Button("Send Voice Message", systemImage: "arrow.up.circle.fill") {
                Task { await model.sendRecording() }
            }
            .keyboardShortcut(.defaultAction)
            .foregroundStyle(.tint)
            .help("Send (Return)")
            .composerButton()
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
        view.font = .preferredFont(forTextStyle: .body)
        view.textColor = .labelColor
        view.textContainerInset = NSSize(width: 0, height: 3)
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

    var contentHeight: CGFloat {
        guard let layoutManager, let textContainer else { return 22 }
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
