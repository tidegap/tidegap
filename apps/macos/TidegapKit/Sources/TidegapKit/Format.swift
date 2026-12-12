import Foundation

/// Text for the status item title, its tooltip and the window header (KTD6).
public enum Format {
    /// The `tidegap ui` page link with the client token in the fragment (U17).
    /// `view` (for example "settings") asks the page to open that view first.
    public static func pageURL(port: Int, token: String, view: String? = nil) -> URL? {
        URL(string: "http://127.0.0.1:\(port)/#token=\(token)" + (view.map { "&view=\($0)" } ?? ""))
    }

    /// The page view of the job form for a new job (`&view=` and `#/` value).
    public static let newJobView = "jobs/new"

    /// The page view of one job's form, "jobs/<id>". Nil for an id outside
    /// letters, digits, `-`, `_` and `~`: the value goes into a URL and a
    /// script string, so it never carries a quote or a separator.
    public static func jobView(_ jobId: String) -> String? {
        let allowed = Set("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_~")
        guard (1...128).contains(jobId.count), jobId.allSatisfy(allowed.contains) else { return nil }
        return "jobs/\(jobId)"
    }

    /// `text` cut in the middle to at most `limit` characters ("Weekly dep…audit").
    public static func middleTruncate(_ text: String, limit: Int = 40) -> String {
        guard text.count > limit, limit > 1 else { return text }
        let keep = limit - 1
        let head = text.prefix((keep + 1) / 2)
        let tail = text.suffix(keep / 2)
        return "\(head)…\(tail)"
    }

    /// A job's second menu line: "next 02:00 · last ok 03:12",
    /// "running since 21:40 · last failed Oct 18 21:40" ("running now" from a
    /// server without `started_at`), "in a provider batch, by 06:00",
    /// "paused after 3 failures".
    public static func jobLine(_ job: Job, now: Date, timeZone: TimeZone = .current) -> String {
        func time(_ date: Date) -> String { when(date, now: now, timeZone: timeZone) }
        var parts: [String] = []
        if job.isPaused {
            parts.append(pausedText(job))
        } else if let run = job.nextRun, run.status == .submitted {
            parts.append("in a provider batch" + (run.deadline.map { ", by \(time($0))" } ?? ""))
        } else if let run = job.nextRun, run.status == .running {
            parts.append(run.startedAt.map { "running since \(time($0))" } ?? "running now")
        } else if let run = job.nextRun {
            if let date = run.scheduledFor {
                parts.append("next \(time(date))")
            } else if let date = run.earliest {
                parts.append("next after \(time(date))")
            }
        }
        if let last = job.lastRun, let outcome = last.outcome {
            let suffix = (last.completedAt ?? last.startedAt).map { " " + time($0) } ?? ""
            parts.append("last \(outcome)\(suffix)")
        }
        return parts.isEmpty ? "no run planned" : parts.joined(separator: " · ")
    }

    private static func pausedText(_ job: Job) -> String {
        guard job.pauseReason?.hasPrefix("auto") == true else { return "paused" }
        guard let failures = job.consecutiveFailures, failures > 0 else { return "paused after failures" }
        return "paused after \(failures) failure\(failures == 1 ? "" : "s")"
    }

    /// The text next to the menu bar icon: the server's `menu_bar.text`
    /// (`! 2`, `!`, `2`, `•` or empty). Only the app sees "?" (no access) and
    /// "off" (no server). Against a server older than `menu_bar` the title
    /// shows the queue: "3" queued, "●" running, "● 2" running plus two
    /// more, with a "!" in front when tasks will not run.
    public static func statusTitle(state: ConnectionState, summary: Summary?) -> String {
        if state.lacksToken { return "?" }
        if case .connecting = state { return "" }
        guard case .connected = state, let summary else { return "off" }
        if let bar = summary.menuBar?.value { return bar.text }
        let base = queueTitle(summary)
        return summary.notReadyLine == nil ? base : "!" + base
    }

    /// True when the item draws dimmed: "off", no server answers.
    public static func itemDimmed(state: ConnectionState, summary: Summary?) -> Bool {
        statusTitle(state: state, summary: summary) == "off"
    }

    /// The status item's accessible name: what the title shows, in words.
    public static func accessibilityLabel(state: ConnectionState, summary: Summary?) -> String {
        if let problem = accessProblem(state) { return "Tidegap: \(problem.title)" }
        if case .connecting = state { return "Tidegap: connecting" }
        guard case .connected = state, let summary else {
            return headline(state: state, summary: nil) == WindowState.didNotStartHeading
                ? "Tidegap: off, the page did not start" : "Tidegap: off, the page is not reachable"
        }
        if let bar = summary.menuBar?.value { return bar.label }
        let queue = detail(state: state, summary: summary) ?? ""
        return summary.notReadyLine == nil ? "Tidegap: \(queue)" : "Tidegap: tasks will not run, \(queue)"
    }

    /// The cause behind "?" and what to do about it, or nil when the app has
    /// access. The menu names the same cause.
    public static func accessProblem(_ state: ConnectionState) -> (title: String, hint: String)? {
        switch state {
        case .revoked: return ("No access token", "Reconnect in App Settings to make a new one.")
        case .tidegapNotFound: return ("tidegap not found", "Set where it is in App Settings.")
        case .needsUpdate(let version):
            let short = version.split(separator: ".").prefix(2).joined(separator: ".")
            return ("tidegap \(short) is too old", "Update it to 0.19 or later, then Retry.")
        default: return nil
        }
    }

    private static func queueTitle(_ summary: Summary) -> String {
        let running = summary.counts.running
        let rest = max(summary.active - running, 0)
        let count = rest > 99 ? "99+" : rest > 0 ? String(rest) : ""
        guard running > 0 else { return count }
        return count.isEmpty ? "●" : "● \(count)"
    }

    /// The first line of the tooltip and the window header: the clean window
    /// when connected, else the connection state.
    public static func headline(state: ConnectionState, summary: Summary?, timeZone: TimeZone = .current) -> String {
        switch state {
        case .connecting: return WindowState.connecting.heading
        case .connected: return summary.map { header($0, timeZone: timeZone) } ?? "Connected"
        case .offline(let message):
            return message == ConnectionState.unreachable ? WindowState.notReachable.heading : WindowState.didNotStartHeading
        case .revoked: return "Access revoked"
        case .needsUpdate: return "Update tidegap to 0.19 or later"
        case .tidegapNotFound: return "tidegap not found"
        case .failed: return WindowState.didNotStartHeading
        }
    }

    /// The line under the headline: "3 active · 1 running · 1 unread", or
    /// what to do about the connection state.
    public static func detail(state: ConnectionState, summary: Summary?) -> String? {
        switch state {
        case .connected:
            guard let s = summary else { return nil }
            var parts = ["\(s.active) active"]
            if s.counts.running > 0 { parts.append("\(s.counts.running) running") }
            if s.unread > 0 { parts.append("\(s.unread) unread") }
            return parts.joined(separator: " · ")
        case .revoked: return "The token was revoked or removed. Reconnect creates a new one."
        case .needsUpdate(let version): return "Found \(version). Or point Settings at a newer build."
        case .tidegapNotFound: return "Set the tidegap command in Settings."
        case .offline(let message): return message
        default: return nil
        }
    }

    /// The status item tooltip, one line each: the server's `tooltip` lines
    /// when connected; the app's own lines when no answer can come; against
    /// an older server the headline, detail, Claude limit and not-ready lines.
    public static func tooltip(state: ConnectionState, summary: Summary?, timeZone: TimeZone = .current) -> String {
        if state.isConnected, let lines = summary?.tooltipLines { return lines.joined(separator: "\n") }
        if let problem = accessProblem(state) { return ["Tidegap", problem.title, problem.hint].joined(separator: "\n") }
        switch state {
        case .connecting: return "Tidegap\n\(WindowState.connecting.heading)"
        case .offline(let message) where message == ConnectionState.unreachable:
            return "Tidegap\n\(WindowState.notReachable.heading)\n\(WindowState.notReachable.line)"
        case .offline(let message), .failed(let message): return "Tidegap\n\(WindowState.didNotStartHeading)\n\(message)"
        default: break
        }
        var lines = ["Tidegap", headline(state: state, summary: summary, timeZone: timeZone)]
        if let detail = detail(state: state, summary: summary) { lines.append(detail) }
        if let summary {
            if let limits = summary.limitsLine { lines.append(limits) }
            if let notReady = summary.notReadyLine { lines.append(notReady) }
        }
        return lines.joined(separator: "\n")
    }

    /// "Clean 14:00-17:00 · FR", "Clean now until 17:00 · FR",
    /// "Cleanest 14:00 · FR" (fallback) or "Forecast unavailable".
    public static func header(_ summary: Summary, timeZone: TimeZone = .current) -> String {
        guard let window = summary.cleanWindow else { return "Forecast unavailable" }
        let region = summary.region.map { " · \($0)" } ?? ""
        let start = clock(window.start, timeZone: timeZone)
        let end = clock(window.end, timeZone: timeZone)
        if window.fallback { return "Cleanest \(start)\(region)" }
        if window.now { return "Clean now until \(end)\(region)" }
        return "Clean \(start)-\(end)\(region)"
    }

    /// "14:00" in 24-hour time.
    public static func clock(_ date: Date, timeZone: TimeZone = .current) -> String {
        format(date, "HH:mm", timeZone: timeZone)
    }

    private static func format(_ date: Date, _ pattern: String, timeZone: TimeZone) -> String {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = timeZone
        f.dateFormat = pattern
        return f.string(from: date)
    }

    /// "14:00" today, "Oct 18 09:00" another day.
    public static func when(_ date: Date, now: Date, timeZone: TimeZone = .current) -> String {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = timeZone
        if calendar.isDate(date, inSameDayAs: now) { return clock(date, timeZone: timeZone) }
        return format(date, "MMM d HH:mm", timeZone: timeZone)
    }
}
