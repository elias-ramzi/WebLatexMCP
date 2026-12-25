import Foundation

// The answers of `UiServer.handleRemote` (`src/ui/uiServer.ts`) and of the viewer. A field this app
// does not know is ignored, and one that may be missing is optional, so a newer server still works.

/// `GET /api/state`
struct AppState: Decodable, Equatable {
    struct Group: Decodable, Identifiable, Equatable { var id: String; var name: String }
    struct SDK: Decodable, Equatable { var ok: Bool; var error: String? }
    struct AgentModel: Decodable, Equatable { var id: String; var label: String; var desc: String? }
    struct AgentState: Decodable, Equatable {
        var ok: Bool
        var label: String
        var models: [AgentModel]?
        var efforts: [String]?
        var error: String?
    }
    var version: String
    var computer: String?
    var papers: [Paper]
    var groups: [Group]
    var agents: [String: AgentState]?
    var sdk: SDK

    enum CodingKeys: String, CodingKey {
        case version, computer, papers, groups, agents, sdk
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        version = try c.decode(String.self, forKey: .version)
        computer = try c.decodeIfPresent(String.self, forKey: .computer)
        papers = try c.decode([Paper].self, forKey: .papers)
        groups = try c.decode([Group].self, forKey: .groups)
        agents = try? c.decodeIfPresent([String: AgentState].self, forKey: .agents)
        sdk = try c.decode(SDK.self, forKey: .sdk)
    }
}

/// Human-friendly display name for the active agent (never hardcoded to Claude on multi-agent servers).
func agentDisplayName(id: String?, in state: AppState?) -> String {
    if let id, let info = state?.agents?[id], !info.label.isEmpty {
        return info.label
    }
    if let id, !id.isEmpty {
        return id.prefix(1).uppercased() + id.dropFirst()
    }
    if let agents = state?.agents, !agents.isEmpty {
        if let first = agents.values.first(where: { $0.ok }), !first.label.isEmpty { return first.label }
        if let first = agents.values.first, !first.label.isEmpty { return first.label }
    }
    return state?.agents == nil ? "Claude" : "Assistant"
}

struct Paper: Decodable, Identifiable, Hashable {
    var id: String
    var title: String?
    var group: String?
    var labels: [String]
    var mode: String
    var cloned: Bool
    var status: ChatStatus

    var name: String { title ?? id }
    var isLocal: Bool { mode == "local" }
}

enum ChatStatus: String, Decodable {
    case off, starting, idle, working, waiting, unconfigured
    case unknown
    init(from decoder: Decoder) throws {
        self = Self(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? .unknown
    }

    var isBusy: Bool { self == .working || self == .starting }
}

/// `GET /api/chat`: what was said since `offset`, and what Claude is doing.
struct ChatPage: Decodable, Equatable {
    struct Context: Decodable, Equatable { var tokens: Int; var window: Int }
    var items: [ChatItem]
    var next: Int
    var epoch: String?
    /// The conversation started over: what is on screen is of the one before.
    var restart: Bool?
    var status: ChatStatus
    var live: String
    var asks: [Ask]
    var busySince: Double?
    var mode: String
    var agent: String?
    var model: String?
    var effort: String?
    var context: Context?
    var queued: [String]
    var error: String?

    enum CodingKeys: String, CodingKey {
        case items, next, epoch, restart, status, live, asks, busySince, mode, agent, model, effort, context, queued, error
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        items = try c.decode([ChatItem].self, forKey: .items)
        next = try c.decode(Int.self, forKey: .next)
        // A number or a text, by version: only ever sent back as it came.
        epoch = try c.decodeIfPresent(JSONValue.self, forKey: .epoch)?.text
        restart = try c.decodeIfPresent(Bool.self, forKey: .restart)
        status = try c.decode(ChatStatus.self, forKey: .status)
        live = try c.decodeIfPresent(String.self, forKey: .live) ?? ""
        asks = try c.decodeIfPresent([Ask].self, forKey: .asks) ?? []
        busySince = try c.decodeIfPresent(Double.self, forKey: .busySince)
        mode = try c.decodeIfPresent(String.self, forKey: .mode) ?? "default"
        agent = try c.decodeIfPresent(String.self, forKey: .agent)
        model = try c.decodeIfPresent(String.self, forKey: .model)
        effort = try c.decodeIfPresent(String.self, forKey: .effort)
        context = try c.decodeIfPresent(Context.self, forKey: .context)
        queued = try c.decodeIfPresent([String].self, forKey: .queued) ?? []
        error = try c.decodeIfPresent(String.self, forKey: .error)
    }
}

/// One item of a conversation (`src/ui/chatItems.ts`).
enum ChatItem: Decodable, Equatable, Sendable {
    case user(String)
    case command(String)
    case text(String)
    case thinking(String)
    case note(String)
    case tool(ToolCall)
    case result(id: String, text: String, error: Bool)
    case unknown

    struct ToolCall: Equatable, Sendable {
        var id: String
        var name: String
        var summary: String
        var input: [String: JSONValue]
    }

    private enum CodingKeys: String, CodingKey { case k, text, id, name, summary, input, error }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        func text() throws -> String { try c.decodeIfPresent(String.self, forKey: .text) ?? "" }
        switch try c.decode(String.self, forKey: .k) {
        case "user": self = .user(try text())
        case "cmd": self = .command(try text())
        case "text": self = .text(try text())
        case "thinking": self = .thinking(try text())
        case "note": self = .note(try text())
        case "tool":
            self = .tool(ToolCall(
                id: try c.decode(String.self, forKey: .id),
                name: try c.decode(String.self, forKey: .name),
                summary: try c.decodeIfPresent(String.self, forKey: .summary) ?? "",
                input: try c.decodeIfPresent([String: JSONValue].self, forKey: .input) ?? [:]))
        case "result":
            self = .result(
                id: try c.decode(String.self, forKey: .id), text: try text(),
                error: try c.decodeIfPresent(Bool.self, forKey: .error) ?? false)
        default: self = .unknown
        }
    }
}

/// Something Claude waits for: a permission, the answers to its questions, or a word on its plan.
struct Ask: Decodable, Identifiable, Equatable {
    var id: String
    var kind: String
    var tool: String
    var input: [String: JSONValue]
    var always: [String]?
    var blockedPath: String?
    var reason: String?

    struct Question: Equatable, Identifiable {
        struct Option: Equatable { var label: String; var detail: String? }
        var question: String
        var options: [Option]
        var multiSelect: Bool
        var id: String { question }
    }

    var questions: [Question] {
        (input["questions"]?.array ?? []).compactMap { q in
            guard let text = q["question"]?.string else { return nil }
            let options = (q["options"]?.array ?? []).compactMap { o -> Question.Option? in
                guard let label = o["label"]?.string else { return nil }
                let detail = o["description"]?.string
                return .init(label: label, detail: detail == label || detail?.isEmpty == true ? nil : detail)
            }
            return .init(question: text, options: options, multiSelect: q["multiSelect"] == .bool(true))
        }
    }

    /// "run a command", "edit a file"… as the page words it (`ASK_VERB` in `ui/js/chat.js`).
    var verb: String {
        switch tool {
        case "Bash": "run a command"
        case "Edit", "MultiEdit": "edit a file"
        case "Write": "write a file"
        case "NotebookEdit": "edit a notebook"
        case "WebFetch": "fetch a page"
        case "WebSearch": "search the web"
        case "Read": "read a file"
        case "Glob": "list files"
        case "Grep": "search files"
        default: "use \(tool)"
        }
    }
}

/// `GET /p/<id>/comments`
struct Comment: Decodable, Identifiable, Equatable {
    var id: String
    var number: Int
    var page: Int?
    var quote: String?
    var rects: [[Double]]?
    var note: String
    var file: String?
    var line: Int?

    /// Where it is, as the viewer's list says it.
    var place: String {
        if let file { return line.map { "\(file):\($0)" } ?? file }
        return page.map { "page \($0)" } ?? ""
    }
}

/// `POST /api/sync`
struct SyncResult: Decodable {
    var action: String
    var text: String?
    var compiled: Bool?
    var compileText: String?

    /// What to tell, worded as the page's Pull does, and whether it went well.
    func message(for paper: String) -> (String, ok: Bool) {
        switch action {
        case "up-to-date": return ("\(paper) is up to date.", true)
        case "asked-agent": return (text ?? "Asked the agent to complete the pull.", true)
        case "pulled", "cloned", "rebased":
            let what = action == "cloned" ? "Cloned \(paper)" : action == "rebased"
                ? "Rebased local commits onto the latest version" : "Pulled the latest version"
            switch compiled {
            case true?: return ("\(what); the PDF is recompiled.", true)
            case false?: return ("\(what). The compile failed: \(compileText ?? "ask the assistant to look.")", false)
            case nil: return ("\(what).", true)
            }
        default: return (text ?? action, false)
        }
    }
}

/// Any JSON: a tool's arguments, which have no fixed shape.
enum JSONValue: Codable, Equatable, Sendable {
    case string(String), number(Double), bool(Bool), array([JSONValue]), object([String: JSONValue]), null

    init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if c.decodeNil() { self = .null }
        else if let v = try? c.decode(Bool.self) { self = .bool(v) }
        else if let v = try? c.decode(Double.self) { self = .number(v) }
        else if let v = try? c.decode(String.self) { self = .string(v) }
        else if let v = try? c.decode([JSONValue].self) { self = .array(v) }
        else { self = .object(try c.decode([String: JSONValue].self)) }
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        switch self {
        case .string(let v): try c.encode(v)
        case .number(let v): try c.encode(v)
        case .bool(let v): try c.encode(v)
        case .array(let v): try c.encode(v)
        case .object(let v): try c.encode(v)
        case .null: try c.encodeNil()
        }
    }

    var string: String? { if case .string(let v) = self { v } else { nil } }
    var array: [JSONValue]? { if case .array(let v) = self { v } else { nil } }
    subscript(key: String) -> JSONValue? { if case .object(let v) = self { v[key] } else { nil } }

    /// As shown to a person: a text as it is, the rest as JSON.
    var text: String {
        switch self {
        case .string(let v): v
        case .number(let v): v == v.rounded() && abs(v) < 1e15 ? String(Int64(v)) : String(v)
        case .bool(let v): v ? "true" : "false"
        case .null: "null"
        case .array, .object: json
        }
    }

    private var json: String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
        return (try? encoder.encode(self)).flatMap { String(data: $0, encoding: .utf8) } ?? ""
    }
}

extension JSONValue: ExpressibleByStringLiteral, ExpressibleByBooleanLiteral {
    init(stringLiteral value: String) { self = .string(value) }
    init(booleanLiteral value: Bool) { self = .bool(value) }
}

/// A paper's id as one segment of a path. Ids may hold spaces, accents and more (`src/lib/projectId.ts`).
func pathSegment(_ id: String) -> String {
    var allowed = CharacterSet.alphanumerics.intersection(CharacterSet(charactersIn: "\u{0}"..."\u{7F}"))
    allowed.insert(charactersIn: "-_.~")
    return id.addingPercentEncoding(withAllowedCharacters: allowed) ?? id
}
