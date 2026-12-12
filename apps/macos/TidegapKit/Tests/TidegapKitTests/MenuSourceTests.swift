import Foundation
import Testing
@testable import TidegapKit

struct MenuSourceTests {
    @Test func oneUnreadableAnswerShowsTheOldMenuAndTheNextReadableOneBringsTheViewBack() throws {
        let day = try menuFixture("day")
        var source = MenuSource()
        #expect(source.asksMenu(menuBar: true))
        #expect(!source.pollsJobs(menuBar: true))
        source.apply(.ok(day))
        #expect(source.answer == day)

        source.apply(.error("unexpected answer from tidegap ui"))
        #expect(source.answer == nil)
        #expect(source.pollsJobs(menuBar: true), "the old Jobs submenu needs /api/jobs meanwhile")
        #expect(source.asksMenu(menuBar: true), "the next menu open asks again")

        let quiet = try menuFixture("quiet")
        source.apply(.ok(quiet))
        #expect(source.answer == quiet)
        #expect(!source.pollsJobs(menuBar: true))
        #expect(source.asksMenu(menuBar: true))
    }

    @Test func a404KeepsTheOldMenuForTheConnection() throws {
        var source = MenuSource()
        source.apply(.ok(nil))
        #expect(!source.asksMenu(menuBar: true))
        #expect(source.pollsJobs(menuBar: true))
        #expect(source.answer == nil)
        #expect(source != MenuSource(), "a new connection starts from a fresh source")
    }

    @Test func offlineAndUnpairedKeepTheLastAnswer() throws {
        let day = try menuFixture("day")
        var source = MenuSource()
        source.apply(.ok(day))
        source.apply(.offline)
        source.apply(.unpaired)
        #expect(source.answer == day)
        #expect(!source.pollsJobs(menuBar: true))
    }

    @Test func aSummaryWithoutMenuBarNeverAsksTheView() {
        let source = MenuSource()
        #expect(!source.asksMenu(menuBar: false))
        #expect(source.pollsJobs(menuBar: false))
    }

    // MARK: The in-place update

    private func item(_ id: String, _ title: String = "x", items: [ServerMenuEntry]? = nil) -> ServerMenuEntry {
        .item(id: id, title: title, line: nil, enabled: true, danger: false, act: MenuAct(open: "agenda", send: nil, confirm: nil), items: items)
    }

    @Test func aRepeatedServerIdGetsItsOwnIdOnEachLevel() {
        let lines = MenuModel.entries([item("t1", "A"), item("t1", "B", items: [item("open"), item("open")]), .header("Next"), .header("Next")], path: "")
        #expect(lines.map(\.id) == ["t1", "t1~2", "#Next", "#Next~2"])
        #expect(lines[1].children?.map(\.id) == ["t1~2/open", "t1~2/open~2"])
    }

    @Test func eachCurrentEntryIsKeptByOneLineAtMost() {
        let a = MenuLine(id: "a", title: "A")
        let b = MenuLine(id: "b", title: "B")
        let current: [(id: String?, kind: MenuLine.Kind?)] = [("a", .item), ("b", .item), ("--1", .separator), (nil, nil)]
        // Moved, kept once when wanted twice, a new entry for a new id or another kind.
        #expect(MenuModel.reuse(current: current, wanted: [b, a, a]) == [1, 0, nil])
        #expect(MenuModel.reuse(current: current, wanted: [MenuLine(id: "--1", kind: .header, title: "H"), .separator("--1")]) == [nil, 2])
        #expect(MenuModel.reuse(current: [("a", .item), ("a", .item)], wanted: [a, a]) == [0, 1])
        #expect(MenuModel.reuse(current: [], wanted: [a]) == [nil])
    }

    // MARK: Rows at the mockup's width

    @Test func aLongTitleTakesTwoRowsBrokenAtAWordAndALongLineIsCutInItsOnlyRow() {
        let readiness = MenuLine(id: "readiness", title: "Tasks will not run: start the background service", danger: true)
        #expect(readiness.titleRows == ["Tasks will not run: start the", "background service"])
        #expect(readiness.tooltip == nil, "nothing was dropped")
        let next = MenuLine(id: "next-run", title: "Next run 15:00", line: "Translate the onboarding guide into Polish and keep the product names in English", enabled: false)
        #expect(next.titleRows == ["Next run 15:00"])
        #expect(next.lineRows == ["Translate the onboarding guide into Polish…"])
        #expect(next.tooltip == "Next run 15:00\nTranslate the onboarding guide into Polish and keep the product names in English")
        #expect(MenuLine(id: "n", title: "Next run 15:00", line: String(repeating: "y", count: 50)).lineRows == [String(repeating: "y", count: 43) + "…"])
        #expect(MenuLine(id: "s", title: "Next run 15:00", line: "Summarize the unread review comments").lineRows == ["Summarize the unread review comments"])
        let word = MenuLine(id: "w", title: String(repeating: "x", count: 50))
        #expect(word.titleRows == [String(repeating: "x", count: 36), String(repeating: "x", count: 14)])
        #expect(word.tooltip != nil)
        #expect(MenuLine(id: "#h", kind: .header, title: "A heading longer than one row of the menu").titleRows.count == 1)
        #expect(MenuLine(id: "s", title: "Summarize the unread review comments").titleRows.count == 1)
    }
}

