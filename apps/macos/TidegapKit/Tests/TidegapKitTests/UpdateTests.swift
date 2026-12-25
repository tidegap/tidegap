import Foundation
import Testing
@testable import TidegapKit

/// The process file `tidegap update --app` finds the app by (spec, "The Mac app's process file").
@Suite struct AppProcessFileTests {
    /// `ps -o lstart=` of `pid`, read as the CLI reads it (UTC, C locale), to the second.
    func psStart(_ pid: Int32) throws -> Date {
        let ps = Process()
        ps.executableURL = URL(fileURLWithPath: "/bin/ps")
        ps.arguments = ["-ww", "-o", "lstart=", "-p", String(pid)]
        ps.environment = ["TZ": "UTC", "LC_ALL": "C"]
        let out = Pipe()
        ps.standardOutput = out
        try ps.run()
        let data = out.fileHandleForReading.readDataToEndOfFile()
        ps.waitUntilExit()
        let text = String(decoding: data, as: UTF8.self).split(whereSeparator: \.isWhitespace).joined(separator: " ")
        let format = DateFormatter()
        format.locale = Locale(identifier: "en_US_POSIX")
        format.timeZone = TimeZone(identifier: "UTC")
        format.dateFormat = "EEE MMM d HH:mm:ss yyyy"
        return try #require(format.date(from: text), "ps said \(text)")
    }

    /// The written start time is the kernel's start of the process, which `ps` shows to the
    /// second, and it passes the CLI's check (`startedAsRecorded`: started within 1 s after
    /// and 5 s before the recorded time). The test process and launchd (pid 1, started long
    /// before "now") both.
    @Test(arguments: [getpid(), 1])
    func theStartTimeIsTheKernelsAsPsShowsIt(pid: Int32) throws {
        let record = try #require(AppProcessFile.record(pid: pid, bundlePath: "/Applications/Tidegap.app", version: "0.37.0"))
        let recorded = try #require(Wire.parseDate(record.startedAt))
        let started = try psStart(pid)
        #expect(recorded.timeIntervalSince1970.rounded(.down) == started.timeIntervalSince1970)
        let ms = (recorded.timeIntervalSince1970 - started.timeIntervalSince1970) * 1000
        #expect(ms >= -1000 && ms <= 5000)
        #expect(record.startedAt.hasSuffix("Z"))
    }

    @Test func theFileHasTheContractsKeysModeAndNoTempLeft() throws {
        let dir = tempDir().appendingPathComponent("Library/Application Support/Tidegap")
        let file = AppProcessFile(directory: dir)
        let record = try #require(AppProcessFile.record(
            pid: 4242, bundlePath: "/Applications/Tidegap.app/", version: "0.37.0", startTime: { _ in 1_797_500_000.25 }
        ))
        try file.write(record)
        let object = try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: file.url)) as? [String: Any])
        #expect(Set(object.keys) == ["pid", "started_at", "bundle_path", "version"])
        #expect(object["pid"] as? Int == 4242)
        #expect(object["started_at"] as? String == "2026-12-17T09:33:20.250Z")
        #expect(object["bundle_path"] as? String == "/Applications/Tidegap.app")
        #expect(object["version"] as? String == "0.37.0")
        let mode = try FileManager.default.attributesOfItem(atPath: file.url.path)[.posixPermissions] as? Int
        #expect(mode == 0o600)
        #expect(try FileManager.default.contentsOfDirectory(atPath: dir.path) == [AppProcessFile.name])
        // A new launch writes over it.
        try file.write(AppProcessFile.Record(pid: 4343, startedAt: record.startedAt, bundlePath: record.bundlePath, version: "0.37.1"))
        #expect(file.read()?.pid == 4343)
        #expect(try FileManager.default.contentsOfDirectory(atPath: dir.path) == [AppProcessFile.name])
    }

    @Test func noStartTimeWritesNoRecord() {
        #expect(AppProcessFile.record(pid: 4242, bundlePath: "/Applications/Tidegap.app", version: "0.37.0", startTime: { _ in nil }) == nil)
    }
}

/// `update.lock` by the CLI's rule, on a fake monotonic clock and wall clock.
@Suite struct UpdateLockTests {
    final class Clock: @unchecked Sendable {
        var ms: UInt64 = 1_000_000
        var wall = Date(timeIntervalSince1970: 1_797_500_000)
    }

    func world(alive: Set<Int32> = [4242]) -> (lock: UpdateLock, clock: Clock, home: URL) {
        let home = tempDir()
        let clock = Clock()
        let lock = UpdateLock(tidegapHome: home, monotonicMs: { clock.ms }, now: { clock.wall }, isAlive: { alive.contains($0) })
        return (lock, clock, home)
    }

    func write(_ text: String, to lock: UpdateLock, mtime: Date? = nil) throws {
        try Data(text.utf8).write(to: lock.url)
        if let mtime { try FileManager.default.setAttributes([.modificationDate: mtime], ofItemAtPath: lock.url.path) }
    }

    @Test func noFileIsFree() {
        #expect(!world().lock.isHeld)
    }

    @Test func aLiveHolderIsHeldForSixtySecondsOfTheMonotonicClock() throws {
        let w = world()
        try write("4242 1000000\n", to: w.lock)
        #expect(w.lock.isHeld)
        w.clock.ms += 60_000
        #expect(w.lock.isHeld)
        w.clock.ms += 1
        #expect(!w.lock.isHeld)
    }

    @Test func aGoneHolderOrAReadingAheadOfNowIsFree() throws {
        let gone = world(alive: [])
        try write("4242 1000000", to: gone.lock)
        #expect(!gone.lock.isHeld)
        let ahead = world()
        try write("4242 1000001\n", to: ahead.lock)
        #expect(!ahead.lock.isHeld)
        // Pid 1 and below are not asked about.
        let low = world(alive: [])
        try write("1 1000000\n", to: low.lock)
        #expect(low.lock.isHeld)
    }

    /// Another text, or a lock that is no file, falls back to the mtime by the wall clock.
    @Test func otherTextFallsBackToTheMtime() throws {
        let w = world()
        try write("held by an older CLI", to: w.lock, mtime: w.clock.wall.addingTimeInterval(-60))
        #expect(w.lock.isHeld)
        try FileManager.default.setAttributes([.modificationDate: w.clock.wall.addingTimeInterval(-61)], ofItemAtPath: w.lock.url.path)
        #expect(!w.lock.isHeld)
        let dir = world()
        try FileManager.default.createDirectory(at: dir.lock.url, withIntermediateDirectories: false)
        try FileManager.default.setAttributes([.modificationDate: dir.clock.wall], ofItemAtPath: dir.lock.url.path)
        #expect(dir.lock.isHeld)
    }

    /// The real clock is the one Node's `process.hrtime` reads: it moves, and never back.
    @Test func theSystemClockIsMonotonicMilliseconds() {
        let a = UpdateLock.systemMonotonicMs()
        let b = UpdateLock.systemMonotonicMs()
        #expect(a > 0 && b >= a)
        #expect(UpdateLock.pidAlive(getpid()))
    }
}

/// No server replacement while an update runs.
@Suite struct UpdateGuardTests {
    let launcherTests = ServerLauncherTests()

    func heldLock(home: URL, clock: UpdateLockTests.Clock) throws -> UpdateLock {
        let lock = UpdateLock(tidegapHome: home, monotonicMs: { clock.ms }, now: { clock.wall }, isAlive: { _ in true })
        try Data("4242 \(clock.ms)\n".utf8).write(to: lock.url)
        return lock
    }

    @Test func anOldServerIsKeptWhileTheUpdateLockIsFresh() async throws {
        let w = launcherTests.vettingWorld()
        let clock = UpdateLockTests.Clock()
        w.launcher.updateLock = try heldLock(home: w.home, clock: clock)
        #expect(await w.launcher.adoptableServer()?.pid == 4242)
        #expect(w.processes.signals.isEmpty)
        // The lock went stale: the old server is replaced as before.
        clock.ms += 60_001
        #expect(await w.launcher.adoptableServer() == nil)
        #expect(w.processes.signals.contains { $0.pid == 4242 })
    }

    @Test func anOldServerIsKeptWhileTheRunRuns() async {
        let w = launcherTests.vettingWorld()
        w.launcher.updateRunning = true
        #expect(await w.launcher.adoptableServer()?.pid == 4242)
        #expect(w.processes.signals.isEmpty)
        w.launcher.updateRunning = false
        #expect(await w.launcher.adoptableServer() == nil)
    }

    /// A server that stops answering during an update: the last word that it runs holds 15 minutes, not for ever.
    @Test func aRunNoSummaryConfirmsStopsHoldingAfterTheLimit() async {
        let w = launcherTests.vettingWorld()
        w.launcher.updateRunning = true
        w.clock.advance(ServerLauncher.updateHoldLimit - 1)
        #expect(w.launcher.replacementHeld)
        #expect(await w.launcher.adoptableServer()?.pid == 4242)
        w.clock.advance(2)
        #expect(!w.launcher.replacementHeld)
        #expect(await w.launcher.adoptableServer() == nil)
        #expect(w.processes.signals.contains { $0.pid == 4242 })
    }

    @Test func theOwnChildOnOldCodeIsKeptWhileAnUpdateRuns() async throws {
        let home = tempDir()
        let runner = FakeRunner(home: home)
        runner.outputs["--version"] = CommandOutput(status: 0, stdout: "0.19.0\n")
        let l = launcherTests.launcher(runner: runner, home: home, executables: ["/opt/homebrew/bin/tidegap"], live: runner.live)
        _ = try await l.start()
        runner.outputs["--version"] = CommandOutput(status: 0, stdout: "0.20.0\n")
        l.updateLock = try heldLock(home: home, clock: UpdateLockTests.Clock())
        _ = try await l.start()
        #expect(runner.spawns.count == 1)
        #expect(runner.children[0].terminated == 0)
    }

    /// The quit an update asks for: the app still stops its own child, whatever the update holds.
    @Test func quitStillStopsTheOwnChildWhileAnUpdateRuns() async throws {
        let home = tempDir()
        let runner = FakeRunner(home: home)
        runner.outputs["--version"] = CommandOutput(status: 0, stdout: "0.19.0\n")
        let l = launcherTests.launcher(runner: runner, home: home, executables: ["/opt/homebrew/bin/tidegap"], live: runner.live)
        _ = try await l.start()
        l.updateRunning = true
        l.updateLock = try heldLock(home: home, clock: UpdateLockTests.Clock())
        l.stop()
        #expect(runner.children[0].terminated == 1)
        #expect(l.child == nil)
    }
}

/// The menu's update lines and what a click sends.
@Suite struct UpdateMenuTests {
    func ending(
        _ update: UpdateField?, line: String? = nil, starting: Bool = false, app: String = "0.36.1", cli: String = "0.37.0",
        state: ConnectionState = .connected(port: 47821, ownsServer: true)
    ) -> [MenuLine] {
        MenuModel.ending(.init(
            state: state, appVersion: app, cliVersion: cli,
            update: update, updateLine: line, updateStarting: starting
        ))
    }

    func find(_ lines: [MenuLine], _ id: String) -> MenuLine? { lines.first { $0.id == id } }

    @Test func aCliNewerThanTheAppUpdatesTheApp() throws {
        let lines = ending(UpdateField(state: "current", running: "0.37.0", installed: "0.37.0", restartNeeded: false))
        let item = try #require(find(lines, "update"))
        #expect(item.title == "Update Tidegap")
        #expect(item.command == .update(.app))
        #expect(item.line == "This app, to 0.37.0.")
        #expect(find(lines, "update-app") == nil)
    }

    @Test func aNewerReleaseUpdatesTheCliFirst() throws {
        let field = UpdateField(state: "newer", running: "0.36.1", installed: "0.36.1", latest: "0.37.0", restartNeeded: false)
        let item = try #require(find(ending(field, cli: "0.36.1"), "update"))
        #expect(item.command == .update(.cli))
        #expect(item.line == "The CLI to 0.37.0 first; then the app, with one more click.")
        let ahead = try #require(find(ending(field, app: "0.37.0", cli: "0.36.1"), "update"))
        #expect(ahead.line == "The CLI to 0.37.0.")
        #expect(find(ending(UpdateField(state: "current", installed: "0.36.1"), cli: "0.36.1"), "update") == nil)
    }

    @Test func aRunningUpdateIsDisabledAndShowsItsStep() throws {
        let field = UpdateField(state: "current", installed: "0.37.0", run: UpdateRun(state: "running", step: "Mac app download", line: "Downloading the Mac app."))
        let lines = ending(field)
        let item = try #require(find(lines, "update"))
        #expect(!item.enabled && item.command == nil)
        #expect(item.line == "Downloading the Mac app.")
        #expect(lines.filter { $0.id.hasPrefix("update") }.count == 1)
        let bare = try #require(find(ending(UpdateField(run: UpdateRun(state: "running", step: "Mac app swap"))), "update"))
        #expect(bare.line == "Mac app swap")
    }

    @Test func anEndedRunShowsTheServersSentence() throws {
        let done = "Tidegap 0.37.0 is installed. macOS may ask again for the app's permissions."
        let lines = ending(UpdateField(state: "current", installed: "0.37.0", run: UpdateRun(state: "done", line: done)), app: "0.37.0")
        let result = try #require(find(lines, "update-result"))
        #expect(result.command == .updateResult(done))
        #expect(result.accessibilityName.hasPrefix(done))
        #expect(find(lines, "update") == nil)
        let failed = ending(UpdateField(installed: "0.37.0", run: UpdateRun(state: "rolled_back", line: "The earlier app is back.")))
        #expect(find(failed, "update-result")?.command == .updateResult("The earlier app is back."))
        #expect(find(failed, "update")?.command == .update(.app))
    }

    /// Offline, the last summary's `update` field is old: no click and no result rest on it.
    @Test func noUpdateLineWhileNotConnected() {
        let field = UpdateField(state: "current", running: "0.37.0", installed: "0.37.0", run: UpdateRun(state: "failed", line: "The update stopped."))
        for state: ConnectionState in [.offline("Tidegap is not running."), .failed("boom"), .revoked] {
            let lines = ending(field, state: state)
            #expect(find(lines, "update") == nil)
            #expect(find(lines, "update-result") == nil)
            #expect(find(lines, "update-app") == nil)
            #expect(find(lines, "version") != nil)
        }
    }

    @Test func aServerThatMustRestartIsDisabledWithItsSentence() throws {
        let item = try #require(find(ending(UpdateField(installed: "0.37.0", restartNeeded: true), line: "Restart tidegap ui."), "update"))
        #expect(!item.enabled)
        #expect(item.line == "Restart tidegap ui.")
    }

    @Test func aClickOnItsWayDisablesTheItem() throws {
        let item = try #require(find(ending(UpdateField(installed: "0.37.0"), starting: true), "update"))
        #expect(!item.enabled)
        #expect(item.line == "Starting…")
    }

    @Test func aServerWithoutTheFieldKeepsTheOldHint() throws {
        let lines = ending(nil)
        #expect(find(lines, "update-app")?.command == .updateApp(app: "0.36.1", cli: "0.37.0"))
        #expect(find(lines, "update") == nil)
    }

    @Test func theSummaryReadsTheFieldLeniently() throws {
        func summary(adding extra: [String: Any]) throws -> Summary {
            var object = try #require(try JSONSerialization.jsonObject(with: Data(summaryFixture.utf8)) as? [String: Any])
            object.merge(extra) { $1 }
            return try Wire.decoder().decode(Summary.self, from: JSONSerialization.data(withJSONObject: object))
        }
        #expect(try summary(adding: [:]).update == nil)
        let full = try summary(adding: [
            "update": ["state": "newer", "installed": 7, "restart_needed": "no", "run": ["state": "failed", "line": "No hashes.", "target": 3]],
            "lines": ["update": "Tidegap 0.37.0 is out.", "other": 1],
        ])
        let field = try #require(full.update?.value)
        #expect(field.state == "newer")
        #expect(field.installed == nil && field.restartNeeded == nil)
        #expect(field.run?.endedLine == "No hashes.")
        #expect(full.lines?.value?.update == "Tidegap 0.37.0 is out.")
        #expect(try summary(adding: ["update": "broken", "lines": NSNull()]).update?.value == nil)
    }

    @Test func theLapseLineShowsAboveLaunchAtLoginUntilItIsOn() {
        func ids(on: Bool) -> [String] {
            MenuModel.launchAtLogin(.init(state: .connecting, launchAtLoginOn: on, loginItemLapsed: true)).map(\.id)
        }
        #expect(ids(on: false) == ["login-item-lapsed", "launch-at-login"])
        #expect(ids(on: true) == ["launch-at-login"])
    }
}

@Suite struct StartUpdateTests {
    func answer(_ status: Int, _ body: String) async -> (APIResult<UpdateStart>, URLRequest?) {
        let server = FakeServer()
        server.set(port: 47931, status: 200)
        server.respond(path: "/api/update", status: status, body: body)
        let result = await APIClient(port: 47931, token: "tgc_x", transport: server.transport).startUpdate(.app)
        return (result, server.requests.first)
    }

    @Test func theClickSendsTheTargetWithTheConfirmHeader() async throws {
        let (result, sent) = await answer(202, #"{"run":{"state":"running"}}"#)
        #expect(result == .ok(.started))
        let request = try #require(sent)
        #expect(request.httpMethod == "POST")
        #expect(request.url?.path == "/api/update")
        #expect(request.value(forHTTPHeaderField: "X-Tidegap-Confirm") == "update")
        #expect(request.value(forHTTPHeaderField: "Content-Type") == "application/json")
        #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer tgc_x")
        #expect(request.httpBody == Data(#"{"target":"app"}"#.utf8))
    }

    @Test func eachAnswerKeepsTheServersSentence() async {
        #expect(await answer(200, #"{"state":"printed","line":"Run git pull.","command":"git pull"}"#).0 == .ok(.printed("Run git pull.")))
        #expect(await answer(409, #"{"error":"An update is running.","code":"busy"}"#).0 == .ok(.refused("An update is running.")))
        #expect(await answer(409, #"{"error":"Restart first.","code":"restart_needed"}"#).0 == .ok(.refused("Restart first.")))
        #expect(await answer(429, #"{"error":"Too many updates.","retry_after_s":60}"#).0 == .ok(.refused("Too many updates.")))
        #expect(await answer(500, "not json").0 == .ok(.refused("HTTP 500")))
        #expect(await answer(501, #"{"error":"Not in this release.","code":"not_yet"}"#).0 == .ok(.unsupported("Not in this release.")))
        #expect(await answer(404, #"{"error":"not found"}"#).0 == .ok(.unsupported(nil)))
        #expect(await answer(401, "{}").0 == .unpaired)
        #expect(await answer(200, "{}").0 == .ok(.started))
    }
}

@MainActor
@Suite struct LoginItemLapseTests {
    func withDefaults(_ body: (UserDefaults) throws -> Void) throws {
        let suite = "tidegap-lapse-\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        try body(defaults)
    }

    @Test func aNewVersionThatFindsItOffAfterItWasOnShowsOneLine() throws {
        try withDefaults { defaults in
            LoginItemLapse(defaults: defaults).launched(version: "0.36.1", status: .enabled)
            let after = LoginItemLapse(defaults: defaults)
            after.launched(version: "0.37.0", status: .notRegistered)
            #expect(after.showsLine)
            // Shown once: the next launch, still off, says nothing.
            let next = LoginItemLapse(defaults: defaults)
            next.launched(version: "0.37.1", status: .notRegistered)
            #expect(!next.showsLine)
        }
    }

    @Test func noLineWithoutAnUpdateOrWhenItWasOff() throws {
        try withDefaults { defaults in
            let first = LoginItemLapse(defaults: defaults)
            first.launched(version: "0.36.1", status: .notRegistered)
            #expect(!first.showsLine)
            let update = LoginItemLapse(defaults: defaults)
            update.launched(version: "0.37.0", status: .notRegistered)
            #expect(!update.showsLine)
        }
        try withDefaults { defaults in
            let lapse = LoginItemLapse(defaults: defaults)
            lapse.launched(version: "0.36.1", status: .enabled)
            let same = LoginItemLapse(defaults: defaults)
            same.launched(version: "0.36.1", status: .notRegistered)
            #expect(!same.showsLine)
        }
    }

    /// The flag follows the person's toggle: on remembers it, off forgets it; the app registers nothing.
    @Test func thePersonsToggleSetsTheFlagAndTheAppNeverRegisters() throws {
        try withDefaults { defaults in
            let item = FakeLoginItem()
            let launchAtLogin = LaunchAtLogin(service: item)
            let lapse = LoginItemLapse(defaults: defaults)
            launchAtLogin.onUserSet = { lapse.userSet(on: $0) }
            lapse.launched(version: "0.36.1", status: item.status)
            launchAtLogin.set(true)
            #expect(defaults.bool(forKey: LoginItemLapse.wasOnKey))
            item.status = .notRegistered
            let after = LoginItemLapse(defaults: defaults)
            after.launched(version: "0.37.0", status: item.status)
            #expect(after.showsLine)
            #expect(item.calls == ["register"])
            after.userSet(on: true)
            #expect(!after.showsLine)
            item.status = .enabled
            launchAtLogin.refresh()
            launchAtLogin.set(false)
            #expect(!defaults.bool(forKey: LoginItemLapse.wasOnKey))
        }
    }

    /// Turned off in System Settings before the update: the menu's read forgets "was on", so the
    /// new version shows no line. A read before the launch check changes nothing.
    @Test func turnedOffInSystemSettingsBeforeAnUpdateShowsNoLine() throws {
        try withDefaults { defaults in
            let item = FakeLoginItem(status: .enabled)
            let launchAtLogin = LaunchAtLogin(service: item)
            let lapse = LoginItemLapse(defaults: defaults)
            lapse.launched(version: "0.36.1", status: item.status)
            launchAtLogin.onRefresh = { lapse.observed(status: $0) }
            item.status = .notRegistered
            launchAtLogin.refresh()
            #expect(!defaults.bool(forKey: LoginItemLapse.wasOnKey))
            let after = LoginItemLapse(defaults: defaults)
            after.launched(version: "0.37.0", status: item.status)
            #expect(!after.showsLine)
        }
        try withDefaults { defaults in
            LoginItemLapse(defaults: defaults).launched(version: "0.36.1", status: .enabled)
            let item = FakeLoginItem(status: .notRegistered)
            let launchAtLogin = LaunchAtLogin(service: item)
            let fresh = LoginItemLapse(defaults: defaults)
            launchAtLogin.onRefresh = { fresh.observed(status: $0) }
            launchAtLogin.refresh()
            fresh.launched(version: "0.37.0", status: item.status)
            #expect(fresh.showsLine)
        }
    }

    @Test func aHomeRunReadsAndWritesNothing() {
        let lapse = LoginItemLapse(defaults: nil)
        lapse.launched(version: "0.37.0", status: .notRegistered)
        lapse.userSet(on: true)
        #expect(!lapse.showsLine)
    }
}

/// Two leftovers of the update hint: a sheet asked for over another one, and a view request across a reopen.
@Suite struct WindowRequestsTests {
    @Test func aSheetOverAnotherWaitsAndShowsWhenItEnds() {
        var queue = SheetQueue<String>()
        #expect(queue.ask("offer", windowHasSheet: false) == "offer")
        #expect(queue.ask("update hint", windowHasSheet: true) == nil)
        #expect(queue.ask("update hint", windowHasSheet: true) == nil)
        #expect(queue.ask("refused", windowHasSheet: true) == nil)
        #expect(queue.waiting == ["update hint", "refused"])
        #expect(queue.next(windowHasSheet: true) == nil)
        #expect(queue.next(windowHasSheet: false) == "update hint")
        #expect(queue.next(windowHasSheet: false) == "refused")
        #expect(queue.next(windowHasSheet: false) == nil)
    }

    @Test func aSheetAskedForBeforeTheQueueDrainedKeepsItsTurn() {
        var queue = SheetQueue<String>()
        _ = queue.ask("a", windowHasSheet: true)
        #expect(queue.ask("b", windowHasSheet: false) == "a")
        #expect(queue.next(windowHasSheet: false) == "b")
    }

    @Test func aViewRequestWaitsAcrossAReopenUntilApplied() {
        var slot = ViewRequestSlot<String>()
        slot.ask("agenda/task/t-1")
        let first = slot.request
        // A reopen or a menu bar click shows the window and leaves the request alone.
        #expect(slot.request?.view == "agenda/task/t-1")
        slot.ask("settings")
        slot.applied(first!.id)
        #expect(slot.request?.view == "settings")
        slot.applied(slot.request!.id)
        #expect(slot.request == nil)
        slot.ask("jobs")
        slot.clear()
        #expect(slot.request == nil)
    }
}
