import SwiftUI

/// The phone's side of `web-latex-mcp ui --remote`: a remote control. The papers, git, LaTeX and
/// Claude all stay on the computer; see docs/iphone.md.
@main
struct WebLatexMCPApp: App {
    @State private var model = AppModel()

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(model)
                .onOpenURL { model.open($0.absoluteString) }
        }
    }
}

struct RootView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        @Bindable var model = model
        Group {
            if model.computer == nil {
                PairView()
            } else if model.computer?.directURL != nil {
                if let direct = model.direct {
                    DirectMCPView(model: direct)
                } else {
                    NavigationStack {
                        ContentUnavailableView {
                            Label("Invalid direct-MCP pairing", systemImage: "wifi.exclamationmark")
                        } description: {
                            Text("This saved direct-MCP address cannot be used. Unpair this phone and scan a new version-2 code.")
                        } actions: {
                            Button("Unpair", role: .destructive) { model.unpair() }
                                .buttonStyle(.borderedProminent)
                        }
                        .navigationTitle(model.computer?.name ?? "WebLatexMCP")
                        .navigationBarTitleDisplayMode(.inline)
                    }
                }
            } else {
                PapersView()
            }
        }
        .sheet(item: $model.offered) { ConfirmPairing(link: $0) }
        .alert("Pairing", isPresented: $model.linkProblem.isPresent(), presenting: model.linkProblem) { _ in
            Button("OK") {}
        } message: { Text($0) }
    }
}

extension Binding {
    /// Whether an optional holds a value, for `alert(isPresented:)`; setting false clears it.
    func isPresent<T>() -> Binding<Bool> where Value == T? {
        Binding<Bool>(get: { wrappedValue != nil }, set: { if !$0 { wrappedValue = nil } })
    }
}
