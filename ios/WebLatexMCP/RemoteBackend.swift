import Foundation
import MCP

enum ChatAction: Equatable, Sendable {
    case send(String, viaVoice: Bool = false)
    case interrupt
    case reset
    case compact
    case setMode(String)
    case setModel(String)
    case setEffort(String)
    case setAgent(String)
}

protocol RemoteBackend: AnyObject, Sendable {
    var isDirectMCP: Bool { get }
    func close()
    func state() async throws -> AppState
    func pull(paper: String) async throws -> SyncResult
    func chat(paper: String, offset: Int, epoch: String?) async throws -> ChatPage
    func chatAction(paper: String, action: ChatAction) async throws
    func answer(paper: String, body: [String: JSONValue]) async throws
    func pdfVersion(paper: String) async throws -> String?
    func pdfData(paper: String) async throws -> Data
    func comments(paper: String) async throws -> [Comment]
    func addComment(paper: String, anchor: CommentAnchor, note: String) async throws -> Comment
    func editComment(paper: String, id: String, note: String) async throws
    func deleteComment(paper: String, id: String) async throws
    func undoDeleteComment(paper: String) async throws
    func sendComments(paper: String, ids: [String]) async throws
}

func backendErrorMessage(_ error: Error, isDirectMCP: Bool) -> String {
    if let direct = error as? DirectMCPError {
        return direct.errorDescription ?? error.localizedDescription
    }
    if let connection = error as? ConnectionError {
        return connection.errorDescription ?? error.localizedDescription
    }
    if isDirectMCP, let mapped = DirectMCPClient.mapError(error) as? DirectMCPError {
        return mapped.errorDescription ?? error.localizedDescription
    }
    return error.localizedDescription
}

/// Version-1 pairing backend backed by the existing HTTPS REST API.
final class LegacyRESTBackend: RemoteBackend, @unchecked Sendable {
    let isDirectMCP = false
    private let connection: Connection

    init(_ connection: Connection) {
        self.connection = connection
    }

    func close() {
        connection.close()
    }

    func state() async throws -> AppState {
        try await connection.get("/api/state")
    }

    func pull(paper: String) async throws -> SyncResult {
        try await connection.post("/api/sync", ["paper": .string(paper)], timeout: 900, as: SyncResult.self)
    }

    func chat(paper: String, offset: Int, epoch: String?) async throws -> ChatPage {
        var query = ["paper": paper, "offset": String(offset)]
        if let epoch { query["epoch"] = epoch }
        return try await connection.get("/api/chat", query)
    }

    func chatAction(paper: String, action: ChatAction) async throws {
        var body: [String: JSONValue] = ["paper": .string(paper)]
        switch action {
        case .send(let text, let viaVoice):
            body["text"] = .string(text)
            if viaVoice { body["viaVoice"] = true }
        case .interrupt: body["interrupt"] = true
        case .reset: body["reset"] = true
        case .compact: body["compact"] = true
        case .setMode(let value): body["mode"] = .string(value)
        case .setModel(let value): body["model"] = .string(value)
        case .setEffort(let value): body["effort"] = .string(value)
        case .setAgent(let value): body["agent"] = .string(value)
        }
        try await connection.post("/api/chat", body)
    }

    func answer(paper: String, body: [String: JSONValue]) async throws {
        try await connection.post("/api/answer", body.merging(["paper": .string(paper)]) { $1 })
    }

    func pdfVersion(paper: String) async throws -> String? {
        do {
            return String(decoding: try await connection.data("/p/\(pathSegment(paper))/version"), as: UTF8.self)
        } catch ConnectionError.refused(404, _) {
            return nil
        }
    }

    func pdfData(paper: String) async throws -> Data {
        try await connection.data("/p/\(pathSegment(paper))/pdf")
    }

    func comments(paper: String) async throws -> [Comment] {
        try await connection.get("/p/\(pathSegment(paper))/comments")
    }

    func addComment(paper: String, anchor: CommentAnchor, note: String) async throws -> Comment {
        try await connection.post("/p/\(pathSegment(paper))/comments", anchor.body(note: note), as: Comment.self)
    }

    func editComment(paper: String, id: String, note: String) async throws {
        try await connection.post(
            "/p/\(pathSegment(paper))/comments/\(pathSegment(id))/update", ["note": .string(note)])
    }

    func deleteComment(paper: String, id: String) async throws {
        try await connection.post("/p/\(pathSegment(paper))/comments/\(pathSegment(id))/delete", [:])
    }

    func undoDeleteComment(paper: String) async throws {
        try await connection.post("/p/\(pathSegment(paper))/comments/undo", [:])
    }

    func sendComments(paper: String, ids: [String]) async throws {
        try await connection.post("/api/comments/send", [
            "paper": .string(paper),
            "ids": .array(ids.map { .string($0) }),
        ])
    }
}

/// Version-2 pairing backend backed by direct-MCP tools plus authenticated `/pdf/` HTTP routes
/// on the same Tailscale origin.
final class DirectMCPBackend: RemoteBackend, @unchecked Sendable {
    let isDirectMCP = true
    private let client: DirectMCPClient

    init(endpoint: URL, token: String, configuration: URLSessionConfiguration = .ephemeral) {
        self.client = DirectMCPClient(endpoint: endpoint, token: token, configuration: configuration)
    }

    init(client: DirectMCPClient) {
        self.client = client
    }

    func close() {
        let client = self.client
        Task { await client.close() }
    }

    func state() async throws -> AppState {
        try decode(AppState.self, from: await client.callJSON("app_state"))
    }

    func pull(paper: String) async throws -> SyncResult {
        try decode(SyncResult.self, from: await client.callJSON("paper_sync", arguments: ["project": .string(paper)]))
    }

    func chat(paper: String, offset: Int, epoch: String?) async throws -> ChatPage {
        var args: [String: Value] = ["project": .string(paper), "offset": .int(offset)]
        if let epoch { args["epoch"] = .string(epoch) }
        return try decode(ChatPage.self, from: await client.callJSON("chat_read", arguments: args))
    }

    func chatAction(paper: String, action: ChatAction) async throws {
        let project = Value.string(paper)
        switch action {
        case .send(let text, let viaVoice):
            var args: [String: Value] = ["project": project, "text": .string(text)]
            if viaVoice { args["viaVoice"] = .bool(true) }
            _ = try await client.callJSON("chat_send", arguments: args)
        case .interrupt:
            _ = try await client.callJSON("chat_interrupt", arguments: ["project": project])
        case .reset:
            _ = try await client.callJSON("chat_reset", arguments: ["project": project])
        case .compact:
            _ = try await client.callJSON("chat_compact", arguments: ["project": project])
        case .setMode(let value):
            _ = try await client.callJSON("chat_configure", arguments: ["project": project, "mode": .string(value)])
        case .setModel(let value):
            _ = try await client.callJSON("chat_configure", arguments: ["project": project, "model": .string(value)])
        case .setEffort(let value):
            _ = try await client.callJSON("chat_configure", arguments: ["project": project, "effort": .string(value)])
        case .setAgent(let value):
            _ = try await client.callJSON("chat_configure", arguments: ["project": project, "agent": .string(value)])
        }
    }

    func answer(paper: String, body: [String: JSONValue]) async throws {
        var args = body.mapValues(Self.mcpValue)
        args["project"] = .string(paper)
        _ = try await client.callJSON("chat_answer", arguments: args)
    }

    func pdfVersion(paper: String) async throws -> String? {
        let (status, data) = try await client.data(path: "/pdf/\(pathSegment(paper))/version", timeout: 20)
        if status == 404 { return nil }
        guard (200..<300).contains(status) else {
            throw DirectMCPError.refused("The computer answered with error \(status).")
        }
        return String(decoding: data, as: UTF8.self)
    }

    func pdfData(paper: String) async throws -> Data {
        let (status, data) = try await client.data(path: "/pdf/\(pathSegment(paper))", timeout: 60)
        guard (200..<300).contains(status) else {
            throw DirectMCPError.refused("The computer answered with error \(status).")
        }
        return data
    }

    private struct CommentListResponse: Decodable { var comments: [Comment] }

    func comments(paper: String) async throws -> [Comment] {
        let data = try await client.callJSON("comment_list", arguments: ["project": .string(paper)])
        return try decode(CommentListResponse.self, from: data).comments
    }

    func addComment(paper: String, anchor: CommentAnchor, note: String) async throws -> Comment {
        let args: [String: Value] = [
            "project": .string(paper),
            "page": .int(anchor.page),
            "x": .double(anchor.x),
            "y": .double(anchor.y),
            "note": .string(note),
            "quote": .string(anchor.quote),
            "rects": .array(anchor.rects.map { .array($0.map(Value.double)) }),
        ]
        return try decode(Comment.self, from: await client.callJSON("comment_add", arguments: args))
    }

    func editComment(paper: String, id: String, note: String) async throws {
        _ = try await client.callJSON(
            "comment_update", arguments: ["project": .string(paper), "id": .string(id), "note": .string(note)])
    }

    func deleteComment(paper: String, id: String) async throws {
        _ = try await client.callJSON("comment_delete", arguments: ["project": .string(paper), "id": .string(id)])
    }

    func undoDeleteComment(paper: String) async throws {
        _ = try await client.callJSON("comment_undo", arguments: ["project": .string(paper)])
    }

    func sendComments(paper: String, ids: [String]) async throws {
        _ = try await client.callJSON("comments_send", arguments: [
            "project": .string(paper),
            "ids": .array(ids.map { .string($0) }),
        ])
    }

    private func decode<T: Decodable>(_ type: T.Type, from data: Data) throws -> T {
        try JSONDecoder().decode(type, from: data)
    }

    private static func mcpValue(_ json: JSONValue) -> Value {
        switch json {
        case .string(let v): .string(v)
        case .number(let v):
            v.isFinite && v == v.rounded() && abs(v) < 1e15 ? .int(Int(v)) : .double(v)
        case .bool(let v): .bool(v)
        case .array(let v): .array(v.map(mcpValue))
        case .object(let v): .object(v.mapValues(mcpValue))
        case .null: .null
        }
    }
}
