import AppKit
import RachelBrand
import RachelCore
import SwiftUI

struct ChatView: View {
    @Environment(AppModel.self) private var model
    @Environment(RachelStore.self) private var store
    @State private var position = ScrollPosition(edge: .bottom)
    @State private var distance = Distance.atEnd
    /// Where the list starts while someone reads back. At the end it starts at the recent messages.
    @State private var firstShown: TimelineMessage.ID?
    /// Height from the top of the window to the end of the list, known near the top of the list.
    @State private var heightBelow: CGFloat?
    /// The same height while earlier messages are being added above: the reader has to stay there.
    @State private var heldHeightBelow: CGFloat?
    @State private var barHeight: CGFloat = 0

    /// How far the newest message is from what is on screen.
    private enum Distance { case atEnd, near, far }

    private struct Place: Equatable {
        var distance: Distance
        var heightBelow: CGFloat?
    }

    private static let jumpButtonSize: CGFloat = 32
    /// A resize can change the geometry several times in one frame, and SwiftUI then drops the last
    /// change. A list that is still held at its end is at its end, whatever was measured on the way.
    private var isAtBottom: Bool { distance == .atEnd || position.edge == .bottom }

    var body: some View {
        timeline
            // The bar includes the activity pill, so messages always end above both.
            .safeAreaInset(edge: .bottom, spacing: 0) { bottomBar }
            // Not part of the bar: anything drawn outside the bar's own frame gets no clicks.
            .overlay(alignment: .bottom) {
                ZStack {
                    if !isAtBottom {
                        jumpButton.padding(.bottom, barHeight - 2).transition(.opacity)
                    }
                }
                .animation(.easeOut(duration: 0.15), value: isAtBottom)
            }
            .overlay(alignment: .top) { ChatHeader() }
            .background(Theme.canvas)
            .onAppear { model.focusComposer() }
    }

    private var bottomBar: some View {
        VStack(alignment: .leading, spacing: 8) {
            if !store.running.isEmpty { ActivityPill() }
            ComposerView()
        }
        .frame(maxWidth: Theme.readingWidth)
        .padding(.horizontal, 20)
        .padding(.top, 12)
        .padding(.bottom, 16)
        .frame(maxWidth: .infinity)
        .background {
            // Messages are gone before they reach the pill, and the jump button when it is there.
            VStack(spacing: 0) {
                EdgeFade(solid: .bottom).frame(height: isAtBottom ? 14 : 28)
                Theme.canvas
            }
            .padding(.top, isAtBottom ? -8 : -(Self.jumpButtonSize + 34))
            // Only here and on the button: the list itself must change at once, or the reader loses the place.
            .animation(.easeOut(duration: 0.15), value: isAtBottom)
            .allowsHitTesting(false)
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { barHeight = $0 }
        .animation(.snappy(duration: 0.22), value: store.running.isEmpty)
    }

    private var timeline: some View {
        ScrollView {
            // Not a lazy stack: it guesses the height of rows it has not drawn. With long and short messages
            // the guess was so wrong that the chat could come up empty or hang.
            VStack(spacing: 0) {
                let messages = store.messages
                let first = firstIndex(in: messages)
                if first == 0 && store.conversation.hasOlder { olderButton }
                ForEach(Array(messages.enumerated())[first...], id: \.element.id) { index, message in
                    let previous = index > 0 ? messages[index - 1] : nil
                    let next = index + 1 < messages.count ? messages[index + 1] : nil
                    VStack(spacing: 0) {
                        if startsDay(message, after: previous) { DaySeparator(date: message.date) }
                        MessageRow(
                            message: message, joinsPrevious: isGrouped(message, with: previous),
                            joinsNext: next.map { isGrouped($0, with: message) } ?? false)
                    }
                }
                ForEach(store.pendingMessages) { PendingRow(entry: $0) }
            }
            .frame(maxWidth: Theme.readingWidth)
            .padding(.horizontal, 20)
            .padding(.top, Theme.headerHeight + 8)
            .padding(.bottom, 8)
            .frame(maxWidth: .infinity)
            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height in
                guard let below = heldHeightBelow else { return }
                position.scrollTo(y: height - below)
                heldHeightBelow = nil
            }
        }
        .scrollPosition($position)
        .defaultScrollAnchor(.bottom)
        // The end moves with the height of the window, and with the width because lines wrap differently.
        .onGeometryChange(for: CGSize.self) { $0.size } action: { _ in
            if isAtBottom { scrollToEnd() }
        }
        .contentMargins(.top, Theme.headerHeight, for: .scrollIndicators)
        .onScrollGeometryChange(for: Place.self) { geometry in
            let hidden = Self.hiddenHeight(geometry), window = geometry.containerSize.height
            let isNearTop = geometry.contentOffset.y < window
            return Place(
                distance: hidden <= 120 ? .atEnd : hidden < 3 * window ? .near : .far,
                heightBelow: isNearTop ? geometry.contentSize.height - geometry.contentOffset.y : nil)
        } action: { _, place in
            distance = place.distance
            heightBelow = place.heightBelow
            if place.distance == .atEnd {
                if position.edge == .bottom { firstShown = nil }
            } else {
                holdEnd()
                readBack(from: place.heightBelow)
            }
        }
        .onScrollPhaseChange { _, phase, context in
            // Scrolling back by hand holds the end again, just like the button does.
            guard phase == .idle, position.edge != .bottom else { return }
            guard abs(Self.hiddenHeight(context.geometry)) < 1 else { return }
            scrollToEnd()
            firstShown = nil
        }
        .onChange(of: store.messages.last?.id) { followIfNeeded() }
        .onChange(of: store.pendingMessages.last?.id) { _, id in if id != nil { scrollToEnd() } }
        .overlay { if store.messages.isEmpty && store.pendingMessages.isEmpty { emptyState } }
    }

    private func firstIndex(in messages: [TimelineMessage]) -> Int {
        firstShown.flatMap { id in messages.firstIndex { $0.id == id } }
            ?? Self.start(of: messages, before: messages.count)
    }

    /// Goes back far enough to fill more than one tall window. It stops at every fifth message only, so
    /// the start of the list rarely moves when a new message arrives.
    private static func start(of messages: [TimelineMessage], before end: Int) -> Int {
        var size = 0
        return messages.indices.prefix(end).last {
            size += messages[$0].text.utf8.count + 300
            return size > 8_000 && $0.isMultiple(of: 5)
        } ?? 0
    }

    /// Keeps the start of the list in place while someone reads, and adds earlier messages near the top.
    private func readBack(from heightBelow: CGFloat?) {
        guard position.edge != .bottom, heldHeightBelow == nil else { return }
        let messages = store.messages, first = firstIndex(in: messages)
        var start = first
        if let heightBelow, first > 0 {
            start = Self.start(of: messages, before: first)
            heldHeightBelow = heightBelow
        }
        if messages.indices.contains(start) { firstShown = messages[start].id }
    }

    private var olderButton: some View {
        Button(store.isLoadingOlder ? "Loading..." : "Load earlier messages") {
            Task {
                await store.loadOlder()
                readBack(from: heightBelow)
            }
        }
        .buttonStyle(.quiet)
        .disabled(store.isLoadingOlder)
        .padding(.vertical, 8)
    }

    private var jumpButton: some View {
        Button("Newest Messages", systemImage: "arrow.down", action: jumpToEnd)
            .buttonStyle(FloatingButtonStyle(size: Self.jumpButtonSize))
            .help("Go to the newest messages")
    }

    private var emptyState: some View {
        VStack(spacing: 6) {
            Text("Say hello").titleFont(20)
            Text("Messages here and in Telegram are one conversation.")
                .font(Theme.row)
                .foregroundStyle(Theme.secondary)
        }
        .multilineTextAlignment(.center)
        .padding(.horizontal, 32)
    }

    /// The visible rect reaches behind the bottom bar, so its height does not count as read.
    private nonisolated static func hiddenHeight(_ geometry: ScrollGeometry) -> CGFloat {
        geometry.contentSize.height + geometry.contentInsets.bottom - geometry.visibleRect.maxY
    }

    private func followIfNeeded() {
        if isAtBottom || store.messages.last?.role == .user { scrollToEnd() }
    }

    private func scrollToEnd() { position.scrollTo(edge: .bottom) }

    /// Goes back to the end if the list is still held there, once the current layout is done.
    private func holdEnd() {
        guard position.edge == .bottom else { return }
        Task { if position.edge == .bottom { scrollToEnd() } }
    }

    private func jumpToEnd() {
        // A long way back is a cut: animating it would lay out every message on the way.
        withAnimation(distance == .far ? nil : .smooth(duration: 0.3)) { scrollToEnd() }
    }

    private func startsDay(_ message: TimelineMessage, after previous: TimelineMessage?) -> Bool {
        guard let previous else { return true }
        return !Calendar.current.isDate(message.date, inSameDayAs: previous.date)
    }

    private func isGrouped(_ message: TimelineMessage, with previous: TimelineMessage?) -> Bool {
        guard let previous, previous.role == message.role, previous.source == message.source,
            (previous.kind == .progress) == (message.kind == .progress),
            // A failed delivery shows its own line, which ends the group.
            previous.delivery.telegram.state != .failed,
            !startsDay(message, after: previous)
        else { return false }
        return message.createdAt - previous.createdAt < 5 * 60 * 1000
    }
}

private struct ChatHeader: View {
    @Environment(RachelStore.self) private var store
    @Environment(\.windowControlsInset) private var controlsInset

    var body: some View {
        HStack(spacing: 8) {
            HStack(spacing: 7) {
                RibbonMark(size: 18)
                Text("Rachel").titleFont(14)
            }
            if store.connection != .online {
                HStack(spacing: 5) {
                    Circle().fill(Theme.caution).frame(width: 6, height: 6)
                    Text(store.connection == .connecting ? "Connecting" : "Offline")
                        .font(Theme.detail)
                        .foregroundStyle(Theme.secondary)
                }
                .transition(.opacity)
            }
        }
        .animation(.easeOut(duration: 0.2), value: store.connection)
        .padding(.leading, controlsInset)
        .frame(maxWidth: .infinity, alignment: .leading)
        .frame(height: Theme.headerHeight)
        .background(alignment: .top) {
            // Nothing shows behind the title and the window controls.
            VStack(spacing: 0) {
                Theme.canvas.frame(height: 42)
                EdgeFade(solid: .top).frame(height: 30)
            }
            .allowsHitTesting(false)
        }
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
            .font(Typography.text(11.5, .medium))
            .foregroundStyle(Theme.faint)
            .padding(.top, 28)
            .padding(.bottom, 4)
    }

    private var title: String {
        if Calendar.current.isDateInToday(date) { return "Today" }
        if Calendar.current.isDateInYesterday(date) { return "Yesterday" }
        return date.formatted(.dateTime.weekday(.wide).day().month(.wide).year())
    }
}

// MARK: - Messages

private struct MessageRow: View {
    let message: TimelineMessage
    let joinsPrevious: Bool
    let joinsNext: Bool
    @Environment(AppModel.self) private var model
    @Environment(RachelStore.self) private var store
    @State private var isHovering = false

    var body: some View {
        Group {
            if message.kind == .progress { progress } else { bubbles }
        }
        .padding(.top, joinsPrevious ? 3 : 18)
        .contentShape(.rect)
        .onHover { isHovering = $0 }
        .contextMenu { menu }
    }

    /// A milestone from a longer run: present, but quieter than a reply.
    private var progress: some View {
        HStack(alignment: .firstTextBaseline, spacing: 9) {
            Image(systemName: "circle.fill").font(Typography.symbol(4)).foregroundStyle(Theme.faint)
                .alignmentGuide(.firstTextBaseline) { $0[.bottom] + 3 }
            RichText(source: message.text)
        }
        .font(Theme.row)
        .foregroundStyle(Theme.secondary)
        .frame(maxWidth: 600, alignment: .leading)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.leading, 14)
    }

    private var bubbles: some View {
        BubbleStack(isUser: isUser) {
            // Pictures and files stand on their own; a bubble around them would be a box in a box.
            ForEach(standalone) { AttachmentView(media: $0) }
            if hasBubble {
                Bubble(
                    isUser: isUser, joinsPrevious: joinsPrevious || !standalone.isEmpty,
                    joinsNext: joinsNext
                ) {
                    if let original { ReplyQuote(message: original) }
                    ForEach(recordings) { AttachmentView(media: $0) }
                    if !message.text.isEmpty { RichText(source: message.text) }
                }
            }
        } actions: {
            actions
        } footer: {
            if !joinsNext { footer }
        }
    }

    private var isUser: Bool { message.role == .user }
    private var recordings: [MediaItem] { message.attachments.filter(\.isRecording) }
    private var standalone: [MediaItem] { message.attachments.filter { !$0.isRecording } }
    private var hasBubble: Bool { !message.text.isEmpty || !recordings.isEmpty || original != nil }
    private var original: TimelineMessage? {
        message.replyToMessageId.flatMap { id in store.messages.first { $0.id == id } }
    }

    private var actions: some View {
        HStack(spacing: 2) {
            Button("Reply", systemImage: "arrowshape.turn.up.left", action: reply)
                .help("Reply")
            if !message.text.isEmpty { CopyButton(text: message.text, size: 24) }
        }
        .buttonStyle(.icon(size: 24))
        .opacity(isHovering ? 1 : 0)
        .animation(.easeOut(duration: 0.12), value: isHovering)
    }

    private var footer: some View {
        HStack(spacing: 4) {
            if let label = message.sourceLabel {
                Text(label)
                Text(verbatim: "·")
            }
            Text(message.date, format: .dateTime.hour().minute()).font(Typography.mono(10.5))
            if message.delivery.telegram.state == .failed {
                Button {
                    Task { await store.retryTelegramDelivery(message) }
                } label: {
                    Label("Not sent to Telegram", systemImage: "arrow.clockwise")
                        .labelStyle(TightLabelStyle())
                }
                .buttonStyle(.plain)
                .foregroundStyle(Theme.caution)
                .padding(.leading, 4)
                .disabled(message.runId == nil)
                .help(message.delivery.telegram.error ?? "Select to try again")
            }
        }
    }

    private func reply() {
        model.replyTarget = message
        model.focusComposer()
    }

    @ViewBuilder private var menu: some View {
        Button("Reply", systemImage: "arrowshape.turn.up.left", action: reply)
        if !message.text.isEmpty {
            Button("Copy", systemImage: "doc.on.doc") { Clipboard.copy(message.text) }
        }
    }
}

extension MediaItem {
    fileprivate var isRecording: Bool { kind == .voice || kind == .audio }
}

struct TightLabelStyle: LabelStyle {
    func makeBody(configuration: Configuration) -> some View {
        HStack(spacing: 3) {
            configuration.icon.imageScale(.small)
            configuration.title
        }
    }
}

/// A queued message: exactly what was typed, plus what is happening to it.
private struct PendingRow: View {
    let entry: OutboxEntry
    @Environment(RachelStore.self) private var store

    var body: some View {
        if let message = entry.message {
            BubbleStack(isUser: true) {
                ForEach(message.attachments) { PendingAttachment(attachment: $0) }
                if !message.text.isEmpty {
                    Bubble(isUser: true) { RichText(source: message.text) }
                        .opacity(entry.state == .failed ? 1 : 0.65)
                }
            } actions: {
                EmptyView()
            } footer: {
                footer
            }
            .padding(.top, 18)
        }
    }

    @ViewBuilder private var footer: some View {
        if entry.state == .failed {
            HStack(spacing: 10) {
                Label(entry.error ?? "Not sent", systemImage: "exclamationmark.circle.fill")
                    .labelStyle(TightLabelStyle())
                    .foregroundStyle(Theme.negative)
                Button("Try Again") { store.retry(entry) }.foregroundStyle(Theme.accentText)
                Button("Delete") { store.discard(entry) }.foregroundStyle(Theme.secondary)
            }
            .buttonStyle(.plain)
        } else {
            Text(store.connection == .online ? "Sending..." : "Waiting for connection")
        }
    }
}

private struct PendingAttachment: View {
    let attachment: OutgoingAttachment
    @Environment(RachelStore.self) private var store

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if attachment.kind == .image {
                LocalImage(url: store.queue.file(for: attachment), maxPixels: 640)
                    .frame(maxWidth: 260, maxHeight: 200)
                    .clipShape(.rect(cornerRadius: 14))
            } else {
                Label(
                    attachment.kind == .voice
                        ? "Voice message \((attachment.durationSeconds ?? 0).clock)" : attachment.fileName,
                    systemImage: attachment.kind.symbol
                )
                .font(Theme.row)
            }
            if let progress = store.transferProgress[attachment.id] {
                ProgressView(value: progress).controlSize(.small).frame(maxWidth: 260)
            }
        }
        .padding(attachment.kind == .image ? 0 : 12)
        .background(attachment.kind == .image ? .clear : Theme.wash, in: .rect(cornerRadius: 17))
        .opacity(0.75)
    }
}

/// Places one message on its side of the column, with its actions beside it and details below.
private struct BubbleStack<Content: View, Actions: View, Footer: View>: View {
    let isUser: Bool
    @ViewBuilder let content: Content
    @ViewBuilder let actions: Actions
    @ViewBuilder let footer: Footer

    private var side: HorizontalAlignment { isUser ? .trailing : .leading }

    var body: some View {
        VStack(alignment: side, spacing: 5) {
            HStack(alignment: .center, spacing: 6) {
                if isUser { actions.fixedSize() }
                VStack(alignment: side, spacing: 4) { content }
                if !isUser { actions.fixedSize() }
            }
            footer
                .font(Typography.text(11))
                .foregroundStyle(Theme.faint)
                .padding(.horizontal, 14)
        }
        .frame(maxWidth: isUser ? 560 : 704, alignment: isUser ? .trailing : .leading)
        .frame(maxWidth: .infinity, alignment: isUser ? .trailing : .leading)
    }
}

/// Neighbors from the same sender share tighter corners, so a group reads as one thought.
private struct Bubble<Content: View>: View {
    let isUser: Bool
    var joinsPrevious = false
    var joinsNext = false
    @ViewBuilder let content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 10) { content }
            .font(Theme.message)
            .padding(.horizontal, 14)
            .padding(.vertical, 9)
            .background(isUser ? Theme.wash : Theme.bubble, in: shape)
            .overlay { shape.strokeBorder(isUser ? Theme.washLine : Theme.hairline) }
    }

    private var shape: UnevenRoundedRectangle {
        let top: CGFloat = joinsPrevious ? 6 : 18
        let bottom: CGFloat = joinsNext ? 6 : 18
        return UnevenRoundedRectangle(
            topLeadingRadius: isUser ? 18 : top, bottomLeadingRadius: isUser ? 18 : bottom,
            bottomTrailingRadius: isUser ? bottom : 18, topTrailingRadius: isUser ? top : 18,
            style: .continuous)
    }
}

private struct ReplyQuote: View {
    let message: TimelineMessage

    var body: some View {
        HStack(spacing: 8) {
            Capsule().fill(Theme.accent).frame(width: 2.5)
            VStack(alignment: .leading, spacing: 1) {
                Text(message.role == .user ? "You" : "Rachel").font(Typography.text(11.5, .semibold))
                Text(MessageSummary.text(message)).font(Typography.text(12.5)).lineLimit(2)
            }
            .foregroundStyle(Theme.secondary)
        }
        .fixedSize(horizontal: false, vertical: true)
    }
}

// MARK: - Activity

/// One quiet line while Rachel works. It opens into the full list, each with its own Stop.
struct ActivityPill: View {
    @Environment(RachelStore.self) private var store
    @State private var isExpanded = false

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Button {
                withAnimation(.snappy(duration: 0.24)) { isExpanded.toggle() }
            } label: {
                HStack(spacing: 8) {
                    ActivityDot().frame(width: 14)
                    Text(summary).lineLimit(1)
                    if let started = main?.startedAt {
                        ElapsedTime(since: started).foregroundStyle(Theme.faint)
                    }
                    if isExpanded { Spacer(minLength: 0) }
                    Image(systemName: "chevron.up")
                        .font(Typography.symbol(9, .bold))
                        .rotationEffect(.degrees(isExpanded ? 180 : 0))
                        .foregroundStyle(Theme.faint)
                }
                .font(Typography.text(12.5))
                .foregroundStyle(Theme.secondary)
                .padding(.horizontal, 12)
                .frame(height: 30)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityHint("Shows everything that is running")
            if isExpanded {
                VStack(spacing: 0) {
                    ForEach(store.running) { RunningRow(item: $0) }
                }
                .padding([.horizontal, .bottom], 5)
                .transition(.opacity)
            }
        }
        .clipShape(.rect(cornerRadius: 15))
        .background {
            // The shadow belongs to the shape alone: around the pulsing dot it would turn square.
            RoundedRectangle(cornerRadius: 15).fill(Theme.raised)
                .shadow(color: .black.opacity(0.05), radius: 14, y: 5)
        }
        .overlay { RoundedRectangle(cornerRadius: 15).strokeBorder(Theme.outline) }
    }

    private var runs: [RunningItem] { store.activeRuns.isEmpty ? store.running : store.activeRuns }
    private var main: RunningItem? { store.activeChatRun ?? runs.first }

    private var summary: String {
        guard let main else { return "Working" }
        let activity = main.activity.isEmpty ? "Working" : main.activity
        return runs.count > 1 ? "\(activity) and \(runs.count - 1) more" : activity
    }
}

struct StopButton: View {
    let item: RunningItem
    var size: CGFloat = 24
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
        .buttonStyle(RoundButtonStyle(size: size, isProminent: false))
        .disabled(isStopping || item.stopped)
        .opacity(isStopping || item.stopped ? 0.4 : 1)
        .help("Stop")
        .accessibilityLabel("Stop \(item.label)")
    }
}

struct RunningRow: View {
    let item: RunningItem
    @Environment(AppModel.self) private var model

    var body: some View {
        HStack(spacing: 10) {
            Group {
                if item.isRunning {
                    ActivityDot()
                } else {
                    Circle().strokeBorder(Theme.faint, lineWidth: 1).frame(width: 7, height: 7)
                }
            }
            .frame(width: 14)
            if let workerId = item.workerId {
                Button { model.inspectedWorker = workerId } label: { text.contentShape(.rect) }
                    .buttonStyle(.plain)
                    .help("See what this worker is doing")
            } else {
                text
            }
            StopButton(item: item, size: 22)
        }
        .paneRow()
    }

    private var text: some View {
        HStack(spacing: 8) {
            VStack(alignment: .leading, spacing: 1) {
                Text(item.label).font(Theme.rowMedium).lineLimit(1)
                Text(detail).font(Theme.detail).foregroundStyle(Theme.faint).lineLimit(1)
            }
            Spacer(minLength: 4)
            if let started = item.startedAt {
                ElapsedTime(since: started, size: 10.5).foregroundStyle(Theme.faint)
            }
        }
    }

    private var detail: String {
        var parts = [item.isRunning ? item.activity : item.state.capitalized]
        if let turns = item.turns, let maximum = item.maxTurns { parts.append("Turn \(turns) of \(maximum)") }
        return parts.filter { !$0.isEmpty }.joined(separator: " · ")
    }
}
