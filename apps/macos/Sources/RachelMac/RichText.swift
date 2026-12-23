import AppKit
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
        value(text, in: inline) { InlineMarkdown.attributed(text) }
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
    /// System colors, so both appearances stay readable.
    fileprivate var color: Color? {
        switch self {
        case .plain: nil
        case .keyword: Color(nsColor: .systemPink)
        case .string: Color(nsColor: .systemRed)
        case .comment: Color(nsColor: .secondaryLabelColor)
        case .number: Color(nsColor: .systemBlue)
        case .type: Color(nsColor: .systemTeal)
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
                .font(level == 1 ? .title2.weight(.semibold) : level == 2 ? .title3.weight(.semibold) : .headline)
                .padding(.top, 4)
                .accessibilityAddTraits(.isHeader)
        case .list(let items): ListBlock(items: items)
        case .quote(let blocks):
            // Type erased: quotes contain blocks, and a view cannot contain its own type.
            AnyView(BlockList(blocks: blocks))
                .foregroundStyle(.secondary)
                .padding(.leading, 12)
                .overlay(alignment: .leading) { Capsule().fill(.quaternary).frame(width: 3) }
        case .code(let language, let text): CodeBlock(language: language, text: text)
        case .math(let text): MathBlock(source: text)
        case .table(let table): TableBlock(table: table)
        case .divider: Divider()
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
    }
}

private struct ListBlock: View {
    let items: [MarkdownListItem]

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    marker(item.marker).foregroundStyle(.secondary).frame(minWidth: 14, alignment: .trailing)
                    InlineText(item.text)
                }
                .padding(.leading, CGFloat(min(item.depth, 6)) * 18)
            }
        }
    }

    @ViewBuilder private func marker(_ marker: MarkdownListItem.Marker) -> some View {
        switch marker {
        case .bullet: Text(verbatim: "•")
        case .number(let number): Text(verbatim: "\(number).").monospacedDigit()
        case .task(let done):
            Image(systemName: done ? "checkmark.square" : "square")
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
                Text(language ?? "Code").font(.caption).foregroundStyle(.secondary)
                Spacer()
                CopyButton(text: text)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 6)
            Divider()
            ScrollView(.horizontal) {
                Text(RichTextCache.code(text, language: language))
                    .font(.callout.monospaced())
                    .textSelection(.enabled)
                    .fixedSize()
                    .padding(12)
            }
        }
        .blockBackground()
    }
}

struct CopyButton: View {
    let text: String
    @State private var isCopied = false

    var body: some View {
        Button(isCopied ? "Copied" : "Copy", systemImage: isCopied ? "checkmark" : "doc.on.doc") {
            Clipboard.copy(text)
            isCopied = true
            Task {
                try? await Task.sleep(for: .seconds(1.5))
                isCopied = false
            }
        }
        .buttonStyle(.plain)
        .font(.caption)
        .foregroundStyle(.secondary)
    }
}

private struct MathBlock: View {
    let source: String

    var body: some View {
        ScrollView(.horizontal) {
            Text(MathText.render(source))
                .font(.system(.title3, design: .serif))
                .textSelection(.enabled)
                .fixedSize()
                .padding(12)
        }
        .blockBackground()
        .contextMenu { Button("Copy LaTeX") { Clipboard.copy(source) } }
    }
}

private struct TableBlock: View {
    let table: MarkdownTable
    private static let maximumColumnWidth: CGFloat = 340

    var body: some View {
        ScrollView(.horizontal) {
            Grid(horizontalSpacing: 20, verticalSpacing: 8) {
                GridRow { cells(table.header).font(.callout.weight(.semibold)) }
                ForEach(Array(table.rows.enumerated()), id: \.offset) { _, row in
                    Divider().gridCellUnsizedAxes(.horizontal)
                    GridRow(alignment: .top) { cells(row).font(.callout) }
                }
            }
            .padding(12)
        }
        .blockBackground()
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

extension View {
    fileprivate func blockBackground() -> some View {
        background(Color(nsColor: .textBackgroundColor), in: .rect(cornerRadius: 10))
            .overlay {
                RoundedRectangle(cornerRadius: 10).strokeBorder(Color(nsColor: .separatorColor))
            }
            .clipShape(.rect(cornerRadius: 10))
    }
}
