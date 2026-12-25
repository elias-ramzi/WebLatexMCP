import SwiftUI

struct ChatView: View {
    let chat: ChatModel
    @Environment(AppModel.self) private var model
    @State private var draft = ""
    @State private var dictation = SpeechRecorder()
    @State private var voiceMode = false
    @FocusState private var typing: Bool

    private var agentName: String {
        agentDisplayName(id: chat.page?.agent, in: model.state)
    }

    private static let end = "end"

    var body: some View {
        ScrollViewReader { scroll in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 14) {
                    if chat.page == nil, chat.problem == nil { ProgressView().frame(maxWidth: .infinity) }
                    if isEmpty { intro }
                    ForEach(chat.rows) { row in
                        ChatRow(item: row.item, result: result(of: row.item)).equatable()
                    }
                    if let live = chat.page?.live, !live.isEmpty { MarkdownText(text: live).opacity(0.9) }
                    if let ask = chat.ask { AskCard(ask: ask, chat: chat).id(ask.id) }
                    if let problem = chat.problem {
                        Label(problem, systemImage: "wifi.exclamationmark").font(.subheadline).foregroundStyle(.orange)
                    } else if let error = chat.page?.error {
                        Label(error, systemImage: "exclamationmark.triangle").font(.subheadline).foregroundStyle(.red)
                    }
                    StatusLine(page: chat.page, agentName: agentName)
                    Color.clear.frame(height: 1).id(Self.end)
                }
                .padding()
            }
            // Opens at the end, and follows it while it is what is being read.
            .defaultScrollAnchor(.bottom)
            .scrollDismissesKeyboard(.interactively)
            .onChange(of: chat.ask?.id) { _, id in if id != nil { toEnd(scroll) } }
            .safeAreaInset(edge: .bottom, spacing: 0) { composer(scroll) }
        }
        .alert("Not sent", isPresented: Binding(
            get: { chat.actionProblem != nil }, set: { if !$0 { chat.clearActionProblem() } }
        )) { Button("OK") {} } message: { Text(chat.actionProblem ?? "") }
        .sheet(isPresented: $voiceMode) {
            VoiceModeSheet(
                chat: chat,
                paperName: model.paper(chat.paper)?.name ?? chat.paper,
                agentName: agentName
            )
        }
        .onDisappear { dictation.stop() }
    }

    private var isEmpty: Bool {
        chat.page != nil && chat.rows.isEmpty && chat.page?.live.isEmpty != false && chat.ask == nil
    }

    private func result(of item: ChatItem) -> ChatRow.Result? {
        guard case .tool(let call) = item, let r = chat.results[call.id] else { return nil }
        return .init(text: r.text, error: r.error)
    }

    private func toEnd(_ scroll: ScrollViewProxy) {
        withAnimation { scroll.scrollTo(Self.end, anchor: .bottom) }
    }

    private var intro: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(model.paper(chat.paper)?.name ?? chat.paper).font(.title2.bold())
            Text("\(agentName) works on this paper on your computer, with the same tools as there. Try:")
                .foregroundStyle(.secondary)
            ForEach([
                "Compile and tell me what the warnings mean", "Tighten the abstract to 150 words", "/review-writing",
            ], id: \.self) { idea in
                Button(idea) { draft = idea; typing = true }.buttonStyle(.bordered)
            }
            if let sdk = model.state?.sdk, !sdk.ok {
                Label("The chat is off: \(sdk.error ?? "")", systemImage: "exclamationmark.triangle")
                    .foregroundStyle(.orange)
            }
        }
        .padding(.vertical)
    }

    private func composer(_ scroll: ScrollViewProxy) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            if let voiceErr = dictation.error {
                Label(voiceErr, systemImage: "mic.slash").font(.caption).foregroundStyle(.orange)
            }
            ForEach(Array((chat.page?.queued ?? []).enumerated()), id: \.offset) { _, text in
                Label(text, systemImage: "clock").font(.caption).foregroundStyle(.secondary).lineLimit(1)
                    .accessibilityLabel("At \(agentName)'s next step: \(text)")
            }
            HStack(alignment: .bottom, spacing: 8) {
                Button {
                    Task {
                        if dictation.isListening {
                            dictation.stop()
                        } else {
                            await dictation.start(autoSubmit: false) { text in
                                draft = text
                            }
                        }
                    }
                } label: {
                    Image(systemName: dictation.isListening ? "mic.fill" : "mic")
                        .font(.body.weight(.semibold))
                        .foregroundStyle(dictation.isListening ? Color.red : .secondary)
                        .frame(width: 34, height: 34)
                        .background(
                            dictation.isListening ? Color.red.opacity(0.14) : Color(.secondarySystemBackground),
                            in: .circle
                        )
                }
                .accessibilityLabel(dictation.isListening ? "Stop dictation" : "Dictate message")

                TextField(placeholder, text: $draft, axis: .vertical)
                    .lineLimit(1...6).focused($typing)
                    .padding(.horizontal, 14).padding(.vertical, 9)
                    .background(Color(.secondarySystemBackground), in: .rect(cornerRadius: 20))

                if chat.status.isBusy, draft.isEmpty {
                    round("stop.fill", "Stop \(agentName)") { Task { await chat.interrupt() } }
                } else if draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    round("waveform", "Voice Mode") {
                        dictation.stop()
                        typing = false
                        voiceMode = true
                    }
                } else {
                    round("arrow.up", "Send") {
                        dictation.stop()
                        send(scroll)
                    }
                    .disabled(chat.sending)
                }
            }
        }
        .padding(.horizontal).padding(.vertical, 8)
        .background(.bar)
    }

    private var placeholder: String {
        if dictation.isListening { return "Listening…" }
        if chat.ask != nil { return "Answer \(agentName) above first" }
        return chat.status.isBusy ? "\(agentName) reads it at its next step" : "Ask \(agentName)"
    }

    private func round(_ icon: String, _ label: String, _ action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: icon).font(.body.bold()).frame(width: 28, height: 28)
        }
        .buttonStyle(.borderedProminent).buttonBorderShape(.circle).accessibilityLabel(label)
    }

    private func send(_ scroll: ScrollViewProxy) {
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        Task {
            guard await chat.send(text) else { return }
            if draft.trimmingCharacters(in: .whitespacesAndNewlines) == text {
                draft = ""
                typing = false  // room to read what Claude does, and for its cards
            }
            toEnd(scroll)
        }
    }
}

/// "1min 12s · Writing", under the conversation while the assistant works.
private struct StatusLine: View {
    let page: ChatPage?
    let agentName: String

    var body: some View {
        if let page, page.status.isBusy {
            TimelineView(.periodic(from: .now, by: 1)) { now in
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text(text(page, now.date)).font(.footnote).foregroundStyle(.secondary).monospacedDigit()
                }
            }
        }
    }

    private func text(_ page: ChatPage, _ now: Date) -> String {
        let what = page.status == .starting ? "Starting \(agentName)" : page.live.isEmpty ? "Working" : "Writing"
        guard let since = page.busySince else { return what }
        let s = max(0, Int(now.timeIntervalSince1970 - since / 1000))
        let time = s >= 3600 ? "\(s / 3600)h \(s / 60 % 60)min" : s >= 60 ? "\(s / 60)min \(s % 60)s" : "\(s)s"
        return "\(time)  ·  \(what)"
    }
}

/// One item of the conversation. Equatable, so that a poll redraws only what changed.
struct ChatRow: View, Equatable {
    struct Result: Equatable, Sendable { var text: String; var error: Bool }
    let item: ChatItem
    let result: Result?

    nonisolated static func == (a: Self, b: Self) -> Bool { a.item == b.item && a.result == b.result }

    var body: some View {
        switch item {
        case .user(let text), .command(let text):
            Text(text).textSelection(.enabled)
                .padding(.horizontal, 14).padding(.vertical, 9)
                .background(Color.accentColor.opacity(0.14), in: .rect(cornerRadius: 18))
                .frame(maxWidth: .infinity, alignment: .trailing).padding(.leading, 40)
                .accessibilityLabel("You: \(text)")
        case .text(let text): MarkdownText(text: text)
        case .thinking(let text): Fold(title: "Thinking", icon: "brain") { Text(text).italic() }
        case .note(let text):
            Text(text).font(.footnote).foregroundStyle(.secondary).frame(maxWidth: .infinity)
        case .tool(let call): ToolRow(call: call, result: result)
        case .result, .unknown: EmptyView()
        }
    }
}

/// A step Claude took: one line, which opens on its arguments and its result.
private struct ToolRow: View {
    let call: ChatItem.ToolCall
    let result: ChatRow.Result?

    var body: some View {
        Fold(title: call.name, detail: call.summary, icon: icon, tint: result?.error == true ? .red : .secondary) {
            ToolInput(tool: call.name, input: call.input)
            if let result, !result.text.isEmpty {
                Divider()
                CodeText(result.text).foregroundStyle(result.error ? Color.red : .primary)
            }
        }
    }

    private var icon: String {
        guard let result else { return "circle.dotted" }
        return result.error ? "xmark.circle" : "checkmark.circle"
    }
}

/// A line that opens on more.
private struct Fold<Content: View>: View {
    let title: String
    var detail = ""
    let icon: String
    var tint: Color = .secondary
    @ViewBuilder let content: Content
    @State private var open = false

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Button { withAnimation(.snappy) { open.toggle() } } label: {
                HStack(spacing: 8) {
                    Image(systemName: icon).foregroundStyle(tint)
                    Text(title).fontWeight(.medium).layoutPriority(1)
                    Text(detail).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
                    Spacer(minLength: 0)
                    Image(systemName: "chevron.right").font(.caption).foregroundStyle(.tertiary)
                        .rotationEffect(.degrees(open ? 90 : 0))
                }
                .font(.footnote).contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityValue(open ? "Open" : "Closed")
            if open {
                VStack(alignment: .leading, spacing: 8) { content }
                    .font(.footnote).textSelection(.enabled)
                    .padding(10).frame(maxWidth: .infinity, alignment: .leading)
                    .background(Color(.secondarySystemBackground), in: .rect(cornerRadius: 10))
            }
        }
    }
}

/// A call's arguments: an edit as what goes and what comes, the rest by name.
struct ToolInput: View {
    let tool: String
    let input: [String: JSONValue]

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach(input.keys.sorted { rank($0) < rank($1) }, id: \.self) { key in
                if let value = input[key] { field(key, value) }
            }
        }
    }

    /// What the call is about first, long texts last.
    private func rank(_ key: String) -> String {
        let first = ["command", "file_path", "path", "project", "description", "url", "old_string", "oldString",
                     "new_string", "newString"]
        return first.firstIndex(of: key).map { "0\($0)" } ?? "1\(key)"
    }

    @ViewBuilder private func field(_ key: String, _ value: JSONValue) -> some View {
        switch key {
        case "old_string", "oldString": change(value.text, "minus", .red)
        case "new_string", "newString": change(value.text, "plus", .green)
        case "edits" where value.array != nil:
            ForEach(Array((value.array ?? []).enumerated()), id: \.offset) { _, edit in
                if case .object(let parts) = edit { ToolInput(tool: tool, input: parts) } else { CodeText(edit.text) }
            }
        default:
            VStack(alignment: .leading, spacing: 2) {
                Text(key).font(.caption).foregroundStyle(.secondary)
                CodeText(value.text)
            }
        }
    }

    private func change(_ text: String, _ icon: String, _ color: Color) -> some View {
        HStack(alignment: .top, spacing: 6) {
            Image(systemName: icon).font(.caption2.bold()).foregroundStyle(color).padding(.top, 4)
                .accessibilityLabel(icon == "minus" ? "Removed" : "Added")
            CodeText(text.isEmpty ? "(nothing)" : text)
        }
        .padding(6).background(color.opacity(0.1), in: .rect(cornerRadius: 6))
    }
}

/// Monospaced text, cut where a phone has no use for more: one Text of 20 000 characters stutters.
struct CodeText: View {
    private let text: String
    private let cut: Int
    init(_ text: String) {
        self.text = String(text.prefix(4000))
        cut = max(0, text.count - 4000)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(text).font(.caption.monospaced()).frame(maxWidth: .infinity, alignment: .leading)
            if cut > 0 { Text("… \(cut) more characters, on the computer").font(.caption).foregroundStyle(.secondary) }
        }
    }
}
