import AppKit
import RachelCore
import SwiftUI

/// Command K: type, move with the arrow keys, read and edit without leaving the keyboard.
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
        ZStack(alignment: .top) {
            Rectangle().fill(.black.opacity(0.2)).ignoresSafeArea().onTapGesture { close() }
            Group {
                if let opened {
                    MemoryDocumentView(hit: opened) { self.opened = nil }
                } else {
                    search
                }
            }
            .frame(width: 680)
            .background(.regularMaterial, in: .rect(cornerRadius: 14))
            .overlay { RoundedRectangle(cornerRadius: 14).strokeBorder(Color(nsColor: .separatorColor)) }
            .shadow(color: .black.opacity(0.25), radius: 24, y: 10)
            .padding(.top, 60)
            .padding(.bottom, 40)
        }
    }

    private var search: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
                TextField("Search memory", text: $query)
                    .textFieldStyle(.plain)
                    .font(.title3)
                    .focused($isFocused)
                    .onSubmit(openSelection)
                    .onKeyPress(.downArrow) { move(1) }
                    .onKeyPress(.upArrow) { move(-1) }
                    .onExitCommand { close() }
            }
            .padding(16)
            Divider()
            if results.isEmpty {
                Text(message ?? "No results")
                    .foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity, minHeight: 120)
            } else {
                resultList
            }
        }
        .onAppear { isFocused = true }
        .task(id: query) { await search(query) }
    }

    private var resultList: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(spacing: 2) {
                    ForEach(results) { hit in
                        Button { opened = hit } label: {
                            ResultRow(hit: hit, isSelected: hit.id == selection)
                        }
                        .buttonStyle(.plain)
                        .id(hit.id)
                    }
                }
                .padding(8)
            }
            .frame(maxHeight: 420)
            .onChange(of: selection) { _, id in if let id { proxy.scrollTo(id) } }
        }
    }

    private func close() { model.isSearchOpen = false }

    private func openSelection() {
        if let hit = results.first(where: { $0.id == selection }) { opened = hit }
    }

    private func move(_ offset: Int) -> KeyPress.Result {
        guard !results.isEmpty else { return .ignored }
        let current = results.firstIndex { $0.id == selection } ?? 0
        selection = results[max(0, min(results.count - 1, current + offset))].id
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
            message = nil
        } catch {
            if Task.isCancelled { return }
            results = []
            message = store.connection == .online ? error.localizedDescription : "Search needs a connection"
        }
        selection = results.first?.id
    }

    /// With nothing typed, offer the documents themselves.
    private func browse() async throws -> [MemoryHit] {
        try await store.api.memoryItems().map { item in
            MemoryHit(
                title: item.title, source: item.source,
                excerpt: "Updated \(item.updatedAt.relativeTime)", path: item.path)
        }
    }
}

private struct ResultRow: View {
    let hit: MemoryHit
    let isSelected: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack {
                Text(hit.title).font(.body.weight(.medium)).lineLimit(1)
                Spacer()
                Text(hit.source.title).font(.caption).foregroundStyle(.secondary)
            }
            Text(MarkdownBlockParser.plainText(hit.excerpt))
                .font(.callout)
                .foregroundStyle(.secondary)
                .lineLimit(2)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(10)
        .background(
            isSelected ? AnyShapeStyle(Color.accentColor.opacity(0.18)) : AnyShapeStyle(.clear),
            in: .rect(cornerRadius: 8)
        )
        .contentShape(.rect)
        .accessibilityAddTraits(isSelected ? .isSelected : [])
    }
}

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
            Divider()
            if let conflict { conflictBar(conflict) }
            if let error {
                Text(error).font(.callout).foregroundStyle(.red).padding(10)
            }
            content.frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        }
        .frame(maxHeight: 620)
        .task { await load() }
        .confirmationDialog("Discard your changes?", isPresented: $isConfirmingDiscard) {
            Button("Discard Changes", role: .destructive) { onBack() }
        }
    }

    private var header: some View {
        HStack(spacing: 10) {
            Button("Back", systemImage: "chevron.left") { back() }
                .labelStyle(.iconOnly)
                .buttonStyle(.borderless)
                .keyboardShortcut(.cancelAction)
            VStack(alignment: .leading, spacing: 1) {
                Text(hit.title).font(.headline).lineLimit(1)
                Text(subtitle).font(.caption).foregroundStyle(.secondary)
            }
            Spacer()
            if draft != nil {
                Button("Cancel") { discard() }
                Button("Save") { Task { await save() } }
                    .buttonStyle(.borderedProminent)
                    .keyboardShortcut("s")
                    .disabled(!hasChanges || isSaving || conflict != nil)
            } else if let document, document.writable {
                Button("Edit") { draft = document.content }.keyboardShortcut("e")
            }
        }
        .padding(14)
    }

    @ViewBuilder private var content: some View {
        if draft != nil {
            TextEditor(text: Binding(get: { draft ?? "" }, set: { draft = $0 }))
                .font(.body.monospaced())
                .scrollContentBackground(.hidden)
                .padding(10)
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
            RichText(source: text).frame(maxWidth: .infinity, alignment: .leading).padding(18)
        }
    }

    private func conflictBar(_ latest: MemoryDocument) -> some View {
        HStack(spacing: 10) {
            Text("This document changed while you were editing.").font(.callout)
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
        .padding(12)
        .background(.orange.opacity(0.12))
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
