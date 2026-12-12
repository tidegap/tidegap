import AppKit
import Foundation
import SwiftUI
import Testing
@testable import TidegapKit

/// A `/api/summary` answer in the 0.32.0 shape, with `extra` fields appended
/// the way a newer server appends them.
func summaryAnswer(_ extra: String = "") -> String {
    """
    {
      "generated_at": "2026-12-05T13:32:00.000Z",
      "region": "FR",
      "region_source": "setting",
      "counts": { "queued": 20, "scheduled": 3, "running": 1, "submitted": 0 },
      "active": 24,
      "unread": 14,
      "next_run": { "task_id": "t1", "title": "Translate the onboarding guide into Polish", "scheduled_for": "2026-12-05T14:00:00.000Z" },
      "clean_window": { "start": "2026-12-05T12:00:00.000Z", "end": "2026-12-05T16:00:00.000Z", "band": "clean", "g": 41, "now": true, "fallback": false },
      "forecast_ok": true,
      "cursor": "2026-12-05T13:32:00.000Z",
      "readiness": { "ready": true, "line": null, "problems": [] },
      "limits": { "line": "Claude 5h: 72%, resets 16:30", "status": "ok", "window": "five_hour", "pct": 72, "resets_at": "2026-12-05T15:30:00.000Z" },
      "jobs": { "active": 9, "paused": 3 },
      "next_job_run": null\(extra)
    }
    """
}

/// The newer fields of one menu bar state, as the server words them.
func menuState(_ text: String, _ state: String, _ label: String, tooltip: [String]) -> String {
    let lines = tooltip.map { "\"\($0)\"" }.joined(separator: ", ")
    return #", "tooltip": [\#(lines)], "menu_bar": { "text": "\#(text)", "state": "\#(state)", "label": "\#(label)" }"#
}

/// The menu bar states of the design (`mac-menubar`), from server answers.
let serverStates: [(name: String, json: String)] = [
    ("quiet", summaryAnswer(menuState("", "quiet", "Tidegap: nothing needs you", tooltip: [
        "Tidegap", "Clean now until 17:00 · FR", "23 waiting", "Claude 5h 72% · resets 16:30",
    ]))),
    ("runs", summaryAnswer(menuState("•", "runs", "Tidegap: a task runs", tooltip: [
        "Tidegap", "Clean now until 17:00 · FR", "1 running · 23 waiting", "Claude 5h 72% · resets 16:30",
    ]))),
    ("needs-you", summaryAnswer(menuState("2", "needs_you", "Tidegap: 2 need you", tooltip: [
        "Tidegap", "Clean now until 17:00 · FR", "2 need you · 12 new results · 1 running · 23 waiting", "Claude 5h 72% · resets 16:30",
    ]))),
    ("cannot-run", summaryAnswer(menuState("! 2", "cannot_run", "Tidegap: tasks will not run, 2 need you", tooltip: [
        "Tidegap", "Tasks will not run: the background service is off.", "Clean now until 17:00 · FR",
        "2 need you · 12 new results · 1 running · 23 waiting", "Claude 5h 72% · resets 16:30",
    ]))),
    ("cannot-run-alone", summaryAnswer(menuState("!", "cannot_run", "Tidegap: tasks will not run", tooltip: [
        "Tidegap", "Tasks will not run: the background service is off.", "Clean now until 17:00 · FR", "23 waiting",
    ]))),
]

/// The states with no server answer: the app's own words.
let localStates: [(name: String, state: ConnectionState)] = [
    ("no-token", .revoked),
    ("cli-missing", .tidegapNotFound),
    ("cli-too-old", .needsUpdate(version: "0.18.0")),
    ("off", .offline(ConnectionState.unreachable)),
]

@Suite struct MenuSnapshotTests {
    let connected = ConnectionState.connected(port: 47931, ownsServer: false)

    func decode(_ json: String) throws -> Summary {
        try Wire.decoder().decode(Summary.self, from: Data(json.utf8))
    }

    /// One block per state: name, title in quotes, accessible name, tooltip lines.
    func snapshot(_ name: String, _ state: ConnectionState, _ summary: Summary?) -> String {
        let title = Format.statusTitle(state: state, summary: summary)
        let label = Format.accessibilityLabel(state: state, summary: summary)
        let tooltip = Format.tooltip(state: state, summary: summary).split(separator: "\n").map { "  \($0)" }
        return (["\(name) \"\(title)\" \(label)"] + tooltip).joined(separator: "\n")
    }

    @Test func serverStatesDrawTheServersTitleAndTooltip() throws {
        let blocks = try serverStates.map { snapshot($0.name, connected, try decode($0.json)) }
        #expect(blocks.joined(separator: "\n") == """
            quiet "" Tidegap: nothing needs you
              Tidegap
              Clean now until 17:00 · FR
              23 waiting
              Claude 5h 72% · resets 16:30
            runs "•" Tidegap: a task runs
              Tidegap
              Clean now until 17:00 · FR
              1 running · 23 waiting
              Claude 5h 72% · resets 16:30
            needs-you "2" Tidegap: 2 need you
              Tidegap
              Clean now until 17:00 · FR
              2 need you · 12 new results · 1 running · 23 waiting
              Claude 5h 72% · resets 16:30
            cannot-run "! 2" Tidegap: tasks will not run, 2 need you
              Tidegap
              Tasks will not run: the background service is off.
              Clean now until 17:00 · FR
              2 need you · 12 new results · 1 running · 23 waiting
              Claude 5h 72% · resets 16:30
            cannot-run-alone "!" Tidegap: tasks will not run
              Tidegap
              Tasks will not run: the background service is off.
              Clean now until 17:00 · FR
              23 waiting
            """)
    }

    @Test func statesWithoutAnAnswerUseTheAppsOwnWords() throws {
        // A summary from before the connection broke must not show through.
        let stale = try decode(serverStates[2].json)
        let blocks = localStates.map { snapshot($0.name, $0.state, stale) }
        #expect(blocks.joined(separator: "\n") == """
            no-token "?" Tidegap: No access token
              Tidegap
              No access token
              Reconnect in App Settings to make a new one.
            cli-missing "?" Tidegap: tidegap not found
              Tidegap
              tidegap not found
              Set where it is in App Settings.
            cli-too-old "?" Tidegap: tidegap 0.18 is too old
              Tidegap
              tidegap 0.18 is too old
              Update it to 0.19 or later, then Retry.
            off "off" Tidegap: off, the page is not reachable
              Tidegap
              Tidegap's page is not reachable
              It stopped, or it is starting. Tasks still run.
            """)
        #expect(snapshot("connecting", .connecting, nil) == """
            connecting "" Tidegap: connecting
              Tidegap
              Connecting to Tidegap…
            """)
    }

    @Test func aServerOf0_32_0GetsTheQueueTitleAndTheOldTooltip() throws {
        let old = try decode(summaryAnswer())
        #expect(old.menuBar == nil)
        #expect(old.tooltip == nil)
        #expect(snapshot("0.32.0", connected, old) == """
            0.32.0 "● 23" Tidegap: 24 active · 1 running · 14 unread
              Tidegap
              Clean now until 17:00 · FR
              24 active · 1 running · 14 unread
              Claude 5h: 72%, resets 16:30
            """.replacingOccurrences(of: "17:00", with: Format.clock(old.cleanWindow!.end)))
    }

    @Test func anUnreadableNewFieldFallsBackAndKeepsTheSummary() throws {
        let broken = try decode(summaryAnswer(#", "tooltip": "Tidegap", "menu_bar": { "text": 2 }"#))
        #expect(broken.active == 24)
        #expect(broken.menuBar?.value == nil)
        #expect(broken.tooltipLines == nil)
        #expect(Format.statusTitle(state: connected, summary: broken) == "● 23")
        #expect(Format.tooltip(state: connected, summary: broken).hasPrefix("Tidegap\nClean now until "))
        let empty = try decode(summaryAnswer(#", "tooltip": [], "menu_bar": null"#))
        #expect(empty.tooltipLines == nil)
        #expect(Format.statusTitle(state: connected, summary: empty) == "● 23")
    }

    /// Pictures of the item in every state, light and dark, drawn offscreen.
    /// Written to `TIDEGAP_MENU_RENDER_DIR` when it is set.
    @Test func rendersEveryStateInBothThemes() throws {
        let icon = MenuBarRender.icon()
        #expect(icon != nil)
        var cases = try serverStates.map { ($0.name, connected, Optional(try decode($0.json))) }
        cases += localStates.map { ($0.name, $0.state, Optional<Summary>.none) }
        let dir = ProcessInfo.processInfo.environment["TIDEGAP_MENU_RENDER_DIR"].map { URL(fileURLWithPath: $0) }
        for (name, state, summary) in cases {
            let title = Format.statusTitle(state: state, summary: summary)
            let tooltip = Format.tooltip(state: state, summary: summary).components(separatedBy: "\n")
            let dimmed = Format.itemDimmed(state: state, summary: summary)
            #expect(dimmed == (name == "off"))
            let light = try #require(MenuBarRender.png(title: title, tooltip: tooltip, dark: false, dimmed: dimmed, icon: icon))
            let dark = try #require(MenuBarRender.png(title: title, tooltip: tooltip, dark: true, dimmed: dimmed, icon: icon))
            #expect(light != dark)
            if let dir {
                try light.write(to: dir.appendingPathComponent("mac-title-\(name)-light.png"))
                try dark.write(to: dir.appendingPathComponent("mac-title-\(name)-dark.png"))
            }
        }
    }

    /// Pictures of the right-click menu in every state, light and dark, drawn
    /// offscreen from the menu model. Written to `TIDEGAP_MENU_RENDER_DIR` when set.
    @Test func rendersTheMenuInEveryStateInBothThemes() throws {
        let job = try Wire.decoder().decode(Job.self, from: Data(jobFixture.utf8))
        func connectedMenu(_ name: String) throws -> [MenuLine] {
            MenuModel.build(.init(state: connected, answer: try menuFixture(name), launchAtLoginOn: true))
        }
        let day = try connectedMenu("day")
        let cases: [(name: String, lines: [MenuLine], open: [String])] = [
            ("needs-you", day, ["needs-you", "needs-you/task:tag-1"]),
            ("cannot-run", day, []),
            ("waiting", try connectedMenu("quiet"), ["jobs"]),
            ("running", day, ["jobs", "jobs/job:disk"]),
            ("jobs", try connectedMenu("jobs12"), ["jobs"]),
            ("empty", try connectedMenu("empty"), ["jobs"]),
            ("no-token", MenuModel.build(.init(state: .revoked)), []),
            ("cli-too-old", MenuModel.build(.init(state: .needsUpdate(version: "0.18.0"))), []),
            ("off", MenuModel.build(.init(state: .offline(ConnectionState.unreachable))), []),
            ("0.32.0", MenuModel.build(.init(state: connected, jobs: [job], jobsSupported: true, launchAtLoginOn: true)), ["jobs"]),
            ("side", day, ["jobs", "jobs/job:disk"]),
        ]
        let dir = ProcessInfo.processInfo.environment["TIDEGAP_MENU_RENDER_DIR"].map { URL(fileURLWithPath: $0) }
        for (name, lines, open) in cases {
            let light = try #require(MenuRender.png(lines, open: open, dark: false))
            let dark = try #require(MenuRender.png(lines, open: open, dark: true))
            #expect(light != dark)
            guard let dir else { continue }
            let stem = name == "side" ? "mac-menu-%@-side" : "mac-menu-\(name)-%@"
            try light.write(to: dir.appendingPathComponent(String(format: stem, "light") + ".png"))
            try dark.write(to: dir.appendingPathComponent(String(format: stem, "dark") + ".png"))
        }
    }
}

/// A test-only offscreen picture of the right-click menu: the main menu on the
/// right and each open submenu to its left, as the `mac-menubar` mockup draws them.
enum MenuRender {
    static let rowHeight: CGFloat = 22, headerHeight: CGFloat = 22, separatorHeight: CGFloat = 11

    static func height(_ line: MenuLine) -> CGFloat {
        switch line.kind {
        case .separator: return separatorHeight
        case .header: return headerHeight
        case .item: return rowHeight + CGFloat(line.titleRows.count - 1) * 16 + CGFloat(line.lineRows.count) * 14
        }
    }

    static func width(_ lines: [MenuLine]) -> CGFloat {
        let font = NSFont.menuFont(ofSize: 0), small = NSFont.menuFont(ofSize: NSFont.smallSystemFontSize)
        let widest = lines.map { line -> CGFloat in
            let title = line.titleRows.map { ($0 as NSString).size(withAttributes: [.font: font]).width }.max() ?? 0
            let detail = line.lineRows.map { ($0 as NSString).size(withAttributes: [.font: small]).width }.max() ?? 0
            return max(title + (line.key.isEmpty ? 0 : 40), detail)
        }.max() ?? 0
        return max(200, ceil(widest) + 28 + 30)
    }

    static func png(_ lines: [MenuLine], open: [String], dark: Bool) -> Data? {
        // The menus: the main one, then each open submenu, with the row it hangs from.
        var menus: [(lines: [MenuLine], top: CGFloat, open: String?)] = [(lines, 0, open.first)]
        for (index, id) in open.enumerated() {
            let parent = menus[menus.count - 1]
            guard let row = parent.lines.firstIndex(where: { $0.id == id }), let children = parent.lines[row].children else { break }
            let top = parent.top + 5 + parent.lines[..<row].map(height).reduce(0, +) - 5
            menus.append((children, top, index + 1 < open.count ? open[index + 1] : nil))
        }
        let widths = menus.map { width($0.lines) }
        let heights = menus.map { $0.top + 10 + $0.lines.map(height).reduce(0, +) }
        let canvas = NSSize(width: widths.reduce(0, +) + CGFloat(menus.count - 1) * -6 + 32, height: (heights.max() ?? 0) + 32)
        guard let rep = NSBitmapImageRep(
            bitmapDataPlanes: nil, pixelsWide: Int(canvas.width * 2), pixelsHigh: Int(canvas.height * 2), bitsPerSample: 8,
            samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)
        else { return nil }
        rep.size = canvas
        guard let context = NSGraphicsContext(bitmapImageRep: rep) else { return nil }
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = context
        NSAppearance(named: dark ? .darkAqua : .aqua)!.performAsCurrentDrawingAppearance {
            (dark ? NSColor(white: 0.12, alpha: 1) : NSColor(white: 0.93, alpha: 1)).setFill()
            NSRect(origin: .zero, size: canvas).fill()
            var right = canvas.width - 16
            for (index, menu) in menus.enumerated() {
                let frame = NSRect(x: right - widths[index], y: canvas.height - 16 - heights[index], width: widths[index], height: heights[index] - menu.top)
                draw(menu.lines, in: frame, open: menu.open, dark: dark)
                right = frame.minX + 6
            }
        }
        NSGraphicsContext.restoreGraphicsState()
        return rep.representation(using: .png, properties: [:])
    }

    static func draw(_ lines: [MenuLine], in frame: NSRect, open: String?, dark: Bool) {
        let panel = NSBezierPath(roundedRect: frame, xRadius: 8, yRadius: 8)
        NSShadow().set()
        (dark ? NSColor(white: 0.19, alpha: 1) : NSColor(white: 0.985, alpha: 1)).setFill()
        panel.fill()
        NSColor.separatorColor.setStroke()
        panel.stroke()
        let font = NSFont.menuFont(ofSize: 0), small = NSFont.menuFont(ofSize: NSFont.smallSystemFontSize)
        var y = frame.maxY - 5
        for line in lines {
            let h = height(line)
            y -= h
            let row = NSRect(x: frame.minX + 5, y: y, width: frame.width - 10, height: h)
            switch line.kind {
            case .separator:
                NSColor.separatorColor.setFill()
                NSRect(x: row.minX + 9, y: row.midY, width: row.width - 18, height: 1).fill()
            case .header:
                let text = NSAttributedString(string: line.title, attributes: [
                    .font: NSFont.systemFont(ofSize: 11, weight: .semibold), .foregroundColor: NSColor.secondaryLabelColor,
                ])
                text.draw(at: NSPoint(x: row.minX + 9, y: row.minY + 4))
            case .item:
                let highlighted = line.id == open
                if highlighted {
                    NSColor.controlAccentColor.setFill()
                    NSBezierPath(roundedRect: row, xRadius: 4, yRadius: 4).fill()
                }
                // As the app's MenuRenderer: a disabled item's title and line in the system's disabled text color.
                let main: NSColor = highlighted ? .white : (line.enabled ? .labelColor : .disabledControlTextColor)
                let grey: NSColor = highlighted ? NSColor.white.withAlphaComponent(0.8) : (line.enabled ? .secondaryLabelColor : .disabledControlTextColor)
                if line.checked {
                    NSAttributedString(string: "✓", attributes: [.font: font, .foregroundColor: main]).draw(at: NSPoint(x: row.minX + 6, y: row.maxY - 19))
                }
                if line.danger {
                    NSColor.systemRed.setFill()
                    NSBezierPath(ovalIn: NSRect(x: row.minX + 9, y: row.maxY - 14, width: 7, height: 7)).fill()
                }
                for (index, text) in line.titleRows.enumerated() {
                    NSAttributedString(string: text, attributes: [.font: font, .foregroundColor: main])
                        .draw(at: NSPoint(x: row.minX + 22, y: row.maxY - 19 - CGFloat(index) * 16))
                }
                let below = row.maxY - 19 - CGFloat(line.titleRows.count - 1) * 16
                for (index, text) in line.lineRows.enumerated() {
                    NSAttributedString(string: text, attributes: [.font: small, .foregroundColor: grey])
                        .draw(at: NSPoint(x: row.minX + 22, y: below - CGFloat(index + 1) * 14))
                }
                let trailing = line.children != nil ? "›" : (line.key.isEmpty ? "" : "⌘" + line.key.uppercased())
                if !trailing.isEmpty {
                    let text = NSAttributedString(string: trailing, attributes: [.font: font, .foregroundColor: line.children != nil ? main : grey])
                    text.draw(at: NSPoint(x: row.maxX - 10 - text.size().width, y: row.maxY - 19))
                }
            }
        }
    }
}

/// A test-only offscreen picture of the status item: the menu bar strip with
/// the icon and title, and the tooltip under it, as macOS draws them.
enum MenuBarRender {
    static func icon() -> NSImage? {
        let url = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("Tidegap/Assets.xcassets/MenuBarIcon.imageset/menubar@2x.png")
        guard let image = NSImage(contentsOf: url) else { return nil }
        image.size = NSSize(width: 18, height: 18)
        image.isTemplate = true
        return image
    }

    static func png(title: String, tooltip: [String], dark: Bool, dimmed: Bool, icon: NSImage?) -> Data? {
        let width: CGFloat = 420, barHeight: CGFloat = 24
        let tipFont = NSFont.toolTipsFont(ofSize: 0)
        let lineHeight = ceil(tipFont.ascender - tipFont.descender + tipFont.leading) + 2
        let tipHeight = CGFloat(tooltip.count) * lineHeight + 10
        let height = barHeight + 8 + tipHeight + 8
        guard let rep = NSBitmapImageRep(
            bitmapDataPlanes: nil, pixelsWide: Int(width * 2), pixelsHigh: Int(height * 2), bitsPerSample: 8,
            samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)
        else { return nil }
        rep.size = NSSize(width: width, height: height)
        guard let context = NSGraphicsContext(bitmapImageRep: rep) else { return nil }
        let appearance = NSAppearance(named: dark ? .darkAqua : .aqua)!
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = context
        appearance.performAsCurrentDrawingAppearance {
            (dark ? NSColor(white: 0.12, alpha: 1) : NSColor(white: 0.97, alpha: 1)).setFill()
            NSRect(x: 0, y: 0, width: width, height: height).fill()
            (dark ? NSColor(white: 0.20, alpha: 1) : NSColor(white: 0.90, alpha: 1)).setFill()
            NSRect(x: 0, y: height - barHeight, width: width, height: barHeight).fill()

            let titleFont = NSFont.menuBarFont(ofSize: 0)
            let itemColor = dimmed ? NSColor.tertiaryLabelColor : NSColor.labelColor
            let titleText = NSAttributedString(string: title, attributes: [.font: titleFont, .foregroundColor: itemColor])
            let titleWidth = title.isEmpty ? 0 : ceil(titleText.size().width) + 4
            let itemWidth = 18 + titleWidth + 16
            let itemX = width - 120 - itemWidth
            if let icon {
                let tinted = NSImage(size: icon.size, flipped: false) { rect in
                    icon.draw(in: rect)
                    itemColor.set()
                    rect.fill(using: .sourceAtop)
                    return true
                }
                tinted.draw(in: NSRect(x: itemX + 8, y: height - barHeight + 3, width: 18, height: 18))
            }
            let titleY = height - barHeight + (barHeight - titleText.size().height) / 2
            titleText.draw(at: NSPoint(x: itemX + 8 + 18 + 4, y: titleY))

            let tipLines = tooltip.map { NSAttributedString(string: $0, attributes: [.font: tipFont, .foregroundColor: NSColor.labelColor]) }
            let tipWidth = (tipLines.map { ceil($0.size().width) }.max() ?? 0) + 16
            let tipRect = NSRect(x: max(8, min(itemX, width - tipWidth - 8)), y: 8, width: tipWidth, height: tipHeight)
            let box = NSBezierPath(roundedRect: tipRect, xRadius: 5, yRadius: 5)
            (dark ? NSColor(white: 0.17, alpha: 1) : NSColor.white).setFill()
            box.fill()
            NSColor.separatorColor.setStroke()
            box.stroke()
            for (i, line) in tipLines.enumerated() {
                line.draw(at: NSPoint(x: tipRect.minX + 8, y: tipRect.maxY - 5 - CGFloat(i + 1) * lineHeight + 2))
            }
        }
        NSGraphicsContext.restoreGraphicsState()
        return rep.representation(using: .png, properties: [:])
    }
}

// MARK: The window states, the first run and App Settings (U44)

/// Pictures of the real native views, drawn offscreen in a window that is never shown.
extension MenuSnapshotTests {
    static let renderDir = ProcessInfo.processInfo.environment["TIDEGAP_MENU_RENDER_DIR"].map { URL(fileURLWithPath: $0) }

    /// Every window state, at the mockup's 360 × 212 window content.
    @MainActor @Test func rendersEveryWindowStateInBothThemes() throws {
        var shown = PageWindow()
        shown.handle(.finished(errorStatus: nil))
        var fresh = shown
        fresh.handle(.loadStarted(freshLink: true))
        var failed = shown
        failed.handle(.failed(cancelled: false, description: "Could not connect to the server."))
        let states: [(ConnectionState, LaunchError?, PageWindow)] = [
            (.connecting, nil, PageWindow()),
            (.connected(port: 47821, ownsServer: true), nil, PageWindow()),
            (.connected(port: 47821, ownsServer: true), nil, fresh),
            (.offline(ConnectionState.unreachable), nil, PageWindow()),
            (.offline(ConnectionState.unreachable), nil, shown),
            (.revoked, nil, PageWindow()),
            (.tidegapNotFound, nil, PageWindow()),
            (.needsUpdate(version: "0.18"), nil, PageWindow()),
            (.offline("x"), .exitedDuringStart(lastLine: "port 47821 is in use"), PageWindow()),
            (.connected(port: 47821, ownsServer: true), nil, failed),
        ]
        var kinds: [WindowMessage.Kind] = []
        for (state, failure, page) in states {
            guard case .message(let message) = WindowState.content(connection: state, startFailure: failure, firstRun: false, page: page) else {
                Issue.record("no message for \(state)")
                continue
            }
            kinds.append(message.kind)
            try renderPair("mac-window-\(message.kind.rawValue)", size: NSSize(width: 360, height: 212)) {
                WindowStateView(message: message) { _ in }
            }
        }
        #expect(Set(kinds) == Set(WindowMessage.Kind.allCases).subtracting([.firstRun]), "every state but the first run's own picture")
    }

    /// The first run: the window while it pairs, then its two sheets.
    @MainActor @Test func rendersTheFirstRunInBothThemes() throws {
        guard case .message(let pairing) = WindowState.content(connection: .connecting, startFailure: nil, firstRun: true, page: PageWindow()) else {
            Issue.record("no first-run message")
            return
        }
        let icon = Self.appIcon()
        #expect(icon != nil)
        try renderPair("mac-first-run-connecting", size: NSSize(width: 440, height: 248)) {
            WindowStateView(message: pairing, icon: icon) { _ in }
        }
        for sheet in [FirstRunSheet.offer, .approval] {
            for dark in [false, true] {
                let alert = sheet.alert()
                alert.icon = icon
                alert.window.appearance = NSAppearance(named: dark ? .darkAqua : .aqua)
                alert.layout()
                let png = try #require(Self.png(alert.window.contentView!))
                if let dir = Self.renderDir {
                    try png.write(to: dir.appendingPathComponent("mac-first-run-\(sheet.id)-\(dark ? "dark" : "light").png"))
                }
            }
        }
    }

    /// App Settings, connected, at the 520 pt width.
    @MainActor @Test func rendersAppSettingsInBothThemes() throws {
        let input = AppSettingsInput(
            connection: .connected(port: 47821, ownsServer: true), hasToken: true,
            found: ("/usr/local/bin/tidegap", "0.31.0"), loginStatus: .enabled, loginMessage: nil
        )
        let actions = AppSettingsActions(applyAndRetry: {}, reconnect: {}, forgetToken: {}, openLoginItems: {})
        try renderPair("mac-app-settings", size: NSSize(width: 520, height: 700)) {
            AppSettingsForm(
                command: .constant(""), port: .constant(""), launchAtLogin: .constant(true),
                notifyFinished: .constant(true), notifyCleanWindow: .constant(false), input: input, actions: actions
            )
        }
        let noToken = AppSettingsInput(connection: .revoked, hasToken: false, found: nil, loginStatus: .requiresApproval, loginMessage: LaunchAtLogin.approvalHint)
        try renderPair("mac-app-settings-no-token", size: NSSize(width: 520, height: 700)) {
            AppSettingsForm(
                command: .constant(""), port: .constant(""), launchAtLogin: .constant(false),
                notifyFinished: .constant(true), notifyCleanWindow: .constant(true), input: noToken, actions: actions
            )
        }
    }

    @MainActor
    func renderPair(_ name: String, size: NSSize, @ViewBuilder _ view: () -> some View) throws {
        var pictures: [Data] = []
        for dark in [false, true] {
            let host = NSHostingView(rootView: view().frame(width: size.width, height: size.height))
            host.frame = NSRect(origin: .zero, size: size)
            let window = NSWindow(contentRect: host.frame, styleMask: [.borderless], backing: .buffered, defer: false)
            window.isReleasedWhenClosed = false
            window.appearance = NSAppearance(named: dark ? .darkAqua : .aqua)
            window.contentView = host
            host.layoutSubtreeIfNeeded()
            let png = try #require(Self.png(host))
            pictures.append(png)
            if let dir = Self.renderDir {
                try png.write(to: dir.appendingPathComponent("\(name)-\(dark ? "dark" : "light").png"))
            }
        }
        #expect(pictures[0] != pictures[1], "\(name): the themes differ")
    }

    /// The view at 2x, as the mockup's pictures are.
    @MainActor
    static func png(_ view: NSView) -> Data? {
        let bounds = view.bounds
        guard let rep = NSBitmapImageRep(
            bitmapDataPlanes: nil, pixelsWide: Int(bounds.width * 2), pixelsHigh: Int(bounds.height * 2),
            bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB,
            bytesPerRow: 0, bitsPerPixel: 0
        ) else { return nil }
        rep.size = bounds.size
        view.cacheDisplay(in: bounds, to: rep)
        return rep.representation(using: .png, properties: [:])
    }

    static func appIcon() -> NSImage? {
        let url = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("Tidegap/Assets.xcassets/AppIcon.appiconset/icon_128x128@2x.png")
        guard let image = NSImage(contentsOf: url) else { return nil }
        image.size = NSSize(width: 128, height: 128)
        return image
    }
}
