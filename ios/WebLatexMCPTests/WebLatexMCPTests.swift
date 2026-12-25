import PDFKit
import XCTest
@testable import WebLatexMCP

final class PairingLinkTests: XCTestCase {
    private let key = Data(repeating: 0xFB, count: 32).base64URL

    private func link(_ changes: [String: String?] = [:]) -> String {
        var parts: [String: String?] = [
            "v": "1", "name": "My%20Mac%20%2B%20co", "port": "7797", "host": "192.168.1.20", "key": key, "code": "c0de",
        ]
        parts.merge(changes) { $1 }
        return "weblatex://pair?" + parts.compactMap { k, v in v.map { "\(k)=\($0)" } }.joined(separator: "&")
    }

    private func directLink(_ endpoint: String) -> String {
        var parts = URLComponents(string: "weblatex://pair")!
        parts.queryItems = [
            URLQueryItem(name: "v", value: "2"), URLQueryItem(name: "name", value: "My Mac"),
            URLQueryItem(name: "url", value: endpoint), URLQueryItem(name: "code", value: "c0de"),
        ]
        return parts.url!.absoluteString
    }

    func testReadsTheComputersLink() throws {
        let read = try PairingLink(" \(link())&host=my-mac.local\n")
        XCTAssertEqual(read.name, "My Mac + co")
        XCTAssertEqual(Set(read.hosts), ["192.168.1.20", "my-mac.local"])
        XCTAssertEqual(read.port, 7797)
        XCTAssertEqual(read.fingerprint, key)
        XCTAssertEqual(read.code, "c0de")
    }

    func testRefusesWhatIsNotOne() {
        func problem(_ text: String) -> PairingLink.Problem? {
            do { _ = try PairingLink(text); return nil } catch { return error as? PairingLink.Problem }
        }
        XCTAssertEqual(problem("https://example.org/pair?v=1"), .notALink)
        XCTAssertEqual(problem("weblatex://other?v=1"), .notALink)
        XCTAssertEqual(problem(link(["v": "3"])), .tooNew)
        for (field, value) in [
            ("host", nil), ("host", "a.example/x"), ("host", "user@a"), ("host", "a:80"), ("host", ""),
            ("key", nil), ("key", "short"), ("port", "0"), ("port", "70000"), ("code", nil), ("name", nil),
        ] as [(String, String?)] {
            XCTAssertEqual(problem(link([field: value])), .damaged, "\(field)=\(value ?? "nil")")
        }
    }

    func testReadsADirectMCPLink() throws {
        let read = try PairingLink(directLink("http://100.64.0.1:7798/mcp"))
        XCTAssertEqual(read.name, "My Mac")
        XCTAssertEqual(read.hosts, ["100.64.0.1"])
        XCTAssertEqual(read.port, 7798)
        XCTAssertEqual(read.directURL, "http://100.64.0.1:7798/mcp")
        XCTAssertEqual(read.code, "c0de")
        XCTAssertEqual(read.fingerprint, "")
        XCTAssertNil(try PairingLink(link()).directURL)
    }

    func testDirectEndpointNetworkRules() throws {
        #if targetEnvironment(simulator)
        XCTAssertEqual(
            try PairingLink(directLink("http://127.0.0.1:7798/mcp")).directURL,
            "http://127.0.0.1:7798/mcp")
        #else
        XCTAssertThrowsError(try PairingLink(directLink("http://127.0.0.1:7798/mcp")))
        #endif
        XCTAssertEqual(
            try PairingLink(directLink("https://mac.example.ts.net/mcp")).directURL,
            "https://mac.example.ts.net/mcp")
        XCTAssertEqual(try PairingLink(directLink("https://mac.example.ts.net/mcp")).port, 443)
        XCTAssertEqual(try PairingLink(directLink("http://100.64.0.1/mcp")).port, 80)
        XCTAssertEqual(
            try PairingLink(directLink("http://100.64.0.0:7798/mcp")).directURL,
            "http://100.64.0.0:7798/mcp")
        XCTAssertEqual(
            try PairingLink(directLink("http://100.127.255.255:7798/mcp")).directURL,
            "http://100.127.255.255:7798/mcp")
        XCTAssertThrowsError(try PairingLink(directLink("http://100.63.255.255:7798/mcp")))
        XCTAssertThrowsError(try PairingLink(directLink("http://100.128.0.0:7798/mcp")))
        XCTAssertThrowsError(try PairingLink(directLink("http://100.077.0.1:7798/mcp")))
        XCTAssertThrowsError(try PairingLink(directLink("http://100.064.0.1:7798/mcp")))
        #if targetEnvironment(simulator)
        XCTAssertThrowsError(try PairingLink(directLink("http://127.00.0.1:7798/mcp")))
        #endif
        XCTAssertThrowsError(try PairingLink(directLink("https://.ts.net/mcp")))
        XCTAssertThrowsError(try PairingLink(directLink("https://..ts.net/mcp")))
        XCTAssertThrowsError(try PairingLink(directLink("https://mac..ts.net/mcp")))
        XCTAssertThrowsError(try PairingLink(directLink("https://ts.net/mcp")))
        XCTAssertThrowsError(try PairingLink(directLink("http://mac.example.ts.net/mcp")))
        XCTAssertThrowsError(try PairingLink(directLink("https://example.ts.net.evil.org/mcp")))
    }

    func testRefusesUnsafeDirectEndpoints() {
        for endpoint in [
            "http://192.168.1.20:7798/mcp", "http://100.64.0.1:7798/other",
            "http://100.64.0.1:7798/mcp/",
            "http://user@100.64.0.1:7798/mcp", "http://100.64.0.1:7798/mcp?x=1",
            "http://100.64.0.1:7798/mcp#fragment", "https://example.org/mcp",
            "https://\(String(repeating: "a", count: 250)).ts.net/mcp",
        ] {
            XCTAssertThrowsError(try PairingLink(directLink(endpoint)), endpoint) { error in
                XCTAssertEqual(error as? PairingLink.Problem, .damaged, endpoint)
            }
        }
        XCTAssertThrowsError(try PairingLink("weblatex://pair?v=2&name=Mac&code=c0de"))
        XCTAssertThrowsError(try PairingLink("weblatex://pair?v=2&url=http%3A%2F%2F100.64.0.1%3A7798%2Fmcp&code=c0de"))
        XCTAssertThrowsError(try PairingLink("weblatex://pair?v=2&name=Mac&url=http%3A%2F%2F100.64.0.1%3A7798%2Fmcp"))
        let tooLong = String(repeating: "x", count: 101)
        let maxOK = String(repeating: "x", count: 100)
        XCTAssertNoThrow(try PairingLink(
            "weblatex://pair?v=2&name=\(maxOK)&url=http%3A%2F%2F100.64.0.1%3A7798%2Fmcp&code=\(maxOK)"))
        XCTAssertThrowsError(try PairingLink(
            "weblatex://pair?v=2&name=\(tooLong)&url=http%3A%2F%2F100.64.0.1%3A7798%2Fmcp&code=c0de"))
        XCTAssertThrowsError(try PairingLink(
            "weblatex://pair?v=2&name=Mac&url=http%3A%2F%2F100.64.0.1%3A7798%2Fmcp&code=\(tooLong)"))
    }

    func testLaunchBootstrapOnlyOffersANonEmptyPairingLink() {
        let url = "weblatex://pair?v=2&name=Mac&url=http%3A%2F%2F100.64.0.1%3A7798%2Fmcp&code=c0de"
        XCTAssertEqual(
            LaunchBootstrap.pairingURL(from: [LaunchBootstrap.pairingURLKey: "  \(url)\n"]),
            url)
        XCTAssertNil(LaunchBootstrap.pairingURL(from: [LaunchBootstrap.pairingURLKey: " \n"]))
        XCTAssertNil(LaunchBootstrap.pairingURL(from: ["SOME_OTHER_SETTING": url]))
    }

    func testComputerCodingKeepsDirectAndLegacyPairings() throws {
        let direct = Computer(
            name: "Mac", hosts: ["100.64.0.1"], port: 7798, fingerprint: "",
            token: "secret", deviceId: "abc123", directURL: "http://100.64.0.1:7798/mcp")
        XCTAssertEqual(try JSONDecoder().decode(Computer.self, from: JSONEncoder().encode(direct)), direct)
        let legacy = """
        {"name":"Mac","hosts":["192.168.1.20"],"port":7797,"fingerprint":"key",
        "token":"secret","deviceId":"abc123"}
        """
        XCTAssertNil(try JSONDecoder().decode(Computer.self, from: Data(legacy.utf8)).directURL)
    }

    func testBase64URLGoesBothWays() {
        for n in 0..<40 {
            let data = Data((0..<n).map { UInt8(($0 * 37 + 251) % 256) })
            XCTAssertEqual(Data(base64URL: data.base64URL), data)
        }
    }
}

final class ModelTests: XCTestCase {
    func testReadsAConversation() throws {
        let json = """
        {"items":[{"k":"user","text":"hi","t":"x"},{"k":"tool","id":"t1","name":"edit_file","summary":"main.tex",
        "input":{"path":"main.tex","edits":[{"oldString":"a","newString":"b"}],"n":3,"deep":{"on":true}},"t":"x"},
        {"k":"result","id":"t1","text":"ok","error":false},{"k":"something-new","x":1}],
        "next":4,"epoch":"e1","restart":false,"status":"waiting","live":"","mode":"default","queued":[],
        "asks":[{"id":"a1","kind":"question","tool":"AskUserQuestion","input":{"questions":[{"question":"Which?",
        "header":"H","multiSelect":true,"options":[{"label":"A","description":"A"},{"label":"B","description":"why"}]}]}}]}
        """
        let page = try JSONDecoder().decode(ChatPage.self, from: Data(json.utf8))
        XCTAssertEqual(page.items.count, 4)
        XCTAssertEqual(page.items[3], .unknown)
        guard case .tool(let call) = page.items[1] else { return XCTFail("not a tool call") }
        XCTAssertEqual(call.input["n"]?.text, "3")
        XCTAssertEqual(call.input["deep"]?["on"], .bool(true))
        let q = try XCTUnwrap(page.asks.first?.questions.first)
        XCTAssertTrue(q.multiSelect)
        XCTAssertEqual(q.options, [.init(label: "A", detail: nil), .init(label: "B", detail: "why")])
    }

    @MainActor
    func testARestartClearsTheOldConversation() throws {
        func page(_ json: String) throws -> ChatPage { try JSONDecoder().decode(ChatPage.self, from: Data(json.utf8)) }
        let connection = Connection(.init(name: "x", hosts: [], port: 1, fingerprint: "", token: nil))
        let backend = LegacyRESTBackend(connection)
        defer { backend.close() }
        let chat = ChatModel(paper: "p", backend: backend)
        let rest = #""status":"idle","live":"","asks":[],"mode":"default","queued":[]"#
        chat.take(try page(#"{"items":[{"k":"user","text":"1"},{"k":"text","text":"2"}],"next":2,"epoch":"a","# + rest + "}"))
        chat.take(try page(#"{"items":[{"k":"text","text":"3"}],"next":3,"epoch":"a","restart":false,"# + rest + "}"))
        XCTAssertEqual(chat.rows.map(\.item), [.user("1"), .text("2"), .text("3")])
        XCTAssertEqual(Set(chat.rows.map(\.id)).count, 3)
        let old = chat.rows[0].id
        chat.take(try page(#"{"items":[{"k":"user","text":"new"}],"next":1,"epoch":"b","restart":true,"# + rest + "}"))
        XCTAssertEqual(chat.rows.map(\.item), [.user("new")])
        XCTAssertNotEqual(chat.rows[0].id, old)
    }

    func testAPaperIdIsOneSegmentOfAPath() {
        XCTAssertEqual(pathSegment("My Thesis"), "My%20Thesis")
        XCTAssertEqual(pathSegment("thèse"), "th%C3%A8se")
        XCTAssertEqual(pathSegment("a&b+c%2F?#"), "a%26b%2Bc%252F%3F%23")
    }

    func testAModelsFamily() {
        XCTAssertEqual(modelFamily("claude-opus-5-5"), "opus")
        XCTAssertEqual(modelFamily(nil), "")
    }
}

final class MarkdownTests: XCTestCase {
    private func kinds(_ text: String) -> [(MarkdownBlock.Kind, String)] {
        MarkdownBlock.parse(text).map { ($0.kind, String($0.text.characters)) }
    }

    func testBlocks() {
        let got = kinds("""
        # Title

        Some **bold** and `code`.

        - one
          - inner
        - two

          more

        1. first

        ```tex
        \\section{A}

        $x_i$
        ```

        > quoted
        """)
        XCTAssertEqual(got.map(\.1), [
            "Title", "Some bold and code.", "one", "inner", "two", "more", "first", "\\section{A}\n\n$x_i$", "quoted",
        ])
        XCTAssertEqual(got.map(\.0), [
            .heading(1), .paragraph, .item(depth: 0, marker: "•"), .item(depth: 1, marker: "•"),
            .item(depth: 0, marker: "•"), .item(depth: 0, marker: nil), .item(depth: 0, marker: "1."), .code, .quote,
        ])
    }

    func testATableIsOneBlock() {
        let got = MarkdownBlock.parse("| a | b |\n|---|---|\n| 1 | **2** |\n| 3 | |\n\nafter")
        XCTAssertEqual(got.count, 2)
        guard case .table(let rows) = got[0].kind else { return XCTFail("not a table") }
        XCTAssertEqual(rows.prefix(2).map { $0.map { String($0.characters) } }, [["a", "b"], ["1", "2"]])
        XCTAssertEqual(rows.count, 3)
    }

    func testMathStaysAsWritten() {
        for text in [
            "We have $x_{i} + y_{j}$ and $a^*b^*$.", "a set $\\{x \\mid x_1\\}$", "inline \\(a^*b^*\\) here",
            "$$a * b$$", "It costs $5 and $6.",
        ] { XCTAssertEqual(kinds(text).map(\.1), [text]) }
        XCTAssertEqual(kinds("$$\n- x * y\n+ z\n$$").count, 1)
        // code is not math, and what is around math is still Markdown
        XCTAssertEqual(kinds("`$a*b*$` and **$c*d*$**").map(\.1), ["$a*b*$ and $c*d*$"])
        XCTAssertEqual(kinds("```\n$a_*$\n```").map(\.1), ["$a_*$"])
    }
}

final class CommentAnchorTests: XCTestCase {
    /// As `selectionAnchor` in `src/services/viewer.ts`: points from the crop box's top left.
    func testMeasuresFromThePagesTopLeft() throws {
        let box = CGRect(x: 10, y: 20, width: 600, height: 800)
        let a = try XCTUnwrap(CommentAnchor(
            page: 2, box: box,
            lines: [CGRect(x: 110, y: 700, width: 50, height: 12), .zero, CGRect(x: 60, y: 686, width: 90, height: 12)],
            quote: " two lines\n"))
        XCTAssertEqual([a.x, a.y], [100, 108])
        XCTAssertEqual(a.rects, [[110, 712, 160, 700], [60, 698, 150, 686]])
        XCTAssertEqual(a.quote, "two lines")
        XCTAssertNil(CommentAnchor(page: 1, box: box, lines: [], quote: "x"))
        XCTAssertNil(CommentAnchor(page: 1, box: box, lines: [box], quote: " "))
    }
}

final class TransportTests: XCTestCase {
    /// iOS refuses a certificate no authority signed, whatever the app says of it, outside the
    /// ranges Info.plist names. Plain HTTP is refused under the same rule and at once, so it shows
    /// which addresses are in them without a server there: only the error's kind matters.
    func testWhereTheAppMayJudgeACertificateItself() async {
        func refusedByPolicy(_ host: String) async -> Bool {
            let request = URLRequest(url: URL(string: "http://\(host):9/")!, timeoutInterval: 2)
            do { _ = try await URLSession(configuration: .ephemeral).data(for: request); return false } catch {
                return (error as? URLError)?.code == .appTransportSecurityRequiresSecureConnection
            }
        }
        for host in ["127.0.0.1", "192.168.250.250", "10.255.255.1", "no-such-mac.local", "100.64.0.1", "100.127.255.1"] {
            let refused = await refusedByPolicy(host)
            XCTAssertFalse(refused, host)
        }
        let outside = await refusedByPolicy("203.0.113.1.nip.example")
        XCTAssertTrue(outside)
    }

    /// Pairing waits for the user's answer to iOS's question about the local network.
    func testKeepsLookingForAWhileAndStopsWhenTold() async throws {
        // Nothing listens there: each attempt is refused at once.
        let to = Connection(.init(name: "mac", hosts: ["127.0.0.1"], port: 9, fingerprint: "none", token: nil))
        defer { to.close() }
        let start = ContinuousClock.now
        do {
            try await to.reach(within: .seconds(2))
            XCTFail("nothing is there")
        } catch { XCTAssertEqual(error as? ConnectionError, .unreachable("mac")) }
        XCTAssertGreaterThanOrEqual(ContinuousClock.now - start, .seconds(2))

        let looking = Task { try await to.reach(within: .seconds(60)) }
        try await Task.sleep(for: .milliseconds(300))
        looking.cancel()
        let end = await looking.result
        XCTAssertThrowsError(try end.get()) { XCTAssertTrue($0 is CancellationError, "\($0)") }
        XCTAssertLessThan(ContinuousClock.now - start, .seconds(20))
    }
}
