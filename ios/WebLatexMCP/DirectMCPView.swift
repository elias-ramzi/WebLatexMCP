import Observation
import SwiftUI

/// The small direct-MCP vertical slice. It is intentionally separate from the legacy REST model:
/// version-1 pairings keep the existing papers/chat/PDF screens while this preview is evaluated.
@MainActor @Observable
final class DirectMCPModel {
    struct Section: Identifiable, Equatable {
        let id: String
        let title: String
        let text: String
        let isError: Bool
    }

    let computer: Computer
    private let client: DirectMCPClient
    private(set) var sections: [Section] = []
    private(set) var busy = false
    private(set) var problem: String?
    private var generation = 0

    convenience init?(computer: Computer) {
        guard let raw = computer.directURL, let endpoint = URL(string: raw) else { return nil }
        self.init(computer: computer, client: DirectMCPClient(endpoint: endpoint, token: computer.token))
    }

    init(computer: Computer, client: DirectMCPClient) {
        self.computer = computer
        self.client = client
    }

    func refresh() async {
        guard !busy, !Task.isCancelled else { return }
        busy = true
        let own = generation
        defer { busy = false }
        var next: [Section] = []
        var succeeded = false
        var fatalProblem: String?
        for (id, title, tool) in [
            ("server", "Server", "server_info"),
            ("projects", "Projects", "list_projects"),
            ("chat", "Chat state", "chat_snapshot"),
        ] {
            guard !Task.isCancelled, own == generation else { return }
            do {
                let text = DirectMCPClient.truncate(try await client.call(tool))
                guard !Task.isCancelled, own == generation else { return }
                succeeded = true
                next.append(Section(id: id, title: title, text: text, isError: false))
            } catch is CancellationError {
                return
            } catch DirectMCPError.tool(let message) {
                guard !Task.isCancelled, own == generation else { return }
                next.append(Section(id: id, title: title, text: DirectMCPClient.truncate(message), isError: true))
            } catch {
                guard !Task.isCancelled, own == generation else { return }
                let message = DirectMCPClient.truncate(error.localizedDescription)
                next.append(Section(id: id, title: title, text: message, isError: true))
                fatalProblem = message
                break
            }
            guard own == generation else { return }
        }
        guard !Task.isCancelled, own == generation else { return }
        sections = next
        if let fatalProblem {
            problem = fatalProblem
        } else {
            problem = succeeded ? nil : "The direct-MCP computer did not answer."
        }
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
    @State private var refreshTask: Task<Void, Never>?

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
                        if section.isError {
                            Label {
                                Text(section.text)
                                    .textSelection(.enabled)
                                    .font(.callout.monospaced())
                            } icon: {
                                Image(systemName: "exclamationmark.triangle.fill")
                            }
                            .foregroundStyle(.orange)
                        } else {
                            Text(section.text)
                                .textSelection(.enabled)
                                .font(.callout.monospaced())
                        }
                    }
                }
                if model.busy {
                    HStack { ProgressView(); Text("Connecting…") }
                }
            }
            .navigationTitle(model.computer.name)
            .navigationBarTitleDisplayMode(.inline)
            .refreshable { await model.refresh() }
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("Refresh") {
                        refreshTask?.cancel()
                        refreshTask = Task { await model.refresh() }
                    }
                    .disabled(model.busy)
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Settings", systemImage: "gearshape") { settings = true }
                }
            }
            .task { await model.refresh() }
            .onDisappear {
                refreshTask?.cancel()
                refreshTask = nil
            }
            .sheet(isPresented: $settings) { SettingsView() }
        }
    }
}
