import RachelBrand
import RachelCore
import SwiftUI

struct ControlCenterView: View {
    let isCovering: Bool
    @Environment(AppModel.self) private var model
    @Environment(RachelStore.self) private var store

    var body: some View {
        VStack(spacing: 0) {
            PaneHeader(isCovering: isCovering) {
                HStack(spacing: 2) {
                    ForEach(ControlTab.allCases) { tab in
                        TabButton(
                            title: tab.rawValue, count: count(tab), isSelected: model.controlTab == tab
                        ) { model.controlTab = tab }
                    }
                }
                .padding(.leading, isCovering ? 0 : -6)
                Spacer(minLength: 0)
            }
            switch model.controlTab {
            case .now: NowView()
            case .todo: TodoView()
            case .settings: SettingsView()
            }
        }
        .frame(maxHeight: .infinity, alignment: .top)
        .background {
            // Enough of the desktop comes through to set the pane apart, never enough to compete.
            Theme.pane.opacity(0.94).background { VisualEffect(material: .sidebar) }
        }
    }

    private func count(_ tab: ControlTab) -> Int {
        switch tab {
        case .now: store.running.count
        case .todo: store.todos.openCount
        case .settings: 0
        }
    }
}

private struct TabButton: View {
    let title: String
    let count: Int
    let isSelected: Bool
    let action: () -> Void
    @State private var isHovering = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: 5) {
                Text(title).font(isSelected ? Theme.rowStrong : Theme.rowMedium)
                if count > 0 {
                    Text(count, format: .number)
                        .font(Theme.number)
                        .foregroundStyle(Theme.faint)
                }
            }
            .fixedSize()
            .foregroundStyle(isSelected ? Theme.ink : Theme.secondary)
            .padding(.horizontal, 9)
            .frame(height: 26)
            .background(
                isSelected ? Theme.wash : isHovering ? Theme.hover : .clear,
                in: .rect(cornerRadius: 7)
            )
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .onHover { isHovering = $0 }
        .accessibilityAddTraits(isSelected ? .isSelected : [])
    }
}

/// The shared page of every tab: one scrolling column of sections.
private struct PanePage<Content: View>: View {
    @ViewBuilder let content: Content

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 24) { content }
                .padding(.horizontal, 10)
                .padding(.top, 10)
                .padding(.bottom, 24)
        }
    }
}

// MARK: - Now

private struct NowView: View {
    @Environment(AppModel.self) private var model
    @Environment(RachelStore.self) private var store
    @State private var workers: [WorkerSummary] = []
    @State private var areAllWorkersShown = false

    private static let shortList = 5

    var body: some View {
        PanePage {
            PaneSection(title: "Running now") {
                if store.running.isEmpty {
                    Text("Nothing is running").font(Theme.row).foregroundStyle(Theme.faint)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 5)
                }
                ForEach(store.running) { RunningRow(item: $0) }
            }
            if let status = store.hub?.status {
                quota(status)
                if !status.tasks.isEmpty {
                    PaneSection(title: "Up next") {
                        ForEach(status.tasks.sorted { $0.nextRun < $1.nextRun }) { task in
                            DetailRow(title: task.name, detail: task.nextRun.dueTime)
                                .help(
                                    [task.nextRun.dateAndTime, task.cron].compactMap(\.self)
                                        .joined(separator: " · "))
                        }
                    }
                }
                if !status.recentRuns.isEmpty {
                    PaneSection(title: "Recent") { ForEach(status.recentRuns) { recent($0) } }
                }
            }
            if !finishedWorkers.isEmpty { workerSection }
        }
        .task(id: store.running.map(\.id)) {
            // Offline keeps the last known list instead of clearing it.
            if let latest = try? await store.api.workers() { workers = latest }
        }
    }

    /// Only what limits the current work: the active model first, then the voice.
    private func quota(_ status: HubStatus) -> some View {
        PaneSection(title: "Quota") {
            VStack(alignment: .leading, spacing: 20) {
                let group = status.antigravityQuota?.activeGroup(for: status.model)
                QuotaGroupView(title: group?.shortName ?? "Model") {
                    if let buckets = group?.orderedBuckets, !buckets.isEmpty {
                        ForEach(buckets) { bucket in
                            QuotaMeter(
                                label: bucket.label, remainingPercent: bucket.remainingPercent,
                                resetAt: bucket.resetAt)
                        }
                    } else {
                        unavailable
                    }
                }
                QuotaGroupView(title: "Voice", detail: status.voice.providerName) {
                    if let voice = status.voice.quota {
                        QuotaMeter(
                            label: voice.compactLeft, remainingPercent: voice.remainingPercent,
                            resetAt: voice.nextResetAt
                        )
                        .help("\(voice.remaining.formatted()) of \(voice.limit.formatted()) characters left")
                    } else {
                        unavailable
                    }
                }
            }
            .padding(.horizontal, 10)
            .padding(.top, 5)
        }
    }

    private var unavailable: some View {
        Text("Temporarily unavailable").font(Theme.row).foregroundStyle(Theme.faint)
    }

    private func recent(_ run: RunSummary) -> some View {
        ResultRow(
            title: title(run), state: run.state, date: run.createdAt,
            onResume: run.canResume ? { Task { await store.resume(runId: run.id) } } : nil,
            onOpen: run.workerId.map { id in { model.inspectedWorker = id } })
    }

    private var workerSection: some View {
        PaneSection(title: "Workers") {
            let shown = areAllWorkersShown ? finishedWorkers : Array(finishedWorkers.prefix(Self.shortList))
            LazyVStack(spacing: 0) {
                ForEach(shown) { worker in
                    ResultRow(
                        title: worker.name, state: worker.state, date: worker.heartbeatAt,
                        onOpen: { model.inspectedWorker = worker.id })
                }
            }
        } accessory: {
            if finishedWorkers.count > Self.shortList {
                Button(areAllWorkersShown ? "Show fewer" : "Show all \(finishedWorkers.count)") {
                    areAllWorkersShown.toggle()
                }
                .buttonStyle(.plain)
                .font(Theme.detail)
                .foregroundStyle(Theme.accentText)
            }
        }
    }

    private var finishedWorkers: [WorkerSummary] {
        let active = Set(store.running.compactMap(\.workerId))
        return workers.filter { !active.contains($0.id) }
    }

    private func title(_ run: RunSummary) -> String {
        if let id = run.workerId { return workers.first { $0.id == id }?.name ?? "Worker \(id)" }
        return run.kind == "telegram" ? "Chat #\(run.id)" : run.key
    }
}

/// Something that ended. Success is the normal case and stays silent; anything else says so.
private struct ResultRow: View {
    let title: String
    let state: String
    let date: Int?
    var onResume: (() -> Void)?
    var onOpen: (() -> Void)?

    var body: some View {
        HStack(spacing: 10) {
            if let onOpen {
                Button(action: onOpen) { label.contentShape(.rect) }.buttonStyle(.plain)
            } else {
                label
            }
            if let onResume { Button("Resume", action: onResume).buttonStyle(.quiet) }
        }
        .paneRow(verticalPadding: onResume == nil ? 7 : 4)
    }

    private var label: some View {
        HStack(spacing: 10) {
            StateSymbol(state: state)
            Text(title).font(Theme.row).lineLimit(1).truncationMode(.middle)
            Spacer(minLength: 4)
            Group {
                if state != "succeeded" {
                    Text(state.capitalized)
                } else if let date {
                    Text(date.relativeTime).font(Typography.mono(10.5))
                }
            }
            .font(Theme.detail)
            .foregroundStyle(Theme.faint)
            .fixedSize()
        }
        .help(title)
        .accessibilityElement(children: .combine)
        .accessibilityValue(state.capitalized)
    }
}

private struct StateSymbol: View {
    let state: String

    var body: some View {
        Image(systemName: symbol)
            .font(Typography.symbol(10, .bold))
            .foregroundStyle(color)
            .frame(width: 14)
            .accessibilityHidden(true)
    }

    private var symbol: String {
        switch state {
        case "succeeded": "checkmark"
        case "failed": "exclamationmark"
        case "interrupted", "cancelled": "pause.fill"
        default: "ellipsis"
        }
    }

    private var color: Color {
        switch state {
        case "succeeded": Theme.positive
        case "failed": Theme.negative
        default: Theme.faint
        }
    }
}

private struct DetailRow: View {
    let title: String
    let detail: String

    var body: some View {
        HStack(spacing: 10) {
            Text(title).font(Theme.row).lineLimit(1)
            Spacer(minLength: 4)
            Text(detail).font(Typography.mono(10.5)).foregroundStyle(Theme.faint).lineLimit(1)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .accessibilityElement(children: .combine)
    }
}

extension VoiceStatus {
    fileprivate var providerName: String { provider == "elevenlabs" ? "ElevenLabs" : provider }
}

private struct QuotaGroupView<Content: View>: View {
    let title: String
    var detail = ""
    @ViewBuilder let content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 6) {
                Text(title).font(Theme.rowStrong)
                Text(detail).font(Theme.row).foregroundStyle(Theme.faint)
            }
            .lineLimit(1)
            .accessibilityElement(children: .combine)
            .accessibilityAddTraits(.isHeader)
            content
        }
    }
}

private struct QuotaMeter: View {
    let label: String
    let remainingPercent: Double
    let resetAt: Int?

    var body: some View {
        VStack(alignment: .leading, spacing: 7) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(label).font(Theme.row)
                if let reset = QuotaReset.text(at: resetAt) {
                    Text(reset).font(Typography.mono(10.5)).foregroundStyle(Theme.faint)
                }
                Spacer(minLength: 4)
                Text("\(Int(percent.rounded()))%")
                    .font(Typography.mono(12.5, .medium))
                    .foregroundStyle(textColor)
                    .fixedSize()
                    .accessibilityLabel("\(Int(percent.rounded()))% remaining")
            }
            .lineLimit(1)
            GeometryReader { geometry in
                Capsule().fill(Theme.track)
                Capsule().fill(barColor).frame(width: max(4, geometry.size.width * percent / 100))
            }
            .frame(height: 4)
            .accessibilityHidden(true)
        }
        .accessibilityElement(children: .combine)
    }

    private var percent: Double { min(100, max(0, remainingPercent)) }
    private var level: QuotaLevel { QuotaLevel(remainingPercent: percent) }
    private var barColor: Color {
        switch level {
        case .ok: Theme.accent
        case .low: Theme.cautionFill
        case .critical: Theme.negativeFill
        }
    }
    private var textColor: Color {
        switch level {
        case .ok: Theme.accentText
        case .low: Theme.caution
        case .critical: Theme.negative
        }
    }
}

// MARK: - Worker

struct WorkerInspector: View {
    let workerId: Int
    @Environment(\.dismiss) private var dismiss
    @Environment(AppModel.self) private var model
    @Environment(RachelStore.self) private var store
    @State private var worker: WorkerDetail?
    @State private var error: String?
    @State private var message = ""
    /// Kept until the send succeeds, so pressing Send twice cannot start the work twice.
    @State private var requestId = UUID().uuidString.lowercased()
    @State private var isSending = false

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(worker?.name ?? "Worker").titleFont(16).lineLimit(1)
                    if let worker {
                        Text("\(worker.state.capitalized) · Turn \(worker.turns) of \(worker.maxTurns)")
                            .font(Typography.text(12))
                            .foregroundStyle(Theme.secondary)
                    }
                }
                Spacer()
                if let running = store.running.first(where: { $0.workerId == workerId }) {
                    StopButton(item: running)
                }
                Button("Done") { dismiss() }.keyboardShortcut(.cancelAction).buttonStyle(.quiet)
            }
            .padding(.horizontal, 24)
            .padding(.vertical, 18)
            if let worker {
                ScrollView {
                    VStack(alignment: .leading, spacing: 26) {
                        Disclosure(title: "Assignment") { RichText(source: worker.prompt) }
                        ForEach(worker.runs) { run in
                            WorkerRunView(run: run) { media in
                                dismiss()
                                model.open(.file(media))
                            }
                        }
                    }
                    .font(Theme.row)
                    .padding(.horizontal, 24)
                    .padding(.vertical, 6)
                }
                followUp(worker)
            } else if let error {
                EmptyPane(
                    symbol: "exclamationmark.triangle", title: "Could not load this worker", detail: error)
            } else {
                ProgressView().controlSize(.small).frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .frame(width: 600, height: 620)
        .background(Theme.pane)
        .rachelStyle()
        .task(id: store.running) { await load() }
    }

    private func followUp(_ worker: WorkerDetail) -> some View {
        HStack(alignment: .bottom, spacing: 8) {
            HintedField(
                title: "Follow-up",
                hint: worker.stopped ? "This worker was stopped" : "Send a follow-up",
                text: $message, axis: .vertical
            )
            .font(Theme.message)
            .lineLimit(1...4)
            .padding(.leading, 8)
            .padding(.vertical, 5)
            .onSubmit { send() }
            Button("Send", systemImage: "arrow.up") { send() }
                .buttonStyle(RoundButtonStyle(isProminent: !trimmedMessage.isEmpty))
                .disabled(isSending || trimmedMessage.isEmpty)
        }
        .padding(7)
        .background(Theme.raised, in: .rect(cornerRadius: 21))
        .floating(cornerRadius: 21, shadow: 0.05)
        .disabled(worker.stopped)
        .padding(.horizontal, 20)
        .padding(.vertical, 16)
    }

    private var trimmedMessage: String { message.trimmingCharacters(in: .whitespacesAndNewlines) }

    private func load() async {
        do {
            worker = try await store.api.worker(workerId)
            error = nil
        } catch is CancellationError {
            return
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func send() {
        guard !isSending, !trimmedMessage.isEmpty else { return }
        isSending = true
        Task {
            do {
                try await store.api.messageWorker(
                    workerId, requestId: requestId, message: trimmedMessage)
                message = ""
                requestId = UUID().uuidString.lowercased()
                await load()
            } catch {
                store.report(error)
            }
            isSending = false
        }
    }
}

/// A line that opens in place, without the indentation and chrome of a disclosure group.
private struct Disclosure<Content: View>: View {
    let title: String
    @ViewBuilder let content: Content
    @State private var isOpen = false

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Button {
                withAnimation(.snappy(duration: 0.2)) { isOpen.toggle() }
            } label: {
                HStack(spacing: 5) {
                    Text(title).font(Typography.text(12, .medium))
                    Image(systemName: "chevron.right")
                        .font(Typography.symbol(9, .bold))
                        .rotationEffect(.degrees(isOpen ? 90 : 0))
                }
                .foregroundStyle(Theme.secondary)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityValue(isOpen ? "Open" : "Closed")
            if isOpen { content.frame(maxWidth: .infinity, alignment: .leading) }
        }
    }
}

private struct WorkerRunView: View {
    let run: WorkerRun
    let onOpen: (MediaItem) -> Void
    @Environment(RachelStore.self) private var store

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                if run.state == "running" { ActivityDot() } else { StateSymbol(state: run.state) }
                Text("Run \(run.id)").font(Theme.rowStrong)
                Text("\(run.state.capitalized) · \(run.createdAt.relativeTime)")
                    .font(Typography.text(12))
                    .foregroundStyle(Theme.faint)
                Spacer()
                if run.canResume {
                    Button("Resume") { Task { await store.resume(runId: run.id) } }.buttonStyle(.quiet)
                }
            }
            Text(run.instruction).foregroundStyle(Theme.secondary).lineSpacing(2).textSelection(.enabled)
            if run.state == "running" { Text(run.activity) }
            if let checkpoint = run.checkpoint {
                Disclosure(title: "Checkpoint") { RichText(source: checkpoint) }
            }
            if let report = run.report { RichText(source: report) }
            ForEach(run.artifacts, id: \.path) { artifact in
                if let media = artifact.media {
                    Button { onOpen(media) } label: {
                        Label(artifact.name, systemImage: media.kind.symbol)
                    }
                    .buttonStyle(.quiet)
                } else {
                    Label(artifact.name, systemImage: "doc").foregroundStyle(Theme.secondary)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

// MARK: - To-do

private struct TodoView: View {
    @Environment(RachelStore.self) private var store
    @State private var newItem = ""
    @State private var section: String?
    @State private var isDoneShown = false

    var body: some View {
        let todos = store.todos
        VStack(spacing: 0) {
            addField(todos)
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 20) {
                    ForEach(todos.sections.filter { !$0.items.isEmpty }) { group in
                        PaneSection(title: group.title) {
                            VStack(spacing: 0) { ForEach(group.items) { TodoRow(item: $0) } }
                        }
                    }
                    if todos.openCount == 0 {
                        Text("All done").font(Theme.row).foregroundStyle(Theme.faint).padding(.horizontal, 10)
                    }
                    if !todos.done.isEmpty { doneSection(todos.done) }
                }
                .padding(.horizontal, 10)
                .padding(.top, 14)
                .padding(.bottom, 24)
            }
            if store.hasPendingTodos && store.connection != .online {
                Label("Changes are saved here and sync when you are online", systemImage: "clock")
                    .font(Theme.detail)
                    .foregroundStyle(Theme.secondary)
                    .padding(10)
            }
        }
    }

    private func addField(_ todos: TodoDocument) -> some View {
        HStack(spacing: 9) {
            Image(systemName: "plus").font(Typography.symbol(12, .semibold)).foregroundStyle(Theme.faint)
                .accessibilityHidden(true)
            HintedField(title: "Add a to-do", hint: "Add a to-do", text: $newItem)
            .font(Theme.row)
            .onSubmit(add)
            if todos.sections.count > 1 {
                Menu {
                    ForEach(todos.sections) { group in Button(group.title) { section = group.title } }
                } label: {
                    HStack(spacing: 4) {
                        Text(section ?? todos.sections.first?.title ?? "").lineLimit(1)
                        Image(systemName: "chevron.down").font(Typography.symbol(8, .bold))
                    }
                    .font(Theme.detail)
                    .foregroundStyle(Theme.secondary)
                    .contentShape(.rect)
                }
                .menuStyle(.button)
                .buttonStyle(.plain)
                .menuIndicator(.hidden)
                .fixedSize()
                .help("Add to this section")
            }
        }
        .padding(.horizontal, 11)
        .frame(height: 34)
        .background(Theme.fill, in: .rect(cornerRadius: 9))
        .padding(.horizontal, 10)
        .padding(.top, 4)
    }

    private func doneSection(_ items: [TodoItem]) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Button { isDoneShown.toggle() } label: {
                HStack(spacing: 5) {
                    Text("Done").font(Theme.sectionTitle)
                    Text(items.count, format: .number).font(Theme.number)
                    Image(systemName: "chevron.right")
                        .font(Typography.symbol(8, .bold))
                        .rotationEffect(.degrees(isDoneShown ? 90 : 0))
                }
                .foregroundStyle(Theme.faint)
                .padding(.horizontal, 10)
                .frame(minHeight: 22)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityValue(isDoneShown ? "Open" : "Closed")
            if isDoneShown {
                LazyVStack(spacing: 0) { ForEach(items) { TodoRow(item: $0) } }
            }
        }
    }

    private func add() {
        let text = newItem
        newItem = ""
        Task { await store.addTodo(text, section: section) }
    }
}

private struct TodoRow: View {
    let item: TodoItem
    @Environment(RachelStore.self) private var store
    @State private var draft: String?
    @FocusState private var isFocused: Bool

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 9) {
            Button {
                Task { await store.setTodo(item, done: !item.done) }
            } label: {
                Image(systemName: item.done ? "checkmark.circle.fill" : "circle")
                    .font(Typography.symbol(14))
                    .foregroundStyle(item.done ? Theme.positive : Theme.faint)
                    .contentTransition(.symbolEffect(.replace))
                    .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(item.done ? "Reopen" : "Complete")
            VStack(alignment: .leading, spacing: 5) {
                if let draft {
                    TextField(
                        "To-do", text: Binding(get: { draft }, set: { self.draft = $0 }),
                        axis: .vertical
                    )
                    .textFieldStyle(.plain)
                    .font(Theme.row)
                    .focused($isFocused)
                    .onSubmit(commit)
                    .onExitCommand { self.draft = nil }
                    .onChange(of: isFocused) { _, focused in if !focused { commit() } }
                    .onAppear { isFocused = true }
                } else {
                    Text(InlineMarkdown.attributed(item.text))
                        .font(Theme.row)
                        .lineSpacing(1.5)
                        .strikethrough(item.done, color: Theme.faint)
                        .foregroundStyle(item.done ? Theme.faint : Theme.ink)
                        .onTapGesture(count: 2) { edit() }
                }
                ForEach(Array(item.subItems.enumerated()), id: \.offset) { _, sub in
                    HStack(alignment: .firstTextBaseline, spacing: 7) {
                        Image(systemName: sub.done ? "checkmark" : "circle")
                            .font(Typography.symbol(8, .semibold))
                            .frame(width: 10)
                            .accessibilityLabel(sub.done ? "Done" : "Open")
                        Text(InlineMarkdown.attributed(sub.text)).strikethrough(sub.done)
                    }
                    .font(Typography.text(12))
                    .foregroundStyle(sub.done ? Theme.faint : Theme.secondary)
                }
            }
            Spacer(minLength: 0)
        }
        .paneRow(isHighlighted: draft != nil, verticalPadding: 6)
        .contextMenu {
            Button("Edit", systemImage: "pencil") { edit() }
            Button("Delete", systemImage: "trash", role: .destructive) {
                Task { await store.deleteTodo(item) }
            }
        }
    }

    private func edit() { draft = item.text }

    /// Return and losing focus both end here; the second call finds nothing left to save.
    private func commit() {
        guard let text = draft else { return }
        draft = nil
        Task { await store.editTodo(item, text: text) }
    }
}

// MARK: - Settings

private struct SettingsView: View {
    @Environment(AppModel.self) private var model
    @Environment(RachelStore.self) private var store
    @State private var devices: [PairedDevice] = []
    @State private var isConfirmingUnpair = false

    var body: some View {
        @Bindable var model = model
        PanePage {
            if let status = store.hub?.status {
                engine(status)
                connectors(status.connectors)
            }
            PaneSection(title: "This Mac") {
                SettingRow("Quick Ask shortcut") {
                    ChoiceMenu(
                        selection: $model.hotKey, options: HotKeyChoice.allCases, title: \.title,
                        label: "Quick Ask shortcut")
                }
                if model.isHotKeyUnavailable {
                    Text("Another app uses this shortcut. Choose a different one.")
                        .font(Theme.detail)
                        .foregroundStyle(Theme.caution)
                        .padding(.horizontal, 10)
                }
                SettingRow("Server", detail: store.serverURL?.host ?? "Not connected") {
                    Button("Reconnect") { store.reconnect() }.buttonStyle(.quiet)
                }
            }
            PaneSection(title: "Paired devices") {
                ForEach(devices) { device in
                    SettingRow(
                        device.name,
                        detail: device.current ? "This Mac" : "Last seen \(device.lastSeenAt.relativeTime)"
                    ) {
                        if device.current {
                            Button("Unpair...") { isConfirmingUnpair = true }.buttonStyle(.quiet(.destructive))
                        } else {
                            Button("Revoke") { revoke(device) }.buttonStyle(.quiet(.destructive))
                        }
                    }
                }
                // The list needs a connection; leaving this server must not.
                if !devices.contains(where: \.current) {
                    SettingRow(store.deviceName.isEmpty ? "This Mac" : store.deviceName) {
                        Button("Unpair...") { isConfirmingUnpair = true }.buttonStyle(.quiet(.destructive))
                    }
                }
            }
        }
        .task { await loadDevices() }
        .confirmationDialog("Unpair this Mac?", isPresented: $isConfirmingUnpair) {
            Button("Unpair", role: .destructive) { Task { await store.unpair() } }
        } message: {
            Text("The local copy of the conversation and anything not sent yet will be removed.")
        }
    }

    private func engine(_ status: HubStatus) -> some View {
        PaneSection(title: "Rachel") {
            SettingRow("Model") {
                Text(status.model).font(Theme.number).foregroundStyle(Theme.faint).lineLimit(1)
                    .truncationMode(.middle)
                    .textSelection(.enabled)
            }
            SettingRow("Reasoning effort") {
                ChoiceMenu(
                    selection: Binding(
                        get: { ReasoningEffort(rawValue: status.effort) ?? .medium },
                        set: { effort in Task { await store.setEffort(effort) } }),
                    options: ReasoningEffort.allCases, title: \.title, label: "Reasoning effort")
            }
            SettingRow("Voice replies") {
                Toggle(
                    "Voice replies",
                    isOn: Binding(
                        get: { status.voiceReplies },
                        set: { enabled in Task { await store.setVoiceReplies(enabled) } })
                )
                .labelsHidden()
                .toggleStyle(.switch)
                .controlSize(.mini)
            }
        }
    }

    @ViewBuilder private func connectors(_ connectors: [ConnectorSummary]) -> some View {
        if !connectors.isEmpty {
            PaneSection(title: "Connected apps") {
                ForEach(connectors) { connector in
                    SettingRow(connector.name.capitalized, detail: connector.detail) {
                        ConnectorStateLabel(state: connector.state)
                    }
                }
            }
        }
    }

    private func loadDevices() async {
        if let latest = try? await store.api.devices() { devices = latest }
    }

    private func revoke(_ device: PairedDevice) {
        Task {
            do {
                try await store.api.revokeDevice(device.id)
            } catch {
                store.report(error)
            }
            await loadDevices()
        }
    }
}

private struct SettingRow<Control: View>: View {
    let title: String
    let detail: String?
    let control: Control

    init(_ title: String, detail: String? = nil, @ViewBuilder control: () -> Control) {
        self.title = title
        self.detail = detail
        self.control = control()
    }

    var body: some View {
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 1) {
                Text(title).font(Theme.row).lineLimit(1)
                if let detail {
                    Text(detail).font(Theme.detail).foregroundStyle(Theme.faint).lineLimit(1)
                        .truncationMode(.middle)
                }
            }
            Spacer(minLength: 8)
            control
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 4)
        .frame(minHeight: 32)
    }
}

/// A pop-up choice that reads as plain text until it is used.
private struct ChoiceMenu<Option: Identifiable & Hashable>: View {
    @Binding var selection: Option
    let options: [Option]
    let title: (Option) -> String
    let label: String

    var body: some View {
        Menu {
            Picker(label, selection: $selection) {
                ForEach(options) { Text(title($0)).tag($0) }
            }
            .pickerStyle(.inline)
            .labelsHidden()
        } label: {
            HStack(spacing: 5) {
                Text(title(selection))
                Image(systemName: "chevron.up.chevron.down").font(Typography.symbol(8, .bold))
                    .foregroundStyle(Theme.faint)
            }
        }
        .menuStyle(.button)
        .menuIndicator(.hidden)
        .buttonStyle(.quiet)
        .fixedSize()
        .accessibilityLabel(label)
        .accessibilityValue(title(selection))
    }
}

private struct ConnectorStateLabel: View {
    let state: ConnectorState

    var body: some View {
        HStack(spacing: 6) {
            Circle().fill(color).frame(width: 6, height: 6)
            Text(title).font(Typography.text(12)).foregroundStyle(Theme.secondary)
        }
        .fixedSize()
    }

    private var title: String {
        switch state {
        case .connected: "Connected"
        case .pending: "Pending"
        case .setup: "Not set up"
        case .disabled: "Off"
        }
    }

    private var color: Color {
        switch state {
        case .connected: Theme.positive
        case .pending: Theme.caution
        case .setup, .disabled: Theme.track
        }
    }
}
