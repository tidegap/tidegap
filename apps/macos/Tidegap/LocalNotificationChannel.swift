import Foundation
import OSLog
import TidegapKit
import UserNotifications

/// macOS notifications for Kit events (R11, KTD8, U38). `NotificationPresenter`
/// builds every request; this class owns the system centre and its clicks.
final class LocalNotificationChannel: NSObject, NotificationChannel, UNUserNotificationCenterDelegate {
    private let center = UNUserNotificationCenter.current()
    private let log = Logger(subsystem: "com.tidegap.mac", category: "notifications")
    private lazy var presenter = NotificationPresenter(center: SystemNotificationCenter(center: center, log: log))
    /// Called when the user clicks a notification or its Open: the page view to show, or nil for the window as it is.
    var onOpen: ((String?) -> Void)?
    /// Called with the server's request of a button and the words of the notification a refusal posts.
    var onSend: ((MenuSend, NotificationRefusal) -> Void)?
    /// Called with the task id when the user picks the 0.32 Retry on a failed-task notification.
    var onRetry: ((String) -> Void)?

    override init() {
        super.init()
        center.delegate = self
        _ = presenter
    }

    /// Asked once per launch, on the first connect, as 0.32 does.
    func requestAuthorization() {
        center.requestAuthorization(options: [.alert, .sound]) { [log] granted, error in
            if let error {
                log.error("notification authorization failed: \(error.localizedDescription, privacy: .public)")
            } else if !granted {
                log.notice("notifications not allowed; the menu bar keeps working")
            }
        }
    }

    func deliver(_ event: ClientEvent) {
        presenter.deliver(event)
    }

    /// A refused button: a second notification with the server's sentence.
    func refused(_ refusal: NotificationRefusal, sentence: String) {
        presenter.postRefusal(refusal, sentence: sentence)
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter, willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        completionHandler([.banner, .sound])
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        let reaction = NotificationPresenter.reaction(
            actionIdentifier: response.actionIdentifier,
            userInfo: response.notification.request.content.userInfo
        )
        DispatchQueue.main.async {
            switch reaction {
            case .open(let view): self.onOpen?(view)
            case .send(let send, let refusal): self.onSend?(send, refusal)
            case .retry(let taskId): self.onRetry?(taskId)
            case nil: break
            }
        }
        completionHandler()
    }
}

/// The system centre behind `NotificationCenterClient`; errors only go to the log.
private final class SystemNotificationCenter: NotificationCenterClient {
    private let center: UNUserNotificationCenter
    private let log: Logger

    init(center: UNUserNotificationCenter, log: Logger) {
        self.center = center
        self.log = log
    }

    func post(_ request: UNNotificationRequest) {
        center.add(request) { [log] error in
            if let error { log.error("notification failed: \(error.localizedDescription, privacy: .public)") }
        }
    }

    func setCategories(_ categories: Set<UNNotificationCategory>) {
        center.setNotificationCategories(categories)
    }

    func removePending(where match: @escaping @Sendable (String) -> Bool) {
        center.getPendingNotificationRequests { [center] requests in
            center.removePendingNotificationRequests(withIdentifiers: requests.map(\.identifier).filter(match))
        }
    }
}
