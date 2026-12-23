import AppKit
import RachelCore
import SwiftUI

struct ChatView: View {
    @Environment(AppModel.self) private var model
    @Environment(RachelStore.self) private var store
    @State private var position = ScrollPosition(edge: .bottom)
    @State private var isAtBottom = true

    var body: some View {
        VStack(spacing: 0) {
            timeline
            VStack(spacing: 8) {
                if !store.running.isEmpty { ActivityPill() }
                ComposerView()
            }
            .frame(maxWidth: 820)
            .padding(.horizontal, 16)
            .padding(.bottom, 14)
        }
        .onAppear { model.focusComposer() }
    }

    private var timeline: some View {
        ScrollView {
            LazyVStack(spacing: 0) {
                if store.conversation.hasOlder { olderButton }
                let messages = store.messages
                ForEach(Array(messages.enumerated()), id: \.element.id) { index, message in
                    let previous = index > 0 ? messages[index - 1] : nil
                    VStack(spacing: 0) {
                        if startsDay(message, after: previous) { DaySeparator(date: message.date) }
                        MessageRow(message: message, isGrouped: isGrouped(message, with: previous))
                    }
                }
                ForEach(store.pendingMessages) { PendingRow(entry: $0) }
            }
            .scrollTargetLayout()
            .frame(maxWidth: 820)
            .frame(maxWidth: .infinity)
            .padding(16)
        }
        .scrollPosition($position)
        .defaultScrollAnchor(.bottom)
        .onScrollGeometryChange(for: Bool.self) { geometry in
            geometry.contentOffset.y + geometry.containerSize.height
                >= geometry.contentSize.height - 120
        } action: { _, isNear in
            isAtBottom = isNear
        }
        .onChange(of: store.messages.last?.id) { followIfNeeded() }
        .onChange(of: store.pendingMessages.last?.id) { _, id in if id != nil { scrollToEnd() } }
        .overlay { if store.messages.isEmpty && store.pendingMessages.isEmpty { emptyState } }
        .overlay(alignment: .bottomTrailing) { if !isAtBottom { jumpButton } }
    }

    private var olderButton: some View {
        Button(store.isLoadingOlder ? "Loading..." : "Load earlier messages") {
            let anchor = store.messages.first?.id
            Task {
                await store.loadOlder()
                // Keep the reader where they were instead of jumping to the new top.
                if let anchor { position.scrollTo(id: anchor, anchor: .top) }
            }
        }
        .buttonStyle(.link)
        .disabled(store.isLoadingOlder)
        .padding(.bottom, 12)
    }

    private var jumpButton: some View {
        Button("Newest Messages", systemImage: "arrow.down") { withAnimation { scrollToEnd() } }
            .labelStyle(.iconOnly)
            .buttonStyle(.plain)
            .padding(9)
            .background(.regularMaterial, in: .circle)
            .shadow(color: .black.opacity(0.12), radius: 4, y: 1)
            .padding(16)
    }

    private var emptyState: some View {
        ContentUnavailableView(
            "Say hello", systemImage: "bubble.left",
            description: Text("Messages here and in Telegram are one conversation."))
    }

    private func followIfNeeded() {
        if isAtBottom || store.messages.last?.role == .user { scrollToEnd() }
    }

    private func scrollToEnd() { position.scrollTo(edge: .bottom) }

    private func startsDay(_ message: TimelineMessage, after previous: TimelineMessage?) -> Bool {
        guard let previous else { return true }
        return !Calendar.current.isDate(message.date, inSameDayAs: previous.date)
    }

    private func isGrouped(_ message: TimelineMessage, with previous: TimelineMessage?) -> Bool {
        guard let previous, previous.role == message.role, previous.source == message.source else {
            return false
        }
        return message.createdAt - previous.createdAt < 5 * 60 * 1000
    }
}

extension TimelineMessage {
    var date: Date { createdAt.millisecondsDate }

    /// Named only where it adds something: this app and ordinary replies need no label.
    var sourceLabel: String? {
        switch source {
        case .telegram: "Telegram"
        case .scheduled: "Scheduled"
        case .native, .rachel, .system: nil
        }
    }
}

private struct DaySeparator: View {
    let date: Date

    var body: some View {
        Text(title)
            .font(.caption.weight(.medium))
            .foregroundStyle(.secondary)
            .padding(.vertical, 14)
    }

    private var title: String {
        if Calendar.current.isDateInToday(date) { return "Today" }
        if Calendar.current.isDateInYesterday(date) { return "Yesterday" }
        return date.formatted(.dateTime.weekday(.wide).day().month(.wide).year())
    }
}

private struct MessageRow: View {
    let message: TimelineMessage
    let isGrouped: Bool
    @Environment(AppModel.self) private var model
    @Environment(RachelStore.self) private var store

    var body: some View {
        Group {
            if message.kind == .progress {
                progress
            } else {
                Bubble(isUser: message.role == .user) {
                    content
                } footer: {
                    footer
                }
            }
        }
        .padding(.top, isGrouped ? 4 : 14)
        .contextMenu { menu }
    }

    /// A milestone from a longer run: present, but quieter than a reply.
    private var progress: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Image(systemName: "circle.dotted").font(.caption)
            RichText(source: message.text)
        }
        .font(.callout)
        .foregroundStyle(.secondary)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.leading, 4)
    }

    @ViewBuilder private var content: some View {
        if let id = message.replyToMessageId,
            let original = store.messages.first(where: { $0.id == id })
        {
            ReplyQuote(message: original)
        }
        ForEach(message.attachments) { AttachmentView(media: $0) }
        if !message.text.isEmpty { RichText(source: message.text) }
    }

    private var footer: some View {
        HStack(spacing: 6) {
            if let label = message.sourceLabel { Text(label) }
            Text(message.date, format: .dateTime.hour().minute())
            if message.delivery.telegram.state == .failed {
                Button("Not sent to Telegram") { Task { await store.retryTelegramDelivery(message) } }
                    .buttonStyle(.plain)
                    .foregroundStyle(.orange)
                    .disabled(message.runId == nil)
                    .help(message.delivery.telegram.error ?? "Select to try again")
            }
        }
    }

    @ViewBuilder private var menu: some View {
        Button("Reply", systemImage: "arrowshape.turn.up.left") {
            model.replyTarget = message
            model.focusComposer()
        }
        if !message.text.isEmpty {
            Button("Copy", systemImage: "doc.on.doc") { Clipboard.copy(message.text) }
        }
    }
}

/// A queued message: exactly what was typed, plus what is happening to it.
private struct PendingRow: View {
    let entry: OutboxEntry
    @Environment(RachelStore.self) private var store

    var body: some View {
        if let message = entry.message {
            Bubble(isUser: true) {
                ForEach(message.attachments) { attachment in
                    PendingAttachment(attachment: attachment)
                }
                if !message.text.isEmpty { RichText(source: message.text) }
            } footer: {
                if entry.state == .failed {
                    HStack(spacing: 8) {
                        Label(entry.error ?? "Not sent", systemImage: "exclamationmark.circle")
                            .foregroundStyle(.red)
                        Button("Try Again") { store.retry(entry) }.buttonStyle(.link)
                        Button("Delete") { store.discard(entry) }.buttonStyle(.link)
                    }
                } else {
                    Label(
                        store.connection == .online ? "Sending" : "Waiting for connection",
                        systemImage: "clock")
                }
            }
            .opacity(entry.state == .failed ? 1 : 0.75)
            .padding(.top, 14)
        }
    }
}

private struct PendingAttachment: View {
    let attachment: OutgoingAttachment
    @Environment(RachelStore.self) private var store

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if attachment.kind == .image {
                LocalImage(url: store.queue.file(for: attachment), maxPixels: 640)
                    .frame(maxWidth: 260, maxHeight: 200)
                    .clipShape(.rect(cornerRadius: 10))
            } else {
                Label(
                    attachment.kind == .voice
                        ? "Voice message \((attachment.durationSeconds ?? 0).clock)" : attachment.fileName,
                    systemImage: attachment.kind.symbol)
            }
            if let progress = store.transferProgress[attachment.id] {
                ProgressView(value: progress).controlSize(.small).frame(maxWidth: 260)
            }
        }
    }
}

private struct Bubble<Content: View, Footer: View>: View {
    let isUser: Bool
    @ViewBuilder let content: Content
    @ViewBuilder let footer: Footer

    var body: some View {
        HStack(spacing: 0) {
            if isUser { Spacer(minLength: 72) }
            VStack(alignment: isUser ? .trailing : .leading, spacing: 4) {
                VStack(alignment: .leading, spacing: 10) { content }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 10)
                    .background(fill, in: .rect(cornerRadius: 16))
                footer
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .padding(.horizontal, 6)
            }
            if !isUser { Spacer(minLength: 40) }
        }
        .frame(maxWidth: .infinity)
    }

    private var fill: AnyShapeStyle {
        isUser
            ? AnyShapeStyle(Color.accentColor.opacity(0.16))
            : AnyShapeStyle(Color(nsColor: .controlBackgroundColor))
    }
}

private struct ReplyQuote: View {
    let message: TimelineMessage

    var body: some View {
        HStack(spacing: 8) {
            Capsule().fill(.tint).frame(width: 3)
            Text(MessageSummary.text(message)).font(.callout).foregroundStyle(.secondary).lineLimit(2)
        }
        .fixedSize(horizontal: false, vertical: true)
    }
}

/// One quiet line while Rachel works. It opens into the full list, each with its own Stop.
struct ActivityPill: View {
    @Environment(AppModel.self) private var model
    @Environment(RachelStore.self) private var store
    @State private var isExpanded = false

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Button {
                    withAnimation(.snappy(duration: 0.2)) { isExpanded.toggle() }
                } label: {
                    HStack(spacing: 8) {
                        ProgressView().controlSize(.mini)
                        Text(summary).lineLimit(1).foregroundStyle(.secondary)
                        Image(systemName: isExpanded ? "chevron.down" : "chevron.up")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(.tertiary)
                    }
                    .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityHint("Shows everything that is running")
                Spacer(minLength: 0)
                if let run = store.activeChatRun, !isExpanded {
                    StopButton(item: run)
                }
            }
            if isExpanded {
                ForEach(store.running) { item in
                    RunningRow(item: item)
                }
            }
        }
        .font(.callout)
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .background(.quaternary.opacity(0.4), in: .rect(cornerRadius: 14))
    }

    private var summary: String {
        let runs = store.activeRuns.isEmpty ? store.running : store.activeRuns
        guard let main = store.activeChatRun ?? runs.first else { return "Working" }
        let activity = main.activity.isEmpty ? "Working" : main.activity
        return runs.count > 1 ? "\(activity) and \(runs.count - 1) more" : activity
    }
}

struct StopButton: View {
    let item: RunningItem
    @Environment(RachelStore.self) private var store
    @State private var isStopping = false

    var body: some View {
        Button("Stop", systemImage: "stop.fill") {
            isStopping = true
            Task {
                await store.stop(item)
                isStopping = false
            }
        }
        .controlSize(.small)
        .disabled(isStopping || item.stopped)
        .accessibilityLabel("Stop \(item.label)")
    }
}

struct RunningRow: View {
    let item: RunningItem
    @Environment(AppModel.self) private var model

    var body: some View {
        HStack(spacing: 10) {
            Image(systemName: symbol).foregroundStyle(.secondary).frame(width: 18)
            VStack(alignment: .leading, spacing: 2) {
                Text(item.label).lineLimit(1)
                Text(detail).font(.caption).foregroundStyle(.secondary).lineLimit(2)
            }
            Spacer(minLength: 8)
            if let workerId = item.workerId {
                Button("Inspect") { model.inspectedWorker = workerId }.controlSize(.small)
            }
            StopButton(item: item)
        }
    }

    private var symbol: String {
        switch item.kind {
        case .chat: "bubble.left"
        case .task: "calendar"
        case .worker: "hammer"
        }
    }

    private var detail: String {
        var parts = [item.isRunning ? item.activity : item.state.capitalized]
        if let turns = item.turns, let maximum = item.maxTurns { parts.append("Turn \(turns) of \(maximum)") }
        if let started = item.startedAt { parts.append("Started \(started.relativeTime)") }
        return parts.filter { !$0.isEmpty }.joined(separator: " · ")
    }
}
