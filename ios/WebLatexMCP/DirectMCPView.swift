import Observation
import SwiftUI

/// The small direct-MCP vertical slice. It is intentionally separate from the legacy REST model:
/// version-1 pairings keep the existing papers/chat/PDF screens while this preview is evaluated.
@MainActor @Observable
final class DirectMCPModel {
    struct Section: Identifiable {
        let id: String
        let title: String
        let text: String
    }

    let computer: Computer
    private let client: DirectMCPClient
    private(set) var sections: [Section] = []
    private(set) var busy = false
    private(set) var problem: String?
    private var generation = 0

    init?(computer: Computer) {
        guard let raw = computer.directURL, let endpoint = URL(string: raw) else { return nil }
        self.computer = computer
        client = DirectMCPClient(endpoint: endpoint, token: computer.token)
    }

    func refresh() async {
        guard !busy, !Task.isCancelled else { return }
        busy = true
        let own = generation
        defer { busy = false }
        var next: [Section] = []
        var succeeded = false
        for (id, title, tool) in [
            ("server", "Server", "server_info"),
            ("projects", "Projects", "list_projects"),
            ("chat", "Chat state", "chat_snapshot"),
        ] {
            guard !Task.isCancelled, own == generation else { return }
            do {
                let text = try await client.call(tool)
                succeeded = true
                next.append(Section(id: id, title: title, text: text))
            } catch {
                guard !Task.isCancelled, own == generation else { return }
                next.append(Section(id: id, title: title, text: error.localizedDescription))
            }
            guard own == generation else { return }
        }
        guard !Task.isCancelled, own == generation else { return }
        sections = next
        problem = succeeded ? nil : "The direct-MCP computer did not answer."
    }

    func close() async {
        generation += 1
        await client.close()
    }
}

struct DirectMCPView: View {
    @Environment(AppModel.self) private var app
    let model: DirectMCPModel
    @State private var settings = false

    var body: some View {
        NavigationStack {
            List {
                Section {
                    Text("Direct MCP preview over Tailscale. This read-only slice exposes server, project and chat state only; version-1 pairings keep the separate papers, chat and PDF screens.")
                        .font(.callout)
                        .foregroundStyle(.secondary)
                    if let problem = model.problem {
                        Label(problem, systemImage: "wifi.exclamationmark")
                            .foregroundStyle(.orange)
                    }
                }
                ForEach(model.sections) { section in
                    Section(section.title) {
                        Text(section.text)
                            .textSelection(.enabled)
                            .font(.callout.monospaced())
                    }
                }
                if model.busy {
                    HStack { ProgressView(); Text("Connecting…") }
                }
            }
            .navigationTitle(model.computer.name)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("Refresh") { Task { await model.refresh() } }
                        .disabled(model.busy)
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Settings", systemImage: "gearshape") { settings = true }
                }
            }
            .task { await model.refresh() }
            .sheet(isPresented: $settings) { SettingsView() }
        }
    }
}
