import Foundation
import Security

/// A computer this phone is paired with: where it is, what its certificate is, and our token there.
struct Computer: Codable, Equatable {
    var name: String
    /// Addresses to try, the local network's first (`remoteAddresses` in `src/ui/remoteAccess.ts`).
    var hosts: [String]
    var port: Int
    /// SHA-256 of the certificate, base64url: the only one accepted (`Connection.swift`).
    var fingerprint: String
    var token: String
    var deviceId: String
}

/// What the computer's QR code says: `weblatex://pair?v=1&name=…&port=…&host=…&host=…&key=…&code=…`
/// (`pairingLink` in `src/ui/remoteAccess.ts`).
///
/// Any web page can open such a link, so it is judged here and the person is asked before anything
/// is sent to the computer it names.
struct PairingLink: Equatable, Identifiable {
    var name: String
    var hosts: [String]
    var port: Int
    var fingerprint: String
    var code: String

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
        guard value("v") == "1" else { throw value("v") == nil ? Problem.damaged : Problem.tooNew }
        let hosts = items.filter { $0.name == "host" }.compactMap(\.value)
        guard let name = value("name"), !name.isEmpty, name.count <= 100,
              let port = value("port").flatMap(Int.init), (1...65535).contains(port),
              (1...16).contains(hosts.count), hosts.allSatisfy(Self.isHost),
              let key = value("key"), Data(base64URL: key)?.count == 32,
              let code = value("code"), !code.isEmpty, code.count <= 100
        else { throw Problem.damaged }
        self.name = name.filter { !$0.isNewline }
        self.hosts = hosts
        self.port = port
        self.fingerprint = key
        self.code = code
    }

    /// An IPv4 address or a Bonjour name: nothing that could carry a path, a port or a login.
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
