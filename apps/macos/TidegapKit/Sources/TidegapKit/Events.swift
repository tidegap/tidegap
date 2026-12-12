import Foundation

/// What a summary change means for the user (KTD8).
public enum ClientEvent: Equatable, Sendable {
    /// A final outcome, with the server's words for it (nil from a 0.32.0 server).
    case taskFinished(FinishedTask, notice: TaskNotice? = nil)
    /// A clean window to announce at its start. It replaces any earlier one.
    case cleanWindow(CleanWindow, notice: CleanNotice? = nil)
    /// The announced window is gone (forecast changed, or only a fallback).
    case cleanWindowCleared
}

/// One delivery path for events. v1 has one: macOS notifications. The
/// Integrations registry can replace the list later (KTD8).
public protocol NotificationChannel: AnyObject {
    func deliver(_ event: ClientEvent)
}

public struct NotificationToggles: Equatable, Sendable {
    public var taskFinished: Bool
    public var cleanWindow: Bool

    public init(taskFinished: Bool = true, cleanWindow: Bool = true) {
        self.taskFinished = taskFinished
        self.cleanWindow = cleanWindow
    }
}

/// What the app stores so an outcome is announced once (U38): the server's
/// cursor and the outcomes already announced, newest last. It outlives a
/// restart, a reconnect and a re-read of the same answer.
public struct NotificationMark: Equatable, Sendable {
    public var cursor: String?
    /// `<task id>@<completed_at in ms>`: a retried task that finishes again is a new outcome.
    public var outcomes: [String]

    public static let maxOutcomes = 200

    public init(cursor: String? = nil, outcomes: [String] = []) {
        self.cursor = cursor
        self.outcomes = outcomes
    }

    public static func outcome(_ task: FinishedTask) -> String {
        "\(task.taskId)@\(Int64((task.completedAt.timeIntervalSince1970 * 1000).rounded()))"
    }
}

/// Turns summaries into events. The cursor is the server's (AE3); the mark
/// is saved so a relaunch, a reconnect or an older answer never repeats an
/// outcome. Only final outcomes come in `finished` (never a retry, a start
/// or a move).
public final class EventDeriver {
    public private(set) var mark: NotificationMark
    public var cursor: String? { mark.cursor }
    private let save: (NotificationMark) -> Void
    private var announcedStart: Date?

    public init(mark: NotificationMark, save: @escaping (NotificationMark) -> Void = { _ in }) {
        self.mark = mark
        self.save = save
    }

    public convenience init(cursor: String?, saveCursor: @escaping (String) -> Void = { _ in }) {
        self.init(mark: NotificationMark(cursor: cursor)) { saveCursor($0.cursor ?? "") }
    }

    /// The events for one summary. The first summary (no cursor yet) is silent
    /// for finished tasks; so is an outcome the server says was already read.
    public func derive(_ summary: Summary, toggles: NotificationToggles = .init()) -> [ClientEvent] {
        var events: [ClientEvent] = []
        let before = mark
        let notices = summary.notices?.value
        let markDate = mark.cursor.flatMap(Wire.parseDate)
        for task in (summary.finished ?? []).reversed() {
            let outcome = NotificationMark.outcome(task)
            guard !mark.outcomes.contains(outcome) else { continue }
            // An answer that goes back in time lists nothing new.
            if let markDate, task.completedAt <= markDate { continue }
            mark.outcomes.append(outcome)
            let notice = notices?.notice(for: task.taskId)
            if before.cursor != nil, toggles.taskFinished, notice?.read != true {
                events.append(.taskFinished(task, notice: notice))
            }
        }
        if mark.outcomes.count > NotificationMark.maxOutcomes {
            mark.outcomes.removeFirst(mark.outcomes.count - NotificationMark.maxOutcomes)
        }
        // The cursor never moves back: an older answer keeps the newer mark.
        let wentBack = markDate.flatMap { m in Wire.parseDate(summary.cursor).map { $0 < m } } ?? false
        if !wentBack { mark.cursor = summary.cursor }
        if mark != before { save(mark) }

        let window = summary.cleanWindow.flatMap { toggles.cleanWindow && !$0.fallback ? $0 : nil }
        if let window, window.start > summary.generatedAt {
            if window.start != announcedStart {
                announcedStart = window.start
                events.append(.cleanWindow(window, notice: notices?.cleanWindow))
            }
        } else if announcedStart != nil, window?.start != announcedStart {
            // Gone, fallback-only or switched off. A window that has begun
            // keeps its (delivered) request.
            announcedStart = nil
            events.append(.cleanWindowCleared)
        }
        return events
    }
}

/// Notification text. Titles come from prompts: plain text only, truncated.
public enum NotificationText {
    /// The category of a failed-task notification that offers Retry.
    public static let retryCategory = "task-failed-retry"
    /// The Retry action's identifier in that category.
    public static let retryAction = "retry"

    /// The notification category for `event`: Retry only for a failed task the server says can be retried.
    public static func category(for event: ClientEvent) -> String? {
        if case .taskFinished(let task, _) = event, task.canRetry { return retryCategory }
        return nil
    }

    public static let maxTitle = 100
    /// The server's error line: 140 characters plus its ellipsis.
    public static let maxErrorLine = 141

    public static func truncate(_ text: String, to limit: Int = maxTitle) -> String {
        let flat = text.split(whereSeparator: \.isNewline).joined(separator: " ")
        guard flat.count > limit else { return flat }
        return String(flat.prefix(limit - 1)) + "…"
    }

    public static func content(for event: ClientEvent, timeZone: TimeZone = .current) -> (title: String, body: String)? {
        switch event {
        case .taskFinished(let task, _):
            let title = truncate(task.title ?? task.taskId)
            guard task.status == .failed else { return ("Task completed", title) }
            guard let error = task.error, !error.isEmpty else { return ("Task failed", title) }
            return ("Task failed", "\(title)\n\(truncate(error, to: maxErrorLine))")
        case .cleanWindow(let window, _):
            let start = Format.clock(window.start, timeZone: timeZone)
            let end = Format.clock(window.end, timeZone: timeZone)
            return ("Clean window now", "Clean grid \(start)-\(end). Queued tasks can run.")
        case .cleanWindowCleared:
            return nil
        }
    }
}
