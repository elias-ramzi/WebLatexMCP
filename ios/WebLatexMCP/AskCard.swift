import SwiftUI

/// What Claude waits for, with the answers the page offers.
struct AskCard: View {
    let ask: Ask
    let chat: ChatModel

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            switch ask.kind {
            case "question": QuestionCard(ask: ask, chat: chat)
            case "plan": PlanCard(ask: ask, chat: chat)
            default: PermissionCard(ask: ask, chat: chat)
            }
            if let more = chat.page.map({ $0.asks.count - 1 }), more > 0 {
                Text("\(more) more after this").font(.caption).foregroundStyle(.secondary)
            }
        }
        .disabled(chat.sending)
        .padding(14)
        .background(Color(.secondarySystemBackground), in: .rect(cornerRadius: 16))
        .overlay { RoundedRectangle(cornerRadius: 16).strokeBorder(.orange.opacity(0.6)) }
    }
}

private struct PermissionCard: View {
    let ask: Ask
    let chat: ChatModel
    @Environment(AppModel.self) private var model
    @State private var denying = false
    @State private var instead = ""

    var body: some View {
        Text("\(agentDisplayName(id: chat.page?.agent, in: model.state)) wants to \(ask.verb)").font(.headline)
        if let reason = ask.reason, !reason.isEmpty { Text(reason).font(.subheadline) }
        if let path = ask.blockedPath {
            Label(path, systemImage: "folder.badge.questionmark")
                .font(.footnote).foregroundStyle(.secondary).accessibilityLabel("Path: \(path)")
        }
        ToolInput(tool: ask.tool, input: ask.input).font(.footnote)
        if denying {
            TextField("What to do instead (optional)", text: $instead, axis: .vertical)
                .lineLimit(1...4).textFieldStyle(.roundedBorder)
        }
        VStack(spacing: 8) {
            wide("Allow", prominent: true) { await chat.answer(ask, ["decision": "allow"]) }
            if let rules = ask.always, !rules.isEmpty {
                wide("Allow, and don't ask again") { await chat.answer(ask, ["decision": "always"]) }
                Text("Don't ask again: \(rules.joined(separator: ", "))")
                    .font(.caption).foregroundStyle(.secondary).frame(maxWidth: .infinity, alignment: .leading)
            }
            wide(denying ? "Deny" : "Deny…", role: .destructive) {
                if denying { await chat.answer(ask, denial(instead)) } else { withAnimation { denying = true } }
            }
        }
    }
}

private struct PlanCard: View {
    let ask: Ask
    let chat: ChatModel
    @Environment(AppModel.self) private var model
    @State private var note = ""

    var body: some View {
        Text("\(agentDisplayName(id: chat.page?.agent, in: model.state))'s plan").font(.headline)
        MarkdownText(text: ask.input["plan"]?.text ?? "")
        VStack(spacing: 8) {
            approve("Approve, accept edits", "acceptEdits", prominent: true)
            approve("Approve, ask before edits", "default")
            approve("Approve, auto mode", "auto")
        }
        TextField("What should change in the plan?", text: $note, axis: .vertical)
            .lineLimit(1...5).textFieldStyle(.roundedBorder)
        wide("Keep planning") { await chat.answer(ask, denial(note)) }
    }

    private func approve(_ title: String, _ mode: String, prominent: Bool = false) -> some View {
        wide(title, prominent: prominent) {
            await chat.answer(ask, ["decision": "allow", "mode": .string(mode)])
        }
    }
}

private struct QuestionCard: View {
    let ask: Ask
    let chat: ChatModel
    @State private var picks: [String: Set<String>] = [:]
    @State private var other: [String: String] = [:]

    var body: some View {
        ForEach(ask.questions) { q in
            VStack(alignment: .leading, spacing: 8) {
                Text(q.question).font(.headline)
                if q.multiSelect { Text("Pick as many as you like").font(.caption).foregroundStyle(.secondary) }
                ForEach(q.options, id: \.label) { option(q, $0) }
                TextField("Another answer", text: Binding(
                    get: { other[q.id] ?? "" },
                    set: {
                        other[q.id] = $0
                        if !q.multiSelect, !$0.isEmpty { picks[q.id] = [] }
                    }), axis: .vertical)
                    .lineLimit(1...4).textFieldStyle(.roundedBorder)
            }
        }
        wide("Send", prominent: true) {
            let answers = Dictionary(uniqueKeysWithValues: ask.questions.map { ($0.id, JSONValue.string(answer($0))) })
            await chat.answer(ask, ["decision": "allow", "answers": .object(answers)])
        }
        .disabled(ask.questions.contains { answer($0).isEmpty })
        wide("Skip") { await chat.answer(ask, ["decision": "deny"]) }
    }

    private func option(_ q: Ask.Question, _ o: Ask.Question.Option) -> some View {
        let on = picks[q.id]?.contains(o.label) == true
        return Button {
            if q.multiSelect { picks[q.id, default: []].formSymmetricDifference([o.label]) } else {
                picks[q.id] = [o.label]
                other[q.id] = ""
            }
        } label: {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                Image(systemName: on ? (q.multiSelect ? "checkmark.square.fill" : "largecircle.fill.circle")
                    : (q.multiSelect ? "square" : "circle")).foregroundStyle(.tint)
                VStack(alignment: .leading, spacing: 2) {
                    Text(o.label)
                    if let detail = o.detail { Text(detail).font(.footnote).foregroundStyle(.secondary) }
                }
                Spacer(minLength: 0)
            }
            .multilineTextAlignment(.leading).contentShape(.rect).padding(.vertical, 4)
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(on ? .isSelected : [])
    }

    /// As the page sends it: the labels picked, in the question's order, then what was typed.
    private func answer(_ q: Ask.Question) -> String {
        let typed = (other[q.id] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let picked = q.options.map(\.label).filter { picks[q.id]?.contains($0) == true }
        return (picked + (typed.isEmpty ? [] : [typed])).joined(separator: ", ")
    }
}

private func denial(_ message: String) -> [String: JSONValue] {
    let text = message.trimmingCharacters(in: .whitespacesAndNewlines)
    return text.isEmpty ? ["decision": "deny"] : ["decision": "deny", "message": .string(text)]
}

@ViewBuilder @MainActor
private func wide(
    _ title: String, prominent: Bool = false, role: ButtonRole? = nil, _ action: @escaping () async -> Void
) -> some View {
    let button = Button(role: role) { Task { await action() } } label: { Text(title).frame(maxWidth: .infinity) }
        .controlSize(.large)
    if prominent { button.buttonStyle(.borderedProminent) } else { button.buttonStyle(.bordered) }
}
