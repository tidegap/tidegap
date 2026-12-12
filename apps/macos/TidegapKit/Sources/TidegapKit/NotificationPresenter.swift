import Foundation
import UserNotifications

/// The notification centre, behind a protocol so tests never post a real notification.
public protocol NotificationCenterClient: AnyObject {
    func post(_ request: UNNotificationRequest)
    func setCategories(_ categories: Set<UNNotificationCategory>)
    /// Removes the pending requests whose identifier `match` accepts.
    func removePending(where match: @escaping @Sendable (String) -> Bool)
}

/// What a click on a notification, or on one of its buttons, asks the app to do.
public enum NotificationReaction: Equatable, Sendable {
    /// Show the window, on this page view when one is set.
    case open(String?)
    /// Send the server's one request; a refusal comes back as a second notification.
    case send(MenuSend, refusal: NotificationRefusal)
    /// Retry the 0.32 way: `POST /api/tasks/<id>/retry`; a refusal opens the window.
    case retry(taskId: String)
}

/// The words of the notification a refused button answers with: the first one's, with the server's sentence as the body.
public struct NotificationRefusal: Equatable, Sendable {
    public var taskId: String
    public var title: String
    public var subtitle: String
    public var open: String?

    public init(taskId: String, title: String, subtitle: String, open: String?) {
        self.taskId = taskId
        self.title = title
        self.subtitle = subtitle
        self.open = open
    }
}

/// Posts the events as macOS notifications (R11, KTD8, U38). The words, the
/// buttons and the page view a click shows are the server's (`notices` of the
/// summary); without them (a 0.32.0 server, an unreadable item) the app's
/// own words of `NotificationText`. Untrusted text goes only into the
/// plain-text fields; the system cuts what is long.
public final class NotificationPresenter: NotificationChannel {
    public static let cleanPrefix = "clean-"
    static let taskIdKey = "task_id"
    static let openKey = "open"
    static let titleKey = "title"
    static let subtitleKey = "subtitle"

    private let center: NotificationCenterClient
    private let calendar: Calendar
    private var categories: Set<UNNotificationCategory> = []

    public init(center: NotificationCenterClient, calendar: Calendar = .current) {
        self.center = center
        self.calendar = calendar
        // The 0.32 Retry, and the server's two button sets, ready before the first notification.
        let legacy = UNNotificationAction(identifier: NotificationText.retryAction, title: "Retry", options: [])
        categories = [UNNotificationCategory(identifier: NotificationText.retryCategory, actions: [legacy], intentIdentifiers: [], options: [])]
        for preset in [[NoticeAction(id: "retry", title: "Retry", send: MenuSend(path: "/api/tasks/x/retry")), NoticeAction(id: "open", title: "Open", open: "agenda")],
                       [NoticeAction(id: "open", title: "Open", open: "agenda")]] {
            categories.insert(Self.category(preset))
        }
        center.setCategories(categories)
    }

    public func deliver(_ event: ClientEvent) {
        switch event {
        case .taskFinished(let task, let notice):
            center.post(UNNotificationRequest(identifier: "task-\(task.taskId)", content: content(task, notice), trigger: nil))
        case .cleanWindow(let window, let notice):
            // One pending request: a new window replaces the old one.
            let id = Self.cleanPrefix + Wire.formatDate(window.start)
            center.removePending { $0.hasPrefix(Self.cleanPrefix) && $0 != id }
            let content = UNMutableNotificationContent()
            if let notice, !notice.title.isEmpty {
                content.title = notice.title
                content.body = notice.body
            } else if let text = NotificationText.content(for: event, timeZone: calendar.timeZone) {
                content.title = text.title
                content.body = text.body
            }
            content.sound = .default
            let parts = calendar.dateComponents([.year, .month, .day, .hour, .minute, .second], from: window.start)
            center.post(UNNotificationRequest(identifier: id, content: content, trigger: UNCalendarNotificationTrigger(dateMatching: parts, repeats: false)))
        case .cleanWindowCleared:
            center.removePending { $0.hasPrefix(Self.cleanPrefix) }
        }
    }

    /// The second notification of a refused button: the server's sentence under the first one's words.
    public func postRefusal(_ refusal: NotificationRefusal, sentence: String) {
        let content = UNMutableNotificationContent()
        content.title = refusal.title
        content.subtitle = refusal.subtitle
        content.body = sentence
        content.sound = .default
        content.userInfo = refusal.open.map { [Self.openKey: $0, Self.taskIdKey: refusal.taskId] } ?? [Self.taskIdKey: refusal.taskId]
        center.post(UNNotificationRequest(identifier: "refused-\(refusal.taskId)", content: content, trigger: nil))
    }

    /// What a click asks for. Nil for a dismissal.
    public static func reaction(actionIdentifier: String, userInfo: [AnyHashable: Any]) -> NotificationReaction? {
        let open = (userInfo[openKey] as? String).flatMap(MenuModel.pageView)
        if actionIdentifier == UNNotificationDismissActionIdentifier { return nil }
        if actionIdentifier == UNNotificationDefaultActionIdentifier { return .open(open) }
        if let json = userInfo[sendInfoKey(actionIdentifier)] as? String,
           let send = try? JSONDecoder().decode(MenuSend.self, from: Data(json.utf8)), send.isSafe {
            let refusal = NotificationRefusal(
                taskId: userInfo[taskIdKey] as? String ?? "",
                title: userInfo[titleKey] as? String ?? "",
                subtitle: userInfo[subtitleKey] as? String ?? "",
                open: open
            )
            return .send(send, refusal: refusal)
        }
        if let route = (userInfo[openInfoKey(actionIdentifier)] as? String).flatMap(MenuModel.pageView) { return .open(route) }
        if actionIdentifier == NotificationText.retryAction, let taskId = userInfo[taskIdKey] as? String { return .retry(taskId: taskId) }
        return .open(open)
    }

    // MARK: Content

    static func sendInfoKey(_ action: String) -> String { "send." + action }
    static func openInfoKey(_ action: String) -> String { "open." + action }

    /// The server's buttons this app can do safely: a safe request, or a page view it knows.
    static func usable(_ actions: [NoticeAction]) -> [NoticeAction] {
        actions.filter { action in
            guard !action.id.isEmpty, !action.title.isEmpty else { return false }
            if let send = action.send { return send.isSafe }
            return action.open.flatMap(MenuModel.pageView) != nil
        }
    }

    static func categoryId(_ actions: [NoticeAction]) -> String {
        "notice:" + actions.map { "\($0.id)=\($0.title)" }.joined(separator: "|")
    }

    static func category(_ actions: [NoticeAction]) -> UNNotificationCategory {
        let buttons = actions.map { action in
            // Open brings the window up; a request runs in the background.
            UNNotificationAction(identifier: action.id, title: action.title, options: action.send == nil ? [.foreground] : [])
        }
        return UNNotificationCategory(identifier: categoryId(actions), actions: buttons, intentIdentifiers: [], options: [])
    }

    private func content(_ task: FinishedTask, _ notice: TaskNotice?) -> UNMutableNotificationContent {
        let content = UNMutableNotificationContent()
        content.sound = .default
        guard let notice, !notice.title.isEmpty else {
            // A 0.32.0 server, or an item this app cannot read: the old words, the old Retry.
            let event = ClientEvent.taskFinished(task)
            let text = NotificationText.content(for: event, timeZone: calendar.timeZone) ?? (task.status == .failed ? "Task failed" : "Task completed", task.taskId)
            content.title = text.title
            content.body = text.body
            if let category = NotificationText.category(for: event) { content.categoryIdentifier = category }
            content.userInfo = [Self.taskIdKey: task.taskId]
            return content
        }
        content.title = notice.title
        content.subtitle = notice.subtitle
        content.body = notice.body ?? ""
        var info: [String: String] = [Self.taskIdKey: task.taskId, Self.titleKey: notice.title, Self.subtitleKey: notice.subtitle]
        if let open = notice.open.flatMap(MenuModel.pageView) { info[Self.openKey] = open }
        let actions = Self.usable(notice.actions)
        for action in actions {
            if let send = action.send, let json = try? JSONEncoder().encode(send) { info[Self.sendInfoKey(action.id)] = String(decoding: json, as: UTF8.self) }
            if let open = action.open { info[Self.openInfoKey(action.id)] = open }
        }
        if !actions.isEmpty {
            let category = Self.category(actions)
            if !categories.contains(where: { $0.identifier == category.identifier }) {
                categories.insert(category)
                center.setCategories(categories)
            }
            content.categoryIdentifier = category.identifier
        }
        content.userInfo = info
        return content
    }
}
