import Foundation
import MCP

enum DirectMCPError: LocalizedError, Equatable {
    case invalidEndpoint
    case unreachable(String)
    case unpaired
    case refused(String)
    case tool(String)
    case closed
    case reset

    var errorDescription: String? {
        switch self {
        case .invalidEndpoint: "This direct-MCP address is not usable."
        case .unreachable(let name):
            "\(name) does not answer. Is `web-latex-mcp serve --tailscale` running, and is this phone on the same Tailscale network?"
        case .unpaired:
            "This phone is no longer authorized on the computer (its token was revoked or expired). Pair it again."
        case .refused(let message), .tool(let message): message
        case .closed: "The direct-MCP connection is closed."
        case .reset: "The direct-MCP session changed. Refresh to reconnect."
        }
    }
}

struct DirectPaired: Decodable {
    struct Device: Decodable { var id: String }
    var token: String
    var device: Device
    var computer: String?
}

struct DirectConnectionOps: Sendable {
    let callTool: @Sendable (String, [String: Value]) async throws -> (text: String, isError: Bool)
    let callJSON: @Sendable (String, [String: Value]) async throws -> (data: Data, text: String, isError: Bool)
    let disconnect: @Sendable () async -> Void

    init(
        callTool: @escaping @Sendable (String, [String: Value]) async throws -> (text: String, isError: Bool),
        callJSON: (@Sendable (String, [String: Value]) async throws -> (data: Data, text: String, isError: Bool))? = nil,
        disconnect: @escaping @Sendable () async -> Void
    ) {
        self.callTool = callTool
        self.callJSON = callJSON ?? { name, arguments in
            let answer = try await callTool(name, arguments)
            return (Data(answer.text.utf8), answer.text, answer.isError)
        }
        self.disconnect = disconnect
    }
}

/// A monotonic id travels with each client, so an old completion can never retire or publish a
/// newer connection (and no recyclable ObjectIdentifier is used as identity).
private struct DirectConnection: Sendable {
    let id: Int
    let ops: DirectConnectionOps
}

/// Refuses HTTP redirects so pairing codes and credentials are never forwarded to another location.
private final class RedirectRefusalDelegate: NSObject, URLSessionTaskDelegate, Sendable {
    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }
}

/// One-shot bridge allowing a single cancelled caller to stop waiting immediately without
/// cancelling a shared pending connect or resuming a CheckedContinuation twice.
private final class ReadyWaiter: @unchecked Sendable {
    private let lock = NSLock()
    private var continuation: CheckedContinuation<DirectConnection, Error>?
    private var earlyResult: Result<DirectConnection, Error>?
    private var resumed = false

    func install(_ continuation: CheckedContinuation<DirectConnection, Error>) {
        let pendingResult: Result<DirectConnection, Error>? = lock.withLock {
            if resumed { return nil }
            if let earlyResult {
                resumed = true
                self.earlyResult = nil
                return earlyResult
            }
            self.continuation = continuation
            return nil
        }
        if let pendingResult {
            continuation.resume(with: pendingResult)
        }
    }

    func resume(with result: Result<DirectConnection, Error>) {
        let cont: CheckedContinuation<DirectConnection, Error>? = lock.withLock {
            if resumed { return nil }
            if let continuation {
                resumed = true
                self.continuation = nil
                return continuation
            }
            if earlyResult == nil {
                earlyResult = result
            }
            return nil
        }
        cont?.resume(with: result)
    }
}

/// One direct Streamable-HTTP MCP connection. The token is added to every request by the
/// transport; it is never put in the URL, a log, or a tool argument.
actor DirectMCPClient {
    static let maxResponseCharacters = 65_536
    static let maxResponseBytes = 131_072
    private static let truncationNotice = "\n\n… (truncated; response exceeded display limit)"
    private static let authStatusPattern = #"(?i)\b(?:http(?:\s+error)?|status(?:\s*code)?|error|code)\s*[:=]?\s*(?:401|403)\b"#
    private static let authPhrasePattern = #"(?i)\b(?:unauthorized|authentication\s+required|access\s+forbidden|invalid\s+(?:bearer\s+)?token|token\s+revoked)\b"#

    private let endpoint: URL?
    private let token: String?
    private let sessionConfiguration: URLSessionConfiguration?
    private let makeOps: @Sendable () async throws -> DirectConnectionOps
    private var httpSession: URLSession?
    private var connection: DirectConnection?
    private var pending: Task<DirectConnection, Error>?
    private var pendingID: Int?
    private var nextConnectionID = 0
    private var closed = false
    private var closing: Task<Void, Never>?
    /// Settlement and invalidation work is tracked so close is a cleanup-completion barrier.
    private var cleanups: [UUID: Task<Void, Never>] = [:]
    /// Ensures each connection id is disconnected at most once even if close and settle overlap.
    private var disconnectedIDs: Set<Int> = []

    init(endpoint: URL, token: String, configuration: URLSessionConfiguration = .ephemeral) {
        let baseConfig = (configuration.copy() as? URLSessionConfiguration) ?? .ephemeral
        baseConfig.waitsForConnectivity = false
        baseConfig.requestCachePolicy = .reloadIgnoringLocalCacheData
        self.endpoint = endpoint
        self.token = token
        self.sessionConfiguration = baseConfig
        self.makeOps = {
            let transportConfig = (baseConfig.copy() as? URLSessionConfiguration) ?? .ephemeral
            transportConfig.waitsForConnectivity = false
            transportConfig.requestCachePolicy = .reloadIgnoringLocalCacheData
            let transport = HTTPClientTransport(
                endpoint: endpoint,
                configuration: transportConfig,
                requestModifier: { request in
                    var modified = request
                    modified.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
                    return modified
                })
            let client = Client(name: "WebLatexMCP-iOS", version: "1.0")
            do {
                try await client.connect(transport: transport)
                return DirectConnectionOps(
                    callTool: { name, arguments in
                        let answer = try await client.callTool(name: name, arguments: arguments)
                        let text = Self.extractText(from: answer.content)
                        return (text, answer.isError == true)
                    },
                    callJSON: { name, arguments in
                        let context: RequestContext<CallTool.Result> = try await client.callTool(
                            name: name, arguments: arguments)
                        let answer = try await context.value
                        let text = Self.extractText(from: answer.content)
                        let data: Data
                        if let structured = answer.structuredContent, structured != .null {
                            data = try JSONEncoder().encode(structured)
                        } else {
                            data = Data(text.utf8)
                        }
                        return (data, text, answer.isError == true)
                    },
                    disconnect: {
                        let sessionID = await transport.sessionID
                        await client.disconnect()
                        if let sessionID {
                            await Self.terminateRemoteSession(
                                endpoint: endpoint,
                                token: token,
                                sessionID: sessionID,
                                configuration: baseConfig
                            )
                        }
                    })
            } catch {
                let sessionID = await transport.sessionID
                await client.disconnect()
                await transport.disconnect()
                if let sessionID {
                    await Self.terminateRemoteSession(
                        endpoint: endpoint,
                        token: token,
                        sessionID: sessionID,
                        configuration: baseConfig
                    )
                }
                throw error
            }
        }
    }

    init(
        endpoint: URL,
        token: String,
        configuration: URLSessionConfiguration = .ephemeral,
        makeOps: @escaping @Sendable () async throws -> DirectConnectionOps
    ) {
        let baseConfig = (configuration.copy() as? URLSessionConfiguration) ?? .ephemeral
        baseConfig.waitsForConnectivity = false
        baseConfig.requestCachePolicy = .reloadIgnoringLocalCacheData
        self.endpoint = endpoint
        self.token = token
        self.sessionConfiguration = baseConfig
        self.makeOps = makeOps
    }

    init(makeOps: @escaping @Sendable () async throws -> DirectConnectionOps) {
        self.endpoint = nil
        self.token = nil
        self.sessionConfiguration = nil
        self.makeOps = makeOps
    }

    private static func extractText(from content: [Tool.Content]) -> String {
        content.map { item -> String in
            switch item {
            case .text(let text, _, _): return text
            default: return ""
            }
        }.filter { !$0.isEmpty }.joined(separator: "\n")
    }

    deinit {
        pending?.cancel()
    }

    /// Cap tool output on Character boundaries without scanning past the limit, keeping SwiftUI
    /// text selection responsive even if the server returns an oversized payload.
    static func truncate(
        _ text: String,
        maxCharacters: Int = maxResponseCharacters,
        maxBytes: Int = maxResponseBytes
    ) -> String {
        var chars = 0
        var bytes = 0
        var index = text.startIndex
        while index < text.endIndex {
            let chBytes = text[index].utf8.count
            if chars >= maxCharacters || bytes + chBytes > maxBytes {
                return String(text[..<index]) + truncationNotice
            }
            chars += 1
            bytes += chBytes
            index = text.index(after: index)
        }
        return text
    }

    static func mapError(_ error: Error) -> Error {
        if let direct = error as? DirectMCPError { return direct }
        if error is CancellationError || (error as? URLError)?.code == .cancelled {
            return CancellationError()
        }
        if let urlError = error as? URLError, urlError.code == .userAuthenticationRequired {
            return DirectMCPError.unpaired
        }
        let text = "\(error.localizedDescription) \(String(describing: error))"
        if text.range(of: authStatusPattern, options: .regularExpression) != nil
            || text.range(of: authPhrasePattern, options: .regularExpression) != nil
        {
            return DirectMCPError.unpaired
        }
        return error
    }

    static func terminateRemoteSession(
        endpoint: URL,
        token: String,
        sessionID: String,
        configuration: URLSessionConfiguration = .ephemeral
    ) async {
        let session = makeSession(configuration: configuration)
        defer { session.invalidateAndCancel() }
        var request = URLRequest(url: endpoint, timeoutInterval: 5)
        request.httpMethod = "DELETE"
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.setValue(sessionID, forHTTPHeaderField: "MCP-Session-Id")
        _ = try? await session.data(for: request)
    }

    private static func shouldInvalidate(on error: Error) -> Bool {
        if error is EncodingError || error is DecodingError { return false }
        let text = "\(error.localizedDescription) \(String(describing: error))"
        if text.contains("Server error: 503") || text.contains("Too many requests") {
            return false
        }
        return true
    }

    private static func makeSession(configuration: URLSessionConfiguration) -> URLSession {
        let config = (configuration.copy() as? URLSessionConfiguration) ?? .ephemeral
        config.waitsForConnectivity = false
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        return URLSession(configuration: config, delegate: RedirectRefusalDelegate(), delegateQueue: nil)
    }

    /// Trade the one-time code for a device token. This is deliberately not an MCP call: pairing
    /// happens before the phone has a credential, and the endpoint is only the `/pair` sibling of
    /// the `/mcp` URL carried by the version-2 link.
    static func pair(
        endpoint: URL,
        code: String,
        name: String,
        configuration: URLSessionConfiguration = .ephemeral,
        reachTimeout: Duration = .seconds(30)
    ) async throws -> DirectPaired {
        guard var parts = URLComponents(url: endpoint, resolvingAgainstBaseURL: false) else {
            throw DirectMCPError.invalidEndpoint
        }
        parts.path = "/pair"
        parts.query = nil
        parts.fragment = nil
        guard let url = parts.url else { throw DirectMCPError.invalidEndpoint }
        // As in version 1, give iOS's local-network question time to be answered. Only GET /health
        // is retried; the one-time-code POST below is always sent once, never blindly repeated.
        try await reach(endpoint: endpoint, within: reachTimeout, configuration: configuration)
        try Task.checkCancellation()
        var request = URLRequest(url: url, timeoutInterval: 20)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(["code": code, "name": name])
        let session = makeSession(configuration: configuration)
        defer { session.invalidateAndCancel() }
        let data: Data
        let response: URLResponse
        do {
            try Task.checkCancellation()
            (data, response) = try await session.data(for: request)
        } catch {
            if Task.isCancelled || error is CancellationError
                || (error as? URLError)?.code == .cancelled
            {
                throw CancellationError()
            }
            throw DirectMCPError.unreachable(endpoint.host ?? "The computer")
        }
        try Task.checkCancellation()
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        if (300..<400).contains(status) {
            throw DirectMCPError.refused(
                "The computer redirected the pairing request (error \(status)); refusing to forward the pairing code."
            )
        }
        guard (200..<300).contains(status) else {
            let message = (try? JSONDecoder().decode(ErrorBody.self, from: data))?.error
            throw DirectMCPError.refused(message ?? "The computer answered with error \(status).")
        }
        let paired: DirectPaired
        do {
            paired = try JSONDecoder().decode(DirectPaired.self, from: data)
        } catch {
            throw DirectMCPError.refused("The computer's pairing answer was not valid JSON.")
        }
        try Task.checkCancellation()
        return paired
    }

    private static func reach(
        endpoint: URL,
        within: Duration,
        configuration: URLSessionConfiguration
    ) async throws {
        let end = ContinuousClock.now + within
        while true {
            do {
                try await probe(endpoint, configuration: configuration)
                try Task.checkCancellation()
                return
            } catch {
                if error is DirectMCPError { throw error }
                if Task.isCancelled || error is CancellationError
                    || (error as? URLError)?.code == .cancelled
                {
                    throw CancellationError()
                }
                guard ContinuousClock.now < end else {
                    throw DirectMCPError.unreachable(endpoint.host ?? "The computer")
                }
                try await Task.sleep(for: .seconds(1))
            }
        }
    }

    /// Any HTTP answer proves reachability, including the expected unauthenticated 401.
    private static func probe(_ endpoint: URL, configuration: URLSessionConfiguration) async throws {
        guard var parts = URLComponents(url: endpoint, resolvingAgainstBaseURL: false) else {
            throw DirectMCPError.invalidEndpoint
        }
        parts.path = "/health"
        parts.query = nil
        parts.fragment = nil
        guard let url = parts.url else { throw DirectMCPError.invalidEndpoint }
        let session = makeSession(configuration: configuration)
        defer { session.invalidateAndCancel() }
        var request = URLRequest(url: url, timeoutInterval: 5)
        request.httpMethod = "GET"
        _ = try await session.data(for: request)
    }

    /// Build one connection off-actor.
    private func makeConnection(id: Int) -> Task<DirectConnection, Error> {
        let makeOps = self.makeOps
        return Task { () throws -> DirectConnection in
            DirectConnection(id: id, ops: try await makeOps())
        }
    }

    /// Return the one in-flight connection, if any, rather than creating a second client when two
    /// refreshes start together. Settlement is independent of caller cancellation.
    private func connect() async throws -> DirectConnection {
        if closed { throw DirectMCPError.closed }
        try Task.checkCancellation()
        if let connection { return connection }
        if let pending, let pendingID { return try await ready(pending, id: pendingID) }

        let id = nextConnectionID
        nextConnectionID += 1
        let task = makeConnection(id: id)
        pending = task
        pendingID = id
        startSettlement(task, id: id)
        return try await ready(task, id: id)
    }

    private static func awaitConnection(_ task: Task<DirectConnection, Error>) async throws -> DirectConnection {
        let waiter = ReadyWaiter()
        let observer = Task {
            waiter.resume(with: await task.result)
        }
        defer { observer.cancel() }
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                waiter.install(continuation)
            }
        } onCancel: {
            waiter.resume(with: .failure(CancellationError()))
        }
    }

    private func ready(_ task: Task<DirectConnection, Error>, id: Int) async throws -> DirectConnection {
        let connection = try await Self.awaitConnection(task)
        if closed { throw DirectMCPError.closed }
        // Settlement may already have cached the connection, or invalidation/close may have
        // retired its id. Never return a connection that is no longer current.
        guard pendingID == id || self.connection?.id == id else { throw DirectMCPError.reset }
        try Task.checkCancellation()
        if self.connection == nil { self.connection = connection }
        return connection
    }

    private func claimDisconnect(id: Int) -> Bool {
        disconnectedIDs.insert(id).inserted
    }

    private func disconnectOnce(_ connection: DirectConnection) async {
        guard claimDisconnect(id: connection.id) else { return }
        await connection.ops.disconnect()
    }

    private func startSettlement(_ task: Task<DirectConnection, Error>, id: Int) {
        let cleanupID = UUID()
        let cleanup = Task<Void, Never> { [weak self] in
            let result = await task.result
            guard let self else {
                if case .success(let connection) = result {
                    await connection.ops.disconnect()
                }
                return
            }
            await self.settle(result, id: id)
            await self.finishCleanup(cleanupID)
        }
        cleanups[cleanupID] = cleanup
    }

    private func settle(_ result: Result<DirectConnection, Error>, id: Int) async {
        switch result {
        case .success(let connection):
            let current = pendingID == id
            if current {
                pending = nil
                pendingID = nil
            }
            // Cache only if this completion is still current, or this exact connection was already
            // published. An invalidated/older completion disconnects without touching a newer one.
            let canCache = !closed && ((current && self.connection == nil) || self.connection?.id == id)
            if canCache { self.connection = connection }
            else { await disconnectOnce(connection) }
        case .failure:
            if pendingID == id {
                pending = nil
                pendingID = nil
            }
        }
    }

    private func finishCleanup(_ id: UUID) {
        cleanups.removeValue(forKey: id)
    }

    /// Forget exactly this broken transport session. Clearing its pending id lets the next call
    /// reconnect immediately, even when the old settlement has not run yet.
    private func invalidate(_ connection: DirectConnection) -> Task<Void, Never> {
        if pendingID == connection.id {
            pending = nil
            pendingID = nil
        }
        if self.connection?.id == connection.id { self.connection = nil }
        let shouldDisconnect = claimDisconnect(id: connection.id)
        let cleanupID = UUID()
        let cleanup = Task<Void, Never> { [weak self] in
            if shouldDisconnect {
                await connection.ops.disconnect()
            }
            await self?.finishCleanup(cleanupID)
        }
        cleanups[cleanupID] = cleanup
        return cleanup
    }

    /// Call a tool and return its text content. Ordinary tool refusals are returned as `isError`
    /// and do not reset the session; thrown transport failures do.
    func call(_ name: String, arguments: [String: Value] = [:]) async throws -> String {
        try Task.checkCancellation()
        let connection: DirectConnection
        do {
            connection = try await connect()
        } catch {
            throw Self.mapError(error)
        }
        do {
            let answer = try await connection.ops.callTool(name, arguments)
            try Task.checkCancellation()
            let text = Self.truncate(answer.text)
            if answer.isError { throw DirectMCPError.tool(text.isEmpty ? name : text) }
            return text
        } catch let error as DirectMCPError {
            throw error
        } catch {
            // Cancellation alone is not evidence of a broken session. A genuine transport error
            // still invalidates even when the caller is cancelled while it arrives.
            if error is CancellationError || (error as? URLError)?.code == .cancelled {
                throw CancellationError()
            }
            if Self.shouldInvalidate(on: error) {
                await invalidate(connection).value
            }
            if Task.isCancelled { throw CancellationError() }
            throw Self.mapError(error)
        }
    }

    /// Call a tool and return its JSON payload without display truncation. Prefers
    /// `structuredContent` when present, falling back to concatenated text content.
    func callJSON(_ name: String, arguments: [String: Value] = [:]) async throws -> Data {
        try Task.checkCancellation()
        let connection: DirectConnection
        do {
            connection = try await connect()
        } catch {
            throw Self.mapError(error)
        }
        do {
            let answer = try await connection.ops.callJSON(name, arguments)
            try Task.checkCancellation()
            if answer.isError {
                let rawMessage = answer.text.isEmpty ? String(decoding: answer.data, as: UTF8.self) : answer.text
                let message = Self.truncate(rawMessage)
                throw DirectMCPError.tool(message.isEmpty ? name : message)
            }
            return answer.data
        } catch let error as DirectMCPError {
            throw error
        } catch {
            if error is CancellationError || (error as? URLError)?.code == .cancelled {
                throw CancellationError()
            }
            if Self.shouldInvalidate(on: error) {
                await invalidate(connection).value
            }
            if Task.isCancelled { throw CancellationError() }
            throw Self.mapError(error)
        }
    }

    /// Perform an authenticated GET against the same Tailscale origin (`scheme`, `host`, `port`)
    /// as the MCP endpoint, refusing redirects and never passing tokens in query parameters.
    func data(path: String, query: [URLQueryItem] = [], timeout: TimeInterval = 30) async throws -> (status: Int, data: Data) {
        if closed { throw DirectMCPError.closed }
        try Task.checkCancellation()
        guard let endpoint, let token,
              var parts = URLComponents(url: endpoint, resolvingAgainstBaseURL: false),
              parts.scheme != nil, parts.host != nil
        else {
            throw DirectMCPError.invalidEndpoint
        }
        parts.user = nil
        parts.password = nil
        parts.percentEncodedPath = path.hasPrefix("/") ? path : "/\(path)"
        if !query.isEmpty {
            parts.queryItems = query
            parts.percentEncodedQuery = parts.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        } else {
            parts.query = nil
        }
        parts.fragment = nil
        guard let url = parts.url else { throw DirectMCPError.invalidEndpoint }
        var request = URLRequest(url: url, timeoutInterval: timeout)
        request.httpMethod = "GET"
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        let session: URLSession
        if let existing = httpSession {
            session = existing
        } else {
            let created = Self.makeSession(configuration: sessionConfiguration ?? .ephemeral)
            httpSession = created
            session = created
        }
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await session.data(for: request)
        } catch {
            if Task.isCancelled || error is CancellationError || (error as? URLError)?.code == .cancelled {
                throw CancellationError()
            }
            if (error as? URLError)?.code == .userAuthenticationRequired {
                throw DirectMCPError.unpaired
            }
            throw DirectMCPError.unreachable(endpoint.host ?? "The computer")
        }
        try Task.checkCancellation()
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        if status == 401 || status == 403 { throw DirectMCPError.unpaired }
        if (300..<400).contains(status) {
            throw DirectMCPError.refused("The computer redirected the request (error \(status)); refusing to follow.")
        }
        return (status, data)
    }

    /// All close callers await the same cleanup. The loop also picks up invalidations that finish
    /// while an earlier connection is being torn down; no new connection can start once closed.
    func close() async {
        if let closing {
            await closing.value
            return
        }
        closed = true
        let task = Task<Void, Never> { [weak self] in
            _ = await self?.performClose()
        }
        closing = task
        await task.value
    }

    private func performClose() async {
        if let httpSession {
            self.httpSession = nil
            httpSession.invalidateAndCancel()
        }
        while true {
            let previous = connection
            let pendingTask = pending
            let cleanupTasks = Array(cleanups.values)
            connection = nil
            pending = nil
            pendingID = nil
            if let pendingTask {
                pendingTask.cancel()
                if case .success(let pendingConnection) = await pendingTask.result {
                    await disconnectOnce(pendingConnection)
                }
            }
            if let previous { await disconnectOnce(previous) }
            for cleanup in cleanupTasks { await cleanup.value }
            if connection == nil && pending == nil && cleanups.isEmpty { return }
        }
    }
}

private struct ErrorBody: Decodable { var error: String }
