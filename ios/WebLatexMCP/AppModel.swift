import Foundation
import Observation
import SwiftUI

/// The paired computer and its papers. One paper's conversation is a `ChatModel`, its PDF a
/// `PDFModel`.
@MainActor @Observable
final class AppModel {
    private(set) var computer: Computer?
    private(set) var connection: Connection?
    /// The separate direct-MCP preview, present only for a version-2 pairing.
    private(set) var direct: DirectMCPModel?
    private(set) var state: AppState?
    /// Why the last refresh failed; `nil` once one works.
    private(set) var problem: ConnectionError?
    /// Papers being pulled.
    private(set) var pulling: Set<String> = []
    /// A pairing link, waiting for the person's word.
    var offered: PairingLink?
    var linkProblem: String?
    /// A short message over the screen.
    var notice: Notice?

    struct Notice: Equatable { var text: String; var ok: Bool; var id = UUID() }

    init() {
        use(ComputerStore.load())
        #if DEBUG
        // A build script can hand off a fresh link without copy/paste. This never calls `pair`:
        // the same confirmation sheet used for QR codes and deep links still requires approval.
        if let text = LaunchBootstrap.pairingURL(from: ProcessInfo.processInfo.environment) {
            open(text)
        }
        #endif
    }

    private func use(_ c: Computer?) {
        let previous = direct
        direct = nil
        if let previous { Task { await previous.close() } }
        connection?.close()
        computer = c
        if let c, c.directURL != nil {
            connection = nil
            direct = DirectMCPModel(computer: c)
        } else {
            connection = c.map { Connection($0) }
        }
        state = nil
        problem = nil
    }

    /// A scanned code, a pasted link, or one opened from the Camera app or a web page.
    func open(_ text: String) {
        do { offered = try PairingLink(text) } catch { linkProblem = error.localizedDescription }
    }

    private struct Paired: Decodable {
        struct Device: Decodable { var id: String }
        var token: String
        var device: Device
        var computer: String?
    }

    func pair(_ link: PairingLink, as phone: String) async throws {
        if let raw = link.directURL {
            guard let endpoint = URL(string: raw) else { throw DirectMCPError.invalidEndpoint }
            let answer = try await DirectMCPClient.pair(endpoint: endpoint, code: link.code, name: phone)
            let paired = Computer(
                name: answer.computer ?? link.name, hosts: link.hosts, port: link.port,
                fingerprint: "", token: answer.token, deviceId: answer.device.id, directURL: raw)
            try Task.checkCancellation()
            try ComputerStore.save(paired)
            use(paired)
            return
        }
        let to = Connection(.init(
            name: link.name, hosts: link.hosts, port: link.port, fingerprint: link.fingerprint, token: nil))
        defer { to.close() }
        try await to.reach(within: .seconds(30))
        let answer = try await to.post(
            "/pair", ["code": .string(link.code), "name": .string(phone)], as: Paired.self)
        let paired = Computer(
            name: answer.computer ?? link.name, hosts: link.hosts, port: link.port,
            fingerprint: link.fingerprint, token: answer.token, deviceId: answer.device.id)
        try Task.checkCancellation()
        try ComputerStore.save(paired)
        use(paired)
    }

    func unpair() {
        ComputerStore.clear()
        use(nil)
    }

    /// Keep the list current while it, or a paper, is on screen.
    func watch() async {
        while !Task.isCancelled {
            await refresh()
            try? await Task.sleep(for: .seconds(problem == nil ? 4 : 6))
        }
    }

    func refresh() async {
        guard let connection else { return }
        do {
            let new: AppState = try await connection.get("/api/state")
            guard connection === self.connection else { return }
            // Only when it changed: see `ChatModel.take`.
            if state != new { state = new }
            if problem != nil { problem = nil }
        } catch {
            guard !Task.isCancelled, connection === self.connection else { return }
            let now = error as? ConnectionError ?? .refused(0, error.localizedDescription)
            if problem != now { problem = now }
        }
    }

    func paper(_ id: String) -> Paper? { state?.papers.first { $0.id == id } }

    /// The paper's remote (Overleaf, GitHub…) into its clone, then a compile for the PDF.
    func pull(_ paper: Paper) async {
        guard let connection, !pulling.contains(paper.id) else { return }
        pulling.insert(paper.id)
        defer { pulling.remove(paper.id) }
        do {
            // A clone, then a compile from nothing: minutes, for a long paper.
            let r = try await connection.post(
                "/api/sync", ["paper": .string(paper.id)], timeout: 900, as: SyncResult.self)
            let (text, ok) = r.message(for: paper.name)
            notice = Notice(text: text, ok: ok)
        } catch {
            notice = Notice(text: "Pull failed: \(error.localizedDescription)", ok: false)
        }
        await refresh()
    }
}

/// `AppModel.notice`, shown at the top until it is read or a few seconds pass.
struct NoticeBanner: ViewModifier {
    /// A paper's bar holds its Chat | PDF switch: the message goes under it. The list's is empty there.
    var underBar = false
    @Environment(AppModel.self) private var model

    func body(content: Content) -> some View {
        content.overlay(alignment: .top) {
            if let notice = model.notice {
                Label(notice.text, systemImage: notice.ok ? "checkmark.circle.fill" : "exclamationmark.triangle.fill")
                    .font(.subheadline)
                    .foregroundStyle(notice.ok ? Color.primary : .orange)
                    .lineLimit(8)
                    .padding(12)
                    .background(.regularMaterial, in: .rect(cornerRadius: 12))
                    .shadow(color: .black.opacity(0.15), radius: 8, y: 2)
                    .padding(.horizontal).padding(.top, underBar ? 52 : 0)
                    .onTapGesture { model.notice = nil }
                    .accessibilityAddTraits(.isButton)
                    .accessibilityHint("Dismisses the message")
                    .transition(.move(edge: .top).combined(with: .opacity))
                    .task(id: notice.id) {
                        AccessibilityNotification.Announcement(notice.text).post()
                        try? await Task.sleep(for: .seconds(notice.ok ? 4 : 12))
                        if !Task.isCancelled { model.notice = nil }
                    }
            }
        }
        .animation(.snappy, value: model.notice)
    }
}
