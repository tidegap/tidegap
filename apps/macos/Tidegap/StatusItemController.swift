import AppKit
import Observation
import SwiftUI
import TidegapKit

/// The menu bar item. A left click (or keyboard activation) toggles the page
/// window; a right click or ⌃-click opens the context menu. The title shows
/// what needs the person (`Format.statusTitle`, worded by the server); the
/// clean window and region live in the tooltip and the window subtitle.
@MainActor
final class StatusItemController: NSObject, NSMenuDelegate {
    private let model: AppModel
    private let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    private let menu = NSMenu()
    private var menuOpen = false
    private var mainWindow: NSWindow?
    private var settingsWindow: NSWindow?
    /// Sheets asked for while another is on the page window; each shows when the one before ends.
    private var sheets = SheetQueue<AppSheet>()

    init(model: AppModel) {
        self.model = model
        super.init()
        if let button = item.button {
            button.image = NSImage(named: "MenuBarIcon")
            button.imagePosition = .imageLeading
            button.setAccessibilityLabel("Tidegap")
            button.target = self
            button.action = #selector(clicked)
            button.sendAction(on: [.leftMouseUp, .rightMouseUp])
        }
        buildMenu()
        observe()
    }

    // MARK: Status item

    @objc private func clicked() {
        let event = NSApp.currentEvent
        if event?.type == .rightMouseUp || event?.modifierFlags.contains(.control) == true {
            showMenu()
        } else {
            toggleWindow()
        }
    }

    /// Re-renders the title, tooltip and subtitle on every state or summary
    /// change, and the open menu in place when its answers change.
    private func observe() {
        withObservationTracking {
            render()
        } onChange: { [weak self] in
            Task { @MainActor in self?.observe() }
        }
    }

    private func render() {
        item.button?.title = Format.statusTitle(state: model.state, summary: model.summary)
        item.button?.toolTip = Format.tooltip(state: model.state, summary: model.summary)
        item.button?.appearsDisabled = Format.itemDimmed(state: model.state, summary: model.summary)
        item.button?.setAccessibilityLabel(Format.accessibilityLabel(state: model.state, summary: model.summary))
        mainWindow?.subtitle = subtitle
        paintTheme(mainWindow)
        if menuOpen {
            renderMenu()
        } else {
            // Track the menu's answers too, so a redraw follows them once the menu is open.
            _ = (model.menuAnswer, model.jobs, model.jobsSupported, model.updateStarting)
        }
    }

    /// "Clean 04:00-09:00 · US-MIDA-PJM · 0 active · 1 unread", or the connection state.
    private var subtitle: String {
        let headline = Format.headline(state: model.state, summary: model.summary)
        guard model.state.isConnected, let detail = Format.detail(state: model.state, summary: model.summary) else { return headline }
        return "\(headline) · \(detail)"
    }

    // MARK: Context menu

    private func buildMenu() {
        menu.delegate = self
        menu.autoenablesItems = false
    }

    /// Attaching the menu only while it is open keeps a left click on the window toggle.
    private func showMenu() {
        model.launchAtLogin.refresh()
        menuOpen = true
        renderMenu()
        model.loadMenu()
        item.menu = menu
        item.button?.performClick(nil)
    }

    func menuDidClose(_ menu: NSMenu) {
        item.menu = nil
        menuOpen = false
    }

    /// The menu from the last answers; called on open and on every model change while open.
    private func renderMenu() {
        let lines = MenuModel.build(.init(
            state: model.state, answer: model.menuAnswer, jobs: model.jobs, jobsSupported: model.jobsSupported,
            launchAtLoginTitle: model.launchAtLogin.menuTitle, launchAtLoginOn: model.launchAtLogin.isOn,
            appVersion: model.appVersion, cliVersion: model.cliVersion,
            update: model.summary?.update?.value, updateLine: model.summary?.lines?.value?.update,
            updateStarting: model.updateStarting, loginItemLapsed: model.loginItemLapse.showsLine
        ))
        MenuRenderer.apply(lines, to: menu, target: self, action: #selector(menuClicked(_:)))
    }

    @objc private func menuClicked(_ sender: NSMenuItem) {
        guard let command = MenuRenderer.line(of: sender)?.command else { return }
        switch command {
        case .open(let view): model.showView(view)
        case .send(let act, let confirm): send(act, asking: confirm)
        case .job(let jobId, let action): perform(action, jobId: jobId)
        case .openTidegap: model.openTidegap()
        case .notifications: model.showIntegrations()
        case .appSettings: showSettings()
        case .launchAtLogin: toggleLaunchAtLogin()
        case .retry: model.retry()
        case .updateApp(let app, let cli): present(.updateHint(app: app, cli: cli))
        case .update(let target): startUpdate(target)
        case .updateResult(let line): present(.message(line))
        case .quit: NSApp.terminate(nil)
        }
    }

    /// One request per click, after the server's question when it has one; a refusal shows the server's sentence.
    private func send(_ act: MenuSend, asking confirm: MenuConfirm?) {
        Task { @MainActor [model] in
            if let confirm {
                let alert = NSAlert()
                alert.messageText = confirm.title
                alert.informativeText = confirm.body
                alert.addButton(withTitle: confirm.go)
                alert.addButton(withTitle: confirm.keep).keyEquivalent = "\u{1b}"
                NSApp.activate()
                guard alert.runModal() == .alertFirstButtonReturn else { return }
            }
            guard let message = await model.send(act) else { return }
            Self.show(message)
        }
    }

    /// A job act of the menu for a server without the menu view.
    private func perform(_ action: JobAction, jobId: String) {
        Task { @MainActor [model] in
            guard let message = await model.perform(action, jobId: jobId) else { return }
            Self.show(message)
        }
    }

    private static func show(_ message: String) {
        let alert = NSAlert()
        alert.messageText = message
        alert.alertStyle = .warning
        NSApp.activate()
        alert.runModal()
    }

    /// A click never fails silently (KTD2, KTD5): a refused call shows its
    /// reason; a needed approval shows the hint with "Open Login Items".
    private func toggleLaunchAtLogin() {
        let launchAtLogin = model.launchAtLogin
        guard let line = launchAtLogin.menuClick() else { return }
        let needsApproval = launchAtLogin.status == .requiresApproval
        Task { @MainActor in
            let alert = NSAlert()
            alert.messageText = line
            alert.alertStyle = .warning
            if needsApproval {
                alert.addButton(withTitle: "Open Login Items")
                alert.addButton(withTitle: "OK").keyEquivalent = "\u{1b}"
            }
            NSApp.activate()
            if alert.runModal() == .alertFirstButtonReturn, needsApproval {
                launchAtLogin.openSystemSettings()
            }
        }
    }

    // MARK: Windows

    /// Hides the page window when it is already in front, else shows it.
    func toggleWindow() {
        if let window = mainWindow, window.isVisible, window.isKeyWindow, NSApp.isActive {
            window.orderOut(nil)
            updatePresence()
        } else {
            model.showWindow()
        }
    }

    /// Shows the page window (`WebPageWindow`), creating it on first use.
    func showWindow() {
        let window = mainWindow ?? makeMainWindow()
        mainWindow = window
        bringToFront(window)
    }

    /// The one-time launch-at-login offer: a sheet on the page window, never
    /// `runModal`, so Quit, SIGTERM and a logout still go through (KTD4). Only
    /// the two buttons record an answer; a quit with the sheet open asks
    /// again on the next launch.
    func offerLaunchAtLogin(_ offer: LaunchAtLoginOffer) {
        model.showWindow()
        guard let window = mainWindow else { return }
        let alert = FirstRunSheet.offer.alert()
        alert.beginSheetModal(for: window) { [weak self] response in
            let choice: OfferChoice
            switch response {
            case .alertFirstButtonReturn: choice = .launchAtLogin
            case .alertSecondButtonReturn: choice = .notNow
            default: return
            }
            MainActor.assumeIsolated {
                let outcome = offer.answer(choice)
                // The next sheet starts after this one has left the window.
                DispatchQueue.main.async { self?.showOfferOutcome(outcome, on: window) }
            }
        }
    }

    /// One click, one `POST /api/update`. A started worker shows its steps in the menu; any other
    /// answer is a sheet, never `runModal`, so the quit the update asks for always goes through.
    private func startUpdate(_ target: UpdateTarget) {
        Task { @MainActor [weak self, model] in
            switch await model.startUpdate(target) {
            case nil: break
            case .message(let line): self?.present(.message(line))
            case .hint(let app, let cli): self?.present(.updateHint(app: app, cli: cli))
            }
        }
    }

    /// A sheet on the page window; while another sheet is on it, this one waits for it (`SheetQueue`).
    private func present(_ sheet: AppSheet) {
        model.showWindow()
        guard let window = mainWindow, let now = sheets.ask(sheet, windowHasSheet: window.attachedSheet != nil) else { return }
        begin(now, on: window)
    }

    /// The next waiting sheet, after the one on the window ended.
    private func presentNext(on window: NSWindow) {
        guard let next = sheets.next(windowHasSheet: window.attachedSheet != nil) else { return }
        begin(next, on: window)
    }

    private func begin(_ sheet: AppSheet, on window: NSWindow) {
        let alert = NSAlert()
        switch sheet {
        case .message(let line):
            alert.messageText = line
        case .updateHint(let app, let cli):
            // How to update an app older than its CLI on a server without the app's update.
            // "Copy command" puts the command the sentence names on the pasteboard.
            let words = AppVersion.updateAlert(app: app, cli: cli)
            alert.messageText = words.title
            alert.informativeText = words.body
            alert.addButton(withTitle: "Copy command")
            alert.addButton(withTitle: "OK").keyEquivalent = "\u{1b}"
        }
        alert.beginSheetModal(for: window) { response in
            guard case .updateHint = sheet, response == .alertFirstButtonReturn else { return }
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(AppVersion.updateCommand, forType: .string)
        }
    }

    /// The follow-up sheet: the approval hint with "Open Login Items", or why
    /// launch at login did not turn on. macOS announces a success itself.
    private func showOfferOutcome(_ outcome: OfferOutcome, on window: NSWindow) {
        guard let alert = FirstRunSheet.after(outcome)?.alert() else { return }
        let launchAtLogin = model.launchAtLogin
        alert.beginSheetModal(for: window) { response in
            guard outcome == .needsApproval, response == .alertFirstButtonReturn else { return }
            MainActor.assumeIsolated { launchAtLogin.openSystemSettings() }
        }
    }

    @objc func showSettings() {
        // A reused window does not fire `onAppear`; the toggle must match System Settings.
        model.launchAtLogin.refresh()
        let window = settingsWindow ?? makeWindow(SettingsView(), title: AppSettingsWords.title, resizable: false)
        settingsWindow = window
        bringToFront(window)
    }

    private func makeMainWindow() -> NSWindow {
        let window = makeWindow(WebPageWindow(), title: "Tidegap", resizable: true)
        window.setContentSize(NSSize(width: 1100, height: 760))
        window.center()
        window.setFrameAutosaveName("TidegapMain")
        window.subtitle = subtitle
        // Before the window is first drawn: its first frame has the theme (U46).
        paintTheme(window)
        // A waiting sheet starts once the one before has left the window; the window lives as long as the app.
        NotificationCenter.default.addObserver(forName: NSWindow.didEndSheetNotification, object: window, queue: .main) {
            [weak self, weak window] _ in
            DispatchQueue.main.async { MainActor.assumeIsolated { if let window { self?.presentNext(on: window) } } }
        }
        return window
    }

    /// The page window, its state views and the page paint the theme chosen
    /// in Tidegap; System (nil) follows the Mac.
    private func paintTheme(_ window: NSWindow?) {
        let appearance = model.theme.nsAppearance
        guard let window, window.appearance?.name != appearance?.name else { return }
        window.appearance = appearance
    }

    private func makeWindow(_ content: some View, title: String, resizable: Bool) -> NSWindow {
        let host = NSHostingController(rootView: content.environment(model))
        let window = NSWindow(contentViewController: host)
        window.title = title
        window.styleMask = resizable ? [.titled, .closable, .miniaturizable, .resizable] : [.titled, .closable]
        window.isReleasedWhenClosed = false
        if !resizable { window.center() }
        // The window is kept for reuse, so this observer lives as long as the app.
        NotificationCenter.default.addObserver(forName: NSWindow.willCloseNotification, object: window, queue: .main) {
            [weak self, weak window] _ in
            MainActor.assumeIsolated { self?.updatePresence(closing: window) }
        }
        return window
    }

    /// The policy comes first: the app owns the menu bar only after an
    /// activation that follows the switch to `regular`.
    private func bringToFront(_ window: NSWindow) {
        if window.isMiniaturized { window.deminiaturize(nil) }
        updatePresence(showing: window)
        NSApp.activate()
        window.makeKeyAndOrderFront(nil)
    }

    /// The one place that sets the activation policy (`AppPresence`): a
    /// regular app with a Dock icon, Cmd-Tab and its menu bar while the page
    /// or settings window is open, the menu bar item alone otherwise. `showing`
    /// counts as open before it is ordered front; `closing` counts as closed,
    /// since it is still visible while it closes. The status item, and a sheet
    /// that only exists on a visible window, are not affected by the switch.
    private func updatePresence(showing: NSWindow? = nil, closing: NSWindow? = nil) {
        let windows = [mainWindow, settingsWindow].compactMap { $0 }.filter { $0 !== closing }.map {
            AppPresence.Window(isVisible: $0.isVisible || $0 === showing, isMiniaturized: $0.isMiniaturized)
        }
        let wanted: NSApplication.ActivationPolicy = AppPresence.policy(for: windows) == .regular ? .regular : .accessory
        if NSApp.activationPolicy() != wanted { NSApp.setActivationPolicy(wanted) }
    }
}

/// A sheet of the page window that `SheetQueue` may hold.
enum AppSheet: Equatable {
    /// One sentence, worded by the server or the app.
    case message(String)
    /// "Update the app…" on a server that cannot update the app.
    case updateHint(app: String, cli: String)
}

/// Draws `MenuLine`s into an `NSMenu` and updates it in place: an item keeps
/// its `NSMenuItem` while its id stays, so a refresh does not flash and the
/// highlighted item does not jump. Server text is set as plain strings only.
@MainActor
enum MenuRenderer {
    private final class Box: NSObject {
        let line: MenuLine
        init(_ line: MenuLine) { self.line = line }
    }

    static func line(of entry: NSMenuItem) -> MenuLine? { (entry.representedObject as? Box)?.line }

    static func apply(_ lines: [MenuLine], to menu: NSMenu, target: AnyObject, action: Selector) {
        let current = menu.items
        let keep = MenuModel.reuse(current: current.map { ($0.identifier?.rawValue, self.line(of: $0)?.kind) }, wanted: lines)
        let wanted = zip(lines, keep).map { line, index -> NSMenuItem in
            let entry = index.map { current[$0] } ?? make(line)
            configure(entry, line, target: target, action: action)
            return entry
        }
        for entry in menu.items where !wanted.contains(where: { $0 === entry }) {
            menu.removeItem(entry)
        }
        for (index, entry) in wanted.enumerated() {
            if index < menu.items.count, menu.items[index] === entry { continue }
            if entry.menu === menu { menu.removeItem(entry) }
            menu.insertItem(entry, at: index)
        }
    }

    private static func make(_ line: MenuLine) -> NSMenuItem {
        let entry: NSMenuItem
        switch line.kind {
        case .separator: entry = .separator()
        case .header: entry = .sectionHeader(title: line.title)
        case .item: entry = NSMenuItem(title: line.title, action: nil, keyEquivalent: "")
        }
        entry.identifier = NSUserInterfaceItemIdentifier(line.id)
        return entry
    }

    private static func configure(_ entry: NSMenuItem, _ line: MenuLine, target: AnyObject, action: Selector) {
        var flat = line
        flat.children = nil
        var oldFlat = self.line(of: entry)
        oldFlat?.children = nil
        entry.representedObject = Box(line)
        if oldFlat != flat {
            switch line.kind {
            case .separator: break
            case .header: entry.title = line.title
            case .item: draw(entry, line, target: target, action: action)
            }
        }
        guard line.kind == .item else { return }
        if let children = line.children {
            let submenu = entry.submenu ?? NSMenu()
            submenu.autoenablesItems = false
            apply(children, to: submenu, target: target, action: action)
            if entry.submenu !== submenu { entry.submenu = submenu }
        } else if entry.submenu != nil {
            entry.submenu = nil
        }
    }

    private static func draw(_ entry: NSMenuItem, _ line: MenuLine, target: AnyObject, action: Selector) {
        entry.title = line.title
        entry.attributedTitle = line.line == nil && line.titleRows.count == 1 ? nil : rows(line)
        entry.isEnabled = line.enabled
        entry.target = line.command == nil ? nil : target
        entry.action = line.command == nil ? nil : action
        entry.keyEquivalent = line.key
        entry.keyEquivalentModifierMask = line.key.isEmpty ? [] : .command
        entry.state = line.checked ? .on : .off
        entry.image = line.danger ? dot : nil
        entry.toolTip = line.tooltip
        entry.setAccessibilityLabel(line.accessibilityName)
    }

    /// The title rows in the menu font, the grey line's rows under them, smaller. A disabled item draws both in
    /// the system's disabled text color, as the system draws a disabled plain title, in both themes.
    private static func rows(_ line: MenuLine) -> NSAttributedString {
        let text = NSMutableAttributedString(string: line.titleRows.joined(separator: "\n"), attributes: [
            .font: NSFont.menuFont(ofSize: 0),
            .foregroundColor: line.enabled ? NSColor.labelColor : NSColor.disabledControlTextColor,
        ])
        if !line.lineRows.isEmpty {
            text.append(NSAttributedString(string: "\n" + line.lineRows.joined(separator: "\n"), attributes: [
                .font: NSFont.menuFont(ofSize: NSFont.smallSystemFontSize),
                .foregroundColor: line.enabled ? NSColor.secondaryLabelColor : NSColor.disabledControlTextColor,
            ]))
        }
        return text
    }

    /// The red dot before an item that needs the person.
    private static let dot: NSImage = {
        let image = NSImage(size: NSSize(width: 8, height: 8), flipped: false) { rect in
            NSColor.systemRed.setFill()
            NSBezierPath(ovalIn: rect.insetBy(dx: 0.5, dy: 0.5)).fill()
            return true
        }
        return image
    }()
}
