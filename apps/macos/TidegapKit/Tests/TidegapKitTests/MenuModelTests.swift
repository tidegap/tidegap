import Foundation
import Testing
@testable import TidegapKit

/// A `GET /api/view/menu` answer written by the CLI test `ui-view-menu.test.ts`
/// (`TIDEGAP_MENU_FIXTURE_DIR`): `day` (the mockup), `quiet`, `empty`, `jobs12`.
func menuFixture(_ name: String) throws -> MenuAnswer {
    let url = try #require(Bundle.module.url(forResource: "menu-\(name)", withExtension: "json", subdirectory: "Fixtures"))
    return try Wire.decoder().decode(MenuAnswer.self, from: Data(contentsOf: url))
}

/// The menu as text: `title / line [grey] (dot) ⌘, ✓ -> what a click does`, `# header`, `--`; a submenu indented.
func outline(_ lines: [MenuLine], depth: Int = 0) -> String {
    lines.map { line -> String in
        let pad = String(repeating: "  ", count: depth)
        switch line.kind {
        case .separator: return pad + "--"
        case .header: return pad + "# " + line.title
        case .item:
            var text = pad + line.title
            if let detail = line.line { text += " / " + detail }
            if !line.enabled { text += " [grey]" }
            if line.danger { text += " (dot)" }
            if !line.key.isEmpty { text += " ⌘" + (line.key == "q" ? "Q" : line.key) }
            if line.checked { text += " ✓" }
            switch line.command {
            case .open(let view)?: text += " -> " + view
            case .send(let send, let confirm)?: text += " -> " + send.path + (confirm == nil ? "" : " (asks)")
            default: break
            }
            guard let children = line.children else { return text }
            return text + " >\n" + outline(children, depth: depth + 1)
        }
    }.joined(separator: "\n")
}

func find(_ lines: [MenuLine], _ id: String) -> MenuLine? {
    for line in lines {
        if line.id == id { return line }
        if let hit = line.children.flatMap({ find($0, id) }) { return hit }
    }
    return nil
}

@Suite struct MenuModelTests {
    let connected = ConnectionState.connected(port: 47931, ownsServer: false)
    let paris = TimeZone(identifier: "Europe/Paris")!

    func menu(_ name: String) throws -> [MenuLine] {
        MenuModel.build(.init(state: connected, answer: try menuFixture(name), launchAtLoginOn: true))
    }

    @Test func theDayFixtureIsTheMockupsMenu() throws {
        #expect(outline(try menu("day")) == """
            Tasks will not run: start the background service (dot) -> agenda
            2 need you (dot) >
              # Failed
              Tag new issues / failed 11:12 · OpenAI: 429 rate limit (dot) >
                Retry -> /api/tasks/tag-1/retry
                Dismiss -> /api/tasks/tag-1/read
                --
                Open on Page… -> agenda/task/tag-1
              # Late
              Summarize the standup notes / due 13:50 · Tasks cannot run now: the background service is off. >
                Run Now / Tasks cannot run now: the background service is off. [grey]
                Move >
                  One hour later -> /api/tasks/standup/postpone
                  Tonight -> /api/tasks/standup/postpone
                  Tomorrow morning -> /api/tasks/standup/postpone
                  After limit reset / needs the reset time [grey]
                  --
                  Pick a Time on Page… -> agenda/task/standup
                Cancel Task… -> /api/tasks/standup/cancel (asks)
                --
                Open on Page… -> agenda/task/standup
            12 new results… -> journal
            Next run 15:00 / Translate the onboarding guide into Polish and keep the product… [grey]
            --
            Open Tidegap
            Jobs >
              # Need you
              Sync calendar / 2 runs failed · next Mon 05:00 (dot) >
                Run Now -> /api/jobs/cal/run-now (asks)
                Pause -> /api/jobs/cal/pause
                Last run: failed today 05:12 [grey]
                --
                Edit on Page… -> jobs/edit/cal
              Inbox summary – personal / paused after 3 failures (dot) >
                Run Now / Resume it first [grey]
                Resume -> /api/jobs/ip/resume
                Last run: failed today 03:12 [grey]
                --
                Edit on Page… -> jobs/edit/ip
              --
              # Next
              Disk check / running since 14:02 >
                Run Now / A run is running now [grey]
                Pause -> /api/jobs/disk/pause
                Last run: ok today 08:02 [grey]
                --
                Edit on Page… -> jobs/edit/disk
              Nightly report / next 02:00 · last ok 03:00 >
                Run Now -> /api/jobs/night/run-now (asks)
                Pause -> /api/jobs/night/pause
                Last run: ok today 03:00 [grey]
                --
                Edit on Page… -> jobs/edit/night
              Weekly digest / next Mon 03:00 · last ok Thu >
                Run Now -> /api/jobs/wd/run-now (asks)
                Pause -> /api/jobs/wd/pause
                Last run: ok Thu 04:00 [grey]
                --
                Edit on Page… -> jobs/edit/wd
              --
              All 5 Jobs… -> jobs
              New Job on Page… -> jobs/new
            --
            Notifications and Grid…
            App Settings… ⌘,
            Launch at Login ✓
            --
            Quit Tidegap ⌘Q
            """)
    }

    @Test func aRunningJobsRunNowIsGreyWithTheServersReason() throws {
        let runNow = try #require(find(try menu("day"), "jobs/job:disk/job:disk:run-now"))
        #expect(runNow.title == "Run Now")
        #expect(runNow.line == "A run is running now")
        #expect(!runNow.enabled)
        #expect(runNow.command == nil)
        #expect(runNow.accessibilityName == "Run Now. A run is running now")
    }

    @Test func aWaitingQueueShowsTheNextRunAndTheJobs() throws {
        #expect(outline(try menu("quiet")) == """
            Next run 15:00 / Translate the onboarding guide into Polish [grey]
            --
            Open Tidegap
            Jobs >
              # Next
              Nightly report / not planned yet >
                Run Now -> /api/jobs/night/run-now (asks)
                Pause -> /api/jobs/night/pause
                Last run: no runs yet [grey]
                --
                Edit on Page… -> jobs/edit/night
              --
              All Jobs… -> jobs
              New Job on Page… -> jobs/new
            --
            Notifications and Grid…
            App Settings… ⌘,
            Launch at Login ✓
            --
            Quit Tidegap ⌘Q
            """)
    }

    @Test func anEmptyQueueShowsNoJobsAndTheAppsItems() throws {
        #expect(outline(try menu("empty")) == """
            Open Tidegap
            Jobs >
              No jobs [grey]
              New Job on Page… -> jobs/new
            --
            Notifications and Grid…
            App Settings… ⌘,
            Launch at Login ✓
            --
            Quit Tidegap ⌘Q
            """)
    }

    @Test func twelveJobsWithTwoFailingPutTheFailingFirst() throws {
        let jobs = try #require(find(try menu("jobs12"), "jobs")?.children).map { job -> MenuLine in
            var job = job
            job.children = nil
            return job
        }
        #expect(outline(jobs) == """
            # Need you
            Job 11 / 1 run failed · next 01:32 (dot)
            Job 12 / 1 run failed · next 02:32 (dot)
            --
            # Next
            Job 1 / next 15:32 · last ok 13:32
            Job 2 / next 16:32 · last ok 12:32
            Job 3 / next 17:32 · last ok 11:32
            Job 4 / next 18:32 · last ok 10:32
            Job 5 / next 19:32 · last ok 09:32
            Job 6 / next 20:32 · last ok 08:32
            Job 7 / next 21:32 · last ok 07:32
            Job 8 / next 22:32 · last ok 06:32
            --
            All 12 Jobs… -> jobs
            New Job on Page… -> jobs/new
            """)
    }

    @Test func tasksThatCannotRunSayItFirstWithADot() throws {
        let first = try #require(try menu("day").first)
        #expect(first.title == "Tasks will not run: start the background service")
        #expect(first.danger)
        #expect(first.command == .open("agenda"))
    }

    @Test func noTokenAndAnOldCliShowTheCauseAndTheFix() {
        let noToken = MenuModel.build(.init(state: .revoked))
        #expect(outline(noToken) == """
            No access token / Reconnect in App Settings to make a new one. [grey]
            App Settings… ⌘,
            --
            Launch at Login
            --
            Quit Tidegap ⌘Q
            """)
        let old = MenuModel.build(.init(state: .needsUpdate(version: "0.18.0")))
        #expect(old.map(\.title).prefix(2) == ["tidegap 0.18 is too old", "Retry"])
        #expect(old[1].command == .retry)
    }

    // MARK: Version and update hint

    /// The menu from "Launch at Login" on, for an app and a CLI version.
    func ending(app: String? = "0.34.1", cli: String?, state: ConnectionState? = nil) -> String {
        let lines = MenuModel.build(.init(state: state ?? connected, answer: try? menuFixture("empty"), appVersion: app, cliVersion: cli))
        let start = lines.firstIndex { $0.id == "launch-at-login" } ?? 0
        return outline(Array(lines[start...]))
    }

    @Test func aNewerCliShowsUpdateTheAppAboveTheVersion() throws {
        #expect(ending(cli: "0.34.2") == """
            Launch at Login
            --
            Update the app…
            Tidegap 0.34.1 · tidegap CLI 0.34.2 [grey]
            --
            Quit Tidegap ⌘Q
            """)
        let lines = MenuModel.build(.init(state: connected, appVersion: "0.34.9", cliVersion: "0.34.10"))
        let update = try #require(find(lines, "update-app"))
        #expect(update.enabled)
        #expect(update.command == .updateApp(app: "0.34.9", cli: "0.34.10"))
        #expect(ending(app: "0.35.0-rc.1", cli: "0.35.0").contains("Update the app…"))
    }

    @Test func anOlderCliNamesItsVersionWithoutTheUpdateLine() {
        #expect(ending(app: "0.34.10", cli: "0.34.9") == """
            Launch at Login
            --
            Tidegap 0.34.10 · tidegap CLI 0.34.9 [grey]
            --
            Quit Tidegap ⌘Q
            """)
        #expect(!ending(app: "0.35.0", cli: "0.35.0-rc.1").contains("Update"))
    }

    @Test func anEqualOrUnknownCliShowsOnlyTheAppsVersion() {
        let plain = """
            Launch at Login
            --
            Tidegap 0.34.1 [grey]
            --
            Quit Tidegap ⌘Q
            """
        #expect(ending(cli: "0.34.1") == plain)
        #expect(ending(cli: nil) == plain)
        // A text that is no version is named, never called newer.
        #expect(ending(cli: "dev") == plain.replacingOccurrences(of: "Tidegap 0.34.1 [grey]", with: "Tidegap 0.34.1 · tidegap CLI dev [grey]"))
        // No app version: no version line, the menu ends as before.
        #expect(ending(app: nil, cli: "0.34.2") == "Launch at Login\n--\nQuit Tidegap ⌘Q")
    }

    @Test func aProblemMenuEndsWithTheVersionToo() {
        #expect(ending(cli: "0.34.2", state: .revoked) == """
            Launch at Login
            --
            Update the app…
            Tidegap 0.34.1 · tidegap CLI 0.34.2 [grey]
            --
            Quit Tidegap ⌘Q
            """)
    }

    @Test func aServerThatIsNotRunningGetsOnePlainLine() {
        #expect(outline(MenuModel.build(.init(state: .offline(ConnectionState.unreachable)))) == """
            Tidegap's page is not reachable [grey]
            --
            Open Tidegap
            --
            Notifications and Grid…
            App Settings… ⌘,
            Launch at Login
            --
            Quit Tidegap ⌘Q
            """)
        #expect(MenuModel.build(.init(state: .connecting)).first?.title == "Connecting to Tidegap…")
        #expect(MenuModel.build(.init(state: .failed("exit 1"))).first?.title == "Tidegap's page did not start")
    }

    /// A 0.32.0 server has no `GET /api/view/menu`: the menu keeps its old Jobs submenu from `GET /api/jobs`.
    @Test func a0_32_0ServerKeepsTheOldMenu() throws {
        let job = try Wire.decoder().decode(Job.self, from: Data(jobFixture.utf8))
        let lines = MenuModel.build(.init(state: connected, answer: nil, jobs: [job], jobsSupported: true, now: Date(), timeZone: paris))
        #expect(lines.map(\.title) == [
            "Open Tidegap", "Jobs", "", "Notifications and Grid…", "App Settings…", "Launch at Login", "", "Quit Tidegap",
        ])
        let jobs = try #require(lines[1].children)
        #expect(jobs.first?.title == "Mail triage")
        #expect(jobs.last?.command == .open("jobs/new"))
        let none = MenuModel.build(.init(state: connected, answer: nil, jobs: [], jobsSupported: false))
        #expect(none.map(\.title).prefix(2) == ["Open Tidegap", ""])
    }

    @Test func anActTheAppCannotDoSafelyStaysGrey() throws {
        let answer = try Wire.decoder().decode(MenuAnswer.self, from: Data(#"""
            {"items": [
              {"kind": "item", "id": "a", "title": "Settings", "enabled": true, "act": {"send": {"method": "POST", "path": "/api/settings"}}},
              {"kind": "item", "id": "b", "title": "Escape", "enabled": true, "act": {"send": {"method": "POST", "path": "/api/tasks/../settings"}}},
              {"kind": "item", "id": "c", "title": "Script", "enabled": true, "act": {"open": "agenda');alert(1);('"}},
              {"kind": "item", "id": "d", "title": "Delete", "enabled": true, "act": {"send": {"method": "DELETE", "path": "/api/tasks/t1"}}},
              {"kind": "item", "id": "e", "title": "Fine", "enabled": true, "act": {"open": "agenda/task/t1"}}
            ], "jobs": []}
            """#.utf8))
        let lines = MenuModel.build(.init(state: connected, answer: answer))
        for id in ["a", "b", "c", "d"] {
            let line = try #require(find(lines, id))
            #expect(!line.enabled && line.command == nil, "\(id)")
        }
        #expect(find(lines, "e")?.command == .open("agenda/task/t1"))
    }

    @Test func pageViewsAreAllowListed() {
        for view in ["agenda", "journal", "jobs", "jobs/new", "jobs/cal", "jobs/edit/cal", "agenda/task/cal~1", "settings"] {
            #expect(MenuModel.pageView(view) == view)
        }
        for view in ["", "task/t1", "jobs/edit/", "agenda/task/a b", "agenda/task/t1?x=1", "jobs/../settings", "https://x"] {
            #expect(MenuModel.pageView(view) == nil, "\(view)")
        }
    }

    @Test func anAnswerWithUnknownEntriesKeepsTheRest() throws {
        let answer = try Wire.decoder().decode(MenuAnswer.self, from: Data(#"""
            {"items": [
              {"kind": "slider", "id": "x"},
              {"kind": "item", "id": "broken"},
              {"kind": "item", "id": "ok", "title": "Ok", "line": 4, "act": {"open": "journal"}}
            ], "jobs": [7]}
            """#.utf8))
        #expect(outline(MenuModel.build(.init(state: connected, answer: answer))).hasPrefix("Ok -> journal\n--\nOpen Tidegap\nJobs >\n"))
        #expect(throws: (any Error).self) { try Wire.decoder().decode(MenuAnswer.self, from: Data(#"{"items": 3}"#.utf8)) }
    }

    @Test func aLongTitleIsCutAndTheWholeTitleIsTheTooltipAndName() {
        let title = String(repeating: "Translate the onboarding guide ", count: 4) + "\nnow"
        let line = MenuLine(id: "x", title: title)
        let whole = MenuModel.oneLine(title)
        #expect(line.title.count == MenuModel.titleLimit)
        #expect(line.title.hasSuffix("…"))
        #expect(!line.title.contains("\n"))
        #expect(line.tooltip == whole)
        #expect(line.accessibilityName == whole)
        #expect(MenuLine(id: "y", title: "Short").tooltip == nil)
    }

    @Test func itemIdsAreUniqueSoTheMenuUpdatesInPlace() throws {
        for name in ["day", "quiet", "empty", "jobs12"] {
            var seen = Set<String>()
            func walk(_ lines: [MenuLine]) {
                for line in lines {
                    #expect(seen.insert(line.id).inserted, "\(name): \(line.id)")
                    walk(line.children ?? [])
                }
            }
            walk(try menu(name))
        }
    }
}

@Suite struct MenuAPITests {
    func client() -> (APIClient, FakeServer) {
        let server = FakeServer()
        server.set(port: 47931, status: 200)
        return (APIClient(port: 47931, token: "tgc_x", transport: server.transport), server)
    }

    @Test func theMenuIsAskedWithTheTimeZone() async throws {
        let (api, server) = client()
        let url = try #require(Bundle.module.url(forResource: "menu-day", withExtension: "json", subdirectory: "Fixtures"))
        server.respond(path: "/api/view/menu", status: 200, body: try String(contentsOf: url, encoding: .utf8))
        let answer = try #require(await api.menu(timeZone: TimeZone(identifier: "Europe/Paris")!).value)
        #expect(answer?.items.isEmpty == false)
        #expect(server.requests.first?.url?.query == "tz=Europe/Paris")
    }

    @Test func a0_32_0ServerAnswers404AndAnUnreadableAnswerIsAnError() async {
        let (api, server) = client()
        server.respond(path: "/api/view/menu", status: 404, body: #"{"error":"not found"}"#)
        #expect(await api.menu().value == .some(nil))
        server.respond(path: "/api/view/menu", status: 200, body: #"{"items": "x"}"#)
        #expect(await api.menu().value == nil)
    }

    @Test func anActSendsOneRequestWithTheServersBody() async throws {
        let (api, server) = client()
        server.respond(path: "/api/tasks/t1/cancel", status: 200, body: "{}")
        let send = MenuSend(path: "/api/tasks/t1/cancel", body: ["waiting": .bool(true)])
        guard case .ok = await api.send(send) else { Issue.record("not ok"); return }
        #expect(server.requests.count == 1)
        let req = try #require(server.requests.first)
        #expect(req.httpMethod == "POST")
        #expect(req.url?.absoluteString == "http://127.0.0.1:47931/api/tasks/t1/cancel")
        #expect(req.httpBody.flatMap { String(data: $0, encoding: .utf8) } == #"{"waiting":true}"#)
        #expect(req.value(forHTTPHeaderField: "Authorization") == "Bearer tgc_x")
    }

    @Test func aRefusedActShowsTheServersSentence() async {
        let (api, server) = client()
        server.respond(path: "/api/jobs/disk/run-now", status: 409, body: #"{"error":"A run is running now"}"#)
        guard case .error(let line) = await api.send(MenuSend(path: "/api/jobs/disk/run-now")) else {
            Issue.record("not refused")
            return
        }
        #expect(line == "A run is running now")
        server.respond(path: "/api/tasks/t1/read", status: 204, body: "")
        guard case .ok = await api.send(MenuSend(path: "/api/tasks/t1/read")) else { Issue.record("204 is ok"); return }
        guard case .error = await api.send(MenuSend(path: "/api/settings")) else { Issue.record("unsafe path sent"); return }
        #expect(server.requests.count == 2)
    }

    @Test func onlyTheFixedListOfRoutesAndBodiesIsSafe() throws {
        let safe = [
            MenuSend(path: "/api/tasks/t-1_a~b/run-now"),
            MenuSend(path: "/api/tasks/t1/retry"),
            MenuSend(path: "/api/tasks/t1/read"),
            MenuSend(path: "/api/tasks/t1/cancel", body: ["waiting": .bool(true)]),
            MenuSend(path: "/api/tasks/t1/postpone", body: ["preset": .string("1h")]),
            MenuSend(path: "/api/tasks/t1/postpone", body: ["preset": .string("tonight")]),
            MenuSend(path: "/api/tasks/t1/postpone", body: ["preset": .string("tomorrow_morning")]),
            MenuSend(path: "/api/tasks/t1/postpone", body: ["preset": .string("after_limit_reset")]),
            MenuSend(path: "/api/jobs/disk/run-now"),
            MenuSend(path: "/api/jobs/disk/pause"),
            MenuSend(path: "/api/jobs/disk/resume"),
            // A task id of the scheduler's own choosing, written by the server with encodeURIComponent.
            MenuSend(path: "/api/tasks/nightly.2026-12-05/retry"),
            MenuSend(path: "/api/tasks/a%3Ab%20c/retry"),
        ]
        for send in safe { #expect(send.isSafe, "\(send.path) \(String(describing: send.body))") }
        let unsafe = [
            // Routes a click must never reach.
            MenuSend(path: "/api/jobs/disk/update", body: ["title": .string("x")]),
            MenuSend(path: "/api/jobs/disk/remove"),
            MenuSend(path: "/api/tasks/t1/reply", body: ["text": .string("x")]),
            MenuSend(path: "/api/tasks/t1/reschedule", body: ["at": .string("2026-12-11T10:00:00Z")]),
            MenuSend(path: "/api/tasks/t1/undo"),
            MenuSend(path: "/api/tasks/read-all"),
            MenuSend(path: "/api/settings"),
            MenuSend(path: "/api/tasks/t1/run-now/x"),
            MenuSend(path: "/api/tasks//run-now"),
            MenuSend(path: "/api/tasks/../run-now"),
            MenuSend(path: "/api/tasks/t%2F1/run-now"),
            MenuSend(path: "/api/tasks/t%2f1/run-now"),
            MenuSend(path: "/api/tasks/t%5C1/run-now"),
            MenuSend(path: "/api/tasks/.../run-now"),
            MenuSend(path: "/api/tasks/%2E%2e/run-now"),
            MenuSend(path: "/api/tasks/t%zz/run-now"),
            MenuSend(path: "/api/tasks/t%2/run-now"),
            MenuSend(path: "/api/tasks/t:1/run-now"),
            MenuSend(path: "/api/tasks/t 1/run-now"),
            MenuSend(path: "/api/tasks/" + String(repeating: "a", count: 601) + "/run-now"),
            MenuSend(path: "/api/tasks/t1/run-now?x=1"),
            MenuSend(path: "api/tasks/t1/run-now"),
            MenuSend(method: "DELETE", path: "/api/tasks/t1/read"),
            MenuSend(method: "GET", path: "/api/jobs/disk/pause"),
            // Bodies the act does not take.
            MenuSend(path: "/api/tasks/t1/run-now", body: ["force": .bool(true)]),
            MenuSend(path: "/api/jobs/disk/pause", body: [:]),
            MenuSend(path: "/api/tasks/t1/cancel"),
            MenuSend(path: "/api/tasks/t1/cancel", body: ["waiting": .bool(false)]),
            MenuSend(path: "/api/tasks/t1/cancel", body: ["waiting": .bool(true), "all": .bool(true)]),
            MenuSend(path: "/api/tasks/t1/postpone", body: ["preset": .string("next_year")]),
            MenuSend(path: "/api/tasks/t1/postpone", body: ["preset": .string("1h"), "at": .string("2027-01-01")]),
            MenuSend(path: "/api/tasks/t1/postpone", body: ["at": .string("2027-01-01")]),
        ]
        for send in unsafe { #expect(!send.isSafe, "\(send.method) \(send.path) \(String(describing: send.body))") }
    }

    @Test func everySendOfTheFixturesIsOnTheList() throws {
        func sends(_ entries: [ServerMenuEntry]) -> [MenuSend] {
            entries.flatMap { entry -> [MenuSend] in
                guard case .item(_, _, _, _, _, let act, let items) = entry else { return [] }
                return (act?.send.map { [$0] } ?? []) + sends(items ?? [])
            }
        }
        for name in ["day", "quiet", "empty", "jobs12"] {
            let answer = try menuFixture(name)
            for send in sends(answer.items + answer.jobs) { #expect(send.isSafe, "\(name): \(send.path)") }
        }
        let day = try menuFixture("day")
        #expect(sends(day.items + day.jobs).count >= 8)
    }
}
