import AppKit
import Foundation
import Observation
import TidegapKit

/// App state for the status item, the window and Settings. It drives the Kit's
/// connect sequence, the event stream and the 60 s fallback poll.
@MainActor
@Observable
final class AppModel {
    private(set) var state: ConnectionState = .connecting
    private(set) var summary: Summary?
    /// Active and paused jobs, fetched with each summary from a server without
    /// `GET /api/view/menu` (its summary has no `menu_bar`).
    private(set) var jobs: [Job] = []
    /// False until a server with jobs answers; hides the Jobs menu.
    private(set) var jobsSupported = false
    @ObservationIgnored private var jobsRequest = 0
    /// The server's menu view or the old Jobs submenu; `GET /api/view/menu` is asked only while the menu opens.
    private(set) var menuSource = MenuSource()
    /// The last readable `GET /api/view/menu` answer.
    var menuAnswer: MenuAnswer? { menuSource.answer }
    @ObservationIgnored private var menuRequest = 0
    /// Shows the page window; set by the app delegate to the status item's window.
    @ObservationIgnored var onShowWindow: () -> Void = {}
    /// The view the page window should show; set by "Integrations…" or "Edit on page".
    /// One-shot: cleared once the page applied it, by "Open Tidegap", and when the
    /// connection drops, so a recreated window opens the Agenda, not an old view.
    private(set) var viewRequest: PageViewRequest?
    @ObservationIgnored private var viewRequestCount = 0
    /// The page's own load in the window, fed by the web view (U44).
    private(set) var page = PageWindow()
    /// A new value loads the page link again (Reload, Retry, a recovery after a failed load).
    private(set) var reloadRequest = 0
    /// Why the last start failed, while the state is the `.offline` it left.
    private(set) var startFailure: LaunchError?
    /// This Mac has no token and never finished the first run.
    private(set) var firstRun = false
    @ObservationIgnored private var pageLink: URL?
    /// Opens App Settings; set by the app delegate to the status item's window.
    @ObservationIgnored var onShowSettings: () -> Void = {}
    /// Where the first run is marked finished: `UserDefaults`, per Tidegap home.
    @ObservationIgnored let firstRunMark: FirstRunMark
    /// The theme the window paints (U46): the kept value first, then the server's.
    private(set) var theme: WindowTheme
    /// Reads the server's theme and keeps it for the next start.
    @ObservationIgnored private var themeReader: ThemeReader!

    @ObservationIgnored let paths: AppPaths
    @ObservationIgnored let controller: ConnectionController
    @ObservationIgnored private var stream: EventStream?
    @ObservationIgnored private var streamKey: String?
    @ObservationIgnored private var pollTask: Task<Void, Never>?
    @ObservationIgnored let notifications = LocalNotificationChannel()
    @ObservationIgnored private var deriver: EventDeriver
    @ObservationIgnored private var askedForNotifications = false
    /// The Settings "Launch at login" toggle; off until the user turns it on.
    @ObservationIgnored let launchAtLogin = LaunchAtLogin(service: MainAppLoginItem())

    init(paths: AppPaths = .current) {
        self.paths = paths
        firstRunMark = FirstRunMark(defaults: .standard, tidegapHome: paths.tidegapHome)
        let themeMark = ThemeMark(defaults: .standard, tidegapHome: paths.tidegapHome)
        theme = WindowTheme(kept: themeMark.kept)
        let discovery = Discovery(tidegapHome: paths.tidegapHome)
        let launcher = ServerLauncher(
            runner: SystemProcessRunner(logURL: paths.serverLog),
            discovery: discovery,
            homeOverride: paths.homeOverride
        )
        controller = ConnectionController(
            store: TokenStore(directory: paths.support),
            launcher: launcher
        )
        // The once-only mark (U38): the server's cursor and the outcomes already announced, per Tidegap home.
        let cursorKey = "cursor:" + paths.tidegapHome.path
        let notifiedKey = "notified:" + paths.tidegapHome.path
        let defaults = UserDefaults.standard
        let mark = NotificationMark(cursor: defaults.string(forKey: cursorKey), outcomes: defaults.stringArray(forKey: notifiedKey) ?? [])
        deriver = EventDeriver(mark: mark) { mark in
            defaults.set(mark.cursor, forKey: cursorKey)
            defaults.set(mark.outcomes, forKey: notifiedKey)
        }
        UserDefaults.standard.register(defaults: [SettingsKey.notifyFinished: true, SettingsKey.notifyCleanWindow: true])
        applySettings()
        controller.cursor = { [weak self] in self?.deriver.cursor }
        controller.onSummary = { [weak self] summary in
            self?.notify(summary)
            self?.loadJobs(summary)
            self?.recoverPage()
        }
        controller.onChange = { [weak self] in self?.sync() }
        themeReader = ThemeReader(mark: themeMark) { [weak self] theme in self?.themeChanged(theme) }
    }

    /// Summary changes become notifications (U16). Asks for permission on
    /// the first connect.
    private func notify(_ summary: Summary) {
        if !askedForNotifications {
            askedForNotifications = true
            notifications.requestAuthorization()
        }
        let defaults = UserDefaults.standard
        let toggles = NotificationToggles(
            taskFinished: defaults.bool(forKey: SettingsKey.notifyFinished),
            cleanWindow: defaults.bool(forKey: SettingsKey.notifyCleanWindow)
        )
        for event in deriver.derive(summary, toggles: toggles) {
            notifications.deliver(event)
        }
    }

    /// Polls `GET /api/jobs` with the summary, as 0.32 did, for a server
    /// without the menu view. A server whose summary has no `jobs` counts
    /// predates jobs: no request, the menu stays hidden.
    private func loadJobs(_ summary: Summary) {
        jobsRequest += 1
        if !menuSource.pollsJobs(menuBar: summary.menuBar != nil) { return }
        guard summary.jobs != nil, let client = controller.client() else {
            setJobs([], supported: false)
            return
        }
        let request = jobsRequest
        Task { [weak self] in
            let result = await client.jobs()
            guard let self, request == self.jobsRequest else { return }
            switch result {
            case .ok(let answer): self.setJobs(answer.jobs, supported: answer.supported)
            case .unpaired: self.refresh()
            case .offline, .error: break
            }
        }
    }

    private func setJobs(_ jobs: [Job], supported: Bool) {
        if self.jobs != jobs { self.jobs = jobs }
        if jobsSupported != supported { jobsSupported = supported }
    }

    /// Asks `GET /api/view/menu` while the menu opens; the menu shows the last
    /// answer at once and redraws in place when this one lands.
    func loadMenu() {
        menuRequest += 1
        guard menuSource.asksMenu(menuBar: summary?.menuBar != nil), let client = controller.client() else { return }
        let request = menuRequest
        Task { [weak self] in
            let result = await client.menu()
            guard let self, request == self.menuRequest else { return }
            if case .unpaired = result { return self.refresh() }
            var source = self.menuSource
            source.apply(result)
            guard source != self.menuSource else { return }
            let wasPolling = self.menuSource.pollsJobs(menuBar: true)
            self.menuSource = source
            // A server without the view, or an answer this app cannot read: the old Jobs submenu until a readable answer.
            if !wasPolling && source.pollsJobs(menuBar: true), let summary = self.summary { self.loadJobs(summary) }
        }
    }

    /// The one request of a menu act. Nil on success, else the line to show
    /// (the server's sentence when it refuses).
    func send(_ act: MenuSend) async -> String? {
        guard let client = controller.client() else { return Self.unreachable }
        let message: String?
        switch await client.send(act) {
        case .ok: message = nil
        case .offline: message = Self.unreachable
        case .unpaired: message = Self.revoked
        case .error(let line): message = line
        }
        refresh()
        loadMenu()
        return message
    }

    /// The app's own version, as the About panel shows it.
    let appVersion = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String

    /// The `cli_version` of the attached server (`ui.json`), or of the CLI found too old; nil while unknown.
    var cliVersion: String? {
        switch state {
        case .connected(let port, _): return controller.launcher.liveServer(port: port)?.cliVersion
        case .needsUpdate(let version): return version
        default: return nil
        }
    }

    static let unreachable = "Tidegap is not reachable."
    static let revoked = "Access revoked. Reconnect in App Settings."

    /// Retry a failed task from its notification: due on the next tick
    /// (`POST /api/tasks/<id>/retry`). A refusal, an unreachable server or a
    /// revoked pairing opens the window, where the page shows the state.
    func retry(_ taskId: String) {
        guard let client = controller.client() else { return showWindow() }
        Task { [weak self] in
            let result = await client.retry(taskId)
            guard let self else { return }
            switch result {
            case .ok: self.refresh()
            case .unpaired, .offline, .error: self.showWindow()
            }
        }
    }

    /// Pause, resume or run now through the attached server. Nil on
    /// success, else the one line to show (the server's sentence on a 409).
    func perform(_ action: JobAction, jobId: String) async -> String? {
        guard let client = controller.client() else { return Self.unreachable }
        let message: String?
        switch await client.jobAction(jobId, action) {
        case .ok(let job):
            if let index = jobs.firstIndex(where: { $0.jobId == job.jobId }) { jobs[index] = job }
            message = nil
        case .offline: message = Self.unreachable
        case .unpaired: message = Self.revoked
        case .error(let line): message = line
        }
        refresh()
        return message
    }

    /// Settings: the command override (argv text) and the port.
    func applySettings() {
        let defaults = UserDefaults.standard
        let command = defaults.string(forKey: SettingsKey.command) ?? ""
        let argv = CommandLineSplitter.split(command)
        controller.launcher.commandOverride = argv.isEmpty ? nil : argv
        let port = defaults.integer(forKey: SettingsKey.port)
        controller.launcher.port = (1...65535).contains(port) ? port : nil
    }

    func start() {
        guard pollTask == nil else { return }
        pollTask = Task { [weak self] in
            await self?.controller.connect()
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 60_000_000_000)
                await self?.controller.refresh()
            }
        }
    }

    func refresh() {
        Task { await controller.refresh() }
    }

    /// Applies Settings and connects again with the stored token.
    func retry() {
        applySettings()
        Task { await controller.connect() }
    }

    /// A notification button's one request; a refusal posts a second notification with the server's sentence.
    func sendFromNotification(_ act: MenuSend, refusal: NotificationRefusal) {
        Task { [weak self] in
            guard let self, let sentence = await self.send(act) else { return }
            self.notifications.refused(refusal, sentence: sentence)
        }
    }

    /// A click on a notification: the window, on the task's page view when the server named one.
    func openFromNotification(_ view: String?) {
        if let view { showView(view) } else { showWindow() }
    }

    func showWindow() {
        viewRequest = nil
        onShowWindow()
    }

    /// The page window applied request `id` (or gave up on it): forget it. A
    /// newer request keeps waiting.
    func viewApplied(_ id: Int) {
        if viewRequest?.id == id { viewRequest = nil }
    }

    /// Opens the page window on Settings → Integrations (KTD9).
    func showIntegrations() { show(.settings) }


    /// Opens a page view a menu item names (`MenuModel.pageView` checked it).
    func showView(_ view: String) {
        guard let view = PageView.menu(view) else { return }
        show(view)
    }

    private func show(_ view: PageView) {
        viewRequestCount += 1
        viewRequest = PageViewRequest(view: view, id: viewRequestCount)
        onShowWindow()
    }

    func reconnect() {
        applySettings()
        Task { await controller.reconnect() }
    }

    func forgetToken() {
        controller.forgetToken()
    }

    /// App Settings' "Found automatically" line: the command and its version, without an override.
    func foundCommand() async -> (path: String, version: String?)? {
        let launcher = controller.launcher
        guard launcher.commandOverride == nil, let path = await launcher.resolveCommand()?.first else { return nil }
        return (path, await launcher.currentVersion())
    }

    /// What the page window shows: the page, or the state's message (U44).
    var windowContent: WindowContent {
        WindowState.content(connection: state, startFailure: startFailure, firstRun: firstRun, page: page)
    }

    /// The page window's state view: a fix control was clicked.
    func fix(_ fix: WindowFix) {
        switch fix {
        case .appSettings: onShowSettings()
        case .reconnect: reconnect()
        case .reload: reloadPage()
        case .retry:
            if state.isConnected { reloadPage() } else { retry() }
        }
    }

    /// One web view callback, after the view update that caused it.
    func pageEvent(_ event: PageWindow.Event) {
        var page = self.page
        page.handle(event)
        if page != self.page { self.page = page }
    }

    private func reloadPage() {
        page.userReloaded(now: Date())
        reloadRequest += 1
    }

    /// The server answered while the page has failed: one new load, at most once per interval.
    private func recoverPage() {
        guard state.isConnected, page.shouldRecover(now: Date()) else { return }
        reloadRequest += 1
    }

    /// Stops polling, the stream, and the child this app started (AE5).
    func shutdown() {
        pollTask?.cancel()
        stream?.stop()
        controller.shutdown()
    }

    /// The page URL with the client token in the fragment (U17).
    var pageURL: URL? { pageURL(view: nil) }

    /// The page URL that opens `view` first.
    func pageURL(view: PageView?) -> URL? {
        guard case .connected(let port, _) = state, let token = controller.token,
              theme.mayLoad else { return nil }
        return Format.pageURL(port: port, token: token, view: view.map { servedPage.route($0.value) })
    }

    /// The page the server serves; a server without the summary field serves the old one.
    var servedPage: ServedPage { summary?.servedPage ?? .classic }

    private func sync() {
        // Assign only changes: @Observable re-renders the status item on every set.
        let wasConnected = state.isConnected
        if state != controller.state { state = controller.state }
        if summary != controller.summary { summary = controller.summary }
        if startFailure != controller.startFailure { startFailure = controller.startFailure }
        firstRunMark.note(state)
        let showsFirstRun = firstRunMark.showsFirstRun(hasToken: controller.token != nil)
        if firstRun != showsFirstRun { firstRun = showsFirstRun }
        askTheme()
        let link = pageURL
        if link != pageLink {
            // A new web view, or a new link in it: it loads from the start.
            pageLink = link
            page.newPage()
        }
        if wasConnected && !state.isConnected && viewRequest != nil {
            // The page goes away: the next connection opens the Agenda.
            viewRequest = nil
        }
        if !state.isConnected {
            // Drop any jobs answer still in flight from the last connection.
            jobsRequest += 1
            setJobs([], supported: false)
            menuRequest += 1
            if menuSource != MenuSource() { menuSource = MenuSource() }
        }
        updateStream()
    }

    private static func serverKey(_ port: Int, _ token: String) -> String { "\(port)|\(token)" }

    /// Reads the stored theme once per server; the window paints the kept value meanwhile.
    private func askTheme(again: Bool = false) {
        guard case .connected(let port, _) = state, let token = controller.token, let client = controller.client() else { return }
        themeReader.ask(server: Self.serverKey(port, token), again: again) { [weak self] in
            let result = await client.appearance()
            if case .unpaired = result { self?.refresh() }
            return result
        }
    }

    private func themeChanged(_ theme: WindowTheme) {
        if theme != self.theme { self.theme = theme }
        sync()
    }

    /// A stream signal: a theme change repaints the window; the rest go to the connection.
    private func handle(_ signal: StreamSignal) async {
        switch signal {
        case .appearance(let choice):
            themeReader.event(choice)
        case .hello(reconnected: true):
            await controller.handle(signal)
            // The theme may have changed while the stream was away.
            askTheme(again: true)
        default:
            await controller.handle(signal)
        }
    }

    /// One stream per (port, token) while a server is attached, offline
    /// included, so the stream's own reconnect refetches once the server
    /// answers again. The controller polls on its signals.
    private func updateStream() {
        guard let port = controller.port, let token = controller.token else {
            stream?.stop()
            stream = nil
            streamKey = nil
            return
        }
        let key = "\(port)|\(token)"
        guard key != streamKey else { return }
        stream?.stop()
        streamKey = key
        let stream = EventStream(port: port, token: token) { [weak self] signal in
            await self?.handle(signal)
        }
        self.stream = stream
        stream.start()
    }
}

enum SettingsKey {
    static let command = "tidegapCommand"
    static let port = "port"
    static let notifyFinished = "notifyTaskFinished"
    static let notifyCleanWindow = "notifyCleanWindow"
    /// True once the user answered the launch-at-login offer (or it was moot).
    static let launchAtLoginOffered = "launchAtLoginOffered"
}

/// Where the app reads and writes. `-home <dir>` (a launch argument) moves
/// all of it under `<dir>`, so a test run never touches the real ~/.tidegap.
struct AppPaths {
    var homeOverride: URL?
    var tidegapHome: URL
    var support: URL
    var serverLog: URL

    static var current: AppPaths {
        let fm = FileManager.default
        if let dir = UserDefaults.standard.string(forKey: "home"), !dir.isEmpty {
            let home = URL(fileURLWithPath: (dir as NSString).expandingTildeInPath, isDirectory: true)
            return AppPaths(
                homeOverride: home,
                tidegapHome: home.appendingPathComponent(".tidegap"),
                support: home.appendingPathComponent("Library/Application Support/Tidegap"),
                serverLog: home.appendingPathComponent("Library/Logs/Tidegap/tidegap-ui.log")
            )
        }
        let home = fm.homeDirectoryForCurrentUser
        let library = fm.urls(for: .libraryDirectory, in: .userDomainMask).first ?? home.appendingPathComponent("Library")
        return AppPaths(
            homeOverride: nil,
            tidegapHome: home.appendingPathComponent(".tidegap"),
            support: library.appendingPathComponent("Application Support/Tidegap"),
            serverLog: library.appendingPathComponent("Logs/Tidegap/tidegap-ui.log")
        )
    }
}

/// A page view the app can ask for: `settings`, `jobs/<id>`, or a view a menu
/// item names. Only these constructors make one, so `value` is always URL-
/// and script-safe (`Format.jobView` and `MenuModel.pageView` check it).
struct PageView: Equatable {
    let value: String

    private init(_ value: String) { self.value = value }

    static let settings = PageView("settings")
    static func job(_ jobId: String) -> PageView? { Format.jobView(jobId).map(PageView.init) }
    static func menu(_ view: String) -> PageView? { MenuModel.pageView(view).map(PageView.init) }
}

/// One request to show a view; `id` tells a repeated request from the last one.
struct PageViewRequest: Equatable {
    let view: PageView
    let id: Int
}
