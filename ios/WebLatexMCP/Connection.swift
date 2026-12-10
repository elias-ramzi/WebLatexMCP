import CryptoKit
import Foundation

enum ConnectionError: LocalizedError, Equatable {
    /// Nothing answered at any of the computer's addresses.
    case unreachable(String)
    /// Something answered there with another certificate.
    case wrongComputer(String)
    /// The computer no longer knows this phone.
    case unpaired
    /// The computer's own answer.
    case refused(Int, String)

    var errorDescription: String? {
        switch self {
        case .unreachable(let name):
            "\(name) does not answer. Is “web-latex-mcp ui --remote” running there, and is this phone on the same network (or on Tailscale)?"
        case .wrongComputer(let name):
            "Another computer answered in place of \(name), so nothing was sent to it. If you reset WebLatexMCP there, pair this phone again."
        case .unpaired: "This phone was removed on the computer. Pair it again."
        case .refused(_, let message): message
        }
    }
}

/// HTTPS to the paired computer, and to it alone: its certificate is signed by nobody, so it is
/// accepted for being exactly the one the QR code named, whatever its names and dates say.
///
/// The computer has several addresses (Wi-Fi, Tailscale, its Bonjour name). The first that answers
/// is kept until it stops answering.
actor Connection {
    struct Endpoint {
        var name: String
        var hosts: [String]
        var port: Int
        var fingerprint: String
        var token: String?
    }

    private let endpoint: Endpoint
    private let session: URLSession
    private let pin: CertificatePin
    private var host: String?

    init(_ endpoint: Endpoint) {
        self.endpoint = endpoint
        pin = CertificatePin(endpoint.fingerprint)
        // Ephemeral: no paper is left in a cache on disk.
        let config = URLSessionConfiguration.ephemeral
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        config.waitsForConnectivity = false
        config.httpMaximumConnectionsPerHost = 8
        session = URLSession(configuration: config, delegate: pin, delegateQueue: nil)
    }

    init(_ c: Computer) {
        self.init(Endpoint(name: c.name, hosts: c.hosts, port: c.port, fingerprint: c.fingerprint, token: c.token))
    }

    /// URLSession keeps its delegate, and itself, until told otherwise.
    nonisolated func close() { session.invalidateAndCancel() }

    func get<T: Decodable>(_ path: String, _ query: [String: String] = [:], as: T.Type = T.self) async throws -> T {
        try decode(await send("GET", path, query, nil, timeout: 20))
    }

    func data(_ path: String) async throws -> Data { try await send("GET", path, [:], nil, timeout: 60) }

    @discardableResult
    func post<T: Decodable>(
        _ path: String, _ body: [String: JSONValue], timeout: TimeInterval = 30, as: T.Type = Ignored.self
    ) async throws -> T {
        try decode(await send("POST", path, [:], JSONEncoder().encode(body), timeout: timeout))
    }

    private func decode<T: Decodable>(_ data: Data) throws -> T {
        if T.self == Ignored.self { return Ignored() as! T }
        return try JSONDecoder().decode(T.self, from: data)
    }

    private func send(
        _ method: String, _ path: String, _ query: [String: String], _ body: Data?, timeout: TimeInterval
    ) async throws -> Data {
        let known = host
        let at: String
        if let known { at = known } else { at = try await findHost() }
        do {
            return try await send(method, path, query, body, timeout: timeout, host: at)
        } catch let error as URLError where error.code != .cancelled || !Task.isCancelled {
            if host == at { host = nil }
            // The phone changed networks: look for the computer again. A message is sent again only
            // when it cannot have arrived, or Claude would get it twice.
            let neverSent: Set<URLError.Code> = [
                .cannotConnectToHost, .cannotFindHost, .dnsLookupFailed, .notConnectedToInternet,
            ]
            guard known != nil, method == "GET" || neverSent.contains(error.code) else {
                throw ConnectionError.unreachable(endpoint.name)
            }
            let next = try await findHost()
            do {
                return try await send(method, path, query, body, timeout: timeout, host: next)
            } catch is URLError {
                throw ConnectionError.unreachable(endpoint.name)
            }
        }
    }

    private func send(
        _ method: String, _ path: String, _ query: [String: String], _ body: Data?,
        timeout: TimeInterval, host: String
    ) async throws -> Data {
        var parts = URLComponents()
        parts.scheme = "https"
        parts.host = host
        parts.port = endpoint.port
        parts.percentEncodedPath = path
        if !query.isEmpty { parts.queryItems = query.map { URLQueryItem(name: $0.key, value: $0.value) } }
        // URLComponents leaves `+` as is, which the server reads as a space.
        parts.percentEncodedQuery = parts.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        guard let url = parts.url else { throw URLError(.badURL) }
        var request = URLRequest(url: url, timeoutInterval: timeout)
        request.httpMethod = method
        if let token = endpoint.token { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        if let body {
            request.httpBody = body
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        let (data, response) = try await session.data(for: request)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        if status == 401 { throw ConnectionError.unpaired }
        guard (200..<300).contains(status) else {
            let said = (try? JSONDecoder().decode(ErrorBody.self, from: data))?.error
            throw ConnectionError.refused(status, said ?? "The computer answered with error \(status).")
        }
        return data
    }

    /// Keep looking for the computer for a while. The first time, iOS asks whether the app may use
    /// the local network, and every attempt fails until that is answered.
    func reach(within time: Duration) async throws {
        let end = ContinuousClock.now + time
        while true {
            do {
                _ = try await findHost()
                return
            } catch ConnectionError.unreachable where ContinuousClock.now < end {
                try await Task.sleep(for: .seconds(1))
            }
        }
    }

    /// Ask every address at once and keep the first that answers with the right certificate.
    private func findHost() async throws -> String {
        pin.forgetStrangers()
        let (session, port) = (session, endpoint.port)
        let found = await withTaskGroup(of: String?.self) { group in
            for candidate in endpoint.hosts {
                group.addTask {
                    guard let url = URL(string: "https://\(candidate):\(port)/") else { return nil }
                    // Any answer will do, an error's too: the certificate was judged before it. No
                    // token goes with it.
                    let request = URLRequest(url: url, timeoutInterval: 5)
                    return (try? await session.data(for: request)) == nil ? nil : candidate
                }
            }
            for await answered in group where answered != nil {
                group.cancelAll()
                return answered
            }
            return nil
        }
        try Task.checkCancellation()
        guard let found else {
            throw pin.metStranger ? ConnectionError.wrongComputer(endpoint.name) : .unreachable(endpoint.name)
        }
        host = found
        return found
    }

    private struct ErrorBody: Decodable { var error: String }
}

/// An answer whose content is of no use here.
struct Ignored: Codable {}

/// Accepts one certificate, named by its SHA-256, and refuses every other, a valid one included.
final class CertificatePin: NSObject, URLSessionDelegate, @unchecked Sendable {
    private let fingerprint: String
    private let lock = NSLock()
    private var stranger = false

    init(_ fingerprint: String) { self.fingerprint = fingerprint }

    var metStranger: Bool { lock.withLock { stranger } }
    func forgetStrangers() { lock.withLock { stranger = false } }

    func urlSession(
        _ session: URLSession, didReceive challenge: URLAuthenticationChallenge,
        completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
        guard challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
              let trust = challenge.protectionSpace.serverTrust,
              let leaf = (SecTrustCopyCertificateChain(trust) as? [SecCertificate])?.first,
              Self.fingerprint(of: SecCertificateCopyData(leaf) as Data) == fingerprint
        else {
            lock.withLock { stranger = true }
            completionHandler(.cancelAuthenticationChallenge, nil)
            return
        }
        completionHandler(.useCredential, URLCredential(trust: trust))
    }

    static func fingerprint(of der: Data) -> String { Data(SHA256.hash(data: der)).base64URL }
}
