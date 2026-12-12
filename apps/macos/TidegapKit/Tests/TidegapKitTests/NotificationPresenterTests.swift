import Foundation
import Testing
import UserNotifications
@testable import TidegapKit

/// The notification centre's test double: no real notification is posted.
final class FakeNotificationCenter: NotificationCenterClient {
    var posted: [UNNotificationRequest] = []
    var categories: Set<UNNotificationCategory> = []
    var removed: [(String) -> Bool] = []

    func post(_ request: UNNotificationRequest) { posted.append(request) }
    func setCategories(_ categories: Set<UNNotificationCategory>) { self.categories = categories }
    func removePending(where match: @escaping @Sendable (String) -> Bool) { removed.append(match) }

    func buttons(_ request: UNNotificationRequest) -> [String] {
        categories.first { $0.identifier == request.content.categoryIdentifier }?.actions.map(\.title) ?? []
    }
}

/// An answer of the server, from the CLI test `ui-summary-notices.test.ts` (`summary-notices-<name>.json`).
private func noticeAnswer(_ name: String, dropping key: String? = nil) throws -> Summary {
    let url = try #require(Bundle.module.url(forResource: "summary-notices-\(name)", withExtension: "json", subdirectory: "Fixtures"))
    var data = try Data(contentsOf: url)
    if let key {
        var object = try #require(try JSONSerialization.jsonObject(with: data) as? [String: Any])
        object[key] = nil
        data = try JSONSerialization.data(withJSONObject: object)
    }
    return try Wire.decoder().decode(Summary.self, from: data)
}

/// A mark from before the fixture's tasks finished, so none of them was announced yet.
private let earlier = NotificationMark(cursor: "2026-12-05T09:00:00.000Z")

private func post(_ summary: Summary, mark: NotificationMark = earlier) -> FakeNotificationCenter {
    let center = FakeNotificationCenter()
    var utc = Calendar(identifier: .gregorian)
    utc.timeZone = TimeZone(identifier: "UTC")!
    let presenter = NotificationPresenter(center: center, calendar: utc)
    for event in EventDeriver(mark: mark).derive(summary) { presenter.deliver(event) }
    return center
}

private struct Shown: Equatable {
    var id: String, title: String, subtitle: String, body: String, buttons: [String], open: String?
}

private func shown(_ center: FakeNotificationCenter) -> [Shown] {
    center.posted.map { request in
        Shown(
            id: request.identifier, title: request.content.title, subtitle: request.content.subtitle,
            body: request.content.body, buttons: center.buttons(request),
            open: request.content.userInfo["open"] as? String
        )
    }
}

@Suite struct NotificationPresenterTests {
    @Test func everyOutcomeIsTheServersWords() throws {
        let center = post(try noticeAnswer("day"))
        // Oldest first, then the clean window at its start.
        #expect(shown(center) == [
            Shown(id: "task-nr~1", title: "Job run failed", subtitle: "Nightly report",
                  body: "The command stopped with exit code 2. The job tries again at Sun 05:42.", buttons: ["Open"], open: "agenda/task/nr~1"),
            Shown(id: "task-cmd", title: "Task failed", subtitle: "Rotate the logs",
                  body: "The command stopped with exit code 1.", buttons: ["Open"], open: "agenda/task/cmd"),
            Shown(id: "task-fail", title: "Task failed", subtitle: "Summarize the unread review comments",
                  body: "OpenAI refused the request: too many requests this minute.", buttons: ["Retry", "Open"], open: "agenda/task/fail"),
            Shown(id: "task-done", title: "Task completed", subtitle: "Release notes draft for River Studio 2.4",
                  body: "Draft ready: 2.4 adds offline sync.", buttons: [], open: "agenda/task/done"),
            Shown(id: "clean-2026-12-05T14:00:00.000Z", title: "Clean window now", subtitle: "",
                  body: "Clean grid 14:00–17:00 · FR. Waiting tasks can run.", buttons: [], open: nil),
        ])
        let clean = try #require(center.posted.last?.trigger as? UNCalendarNotificationTrigger)
        #expect(clean.dateComponents.hour != nil && !clean.repeats)
    }

    @Test func aJobRunHasOpenAndNoRetry() throws {
        let center = post(try noticeAnswer("day"))
        let run = try #require(center.posted.first { $0.identifier == "task-nr~1" })
        #expect(center.buttons(run) == ["Open"])
        #expect(run.content.userInfo["send.retry"] == nil)
    }

    @Test func retryIsTheServersOneRequestAndOpenIsTheTasksView() throws {
        let center = post(try noticeAnswer("day"))
        let failed = try #require(center.posted.first { $0.identifier == "task-fail" })
        let info = failed.content.userInfo
        let retry = NotificationPresenter.reaction(actionIdentifier: "retry", userInfo: info)
        #expect(retry == .send(
            MenuSend(method: "POST", path: "/api/tasks/fail/retry"),
            refusal: NotificationRefusal(taskId: "fail", title: "Task failed", subtitle: "Summarize the unread review comments", open: "agenda/task/fail")
        ))
        #expect(NotificationPresenter.reaction(actionIdentifier: "open", userInfo: info) == .open("agenda/task/fail"))
        #expect(NotificationPresenter.reaction(actionIdentifier: UNNotificationDefaultActionIdentifier, userInfo: info) == .open("agenda/task/fail"))
        #expect(NotificationPresenter.reaction(actionIdentifier: UNNotificationDismissActionIdentifier, userInfo: info) == nil)
    }

    @Test func aRefusalIsASecondNotificationWithTheServersSentence() {
        let center = FakeNotificationCenter()
        let presenter = NotificationPresenter(center: center)
        presenter.postRefusal(
            NotificationRefusal(taskId: "fail", title: "Task failed", subtitle: "Summarize", open: "agenda/task/fail"),
            sentence: "This task is already queued."
        )
        #expect(shown(center) == [Shown(id: "refused-fail", title: "Task failed", subtitle: "Summarize",
                                        body: "This task is already queued.", buttons: [], open: "agenda/task/fail")])
    }

    @Test func anUnsafeRequestOrUnknownViewIsNoButton() throws {
        var summary = try noticeAnswer("day")
        var notices = try #require(summary.notices?.value)
        notices.tasks[1].actions = [
            NoticeAction(id: "retry", title: "Retry", send: MenuSend(method: "DELETE", path: "/api/tasks/fail")),
            NoticeAction(id: "open", title: "Open", open: "https://example.com"),
        ]
        notices.tasks[1].open = "../../etc"
        summary.notices = Lenient(notices)
        let center = post(summary)
        let failed = try #require(center.posted.first { $0.identifier == "task-fail" })
        #expect(center.buttons(failed).isEmpty)
        #expect(failed.content.userInfo["open"] == nil)
        // A forged request in the user info is refused too.
        let forged = NotificationPresenter.reaction(actionIdentifier: "retry", userInfo: ["send.retry": #"{"method":"POST","path":"/api/pair"}"#])
        #expect(forged == .open(nil))
    }

    @Test func aReadOutcomeIsNotPostedButIsMarked() throws {
        let summary = try noticeAnswer("read")
        let read = try #require(summary.notices?.value?.tasks.filter(\.read).map(\.taskId))
        #expect(!read.isEmpty)
        let deriver = EventDeriver(mark: earlier)
        let ids = deriver.derive(summary).compactMap { event -> String? in
            if case .taskFinished(let task, _) = event { return task.taskId }
            return nil
        }
        #expect(Set(ids).isDisjoint(with: read))
        #expect(!ids.isEmpty)
        #expect(read.allSatisfy { id in deriver.mark.outcomes.contains { $0.hasPrefix(id + "@") } })
    }

    // MARK: Once per outcome

    @Test func aRestartWithTheStoredMarkPostsNothingAgain() throws {
        let summary = try noticeAnswer("day")
        var stored = earlier
        let first = EventDeriver(mark: earlier) { stored = $0 }
        #expect(first.derive(summary).count == 5)
        // A relaunch reads the stored mark; the server may answer the same items again.
        let relaunched = EventDeriver(mark: stored)
        let again = relaunched.derive(summary).filter { if case .taskFinished = $0 { true } else { false } }
        #expect(again.isEmpty)
    }

    @Test func theFirstRunAfterAnUpdateFrom032WithOnlyTheOldCursorPostsNoOldOutcome() throws {
        let summary = try noticeAnswer("day")
        // 0.32 stored only `cursor:<home>`, the last cursor it saw; `notified:<home>` is missing.
        var stored = NotificationMark(cursor: summary.cursor)
        let updated = EventDeriver(mark: stored) { stored = $0 }
        let events = updated.derive(summary).filter { if case .taskFinished = $0 { true } else { false } }
        #expect(events.isEmpty)
        #expect(stored.outcomes.isEmpty && stored.cursor == summary.cursor)
        // A task that finishes after that cursor is new and is posted.
        let later = FinishedTask(taskId: "new", title: "x", status: .completed, completedAt: date("2026-12-06T09:00:00Z"))
        var next = summary
        next.finished = [later] + (summary.finished ?? [])
        next.cursor = "2026-12-06T09:00:00.000Z"
        let fresh = updated.derive(next).compactMap { event -> String? in
            if case .taskFinished(let task, _) = event { return task.taskId }
            return nil
        }
        #expect(fresh == ["new"])
    }

    @Test func theSameOutcomeInTwoAnswersIsPostedOnce() throws {
        let summary = try noticeAnswer("day")
        // A reconnect that loses the cursor still has the outcomes.
        let deriver = EventDeriver(mark: earlier)
        #expect(deriver.derive(summary).count == 5)
        var replay = summary
        replay.cursor = "2026-12-05T09:00:00.000Z"
        #expect(deriver.derive(replay).isEmpty)
        #expect(deriver.derive(summary).isEmpty)
    }

    @Test func anAnswerBackInTimePostsNothingAndKeepsTheMark() throws {
        let summary = try noticeAnswer("day")
        let deriver = EventDeriver(mark: NotificationMark(cursor: "2026-12-05T12:00:00.000Z"))
        let tasks = deriver.derive(summary).filter { if case .taskFinished = $0 { true } else { false } }
        #expect(tasks.isEmpty)
        #expect(deriver.cursor == "2026-12-05T12:00:00.000Z")
    }

    @Test func aRetriedTaskThatFinishesAgainIsANewOutcome() throws {
        let deriver = EventDeriver(mark: NotificationMark(cursor: "2026-10-17T09:00:00.000Z"))
        let first = FinishedTask(taskId: "t1", title: "x", status: .failed, completedAt: date("2026-10-17T09:30:00Z"), error: "e")
        #expect(deriver.derive(summary(finished: [first], cursor: "2026-10-17T09:30:00.000Z")).count == 1)
        var second = first
        second.completedAt = date("2026-10-17T09:50:00Z")
        #expect(deriver.derive(summary(finished: [second], cursor: "2026-10-17T09:50:00.000Z")).count == 1)
    }

    @Test func theMarkKeepsTheNewestOutcomesOnly() {
        let old = (0..<NotificationMark.maxOutcomes).map { "old\($0)@1" }
        let deriver = EventDeriver(mark: NotificationMark(cursor: "2026-10-17T09:00:00.000Z", outcomes: old))
        let task = FinishedTask(taskId: "new", title: nil, status: .completed, completedAt: date("2026-10-17T09:30:00Z"))
        _ = deriver.derive(summary(finished: [task], cursor: "2026-10-17T09:30:00.000Z"))
        #expect(deriver.mark.outcomes.count == NotificationMark.maxOutcomes)
        #expect(deriver.mark.outcomes.last?.hasPrefix("new@") == true)
        #expect(deriver.mark.outcomes.first == "old1@1")
    }

    // MARK: Older servers

    @Test func aServerWithoutNoticesGetsTheOldWords() throws {
        let center = post(try noticeAnswer("day", dropping: "notices"))
        #expect(shown(center).map { [$0.title, $0.body] } == [
            ["Task failed", "Nightly report\ncommand exited with code 2"],
            ["Task failed", "Rotate the logs\ncommand exited with code 1"],
            ["Task failed", "Summarize the unread review comments\n429 Rate limit reached for requests per min"],
            ["Task completed", "Release notes draft for River Studio 2.4"],
            ["Clean window now", "Clean grid 14:00-17:00. Queued tasks can run."],
        ])
        let failed = try #require(center.posted.first { $0.identifier == "task-fail" })
        #expect(failed.content.categoryIdentifier == NotificationText.retryCategory)
        #expect(NotificationPresenter.reaction(actionIdentifier: "retry", userInfo: failed.content.userInfo) == .retry(taskId: "fail"))
        #expect(NotificationPresenter.reaction(actionIdentifier: UNNotificationDefaultActionIdentifier, userInfo: failed.content.userInfo) == .open(nil))
    }

    @Test func anUnreadableNoticeGetsTheOldWordsNeverAnEmptyOne() throws {
        let url = try #require(Bundle.module.url(forResource: "summary-notices-day", withExtension: "json", subdirectory: "Fixtures"))
        var object = try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
        var notices = try #require(object["notices"] as? [String: Any])
        var tasks = try #require(notices["tasks"] as? [[String: Any]])
        tasks[0]["title"] = 7 // "done": unreadable
        tasks[1]["title"] = "" // "fail": empty
        notices["tasks"] = tasks
        object["notices"] = notices
        let decoded = try Wire.decoder().decode(Summary.self, from: JSONSerialization.data(withJSONObject: object))
        let center = post(decoded)
        let done = try #require(center.posted.first { $0.identifier == "task-done" })
        #expect(done.content.title == "Task completed" && done.content.body == "Release notes draft for River Studio 2.4")
        let failed = try #require(center.posted.first { $0.identifier == "task-fail" })
        #expect(failed.content.title == "Task failed" && !failed.content.body.isEmpty)
        #expect(center.posted.allSatisfy { !$0.content.title.isEmpty })
        // A notices field that is not an object leaves every item to the old words.
        object["notices"] = "broken"
        let broken = try Wire.decoder().decode(Summary.self, from: JSONSerialization.data(withJSONObject: object))
        #expect(broken.notices?.value == nil)
        #expect(post(broken).posted.count == 5)
    }
}
