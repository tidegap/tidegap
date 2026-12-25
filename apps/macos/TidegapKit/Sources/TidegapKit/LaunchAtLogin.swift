import Foundation
import Observation
import ServiceManagement

/// The login item state, as `SMAppService.Status` reports it.
public enum LoginItemStatus: Sendable, Equatable {
    case enabled
    case notRegistered
    /// Registered, but turned off in System Settings > General > Login Items.
    case requiresApproval
    case notFound

    /// One value per system status; a value this build does not know reads
    /// as `notRegistered`.
    public init(_ status: SMAppService.Status) {
        switch status {
        case .enabled: self = .enabled
        case .requiresApproval: self = .requiresApproval
        case .notFound: self = .notFound
        case .notRegistered: self = .notRegistered
        @unknown default: self = .notRegistered
        }
    }
}

/// The login item calls the toggle and the menu item need.
/// `MainAppLoginItem` is the real one; tests pass a fake.
public protocol LoginItemService {
    var status: LoginItemStatus { get }
    func register() throws
    func unregister() throws
    /// Opens System Settings > General > Login Items.
    func openSystemSettings()
}

/// `SMAppService.mainApp`: this app as its own login item (macOS 13+).
public struct MainAppLoginItem: LoginItemService {
    public init() {}

    public var status: LoginItemStatus { LoginItemStatus(SMAppService.mainApp.status) }

    public func register() throws { try SMAppService.mainApp.register() }
    public func unregister() throws { try SMAppService.mainApp.unregister() }
    public func openSystemSettings() { SMAppService.openSystemSettingsLoginItems() }
}

/// The "Launch at login" toggle in Settings and the right-click menu item.
/// Off until the user turns it on; it reads the system state, so a change in
/// System Settings shows here.
@MainActor
@Observable
public final class LaunchAtLogin {
    /// The approval macOS waits for: the line under the toggle and the first run's second sheet.
    public nonisolated static let approvalHint = "macOS needs your approval: System Settings › General › Login Items › Allow in the Background › Tidegap."

    public private(set) var isOn = false
    public private(set) var status: LoginItemStatus = .notRegistered
    /// One line under the toggle: the approval hint or the last error.
    public private(set) var message: String?

    /// Called after each toggle by the person with whether it is on now (registered, or waiting for
    /// approval), so the app remembers that the person wanted it (`LoginItemLapse`).
    @ObservationIgnored public var onUserSet: ((Bool) -> Void)?
    /// Called after each read of the system state with the status read (`LoginItemLapse`).
    @ObservationIgnored public var onRefresh: ((LoginItemStatus) -> Void)?

    @ObservationIgnored private let service: LoginItemService
    /// The last toggle's failure line and the status it was set at. A
    /// refresh keeps the line until the status changes.
    @ObservationIgnored private var failure: (line: String, status: LoginItemStatus)?

    public init(service: LoginItemService) {
        self.service = service
        refresh()
    }

    /// Re-reads the system state. Settings calls it when it opens and when
    /// the app becomes active; the menu calls it when it opens. A failure
    /// line stays while the status is the one it was set at, so coming back
    /// from System Settings with nothing changed still says why.
    public func refresh() {
        status = service.status
        isOn = status == .enabled
        if failure?.status != status { failure = nil }
        message = status == .requiresApproval ? Self.approvalHint : failure?.line
        onRefresh?(status)
    }

    /// Registers or unregisters the app. When the system state does not
    /// follow, the toggle goes back to it and `message` says why. A new
    /// toggle shows only its own outcome.
    public func set(_ on: Bool) {
        guard on != isOn else { return }
        failure = nil
        let line: String?
        do {
            if on { try service.register() } else { try service.unregister() }
            refresh()
            line = isOn != on ? "Launch at login is still \(isOn ? "on" : "off"). Check General > Login Items in System Settings." : nil
        } catch {
            refresh()
            line = "Could not turn launch at login \(on ? "on" : "off"): \(error.localizedDescription)"
        }
        // The approval hint wins over a failure line, as it did before.
        if let line, message == nil {
            failure = (line, status)
            message = line
        }
        onUserSet?(isOn || status == .requiresApproval)
    }

    public func openSystemSettings() { service.openSystemSettings() }

    /// The right-click menu item's title; it names a needed approval.
    public var menuTitle: String {
        status == .requiresApproval ? "Launch at Login (needs approval)" : "Launch at Login"
    }

    /// A click on the right-click menu item. It re-reads the state first.
    /// Needs approval: opens System Settings > Login Items and calls nothing
    /// else, since the system refuses `register()` in that state. Otherwise
    /// it toggles. Returns the line to show (the approval hint or why the
    /// call failed), or nil when there is nothing to show.
    public func menuClick() -> String? {
        refresh()
        if status == .requiresApproval {
            openSystemSettings()
            return nil
        }
        set(!isOn)
        return message
    }
}

/// The two answers to the launch-at-login offer.
public enum OfferChoice: Sendable {
    case launchAtLogin
    case notNow
}

/// What an answer to the offer led to; the app shows a follow-up only for
/// `needsApproval` and `failed`.
public enum OfferOutcome: Sendable, Equatable {
    case enabled
    case needsApproval
    case declined
    /// The line that says why launch at login did not turn on.
    case failed(String)
}

/// The one-time launch-at-login offer at app launch. The app keeps the
/// "answered" flag; this type decides when to ask and what an answer does.
@MainActor
public final class LaunchAtLoginOffer {
    private let launchAtLogin: LaunchAtLogin
    private let isolated: Bool
    private let isAnswered: () -> Bool
    private let markAnswered: () -> Void

    /// `isolated`: a `-home` run, which never offers and never writes the flag.
    public init(
        launchAtLogin: LaunchAtLogin,
        isolated: Bool,
        isAnswered: @escaping () -> Bool,
        markAnswered: @escaping () -> Void
    ) {
        self.launchAtLogin = launchAtLogin
        self.isolated = isolated
        self.isAnswered = isAnswered
        self.markAnswered = markAnswered
    }

    /// True when the app should ask now. An item that is on, or turned off
    /// in System Settings, records the offer as answered without asking.
    public func isDue() -> Bool {
        guard !isolated, !isAnswered() else { return false }
        launchAtLogin.refresh()
        switch launchAtLogin.status {
        case .enabled, .requiresApproval:
            markAnswered()
            return false
        case .notRegistered, .notFound:
            return true
        }
    }

    /// Records the answer first, so the app never asks again, then acts on it.
    public func answer(_ choice: OfferChoice) -> OfferOutcome {
        markAnswered()
        guard choice == .launchAtLogin else { return .declined }
        launchAtLogin.refresh()
        launchAtLogin.set(true)
        switch launchAtLogin.status {
        case .enabled: return .enabled
        case .requiresApproval: return .needsApproval
        case .notRegistered, .notFound:
            return .failed(launchAtLogin.message ?? "Could not turn launch at login on.")
        }
    }
}

/// After an update macOS may drop the login item of the new bundle. On a launch of a new
/// version, when launch at login was on before and is off now, the menu shows one line; the
/// app never registers again by itself. "Was on" lives in the app's defaults, set when the
/// person turns it on (or a launch finds it on) and cleared when they turn it off or the line
/// was shown. A `-home` run (nil defaults) reads and writes nothing.
@MainActor
public final class LoginItemLapse {
    public static let wasOnKey = "launchAtLoginWasOn"
    public static let versionKey = "lastLaunchedVersion"
    public nonisolated static let title = "Launch at Login went off with the update"
    public nonisolated static let hint = "Turn it on again below if you want it."

    private let defaults: UserDefaults?
    /// True from a launch that found the lapse until launch at login is on again.
    public private(set) var showsLine = false
    /// Set by `launched`; reads before it are the launch's own and change nothing.
    private var launchSeen = false

    public init(defaults: UserDefaults?) {
        self.defaults = defaults
    }

    /// Once per launch, with the app's version and the system's status of the login item.
    public func launched(version: String?, status: LoginItemStatus) {
        guard let defaults else { return }
        defer { launchSeen = true }
        let last = defaults.string(forKey: Self.versionKey)
        if let version { defaults.set(version, forKey: Self.versionKey) }
        if status == .enabled || status == .requiresApproval {
            defaults.set(true, forKey: Self.wasOnKey)
            return
        }
        guard let last, let version, last != version, defaults.bool(forKey: Self.wasOnKey) else { return }
        defaults.set(false, forKey: Self.wasOnKey)
        showsLine = true
    }

    /// A read of the system state after the launch (menu, Settings). Turned off in System
    /// Settings, it forgets "was on", so the next update shows no false line; on again, it
    /// remembers it and hides the line.
    public func observed(status: LoginItemStatus) {
        guard launchSeen, let defaults else { return }
        let on = status == .enabled || status == .requiresApproval
        defaults.set(on, forKey: Self.wasOnKey)
        if on { showsLine = false }
    }

    /// The person turned launch at login on or off.
    public func userSet(on: Bool) {
        defaults?.set(on, forKey: Self.wasOnKey)
        showsLine = false
    }
}
