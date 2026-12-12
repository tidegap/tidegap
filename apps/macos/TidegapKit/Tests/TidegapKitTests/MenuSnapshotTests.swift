import AppKit
import Foundation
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
    ("off", .offline("connection refused")),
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
