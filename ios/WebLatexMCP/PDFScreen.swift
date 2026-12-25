import PDFKit
import SwiftUI

struct PDFScreen: View {
    let pdf: PDFModel
    /// Comments were sent to Claude: show the conversation.
    let sent: () -> Void
    @Environment(AppModel.self) private var model
    @State private var anchor: CommentAnchor?
    @State private var writing: NoteEditor.Subject?
    @State private var listing = false
    /// The comment to bring into view, then `nil`.
    @State private var shown: Comment?

    var body: some View {
        Group {
            if let document = pdf.document {
                PDFPages(document: document, comments: pdf.comments, anchor: $anchor, shown: $shown)
                    .ignoresSafeArea(edges: .bottom)
            } else if pdf.missing {
                ContentUnavailableView("No PDF yet", systemImage: "doc.richtext",
                    description: Text("Ask the assistant to compile the paper, or pull it: it shows up here."))
            } else if let problem = pdf.problem {
                ContentUnavailableView("The PDF cannot be loaded", systemImage: "wifi.exclamationmark",
                    description: Text(problem))
            } else { ProgressView("Loading the PDF…") }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .overlay(alignment: .top) {
            if pdf.document != nil, let problem = pdf.problem {
                Label(problem, systemImage: "wifi.exclamationmark").font(.footnote)
                    .padding(8).background(.regularMaterial, in: .rect(cornerRadius: 10)).padding()
            }
        }
        .overlay(alignment: .bottom) { if pdf.document != nil { bar } }
        .sheet(item: $writing) { NoteEditor(subject: $0, pdf: pdf, saved: { anchor = nil }, sent: sent) }
        .sheet(isPresented: $listing) {
            CommentList(pdf: pdf, show: { shown = $0 }, sent: sent)
        }
    }

    private var bar: some View {
        HStack(spacing: 12) {
            if let anchor {
                Button { writing = .new(anchor) } label: { Label("Comment", systemImage: "text.bubble") }
                    .buttonStyle(.borderedProminent)
            }
            if !pdf.comments.isEmpty {
                Button { listing = true } label: {
                    Label("\(pdf.comments.count)", systemImage: "list.bullet")
                        .accessibilityLabel("\(pdf.comments.count) comments")
                }
                .buttonStyle(.bordered).background(.regularMaterial, in: .capsule)
            } else if anchor == nil {
                Text("Select text to comment on it").font(.footnote).foregroundStyle(.secondary)
                    .padding(.horizontal, 14).padding(.vertical, 8).background(.regularMaterial, in: .capsule)
            }
        }
        .buttonBorderShape(.capsule).controlSize(.large).padding(.bottom, 8)
        .animation(.snappy, value: anchor == nil)
    }
}

/// Apple's PDF view, with the open comments highlighted.
private struct PDFPages: UIViewRepresentable {
    let document: PDFDocument
    let comments: [Comment]
    @Binding var anchor: CommentAnchor?
    @Binding var shown: Comment?

    func makeCoordinator() -> Coordinator { Coordinator(anchor: $anchor) }

    func makeUIView(context: Context) -> PDFView {
        let view = PDFView()
        view.displayMode = .singlePageContinuous
        view.autoScales = true
        view.backgroundColor = .systemGroupedBackground
        context.coordinator.watch(view)
        return view
    }

    func updateUIView(_ view: PDFView, context: Context) {
        let c = context.coordinator
        c.anchor = $anchor
        if view.document !== document { c.replace(document, in: view) }
        if c.drawn != comments || c.drawnOn !== document { c.draw(comments, on: document) }
        c.drop(unless: anchor, in: view)
        if let comment = shown {
            c.reveal(comment, in: view)
            Task { @MainActor in shown = nil }
        }
    }

    static func dismantleUIView(_ view: PDFView, coordinator: Coordinator) {
        NotificationCenter.default.removeObserver(coordinator)
    }

    @MainActor
    final class Coordinator: NSObject {
        var anchor: Binding<CommentAnchor?>
        private(set) var drawn: [Comment] = []
        private(set) weak var drawnOn: PDFDocument?
        private var highlights: [(page: PDFPage, mark: PDFAnnotation)] = []
        /// The selection last told to the screen.
        private var told: CommentAnchor?

        init(anchor: Binding<CommentAnchor?>) { self.anchor = anchor }

        func watch(_ view: PDFView) {
            NotificationCenter.default.addObserver(
                self, selector: #selector(selected), name: .PDFViewSelectionChanged, object: view)
        }

        @objc private func selected(_ note: Notification) {
            guard let view = note.object as? PDFView else { return }
            let new = view.currentSelection.flatMap { CommentAnchor($0) }
            // Also sent while SwiftUI updates the view (a new document drops the selection).
            Task { @MainActor in
                told = new
                if anchor.wrappedValue != new { anchor.wrappedValue = new }
            }
        }

        /// Clear the selection once its comment is saved: the screen then lets go of the anchor.
        func drop(unless anchor: CommentAnchor?, in view: PDFView) {
            guard anchor == nil, told != nil else { return }
            told = nil
            view.clearSelection()
        }

        /// A new build in place of the last, at the same spot and zoom.
        func replace(_ document: PDFDocument, in view: PDFView) {
            let old = view.document
            let spot = view.currentDestination
            let page = spot?.page.flatMap { old?.index(for: $0) }
            let zoom = view.autoScales ? nil : view.scaleFactor
            view.document = document
            guard let page, let point = spot?.point, document.pageCount > 0 else { return }
            if let zoom { view.scaleFactor = zoom }
            if let target = document.page(at: min(page, document.pageCount - 1)) {
                view.go(to: PDFDestination(page: target, at: point))
            }
        }

        func draw(_ comments: [Comment], on document: PDFDocument) {
            for (page, mark) in highlights { page.removeAnnotation(mark) }
            highlights = []
            for c in comments {
                guard let n = c.page, let page = document.page(at: n - 1) else { continue }
                for r in c.rects ?? [] where r.count == 4 {
                    let box = CGRect(x: min(r[0], r[2]), y: min(r[1], r[3]), width: abs(r[2] - r[0]), height: abs(r[3] - r[1]))
                    let mark = PDFAnnotation(bounds: box, forType: .highlight, withProperties: nil)
                    mark.color = UIColor.systemYellow.withAlphaComponent(0.5)
                    page.addAnnotation(mark)
                    highlights.append((page, mark))
                }
            }
            drawn = comments
            drawnOn = document
        }

        func reveal(_ c: Comment, in view: PDFView) {
            guard let n = c.page, let page = view.document?.page(at: n - 1) else { return }
            let box = page.bounds(for: .cropBox)
            let top = (c.rects ?? []).filter { $0.count == 4 }.map { max($0[1], $0[3]) }.max() ?? box.maxY
            view.go(to: PDFDestination(page: page, at: CGPoint(x: box.minX, y: min(box.maxY, top + 80))))
        }
    }
}

/// A comment's note, new or being changed.
private struct NoteEditor: View {
    enum Subject: Identifiable {
        case new(CommentAnchor), old(Comment)
        var id: String {
            switch self { case .new(let a): a.id; case .old(let c): c.id }
        }
        var quote: String? {
            switch self { case .new(let a): a.quote; case .old(let c): c.quote }
        }
    }

    let subject: Subject
    let pdf: PDFModel
    let saved: () -> Void
    let sent: () -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var note: String
    @State private var saving = false
    @State private var written: Comment?
    @State private var problem: String?
    @FocusState private var typing: Bool

    init(subject: Subject, pdf: PDFModel, saved: @escaping () -> Void = {}, sent: @escaping () -> Void) {
        self.subject = subject
        self.pdf = pdf
        self.saved = saved
        self.sent = sent
        if case .old(let c) = subject { _note = State(initialValue: c.note) } else { _note = State(initialValue: "") }
    }

    private var text: String { note.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        NavigationStack {
            Form {
                if let quote = subject.quote, !quote.isEmpty {
                    Text(quote).font(.callout).foregroundStyle(.secondary).lineLimit(4)
                }
                Section {
                    TextField("What should change?", text: $note, axis: .vertical).lineLimit(3...10).focused($typing)
                }
                if let problem { Text(problem).foregroundStyle(.red) }
                Button { save(andSend: true) } label: { Label("Save and send to chat", systemImage: "paperplane") }
                    .disabled(text.isEmpty || saving)
            }
            .navigationTitle({ if case .new = subject { "New comment" } else { "Comment" } }())
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    if saving { ProgressView() } else { Button("Save") { save(andSend: false) }.disabled(text.isEmpty) }
                }
            }
            .onAppear { typing = true }
        }
        .presentationDetents([.medium, .large])
        .interactiveDismissDisabled(!text.isEmpty)
    }

    private func save(andSend: Bool) {
        saving = true
        problem = nil
        Task {
            defer { saving = false }
            do {
                switch subject {
                case .new(let anchor):
                    // Kept when only the sending failed: another try must not write it twice.
                    let c: Comment
                    if let written { c = written } else { c = try await pdf.add(anchor, note: text) }
                    written = c
                    saved()
                    if text != c.note { try await pdf.edit(c, note: text) }
                    if andSend { try await pdf.send([c]) }
                case .old(let c):
                    if text != c.note { try await pdf.edit(c, note: text) }
                    if andSend { try await pdf.send([c]) }
                }
                dismiss()
                if andSend { sent() }
            } catch { problem = error.localizedDescription }
        }
    }
}

/// The open comments: go to one, change it, delete it, or send some or all to Claude.
private struct CommentList: View {
    let pdf: PDFModel
    let show: (Comment) -> Void
    let sent: () -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var editing: NoteEditor.Subject?
    @State private var canUndo = false
    @State private var busy = false
    @State private var problem: String?

    var body: some View {
        NavigationStack {
            List {
                if let problem { Text(problem).foregroundStyle(.red) }
                ForEach(pdf.comments) { c in
                    Button { show(c); dismiss() } label: { row(c) }
                        .buttonStyle(.plain)
                        .swipeActions(edge: .trailing) {
                            Button("Delete", systemImage: "trash", role: .destructive) {
                                run { try await pdf.delete(c); canUndo = true }
                            }
                            Button("Edit", systemImage: "pencil") { editing = .old(c) }
                        }
                        .swipeActions(edge: .leading) {
                            Button("Send", systemImage: "paperplane") { send([c]) }.tint(.accentColor)
                        }
                        .contextMenu {
                            Button("Send to chat", systemImage: "paperplane") { send([c]) }
                            Button("Edit", systemImage: "pencil") { editing = .old(c) }
                        }
                }
            }
            .overlay {
                if pdf.comments.isEmpty {
                    ContentUnavailableView("No open comments", systemImage: "text.bubble")
                }
            }
            .navigationTitle("Comments").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Close") { dismiss() } }
                ToolbarItemGroup(placement: .bottomBar) {
                    if canUndo {
                        Button("Undo delete") { run { try await pdf.undoDelete(); canUndo = false } }
                    }
                    Spacer()
                    Button("Send all to chat") { send(pdf.comments) }.disabled(pdf.comments.isEmpty || busy)
                }
            }
            .sheet(item: $editing) { subject in
                NoteEditor(subject: subject, pdf: pdf) { dismiss(); sent() }
            }
        }
        .presentationDetents([.medium, .large])
    }

    private func row(_ c: Comment) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                Text("#\(c.number)").fontWeight(.semibold)
                Text(c.place).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
            }
            .font(.footnote)
            if let quote = c.quote, !quote.isEmpty {
                Text(quote).font(.footnote).foregroundStyle(.secondary).lineLimit(2)
            }
            Text(c.note)
        }
        .frame(maxWidth: .infinity, alignment: .leading).contentShape(.rect)
    }

    private func send(_ some: [Comment]) { run { try await pdf.send(some); dismiss(); sent() } }

    private func run(_ action: @escaping () async throws -> Void) {
        busy = true
        problem = nil
        Task {
            do { try await action() } catch { problem = error.localizedDescription }
            busy = false
        }
    }
}
