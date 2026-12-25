import Foundation

/// What a menu item does on a click.
public enum MenuCommand: Equatable, Sendable {
    /// Show a page view (checked by `MenuModel.pageView`).
    case open(String)
    /// Send the server's one request, asking `confirm` first when set.
    case send(MenuSend, confirm: MenuConfirm?)
    /// A job act of the menu for a server without `GET /api/view/menu`.
    case job(String, JobAction)
    /// The update hint for an app older than the CLI it runs, on a server without the `update` field.
    case updateApp(app: String, cli: String)
    /// `POST /api/update` for this target.
    case update(UpdateTarget)
    /// The last update's sentence in full.
    case updateResult(String)
    case openTidegap, notifications, appSettings, launchAtLogin, retry, quit
}

/// One menu entry, ready to draw: the app adds no words of its own to server lines.
public struct MenuLine: Equatable, Sendable {
    public enum Kind: Equatable, Sendable { case item, header, separator }

    public var id: String
    public var kind: Kind
    /// The title on one line, cut with an ellipsis.
    public var title: String
    /// The grey second line (a disabled act's reason), cut the same way.
    public var line: String?
    /// The title as drawn: one row, or two broken at a word when it is wider than the mockup's menu (`titleWrap`).
    public var titleRows: [String]
    /// The grey line as drawn: one row of `lineWrap` characters, cut at a word; the tooltip holds the whole line.
    public var lineRows: [String]
    public var enabled: Bool
    public var danger: Bool
    public var command: MenuCommand?
    public var children: [MenuLine]?
    /// "," or "q" (with ⌘), or "".
    public var key: String
    public var checked: Bool
    /// The whole title and line when either was cut, else nil.
    public var tooltip: String?
    /// The full title, then the full line (why a disabled item is off).
    public var accessibilityName: String

    public init(
        id: String, kind: Kind = .item, title: String = "", line: String? = nil, enabled: Bool = true, danger: Bool = false,
        command: MenuCommand? = nil, children: [MenuLine]? = nil, key: String = "", checked: Bool = false
    ) {
        let fullTitle = MenuModel.oneLine(title)
        let fullLine = line.map(MenuModel.oneLine).flatMap { $0.isEmpty ? nil : $0 }
        self.id = id
        self.kind = kind
        self.title = MenuModel.cut(fullTitle, limit: MenuModel.titleLimit)
        self.line = fullLine.map { MenuModel.cut($0, limit: MenuModel.lineLimit) }
        let titleWrap = kind == .item ? MenuModel.wrap(self.title, width: MenuModel.titleWrap) : (rows: [self.title], cut: false)
        let lineWrap = self.line.map { MenuModel.oneRow($0, width: MenuModel.lineWrap) } ?? (rows: [], cut: false)
        titleRows = titleWrap.rows
        lineRows = lineWrap.rows
        self.enabled = enabled
        self.danger = danger
        self.command = command
        self.children = children
        self.key = key
        self.checked = checked
        let wasCut = self.title != fullTitle || self.line != fullLine || titleWrap.cut || lineWrap.cut
        tooltip = wasCut ? [fullTitle, fullLine].compactMap { $0 }.joined(separator: "\n") : nil
        accessibilityName = [fullTitle, fullLine].compactMap { $0 }.joined(separator: ". ")
    }

    public static func separator(_ id: String) -> MenuLine { MenuLine(id: id, kind: .separator) }
}

/// The right-click menu of the menu bar item. The server writes every line about
/// tasks and jobs (`GET /api/view/menu`); the app adds only its own items.
public enum MenuModel {
    public static let titleLimit = 60
    public static let lineLimit = 64
    /// About the characters of one row in the mockup's 272 px menu: a title in the 13 pt menu font, a grey line in 11 pt.
    public static let titleWrap = 36
    public static let lineWrap = 44

    public struct Input: Sendable {
        public var state: ConnectionState
        /// The last readable `GET /api/view/menu` answer, nil before the first or from a server without it.
        public var answer: MenuAnswer?
        /// The `GET /api/jobs` answer the menu shows without `answer`.
        public var jobs: [Job]
        public var jobsSupported: Bool
        public var launchAtLoginTitle: String
        public var launchAtLoginOn: Bool
        public var now: Date
        public var timeZone: TimeZone
        /// The app's own version (`CFBundleShortVersionString`); nil shows no version line.
        public var appVersion: String?
        /// The `cli_version` of the server the app is attached to, nil while unknown.
        public var cliVersion: String?
        /// The summary's `update` field; nil from a server without it.
        public var update: UpdateField?
        /// `lines.update`: the restart sentence while the server must restart.
        public var updateLine: String?
        /// A click on "Update Tidegap" is on its way to the server.
        public var updateStarting: Bool
        /// Launch at login was on before this update and is off now (`LoginItemLapse`).
        public var loginItemLapsed: Bool

        public init(
            state: ConnectionState, answer: MenuAnswer? = nil, jobs: [Job] = [], jobsSupported: Bool = false,
            launchAtLoginTitle: String = "Launch at Login", launchAtLoginOn: Bool = false,
            now: Date = Date(), timeZone: TimeZone = .current, appVersion: String? = nil, cliVersion: String? = nil,
            update: UpdateField? = nil, updateLine: String? = nil, updateStarting: Bool = false, loginItemLapsed: Bool = false
        ) {
            self.state = state
            self.answer = answer
            self.jobs = jobs
            self.jobsSupported = jobsSupported
            self.launchAtLoginTitle = launchAtLoginTitle
            self.launchAtLoginOn = launchAtLoginOn
            self.now = now
            self.timeZone = timeZone
            self.appVersion = appVersion
            self.cliVersion = cliVersion
            self.update = update
            self.updateLine = updateLine
            self.updateStarting = updateStarting
            self.loginItemLapsed = loginItemLapsed
        }
    }

    public static func build(_ input: Input) -> [MenuLine] {
        if let problem = Format.accessProblem(input.state) {
            let fix: MenuLine
            if case .needsUpdate = input.state {
                fix = MenuLine(id: "retry", title: "Retry", command: .retry)
            } else {
                fix = MenuLine(id: "app-settings", title: "App Settings…", command: .appSettings, key: ",")
            }
            return tidy([
                MenuLine(id: "problem", title: problem.title, line: problem.hint, enabled: false), fix,
                .separator("--launch"),
            ] + launchAtLogin(input) + ending(input))
        }
        var lines: [MenuLine]
        switch input.state {
        case .connected:
            if let answer = input.answer {
                lines = entries(answer.items, path: "")
                lines += [.separator("--open"), openTidegap, jobsItem(entries(answer.jobs, path: "jobs/"))]
            } else {
                lines = [openTidegap]
                if input.jobsSupported { lines.append(jobsItem(oldJobs(input))) }
            }
        default:
            let line = Format.tooltip(state: input.state, summary: nil).split(separator: "\n").dropFirst().first.map(String.init)
            lines = [MenuLine(id: "state", title: line ?? "Tidegap's page is not reachable", enabled: false), .separator("--open"), openTidegap]
        }
        lines += [
            .separator("--app"),
            MenuLine(id: "notifications", title: "Notifications and Grid…", command: .notifications),
            MenuLine(id: "app-settings", title: "App Settings…", command: .appSettings, key: ","),
        ] + launchAtLogin(input) + ending(input)
        return tidy(lines)
    }

    /// A page view the server may ask for, or nil: only known views, with an id
    /// of letters, digits, `-`, `_` and `~`, so it is safe in `#/<view>`.
    public static func pageView(_ view: String) -> String? {
        if ["agenda", "journal", "jobs", "timeline", "settings", Format.newJobView].contains(view) { return view }
        for prefix in ["jobs/edit/", "agenda/task/", "jobs/"] where view.hasPrefix(prefix) {
            return Format.jobView(String(view.dropFirst(prefix.count))) != nil ? view : nil
        }
        return nil
    }

    // MARK: Server lines

    /// Server entries as menu lines. An act the app cannot do safely leaves its item disabled.
    /// The server's entries as lines. Ids are unique on each level (a repeated one gets `~2`, `~3`), so the
    /// in-place update never meets one id twice.
    static func entries(_ list: [ServerMenuEntry], path: String) -> [MenuLine] {
        var seen: [String: Int] = [:]
        func unique(_ id: String) -> String {
            seen[id, default: 0] += 1
            return seen[id] == 1 ? id : "\(id)~\(seen[id]!)"
        }
        return list.enumerated().map { index, entry in
            switch entry {
            case .separator: return .separator(unique("\(path)--\(index)"))
            case .header(let title): return MenuLine(id: unique("\(path)#\(title)"), kind: .header, title: title, enabled: false)
            case let .item(id, title, line, enabled, danger, act, items):
                let key = unique(path + id)
                let children = items.map { entries($0, path: key + "/") }.flatMap { $0.isEmpty ? nil : $0 }
                let command = act.flatMap(command)
                let works = enabled && (command != nil || children != nil)
                return MenuLine(
                    id: key, title: title, line: line, enabled: works, danger: danger,
                    command: works ? command : nil, children: children
                )
            }
        }
    }

    static func command(_ act: MenuAct) -> MenuCommand? {
        if let send = act.send { return send.isSafe ? .send(send, confirm: act.confirm) : nil }
        return act.open.flatMap(pageView).map(MenuCommand.open)
    }

    // MARK: The menu for a server without `GET /api/view/menu`

    static func oldJobs(_ input: Input) -> [MenuLine] {
        var lines = input.jobs.isEmpty ? [MenuLine(id: "jobs/none", title: "No jobs", enabled: false)] : []
        for job in input.jobs {
            var acts: [MenuLine] = []
            if job.canRunNow { acts.append(MenuLine(id: "run-now", title: "Run now", command: .job(job.jobId, .runNow))) }
            if job.canPause { acts.append(MenuLine(id: "pause", title: "Pause", command: .job(job.jobId, .pause))) }
            if job.canResume { acts.append(MenuLine(id: "resume", title: "Resume", command: .job(job.jobId, .resume))) }
            if let preview = job.lastRun?.preview, !preview.isEmpty {
                acts += [.separator("--last"), MenuLine(id: "last", title: "Last: " + preview, enabled: false)]
            }
            if job.canEdit, let view = Format.jobView(job.jobId) {
                acts += [.separator("--edit"), MenuLine(id: "edit", title: "Edit on page…", command: .open(view))]
            }
            let id = "jobs/job:\(job.jobId)"
            let children = tidy(acts).map { act -> MenuLine in
                var act = act
                act.id = "\(id)/\(act.id)"
                return act
            }
            lines.append(MenuLine(
                id: id, title: job.label, line: Format.jobLine(job, now: input.now, timeZone: input.timeZone),
                enabled: !children.isEmpty, children: children.isEmpty ? nil : children
            ))
        }
        lines += [.separator("jobs/--new"), MenuLine(id: "jobs/new", title: "New job on page…", command: .open(Format.newJobView))]
        return lines
    }

    // MARK: Helpers

    static let openTidegap = MenuLine(id: "open", title: "Open Tidegap", command: .openTidegap)
    static let quit = MenuLine(id: "quit", title: "Quit Tidegap", command: .quit, key: "q")

    static func jobsItem(_ children: [MenuLine]) -> MenuLine {
        MenuLine(id: "jobs", title: "Jobs", children: tidy(children))
    }

    /// The last lines: the update lines (`UpdateMenu`) while connected (an earlier summary's
    /// `update` field is no state to act on), or on a server without the `update` field
    /// "Update the app…" when the CLI is newer than the app; the grey version line, Quit.
    static func ending(_ input: Input) -> [MenuLine] {
        var lines: [MenuLine] = [.separator("--version")]
        if input.state.isConnected, let update = input.update {
            lines += UpdateMenu.lines(update, line: input.updateLine, appVersion: input.appVersion, starting: input.updateStarting)
        }
        if let app = input.appVersion {
            var title = "Tidegap " + app
            if let cli = input.cliVersion, cli != app {
                if input.update == nil, AppVersion.isNewer(cli, than: app) {
                    lines.append(MenuLine(id: "update-app", title: "Update the app…", command: .updateApp(app: app, cli: cli)))
                }
                title += " · tidegap CLI " + cli
            }
            lines.append(MenuLine(id: "version", title: title, enabled: false))
        }
        return lines + [.separator("--quit"), quit]
    }

    /// "Launch at Login", after the one line that says the update turned it off.
    static func launchAtLogin(_ input: Input) -> [MenuLine] {
        let item = MenuLine(id: "launch-at-login", title: input.launchAtLoginTitle, command: .launchAtLogin, checked: input.launchAtLoginOn)
        guard input.loginItemLapsed, !input.launchAtLoginOn else { return [item] }
        return [MenuLine(id: "login-item-lapsed", title: LoginItemLapse.title, line: LoginItemLapse.hint, enabled: false), item]
    }

    /// No separator first, last or next to another.
    static func tidy(_ lines: [MenuLine]) -> [MenuLine] {
        var out: [MenuLine] = []
        for line in lines {
            if line.kind == .separator, out.last == nil || out.last?.kind == .separator { continue }
            out.append(line)
        }
        if out.last?.kind == .separator { out.removeLast() }
        return out
    }

    /// For each wanted line, the index of the current entry it keeps (same id, same kind), or nil for a new
    /// entry. Each current entry is kept by one line at most.
    public static func reuse(current: [(id: String?, kind: MenuLine.Kind?)], wanted: [MenuLine]) -> [Int?] {
        var free: [String: [Int]] = [:]
        for (index, entry) in current.enumerated() {
            if let id = entry.id { free[id, default: []].append(index) }
        }
        return wanted.map { line in
            guard let at = free[line.id]?.firstIndex(where: { current[$0].kind == line.kind }) else { return nil }
            return free[line.id]!.remove(at: at)
        }
    }

    /// Server text on one line: line breaks and tabs become spaces.
    static func oneLine(_ text: String) -> String {
        text.split(whereSeparator: { $0.isNewline || $0 == "\t" }).joined(separator: " ")
    }

    /// `text` in at most two rows of `width` characters, broken at the last space that fits (else inside the word);
    /// the second row is cut with an ellipsis. `cut` is true when that dropped text.
    static func wrap(_ text: String, width: Int) -> (rows: [String], cut: Bool) {
        guard text.count > width, width > 1 else { return ([text], false) }
        let hard = text.index(text.startIndex, offsetBy: width)
        let space = text[...hard].lastIndex(of: " ").flatMap { $0 > text.startIndex ? $0 : nil }
        let first = String(text[..<(space ?? hard)]).trimmingCharacters(in: .whitespaces)
        let rest = String(text[(space ?? hard)...]).trimmingCharacters(in: .whitespaces)
        let second = cut(rest, limit: width)
        return ([first, second], second != rest || space == nil)
    }

    /// `text` in one row of at most `width` characters, cut at the last space that fits (else inside the word) with an ellipsis.
    static func oneRow(_ text: String, width: Int) -> (rows: [String], cut: Bool) {
        guard text.count > width, width > 1 else { return ([text], false) }
        return ([wrap(text, width: width - 1).rows[0] + "…"], true)
    }

    /// `text` cut at the end to at most `limit` characters ("Translate the onboarding…").
    static func cut(_ text: String, limit: Int) -> String {
        guard text.count > limit, limit > 1 else { return text }
        return text.prefix(limit - 1).trimmingCharacters(in: .whitespaces) + "…"
    }
}
