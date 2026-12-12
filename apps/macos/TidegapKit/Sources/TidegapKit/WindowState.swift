import Foundation

/// A fix control of a window state. The last one in a message is the default button.
public enum WindowFix: String, Sendable, CaseIterable {
    case appSettings
    case retry
    case reconnect
    case reload

    public var title: String {
        switch self {
        case .appSettings: return "App Settings…"
        case .retry: return "Retry"
        case .reconnect: return "Reconnect"
        case .reload: return "Reload"
        }
    }
}

/// The native view in place of the page: a heading, the cause, the fix.
public struct WindowMessage: Equatable, Sendable {
    public enum Kind: String, Sendable, CaseIterable {
        case connecting
        case firstRun = "first-run"
        case loading
        case reconnecting
        case notReachable = "not-reachable"
        case wentAway = "went-away"
        case revoked
        case cliMissing = "cli-missing"
        case cliTooOld = "cli-too-old"
        case didNotStart = "did-not-start"
        case pageFailed = "page-failed"
    }

    public let kind: Kind
    public let heading: String
    public let line: String
    /// The technical line under a Details disclosure, or nil.
    public let details: String?
    public let fixes: [WindowFix]
    /// A spinner above the heading: the app is at work and the state leaves by itself.
    public let busy: Bool
    /// The app icon above the heading (first run).
    public let showsIcon: Bool

    public init(kind: Kind, heading: String, line: String, details: String? = nil, fixes: [WindowFix] = [], busy: Bool = false, showsIcon: Bool = false) {
        self.kind = kind
        self.heading = heading
        self.line = line
        self.details = details
        self.fixes = fixes
        self.busy = busy
        self.showsIcon = showsIcon
    }
}

/// What the page window shows: the page, or one native message over it.
public enum WindowContent: Equatable, Sendable {
    case page
    case message(WindowMessage)
}

/// The page's own load state in the window, fed by the web view's callbacks.
/// The web view keeps loading under the message, so the window shows the
/// page only once it has drawn a document, never a blank white one.
public struct PageWindow: Equatable, Sendable {
    public enum Event: Equatable, Sendable {
        /// A main-frame load started; `freshLink` for the page link loaded again (an expired link, Reload).
        case loadStarted(freshLink: Bool)
        /// The load finished; an error page is the server's answer of 400 or more.
        case finished(errorStatus: Int?)
        /// The load failed; a cancelled load (a newer one replaced it) changes nothing.
        case failed(cancelled: Bool, description: String)
        /// The web view's content process ended: the page is gone.
        case processTerminated
    }

    public enum Load: Equatable, Sendable {
        case loading(freshLink: Bool)
        case shown
        case failed(String)
    }

    /// The least time between two loads the window starts by itself after a failure.
    public static let recoveryInterval: TimeInterval = 30

    public private(set) var load: Load = .loading(freshLink: false)
    /// A page was shown since the app started: a lost server then reads as gone away.
    public private(set) var wasShown = false
    private var lastRecovery: Date?

    public init() {}

    public mutating func handle(_ event: Event) {
        switch event {
        case .loadStarted(let fresh):
            load = .loading(freshLink: fresh)
        case .finished(let status):
            if let status {
                load = .failed("The page answered \(status).")
            } else {
                load = .shown
                wasShown = true
            }
        case .failed(let cancelled, let description):
            if !cancelled { load = .failed(description) }
        case .processTerminated:
            load = .failed("The page's web process stopped.")
        }
    }

    /// A new web view for a new page link: it loads from the start.
    public mutating func newPage() {
        load = .loading(freshLink: false)
    }

    /// The server answered (a summary) while the page has failed: true when the
    /// window should load the page again, at most once per `recoveryInterval`,
    /// so a page that keeps failing never turns into a reload loop.
    public mutating func shouldRecover(now: Date) -> Bool {
        guard case .failed = load else { return false }
        if let last = lastRecovery, now.timeIntervalSince(last) < Self.recoveryInterval { return false }
        lastRecovery = now
        return true
    }

    /// Retry or Reload by the user: always allowed, and it restarts the interval.
    public mutating func userReloaded(now: Date) {
        lastRecovery = now
    }
}

/// The window's words for every state. Where the menu has words for the same
/// state they are the same (`Format.accessProblem`, `Format.tooltip`).
public enum WindowState {
    /// The page, or the message for the connection, the first run and the page's load.
    public static func content(
        connection: ConnectionState, startFailure: LaunchError?, firstRun: Bool, page: PageWindow
    ) -> WindowContent {
        switch connection {
        case .connecting:
            return .message(firstRun ? firstRunMessage : connecting)
        case .connected:
            switch page.load {
            case .shown: return .page
            case .loading(let fresh): return .message(fresh ? reconnecting : loading)
            case .failed(let why): return .message(pageFailed(why))
            }
        case .offline(let message):
            if let startFailure { return .message(didNotStart(startFailure)) }
            // Any other message is a start that failed for a reason with no case of its own.
            guard message == ConnectionState.unreachable else { return .message(didNotStart(details: message)) }
            return .message(page.wasShown ? wentAway : notReachable)
        case .revoked:
            return .message(revoked)
        case .tidegapNotFound:
            return .message(cliMissing)
        case .needsUpdate(let version):
            return .message(cliTooOld(version))
        case .failed(let message):
            return .message(didNotStart(details: message))
        }
    }

    private static func didNotStart(details: String) -> WindowMessage {
        WindowMessage(kind: .didNotStart, heading: didNotStartHeading, line: "Retry starts it again.", details: details, fixes: [.retry])
    }

    public static let connecting = WindowMessage(
        kind: .connecting, heading: "Connecting to Tidegap…", line: "Starting the page server on this Mac.", busy: true
    )
    public static let firstRunMessage = WindowMessage(
        kind: .firstRun, heading: "Connecting to Tidegap…", line: "Setting up this Mac's access. There is nothing to copy.",
        showsIcon: true
    )
    public static let loading = WindowMessage(
        kind: .loading, heading: "Connecting to Tidegap…", line: "Opening the page.", busy: true
    )
    public static let reconnecting = WindowMessage(
        kind: .reconnecting, heading: "Reconnecting to Tidegap…", line: "If this stays, press Reload.", fixes: [.reload], busy: true
    )
    public static let notReachable = WindowMessage(
        kind: .notReachable, heading: "Tidegap's page is not reachable", line: "It stopped, or it is starting. Tasks still run.",
        fixes: [.retry]
    )
    /// The server went away while the page was open: the menu's words, and the window comes back by itself.
    public static let wentAway = WindowMessage(
        kind: .wentAway, heading: "Tidegap's page is not reachable",
        line: "It stopped, or it is starting. Tasks still run. The page comes back when it answers.", fixes: [.retry], busy: true
    )
    public static let revoked = WindowMessage(
        kind: .revoked, heading: "Access revoked", line: "This app's access token was revoked or removed. Reconnect makes a new one.",
        fixes: [.reconnect]
    )
    public static let cliMissing = WindowMessage(
        kind: .cliMissing, heading: "tidegap not found", line: "Install it, or set where it is in App Settings.",
        fixes: [.appSettings, .retry]
    )

    public static func cliTooOld(_ version: String) -> WindowMessage {
        WindowMessage(
            kind: .cliTooOld, heading: "Update tidegap to 0.19 or later",
            line: "Found \(version). Update it, or point App Settings at a newer one.", fixes: [.appSettings, .retry]
        )
    }

    public static let didNotStartHeading = "Tidegap's page did not start"

    public static func didNotStart(_ failure: LaunchError) -> WindowMessage {
        let line: String
        let details: String?
        switch failure {
        case .startTimedOut(let seconds):
            line = "It did not answer within \(String(format: "%g", seconds)) seconds."
            details = nil
        case .exitedDuringStart(let last):
            line = "It stopped while starting."
            details = last.map { "exited during start: \($0)" } ?? "exited during start without output"
        case .spawnFailed(let message):
            line = "It could not be run."
            details = message
        case .tidegapNotFound:
            return cliMissing
        }
        return WindowMessage(kind: .didNotStart, heading: didNotStartHeading, line: line, details: details, fixes: [.retry])
    }

    public static func pageFailed(_ why: String) -> WindowMessage {
        WindowMessage(
            kind: .pageFailed, heading: "Tidegap's page did not load",
            line: "Tasks still run. It loads again when Tidegap answers.", details: why, fixes: [.retry]
        )
    }
}
