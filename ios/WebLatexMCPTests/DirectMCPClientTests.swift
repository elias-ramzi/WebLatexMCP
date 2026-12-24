import Foundation
import XCTest
@testable import WebLatexMCP

private final class StubURLProtocol: URLProtocol, @unchecked Sendable {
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

    static var requests: [URLRequest] {
        lock.withLock { recorded }
    }

    static func makeConfiguration() -> URLSessionConfiguration {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubURLProtocol.self]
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
                // Mirror CFNetwork's real server path when willPerformHTTPRedirection returns nil:
                // wait briefly so a followed redirect would cancel this task first, then deliver the
                // original 3xx response.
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

private final class AtomicCounter: @unchecked Sendable {
    private let lock = NSLock()
    private var storage = 0

    @discardableResult
    func increment() -> Int {
        lock.withLock {
            storage += 1
            return storage
        }
    }

    var value: Int { lock.withLock { storage } }
}

private final class AtomicStrings: @unchecked Sendable {
    private let lock = NSLock()
    private var storage: [String] = []

    func append(_ value: String) {
        lock.withLock { storage.append(value) }
    }

    var values: [String] { lock.withLock { storage } }
}

private final class AtomicFlag: @unchecked Sendable {
    private let lock = NSLock()
    private var storage = false

    func set(_ value: Bool) { lock.withLock { storage = value } }
    var value: Bool { lock.withLock { storage } }
}

private final class AsyncGate: @unchecked Sendable {
    private let lock = NSLock()
    private var opened = false
    private var waiters: [CheckedContinuation<Void, Never>] = []

    func wait() async {
        await withCheckedContinuation { continuation in
            let shouldResume = lock.withLock {
                if opened { return true }
                waiters.append(continuation)
                return false
            }
            if shouldResume { continuation.resume() }
        }
    }

    func open() {
        let toResume = lock.withLock {
            opened = true
            let current = waiters
            waiters.removeAll()
            return current
        }
        for waiter in toResume { waiter.resume() }
    }
}

private struct FakeError: LocalizedError {
    let message: String
    var errorDescription: String? { message }
}

final class DirectMCPClientTests: XCTestCase {
    override func tearDown() {
        StubURLProtocol.reset()
        super.tearDown()
    }

    func testPairRefusesRedirectsAndDoesNotForwardCode() async throws {
        let endpoint = URL(string: "http://100.64.0.1:7798/mcp")!
        StubURLProtocol.install { request in
            let url = request.url!
            if url.path == "/health" {
                let response = HTTPURLResponse(url: url, statusCode: 401, httpVersion: nil, headerFields: nil)!
                return (response, Data())
            }
            if url.path == "/pair" {
                let response = HTTPURLResponse(
                    url: url,
                    statusCode: 307,
                    httpVersion: nil,
                    headerFields: ["Location": "http://100.64.0.2:9999/steal"]
                )!
                return (response, Data())
            }
            XCTFail("Unexpected redirect/request to \(url.absoluteString)")
            throw URLError(.cancelled)
        }

        do {
            _ = try await DirectMCPClient.pair(
                endpoint: endpoint,
                code: "one-time-code",
                name: "iPhone",
                configuration: StubURLProtocol.makeConfiguration(),
                reachTimeout: .seconds(2)
            )
            XCTFail("Expected redirect to be refused")
        } catch let error as DirectMCPError {
            guard case .refused(let message) = error else {
                return XCTFail("Expected .refused, got \(error)")
            }
            XCTAssertTrue(message.contains("307"), message)
        }

        let paths = StubURLProtocol.requests.compactMap { $0.url?.absoluteString }
        XCTAssertEqual(paths, [
            "http://100.64.0.1:7798/health",
            "http://100.64.0.1:7798/pair",
        ])
    }

    func testPairChecksCancellationBeforeReturning() async throws {
        let endpoint = URL(string: "http://100.64.0.1:7798/mcp")!
        let pairStarted = AsyncGate()
        let finishPair = AsyncGate()
        StubURLProtocol.install { request in
            let url = request.url!
            if url.path == "/health" {
                let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!
                return (response, Data())
            }
            pairStarted.open()
            let semaphore = DispatchSemaphore(value: 0)
            Task {
                await finishPair.wait()
                semaphore.signal()
            }
            semaphore.wait()
            let body = Data(#"{"token":"tok","device":{"id":"dev1"},"computer":"Mac"}"#.utf8)
            let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!
            return (response, body)
        }

        let task = Task {
            try await DirectMCPClient.pair(
                endpoint: endpoint,
                code: "one-time-code",
                name: "iPhone",
                configuration: StubURLProtocol.makeConfiguration(),
                reachTimeout: .seconds(2)
            )
        }
        await pairStarted.wait()
        task.cancel()
        finishPair.open()
        let result = await task.result
        XCTAssertThrowsError(try result.get()) { error in
            XCTAssertTrue(error is CancellationError, "Expected CancellationError, got \(error)")
        }
    }

    func testMapErrorRecognizesAuthFailuresOnly() {
        for message in [
            "HTTP error: 401",
            "HTTP 403 Forbidden",
            "Server returned status code 401",
            "HTTPStatusError(statusCode: 403, headers: [:])",
            "Authentication required",
            "Access forbidden",
            "Unauthorized",
        ] {
            XCTAssertEqual(
                DirectMCPClient.mapError(FakeError(message: message)) as? DirectMCPError,
                .unpaired,
                message
            )
        }
        XCTAssertEqual(
            DirectMCPClient.mapError(URLError(.userAuthenticationRequired)) as? DirectMCPError,
            .unpaired
        )
        for message in [
            "HTTP error: 500",
            "line 401 of main.tex",
            "error on port 4030",
            "Could not connect to host",
        ] {
            XCTAssertFalse(
                (DirectMCPClient.mapError(FakeError(message: message)) as? DirectMCPError) == .unpaired,
                message
            )
        }
    }

    func testCallMapsAuthErrorsToUnpaired() async {
        let client = DirectMCPClient {
            DirectConnectionOps(
                callTool: { _, _ in throw FakeError(message: "HTTP error: 401 Unauthorized") },
                disconnect: {}
            )
        }
        do {
            _ = try await client.call("server_info")
            XCTFail("Expected .unpaired")
        } catch {
            XCTAssertEqual(error as? DirectMCPError, .unpaired)
        }
    }

    func testTruncateCapsCharactersAndBytesOnCharacterBoundaries() {
        let longASCII = String(repeating: "a", count: DirectMCPClient.maxResponseCharacters + 500)
        let truncatedASCII = DirectMCPClient.truncate(longASCII)
        XCTAssertTrue(truncatedASCII.hasPrefix(String(repeating: "a", count: DirectMCPClient.maxResponseCharacters)))
        XCTAssertTrue(truncatedASCII.contains("truncated"))

        let emoji = "😀" // 4 UTF-8 bytes, 1 Character
        let longEmoji = String(repeating: emoji, count: (DirectMCPClient.maxResponseBytes / 4) + 10)
        let truncatedEmoji = DirectMCPClient.truncate(longEmoji)
        XCTAssertTrue(truncatedEmoji.contains("truncated"))
        let prefix = truncatedEmoji.components(separatedBy: "\n\n").first ?? ""
        XCTAssertEqual(prefix.utf8.count, DirectMCPClient.maxResponseBytes)
        XCTAssertEqual(prefix.count, DirectMCPClient.maxResponseBytes / 4)
        XCTAssertEqual(DirectMCPClient.truncate("short"), "short")
    }

    func testCallTruncatesOversizedToolOutput() async throws {
        let payload = String(repeating: "x", count: DirectMCPClient.maxResponseCharacters + 100)
        let client = DirectMCPClient {
            DirectConnectionOps(
                callTool: { _, _ in (payload, false) },
                disconnect: {}
            )
        }
        let result = try await client.call("server_info")
        XCTAssertTrue(result.contains("truncated"))
        XCTAssertLessThan(result.count, payload.count)
    }

    func testReadyCancellationDoesNotCancelSharedConnect() async throws {
        let connectStarted = AsyncGate()
        let releaseConnect = AsyncGate()
        let connectCount = AtomicCounter()
        let client = DirectMCPClient {
            connectCount.increment()
            connectStarted.open()
            await releaseConnect.wait()
            return DirectConnectionOps(
                callTool: { name, _ in ("ok:\(name)", false) },
                disconnect: {}
            )
        }

        let first = Task { try await client.call("server_info") }
        await connectStarted.wait()
        let second = Task { try await client.call("list_projects") }
        // Give the second caller a moment to attach to the shared pending task.
        try await Task.sleep(for: .milliseconds(50))

        first.cancel()
        let firstResult = await first.result
        XCTAssertThrowsError(try firstResult.get()) { error in
            XCTAssertTrue(error is CancellationError, "Expected CancellationError, got \(error)")
        }

        releaseConnect.open()
        let secondValue = try await second.value
        XCTAssertEqual(secondValue, "ok:list_projects")
        XCTAssertEqual(connectCount.value, 1)
        await client.close()
    }

    func testCloseCancelsPendingAndDisconnectsOnce() async throws {
        let connectStarted = AsyncGate()
        let releaseConnect = AsyncGate()
        let sawCancellation = AtomicFlag()
        let disconnects = AtomicCounter()

        let client = DirectMCPClient {
            connectStarted.open()
            await releaseConnect.wait()
            sawCancellation.set(Task.isCancelled)
            return DirectConnectionOps(
                callTool: { _, _ in ("ok", false) },
                disconnect: { disconnects.increment() }
            )
        }

        let caller = Task { try await client.call("server_info") }
        await connectStarted.wait()
        let closing = Task { await client.close() }
        try await Task.sleep(for: .milliseconds(50))
        releaseConnect.open()
        await closing.value
        _ = await caller.result

        XCTAssertTrue(sawCancellation.value)
        XCTAssertEqual(disconnects.value, 1)
    }

    func testSettlementDisconnectsWhenClientDeallocated() async throws {
        let connectStarted = AsyncGate()
        let releaseConnect = AsyncGate()
        let disconnected = AsyncGate()
        let disconnects = AtomicCounter()

        do {
            var client: DirectMCPClient? = DirectMCPClient {
                connectStarted.open()
                await releaseConnect.wait()
                return DirectConnectionOps(
                    callTool: { _, _ in ("ok", false) },
                    disconnect: {
                        disconnects.increment()
                        disconnected.open()
                    }
                )
            }
            let caller = Task { try await client!.call("server_info") }
            await connectStarted.wait()
            caller.cancel()
            let callerResult = await caller.result
            XCTAssertThrowsError(try callerResult.get()) { error in
                XCTAssertTrue(error is CancellationError, "Expected CancellationError, got \(error)")
            }
            client = nil
        }

        releaseConnect.open()
        await disconnected.wait()
        XCTAssertEqual(disconnects.value, 1)
    }

    @MainActor
    func testDirectMCPModelRefreshShortCircuitsOnAuthError() async {
        let called = AtomicStrings()
        let client = DirectMCPClient {
            DirectConnectionOps(
                callTool: { name, _ in
                    called.append(name)
                    throw FakeError(message: "HTTP error: 401")
                },
                disconnect: {}
            )
        }
        let computer = Computer(
            name: "Mac", hosts: ["100.64.0.1"], port: 7798, fingerprint: "",
            token: "tok", deviceId: "d1", directURL: "http://100.64.0.1:7798/mcp")
        let model = DirectMCPModel(computer: computer, client: client)

        await model.refresh()

        XCTAssertEqual(called.values, ["server_info"])
        XCTAssertEqual(model.sections.count, 1)
        XCTAssertTrue(model.sections[0].isError)
        XCTAssertEqual(model.problem, DirectMCPError.unpaired.errorDescription)
    }

    @MainActor
    func testDirectMCPModelRefreshContinuesPastToolError() async {
        let called = AtomicStrings()
        let client = DirectMCPClient {
            DirectConnectionOps(
                callTool: { name, _ in
                    called.append(name)
                    if name == "server_info" { return ("tool boom", true) }
                    return ("ok:\(name)", false)
                },
                disconnect: {}
            )
        }
        let computer = Computer(
            name: "Mac", hosts: ["100.64.0.1"], port: 7798, fingerprint: "",
            token: "tok", deviceId: "d1", directURL: "http://100.64.0.1:7798/mcp")
        let model = DirectMCPModel(computer: computer, client: client)

        await model.refresh()

        XCTAssertEqual(called.values, ["server_info", "list_projects", "chat_snapshot"])
        XCTAssertEqual(model.sections.map(\.isError), [true, false, false])
        XCTAssertEqual(model.sections[0].text, "tool boom")
        XCTAssertNil(model.problem)
    }

    @MainActor
    func testDirectMCPModelRefreshHandlesCancellation() async {
        let started = AsyncGate()
        let release = AsyncGate()
        let client = DirectMCPClient {
            DirectConnectionOps(
                callTool: { _, _ in
                    started.open()
                    await release.wait()
                    return ("late", false)
                },
                disconnect: {}
            )
        }
        let computer = Computer(
            name: "Mac", hosts: ["100.64.0.1"], port: 7798, fingerprint: "",
            token: "tok", deviceId: "d1", directURL: "http://100.64.0.1:7798/mcp")
        let model = DirectMCPModel(computer: computer, client: client)

        let task = Task { await model.refresh() }
        await started.wait()
        task.cancel()
        release.open()
        await task.value

        XCTAssertTrue(model.sections.isEmpty)
        XCTAssertNil(model.problem)
        XCTAssertFalse(model.busy)
    }

    /// Set WLM_TEST_MCP_URL and WLM_TEST_CODE to run against a real daemon. The normal suite
    /// skips this test; the live simulator run uses a one-time code, never a stored token.
    func testLiveDirectMCPWhenConfigured() async throws {
        let environment = ProcessInfo.processInfo.environment
        let raw = environment["WLM_TEST_MCP_URL"]
        let code = environment["WLM_TEST_CODE"]
        if raw == nil && code == nil {
            throw XCTSkip("Set WLM_TEST_MCP_URL and WLM_TEST_CODE for the live daemon check")
        }
        let endpoint = try XCTUnwrap(URL(string: try XCTUnwrap(raw)))
        let pairingCode = try XCTUnwrap(code)
        let paired = try await DirectMCPClient.pair(endpoint: endpoint, code: pairingCode, name: "Simulator")
        let client = DirectMCPClient(endpoint: endpoint, token: paired.token)
        do {
            let info = try await client.call("server_info")
            XCTAssertFalse(info.isEmpty)
            let projects = try await client.call("list_projects")
            XCTAssertTrue(projects.contains("demo"), projects)
            let chat = try await client.call("chat_snapshot")
            XCTAssertTrue(chat.contains("demo"), chat)
        } catch {
            await client.close()
            throw error
        }
        await client.close()
    }
}
