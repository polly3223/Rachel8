import AppKit
import RachelBrand
import RachelCore
import SwiftUI

/// Command K: type, move with the arrow keys, run a command or read and edit a document, all
/// without leaving the keyboard.
struct MemorySearchView: View {
    @Environment(AppModel.self) private var model
    @Environment(RachelStore.self) private var store
    @State private var query = ""
    @State private var results: [MemoryHit] = []
    @State private var selection: String?
    @State private var opened: MemoryHit?
    @State private var message: String?
    @FocusState private var isFocused: Bool

    var body: some View {
        GeometryReader { geometry in
            ZStack(alignment: .top) {
                Theme.scrim.contentShape(.rect).onTapGesture { close() }
                Group {
                    if let opened {
                        MemoryDocumentView(hit: opened) { self.opened = nil }
                            .frame(height: min(620, geometry.size.height - 96))
                    } else {
                        search(maximumHeight: min(400, geometry.size.height - 220))
                    }
                }
                .frame(width: min(660, geometry.size.width - 40))
                .background {
                    Theme.raised.opacity(0.9)
                        .background { VisualEffect(material: .popover, blending: .withinWindow) }
                }
                .clipShape(.rect(cornerRadius: 16, style: .continuous))
                .floating(cornerRadius: 16, shadow: 0)
                .shadow(color: .black.opacity(0.28), radius: 40, y: 18)
                .padding(.top, opened == nil ? max(48, geometry.size.height * 0.14) : 48)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .ignoresSafeArea()
        .onDisappear { model.focusComposer() }
    }

    private func search(maximumHeight: CGFloat) -> some View {
        VStack(spacing: 0) {
            HintedField(title: "Search", hint: "Search memory or run a command", text: $query)
            .font(Typography.text(18))
            .focused($isFocused)
            .onSubmit(openSelection)
            .onKeyPress(.downArrow) { move(1) }
            .onKeyPress(.upArrow) { move(-1) }
            .onExitCommand { close() }
            .padding(.horizontal, 20)
            .frame(height: 56)
            Hairline()
            resultList(maximumHeight: maximumHeight)
            Hairline()
            footer
        }
        .onAppear { isFocused = true }
        .task(id: query) { await search(query) }
        .onChange(of: query, initial: true) { selection = entries.first?.id }
    }

    private func resultList(maximumHeight: CGFloat) -> some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    if !commands.isEmpty {
                        heading("Commands")
                        ForEach(commands) { row(.command($0)) }
                    }
                    if !results.isEmpty {
                        heading(term.isEmpty ? "Memory" : "Found in memory")
                        ForEach(results) { row(.memory($0)) }
                    } else if let message {
                        Text(message).font(Theme.row).foregroundStyle(Theme.secondary)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 14)
                    }
                }
                .padding(8)
            }
            .frame(height: maximumHeight)
            .onChange(of: selection) { _, id in
                // The first row brings its heading along.
                if id == entries.first?.id {
                    proxy.scrollTo("Commands")
                } else if let id {
                    proxy.scrollTo(id)
                }
            }
        }
    }

    private func heading(_ title: String) -> some View {
        Text(title).font(Theme.sectionTitle).foregroundStyle(Theme.faint)
            .padding(.horizontal, 12)
            .padding(.top, 10)
            .padding(.bottom, 5)
            .id(title)
    }

    private func row(_ entry: PaletteEntry) -> some View {
        Button { run(entry) } label: { PaletteRow(entry: entry, isSelected: entry.id == selection) }
            .buttonStyle(.plain)
            .id(entry.id)
            .onHover { if $0 { hovered(entry.id) } }
    }

    private var footer: some View {
        HStack(spacing: 14) {
            if store.connection != .online { Text("Offline").foregroundStyle(Theme.faint) }
            Spacer()
            KeyHint(keys: ["↑", "↓"], title: "Move")
            KeyHint(keys: ["↩"], title: selectedEntry?.actionTitle ?? "Open")
            KeyHint(keys: ["esc"], title: "Close")
        }
        .font(Typography.text(11.5))
        .padding(.horizontal, 16)
        .frame(height: 38)
    }

    // MARK: Entries

    private var term: String { query.trimmingCharacters(in: .whitespacesAndNewlines) }

    private var commands: [PaletteCommand] {
        let all = PaletteCommand.all(for: model)
        guard !term.isEmpty else { return all.filter { !$0.isHidden } }
        return all.filter { command in
            ([command.title] + command.keywords).contains { $0.localizedStandardContains(term) }
        }
    }

    private var entries: [PaletteEntry] {
        commands.map(PaletteEntry.command) + results.map(PaletteEntry.memory)
    }

    private var selectedEntry: PaletteEntry? { entries.first { $0.id == selection } }

    private func close() { model.isSearchOpen = false }

    private func openSelection() { if let selectedEntry { run(selectedEntry) } }

    private func run(_ entry: PaletteEntry) {
        switch entry {
        case .memory(let hit): opened = hit
        case .command(let command):
            close()
            command.action()
        }
    }

    private func hovered(_ id: String) {
        // Only a pointer that really moves takes over from the arrow keys.
        if NSApp.currentEvent?.type == .mouseMoved { selection = id }
    }

    private func move(_ offset: Int) -> KeyPress.Result {
        let entries = entries
        guard !entries.isEmpty else { return .ignored }
        let current = entries.firstIndex { $0.id == selection } ?? 0
        selection = entries[max(0, min(entries.count - 1, current + offset))].id
        return .handled
    }

    private func search(_ text: String) async {
        let term = text.trimmingCharacters(in: .whitespacesAndNewlines)
        // A new keystroke cancels this wait, so only a pause in typing reaches the server.
        if !term.isEmpty { try? await Task.sleep(for: .milliseconds(180)) }
        if Task.isCancelled { return }
        do {
            let found = term.isEmpty ? try await browse() : try await store.api.searchMemory(term)
            if Task.isCancelled { return }
            var seen: Set<String> = []
            results = found.filter { seen.insert($0.id).inserted }
            message = results.isEmpty ? "Nothing in memory matches" : nil
        } catch {
            if Task.isCancelled { return }
            results = []
            message = store.connection == .online ? error.localizedDescription : "Search needs a connection"
        }
        if selectedEntry == nil { selection = entries.first?.id }
    }

    /// With nothing typed, offer the documents themselves: core memory, then the latest changes.
    private func browse() async throws -> [MemoryHit] {
        try await store.api.memoryItems()
            .sorted { ($0.source == .core ? 1 : 0, $0.updatedAt) > ($1.source == .core ? 1 : 0, $1.updatedAt) }
            .map { item in
                MemoryHit(
                    title: item.title, source: item.source, excerpt: item.updatedAt.relativeTime,
                    path: item.path)
            }
    }
}

// MARK: - Rows

@MainActor
private struct PaletteCommand: Identifiable {
    let title: String
    let symbol: String
    var shortcut: String?
    var keywords: [String] = []
    /// Found by typing, but not worth a line of its own.
    var isHidden = false
    let action: @MainActor () -> Void
    nonisolated var id: String { "command:\(title)" }

    static func all(for model: AppModel) -> [PaletteCommand] {
        var commands = [
            PaletteCommand(
                title: "Open Canvas", symbol: "sidebar.right", shortcut: "⌘1", keywords: ["stage", "file"]
            ) { model.open(.canvas) },
            PaletteCommand(
                title: "Open To-Do", symbol: "checklist", keywords: ["tasks", "todo"]
            ) { model.show(.todo) },
            PaletteCommand(
                title: "Open Control Center", symbol: "switch.2", shortcut: "⌘2",
                keywords: ["running", "workers", "quota", "now"]
            ) { model.show(.now) },
            PaletteCommand(
                title: "Attach Files", symbol: "paperclip", shortcut: "⌘O", keywords: ["upload"]
            ) { model.chooseFiles() },
            PaletteCommand(
                title: "Capture Screenshot", symbol: "camera.viewfinder", shortcut: "⇧⌘S", isHidden: true
            ) { Task { await model.captureScreenshot() } },
            PaletteCommand(
                title: "Record Voice Message", symbol: "mic", keywords: ["audio"], isHidden: true
            ) { Task { await model.startRecording() } },
            PaletteCommand(
                title: "Open Settings", symbol: "gearshape",
                keywords: ["preferences", "devices", "shortcut", "effort", "connectors"], isHidden: true
            ) { model.show(.settings) },
            PaletteCommand(
                title: "Reconnect", symbol: "arrow.clockwise", keywords: ["offline", "server"], isHidden: true
            ) { model.store.reconnect() },
        ]
        // Last on purpose: Return on a freshly opened list must never stop anything.
        if let run = model.store.activeChatRun {
            commands.append(
                PaletteCommand(
                    title: "Stop Current Work", symbol: "stop.circle", keywords: ["cancel"]
                ) { Task { await model.store.stop(run) } })
        }
        return commands
    }
}

@MainActor
private enum PaletteEntry: Identifiable {
    case command(PaletteCommand)
    case memory(MemoryHit)

    nonisolated var id: String {
        switch self {
        case .command(let command): command.id
        case .memory(let hit): hit.id
        }
    }

    var actionTitle: String {
        if case .command = self { return "Run" }
        return "Open"
    }
}

private struct PaletteRow: View {
    let entry: PaletteEntry
    let isSelected: Bool

    var body: some View {
        HStack(spacing: 11) {
            Image(systemName: symbol)
                .font(Typography.symbol(13))
                .foregroundStyle(isSelected ? Theme.accentText : Theme.faint)
                .frame(width: 20)
                .accessibilityHidden(true)
            switch entry {
            case .command(let command):
                Text(command.title).font(Typography.text(13.5))
                Spacer(minLength: 8)
                if let shortcut = command.shortcut { KeyHint(keys: shortcut.map(String.init)) }
            case .memory(let hit):
                Text(hit.title).font(Typography.text(13.5)).lineLimit(1).layoutPriority(1)
                Text(MarkdownBlockParser.plainText(hit.excerpt))
                    .font(Typography.text(12.5))
                    .foregroundStyle(Theme.faint)
                    .lineLimit(1)
                Spacer(minLength: 8)
                Text(hit.source.title).font(Theme.detail).foregroundStyle(Theme.faint).fixedSize()
            }
        }
        .padding(.horizontal, 12)
        .frame(height: 38)
        .background(isSelected ? Theme.wash : .clear, in: .rect(cornerRadius: 9))
        .contentShape(.rect)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(isSelected ? .isSelected : [])
    }

    private var symbol: String {
        switch entry {
        case .command(let command): command.symbol
        case .memory(let hit): hit.source.symbol
        }
    }
}

extension MemorySource {
    fileprivate var symbol: String {
        switch self {
        case .core: "sparkle"
        case .context: "doc.text"
        case .archive: "archivebox"
        case .customer: "person"
        case .daily: "calendar"
        case .canvas: "rectangle.on.rectangle"
        }
    }
}

private struct KeyHint: View {
    let keys: [String]
    var title: String?

    var body: some View {
        HStack(spacing: 3) {
            if let title { Text(title).foregroundStyle(Theme.faint).padding(.trailing, 3) }
            ForEach(keys, id: \.self) { key in
                Text(key)
                    .font(Typography.mono(10.5, .medium))
                    .foregroundStyle(Theme.faint)
                    .padding(.horizontal, 4)
                    .frame(minWidth: 19, minHeight: 19)
                    .background(Theme.fill, in: .rect(cornerRadius: 5))
            }
        }
        .fixedSize()
    }
}

// MARK: - Document

private struct MemoryDocumentView: View {
    let hit: MemoryHit
    let onBack: () -> Void

    @Environment(AppModel.self) private var model
    @Environment(RachelStore.self) private var store
    @State private var document: MemoryDocument?
    @State private var draft: String?
    /// The newer server version, while the user decides what to do about it.
    @State private var conflict: MemoryDocument?
    @State private var error: String?
    @State private var isSaving = false
    @State private var isConfirmingDiscard = false

    var body: some View {
        VStack(spacing: 0) {
            header
            Hairline()
            if let conflict { conflictBar(conflict) }
            if let error {
                Text(error).font(Theme.row).foregroundStyle(Theme.negative).padding(12)
            }
            content.frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        }
        .task { await load() }
        .confirmationDialog("Discard your changes?", isPresented: $isConfirmingDiscard) {
            Button("Discard Changes", role: .destructive) { onBack() }
        }
    }

    private var header: some View {
        HStack(spacing: 10) {
            Button("Back", systemImage: "chevron.left") { back() }
                .buttonStyle(.icon)
                .keyboardShortcut(.cancelAction)
                .help("Back to search (Escape)")
            VStack(alignment: .leading, spacing: 1) {
                Text(hit.title).titleFont(14).lineLimit(1)
                Text(subtitle).font(Theme.detail).foregroundStyle(Theme.faint)
            }
            Spacer()
            if draft != nil {
                Button("Cancel") { discard() }.buttonStyle(.quiet)
                Button("Save") { Task { await save() } }
                    .buttonStyle(.quiet(.prominent))
                    .keyboardShortcut("s")
                    .disabled(!hasChanges || isSaving || conflict != nil)
            } else if let document, document.writable {
                Button("Edit") { draft = document.content }.buttonStyle(.quiet).keyboardShortcut("e")
            }
        }
        .padding(.leading, 12)
        .padding(.trailing, 16)
        .frame(height: 56)
    }

    @ViewBuilder private var content: some View {
        if draft != nil {
            TextEditor(text: Binding(get: { draft ?? "" }, set: { draft = $0 }))
                .font(Typography.mono(12.5))
                .lineSpacing(3)
                .scrollContentBackground(.hidden)
                .padding(.horizontal, 18)
                .padding(.vertical, 14)
        } else if let document {
            if document.path.hasSuffix(".html") {
                CanvasWebView(html: document.content)
            } else {
                reader(document.content)
            }
        } else if hit.path == nil {
            reader(hit.excerpt)
        } else if error == nil {
            ProgressView().controlSize(.small).frame(maxWidth: .infinity, minHeight: 160)
        }
    }

    private func reader(_ text: String) -> some View {
        ScrollView {
            RichText(source: text)
                .font(Theme.message)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(24)
        }
    }

    private func conflictBar(_ latest: MemoryDocument) -> some View {
        HStack(spacing: 10) {
            Text("This document changed while you were editing.").font(Theme.row)
            Spacer()
            Button("Use Latest") {
                document = latest
                draft = nil
                conflict = nil
            }
            Button("Keep Mine") {
                // Saving against the version just fetched makes this an informed overwrite.
                document = latest
                conflict = nil
                Task { await save() }
            }
        }
        .buttonStyle(.quiet)
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .background(Theme.caution.opacity(0.12))
    }

    private var subtitle: String {
        guard let document else { return hit.path == nil ? "Excerpt" : hit.source.title }
        return document.writable ? hit.source.title : "\(hit.source.title) · Read only"
    }

    private var hasChanges: Bool { draft != nil && draft != document?.content }

    private func back() { if hasChanges { isConfirmingDiscard = true } else { onBack() } }

    private func discard() {
        draft = nil
        conflict = nil
        error = nil
    }

    private func load() async {
        guard let path = hit.path else { return }
        do {
            document = try await store.api.memoryDocument(path)
        } catch is CancellationError {
            return
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func save() async {
        guard let document, let text = draft else { return }
        isSaving = true
        defer { isSaving = false }
        do {
            self.document = try await store.api.saveMemoryDocument(
                path: document.path, content: text, expectedEtag: document.etag)
            draft = nil
            error = nil
        } catch let failure as APIError where failure.status == 409 {
            do {
                conflict = try await store.api.memoryDocument(document.path)
            } catch {
                self.error = error.localizedDescription
            }
        } catch {
            self.error = error.localizedDescription
        }
    }
}
