import Foundation

public struct SSEEvent: Equatable, Sendable {
    public var event: String
    public var data: String

    public init(event: String, data: String) {
        self.event = event
        self.data = data
    }

    /// The ids of a `tasks` event.
    public var taskIds: [String]? {
        guard event == "tasks" else { return nil }
        struct Body: Decodable { let ids: [String] }
        return (try? JSONDecoder().decode(Body.self, from: Data(data.utf8)))?.ids
    }

    /// The theme of an `appearance` event; nil for another event or a value this app does not know.
    public var theme: ThemeChoice? {
        guard event == "appearance" else { return nil }
        return (try? JSONDecoder().decode(AppearanceAnswer.self, from: Data(data.utf8)))?.theme
    }
}

/// Incremental server-sent-events parser. Chunks may split lines anywhere;
/// comment lines (`: keep-alive`) are ignored.
public struct SSEParser: Sendable {
    private var buffer = ""
    private var event = ""
    private var data: [String] = []

    public init() {}

    public mutating func feed(_ chunk: String) -> [SSEEvent] {
        buffer += chunk
        var out: [SSEEvent] = []
        while let newline = buffer.firstIndex(where: { $0 == "\n" || $0 == "\r\n" || $0 == "\r" }) {
            let line = String(buffer[..<newline])
            buffer.removeSubrange(...newline)
            if line.isEmpty {
                if !data.isEmpty || !event.isEmpty {
                    out.append(SSEEvent(event: event.isEmpty ? "message" : event, data: data.joined(separator: "\n")))
                }
                event = ""
                data = []
            } else if line.hasPrefix(":") {
                continue
            } else {
                let parts = line.split(separator: ":", maxSplits: 1, omittingEmptySubsequences: false)
                let field = String(parts[0])
                var value = parts.count > 1 ? String(parts[1]) : ""
                if value.hasPrefix(" ") { value.removeFirst() }
                if field == "event" { event = value } else if field == "data" { data.append(value) }
            }
        }
        return out
    }
}

/// What the stream tells the app.
public enum StreamSignal: Equatable, Sendable {
    /// Connected; `reconnected` is true after a drop (refetch then).
    case hello(reconnected: Bool)
    case tasks([String])
    /// The stored theme changed (`appearance`); the window repaints, nothing is fetched.
    case appearance(ThemeChoice)
    case unauthorized
    /// A stream that had said hello ended. Sent once per drop, before the
    /// back-off; the stream then connects again by itself.
    case dropped
}

/// `GET /api/events` over `URLSession.bytes`, with backoff on drops. The
/// app also polls every 60 s, and at once on `.dropped`, so a dead stream
/// only delays updates.
public final class EventStream: @unchecked Sendable {
    private let url: URL
    private let token: String
    private let onSignal: @Sendable (StreamSignal) async -> Void
    /// Waits out a back-off of that many seconds.
    private let sleep: @Sendable (TimeInterval) async -> Void
    private var task: Task<Void, Never>?

    public convenience init(port: Int, token: String, onSignal: @escaping @Sendable (StreamSignal) async -> Void) {
        self.init(port: port, token: token, sleep: { try? await Task.sleep(nanoseconds: UInt64($0 * 1_000_000_000)) }, onSignal: onSignal)
    }

    init(port: Int, token: String, sleep: @escaping @Sendable (TimeInterval) async -> Void, onSignal: @escaping @Sendable (StreamSignal) async -> Void) {
        self.url = URL(string: "http://127.0.0.1:\(port)/api/events")!
        self.token = token
        self.sleep = sleep
        self.onSignal = onSignal
    }

    public func start() {
        guard task == nil else { return }
        task = Task { [url, token, onSignal, sleep] in
            var attempt = 0
            var connectedBefore = false
            while !Task.isCancelled {
                var helloAt: Date?
                var req = URLRequest(url: url, timeoutInterval: 3600)
                req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
                req.setValue("text/event-stream", forHTTPHeaderField: "Accept")
                do {
                    let (bytes, response) = try await URLSession.shared.bytes(for: req)
                    let status = (response as? HTTPURLResponse)?.statusCode ?? 0
                    if status == 401 {
                        await onSignal(.unauthorized)
                        return
                    }
                    if status == 200 {
                        var parser = SSEParser()
                        var line = Data()
                        for try await byte in bytes {
                            line.append(byte)
                            guard byte == 0x0A else { continue }
                            for event in parser.feed(String(decoding: line, as: UTF8.self)) {
                                if event.event == "hello" {
                                    helloAt = Date()
                                    await onSignal(.hello(reconnected: connectedBefore))
                                    connectedBefore = true
                                } else if let ids = event.taskIds {
                                    await onSignal(.tasks(ids))
                                } else if let theme = event.theme {
                                    await onSignal(.appearance(theme))
                                }
                            }
                            line.removeAll(keepingCapacity: true)
                        }
                    }
                } catch {
                    // dropped or refused; back off and retry
                }
                if helloAt != nil, !Task.isCancelled { await onSignal(.dropped) }
                attempt = Self.nextAttempt(attempt, upFor: helloAt.map { Date().timeIntervalSince($0) })
                await sleep(Self.backOff(attempt))
            }
        }
    }

    public func stop() {
        task?.cancel()
        task = nil
    }

    /// A stream must stay up this long before its drop resets the back-off.
    static let stableAfter: TimeInterval = 10

    /// The attempt after a connect that ended. `upFor` is how long the stream
    /// had been up after its hello, nil without one. Only a stream that stayed
    /// up starts the back-off again, so a server that says hello and drops at
    /// once is retried less and less often, up to every 30 s.
    static func nextAttempt(_ attempt: Int, upFor: TimeInterval?) -> Int {
        if let upFor, upFor >= stableAfter { return 1 }
        return attempt + 1
    }

    /// Seconds before connect attempt `attempt`: 2, 4, 8, 16, then 30.
    static func backOff(_ attempt: Int) -> Double {
        min(30.0, pow(2.0, Double(min(attempt, 5))))
    }
}
