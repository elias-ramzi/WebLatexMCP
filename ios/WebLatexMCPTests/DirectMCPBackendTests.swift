import Foundation
import MCP
import XCTest
@testable import WebLatexMCP

private final class BackendStubURLProtocol: URLProtocol, @unchecked Sendable {
    typealias Handler = @Sendable (URLRequest) throws -> (HTTPURLResponse, Data)
    private static let lock = NSLock()
    private static var handler: Handler?
    private static var recorded: [URLRequest] = []
    private let stopLock = NSLock()
    private var stopped = false
    private var isStopped: Bool { stopLock.withLock { stopped } }

    static func install(_ handler: @escaping Handler) {
        lock.withLock {
            self.handler = handler
            recorded = []
        }
    }

    static func reset() {
        lock.withLock {
            handler = nil
            recorded = []
        }
    }

    static var requests: [URLRequest] { lock.withLock { recorded } }

    static func makeConfiguration() -> URLSessionConfiguration {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [BackendStubURLProtocol.self]
        return config
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let handler: Handler? = Self.lock.withLock {
            Self.recorded.append(request)
            return Self.handler
        }
        guard let handler else {
            client?.urlProtocol(self, didFailWithError: URLError(.badServerResponse))
            return
        }
        do {
            let (response, data) = try handler(request)
            if (300..<400).contains(response.statusCode),
               let location = response.value(forHTTPHeaderField: "Location"),
               let redirectURL = URL(string: location, relativeTo: request.url)?.absoluteURL
            {
                var redirected = URLRequest(url: redirectURL)
                redirected.httpMethod = request.httpMethod
                client?.urlProtocol(self, wasRedirectedTo: redirected, redirectResponse: response)
                DispatchQueue.global().asyncAfter(deadline: .now() + 0.05) { [weak self] in
                    guard let self, !self.isStopped else { return }
                    self.client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
                    self.client?.urlProtocol(self, didLoad: data)
                    self.client?.urlProtocolDidFinishLoading(self)
                }
                return
            }
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: data)
            client?.urlProtocolDidFinishLoading(self)
        } catch {
            client?.urlProtocol(self, didFailWithError: error)
        }
    }

    override func stopLoading() {
        stopLock.withLock { stopped = true }
    }
}

private final class CallRecorder: @unchecked Sendable {
    private let lock = NSLock()
    private var entries: [(name: String, args: [String: Value])] = []

    func record(_ name: String, _ args: [String: Value]) {
        lock.withLock { entries.append((name, args)) }
    }

    var all: [(name: String, args: [String: Value])] { lock.withLock { entries } }
}

final class DirectMCPBackendTests: XCTestCase {
    override func tearDown() {
        BackendStubURLProtocol.reset()
        super.tearDown()
    }

    func testDecodesAppStateWithUnconfiguredStatusAndExtraFields() async throws {
        let recorder = CallRecorder()
        let json = """
        {
          "version": "1.2.3",
          "computer": "MacBook",
          "agents": [{"id": "claude", "label": "Claude"}],
          "groups": [{"id": "g1", "name": "Drafts"}],
          "papers": [{
            "id": "paper-1",
            "title": "My Paper",
            "group": "g1",
            "labels": ["draft"],
            "mode": "local",
            "cloned": true,
            "status": "unconfigured"
          }],
          "sdk": {"ok": true}
        }
        """
        let client = DirectMCPClient {
            DirectConnectionOps(
                callTool: { _, _ in ("", false) },
                callJSON: { name, args in
                    recorder.record(name, args)
                    return (Data(json.utf8), json, false)
                },
                disconnect: {}
            )
        }
        let backend = DirectMCPBackend(client: client)
        let state = try await backend.state()
        backend.close()

        XCTAssertEqual(recorder.all.map(\.name), ["app_state"])
        XCTAssertEqual(state.version, "1.2.3")
        XCTAssertEqual(state.computer, "MacBook")
        XCTAssertEqual(state.groups, [.init(id: "g1", name: "Drafts")])
        XCTAssertEqual(state.papers.first?.status, .unconfigured)
        XCTAssertFalse(ChatStatus.unconfigured.isBusy)
        XCTAssertTrue(state.sdk.ok)
    }

    func testCallJSONDoesNotTruncateOversizedPayloads() async throws {
        let bigText = String(repeating: "a", count: DirectMCPClient.maxResponseCharacters + 1024)
        let json = #"{"text":"\#(bigText)"}"#
        let client = DirectMCPClient {
            DirectConnectionOps(
                callTool: { _, _ in (json, false) },
                callJSON: { _, _ in (Data(json.utf8), json, false) },
                disconnect: {}
            )
        }
        let data = try await client.callJSON("chat_read")
        await client.close()
        XCTAssertEqual(data.count, json.utf8.count)
    }

    func testDecodesChatReadAndMapsChatActionsAndAnswers() async throws {
        let recorder = CallRecorder()
        let chatJSON = """
        {
          "items": [{"k": "user", "text": "hello"}, {"k": "text", "text": "world"}],
          "next": 2,
          "epoch": "ep-1",
          "restart": false,
          "status": "working",
          "live": "writing...",
          "asks": [],
          "mode": "acceptEdits",
          "model": "opus",
          "effort": "high",
          "context": {"tokens": 1200, "window": 200000},
          "canCompact": true,
          "costUsd": 0.42,
          "queued": ["later"],
          "activeTool": "Bash",
          "agent": "claude"
        }
        """
        let client = DirectMCPClient {
            DirectConnectionOps(
                callTool: { _, _ in ("", false) },
                callJSON: { name, args in
                    recorder.record(name, args)
                    if name == "chat_read" {
                        return (Data(chatJSON.utf8), chatJSON, false)
                    }
                    return (Data(#"{"ok":true}"#.utf8), #"{"ok":true}"#, false)
                },
                disconnect: {}
            )
        }
        let backend = DirectMCPBackend(client: client)
        let page = try await backend.chat(paper: "My Paper", offset: 5, epoch: "ep-0")
        XCTAssertEqual(page.items, [.user("hello"), .text("world")])
        XCTAssertEqual(page.next, 2)
        XCTAssertEqual(page.epoch, "ep-1")
        XCTAssertEqual(page.status, .working)
        XCTAssertEqual(page.mode, "acceptEdits")
        XCTAssertEqual(page.model, "opus")
        XCTAssertEqual(page.effort, "high")
        XCTAssertEqual(page.context, .init(tokens: 1200, window: 200000))
        XCTAssertEqual(page.queued, ["later"])

        try await backend.chatAction(paper: "My Paper", action: .send("hi"))
        try await backend.chatAction(paper: "My Paper", action: .interrupt)
        try await backend.chatAction(paper: "My Paper", action: .reset)
        try await backend.chatAction(paper: "My Paper", action: .compact)
        try await backend.chatAction(paper: "My Paper", action: .setMode("plan"))
        try await backend.chatAction(paper: "My Paper", action: .setModel("sonnet"))
        try await backend.chatAction(paper: "My Paper", action: .setEffort("max"))
        try await backend.chatAction(paper: "My Paper", action: .setAgent("codex"))
        try await backend.answer(
            paper: "My Paper",
            body: ["id": "a1", "decision": "allow", "answers": .object(["Q": "A"])]
        )
        backend.close()

        XCTAssertEqual(recorder.all.map(\.name), [
            "chat_read", "chat_send", "chat_interrupt", "chat_reset", "chat_compact",
            "chat_configure", "chat_configure", "chat_configure", "chat_configure", "chat_answer",
        ])
        XCTAssertEqual(recorder.all[0].args, [
            "project": .string("My Paper"), "offset": .int(5), "epoch": .string("ep-0"),
        ])
        XCTAssertEqual(recorder.all[1].args, ["project": .string("My Paper"), "text": .string("hi")])
        XCTAssertEqual(recorder.all[5].args, ["project": .string("My Paper"), "mode": .string("plan")])
        XCTAssertEqual(recorder.all[6].args, ["project": .string("My Paper"), "model": .string("sonnet")])
        XCTAssertEqual(recorder.all[7].args, ["project": .string("My Paper"), "effort": .string("max")])
        XCTAssertEqual(recorder.all[8].args, ["project": .string("My Paper"), "agent": .string("codex")])
        XCTAssertEqual(recorder.all[9].args, [
            "project": .string("My Paper"),
            "id": .string("a1"),
            "decision": .string("allow"),
            "answers": .object(["Q": .string("A")]),
        ])
    }

    func testCommentCRUDAndPaperSyncDecodeCorrectly() async throws {
        let recorder = CallRecorder()
        let commentJSON = #"{"id":"c1","number":1,"page":2,"quote":"hello","rects":[[1,4,3,2]],"note":"fix"}"#
        let listJSON = #"{"comments":[\#(commentJSON)]}"#
        let syncJSON = #"{"action":"pulled","text":"ok","compiled":true,"compileText":""}"#

        let client = DirectMCPClient {
            DirectConnectionOps(
                callTool: { _, _ in ("", false) },
                callJSON: { name, args in
                    recorder.record(name, args)
                    switch name {
                    case "paper_sync": return (Data(syncJSON.utf8), syncJSON, false)
                    case "comment_list": return (Data(listJSON.utf8), listJSON, false)
                    case "comment_add", "comment_update": return (Data(commentJSON.utf8), commentJSON, false)
                    case "comment_delete": return (Data(#"{"deleted":true}"#.utf8), #"{"deleted":true}"#, false)
                    case "comment_undo": return (Data(#"{"restored":\#(commentJSON)}"#.utf8), "", false)
                    case "comments_send": return (Data(#"{"ok":true,"ids":["c1"]}"#.utf8), "", false)
                    default: return (Data(#"{"ok":true}"#.utf8), "", false)
                    }
                },
                disconnect: {}
            )
        }
        let backend = DirectMCPBackend(client: client)
        let sync = try await backend.pull(paper: "p1")
        XCTAssertEqual(sync.action, "pulled")
        XCTAssertEqual(sync.compiled, true)

        let list = try await backend.comments(paper: "p1")
        XCTAssertEqual(list.count, 1)
        XCTAssertEqual(list[0].id, "c1")

        let anchor = try XCTUnwrap(CommentAnchor(
            page: 2,
            box: CGRect(x: 0, y: 0, width: 100, height: 200),
            lines: [CGRect(x: 10, y: 100, width: 20, height: 10)],
            quote: "hello"
        ))
        let added = try await backend.addComment(paper: "p1", anchor: anchor, note: "fix")
        XCTAssertEqual(added.note, "fix")
        try await backend.editComment(paper: "p1", id: "c1", note: "better")
        try await backend.deleteComment(paper: "p1", id: "c1")
        try await backend.undoDeleteComment(paper: "p1")
        try await backend.sendComments(paper: "p1", ids: ["c1"])
        backend.close()

        XCTAssertEqual(recorder.all.map(\.name), [
            "paper_sync", "comment_list", "comment_add", "comment_update",
            "comment_delete", "comment_undo", "comments_send",
        ])
        XCTAssertEqual(recorder.all[6].args, [
            "project": .string("p1"),
            "ids": .array([.string("c1")]),
        ])
    }

    func testPDFVersionHandles404And200WithBearerAndRefusesRedirects() async throws {
        let endpoint = URL(string: "http://100.64.0.1:7798/mcp")!
        let backend = DirectMCPBackend(
            endpoint: endpoint,
            token: "secret-tok",
            configuration: BackendStubURLProtocol.makeConfiguration()
        )
        defer { backend.close() }

        BackendStubURLProtocol.install { request in
            XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer secret-tok")
            XCTAssertNil(request.url?.query)
            let url = request.url!
            let encodedPath = URLComponents(url: url, resolvingAgainstBaseURL: false)?.percentEncodedPath
            if encodedPath == "/pdf/My%20Thesis/version" {
                return (HTTPURLResponse(url: url, statusCode: 404, httpVersion: nil, headerFields: nil)!, Data())
            }
            XCTFail("Unexpected path: \(encodedPath ?? "nil")")
            throw URLError(.badURL)
        }
        let missing = try await backend.pdfVersion(paper: "My Thesis")
        XCTAssertNil(missing)

        BackendStubURLProtocol.install { request in
            let url = request.url!
            let encodedPath = URLComponents(url: url, resolvingAgainstBaseURL: false)?.percentEncodedPath
            if encodedPath == "/pdf/My%20Thesis/version" {
                return (HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!, Data("v42".utf8))
            }
            if encodedPath == "/pdf/My%20Thesis" {
                return (HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!, Data("%PDF-1.7".utf8))
            }
            throw URLError(.badURL)
        }
        let version = try await backend.pdfVersion(paper: "My Thesis")
        XCTAssertEqual(version, "v42")
        let pdf = try await backend.pdfData(paper: "My Thesis")
        XCTAssertEqual(pdf, Data("%PDF-1.7".utf8))

        BackendStubURLProtocol.install { request in
            let url = request.url!
            return (HTTPURLResponse(url: url, statusCode: 403, httpVersion: nil, headerFields: nil)!, Data())
        }
        do {
            _ = try await backend.pdfVersion(paper: "My Thesis")
            XCTFail("Expected .unpaired")
        } catch {
            XCTAssertEqual(error as? DirectMCPError, .unpaired)
        }

        BackendStubURLProtocol.install { request in
            let url = request.url!
            return (
                HTTPURLResponse(
                    url: url, statusCode: 302, httpVersion: nil,
                    headerFields: ["Location": "http://100.64.0.2:9999/steal"]
                )!,
                Data()
            )
        }
        do {
            _ = try await backend.pdfData(paper: "My Thesis")
            XCTFail("Expected redirect refusal")
        } catch let error as DirectMCPError {
            guard case .refused(let message) = error else {
                return XCTFail("Expected .refused, got \(error)")
            }
            XCTAssertTrue(message.contains("302"), message)
        }
    }

    func testURLPercentEncodedPathPropertyCheck() throws {
        // Ensure `percentEncodedPath` helper behavior for special project ids.
        XCTAssertEqual(pathSegment("thèse"), "th%C3%A8se")
        XCTAssertEqual(pathSegment("a&b+c%2F?#"), "a%26b%2Bc%252F%3F%23")
    }
}
