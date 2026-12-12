import Foundation

/// The first run's mark: set once this Mac first connected to Tidegap, so the
/// first-run view never shows again. It lives in the app's user defaults under
/// `firstRunFinished:<Tidegap home path>`, one per Tidegap home like the
/// notification mark, so a `-home` test run has its own.
public struct FirstRunMark {
    public static func key(tidegapHome: URL) -> String { "firstRunFinished:" + tidegapHome.path }

    private let defaults: UserDefaults
    private let key: String

    public init(defaults: UserDefaults, tidegapHome: URL) {
        self.defaults = defaults
        self.key = Self.key(tidegapHome: tidegapHome)
    }

    public var isFinished: Bool { defaults.bool(forKey: key) }

    /// True while the window should show the first-run view: never connected, and no token stored yet.
    public func showsFirstRun(hasToken: Bool) -> Bool { !hasToken && !isFinished }

    /// Called on every state change: the first connection finishes the first run.
    public func note(_ state: ConnectionState) {
        if state.isConnected, !isFinished { defaults.set(true, forKey: key) }
    }
}

/// A sheet of the first run: its title, text and buttons, the default one first (as `NSAlert` orders them).
public struct FirstRunSheet: Equatable, Sendable {
    public let id: String
    public let title: String
    public let text: String?
    public let buttons: [String]
    public let warning: Bool

    /// The one-time question after the first page.
    public static let offer = FirstRunSheet(
        id: "login-offer", title: "Open Tidegap at login?",
        text: "The menu bar item and its notifications then come back by themselves after a restart. "
            + "You can change this later in the menu or in App Settings.",
        buttons: ["Launch at Login", "Not Now"], warning: false
    )
    /// macOS registered the login item but waits for the person's approval.
    public static let approval = FirstRunSheet(
        id: "approval", title: "Allow Tidegap in Login Items", text: LaunchAtLogin.approvalHint,
        buttons: ["Open Login Items", "Later"], warning: true
    )

    /// Launch at login did not turn on: the system's reason, so the step says why.
    public static func failed(_ line: String) -> FirstRunSheet {
        FirstRunSheet(id: "failed", title: "Launch at login is off", text: line, buttons: ["OK"], warning: true)
    }

    /// The sheet that follows an answer, or nil (on, or declined: macOS announces a success itself).
    public static func after(_ outcome: OfferOutcome) -> FirstRunSheet? {
        switch outcome {
        case .enabled, .declined: return nil
        case .needsApproval: return approval
        case .failed(let line): return failed(line)
        }
    }
}

/// The App Settings window's words: the captions, the connection line and why a control is unavailable.
public enum AppSettingsWords {
    public static let title = "Tidegap App Settings"
    public static let commandPrompt = "tidegap (found automatically)"
    public static let portPrompt = String(ServerLauncher.defaultUIPort)

    /// The caption under Command: what was found, or how the field is read.
    public static func commandCaption(override: String, found: (path: String, version: String?)?) -> String {
        if !override.trimmingCharacters(in: .whitespaces).isEmpty {
            return "Arguments split on spaces; quote paths with spaces."
        }
        guard let found else { return "Not found on this Mac. Install tidegap, or set the command." }
        return "Found automatically: " + found.path + (found.version.map { ", " + $0 } ?? "")
    }

    /// The caption under Launch at login: the approval or the failure line, else "Approved" when on.
    public static func launchCaption(status: LoginItemStatus, message: String?) -> String? {
        if let message { return message }
        return status == .enabled ? "Approved in System Settings." : nil
    }

    public enum Tone: Sendable { case ok, working, problem }

    /// The connection line in words: whom the app talks to, or what stops it.
    public static func connection(_ state: ConnectionState) -> (tone: Tone, text: String) {
        switch state {
        case .connecting: return (.working, "Connecting to Tidegap…")
        case .connected(let port, let owns):
            return (.ok, "Connected to Tidegap on this Mac (port \(port))" + (owns ? ", started by this app" : ""))
        case .offline(let message):
            return (.problem, message == ConnectionState.unreachable
                ? "Tidegap's page is not reachable. It stopped, or it is starting."
                : "Tidegap's page did not start: " + message)
        case .revoked: return (.problem, "No token. Reconnect makes a new one.")
        case .needsUpdate(let version): return (.problem, "tidegap \(version) is too old. Update to 0.19 or later, or set the command above.")
        case .tidegapNotFound: return (.problem, "tidegap not found. Set the command above.")
        case .failed(let message): return (.problem, "Tidegap's page did not start: " + message)
        }
    }

    public static let applyCaption = "Uses the command and port above."
    public static let reconnectCaption = "Makes a new access token. The only way back after a revoke."
    public static let forgetCaption = "This app stops talking to Tidegap until Reconnect."
    /// Forget Token… is unavailable without a token; this says why, beside it.
    public static let forgetUnavailable = "No token to forget. Reconnect makes a new one."
    public static let forgetConfirmTitle = "Forget this app's access token?"
}
