import Foundation

/// What `POST /api/update` updates: the CLI (the copy the service runs) or this app.
public enum UpdateTarget: String, Equatable, Sendable {
    case cli, app
}

/// The `update` field of `/api/summary` (spec, "The update field"). Each key is read
/// on its own: a key of another type reads as absent, never as a broken summary.
public struct UpdateField: Codable, Equatable, Sendable {
    /// `newer`, `current`, `unknown` or `off`.
    public var state: String?
    /// The version the server runs.
    public var running: String?
    /// The version of the CLI on disk; the `app` target installs this version of the app.
    public var installed: String?
    public var latest: String?
    public var restartNeeded: Bool?
    public var command: String?
    public var run: UpdateRun?

    public init(
        state: String? = nil, running: String? = nil, installed: String? = nil, latest: String? = nil,
        restartNeeded: Bool? = nil, command: String? = nil, run: UpdateRun? = nil
    ) {
        self.state = state
        self.running = running
        self.installed = installed
        self.latest = latest
        self.restartNeeded = restartNeeded
        self.command = command
        self.run = run
    }

    enum CodingKeys: String, CodingKey { case state, running, installed, latest, restartNeeded, command, run }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        state = try? c.decodeIfPresent(String.self, forKey: .state)
        running = try? c.decodeIfPresent(String.self, forKey: .running)
        installed = try? c.decodeIfPresent(String.self, forKey: .installed)
        latest = try? c.decodeIfPresent(String.self, forKey: .latest)
        restartNeeded = try? c.decodeIfPresent(Bool.self, forKey: .restartNeeded)
        command = try? c.decodeIfPresent(String.self, forKey: .command)
        run = try? c.decodeIfPresent(UpdateRun.self, forKey: .run)
    }
}

/// `update.run`: the last update, while it runs and for 24 hours after it ended.
public struct UpdateRun: Codable, Equatable, Sendable {
    /// `running`, `done`, `failed` or `rolled_back`.
    public var state: String?
    public var step: String?
    /// The sentence to show, worded by the server.
    public var line: String?

    public init(state: String? = nil, step: String? = nil, line: String? = nil) {
        self.state = state
        self.step = step
        self.line = line
    }

    enum CodingKeys: String, CodingKey { case state, step, line }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        state = try? c.decodeIfPresent(String.self, forKey: .state)
        step = try? c.decodeIfPresent(String.self, forKey: .step)
        line = try? c.decodeIfPresent(String.self, forKey: .line)
    }

    public var isRunning: Bool { state == "running" }

    /// The sentence of an ended run, or nil while it runs or without one.
    public var endedLine: String? {
        guard let state, ["done", "failed", "rolled_back"].contains(state), let line, !line.isEmpty else { return nil }
        return line
    }
}

/// `lines` of `/api/summary`: only `update` is read here.
public struct SummaryLines: Codable, Equatable, Sendable {
    public var update: String?

    public init(update: String? = nil) { self.update = update }

    enum CodingKeys: String, CodingKey { case update }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        update = try? c.decodeIfPresent(String.self, forKey: .update)
    }
}

/// How `POST /api/update` answered.
public enum UpdateStart: Equatable, Sendable {
    /// 202: the worker runs; its progress is `update.run`.
    case started
    /// 200 `printed`: a copy Tidegap does not update itself; the line says the step.
    case printed(String)
    /// 409, 429, 500 and any other refusal: the server's sentence.
    case refused(String)
    /// 404 or 501: this server cannot update the target. The 501 sentence when it sent one.
    case unsupported(String?)
}

/// The menu's update item, read from the summary's `update` field.
public enum UpdateMenu {
    public static let title = "Update Tidegap"
    /// The grey line of an item whose click is on its way to the server.
    public static let starting = "Starting…"

    /// What a click updates now, or nil when there is nothing to update. The app first when
    /// the CLI on disk is newer than it, since the `app` target installs that version; then the
    /// CLI when a newer release is out. Nothing while the server must restart (it refuses).
    public static func target(_ update: UpdateField, appVersion: String?) -> UpdateTarget? {
        if update.restartNeeded == true { return nil }
        if AppVersion.isNewer(update.installed, than: appVersion) { return .app }
        return update.state == "newer" ? .cli : nil
    }

    /// The update lines of the menu: the last run's sentence, then the item. Nil `update`
    /// (a server without the field) leaves the menu to the old hint.
    public static func lines(_ update: UpdateField, line: String?, appVersion: String?, starting: Bool) -> [MenuLine] {
        var lines: [MenuLine] = []
        if let run = update.run, run.isRunning {
            return [MenuLine(id: "update", title: title, line: run.line ?? run.step, enabled: false)]
        }
        if let ended = update.run?.endedLine {
            lines.append(MenuLine(id: "update-result", title: ended, command: .updateResult(ended)))
        }
        if starting {
            lines.append(MenuLine(id: "update", title: title, line: Self.starting, enabled: false))
        } else if update.restartNeeded == true {
            lines.append(MenuLine(id: "update", title: title, line: line, enabled: false))
        } else if let target = target(update, appVersion: appVersion) {
            lines.append(MenuLine(id: "update", title: title, line: hint(target, update, appVersion: appVersion), command: .update(target)))
        }
        return lines
    }

    /// The item's grey line: what the click updates.
    static func hint(_ target: UpdateTarget, _ update: UpdateField, appVersion: String?) -> String {
        let cli = "The CLI" + (update.latest.map { " to " + $0 } ?? "")
        switch target {
        case .app: return "This app, to \(update.installed ?? "the CLI's version")."
        case .cli where AppVersion.isNewer(update.latest, than: appVersion): return cli + " first; then the app, with one more click."
        case .cli: return cli + "."
        }
    }
}
