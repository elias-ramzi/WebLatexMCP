import SwiftUI

/// One paper: its conversation and its PDF, one at a time. Both stay in place behind the other, so
/// going back finds the same page and the same half-written message.
struct PaperView: View {
    let paperID: String
    @Environment(AppModel.self) private var model

    var body: some View {
        if let backend = model.backend {
            PaperScreen(paperID: paperID, backend: backend)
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

    init(paperID: String, backend: any RemoteBackend) {
        self.paperID = paperID
        _chat = State(initialValue: ChatModel(paper: paperID, backend: backend))
        _pdf = State(initialValue: PDFModel(paper: paperID, backend: backend))
    }

    private var paper: Paper? { model.paper(paperID) }
    private var activeAgentName: String { agentDisplayName(id: chat.page?.agent, in: model.state) }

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
        } message: { Text("\(activeAgentName) forgets this one. The paper's files stay as they are.") }
    }

    private var menu: some View {
        let agentsMap = model.state?.agents
        let activeAgent = chat.page?.agent ?? agentsMap?.first(where: { $0.value.ok })?.key ?? ""
        let agentOptions: [(String, String)] = (agentsMap ?? [:])
            .sorted { $0.key < $1.key }
            .map { ($0.key, $0.value.ok ? $0.value.label : "\($0.value.label) (unavailable)") }
        let modelOptions: [(String, String)] = {
            if let list = agentsMap?[activeAgent]?.models, !list.isEmpty {
                return [("", "Default")] + list.map { ($0.id, $0.label) }
            }
            return [("", "Default"), ("fable", "Fable"), ("opus", "Opus"), ("sonnet", "Sonnet"), ("haiku", "Haiku")]
        }()
        let effortOptions: [(String, String)] = {
            if let list = agentsMap?[activeAgent]?.efforts {
                return list.map { ($0, $0.prefix(1).uppercased() + $0.dropFirst()) }
            }
            return [("low", "Low"), ("medium", "Medium"), ("high", "High"), ("xhigh", "Extra"), ("max", "Max")]
        }()
        let currentModel = agentsMap?[activeAgent]?.models?.contains(where: { $0.id == chat.page?.model }) == true
            ? (chat.page?.model ?? "")
            : modelFamily(chat.page?.model)
        return PaperMenu(
            name: paper?.name ?? paperID, canPull: paper?.isLocal == false,
            pulling: model.pulling.contains(paperID), mode: chat.page?.mode ?? "default",
            agent: activeAgent, agentOptions: agentOptions,
            model: currentModel, modelOptions: modelOptions,
            effort: chat.page?.effort ?? "", effortOptions: effortOptions,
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
/// under the finger, and the conversation changes twice a second while the assistant works.
private struct PaperMenu: View, Equatable {
    enum Action { case pull, set(String, String), reset }

    let name: String
    let canPull: Bool
    let pulling: Bool
    let mode: String
    let agent: String
    let agentOptions: [(String, String)]
    let model: String
    let modelOptions: [(String, String)]
    let effort: String
    let effortOptions: [(String, String)]
    /// How full the assistant's context is, in percent.
    let context: Int?
    let empty: Bool
    let act: (Action) -> Void

    nonisolated static func == (a: Self, b: Self) -> Bool {
        a.name == b.name && a.canPull == b.canPull && a.pulling == b.pulling && a.mode == b.mode
            && a.agent == b.agent && a.model == b.model && a.effort == b.effort
            && a.context == b.context && a.empty == b.empty
            && a.agentOptions.map(\.0) == b.agentOptions.map(\.0)
            && a.modelOptions.map(\.0) == b.modelOptions.map(\.0)
            && a.effortOptions.map(\.0) == b.effortOptions.map(\.0)
    }

    var body: some View {
        Menu {
            if canPull {
                Section(name) {
                    Button("Pull", systemImage: "arrow.down.circle") { act(.pull) }.disabled(pulling)
                }
            }
            if agentOptions.count > 1 {
                choice("Agent", "sparkles", key: "agent", now: agent, agentOptions)
            }
            choice("Permissions", "hand.raised", key: "mode", now: mode, [
                ("default", "Manual"), ("acceptEdits", "Accept edits"), ("plan", "Plan"), ("auto", "Auto"),
            ])
            choice("Model", "cpu", key: "model", now: model, modelOptions)
            if !effortOptions.isEmpty {
                choice("Effort", "gauge.with.dots.needle.50percent", key: "effort", now: effort, effortOptions)
            }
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
