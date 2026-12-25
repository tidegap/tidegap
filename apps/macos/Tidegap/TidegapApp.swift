import AppKit
import SwiftUI
import TidegapKit
import WebKit

/// The menu bar item and its windows are AppKit (`StatusItemController`): a
/// SwiftUI `MenuBarExtra` cannot open a window on a left click. The one scene
/// is an extra that is never inserted, so SwiftUI adds no Settings menu item.
@main
struct TidegapApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var delegate

    var body: some Scene {
        MenuBarExtra("Tidegap", isInserted: .constant(false)) { EmptyView() }
    }
}

final class AppDelegate: NSObject, NSApplicationDelegate {
    @MainActor let model = AppModel()
    @MainActor private var statusItem: StatusItemController?
    @MainActor private var termination: TerminationSignals?

    @MainActor func applicationDidFinishLaunching(_ notification: Notification) {
        // SIGTERM (`killall Tidegap`) quits like Quit, so the server this app
        // started stops too (applicationWillTerminate).
        termination = TerminationSignals([SIGTERM], queue: .main) {
            MainActor.assumeIsolated { NSApp.terminate(nil) }
        }
        // `tidegap update --app` finds this process by this file, and waits for a new one after it opened a new bundle.
        model.writeProcessFile()
        model.loginItemLapse.launched(version: model.appVersion, status: model.launchAtLogin.status)
        let statusItem = StatusItemController(model: model)
        self.statusItem = statusItem
        addMissingMenus(settingsTarget: statusItem)
        model.onShowWindow = { [weak statusItem] in statusItem?.showWindow() }
        model.onShowSettings = { [weak statusItem] in statusItem?.showSettings() }
        model.notifications.onOpen = { [model] view in model.openFromNotification(view) }
        model.notifications.onSend = { [model] act, refusal in model.sendFromNotification(act, refusal: refusal) }
        model.notifications.onRetry = { [model] taskId in model.retry(taskId) }
        model.start()
        // A launch at login stays silent: no window, and no launch-at-login offer either.
        guard launchShowsWindow() else { return }
        model.showWindow()
        offerLaunchAtLogin(on: statusItem)
    }

    /// A launch by the user shows the page window; a launch at login stays
    /// silent. The open event is still the current Apple event here.
    @MainActor private func launchShowsWindow() -> Bool {
        let event = NSAppleEventManager.shared().currentAppleEvent
        return LaunchWindowRule.showsWindow(
            arguments: CommandLine.arguments,
            eventID: event?.eventID,
            launchProperty: event?.paramDescriptor(forKeyword: keyAEPropData)?.enumCodeValue
        )
    }

    /// A click on the app in Finder, Launchpad, Spotlight or the Dock while it
    /// runs shows the page window, as a left click on the menu bar item does.
    @MainActor func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        model.showWindow()
        return false
    }

    /// Asks once whether to launch at login (R1-R4). The answer lives in the
    /// app's own defaults; a `-home` run never asks and never writes it.
    @MainActor private func offerLaunchAtLogin(on statusItem: StatusItemController) {
        let defaults = UserDefaults.standard
        let offer = LaunchAtLoginOffer(
            launchAtLogin: model.launchAtLogin,
            isolated: model.paths.homeOverride != nil,
            isAnswered: { defaults.bool(forKey: SettingsKey.launchAtLoginOffered) },
            markAnswered: { defaults.set(true, forKey: SettingsKey.launchAtLoginOffered) }
        )
        if offer.isDue() { statusItem.offerLaunchAtLogin(offer) }
    }

    /// A quit is never held back, so the quit an update asks for (`tidegap update --app`) goes
    /// through at once: no question, no wait on the server.
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        .terminateNow
    }

    /// Quit or SIGTERM stops only the server this app started (AE5).
    @MainActor func applicationWillTerminate(_ notification: Notification) {
        model.shutdown()
    }

    /// The main menu. It shows while a window is open (the app is a regular
    /// app then, `StatusItemController.updatePresence`), and the edit, reload
    /// and close keys (Cmd-C, Cmd-V, Cmd-Z, Cmd-R, Cmd-W…) act only through its
    /// items. SwiftUI may build some of it for this app, so each item is added
    /// only when its action is missing. A nil target lets the responder chain
    /// route each action to the key window: Reload reaches the page's web
    /// view, whose navigation delegate turns it into a fresh link.
    @MainActor private func addMissingMenus(settingsTarget: AnyObject) {
        let main = NSApp.mainMenu ?? NSMenu()
        let app = appMenu(in: main)
        app.addIfMissing(main, "About Tidegap", #selector(NSApplication.orderFrontStandardAboutPanel(_:)), at: 0)
        if !main.contains(action: #selector(StatusItemController.showSettings)) {
            let at = app.items.first?.action == #selector(NSApplication.orderFrontStandardAboutPanel(_:)) ? 1 : 0
            app.insertItem(.separator(), at: at)
            let settings = NSMenuItem(title: "Settings…", action: #selector(StatusItemController.showSettings), keyEquivalent: ",")
            settings.target = settingsTarget
            app.insertItem(settings, at: at + 1)
        }
        if !main.contains(action: #selector(NSApplication.hide(_:))) { app.addItem(.separator()) }
        app.addIfMissing(main, "Hide Tidegap", #selector(NSApplication.hide(_:)), key: "h")
        app.addIfMissing(main, "Hide Others", #selector(NSApplication.hideOtherApplications(_:)), key: "h", modifiers: [.command, .option])
        app.addIfMissing(main, "Show All", #selector(NSApplication.unhideAllApplications(_:)))
        if !main.contains(action: #selector(NSApplication.terminate(_:))) { app.addItem(.separator()) }
        app.addIfMissing(main, "Quit Tidegap", #selector(NSApplication.terminate(_:)), key: "q")

        let edit = menu("Edit", in: main)
        edit.addIfMissing(main, "Undo", Selector(("undo:")), key: "z")
        edit.addIfMissing(main, "Redo", Selector(("redo:")), key: "Z")
        if !main.contains(action: #selector(NSText.cut(_:))) { edit.addItem(.separator()) }
        edit.addIfMissing(main, "Cut", #selector(NSText.cut(_:)), key: "x")
        edit.addIfMissing(main, "Copy", #selector(NSText.copy(_:)), key: "c")
        edit.addIfMissing(main, "Paste", #selector(NSText.paste(_:)), key: "v")
        edit.addIfMissing(main, "Select All", #selector(NSText.selectAll(_:)), key: "a")

        menu("View", in: main).addIfMissing(main, "Reload", #selector(WKWebView.reload(_:)), key: "r")

        let window = menu("Window", in: main)
        window.addIfMissing(main, "Minimize", #selector(NSWindow.performMiniaturize(_:)), key: "m")
        window.addIfMissing(main, "Close", #selector(NSWindow.performClose(_:)), key: "w")

        NSApp.mainMenu = main
        NSApp.windowsMenu = main.item(withTitle: "Window")?.submenu
    }

    /// The app menu is the first item of the main menu; the system shows its
    /// title as the app's name. Made when SwiftUI built none.
    @MainActor private func appMenu(in main: NSMenu) -> NSMenu {
        if let first = main.items.first?.submenu, first.contains(action: #selector(NSApplication.terminate(_:))) {
            return first
        }
        let app = NSMenu(title: "Tidegap")
        main.insertItem(withTitle: "Tidegap", action: nil, keyEquivalent: "", at: 0).submenu = app
        return app
    }

    /// The top-level menu with this title, made at the end when missing.
    @MainActor private func menu(_ title: String, in main: NSMenu) -> NSMenu {
        if let existing = main.item(withTitle: title)?.submenu { return existing }
        let made = NSMenu(title: title)
        main.addItem(withTitle: title, action: nil, keyEquivalent: "").submenu = made
        return made
    }
}

private extension NSMenu {
    /// True when this menu or one of its submenus has an item for `action`.
    func contains(action: Selector) -> Bool {
        items.contains { $0.action == action || $0.submenu?.contains(action: action) == true }
    }

    /// Adds an item for `action` (at the end, or at `index`) unless `main`
    /// already has one anywhere.
    func addIfMissing(_ main: NSMenu, _ title: String, _ action: Selector, key: String = "",
                      modifiers: NSEvent.ModifierFlags = .command, at index: Int? = nil) {
        guard !main.contains(action: action) else { return }
        let item = NSMenuItem(title: title, action: action, keyEquivalent: key)
        item.keyEquivalentModifierMask = modifiers
        insertItem(item, at: index ?? items.count)
    }
}
