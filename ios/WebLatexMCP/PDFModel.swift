import Observation
import PDFKit

/// A paper's compiled PDF and the comments on it, as the computer's viewer has them.
@MainActor @Observable
final class PDFModel {
    let paper: String
    private let backend: any RemoteBackend
    private(set) var document: PDFDocument?
    private(set) var comments: [Comment] = []
    /// No compile has made a PDF yet.
    private(set) var missing = false
    private(set) var problem: String?
    private var version: String?

    init(paper: String, backend: any RemoteBackend) {
        self.paper = paper
        self.backend = backend
    }

    /// Follow the PDF while it is on screen: a compile shows within two seconds.
    func follow() async {
        while !Task.isCancelled {
            await refresh()
            try? await Task.sleep(for: .seconds(problem == nil ? 2 : 4))
        }
    }

    func refresh() async {
        do {
            guard let now = try await backend.pdfVersion(paper: paper) else {
                if missing != (document == nil) { missing = document == nil }
                if problem != nil { problem = nil }
                return
            }
            if now != version {
                let data = try await backend.pdfData(paper: paper)
                // Read while a compile was writing it: the version changes again when that ends.
                guard let new = PDFDocument(data: data) else { return }
                document = new
                version = now
            }
            if missing { missing = false }
            let list = try await backend.comments(paper: paper)
            if list != comments { comments = list }
            if problem != nil { problem = nil }
        } catch {
            if !Task.isCancelled {
                let message = backendErrorMessage(error, isDirectMCP: backend.isDirectMCP)
                if problem != message { problem = message }
            }
        }
    }

    func add(_ anchor: CommentAnchor, note: String) async throws -> Comment {
        let added = try await backend.addComment(paper: paper, anchor: anchor, note: note)
        await refresh()
        return added
    }

    func edit(_ c: Comment, note: String) async throws {
        try await backend.editComment(paper: paper, id: c.id, note: note)
        await refresh()
    }

    func delete(_ c: Comment) async throws {
        try await backend.deleteComment(paper: paper, id: c.id)
        await refresh()
    }

    func undoDelete() async throws {
        try await backend.undoDeleteComment(paper: paper)
        await refresh()
    }

    /// Have the paper's Claude address them. The computer words the message, from the comments.
    func send(_ some: [Comment]) async throws {
        try await backend.sendComments(paper: paper, ids: some.map(\.id))
    }
}

/// Where a comment is made, as the viewer takes it (`selectionAnchor` in `src/services/viewer.ts`):
/// the selection's start in points from the page's top left, which SyncTeX maps to the source, and
/// its lines in the PDF's own space, for the highlight.
struct CommentAnchor: Equatable, Identifiable {
    var page: Int
    var x: Double
    var y: Double
    var quote: String
    var rects: [[Double]]

    var id: String { "\(page):\(x):\(y):\(quote)" }

    /// `lines`: the selection's lines on its first page, first to last; `box`: that page's crop box.
    init?(page: Int, box: CGRect, lines: [CGRect], quote: String) {
        let lines = lines.filter { !$0.isNull && !$0.isInfinite && $0.width > 0 && $0.height > 0 }
        let quote = quote.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let first = lines.first, !quote.isEmpty else { return nil }
        self.page = page
        x = first.minX - box.minX
        y = box.maxY - first.maxY
        self.quote = quote
        rects = lines.map { [$0.minX, $0.maxY, $0.maxX, $0.minY] }
    }

    @MainActor
    init?(_ selection: PDFSelection) {
        guard let page = selection.pages.first, let document = page.document else { return nil }
        self.init(
            page: document.index(for: page) + 1, box: page.bounds(for: .cropBox),
            lines: selection.selectionsByLine().filter { $0.pages.first == page }.map { $0.bounds(for: page) },
            quote: selection.string ?? "")
    }

    func body(note: String) -> [String: JSONValue] {
        [
            "page": .number(Double(page)), "x": .number(x), "y": .number(y), "quote": .string(quote),
            "rects": .array(rects.map { .array($0.map(JSONValue.number)) }), "note": .string(note),
        ]
    }
}
