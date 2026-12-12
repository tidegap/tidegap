import Foundation
import Testing
@testable import TidegapKit

/// The Mac window's native states (U44): one message per cause, and the way back to the page.
@Suite struct WindowStateTests {
    func content(_ state: ConnectionState, startFailure: LaunchError? = nil, firstRun: Bool = false, page: PageWindow = PageWindow()) -> WindowContent {
        WindowState.content(connection: state, startFailure: startFailure, firstRun: firstRun, page: page)
    }

    func message(_ state: ConnectionState, startFailure: LaunchError? = nil, firstRun: Bool = false, page: PageWindow = PageWindow()) -> WindowMessage? {
        if case .message(let m) = content(state, startFailure: startFailure, firstRun: firstRun, page: page) { return m }
        return nil
    }

    func shown() -> PageWindow {
        var page = PageWindow()
        page.handle(.finished(errorStatus: nil))
        return page
    }

    // MARK: Every state

    @Test func everyConnectionStateHasItsWordsAndItsFix() throws {
        let cases: [(ConnectionState, LaunchError?, WindowMessage.Kind, String, String, [WindowFix])] = [
            (.connecting, nil, .connecting, "Connecting to Tidegap…", "Starting the page server on this Mac.", []),
            (.offline(ConnectionState.unreachable), nil, .notReachable, "Tidegap's page is not reachable", "It stopped, or it is starting. Tasks still run.", [.retry]),
            (.revoked, nil, .revoked, "Access revoked", "This app's access token was revoked or removed. Reconnect makes a new one.", [.reconnect]),
            (.tidegapNotFound, nil, .cliMissing, "tidegap not found", "Install it, or set where it is in App Settings.", [.appSettings, .retry]),
            (.needsUpdate(version: "0.18.0"), nil, .cliTooOld, "Update tidegap to 0.19 or later", "Found 0.18.0. Update it, or point App Settings at a newer one.", [.appSettings, .retry]),
            (.offline("tidegap ui did not start within 10 s."), .startTimedOut(seconds: 10), .didNotStart, "Tidegap's page did not start", "It did not answer within 10 seconds.", [.retry]),
        ]
        for (state, failure, kind, heading, line, fixes) in cases {
            let m = try #require(message(state, startFailure: failure))
            #expect(m.kind == kind)
            #expect(m.heading == heading)
            #expect(m.line == line)
            #expect(m.fixes == fixes)
        }
    }

    @Test func aStartFailureKeepsItsTechnicalLineUnderDetails() throws {
        let exited = try #require(message(.offline("x"), startFailure: .exitedDuringStart(lastLine: "port 47821 is in use")))
        #expect(exited.kind == .didNotStart)
        #expect(exited.details == "exited during start: port 47821 is in use")
        #expect(message(.offline("x"), startFailure: .exitedDuringStart(lastLine: nil))?.details == "exited during start without output")
        let spawn = try #require(message(.offline("x"), startFailure: .spawnFailed("permission denied")))
        #expect(spawn.line == "It could not be run.")
        #expect(spawn.details == "permission denied")
        #expect(message(.offline("x"), startFailure: .startTimedOut(seconds: 10))?.details == nil)
        let failed = try #require(message(.failed("exit 1")))
        #expect(failed.kind == .didNotStart)
        #expect(failed.details == "exit 1")
        #expect(failed.fixes == [.retry])
    }

    @Test func theAccessWordsMatchTheMenusStateForTheSameCause() {
        // The menu's "?" items and the window name the same cause the same way.
        #expect(message(.tidegapNotFound)?.heading == Format.accessProblem(.tidegapNotFound)?.title)
        let tooltip = Format.tooltip(state: .offline(ConnectionState.unreachable), summary: nil).split(separator: "\n").map(String.init)
        #expect(message(.offline(ConnectionState.unreachable))?.heading == tooltip[1])
        #expect(message(.offline(ConnectionState.unreachable))?.line == tooltip[2])
        #expect(message(.failed("exit 1"))?.heading == Format.tooltip(state: .failed("exit 1"), summary: nil).split(separator: "\n").map(String.init)[1])
    }

    @Test func theWindowSubtitleNamesEachStateWithTheStateViewsWords() {
        // Finding E of the PR17 review: one term for one state in the subtitle, the state view and the tooltip.
        let states: [ConnectionState] = [
            .connecting, .offline(ConnectionState.unreachable), .offline("The operation couldn’t be completed."),
            .failed("exit 1"), .revoked, .needsUpdate(version: "0.18.0"), .tidegapNotFound,
        ]
        for state in states {
            let headline = Format.headline(state: state, summary: nil)
            #expect(message(state)?.heading == headline, "\(state)")
            if Format.accessProblem(state) == nil {
                #expect(Format.tooltip(state: state, summary: nil).split(separator: "\n").map(String.init)[1] == headline, "\(state)")
            }
        }
        #expect(Format.headline(state: .connecting, summary: nil) == "Connecting to Tidegap…")
        #expect(Format.headline(state: .offline(ConnectionState.unreachable), summary: nil) == "Tidegap's page is not reachable")
        #expect(Format.accessibilityLabel(state: .offline(ConnectionState.unreachable), summary: nil) == "Tidegap: off, the page is not reachable")
        #expect(Format.accessibilityLabel(state: .offline("Could not run tidegap ui: x"), summary: nil) == "Tidegap: off, the page did not start")
        #expect(MenuModel.build(.init(state: .offline("Could not run tidegap ui: x"))).first?.title == WindowState.didNotStartHeading)
        let other = message(.offline("The operation couldn’t be completed."))
        #expect(other?.kind == .didNotStart, "a start that failed for another reason is not 'not reachable'")
        #expect(other?.details == "The operation couldn’t be completed.")
    }

    @Test func theFirstRunSaysThereIsNothingToCopy() throws {
        let m = try #require(message(.connecting, firstRun: true))
        #expect(m.kind == .firstRun)
        #expect(m.heading == "Connecting to Tidegap…")
        #expect(m.line == "Setting up this Mac's access. There is nothing to copy.")
        #expect(m.showsIcon)
        #expect(m.fixes.isEmpty)
        // A step that cannot be done says why, with its own fix.
        #expect(message(.tidegapNotFound, firstRun: true)?.kind == .cliMissing)
    }

    // MARK: The page's own load

    @Test func theWindowShowsThePageOnlyOnceItDrewADocument() {
        var page = PageWindow()
        #expect(message(.connected(port: 47821, ownsServer: true), page: page)?.kind == .loading)
        page.handle(.loadStarted(freshLink: false))
        #expect(message(.connected(port: 47821, ownsServer: true), page: page)?.kind == .loading)
        page.handle(.finished(errorStatus: nil))
        #expect(content(.connected(port: 47821, ownsServer: true), page: page) == .page)
    }

    @Test func everyFailureCallbackLeadsToAState() throws {
        let connected = ConnectionState.connected(port: 47821, ownsServer: false)
        var failed = shown()
        failed.handle(.failed(cancelled: false, description: "Could not connect to the server."))
        let m = try #require(message(connected, page: failed))
        #expect(m.kind == .pageFailed)
        #expect(m.heading == "Tidegap's page did not load")
        #expect(m.details == "Could not connect to the server.")
        #expect(m.fixes == [.retry])

        var error = shown()
        error.handle(.finished(errorStatus: 503))
        #expect(message(connected, page: error)?.details == "The page answered 503.")

        var gone = shown()
        gone.handle(.processTerminated)
        #expect(message(connected, page: gone)?.details == "The page's web process stopped.")

        var cancelled = shown()
        cancelled.handle(.failed(cancelled: true, description: "cancelled"))
        #expect(content(connected, page: cancelled) == .page, "a newer load replaced it: nothing failed")
    }

    @Test func aFreshLinkSaysReconnectingWithReload() throws {
        var page = shown()
        page.handle(.loadStarted(freshLink: true))
        let m = try #require(message(.connected(port: 47821, ownsServer: true), page: page))
        #expect(m.kind == .reconnecting)
        #expect(m.heading == "Reconnecting to Tidegap…")
        #expect(m.line == "If this stays, press Reload.")
        #expect(m.fixes == [.reload])
        page.handle(.finished(errorStatus: nil))
        #expect(content(.connected(port: 47821, ownsServer: true), page: page) == .page)
    }

    // MARK: Transitions and recovery

    @Test func aServerThatGoesAwayWhileThePageIsOpenSaysSoAndTheWindowComesBack() {
        var page = shown()
        #expect(message(.offline(ConnectionState.unreachable), page: PageWindow())?.kind == .notReachable)
        let away = message(.offline(ConnectionState.unreachable), page: page)
        #expect(away?.kind == .wentAway)
        #expect(away?.heading == "Tidegap's page is not reachable")
        #expect(away?.busy == true)
        // Back: a new web view loads, then the page shows; no app restart.
        page.newPage()
        #expect(message(.connected(port: 47821, ownsServer: true), page: page)?.kind == .loading)
        page.handle(.finished(errorStatus: nil))
        #expect(content(.connected(port: 47821, ownsServer: true), page: page) == .page)
    }

    @Test func eachStateLeavesWhenItsCauseEnds() {
        let page = shown()
        for state: ConnectionState in [.revoked, .tidegapNotFound, .needsUpdate(version: "0.18"), .failed("x"), .offline("x"), .connecting] {
            #expect(content(state, page: page) != .page)
            #expect(content(.connected(port: 1, ownsServer: false), page: page) == .page, "connected again from \(state)")
        }
    }

    @Test func aFailedPageLoadsAgainByItselfAtMostOncePerInterval() {
        var page = shown()
        let t0 = date("2026-12-11T10:00:00Z")
        let r1 = page.shouldRecover(now: t0)
        #expect(!r1, "nothing failed")
        page.handle(.failed(cancelled: false, description: "x"))
        let r2 = page.shouldRecover(now: t0)
        #expect(r2)
        let r3 = page.shouldRecover(now: t0.addingTimeInterval(10))
        #expect(!r3, "no reload loop")
        let r4 = page.shouldRecover(now: t0.addingTimeInterval(PageWindow.recoveryInterval))
        #expect(r4)
        page.userReloaded(now: t0.addingTimeInterval(40))
        let r5 = page.shouldRecover(now: t0.addingTimeInterval(50))
        #expect(!r5)
        page.handle(.finished(errorStatus: nil))
        let r6 = page.shouldRecover(now: t0.addingTimeInterval(500))
        #expect(!r6, "shown again")
    }

    // MARK: First-run mark

    @Test func theFirstRunMarkIsSetByTheFirstConnectionAndKeptPerHome() throws {
        let suite = "tidegap-first-run-\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let home = URL(fileURLWithPath: "/tmp/home-a/.tidegap")
        let mark = FirstRunMark(defaults: defaults, tidegapHome: home)
        #expect(mark.showsFirstRun(hasToken: false))
        #expect(!mark.showsFirstRun(hasToken: true), "a stored token is no first run")
        mark.note(.connecting)
        mark.note(.revoked)
        #expect(!mark.isFinished)
        mark.note(.connected(port: 47821, ownsServer: true))
        #expect(mark.isFinished)
        #expect(!mark.showsFirstRun(hasToken: false), "never again, even after the token is gone")
        #expect(defaults.bool(forKey: "firstRunFinished:/tmp/home-a/.tidegap"))
        #expect(FirstRunMark(defaults: defaults, tidegapHome: URL(fileURLWithPath: "/tmp/home-b/.tidegap")).showsFirstRun(hasToken: false))
    }

    @Test func theFirstRunSheetsCarryTheDesignWordsAndAFailureSaysWhy() {
        #expect(FirstRunSheet.offer.title == "Open Tidegap at login?")
        #expect(FirstRunSheet.offer.buttons == ["Launch at Login", "Not Now"])
        #expect(FirstRunSheet.after(.needsApproval) == .approval)
        #expect(FirstRunSheet.approval.title == "Allow Tidegap in Login Items")
        #expect(FirstRunSheet.approval.text == "macOS needs your approval: System Settings › General › Login Items › Allow in the Background › Tidegap.")
        #expect(FirstRunSheet.approval.buttons == ["Open Login Items", "Later"])
        #expect(FirstRunSheet.after(.failed("Operation not permitted"))?.text == "Operation not permitted")
        #expect(FirstRunSheet.after(.enabled) == nil)
        #expect(FirstRunSheet.after(.declined) == nil)
    }

    // MARK: App Settings words

    @Test func theConnectionLineSaysWhomTheAppTalksTo() {
        #expect(AppSettingsWords.connection(.connected(port: 47821, ownsServer: true)).text == "Connected to Tidegap on this Mac (port 47821), started by this app")
        #expect(AppSettingsWords.connection(.connected(port: 47900, ownsServer: false)).text == "Connected to Tidegap on this Mac (port 47900)")
        #expect(AppSettingsWords.connection(.revoked).text == "No token. Reconnect makes a new one.")
        #expect(AppSettingsWords.connection(.needsUpdate(version: "0.18")).text == "tidegap 0.18 is too old. Update to 0.19 or later, or set the command above.")
        #expect(AppSettingsWords.connection(.tidegapNotFound).text == "tidegap not found. Set the command above.")
        #expect(AppSettingsWords.connection(.offline(ConnectionState.unreachable)).text == "Tidegap's page is not reachable. It stopped, or it is starting.")
        #expect(AppSettingsWords.connection(.offline("tidegap ui did not start within 10 s.")).text == "Tidegap's page did not start: tidegap ui did not start within 10 s.")
        #expect(AppSettingsWords.connection(.connected(port: 1, ownsServer: true)).tone == .ok)
        #expect(AppSettingsWords.connection(.revoked).tone == .problem)
    }

    @Test func theCaptionsSayWhatWasFoundAndWhyAControlIsOff() {
        #expect(AppSettingsWords.commandCaption(override: "", found: ("/usr/local/bin/tidegap", "0.31.0")) == "Found automatically: /usr/local/bin/tidegap, 0.31.0")
        #expect(AppSettingsWords.commandCaption(override: " ", found: nil) == "Not found on this Mac. Install tidegap, or set the command.")
        #expect(AppSettingsWords.commandCaption(override: "node /x/index.js", found: ("/usr/local/bin/tidegap", nil)) == "Arguments split on spaces; quote paths with spaces.")
        #expect(AppSettingsWords.launchCaption(status: .enabled, message: nil) == "Approved in System Settings.")
        #expect(AppSettingsWords.launchCaption(status: .notRegistered, message: nil) == nil)
        #expect(AppSettingsWords.launchCaption(status: .requiresApproval, message: LaunchAtLogin.approvalHint) == LaunchAtLogin.approvalHint)
        #expect(AppSettingsWords.forgetUnavailable == "No token to forget. Reconnect makes a new one.")
    }

    // MARK: Routes on the page the server serves

    @Test func aLinkOpensOnTheRouteOfThePageTheServerServes() {
        #expect(ServedPage.next.route("agenda/task/t1") == "agenda/task/t1")
        #expect(ServedPage.next.route("jobs/edit/nightly-1") == "jobs/edit/nightly-1")
        #expect(ServedPage.classic.route("agenda/task/t1") == "task/t1")
        #expect(ServedPage.classic.route("journal/task/t2") == "task/t2")
        #expect(ServedPage.classic.route("jobs/edit/nightly-1") == "jobs/nightly-1")
        #expect(ServedPage.classic.route("settings/integrations") == "settings")
        for view in ["agenda", "jobs", "jobs/new", "jobs/nightly-1", "settings", "timeline", "journal"] {
            #expect(ServedPage.classic.route(view) == view)
            #expect(ServedPage.next.route(view) == view)
        }
    }

    @Test func theSummaryNamesThePageAndAnOlderAnswerMeansTheOldPage() throws {
        let decode = { (extra: String) in try Wire.decoder().decode(Summary.self, from: Data(summaryAnswer(extra).utf8)) }
        #expect(try decode("").servedPage == .classic, "a 0.32.0 answer has no page field")
        #expect(try decode(#", "page": "next""#).servedPage == .next)
        #expect(try decode(#", "page": "classic""#).servedPage == .classic)
        #expect(try decode(#", "page": 7"#).servedPage == .classic, "an unreadable field reads as the old page")
    }

    @Test func theWindowKnowsALoadIsAFreshLink() {
        var routing = PageRouting()
        let link = URL(string: "http://127.0.0.1:47821/#token=t")!
        _ = routing.serverChanged(link: link, start: link, request: nil)
        #expect(!routing.isFreshLoad, "the first load is no fresh link")
        _ = routing.freshLink(restoring: "journal")
        #expect(routing.isFreshLoad, "a replaced reload or Reload: the window reads Reconnecting")
        _ = routing.finished(isErrorPage: false)
        #expect(!routing.isFreshLoad)
    }
}
