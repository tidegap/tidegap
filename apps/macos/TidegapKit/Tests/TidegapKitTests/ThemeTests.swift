import AppKit
import Foundation
import SwiftUI
import Testing
@testable import TidegapKit

/// The Mac window's theme before the first paint (U46): the kept value, the
/// server's answer, the `appearance` event, and what the window and the page get.
@Suite struct ThemeTests {
    // MARK: Start states

    @Test func withNothingKeptTheWindowFollowsTheMacAndWaitsForTheServer() {
        var theme = WindowTheme(kept: nil)
        #expect(theme.choice == .system)
        #expect(theme.windowAppearance == nil)
        #expect(theme.nsAppearance == nil)
        #expect(theme.painted(on: .light) == .light)
        #expect(theme.painted(on: .dark) == .dark)
        #expect(!theme.mayLoad, "the very first start waits for the read")
        theme.stopWaiting()
        #expect(theme.mayLoad, "the wait runs out")
    }

    @Test func aKeptValueLoadsThePageAtOnceAndPaintsTheFirstFrameWhateverTheMac() {
        let dark = WindowTheme(kept: .dark)
        #expect(dark.mayLoad)
        #expect(dark.windowAppearance == .dark)
        #expect(dark.nsAppearance?.name == .darkAqua)
        #expect(dark.painted(on: .light) == .dark)
        let light = WindowTheme(kept: .light)
        #expect(light.nsAppearance?.name == .aqua)
        #expect(light.painted(on: .dark) == .light)
        #expect(WindowTheme(kept: .system).mayLoad, "a kept System loads at once too")
    }

    @Test func aStaleKeptValueIsCorrectedByTheFirstAnswerAndKept() {
        var theme = WindowTheme(kept: .light)
        #expect(theme.answered(.ok(AppearanceAnswer(theme: .dark))) == .dark)
        #expect(theme.choice == .dark)
        #expect(theme.painted(on: .light) == .dark)
        #expect(theme.mayLoad)
    }

    @Test func systemOnADarkMacPaintsDarkAndTheNewPageGetsSystem() {
        var theme = WindowTheme(kept: .light)
        #expect(theme.answered(.ok(AppearanceAnswer(theme: .system))) == .system, "System is kept, so the next start loads at once")
        #expect(theme.windowAppearance == nil)
        #expect(theme.page(.next, on: .dark) == PageTheme(dataTheme: .system, colorScheme: .dark, background: "#141416"))
        #expect(theme.page(.classic, on: .dark) == PageTheme(dataTheme: nil, colorScheme: .dark, background: "#101412"))
        #expect(theme.page(.next, on: .light) == PageTheme(dataTheme: .system, colorScheme: .light, background: "#f6f6f3"))
    }

    @Test func whatEachPageGetsForAStoredChoice() {
        var theme = WindowTheme(kept: nil)
        _ = theme.answered(.ok(AppearanceAnswer(theme: .dark)))
        #expect(theme.page(.next, on: .light) == PageTheme(dataTheme: .dark, colorScheme: .dark, background: "#141416"))
        #expect(theme.page(.classic, on: .light) == PageTheme(dataTheme: nil, colorScheme: .dark, background: "#101412"))
        _ = theme.event(.light)
        #expect(theme.page(.next, on: .dark) == PageTheme(dataTheme: .light, colorScheme: .light, background: "#f6f6f3"))
        #expect(theme.page(.classic, on: .dark) == PageTheme(dataTheme: nil, colorScheme: .light, background: "#f6f6f2"))
    }

    // MARK: The 0.32.0 server and failed reads

    @Test func aServerWithoutTheRouteFollowsTheMacAsBefore() {
        var theme = WindowTheme(kept: .dark)
        #expect(theme.answered(.ok(nil)) == .system, "the kept value becomes System")
        #expect(theme.choice == .system)
        #expect(theme.windowAppearance == nil)
        #expect(theme.mayLoad)
        var fresh = WindowTheme(kept: nil)
        #expect(fresh.answered(.ok(nil)) == .system)
        #expect(fresh.mayLoad)
    }

    @Test func aFailedReadKeepsWhatIsPaintedAndNeverHoldsThePage() {
        for result: APIResult<AppearanceAnswer?> in [.offline, .unpaired, .error("unexpected answer from tidegap ui")] {
            var theme = WindowTheme(kept: .dark)
            #expect(theme.answered(result) == nil)
            #expect(theme.choice == .dark)
            #expect(theme.mayLoad)
            var fresh = WindowTheme(kept: nil)
            #expect(fresh.answered(result) == nil, "nothing heard, nothing kept")
            #expect(fresh.mayLoad, "a failed read ends the first start's wait")
        }
    }

    // MARK: Change paths

    @Test func everyAppearanceEventRepaintsAndIsKept() {
        var theme = WindowTheme(kept: nil)
        #expect(theme.event(.dark) == .dark)
        #expect(theme.mayLoad, "an event ends the first start's wait")
        #expect(theme.windowAppearance == .dark)
        #expect(theme.event(.light) == .light)
        #expect(theme.painted(on: .dark) == .light)
        #expect(theme.event(.system) == .system)
        #expect(theme.painted(on: .dark) == .dark)
    }

    @Test func theMarkKeepsEveryHeardThemePerHome() throws {
        let suite = "tidegap-theme-\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let a = ThemeMark(defaults: defaults, tidegapHome: URL(fileURLWithPath: "/tmp/home-a/.tidegap"))
        let b = ThemeMark(defaults: defaults, tidegapHome: URL(fileURLWithPath: "/tmp/home-b/.tidegap"))
        #expect(a.kept == nil)
        a.keep(.dark)
        #expect(a.kept == .dark)
        #expect(b.kept == nil)
        #expect(defaults.string(forKey: "theme:/tmp/home-a/.tidegap") == "dark")
        a.keep(nil)
        #expect(a.kept == .dark, "nothing heard keeps the value")
        a.keep(.system)
        #expect(a.kept == .system, "System is kept: the next start is not a first start")
        defaults.set("sepia", forKey: "theme:/tmp/home-b/.tidegap")
        #expect(b.kept == nil, "an unknown value is a first start")
    }

    // MARK: The read (finding A of the PR17 review)

    @MainActor @Test func withAKeptThemeThePageLoadsBeforeTheAnswerWhichOnlyRepaints() async throws {
        let (mark, done) = try Self.mark()
        defer { done() }
        mark.keep(.light)
        let answer = Gate()
        var seen: [WindowTheme] = []
        let reader = ThemeReader(mark: mark) { seen.append($0) }
        reader.ask(server: "47931|tgc_x") { await answer.value() }
        #expect(reader.theme.mayLoad, "the page loads at once with the kept theme")
        #expect(reader.theme.choice == .light)
        answer.open(.ok(AppearanceAnswer(theme: .dark)))
        try await Self.until { seen.last?.choice == .dark }
        #expect(mark.kept == .dark, "the answer corrects the kept value")
        reader.ask(server: "47931|tgc_x") { Issue.record("one read per server"); return .offline }
    }

    @MainActor @Test func theVeryFirstStartWaitsAtMostTheNamedBound() async throws {
        #expect(WindowTheme.firstStartWait <= .milliseconds(300), "the first start is at most this much slower than before U46")
        let (mark, done) = try Self.mark()
        defer { done() }
        let never = Gate()
        var seen: [WindowTheme] = []
        let reader = ThemeReader(mark: mark) { seen.append($0) }
        let start = ContinuousClock.now
        reader.ask(server: "47931|tgc_x") { await never.value() }
        #expect(!reader.theme.mayLoad)
        try await Self.until { reader.theme.mayLoad }
        let waited = ContinuousClock.now - start
        #expect(waited >= WindowTheme.firstStartWait)
        #expect(waited < WindowTheme.firstStartWait + .seconds(1))
        #expect(seen.count == 1, "the end of the wait is announced once")
        #expect(mark.kept == nil, "nothing heard, nothing kept")
        never.open(.offline)
    }

    @MainActor @Test func aLateOlderAnswerNeverOverwritesTheLatestRead() async throws {
        let (mark, done) = try Self.mark()
        defer { done() }
        mark.keep(.system)
        let first = Gate(), second = Gate()
        var seen: [WindowTheme] = []
        let reader = ThemeReader(mark: mark) { seen.append($0) }
        reader.ask(server: "47931|tgc_x") { await first.value() }
        reader.ask(server: "47931|tgc_x", again: true) { await second.value() }
        second.open(.ok(AppearanceAnswer(theme: .dark)))
        try await Self.until { reader.theme.choice == .dark }
        first.open(.ok(AppearanceAnswer(theme: .light)))
        try await Task.sleep(for: .milliseconds(50))
        #expect(reader.theme.choice == .dark)
        #expect(mark.kept == .dark)
    }

    private static func mark() throws -> (ThemeMark, () -> Void) {
        let suite = "tidegap-theme-\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        return (ThemeMark(defaults: defaults, tidegapHome: URL(fileURLWithPath: "/tmp/home-r/.tidegap")), { defaults.removePersistentDomain(forName: suite) })
    }

    @MainActor private static func until(_ condition: @MainActor () -> Bool) async throws {
        let end = ContinuousClock.now + .seconds(3)
        while !condition() {
            #expect(ContinuousClock.now < end, "timed out")
            if ContinuousClock.now >= end { return }
            try await Task.sleep(for: .milliseconds(10))
        }
    }

    /// An answer the test hands over when it wants.
    @MainActor private final class Gate {
        private var result: APIResult<AppearanceAnswer?>?
        private var waiters: [CheckedContinuation<APIResult<AppearanceAnswer?>, Never>] = []

        func value() async -> APIResult<AppearanceAnswer?> {
            if let result { return result }
            return await withCheckedContinuation { waiters.append($0) }
        }

        func open(_ result: APIResult<AppearanceAnswer?>) {
            self.result = result
            waiters.forEach { $0.resume(returning: result) }
            waiters = []
        }
    }

    // MARK: The wire

    @Test func theEventStreamReadsTheAppearanceEvent() {
        #expect(SSEEvent(event: "appearance", data: #"{"theme":"dark"}"#).theme == .dark)
        #expect(SSEEvent(event: "appearance", data: #"{"theme":"system"}"#).theme == .system)
        #expect(SSEEvent(event: "appearance", data: #"{"theme":"sepia"}"#).theme == nil)
        #expect(SSEEvent(event: "tasks", data: #"{"theme":"dark"}"#).theme == nil)
        var parser = SSEParser()
        let events = parser.feed("event: appearance\ndata: {\"theme\":\"light\"}\n\n")
        #expect(events.first?.theme == .light)
        #expect(events.first?.taskIds == nil)
    }

    @Test func theReadAsksTheRouteWithAShortWait() async throws {
        let fake = FakeServer()
        fake.set(port: 47931, status: 200)
        let api = APIClient(port: 47931, token: "tgc_x", transport: fake.transport)
        fake.respond(path: "/api/settings/appearance", status: 200, body: #"{"theme":"dark","choices":[],"note":"n","system_now":{"light":"l","dark":"d"}}"#)
        #expect(await api.appearance() == .ok(AppearanceAnswer(theme: .dark)))
        let req = try #require(fake.requests.last)
        #expect(req.url?.absoluteString == "http://127.0.0.1:47931/api/settings/appearance")
        #expect(req.value(forHTTPHeaderField: "Authorization") == "Bearer tgc_x")
        #expect(req.timeoutInterval == APIClient.appearanceWait)
        #expect(APIClient.appearanceWait <= 3)
        fake.respond(path: "/api/settings/appearance", status: 404, body: #"{"error":"not found"}"#)
        #expect(await api.appearance() == .ok(nil), "0.32.0 has no route")
        fake.respond(path: "/api/settings/appearance", status: 200, body: #"{"theme":"sepia"}"#)
        #expect(await api.appearance() == .error("unexpected answer from tidegap ui"))
        fake.respond(path: "/api/settings/appearance", status: 401, body: #"{"error":"unauthorized"}"#)
        #expect(await api.appearance() == .unpaired)
    }

    // MARK: The background under the page

    /// The one copy of the page's `--bg` equals the page's token files.
    @Test func theBackgroundUnderThePageIsThePagesToken() throws {
        let root = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let classic = try String(contentsOf: root.appendingPathComponent("packages/cli/ui/tokens.css"), encoding: .utf8)
        let next = try String(contentsOf: root.appendingPathComponent("packages/cli/ui/next/tokens.css"), encoding: .utf8)
        #expect(PageBackground.hex(.classic, .light) == Self.bg(in: classic, after: ":root {"))
        #expect(PageBackground.hex(.classic, .dark) == Self.bg(in: classic, after: "@media (prefers-color-scheme: dark)"))
        #expect(PageBackground.hex(.next, .light) == Self.bg(in: next, after: "[data-theme=light] {"))
        #expect(PageBackground.hex(.next, .dark) == Self.bg(in: next, after: "[data-theme=dark] {"))
        #expect(PageBackground.hex(.next, .dark) == Self.bg(in: next, after: "[data-theme=system] {"), "System under a dark Mac")
    }

    /// The first `--bg:` value after `marker`.
    static func bg(in css: String, after marker: String) -> String? {
        guard let start = css.range(of: marker) else { return nil }
        guard let line = css[start.upperBound...].range(of: #"--bg:\s*#[0-9a-fA-F]{6}"#, options: .regularExpression) else { return nil }
        return String(css[line].suffix(7)).lowercased()
    }

    @Test func theWebViewBackgroundResolvesWithTheAppearanceThatDrawsIt() {
        for page in [ServedPage.classic, .next] {
            for look in [Appearance.light, .dark] {
                var drawn: String?
                NSAppearance(named: look.name)!.performAsCurrentDrawingAppearance {
                    drawn = Self.hex(PageBackground.color(page).usingColorSpace(.sRGB))
                }
                #expect(drawn == PageBackground.hex(page, look), "\(page) \(look)")
            }
        }
    }

    static func hex(_ color: NSColor?) -> String? {
        guard let color else { return nil }
        let parts = [color.redComponent, color.greenComponent, color.blueComponent].map { String(format: "%02x", Int(($0 * 255).rounded())) }
        return "#" + parts.joined()
    }

    // MARK: The first frame, offscreen

    /// The window's first frame (the connecting cover, with the web view's
    /// background as a strip under it) for each start case. Written to
    /// `TIDEGAP_MENU_RENDER_DIR` as `mac-first-frame-<case>.png` when set.
    @MainActor @Test func theFirstFrameHasTheThemeInEveryStartCase() throws {
        let cases: [(name: String, kept: ThemeChoice?, mac: Appearance, painted: Appearance)] = [
            ("dark-on-light-mac", .dark, .light, .dark),
            ("light-on-dark-mac", .light, .dark, .light),
            ("system-on-light-mac", .system, .light, .light),
            ("system-on-dark-mac", .system, .dark, .dark),
        ]
        guard case .message(let connecting) = WindowState.content(connection: .connecting, startFailure: nil, firstRun: false, page: PageWindow()) else {
            Issue.record("no connecting message")
            return
        }
        let size = NSSize(width: 480, height: 300)
        for item in cases {
            let theme = WindowTheme(kept: item.kept)
            #expect(theme.painted(on: item.mac) == item.painted, "\(item.name)")
            let host = NSHostingView(rootView: VStack(spacing: 0) {
                WindowStateView(message: connecting) { _ in }
                Rectangle().fill(Color(nsColor: PageBackground.color(.next))).frame(height: 36)
            }.frame(width: size.width, height: size.height))
            host.frame = NSRect(origin: .zero, size: size)
            let window = NSWindow(contentRect: host.frame, styleMask: [.borderless], backing: .buffered, defer: false)
            window.isReleasedWhenClosed = false
            // The Mac's own appearance stands behind the window; the theme's, when set, wins.
            window.appearance = theme.nsAppearance ?? NSAppearance(named: item.mac.name)
            window.contentView = host
            host.layoutSubtreeIfNeeded()
            let png = try #require(MenuSnapshotTests.png(host))
            let rep = try #require(NSBitmapImageRep(data: png))
            // Top-left: the window background; bottom strip: the web view's background.
            let top = try #require(rep.colorAt(x: 4, y: 4)?.usingColorSpace(.sRGB))
            let strip = try #require(rep.colorAt(x: 4, y: rep.pixelsHigh - 4)?.usingColorSpace(.sRGB))
            #expect((top.brightnessComponent < 0.5) == (item.painted == .dark), "\(item.name): window background")
            // The offscreen bitmap is device RGB: the token within a few levels.
            let token = PageBackground.rgb(PageBackground.hex(.next, item.painted))
            let off = [strip.redComponent - token.redComponent, strip.greenComponent - token.greenComponent, strip.blueComponent - token.blueComponent].map(abs).max() ?? 1
            #expect(off < 0.04, "\(item.name): under the page \(Self.hex(strip) ?? "?")")
            if let dir = MenuSnapshotTests.renderDir {
                try png.write(to: dir.appendingPathComponent("mac-first-frame-\(item.name).png"))
            }
        }
    }
}
