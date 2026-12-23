import RachelCore
import SwiftUI

struct ControlCenterView: View {
    private enum Tab: String, CaseIterable, Identifiable {
        case now = "Now"
        case todo = "To-Do"
        case settings = "Settings"
        var id: String { rawValue }
    }

    @State private var tab = Tab.now

    var body: some View {
        VStack(spacing: 0) {
            Picker("Section", selection: $tab) {
                ForEach(Tab.allCases) { Text($0.rawValue).tag($0) }
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            .padding(.horizontal, 14)
            .frame(height: 44)
            Divider()
            switch tab {
            case .now: NowView()
            case .todo: TodoView()
            case .settings: SettingsView()
            }
        }
        .frame(maxHeight: .infinity, alignment: .top)
    }
}

// MARK: - Running now

private struct NowView: View {
    @Environment(AppModel.self) private var model
    @Environment(RachelStore.self) private var store
    @State private var workers: [WorkerSummary] = []

    var body: some View {
        List {
            Section("Running Now") {
                if store.running.isEmpty { Text("Nothing is running").foregroundStyle(.secondary) }
                ForEach(store.running) { RunningRow(item: $0).padding(.vertical, 4) }
            }
            if !finishedWorkers.isEmpty {
                Section("Workers") {
                    ForEach(finishedWorkers) { worker in
                        HStack {
                            StateLabel(title: worker.name, state: worker.state, date: nil)
                            Spacer()
                            Button("Inspect") { model.inspectedWorker = worker.id }.controlSize(.small)
                        }
                    }
                }
            }
            if let runs = store.hub?.status.recentRuns, !runs.isEmpty {
                Section("Recent") {
                    ForEach(runs) { run in
                        HStack {
                            StateLabel(title: title(run), state: run.state, date: run.createdAt)
                            Spacer()
                            if run.canResume {
                                Button("Resume") { Task { await store.resume(runId: run.id) } }
                                    .controlSize(.small)
                            }
                        }
                    }
                }
            }
        }
        .listStyle(.inset)
        .task(id: store.running.map(\.id)) {
            // Offline keeps the last known list instead of clearing it.
            if let latest = try? await store.api.workers() { workers = latest }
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

private struct StateLabel: View {
    let title: String
    let state: String
    let date: Int?

    var body: some View {
        HStack(spacing: 10) {
            Image(systemName: symbol).foregroundStyle(color).frame(width: 18)
            VStack(alignment: .leading, spacing: 2) {
                Text(title).lineLimit(1)
                Text([state.capitalized, date?.relativeTime].compactMap(\.self).joined(separator: " · "))
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        }
        .padding(.vertical, 2)
    }

    private var symbol: String {
        switch state {
        case "succeeded": "checkmark.circle"
        case "failed": "exclamationmark.circle"
        case "interrupted", "cancelled": "pause.circle"
        default: "circle.dotted"
        }
    }

    private var color: Color {
        switch state {
        case "succeeded": .green
        case "failed": .red
        default: .secondary
        }
    }
}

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
            HStack(alignment: .firstTextBaseline) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(worker?.name ?? "Worker").font(.title3.weight(.semibold))
                    if let worker {
                        Text("\(worker.state.capitalized) · Turn \(worker.turns) of \(worker.maxTurns)")
                            .font(.callout)
                            .foregroundStyle(.secondary)
                    }
                }
                Spacer()
                if let running = store.running.first(where: { $0.workerId == workerId }) {
                    StopButton(item: running)
                }
                Button("Done") { dismiss() }.keyboardShortcut(.cancelAction)
            }
            .padding(16)
            Divider()
            if let worker {
                ScrollView {
                    VStack(alignment: .leading, spacing: 20) {
                        DisclosureGroup("Assignment") {
                            RichText(source: worker.prompt)
                                .padding(.top, 6)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                        ForEach(worker.runs) { run in
                            WorkerRunView(run: run) { media in
                                dismiss()
                                model.open(.file(media))
                            }
                        }
                    }
                    .padding(16)
                }
                Divider()
                followUp(worker)
            } else if let error {
                ContentUnavailableView(
                    "Could not load this worker", systemImage: "exclamationmark.triangle",
                    description: Text(error))
            } else {
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .frame(width: 620, height: 640)
        .task(id: store.running) { await load() }
    }

    private func followUp(_ worker: WorkerDetail) -> some View {
        HStack(spacing: 10) {
            TextField(
                worker.stopped ? "This worker was stopped" : "Send a follow-up", text: $message,
                axis: .vertical
            )
            .lineLimit(1...4)
            .textFieldStyle(.roundedBorder)
            .onSubmit { send() }
            Button("Send") { send() }
                .disabled(isSending || trimmedMessage.isEmpty)
        }
        .disabled(worker.stopped)
        .padding(16)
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

private struct WorkerRunView: View {
    let run: WorkerRun
    let onOpen: (MediaItem) -> Void
    @Environment(RachelStore.self) private var store

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                StateLabel(title: "Run \(run.id)", state: run.state, date: run.createdAt)
                Spacer()
                if run.canResume {
                    Button("Resume") { Task { await store.resume(runId: run.id) } }.controlSize(.small)
                }
            }
            Text(run.instruction).foregroundStyle(.secondary).textSelection(.enabled)
            if run.state == "running" { Label(run.activity, systemImage: "ellipsis") }
            if let checkpoint = run.checkpoint {
                DisclosureGroup("Checkpoint") { RichText(source: checkpoint).padding(.top, 6) }
            }
            if let report = run.report { RichText(source: report) }
            ForEach(run.artifacts, id: \.path) { artifact in
                if let media = artifact.media {
                    Button { onOpen(media) } label: {
                        Label(artifact.name, systemImage: media.kind.symbol)
                    }
                    .buttonStyle(.link)
                } else {
                    Label(artifact.name, systemImage: "doc").foregroundStyle(.secondary)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(14)
        .background(.quaternary.opacity(0.3), in: .rect(cornerRadius: 12))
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
            HStack(spacing: 8) {
                TextField("Add a to-do", text: $newItem)
                    .textFieldStyle(.roundedBorder)
                    .onSubmit(add)
                if todos.sections.count > 1 {
                    Picker("Section", selection: $section) {
                        Text("First section").tag(String?.none)
                        ForEach(todos.sections) { Text($0.title).tag(String?.some($0.title)) }
                    }
                    .labelsHidden()
                    .fixedSize()
                }
            }
            .padding(14)
            List {
                ForEach(todos.sections) { group in
                    if !group.items.isEmpty {
                        Section(group.title) { ForEach(group.items) { TodoRow(item: $0) } }
                    }
                }
                if todos.openCount == 0 { Text("All done").foregroundStyle(.secondary) }
                if !todos.done.isEmpty {
                    Section(isExpanded: $isDoneShown) {
                        ForEach(todos.done) { TodoRow(item: $0) }
                    } header: {
                        Text("Done")
                    }
                }
            }
            .listStyle(.sidebar)
            .scrollContentBackground(.hidden)
            if store.hasPendingTodos && store.connection != .online {
                Label("Changes are saved here and sync when you are online", systemImage: "clock")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .padding(10)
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
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            Button {
                Task { await store.setTodo(item, done: !item.done) }
            } label: {
                Image(systemName: item.done ? "checkmark.circle.fill" : "circle")
                    .foregroundStyle(item.done ? AnyShapeStyle(.tint) : AnyShapeStyle(.secondary))
            }
            .buttonStyle(.plain)
            .accessibilityLabel(item.done ? "Reopen" : "Complete")
            VStack(alignment: .leading, spacing: 4) {
                if let draft {
                    TextField(
                        "To-do", text: Binding(get: { draft }, set: { self.draft = $0 }),
                        axis: .vertical
                    )
                    .textFieldStyle(.plain)
                    .focused($isFocused)
                    .onSubmit(commit)
                    .onExitCommand { self.draft = nil }
                    .onChange(of: isFocused) { _, focused in if !focused { commit() } }
                    .onAppear { isFocused = true }
                } else {
                    Text(InlineMarkdown.attributed(item.text))
                        .strikethrough(item.done)
                        .foregroundStyle(item.done ? .secondary : .primary)
                        .onTapGesture(count: 2) { edit() }
                }
                ForEach(Array(item.subItems.enumerated()), id: \.offset) { _, sub in
                    Label {
                        Text(InlineMarkdown.attributed(sub.text)).strikethrough(sub.done)
                    } icon: {
                        Image(systemName: sub.done ? "checkmark" : "circle").imageScale(.small)
                    }
                    .font(.callout)
                    .foregroundStyle(.secondary)
                }
            }
            Spacer(minLength: 0)
        }
        .padding(.vertical, 3)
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

// MARK: - Settings and health

private struct SettingsView: View {
    @Environment(AppModel.self) private var model
    @Environment(RachelStore.self) private var store
    @State private var devices: [PairedDevice] = []
    @State private var isConfirmingUnpair = false

    var body: some View {
        @Bindable var model = model
        Form {
            if let status = store.hub?.status {
                engine(status)
                quotas(status)
                schedules(status.tasks)
                connectors(status.connectors)
            }
            Section("This Mac") {
                Picker("Quick Ask shortcut", selection: $model.hotKey) {
                    ForEach(HotKeyChoice.allCases) { Text($0.title).tag($0) }
                }
                if model.isHotKeyUnavailable {
                    Text("Another app uses this shortcut. Choose a different one.")
                        .font(.caption)
                        .foregroundStyle(.orange)
                }
                LabeledContent("Server", value: store.serverURL?.host ?? "Not connected")
                Button("Reconnect") { store.reconnect() }
            }
            Section("Paired Devices") {
                ForEach(devices) { device in
                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(device.current ? "\(device.name) (this Mac)" : device.name)
                            Text("Last seen \(device.lastSeenAt.relativeTime)")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                        Spacer()
                        if !device.current {
                            Button("Revoke", role: .destructive) { revoke(device) }.controlSize(.small)
                        }
                    }
                }
                Button("Unpair This Mac", role: .destructive) { isConfirmingUnpair = true }
            }
        }
        .formStyle(.grouped)
        .task { await loadDevices() }
        .confirmationDialog("Unpair this Mac?", isPresented: $isConfirmingUnpair) {
            Button("Unpair", role: .destructive) { Task { await store.unpair() } }
        } message: {
            Text("The local copy of the conversation and anything not sent yet will be removed.")
        }
    }

    private func engine(_ status: HubStatus) -> some View {
        Section("Rachel") {
            LabeledContent("Model", value: status.model)
            Picker(
                "Reasoning effort",
                selection: Binding(
                    get: { ReasoningEffort(rawValue: status.effort) ?? .medium },
                    set: { effort in Task { await store.setEffort(effort) } })
            ) {
                ForEach(ReasoningEffort.allCases) { Text($0.title).tag($0) }
            }
            Toggle(
                "Voice replies",
                isOn: Binding(
                    get: { status.voiceReplies },
                    set: { enabled in Task { await store.setVoiceReplies(enabled) } }))
        }
    }

    @ViewBuilder private func quotas(_ status: HubStatus) -> some View {
        if let groups = status.antigravityQuota?.groups, !groups.isEmpty {
            ForEach(groups) { group in
                Section(group.name) {
                    ForEach(group.buckets) { bucket in
                        QuotaMeter(
                            title: bucket.name, remaining: bucket.remainingPercent / 100,
                            detail: "\(Int(bucket.remainingPercent.rounded()))% left",
                            resetAt: bucket.resetAt)
                    }
                }
            }
        }
        if let voice = status.voice.quota {
            Section("Voice") {
                QuotaMeter(
                    title: "ElevenLabs \(voice.tier.capitalized)",
                    remaining: 1 - voice.percentUsed / 100,
                    detail: "\(voice.remaining.formatted()) of \(voice.limit.formatted()) characters left",
                    resetAt: voice.nextResetAt)
            }
        }
    }

    @ViewBuilder private func schedules(_ tasks: [TaskSummary]) -> some View {
        if !tasks.isEmpty {
            Section("Schedules") {
                ForEach(tasks) { task in
                    LabeledContent {
                        Text(task.nextRun.dateAndTime)
                    } label: {
                        Text(task.name)
                        if let cron = task.cron { Text("\(cron) (\(task.timezone))") }
                    }
                }
            }
        }
    }

    @ViewBuilder private func connectors(_ connectors: [ConnectorSummary]) -> some View {
        if !connectors.isEmpty {
            Section("Connected Apps") {
                ForEach(connectors) { connector in
                    LabeledContent {
                        ConnectorBadge(state: connector.state)
                    } label: {
                        Text(connector.name)
                        Text(connector.detail)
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

private struct ConnectorBadge: View {
    let state: ConnectorState

    var body: some View {
        Text(title)
            .font(.caption.weight(.medium))
            .foregroundStyle(color)
            .padding(.horizontal, 8)
            .padding(.vertical, 3)
            .background(color.opacity(0.14), in: .capsule)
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
        case .connected: .green
        case .pending: .orange
        case .setup, .disabled: .secondary
        }
    }
}

private struct QuotaMeter: View {
    let title: String
    let remaining: Double
    let detail: String
    let resetAt: Int?

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text(title)
                Spacer()
                Text(detail).foregroundStyle(.secondary)
            }
            ProgressView(value: max(0, min(1, remaining)))
                .tint(remaining < 0.1 ? .red : remaining < 0.25 ? .orange : .accentColor)
            if let resetAt {
                Text("Resets \(resetAt.dateAndTime)").font(.caption).foregroundStyle(.secondary)
            }
        }
        .accessibilityElement(children: .combine)
    }
}
