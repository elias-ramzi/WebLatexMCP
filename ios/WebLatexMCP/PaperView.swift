import SwiftUI

/// One paper: its conversation and its PDF, one at a time. Both stay in place behind the other, so
/// going back finds the same page and the same half-written message.
struct PaperView: View {
    let paperID: String
    @Environment(AppModel.self) private var model

    var body: some View {
        if let connection = model.connection {
            PaperScreen(paperID: paperID, connection: connection)
        }
    }
}

private struct PaperScreen: View {
    enum Side: String, CaseIterable { case chat = "Chat", pdf = "PDF" }

    let paperID: String
    @Environment(AppModel.self) private var model
    @Environment(\.scenePhase) private var phase
    @State private var chat: ChatModel
    @State private var pdf: PDFModel
    @State private var side = Side.chat
    @State private var resetting = false

    init(paperID: String, connection: Connection) {
        self.paperID = paperID
        _chat = State(initialValue: ChatModel(paper: paperID, connection: connection))
        _pdf = State(initialValue: PDFModel(paper: paperID, connection: connection))
    }

    private var paper: Paper? { model.paper(paperID) }

    var body: some View {
        ZStack {
            ChatView(chat: chat).hiddenBehind(side != .chat)
            PDFScreen(pdf: pdf) { withAnimation { side = .chat } }.hiddenBehind(side != .pdf)
        }
        .navigationTitle(paper?.name ?? paperID)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .principal) {
                Picker("Show", selection: $side) {
                    ForEach(Side.allCases, id: \.self) { Text($0.rawValue) }
                }
                .pickerStyle(.segmented).frame(width: 160)
            }
            ToolbarItem(placement: .topBarTrailing) { menu }
        }
        .task(id: phase) { if phase == .active { await chat.follow() } }
        .task(id: [phase == .active, side == .pdf]) {
            if phase == .active, side == .pdf { await pdf.follow() }
        }
        .confirmationDialog("Start a new conversation?", isPresented: $resetting, titleVisibility: .visible) {
            Button("New conversation", role: .destructive) { Task { await chat.reset() } }
        } message: { Text("Claude forgets this one. The paper's files stay as they are.") }
    }

    private var menu: some View {
        PaperMenu(
            name: paper?.name ?? paperID, canPull: paper?.isLocal == false,
            pulling: model.pulling.contains(paperID), mode: chat.page?.mode ?? "default",
            model: modelFamily(chat.page?.model), effort: chat.page?.effort ?? "",
            context: chat.page?.context.flatMap { $0.window > 0 ? $0.tokens * 100 / $0.window : nil },
            empty: chat.rows.isEmpty
        ) { action in
            switch action {
            case .pull: if let paper { Task { await model.pull(paper) } }
            case .set(let key, let value): Task { await chat.set(key, value) }
            case .reset: resetting = true
            }
        }
        .equatable()
    }
}

/// The paper's menu. Equatable, over plain values: a menu that is drawn again closes its submenu
/// under the finger, and the conversation changes twice a second while Claude works.
private struct PaperMenu: View, Equatable {
    enum Action { case pull, set(String, String), reset }

    let name: String
    let canPull: Bool
    let pulling: Bool
    let mode: String
    let model: String
    let effort: String
    /// How full Claude's context is, in percent.
    let context: Int?
    let empty: Bool
    let act: (Action) -> Void

    nonisolated static func == (a: Self, b: Self) -> Bool {
        a.name == b.name && a.canPull == b.canPull && a.pulling == b.pulling && a.mode == b.mode
            && a.model == b.model && a.effort == b.effort && a.context == b.context && a.empty == b.empty
    }

    var body: some View {
        Menu {
            if canPull {
                Section(name) {
                    Button("Pull", systemImage: "arrow.down.circle") { act(.pull) }.disabled(pulling)
                }
            }
            choice("Permissions", "hand.raised", key: "mode", now: mode, [
                ("default", "Manual"), ("acceptEdits", "Accept edits"), ("plan", "Plan"), ("auto", "Auto"),
            ])
            choice("Model", "cpu", key: "model", now: model, [
                ("", "Default"), ("fable", "Fable"), ("opus", "Opus"), ("sonnet", "Sonnet"), ("haiku", "Haiku"),
            ])
            choice("Effort", "gauge.with.dots.needle.50percent", key: "effort", now: effort, [
                ("low", "Low"), ("medium", "Medium"), ("high", "High"), ("xhigh", "Extra"), ("max", "Max"),
            ])
            Section(context.map { "Context: \($0)% used" } ?? "") {
                Button("New conversation", systemImage: "square.and.pencil", role: .destructive) { act(.reset) }
                    .disabled(empty)
            }
        } label: {
            if pulling { ProgressView() } else { Label("More", systemImage: "ellipsis.circle") }
        }
    }

    private func choice(
        _ title: String, _ icon: String, key: String, now: String, _ options: [(String, String)]
    ) -> some View {
        Picker(selection: Binding(get: { now }, set: { act(.set(key, $0)) })) {
            ForEach(options, id: \.0) { Text($0.1).tag($0.0) }
        } label: { Label(title, systemImage: icon) }
        .pickerStyle(.menu)
    }
}

/// `claude-opus-…` and `opus` are the same row of the menu.
func modelFamily(_ model: String?) -> String {
    let m = model?.lowercased() ?? ""
    return ["fable", "opus", "sonnet", "haiku"].first { m.contains($0) } ?? ""
}

private extension View {
    /// Out of sight, of reach and of VoiceOver, its state kept.
    func hiddenBehind(_ hidden: Bool) -> some View {
        opacity(hidden ? 0 : 1).allowsHitTesting(!hidden).accessibilityHidden(hidden)
    }
}
