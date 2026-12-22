import Foundation
import MCP

enum DirectMCPError: LocalizedError {
    case invalidEndpoint
    case unreachable(String)
    case refused(String)
    case tool(String)
    case closed
    case reset

    var errorDescription: String? {
        switch self {
        case .invalidEndpoint: "This direct-MCP address is not usable."
        case .unreachable(let name):
            "\(name) does not answer. Is `web-latex-mcp serve --tailscale` running, and is this phone on the same Tailscale network?"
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

/// A monotonic id travels with each client, so an old completion can never retire or publish a
/// newer connection (and no recyclable ObjectIdentifier is used as identity).
private struct DirectConnection: Sendable {
    let id: Int
    let client: Client
}

/// One direct Streamable-HTTP MCP connection. The token is added to every request by the
/// transport; it is never put in the URL, a log, or a tool argument.
actor DirectMCPClient {
    private let endpoint: URL
    private let token: String
    private var connection: DirectConnection?
    private var pending: Task<DirectConnection, Error>?
    private var pendingID: Int?
    private var nextConnectionID = 0
    private var closed = false
    private var closing: Task<Void, Never>?
    /// Settlement and invalidation work is tracked so close is a cleanup-completion barrier.
    private var cleanups: [UUID: Task<Void, Never>] = [:]

    init(endpoint: URL, token: String) {
        self.endpoint = endpoint
        self.token = token
    }

    /// Trade the one-time code for a device token. This is deliberately not an MCP call: pairing
    /// happens before the phone has a credential, and the endpoint is only the `/pair` sibling of
    /// the `/mcp` URL carried by the version-2 link.
    static func pair(endpoint: URL, code: String, name: String) async throws -> DirectPaired {
        guard var parts = URLComponents(url: endpoint, resolvingAgainstBaseURL: false) else {
            throw DirectMCPError.invalidEndpoint
        }
        parts.path = "/pair"
        parts.query = nil
        parts.fragment = nil
        guard let url = parts.url else { throw DirectMCPError.invalidEndpoint }
        // As in version 1, give iOS's local-network question time to be answered. Only GET /health
        // is retried; the one-time-code POST below is always sent once, never blindly repeated.
        try await reach(endpoint: endpoint, within: .seconds(30))
        try Task.checkCancellation()
        var request = URLRequest(url: url, timeoutInterval: 20)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(["code": code, "name": name])
        let configuration = URLSessionConfiguration.ephemeral
        configuration.waitsForConnectivity = false
        let session = URLSession(configuration: configuration)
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
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(status) else {
            let message = (try? JSONDecoder().decode(ErrorBody.self, from: data))?.error
            throw DirectMCPError.refused(message ?? "The computer answered with error \(status).")
        }
        do {
            return try JSONDecoder().decode(DirectPaired.self, from: data)
        } catch {
            throw DirectMCPError.refused("The computer's pairing answer was not valid JSON.")
        }
    }

    private static func reach(endpoint: URL, within: Duration) async throws {
        let end = ContinuousClock.now + within
        while true {
            do {
                try await probe(endpoint)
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
    private static func probe(_ endpoint: URL) async throws {
        guard var parts = URLComponents(url: endpoint, resolvingAgainstBaseURL: false) else {
            throw DirectMCPError.invalidEndpoint
        }
        parts.path = "/health"
        parts.query = nil
        parts.fragment = nil
        guard let url = parts.url else { throw DirectMCPError.invalidEndpoint }
        let configuration = URLSessionConfiguration.ephemeral
        configuration.waitsForConnectivity = false
        let session = URLSession(configuration: configuration)
        defer { session.invalidateAndCancel() }
        var request = URLRequest(url: url, timeoutInterval: 5)
        request.httpMethod = "GET"
        _ = try await session.data(for: request)
    }

    /// Build one client and its transport off-actor. Failed initialization tears down the SDK
    /// client's message-loop task as well as its transport.
    private func makeConnection(id: Int) -> Task<DirectConnection, Error> {
        let endpoint = self.endpoint
        let token = self.token
        return Task { () throws -> DirectConnection in
            let configuration = URLSessionConfiguration.ephemeral
            configuration.waitsForConnectivity = false
            let transport = HTTPClientTransport(
                endpoint: endpoint,
                configuration: configuration,
                requestModifier: { request in
                    var modified = request
                    modified.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
                    return modified
                })
            let client = Client(name: "WebLatexMCP-iOS", version: "1.0")
            do {
                try await client.connect(transport: transport)
                return DirectConnection(id: id, client: client)
            } catch {
                await client.disconnect()
                await transport.disconnect()
                throw error
            }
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

    private func ready(_ task: Task<DirectConnection, Error>, id: Int) async throws -> DirectConnection {
        let connection = try await task.value
        if closed { throw DirectMCPError.closed }
        // Settlement may already have cached the connection, or invalidation/close may have
        // retired its id. Never return a connection that is no longer current.
        guard pendingID == id || self.connection?.id == id else { throw DirectMCPError.reset }
        try Task.checkCancellation()
        if self.connection == nil { self.connection = connection }
        return connection
    }

    private func startSettlement(_ task: Task<DirectConnection, Error>, id: Int) {
        let cleanupID = UUID()
        let cleanup = Task<Void, Never> { [weak self] in
            _ = await self?.settle(task, id: id)
            _ = await self?.finishCleanup(cleanupID)
        }
        cleanups[cleanupID] = cleanup
    }

    private func settle(_ task: Task<DirectConnection, Error>, id: Int) async {
        do {
            let connection = try await task.value
            let current = pendingID == id
            if current {
                pending = nil
                pendingID = nil
            }
            // Cache only if this completion is still current, or this exact connection was already
            // published. An invalidated/older completion disconnects without touching a newer one.
            let canCache = !closed && ((current && self.connection == nil) || self.connection?.id == id)
            if canCache { self.connection = connection }
            else { await connection.client.disconnect() }
        } catch {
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
        let cleanupID = UUID()
        let cleanup = Task<Void, Never> { [weak self] in
            await connection.client.disconnect()
            _ = await self?.finishCleanup(cleanupID)
        }
        cleanups[cleanupID] = cleanup
        return cleanup
    }

    /// Call a tool and return its text content. Ordinary tool refusals are returned as `isError`
    /// and do not reset the session; thrown transport failures do.
    func call(_ name: String, arguments: [String: Value] = [:]) async throws -> String {
        try Task.checkCancellation()
        let connection = try await connect()
        do {
            let answer = try await connection.client.callTool(name: name, arguments: arguments)
            try Task.checkCancellation()
            let text = answer.content.map { item -> String in
                switch item {
                case .text(let text, _, _): return text
                default: return ""
                }
            }.filter { !$0.isEmpty }.joined(separator: "\n")
            if answer.isError == true { throw DirectMCPError.tool(text.isEmpty ? name : text) }
            return text
        } catch let error as DirectMCPError {
            throw error
        } catch {
            // Cancellation alone is not evidence of a broken session. A genuine transport error
            // still invalidates even when the caller is cancelled while it arrives.
            if error is CancellationError || (error as? URLError)?.code == .cancelled {
                throw CancellationError()
            }
            await invalidate(connection).value
            if Task.isCancelled { throw CancellationError() }
            throw error
        }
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
        while true {
            let previous = connection
            let pendingTask = pending
            let cleanupTasks = Array(cleanups.values)
            connection = nil
            pending = nil
            pendingID = nil
            if let pendingTask {
                do {
                    let pendingConnection = try await pendingTask.value
                    await pendingConnection.client.disconnect()
                } catch {
                    // makeConnection already tore down a failed initialize.
                }
            }
            if let previous { await previous.client.disconnect() }
            for cleanup in cleanupTasks { await cleanup.value }
            if connection == nil && pending == nil && cleanups.isEmpty { return }
        }
    }
}

private struct ErrorBody: Decodable { var error: String }
