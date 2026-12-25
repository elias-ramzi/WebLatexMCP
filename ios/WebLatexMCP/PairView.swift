import SwiftUI
import VisionKit

/// The first screen: how to show the computer's code, and the camera to read it.
struct PairView: View {
    @Environment(AppModel.self) private var model
    @State private var scanning = false
    @State private var typing = false
    @State private var typed = ""

    private var canScan: Bool { DataScannerViewController.isSupported }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 24) {
                    VStack(spacing: 12) {
                        Image("Logo").resizable().frame(width: 88, height: 88).clipShape(.rect(cornerRadius: 20))
                            .accessibilityHidden(true)
                        Text("WebLatexMCP").font(.largeTitle.bold())
                        Text("Your papers and their assistant, from your phone. The work stays on your computer.")
                            .multilineTextAlignment(.center).foregroundStyle(.secondary)
                    }
                    .frame(maxWidth: .infinity)

                    VStack(alignment: .leading, spacing: 16) {
                        step(1, "On your computer, run:")
                        Text("npx web-latex-mcp ui --remote")
                            .font(.callout.monospaced()).textSelection(.enabled)
                            .padding(12).frame(maxWidth: .infinity, alignment: .leading)
                            .background(.quaternary.opacity(0.6), in: .rect(cornerRadius: 10))
                        step(2, "Put this phone on the same Wi-Fi, or on your Tailscale network.")
                        step(3, "Scan the code it shows. Settings → iPhone on the page shows a new one.")
                    }

                    VStack(alignment: .leading, spacing: 8) {
                        Text("For the direct-MCP preview over Tailscale, run this instead:")
                            .font(.callout)
                        Text("npx web-latex-mcp serve --tailscale")
                            .font(.callout.monospaced()).textSelection(.enabled)
                            .padding(12).frame(maxWidth: .infinity, alignment: .leading)
                            .background(.quaternary.opacity(0.6), in: .rect(cornerRadius: 10))
                        Text("Its version-2 code opens the read-only server, project and chat preview.")
                            .font(.caption).foregroundStyle(.secondary)
                    }

                    VStack(spacing: 12) {
                        if canScan {
                            Button { scanning = true } label: {
                                Label("Scan the code", systemImage: "qrcode.viewfinder").frame(maxWidth: .infinity)
                            }
                            .buttonStyle(.borderedProminent)
                        }
                        Button { typed = ""; typing = true } label: {
                            Text("Paste the link instead").frame(maxWidth: .infinity)
                        }
                        .buttonStyle(.bordered)
                    }
                    .controlSize(.large)
                }
                .padding(24)
            }
            .fullScreenCover(isPresented: $scanning) { ScannerScreen() }
            .alert("Pairing link", isPresented: $typing) {
                TextField("weblatex://pair?…", text: $typed)
                    .textInputAutocapitalization(.never).autocorrectionDisabled()
                Button("Cancel", role: .cancel) {}
                Button("Continue") { model.open(typed) }
            } message: {
                Text("Copy it from Settings → iPhone on your computer.")
            }
        }
    }

    private func step(_ n: Int, _ text: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            Text("\(n)").font(.headline).foregroundStyle(.tint).accessibilityLabel("Step \(n)")
            Text(text)
        }
    }
}

/// Asked before anything is sent: a link can come from any web page, and pairing hands this phone's
/// trust to the computer it names.
struct ConfirmPairing: View {
    let link: PairingLink
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var phone = UIDevice.current.name
    @State private var work: Task<Void, Never>?
    @State private var problem: String?

    private var pairing: Bool { work != nil }

    private var displayedDirectEndpoint: String? {
        guard let raw = link.directURL else { return nil }
        guard var parts = URLComponents(string: raw) else { return raw }
        if parts.port == nil { parts.port = link.port }
        return parts.string ?? raw
    }

    var body: some View {
        NavigationStack {
            Form {
                if pairing {
                    Label(
                        link.directURL != nil
                            ? "Looking for \(link.name) on your Tailscale or local network. If iOS asks, allow local network access."
                            : "Looking for \(link.name). If iOS asks, let WebLatexMCP use your local network.",
                        systemImage: "wifi")
                        .font(.callout)
                }
                if let problem { Text(problem).font(.callout).foregroundStyle(.red) }
                Section {
                    LabeledContent("Computer", value: link.name)
                    if let endpoint = displayedDirectEndpoint {
                        LabeledContent("Connection", value: "Direct MCP (v2)")
                        LabeledContent("Endpoint", value: endpoint)
                    } else {
                        LabeledContent("Address", value: link.hosts.joined(separator: ", "))
                    }
                } footer: {
                    Text("Pair only if this is your computer and you have just asked it for this code.")
                }
                Section {
                    TextField("This phone's name", text: $phone)
                } header: { Text("This phone's name") } footer: {
                    Text("Shown on the computer, where you can remove this phone.")
                }
                if let current = model.computer {
                    Label("It replaces \(current.name), the computer this phone uses now.", systemImage: "info.circle")
                }
            }
            .navigationTitle("Pair with \(link.name)?")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { work?.cancel(); dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    if pairing { ProgressView() } else {
                        Button("Pair", action: pair)
                            .disabled(phone.trimmingCharacters(in: .whitespaces).isEmpty)
                    }
                }
            }
        }
        .interactiveDismissDisabled(pairing)
        .presentationDetents([.medium, .large])
    }

    private func pair() {
        problem = nil
        work = Task {
            do {
                try await model.pair(link, as: phone)
                dismiss()
            } catch is CancellationError {
            } catch ConnectionError.unreachable(let name) {
                problem = ConnectionError.unreachable(name).localizedDescription
                    + " Check too that iOS lets the app through: Settings → Privacy & Security → Local Network."
            } catch { problem = error.localizedDescription }
            work = nil
        }
    }
}

/// The camera, until it reads one of our codes.
private struct ScannerScreen: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var problem: String?

    var body: some View {
        NavigationStack {
            CodeScanner { text in
                // Another QR code in view is no reason to stop looking.
                guard (try? PairingLink(text)) != nil || text.lowercased().hasPrefix("weblatex:") else { return false }
                dismiss()
                Task { @MainActor in
                    // The sheet cannot open over a cover that is still closing.
                    try? await Task.sleep(for: .milliseconds(600))
                    model.open(text)
                }
                return true
            } failed: { problem = $0 }
            .ignoresSafeArea()
            .overlay {
                if let problem {
                    ContentUnavailableView("The camera cannot be used", systemImage: "camera.fill",
                        description: Text(problem))
                        .background(.background)
                }
            }
            .navigationTitle("Scan the code")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } } }
        }
    }
}

private struct CodeScanner: UIViewControllerRepresentable {
    /// Returns whether the text was taken: the scanner then stops.
    let found: (String) -> Bool
    let failed: (String) -> Void

    func makeUIViewController(context: Context) -> DataScannerViewController {
        let scanner = DataScannerViewController(
            recognizedDataTypes: [.barcode(symbologies: [.qr])], isHighlightingEnabled: true)
        scanner.delegate = context.coordinator
        return scanner
    }

    func updateUIViewController(_ scanner: DataScannerViewController, context: Context) {
        guard !scanner.isScanning, !context.coordinator.done else { return }
        Task { @MainActor in
            do { try scanner.startScanning() } catch {
                failed("Allow it in Settings → WebLatexMCP → Camera, or paste the link instead.")
            }
        }
    }

    static func dismantleUIViewController(_ scanner: DataScannerViewController, coordinator: Coordinator) {
        scanner.stopScanning()
    }

    func makeCoordinator() -> Coordinator { Coordinator(found: found) }

    @MainActor
    final class Coordinator: NSObject, DataScannerViewControllerDelegate {
        let found: (String) -> Bool
        var done = false
        init(found: @escaping (String) -> Bool) { self.found = found }

        func dataScanner(
            _ scanner: DataScannerViewController, didAdd items: [RecognizedItem], allItems: [RecognizedItem]
        ) {
            for case .barcode(let code) in items where !done {
                if let text = code.payloadStringValue, found(text) {
                    done = true
                    scanner.stopScanning()
                }
            }
        }
    }
}
