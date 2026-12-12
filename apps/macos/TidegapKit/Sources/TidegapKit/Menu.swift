import Foundation

/// A JSON value carried as is: the body of a menu act's request.
public enum JSONValue: Codable, Equatable, Sendable {
    case string(String)
    case number(Double)
    case bool(Bool)
    case null
    case array([JSONValue])
    case object([String: JSONValue])

    public init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if c.decodeNil() { self = .null }
        else if let v = try? c.decode(Bool.self) { self = .bool(v) }
        else if let v = try? c.decode(Double.self) { self = .number(v) }
        else if let v = try? c.decode(String.self) { self = .string(v) }
        else if let v = try? c.decode([JSONValue].self) { self = .array(v) }
        else { self = .object(try c.decode([String: JSONValue].self)) }
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        switch self {
        case .string(let v): try c.encode(v)
        case .number(let v): try c.encode(v)
        case .bool(let v): try c.encode(v)
        case .null: try c.encodeNil()
        case .array(let v): try c.encode(v)
        case .object(let v): try c.encode(v)
        }
    }
}

/// The one request a menu click sends, as the server wrote it.
public struct MenuSend: Codable, Equatable, Sendable {
    public var method: String
    public var path: String
    public var body: [String: JSONValue]?

    public init(method: String = "POST", path: String, body: [String: JSONValue]? = nil) {
        self.method = method
        self.path = path
        self.body = body
    }

    /// Only a request of the fixed list below: a POST on one task or job and one act, with exactly the body that act takes.
    /// An answer can never turn a click into another route (edit, remove, reply) or another body.
    public var isSafe: Bool {
        let parts = path.split(separator: "/", omittingEmptySubsequences: false)
        guard method == "POST", parts.count == 5, parts[0].isEmpty, parts[1] == "api", Self.isId(parts[3]) else { return false }
        switch (parts[2], parts[4]) {
        case ("tasks", "run-now"), ("tasks", "retry"), ("tasks", "read"), ("jobs", "run-now"), ("jobs", "pause"), ("jobs", "resume"):
            return body == nil
        case ("tasks", "cancel"):
            return body == ["waiting": .bool(true)]
        case ("tasks", "postpone"):
            guard let body, body.count == 1, case .string(let preset)? = body["preset"] else { return false }
            return Self.presets.contains(preset)
        default:
            return false
        }
    }

    /// The Move presets the server offers (`postponeOptions`).
    static let presets: Set<String> = ["1h", "tonight", "tomorrow_morning", "after_limit_reset"]

    private static let idCharacters = Set("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_.~")

    /// One id as the server writes it in a path (`encodeURIComponent`): unreserved characters and `%XX`
    /// escapes, never an escaped `/` or `\`, never a segment of dots alone (`..` would climb the path).
    private static func isId(_ s: Substring) -> Bool {
        guard !s.isEmpty, s.count <= 600 else { return false }
        var decoded: [UInt8] = []
        var rest = s[...]
        while let c = rest.first {
            if c == "%" {
                guard rest.count >= 3, let byte = UInt8(rest.dropFirst().prefix(2), radix: 16), byte != 0x2F, byte != 0x5C else { return false }
                decoded.append(byte)
                rest = rest.dropFirst(3)
            } else {
                guard idCharacters.contains(c), let ascii = c.asciiValue else { return false }
                decoded.append(ascii)
                rest = rest.dropFirst()
            }
        }
        return !decoded.allSatisfy { $0 == 0x2E }
    }
}

/// The question a click asks first, in the server's words.
public struct MenuConfirm: Codable, Equatable, Sendable {
    public var title: String
    public var body: String
    public var keep: String
    public var go: String

    public init(title: String, body: String, keep: String, go: String) {
        self.title = title
        self.body = body
        self.keep = keep
        self.go = go
    }
}

/// What a server item does on a click: show a page view, or send one request (asking first when `confirm` is set).
public struct MenuAct: Codable, Equatable, Sendable {
    public var open: String?
    public var send: MenuSend?
    public var confirm: MenuConfirm?
}

/// One entry of `GET /api/view/menu`.
public indirect enum ServerMenuEntry: Decodable, Equatable, Sendable {
    case item(id: String, title: String, line: String?, enabled: Bool, danger: Bool, act: MenuAct?, items: [ServerMenuEntry]?)
    case header(String)
    case separator

    private enum Key: String, CodingKey { case kind, id, title, line, enabled, dot, act, items }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Key.self)
        switch try c.decode(String.self, forKey: .kind) {
        case "separator": self = .separator
        case "header": self = .header(try c.decode(String.self, forKey: .title))
        case "item":
            let items = try c.decodeIfPresent(MenuEntries.self, forKey: .items)?.entries
            self = .item(
                id: try c.decode(String.self, forKey: .id),
                title: try c.decode(String.self, forKey: .title),
                line: try? c.decodeIfPresent(String.self, forKey: .line),
                enabled: (try? c.decodeIfPresent(Bool.self, forKey: .enabled)) ?? true,
                danger: (try? c.decodeIfPresent(String.self, forKey: .dot)) == "danger",
                act: try? c.decodeIfPresent(MenuAct.self, forKey: .act),
                items: items
            )
        default:
            throw DecodingError.dataCorruptedError(forKey: .kind, in: c, debugDescription: "unknown entry kind")
        }
    }
}

/// A list of entries that skips the ones this app cannot read (a newer kind, a broken item).
public struct MenuEntries: Decodable, Equatable, Sendable {
    public var entries: [ServerMenuEntry]

    public init(from decoder: Decoder) throws {
        var c = try decoder.unkeyedContainer()
        var out: [ServerMenuEntry] = []
        while !c.isAtEnd {
            if let entry = try? c.decode(ServerMenuEntry.self) {
                out.append(entry)
            } else if (try? c.decode(JSONValue.self)) == nil {
                break
            }
        }
        entries = out
    }
}

/// `GET /api/view/menu`: the lines on top and the Jobs submenu.
public struct MenuAnswer: Decodable, Equatable, Sendable {
    public var items: [ServerMenuEntry]
    public var jobs: [ServerMenuEntry]

    private enum Key: String, CodingKey { case items, jobs }

    public init(items: [ServerMenuEntry], jobs: [ServerMenuEntry]) {
        self.items = items
        self.jobs = jobs
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Key.self)
        items = try c.decode(MenuEntries.self, forKey: .items).entries
        jobs = try c.decode(MenuEntries.self, forKey: .jobs).entries
    }
}
