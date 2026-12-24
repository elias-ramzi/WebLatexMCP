import SwiftUI

/// The papers, in the computer's groups and order, with what each one's Claude is doing.
struct PapersView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.scenePhase) private var phase
    @State private var path: [String] = []
    @State private var settings = false
    @State private var search = ""

    var body: some View {
        NavigationStack(path: $path) {
            list
                .navigationTitle("Papers")
                .navigationDestination(for: String.self) { PaperView(paperID: $0) }
                .toolbar {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button("Settings", systemImage: "gearshape") { settings = true }
                    }
                }
        }
        .modifier(NoticeBanner(underBar: !path.isEmpty))
        .sheet(isPresented: $settings) { SettingsView() }
        // In the background the phone neither asks nor shows anything.
        .task(id: phase) { if phase == .active { await model.watch() } }
    }

    private var sections: [(id: String, name: String?, papers: [Paper])] {
        guard let state = model.state else { return [] }
        let shown = state.papers.filter {
            search.isEmpty || $0.name.localizedCaseInsensitiveContains(search)
                || $0.id.localizedCaseInsensitiveContains(search)
                || $0.labels.contains { $0.localizedCaseInsensitiveContains(search) }
        }
        let known = Set(state.groups.map(\.id))
        let groups = state.groups.map { g in (id: g.id, name: Optional(g.name), papers: shown.filter { $0.group == g.id }) }
        let rest = shown.filter { !known.contains($0.group ?? "") }
        return (groups + [(id: "", name: state.groups.isEmpty ? nil : "Other papers", papers: rest)])
            .filter { !$0.papers.isEmpty }
    }

    @ViewBuilder private var list: some View {
        if model.state == nil {
            if let problem = model.problem { unreachable(problem) } else { ProgressView("Connecting…") }
        } else {
            List {
                if let problem = model.problem { ProblemRow(problem: problem) }
                if let sdk = model.state?.sdk, !sdk.ok {
                    Label("The chat is off: \(sdk.error ?? "")", systemImage: "exclamationmark.triangle")
                        .font(.subheadline).foregroundStyle(.orange)
                }
                ForEach(sections, id: \.id) { section in
                    Section {
                        ForEach(section.papers) { PaperRow(paper: $0) }
                    } header: { if let name = section.name { Text(name) } }
                }
            }
            .searchable(text: $search, prompt: "Papers and labels")
            .refreshable { await model.refresh() }
            .overlay {
                if sections.isEmpty {
                    if search.isEmpty {
                        ContentUnavailableView("No papers yet", systemImage: "doc.text",
                            description: Text("Add one on your computer: it shows up here."))
                    } else { ContentUnavailableView.search(text: search) }
                }
            }
        }
    }

    private func unreachable(_ problem: ConnectionError) -> some View {
        ContentUnavailableView {
            Label("Not connected", systemImage: "wifi.exclamationmark")
        } description: {
            Text(problem.localizedDescription)
        } actions: {
            Button("Try again") { Task { await model.refresh() } }.buttonStyle(.borderedProminent)
            Button("Settings") { settings = true }
        }
    }
}

struct ProblemRow: View {
    let problem: ConnectionError
    var body: some View {
        Label(problem.localizedDescription, systemImage: "wifi.exclamationmark")
            .font(.subheadline).foregroundStyle(.orange)
    }
}

private struct PaperRow: View {
    let paper: Paper
    @Environment(AppModel.self) private var model

    var body: some View {
        NavigationLink(value: paper.id) {
            VStack(alignment: .leading, spacing: 4) {
                Text(paper.name).lineLimit(2)
                HStack(spacing: 8) {
                    if model.pulling.contains(paper.id) {
                        ProgressView().controlSize(.mini)
                        Text("Pulling…")
                    } else if paper.status != .off || paper.labels.isEmpty {
                        StatusLabel(status: paper.status, cloned: paper.cloned)
                    }
                    ForEach(paper.labels, id: \.self) { label in
                        Text(label).padding(.horizontal, 6).padding(.vertical, 1)
                            .background(.quaternary, in: .capsule)
                    }
                }
                .font(.caption).foregroundStyle(.secondary).lineLimit(1)
            }
        }
        .swipeActions(edge: .trailing) { if !paper.isLocal { pull.tint(.accentColor) } }
        .contextMenu { if !paper.isLocal { pull } }
    }

    private var pull: some View {
        Button("Pull", systemImage: "arrow.down.circle") { Task { await model.pull(paper) } }
            .disabled(model.pulling.contains(paper.id))
    }
}

/// What a paper's Claude is doing: a word beside the colour, never the colour alone.
struct StatusLabel: View {
    let status: ChatStatus
    var cloned = true

    var body: some View {
        HStack(spacing: 5) {
            Circle().fill(color).frame(width: 8, height: 8).accessibilityHidden(true)
            Text(text)
        }
    }

    private var color: Color {
        switch status {
        case .waiting: .orange
        case .working, .starting: .blue
        case .idle: .green
        case .off, .unknown: .gray.opacity(0.5)
        }
    }

    private var text: String {
        switch status {
        case .waiting: "Waiting for you"
        case .working: "Working"
        case .starting: "Starting"
        case .idle: "Idle"
        case .off, .unknown: cloned ? "Not started" : "Not cloned yet: pull it first"
        }
    }
}

struct SettingsView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var asking = false

    var body: some View {
        NavigationStack {
            Form {
                if let c = model.computer {
                    Section("Computer") {
                        LabeledContent("Name", value: c.name)
                        LabeledContent("Addresses", value: c.hosts.joined(separator: "\n"))
                        LabeledContent("Port", value: String(c.port))
                        if let direct = c.directURL {
                            LabeledContent("Direct MCP", value: direct)
                            LabeledContent("Device ID", value: c.deviceId)
                            if let problem = model.direct?.problem {
                                Label(problem, systemImage: "wifi.exclamationmark")
                                    .font(.subheadline).foregroundStyle(.orange)
                            }
                        } else {
                            if let version = model.state?.version { LabeledContent("web-latex-mcp", value: version) }
                            if let problem = model.problem { ProblemRow(problem: problem) }
                        }
                    }
                    Section {
                        Button("Unpair this phone", role: .destructive) { asking = true }
                            .confirmationDialog("Unpair from \(c.name)?", isPresented: $asking, titleVisibility: .visible) {
                                Button("Unpair", role: .destructive) { dismiss(); model.unpair() }
                            } message: { Text("Nothing changes on the computer. You can pair again at any time.") }
                    } footer: {
                        if c.directURL != nil {
                            Text("A lost direct-MCP phone is removed on the computer with npx web-latex-mcp daemon unpair <device-id>. Unpairing here only forgets the computer on this phone.")
                        } else {
                            Text("A lost phone is removed on the computer: Settings → iPhone on its page.")
                        }
                    }
                }
            }
            .navigationTitle("Settings")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
        }
    }
}
