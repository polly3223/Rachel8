import Foundation

public enum TableAlignment: Hashable, Sendable { case leading, center, trailing }

public struct MarkdownTable: Hashable, Sendable {
    public let header: [String]
    public let alignments: [TableAlignment]
    public let rows: [[String]]
}

public struct MarkdownListItem: Hashable, Sendable {
    public enum Marker: Hashable, Sendable {
        case bullet
        case number(Int)
        case task(done: Bool)
    }
    public let marker: Marker
    public let depth: Int
    public let text: String
}

public enum MarkdownBlock: Hashable, Sendable {
    case paragraph(String)
    case heading(level: Int, text: String)
    case list([MarkdownListItem])
    case quote([MarkdownBlock])
    case code(language: String?, text: String)
    case math(String)
    case table(MarkdownTable)
    case divider
}

/// Splits Markdown into blocks a native view can lay out. Inline styling stays in the text and is
/// handled by the platform. The parser accepts anything: unknown syntax is simply a paragraph.
public struct MarkdownBlockParser {
    private static let maximumQuoteDepth = 6

    private let lines: [String]
    private let depth: Int
    private var index = 0
    private var blocks: [MarkdownBlock] = []
    private var paragraph: [String] = []

    public static func parse(_ text: String) -> [MarkdownBlock] {
        let normalized = text.replacingOccurrences(of: "\r\n", with: "\n")
        return parse(lines: normalized.components(separatedBy: "\n"), depth: 0)
    }

    private static func parse(lines: [String], depth: Int) -> [MarkdownBlock] {
        var parser = MarkdownBlockParser(lines: lines, depth: depth)
        return parser.run()
    }

    private init(lines: [String], depth: Int) {
        self.lines = lines
        self.depth = depth
    }

    private mutating func run() -> [MarkdownBlock] {
        while index < lines.count {
            let line = lines[index]
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if trimmed.isEmpty {
                flush()
                index += 1
            } else if !(parseCode(line) || parseMath(trimmed) || parseHeading(trimmed)
                || parseDivider(trimmed) || parseQuote(trimmed) || parseTable() || parseList())
            {
                paragraph.append(line)
                index += 1
            }
        }
        flush()
        return blocks
    }

    private mutating func flush() {
        guard !paragraph.isEmpty else { return }
        blocks.append(.paragraph(paragraph.joined(separator: "\n")))
        paragraph.removeAll()
    }

    private mutating func append(_ block: MarkdownBlock) {
        flush()
        blocks.append(block)
    }

    // MARK: Code and math

    private mutating func parseCode(_ line: String) -> Bool {
        let indent = line.prefix { $0 == " " }.count
        let body = line.dropFirst(indent)
        guard let mark = body.first, mark == "`" || mark == "~" else { return false }
        let fence = body.prefix { $0 == mark }.count
        guard fence >= 3 else { return false }
        let info = body.dropFirst(fence).trimmingCharacters(in: .whitespaces)
        if mark == "`" && info.contains("`") { return false }
        index += 1
        var code: [String] = []
        while index < lines.count {
            let candidate = lines[index].trimmingCharacters(in: .whitespaces)
            index += 1
            if candidate.count >= fence && candidate.allSatisfy({ $0 == mark }) { break }
            let current = lines[index - 1]
            let removable = min(indent, current.prefix { $0 == " " }.count)
            code.append(String(current.dropFirst(removable)))
        }
        let language = info.split(separator: " ").first.map { $0.lowercased() }
        append(
            language == "math" || language == "latex-math"
                ? .math(code.joined(separator: "\n"))
                : .code(language: language, text: code.joined(separator: "\n")))
        return true
    }

    private mutating func parseMath(_ trimmed: String) -> Bool {
        for (open, close) in [("$$", "$$"), (#"\["#, #"\]"#)] where trimmed.hasPrefix(open) {
            let rest = String(trimmed.dropFirst(open.count))
            if rest.hasSuffix(close), rest.count > close.count {
                append(.math(rest.dropLast(close.count).trimmingCharacters(in: .whitespaces)))
                index += 1
                return true
            }
            if rest.contains(close) { return false }
            let end = lines[(index + 1)...].firstIndex {
                $0.trimmingCharacters(in: .whitespaces).hasSuffix(close)
            }
            guard let end else { return false }
            let last = lines[end].trimmingCharacters(in: .whitespaces).dropLast(close.count)
            let body = [rest] + lines[(index + 1)..<end] + [String(last)]
            append(
                .math(
                    body.map { $0.trimmingCharacters(in: .whitespaces) }
                        .filter { !$0.isEmpty }.joined(separator: "\n")))
            index = end + 1
            return true
        }
        return false
    }

    // MARK: Headings, dividers, quotes

    private mutating func parseHeading(_ trimmed: String) -> Bool {
        let level = trimmed.prefix { $0 == "#" }.count
        guard (1...6).contains(level) else { return false }
        let rest = trimmed.dropFirst(level)
        guard rest.first == " " || rest.first == "\t" else { return false }
        var text = rest.trimmingCharacters(in: .whitespaces)
        if let closing = text.range(of: #"\s+#+$"#, options: .regularExpression) {
            text.removeSubrange(closing)
        }
        append(.heading(level: level, text: text))
        index += 1
        return true
    }

    private mutating func parseDivider(_ trimmed: String) -> Bool {
        let marks = trimmed.filter { $0 != " " }
        guard marks.count >= 3, let mark = marks.first, "-*_".contains(mark),
            marks.allSatisfy({ $0 == mark })
        else { return false }
        append(.divider)
        index += 1
        return true
    }

    private mutating func parseQuote(_ trimmed: String) -> Bool {
        guard trimmed.hasPrefix(">"), depth < Self.maximumQuoteDepth else { return false }
        var inner: [String] = []
        while index < lines.count {
            let line = lines[index].trimmingCharacters(in: .whitespaces)
            guard line.hasPrefix(">") else { break }
            let content = line.dropFirst()
            inner.append(String(content.first == " " ? content.dropFirst() : content))
            index += 1
        }
        append(.quote(Self.parse(lines: inner, depth: depth + 1)))
        return true
    }

    // MARK: Tables

    private mutating func parseTable() -> Bool {
        guard lines[index].contains("|"), index + 1 < lines.count,
            let alignments = Self.alignments(lines[index + 1])
        else { return false }
        let header = Self.cells(lines[index])
        guard header.count == alignments.count else { return false }
        index += 2
        var rows: [[String]] = []
        while index < lines.count, lines[index].contains("|") {
            let cells = Self.cells(lines[index])
            let padding = Array(repeating: "", count: max(0, header.count - cells.count))
            rows.append(Array((cells + padding).prefix(header.count)))
            index += 1
        }
        append(.table(MarkdownTable(header: header, alignments: alignments, rows: rows)))
        return true
    }

    private static func alignments(_ line: String) -> [TableAlignment]? {
        guard line.contains("|"), line.contains("-") else { return nil }
        var result: [TableAlignment] = []
        for cell in cells(line) {
            let dashes = cell.trimmingCharacters(in: CharacterSet(charactersIn: ":"))
            guard !dashes.isEmpty, dashes.allSatisfy({ $0 == "-" }) else { return nil }
            switch (cell.hasPrefix(":"), cell.hasSuffix(":")) {
            case (true, true): result.append(.center)
            case (false, true): result.append(.trailing)
            default: result.append(.leading)
            }
        }
        return result.isEmpty ? nil : result
    }

    /// Splits a row on pipes, except escaped ones and those inside code spans.
    static func cells(_ line: String) -> [String] {
        var row = Substring(line.trimmingCharacters(in: .whitespaces))
        if row.first == "|" { row = row.dropFirst() }
        var cells: [String] = []
        var current = ""
        var isEscaped = false
        var isCode = false
        for character in row {
            if isEscaped {
                current += character == "|" ? "|" : "\\\(character)"
                isEscaped = false
            } else if character == "\\" {
                isEscaped = true
            } else if character == "|" && !isCode {
                cells.append(current)
                current = ""
            } else {
                if character == "`" { isCode.toggle() }
                current.append(character)
            }
        }
        if isEscaped { current.append("\\") }
        if !current.trimmingCharacters(in: .whitespaces).isEmpty { cells.append(current) }
        return cells.map { $0.trimmingCharacters(in: .whitespaces) }
    }

    // MARK: Lists

    private struct ItemLine {
        let indent: Int
        let marker: MarkdownListItem.Marker
        let text: String
    }

    private static func itemLine(_ line: String) -> ItemLine? {
        var indent = 0
        var rest = Substring(line)
        while let first = rest.first, first == " " || first == "\t" {
            indent += first == "\t" ? 4 : 1
            rest = rest.dropFirst()
        }
        if let first = rest.first, "-*+•".contains(first), rest.dropFirst().first == " " {
            let text = rest.dropFirst(2).trimmingCharacters(in: .whitespaces)
            for (prefix, done) in [("[ ] ", false), ("[x] ", true), ("[X] ", true)]
            where text.hasPrefix(prefix) {
                return ItemLine(
                    indent: indent, marker: .task(done: done), text: String(text.dropFirst(4)))
            }
            return ItemLine(indent: indent, marker: .bullet, text: text)
        }
        let digits = rest.prefix { $0.isASCII && $0.isNumber }
        guard (1...9).contains(digits.count), let number = Int(digits) else { return nil }
        let after = rest.dropFirst(digits.count)
        guard after.first == "." || after.first == ")", after.dropFirst().first == " " else {
            return nil
        }
        return ItemLine(
            indent: indent, marker: .number(number),
            text: after.dropFirst(2).trimmingCharacters(in: .whitespaces))
    }

    private mutating func parseList() -> Bool {
        guard Self.itemLine(lines[index]) != nil else { return false }
        var items: [MarkdownListItem] = []
        var indents: [Int] = []
        while index < lines.count {
            let line = lines[index]
            if let item = Self.itemLine(line) {
                while let last = indents.last, item.indent < last { indents.removeLast() }
                if indents.last.map({ item.indent > $0 }) ?? true { indents.append(item.indent) }
                items.append(
                    MarkdownListItem(
                        marker: item.marker, depth: indents.count - 1, text: item.text))
                index += 1
            } else if let last = items.last, isContinuation(line) {
                items[items.count - 1] = MarkdownListItem(
                    marker: last.marker, depth: last.depth,
                    text: last.text + "\n" + line.trimmingCharacters(in: .whitespaces))
                index += 1
            } else if isGapInsideList(line) {
                index += 1
            } else {
                break
            }
        }
        append(.list(items))
        return true
    }

    private func isContinuation(_ line: String) -> Bool {
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        guard line.hasPrefix("  ") || line.hasPrefix("\t"), !trimmed.isEmpty else { return false }
        return !trimmed.hasPrefix("```") && !trimmed.hasPrefix("~~~") && !trimmed.hasPrefix("|")
    }

    private func isGapInsideList(_ line: String) -> Bool {
        guard line.trimmingCharacters(in: .whitespaces).isEmpty, index + 1 < lines.count else {
            return false
        }
        return Self.itemLine(lines[index + 1]) != nil
    }

    // MARK: Plain text

    /// A single readable line without Markdown syntax, for notifications and previews.
    public static func plainText(_ markdown: String) -> String {
        parse(markdown).map(plainText).filter { !$0.isEmpty }.joined(separator: " ")
            .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespaces)
    }

    private static func plainText(_ block: MarkdownBlock) -> String {
        switch block {
        case .paragraph(let text), .heading(_, let text): stripInline(text)
        case .list(let items): items.map { stripInline($0.text) }.joined(separator: ", ")
        case .quote(let blocks): blocks.map(plainText).joined(separator: " ")
        case .code: "[code]"
        case .math(let text): MathText.render(text)
        case .table(let table): "[table: \(table.header.map(stripInline).joined(separator: ", "))]"
        case .divider: ""
        }
    }

    private static func stripInline(_ text: String) -> String {
        text.replacingOccurrences(
            of: #"!?\[([^\]]*)\]\([^)]*\)"#, with: "$1", options: .regularExpression
        )
        .replacingOccurrences(of: #"\*\*|__|~~|`"#, with: "", options: .regularExpression)
        .replacingOccurrences(
            of: #"(?<![\w*])\*(?=\S)([^*]+)(?<=\S)\*(?![\w*])"#, with: "$1",
            options: .regularExpression)
    }
}

/// Readable Unicode for common LaTeX. Anything it does not know is left as written.
public enum MathText {
    private static let symbols: [String: String] = [
        "alpha": "α", "beta": "β", "gamma": "γ", "delta": "δ", "epsilon": "ε", "varepsilon": "ε",
        "zeta": "ζ", "eta": "η", "theta": "θ", "iota": "ι", "kappa": "κ", "lambda": "λ", "mu": "μ",
        "nu": "ν", "xi": "ξ", "pi": "π", "rho": "ρ", "sigma": "σ", "tau": "τ", "phi": "φ",
        "varphi": "φ", "chi": "χ", "psi": "ψ", "omega": "ω", "Gamma": "Γ", "Delta": "Δ",
        "Theta": "Θ", "Lambda": "Λ", "Xi": "Ξ", "Pi": "Π", "Sigma": "Σ", "Phi": "Φ", "Psi": "Ψ",
        "Omega": "Ω", "times": "×", "cdot": "·", "div": "÷", "pm": "±", "mp": "∓", "leq": "≤",
        "le": "≤", "geq": "≥", "ge": "≥", "neq": "≠", "ne": "≠", "approx": "≈", "equiv": "≡",
        "sim": "∼", "propto": "∝", "infty": "∞", "sum": "∑", "prod": "∏", "int": "∫",
        "partial": "∂", "nabla": "∇", "in": "∈", "notin": "∉", "subset": "⊂", "subseteq": "⊆",
        "cup": "∪", "cap": "∩", "emptyset": "∅", "forall": "∀", "exists": "∃", "neg": "¬",
        "land": "∧", "lor": "∨", "to": "→", "rightarrow": "→", "leftarrow": "←",
        "Rightarrow": "⇒", "Leftrightarrow": "⇔", "implies": "⇒", "iff": "⇔", "mapsto": "↦",
        "ldots": "…", "cdots": "⋯", "dots": "…", "quad": "  ", "qquad": "    ", "left": "",
        "right": "", "displaystyle": "", "circ": "∘", "degree": "°", "langle": "⟨", "rangle": "⟩",
        "mid": "|", "perp": "⊥", "parallel": "∥", "angle": "∠", "hbar": "ℏ", "ell": "ℓ",
    ]
    private static let wrappers: Set<String> = [
        "text", "mathrm", "mathbf", "mathit", "mathsf", "mathcal", "mathbb", "operatorname",
        "boxed", "textbf", "textit",
    ]
    private static let superscripts = Dictionary(
        uniqueKeysWithValues: zip("0123456789+-=()niT", "⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁼⁽⁾ⁿⁱᵀ"))
    private static let subscripts = Dictionary(
        uniqueKeysWithValues: zip("0123456789+-=()aeijnoxt", "₀₁₂₃₄₅₆₇₈₉₊₋₌₍₎ₐₑᵢⱼₙₒₓₜ"))

    public static func render(_ source: String) -> String {
        var input = Substring(source)
        return render(&input, stopAtBrace: false, depth: 0)
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// Renders `$...$` and `\(...\)` inside prose. Code spans and amounts such as $5 stay as they are.
    public static func renderInline(_ text: String) -> String {
        guard text.contains("$") || text.contains(#"\("#) else { return text }
        let parts = text.components(separatedBy: "`")
        return parts.enumerated().map { index, part in
            let isCode = index % 2 == 1 && index < parts.count - 1
            return isCode ? part : inlinePattern.map { replace($0, in: part) } ?? part
        }.joined(separator: "`")
    }

    private static let inlinePattern = try? NSRegularExpression(
        pattern: #"\\\((.+?)\\\)|(?<![\\$\w])\$(?=\S)([^$\n]*[\\^_=][^$\n]*?)(?<=\S)\$(?![\w$])"#)

    private static func replace(_ regex: NSRegularExpression, in text: String) -> String {
        let source = text as NSString
        var result = ""
        var end = 0
        for match in regex.matches(in: text, range: NSRange(location: 0, length: source.length)) {
            let inner = match.range(at: 1).location == NSNotFound ? match.range(at: 2) : match.range(at: 1)
            result += source.substring(with: NSRange(location: end, length: match.range.location - end))
            // Escaped, so symbols such as * or _ are not read as Markdown emphasis afterwards.
            result += render(source.substring(with: inner))
                .replacingOccurrences(of: #"([*_\[\]])"#, with: #"\\$1"#, options: .regularExpression)
            end = match.range.location + match.range.length
        }
        return result + source.substring(from: end)
    }

    private static func render(_ input: inout Substring, stopAtBrace: Bool, depth: Int) -> String {
        var output = ""
        while let character = input.popFirst() {
            switch character {
            case "}" where stopAtBrace: return output
            case "{": output += depth > 40 ? "{" : render(&input, stopAtBrace: true, depth: depth + 1)
            case "}": output += "}"
            case "&": output += " "
            case "^": output += script(argument(&input, depth), superscripts, "^")
            case "_": output += script(argument(&input, depth), subscripts, "_")
            case "\\": output += command(&input, depth)
            default: output.append(character)
            }
        }
        return output
    }

    private static func argument(_ input: inout Substring, _ depth: Int) -> String {
        while input.first == " " { input.removeFirst() }
        guard let first = input.popFirst() else { return "" }
        if first == "{" && depth <= 40 { return render(&input, stopAtBrace: true, depth: depth + 1) }
        if first == "\\" { return depth <= 40 ? command(&input, depth + 1) : "\\" }
        return String(first)
    }

    private static func command(_ input: inout Substring, _ depth: Int) -> String {
        let name = String(input.prefix { $0.isASCII && $0.isLetter })
        guard !name.isEmpty else {
            guard let mark = input.popFirst() else { return "\\" }
            if mark == "\\" { return "\n" }
            return ",;:! ".contains(mark) ? " " : String(mark)
        }
        input.removeFirst(name.count)
        switch name {
        case "frac", "dfrac", "tfrac":
            let top = argument(&input, depth)
            return "\(grouped(top))/\(grouped(argument(&input, depth)))"
        case "sqrt": return "√\(grouped(argument(&input, depth)))"
        case "begin", "end":
            _ = argument(&input, depth)
            return ""
        default:
            if wrappers.contains(name) { return argument(&input, depth) }
            return symbols[name] ?? "\\\(name)"
        }
    }

    private static func grouped(_ text: String) -> String {
        text.count > 1 && !text.allSatisfy { $0.isNumber || $0.isLetter } ? "(\(text))" : text
    }

    private static func script(_ text: String, _ map: [Character: Character], _ mark: String)
        -> String
    {
        let mapped = text.compactMap { map[$0] }
        if mapped.count == text.count { return String(mapped) }
        return text.count > 1 ? "\(mark)(\(text))" : "\(mark)\(text)"
    }
}
