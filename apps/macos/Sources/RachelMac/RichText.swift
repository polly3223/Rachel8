import AppKit
import RachelBrand
import RachelCore
import SwiftUI

enum Clipboard {
    @MainActor static func copy(_ text: String) {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
    }
}

/// Finished messages never change, so each text is parsed once and reused while scrolling.
@MainActor
private enum RichTextCache {
    private final class Box<Value> {
        let value: Value
        init(_ value: Value) { self.value = value }
    }
    private static let blocks = cache(Box<[MarkdownBlock]>.self)
    private static let inline = cache(Box<AttributedString>.self)
    private static let code = cache(Box<AttributedString>.self)

    private static func cache<Value>(_ type: Box<Value>.Type) -> NSCache<NSString, Box<Value>> {
        let cache = NSCache<NSString, Box<Value>>()
        cache.countLimit = 2_000
        return cache
    }

    private static func value<Value>(
        _ key: String, in cache: NSCache<NSString, Box<Value>>, make: () -> Value
    ) -> Value {
        if let hit = cache.object(forKey: key as NSString) { return hit.value }
        let value = make()
        cache.setObject(Box(value), forKey: key as NSString)
        return value
    }

    static func blocks(_ text: String) -> [MarkdownBlock] {
        value(text, in: blocks) { MarkdownBlockParser.parse(text) }
    }

    static func inline(_ text: String) -> AttributedString {
        value(text, in: inline) {
            var result = InlineMarkdown.attributed(text)
            // Monospaced letters look larger than the text around them, so they are set smaller.
            let code = result.runs.filter { $0.inlinePresentationIntent?.contains(.code) == true }
            for range in code.map(\.range) {
                result[range].font = Theme.code
                result[range].backgroundColor = Theme.fill
            }
            return result
        }
    }

    static func code(_ text: String, language: String?) -> AttributedString {
        value("\(language ?? "")\n\(text)", in: code) {
            CodeHighlighter.tokens(text, language: language).reduce(into: AttributedString()) {
                var part = AttributedString($1.text)
                if let color = $1.kind.color { part.foregroundColor = color }
                $0.append(part)
            }
        }
    }
}

extension CodeToken.Kind {
    fileprivate var color: Color? {
        switch self {
        case .plain: Theme.codeInk
        case .keyword: Theme.codeKeyword
        case .string: Theme.codeString
        case .comment: Theme.faint
        case .number: Theme.codeNumber
        case .type: Theme.codeType
        }
    }
}

struct RichText: View {
    let source: String

    var body: some View { BlockList(blocks: RichTextCache.blocks(source)) }
}

private struct BlockList: View {
    let blocks: [MarkdownBlock]

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(Array(blocks.enumerated()), id: \.offset) { _, block in
                BlockView(block: block)
            }
        }
    }
}

private struct BlockView: View {
    let block: MarkdownBlock

    var body: some View {
        switch block {
        case .paragraph(let text): InlineText(text)
        case .heading(let level, let text):
            InlineText(text)
                .titleFont(level == 1 ? 19 : level == 2 ? 16 : 14)
                .padding(.top, level < 3 ? 6 : 2)
                .accessibilityAddTraits(.isHeader)
        case .list(let items): ListBlock(items: items)
        case .quote(let blocks):
            // Type erased: quotes contain blocks, and a view cannot contain its own type.
            AnyView(BlockList(blocks: blocks))
                .foregroundStyle(Theme.secondary)
                .padding(.leading, 12)
                .overlay(alignment: .leading) { Capsule().fill(Theme.hairline).frame(width: 2.5) }
        case .code(let language, let text): CodeBlock(language: language, text: text)
        case .math(let text): MathBlock(source: text)
        case .table(let table): TableBlock(table: table)
        case .divider: Hairline().padding(.vertical, 4)
        }
    }
}

private struct InlineText: View {
    let source: String
    init(_ source: String) { self.source = source }

    var body: some View {
        Text(RichTextCache.inline(source))
            .textSelection(.enabled)
            .lineSpacing(2)
            .fixedSize(horizontal: false, vertical: true)
            .tint(Theme.accentText)
    }
}

private struct ListBlock: View {
    let items: [MarkdownListItem]

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    marker(item.marker).foregroundStyle(Theme.faint).frame(minWidth: 14, alignment: .trailing)
                    InlineText(item.text)
                }
                .padding(.leading, CGFloat(min(item.depth, 6)) * 18)
            }
        }
    }

    @ViewBuilder private func marker(_ marker: MarkdownListItem.Marker) -> some View {
        switch marker {
        case .bullet:
            Image(systemName: "circle.fill")
                .font(Typography.symbol(4.5))
                .foregroundStyle(Theme.faint)
                .alignmentGuide(.firstTextBaseline) { $0[.bottom] + 3 }
                .accessibilityHidden(true)
        case .number(let number): Text(verbatim: "\(number).").monospacedDigit()
        case .task(let done):
            Image(systemName: done ? "checkmark.circle.fill" : "circle")
                .foregroundStyle(done ? Theme.positive : Theme.faint)
                .accessibilityLabel(done ? "Done" : "Open")
        }
    }
}

private struct CodeBlock: View {
    let language: String?
    let text: String

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text(language ?? "code").font(Typography.mono(10.5)).foregroundStyle(Theme.faint)
                Spacer()
                CopyButton(text: text, size: 22)
            }
            .padding(.leading, 12)
            .padding(.trailing, 5)
            .frame(height: 30)
            if isProse {
                code.frame(maxWidth: .infinity, alignment: .leading)
            } else {
                ScrollView(.horizontal) { code.fixedSize() }
                    .fadesOverflow(Theme.well)
            }
        }
        .background(Theme.well, in: .rect(cornerRadius: 10))
        .clipShape(.rect(cornerRadius: 10))
        .overlay { RoundedRectangle(cornerRadius: 10).strokeBorder(Theme.hairline) }
    }

    private var code: some View {
        Text(RichTextCache.code(text, language: language))
            .font(Theme.code)
            .lineSpacing(3)
            .textSelection(.enabled)
            .padding(.horizontal, 12)
            .padding(.bottom, 12)
    }

    /// Notes and prompts arrive as text blocks with very long lines. Those wrap; code does not.
    private var isProse: Bool {
        guard [nil, "", "text", "txt", "plain", "plaintext", "markdown", "md"].contains(language) else {
            return false
        }
        return text.split(separator: "\n").contains { $0.count > 90 }
    }
}

struct CopyButton: View {
    let text: String
    var size: CGFloat = 24
    @State private var isCopied = false

    var body: some View {
        Button(isCopied ? "Copied" : "Copy", systemImage: isCopied ? "checkmark" : "square.on.square") {
            Clipboard.copy(text)
            isCopied = true
            Task {
                try? await Task.sleep(for: .seconds(1.5))
                isCopied = false
            }
        }
        .buttonStyle(.icon(size: size, isActive: isCopied))
        .contentTransition(.symbolEffect(.replace))
        .help(isCopied ? "Copied" : "Copy")
    }
}

private struct MathBlock: View {
    let source: String

    var body: some View {
        ScrollView(.horizontal) {
            Text(MathText.render(source))
                .font(Typography.math(16))
                .textSelection(.enabled)
                .fixedSize()
                .padding(.vertical, 4)
        }
        .contextMenu { Button("Copy LaTeX") { Clipboard.copy(source) } }
    }
}

private struct TableBlock: View {
    let table: MarkdownTable
    private static let maximumColumnWidth: CGFloat = 300

    var body: some View {
        ScrollView(.horizontal) {
            Grid(horizontalSpacing: 24, verticalSpacing: 8) {
                GridRow {
                    cells(table.header)
                        .font(Typography.text(12, .semibold))
                        .foregroundStyle(Theme.secondary)
                }
                ForEach(Array(table.rows.enumerated()), id: \.offset) { _, row in
                    Hairline().gridCellUnsizedAxes(.horizontal)
                    GridRow(alignment: .top) { cells(row).font(Theme.row) }
                }
            }
            .padding(.vertical, 6)
        }
        .fadesOverflow(Theme.bubble)
        .contextMenu { Button("Copy Table") { Clipboard.copy(tabSeparated) } }
    }

    private func cells(_ values: [String]) -> some View {
        ForEach(Array(values.enumerated()), id: \.offset) { column, value in
            CappedWidth(maximum: Self.maximumColumnWidth) { InlineText(value) }
                .gridColumnAlignment(alignment(column))
        }
    }

    private func alignment(_ column: Int) -> HorizontalAlignment {
        switch table.alignments[column] {
        case .leading: .leading
        case .center: .center
        case .trailing: .trailing
        }
    }

    /// Pastes straight into a spreadsheet.
    private var tabSeparated: String {
        ([table.header] + table.rows).map { $0.joined(separator: "\t") }.joined(separator: "\n")
    }
}

/// Natural width up to a limit, then wrapping. A frame cannot do this inside a horizontal scroll
/// view, because text is offered unlimited width there.
private struct CappedWidth: Layout {
    let maximum: CGFloat

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        guard let view = subviews.first else { return .zero }
        let natural = view.sizeThatFits(.unspecified)
        if natural.width <= maximum { return natural }
        return view.sizeThatFits(ProposedViewSize(width: maximum, height: nil))
    }

    func placeSubviews(
        in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()
    ) {
        subviews.first?.place(
            at: bounds.origin, proposal: ProposedViewSize(width: bounds.width, height: bounds.height))
    }
}

/// Shows that there is more to the side, until the reader has scrolled to it.
private struct OverflowFade: ViewModifier {
    let color: Color
    @State private var hasMore = false

    func body(content: Content) -> some View {
        content
            .scrollIndicators(.automatic)
            .onScrollGeometryChange(for: Bool.self) { geometry in
                geometry.visibleRect.maxX < geometry.contentSize.width - 2
            } action: { _, more in
                hasMore = more
            }
            .overlay(alignment: .trailing) {
                LinearGradient(colors: [color.opacity(0), color], startPoint: .leading, endPoint: .trailing)
                    .frame(width: 16)
                    .opacity(hasMore ? 1 : 0)
                    .allowsHitTesting(false)
            }
    }
}

extension View {
    fileprivate func fadesOverflow(_ color: Color) -> some View { modifier(OverflowFade(color: color)) }
}
