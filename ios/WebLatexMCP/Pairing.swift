import Foundation
import Security

/// Configuration supplied through devicectl's `DEVICECTL_CHILD_` launch-environment channel.
/// A pairing link is only an offer: PairingLink validates it and ConfirmPairing still asks the
/// person before any request is sent; no secret-bearing `-e` argument is used.
/// `AppModel.init()` reads this only in `DEBUG` builds; the helper stays internal for tests.
enum LaunchBootstrap {
    static let pairingURLKey = "WEB_LATEX_MCP_PAIRING_URL"

    static func pairingURL(from environment: [String: String]) -> String? {
        guard let raw = environment[pairingURLKey] else { return nil }
        let value = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        return value.isEmpty ? nil : value
    }
}

/// A computer this phone is paired with. Version 1 stores the HTTPS certificate and addresses;
/// version 2 stores a direct-MCP endpoint instead. The token is always for one specific service:
/// a UI pairing never becomes a daemon pairing.
struct Computer: Codable, Equatable {
    var name: String
    /// Addresses to try, the local network's first (`remoteAddresses` in `src/ui/remoteAccess.ts`).
    var hosts: [String]
    var port: Int
    /// SHA-256 of the certificate, base64url: the only one accepted by the version-1 connection.
    var fingerprint: String
    var token: String
    var deviceId: String
    /// `http(s)://…/mcp` for the direct-MCP preview; nil keeps the legacy REST path.
    var directURL: String?

    init(
        name: String, hosts: [String], port: Int, fingerprint: String, token: String,
        deviceId: String, directURL: String? = nil
    ) {
        self.name = name
        self.hosts = hosts
        self.port = port
        self.fingerprint = fingerprint
        self.token = token
        self.deviceId = deviceId
        self.directURL = directURL
    }
}

/// What the computer's QR code says. Version 1 is the original pinned-HTTPS UI link;
/// version 2 is `weblatex://pair?v=2&name=…&url=…&code=…` for direct daemon MCP.
/// Any web page can open such a link, so it is judged here and the person is asked before anything
/// is sent to the computer it names.
struct PairingLink: Equatable, Identifiable {
    var name: String
    var hosts: [String]
    var port: Int
    var fingerprint: String
    var code: String
    var directURL: String?

    var id: String { code }

    enum Problem: LocalizedError, Equatable {
        case notALink, tooNew, damaged
        var errorDescription: String? {
            switch self {
            case .notALink: "This is not a WebLatexMCP pairing code."
            case .tooNew: "This code comes from a newer WebLatexMCP: update this app."
            case .damaged: "This pairing code is incomplete. Show a new one on the computer."
            }
        }
    }

    init(_ text: String) throws {
        guard let parts = URLComponents(string: text.trimmingCharacters(in: .whitespacesAndNewlines)),
              parts.scheme?.lowercased() == "weblatex", parts.host == "pair"
        else { throw Problem.notALink }
        let items = parts.queryItems ?? []
        func value(_ key: String) -> String? { items.first { $0.name == key }?.value }
        guard let name = value("name"), !name.isEmpty, name.count <= 100,
              let code = value("code"), !code.isEmpty, code.count <= 100
        else { throw Problem.damaged }
        let cleanName = name.filter { !$0.isNewline }

        if value("v") == "2" {
            guard let raw = value("url"), let direct = Self.directEndpoint(raw) else {
                throw Problem.damaged
            }
            self.name = cleanName
            self.hosts = [direct.host]
            self.port = direct.port
            self.fingerprint = ""
            self.code = code
            self.directURL = direct.url
            return
        }

        guard value("v") == "1" else { throw value("v") == nil ? Problem.damaged : Problem.tooNew }
        let hosts = items.filter { $0.name == "host" }.compactMap(\.value)
        guard let port = value("port").flatMap(Int.init), (1...65535).contains(port),
              (1...16).contains(hosts.count), hosts.allSatisfy(Self.isHost),
              let key = value("key"), Data(base64URL: key)?.count == 32
        else { throw Problem.damaged }
        self.name = cleanName
        self.hosts = hosts
        self.port = port
        self.fingerprint = key
        self.code = code
        self.directURL = nil
    }

    private static func directEndpoint(_ text: String) -> (url: String, host: String, port: Int)? {
        guard let parts = URLComponents(string: text),
              let scheme = parts.scheme?.lowercased(), scheme == "http" || scheme == "https",
              let host = parts.host, isHost(host),
              parts.user == nil, parts.password == nil,
              parts.query == nil, parts.fragment == nil,
              parts.percentEncodedPath == "/mcp"
        else { return nil }
        let port = parts.port ?? (scheme == "https" ? 443 : 80)
        guard (1...65535).contains(port), directHostAllowed(host, scheme: scheme),
              let url = parts.url?.absoluteString
        else { return nil }
        return (url, host, port)
    }

    /// Plain HTTP is accepted only inside Tailscale's encrypted network (or loopback for the
    /// simulator). HTTPS also accepts Tailscale MagicDNS names for a later Tailscale Serve setup.
    private static func directHostAllowed(_ host: String, scheme: String) -> Bool {
        if isTailscaleIPv4(host) { return true }
        #if targetEnvironment(simulator)
        if isLoopback(host) { return true }
        #endif
        let lower = host.lowercased()
        guard scheme == "https", lower.hasSuffix(".ts.net"), !lower.hasPrefix(".") else {
            return false
        }
        let prefix = lower.dropLast(".ts.net".count)
        return !prefix.isEmpty
            && prefix.split(separator: ".", omittingEmptySubsequences: false).allSatisfy { !$0.isEmpty }
    }

    private static func ipv4(_ host: String) -> [Int]? {
        let pieces = host.split(separator: ".", omittingEmptySubsequences: false)
        guard pieces.count == 4 else { return nil }
        var numbers: [Int] = []
        numbers.reserveCapacity(4)
        for piece in pieces {
            guard !piece.isEmpty,
                  piece.count <= 3,
                  !(piece.count > 1 && piece.first == "0"),
                  piece.allSatisfy({ $0.isASCII && ("0"..."9").contains($0) }),
                  let value = Int(piece),
                  (0...255).contains(value)
            else { return nil }
            numbers.append(value)
        }
        return numbers
    }

    private static func isTailscaleIPv4(_ host: String) -> Bool {
        guard let n = ipv4(host) else { return false }
        return n[0] == 100 && (64..<128).contains(n[1])
    }

    private static func isLoopback(_ host: String) -> Bool {
        host == "localhost" || (ipv4(host)?[0] == 127)
    }

    /// An IPv4 address or a Bonjour/Tailscale name: nothing that could carry a path, port or login.
    private static func isHost(_ text: String) -> Bool {
        !text.isEmpty && text.count <= 253
            && text.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "." || $0 == "-") }
    }
}

extension Data {
    init?(base64URL text: String) {
        var s = text.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        s += String(repeating: "=", count: (4 - s.count % 4) % 4)
        self.init(base64Encoded: s)
    }

    var base64URL: String {
        base64EncodedString().replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }
}

/// The paired computer, in the Keychain: its token lets whoever holds it run commands there. Read
/// only while the phone is unlocked, and never copied to another device or a backup.
enum ComputerStore {
    private static let query: [CFString: Any] = [
        kSecClass: kSecClassGenericPassword,
        kSecAttrService: "weblatexmcp.computer",
        kSecAttrAccount: "computer",
    ]

    static func load() -> Computer? {
        var out: CFTypeRef?
        let status = SecItemCopyMatching(query.merging([kSecReturnData: true]) { $1 } as CFDictionary, &out)
        guard status == errSecSuccess, let data = out as? Data else { return nil }
        return try? JSONDecoder().decode(Computer.self, from: data)
    }

    static func save(_ computer: Computer) throws {
        let data = try JSONEncoder().encode(computer)
        SecItemDelete(query as CFDictionary)
        let add = query.merging([
            kSecValueData: data,
            kSecAttrAccessible: kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
        ]) { $1 }
        let status = SecItemAdd(add as CFDictionary, nil)
        guard status == errSecSuccess else {
            throw NSError(domain: NSOSStatusErrorDomain, code: Int(status), userInfo: [
                NSLocalizedDescriptionKey: "The pairing could not be kept in the Keychain (error \(status)).",
            ])
        }
    }

    static func clear() { SecItemDelete(query as CFDictionary) }
}
