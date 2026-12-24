import Foundation

/// When the app opens its page window at launch. A launch by the user (Finder,
/// Launchpad, Spotlight, `open`) shows it; a launch at login stays silent, with
/// only the menu bar item. `--show-window` always shows it.
public enum LaunchWindowRule {
    /// `kAEOpenApplication` ('oapp'): the Apple event that launches an app.
    static let openApplication: UInt32 = 0x6F61_7070
    /// `keyAELaunchedAsLogInItem` ('lgit'): the value of the open event's
    /// `keyAEPropData` when macOS launches the app as a login item, which is
    /// how `SMAppService.mainApp` starts it at login.
    static let launchedAsLoginItem: UInt32 = 0x6C67_6974

    /// - Parameters:
    ///   - arguments: the launch arguments.
    ///   - eventID: the event id of the Apple event that launched the app, nil without one.
    ///   - launchProperty: the enum code of that event's `keyAEPropData` parameter, nil without one.
    public static func showsWindow(arguments: [String], eventID: UInt32?, launchProperty: UInt32?) -> Bool {
        if arguments.contains("--show-window") { return true }
        return !(eventID == openApplication && launchProperty == launchedAsLoginItem)
    }
}

/// The activation policy the app runs with. `regular` has a Dock icon, a
/// Cmd-Tab entry and the app's own menu bar; `accessory` has only the menu
/// bar item (the `LSUIElement` launch state).
public enum AppPresence: Sendable, Equatable {
    case regular
    case accessory

    /// One of the app's own windows: the page window or the settings window.
    public struct Window: Sendable, Equatable {
        public var isVisible: Bool
        public var isMiniaturized: Bool

        public init(isVisible: Bool, isMiniaturized: Bool) {
            self.isVisible = isVisible
            self.isMiniaturized = isMiniaturized
        }
    }

    /// `regular` while one of the windows is open; a miniaturized window
    /// counts as open, because its Dock tile holds it. `accessory` otherwise.
    public static func policy(for windows: [Window]) -> AppPresence {
        windows.contains { $0.isVisible || $0.isMiniaturized } ? .regular : .accessory
    }
}
