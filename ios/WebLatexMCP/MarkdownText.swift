import SwiftUI

/// Claude's Markdown, as blocks. Foundation parses it; nothing is fetched (an image is its
/// description), and LaTeX stays as written (`shieldingMath`).
struct MarkdownText: View, Equatable {
    let text: String

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(MarkdownBlock.parse(text)) { BlockView(block: $0) }
        }
        .textSelection(.enabled)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

struct MarkdownBlock: Identifiable, Equatable {
    enum Kind: Equatable {
        case paragraph
        case heading(Int)
        case code
        case quote
        /// `marker` is nil on an item's second paragraph.
        case item(depth: Int, marker: String?)
        case table([[AttributedString]])
        case rule
    }

    let id: Int
    var kind: Kind
    var text: AttributedString

    static func parse(_ markdown: String) -> [MarkdownBlock] {
        let options = AttributedString.MarkdownParsingOptions(
            interpretedSyntax: .full, failurePolicy: .returnPartiallyParsedIfPossible)
        guard let all = try? AttributedString(markdown: shieldingMath(markdown), options: options) else {
            return [MarkdownBlock(id: 0, kind: .paragraph, text: AttributedString(markdown))]
        }
        var blocks: [MarkdownBlock] = []
        var lastBlock: Int?
        var lastItem: Int?
        for run in all.runs {
            let parts = run.presentationIntent?.components ?? []
            var piece = AttributedString(all[run.range])
            piece.presentationIntent = nil
            // A table is one block, whatever its cells.
            if let table = parts.first(where: { if case .table = $0.kind { true } else { false } }) {
                let at = place(parts)
                if lastBlock != table.identity {
                    blocks.append(.init(id: blocks.count, kind: .table([]), text: AttributedString()))
                }
                if case .table(var rows) = blocks[blocks.count - 1].kind {
                    while rows.count <= at.row { rows.append([]) }
                    while rows[at.row].count <= at.column { rows[at.row].append(AttributedString()) }
                    rows[at.row][at.column] += piece
                    blocks[blocks.count - 1].kind = .table(rows)
                }
                lastBlock = table.identity
                continue
            }
            let identity = parts.first?.identity
            if let identity, identity == lastBlock {
                blocks[blocks.count - 1].text += piece
                continue
            }
            lastBlock = identity
            var kind = kind(of: parts)
            if case .item(let depth, _) = kind, let item = parts.first(where: { isItem($0.kind) }) {
                if item.identity == lastItem { kind = .item(depth: depth, marker: nil) }
                lastItem = item.identity
            }
            blocks.append(.init(id: blocks.count, kind: kind, text: piece))
        }
        for i in blocks.indices where blocks[i].kind == .code {
            while blocks[i].text.characters.last?.isNewline == true { blocks[i].text.characters.removeLast() }
        }
        return blocks
    }

    /// Math, with its punctuation escaped: Markdown would read `$a^*b^*$` as emphasis and drop the
    /// backslash of `\\{`. Code is left alone, where nothing is read as Markdown anyway.
    static func shieldingMath(_ markdown: String) -> String {
        var out: [String] = []
        var prose: [Substring] = []
        var fence: Substring?
        func flush() {
            guard !prose.isEmpty else { return }
            out.append(escapingMath(prose.joined(separator: "\n")))
            prose = []
        }
        for line in markdown.split(separator: "\n", omittingEmptySubsequences: false) {
            let mark = line.drop { $0 == " " }.prefix { $0 == "`" || $0 == "~" }
            if let open = fence {
                out.append(String(line))
                if mark.hasPrefix(open) { fence = nil }
            } else if mark.hasPrefix("```") || mark.hasPrefix("~~~") {
                flush()
                fence = mark
                out.append(String(line))
            } else { prose.append(line) }
        }
        flush()
        return out.joined(separator: "\n")
    }

    private static func escapingMath(_ text: String) -> String {
        let math = #/(?<code>`+)(?:(?!\k<code>)[\s\S])+?\k<code>|\$\$[\s\S]+?\$\$|\$[^$\n]+\$|\\\([\s\S]+?\\\)|\\\[[\s\S]+?\\\]/#
        return text.replacing(math) { found in
            if found.code != nil { return String(found.0) }
            return found.0.reduce(into: "") { done, c in
                if c.isASCII, c.isPunctuation || c.isSymbol { done.append("\\") }
                done.append(c)
            }
        }
    }

    private static func isItem(_ k: PresentationIntent.Kind) -> Bool { if case .listItem = k { true } else { false } }

    private static func place(_ parts: [PresentationIntent.IntentType]) -> (row: Int, column: Int) {
        var (row, column) = (0, 0)
        for p in parts {
            if case .tableRow(let r) = p.kind { row = r }
            if case .tableCell(let c) = p.kind { column = c }
        }
        return (row, column)
    }

    /// `parts` goes from the innermost block out.
    private static func kind(of parts: [PresentationIntent.IntentType]) -> Kind {
        for p in parts {
            switch p.kind {
            case .header(let level): return .heading(level)
            case .codeBlock: return .code
            case .thematicBreak: return .rule
            case .blockQuote: return .quote
            case .listItem(let ordinal):
                let lists = parts.filter { $0.kind == .orderedList || $0.kind == .unorderedList }
                return .item(depth: max(0, lists.count - 1), marker: lists.first?.kind == .orderedList ? "\(ordinal)." : "•")
            default: continue
            }
        }
        return .paragraph
    }
}

private struct BlockView: View {
    let block: MarkdownBlock

    var body: some View {
        switch block.kind {
        case .paragraph: Text(block.text)
        case .heading(let level):
            Text(block.text).font(level <= 1 ? .title2.bold() : level == 2 ? .title3.bold() : .headline)
                .accessibilityAddTraits(.isHeader)
        case .code:
            ScrollView(.horizontal) { Text(block.text).font(.footnote.monospaced()).padding(10) }
                .background(Color(.secondarySystemBackground), in: .rect(cornerRadius: 8))
        case .quote:
            Text(block.text).foregroundStyle(.secondary).padding(.leading, 12)
                .overlay(alignment: .leading) { Rectangle().fill(.tertiary).frame(width: 3) }
        case .item(let depth, let marker):
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(marker ?? "").foregroundStyle(.secondary).monospacedDigit().frame(minWidth: 16, alignment: .trailing)
                Text(block.text)
            }
            .padding(.leading, CGFloat(min(depth, 4)) * 18)
        case .table(let rows):
            ScrollView(.horizontal) {
                Grid(alignment: .topLeading, horizontalSpacing: 16, verticalSpacing: 8) {
                    ForEach(Array(rows.enumerated()), id: \.offset) { i, row in
                        GridRow {
                            ForEach(Array(row.enumerated()), id: \.offset) { _, cell in
                                Text(cell).fontWeight(i == 0 ? .semibold : nil).frame(maxWidth: 220, alignment: .leading)
                            }
                        }
                        if i == 0 { Divider() }
                    }
                }
                .font(.callout).padding(.vertical, 4)
            }
        case .rule: Divider()
        }
    }
}
