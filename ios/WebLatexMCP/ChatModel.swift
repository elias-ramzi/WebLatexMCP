import Observation
import SwiftUI

/// One paper's conversation, read from the computer a piece at a time while it is on screen.
@MainActor @Observable
final class ChatModel {
    struct Row: Identifiable, Equatable {
        /// Its place in the conversation, with the conversation's own mark: ids of one that was
        /// reset must not be taken for those of the next.
        let id: String
        let item: ChatItem
    }

    let paper: String
    private let connection: Connection
    private(set) var rows: [Row] = []
    /// A tool call's result, by the call's id: shown with the call, not as a row of its own.
    private(set) var results: [String: (text: String, error: Bool)] = [:]
    /// What Claude is doing, as of the last poll that changed something. Its items are in `rows`.
    private(set) var page: ChatPage?
    private(set) var problem: String?
    private(set) var sending = false
    /// Asks answered here that the computer may still list for a moment.
    private var answered: Set<String> = []
    private var offset = 0
    private var epoch: String?
    private var nudged = false

    init(paper: String, connection: Connection) {
        self.paper = paper
        self.connection = connection
    }

    var ask: Ask? { page?.asks.first { !answered.contains($0.id) } }
    var status: ChatStatus { page?.status ?? .off }

    /// Follow the conversation until cancelled. As often as the page does: half a second while
    /// Claude works.
    func follow() async {
        while !Task.isCancelled {
            await poll()
            let wait: Duration = problem != nil ? .seconds(4)
                : status.isBusy || status == .waiting ? .milliseconds(500) : .milliseconds(1500)
            let until = ContinuousClock.now + wait
            while ContinuousClock.now < until, !nudged, !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(100))
            }
            nudged = false
        }
    }

    private func poll() async {
        var query = ["paper": paper, "offset": String(offset)]
        if let epoch { query["epoch"] = epoch }
        do {
            take(try await connection.get("/api/chat", query))
            if problem != nil { problem = nil }
        } catch {
            if !Task.isCancelled, problem != error.localizedDescription { problem = error.localizedDescription }
        }
    }

    func take(_ new: ChatPage) {
        if new.restart == true {
            rows = []
            results = [:]
            offset = 0
        }
        epoch = new.epoch
        let first = new.next - new.items.count
        for (i, item) in new.items.enumerated() {
            switch item {
            case .result(let id, let text, let error): results[id] = (text, error)
            case .unknown: break
            default: rows.append(Row(id: "\(new.epoch ?? "")-\(first + i)", item: item))
            }
        }
        offset = new.next
        if !answered.isEmpty { answered.formIntersection(new.asks.map(\.id)) }
        // Most polls bring nothing. Setting an observed value redraws the screen even when it is the
        // same one, which closes an open menu, so it is set only when something changed.
        var now = new
        now.items = []
        now.restart = nil
        if now != page { page = now }
    }

    /// Returns whether the message was taken: the box keeps the text otherwise.
    func send(_ text: String) async -> Bool {
        await act(["text": .string(text)])
    }

    func interrupt() async { _ = await act(["interrupt": true]) }
    func reset() async { _ = await act(["reset": true]) }
    func set(_ key: String, _ value: String) async { _ = await act([key: .string(value)]) }

    func answer(_ ask: Ask, _ body: [String: JSONValue]) async {
        var body = body
        body["id"] = .string(ask.id)
        if await act(body, to: "/api/answer") { answered.insert(ask.id) }
    }

    private(set) var actionProblem: String?
    func clearActionProblem() { actionProblem = nil }

    private func act(_ body: [String: JSONValue], to path: String = "/api/chat") async -> Bool {
        sending = true
        defer { sending = false; nudged = true }
        do {
            try await connection.post(path, body.merging(["paper": .string(paper)]) { $1 })
            return true
        } catch {
            actionProblem = error.localizedDescription
            return false
        }
    }
}
