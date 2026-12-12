import Foundation

/// Where the status menu's content comes from for one connection: the server's
/// `GET /api/view/menu`, or the 0.32 Jobs submenu built from `GET /api/jobs`.
///
/// A 404 means the server has no menu view: the old submenu for the rest of the
/// connection. An answer the app cannot read shows the old submenu too, but the
/// next menu open asks again and the next readable answer brings the view back.
public struct MenuSource: Equatable, Sendable {
    /// The last readable answer; nil before the first one and after an unreadable one.
    public private(set) var answer: MenuAnswer?
    /// False after a 404, until the connection drops.
    public private(set) var hasView = true
    /// True after an unreadable answer, until the next readable one.
    public private(set) var unreadable = false

    public init() {}

    /// Ask `GET /api/view/menu` on a menu open: the summary names `menu_bar` and the server did not answer 404.
    public func asksMenu(menuBar: Bool) -> Bool { menuBar && hasView }

    /// Poll `GET /api/jobs` with the summary for the old Jobs submenu.
    public func pollsJobs(menuBar: Bool) -> Bool { !asksMenu(menuBar: menuBar) || unreadable }

    /// Takes the result of one `GET /api/view/menu`.
    public mutating func apply(_ result: APIResult<MenuAnswer?>) {
        switch result {
        case .ok(let fresh?):
            answer = fresh
            unreadable = false
        case .ok(nil):
            hasView = false
            answer = nil
        case .error:
            unreadable = true
            answer = nil
        case .offline, .unpaired:
            break
        }
    }
}
