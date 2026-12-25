import Foundation

/// The sheets the page window owes the person. A window shows one sheet at a time, so a
/// sheet asked for while another is on waits here, and shows when that one ends: never dropped.
/// A sheet already waiting is not queued twice.
public struct SheetQueue<Sheet: Equatable>: Equatable {
    public private(set) var waiting: [Sheet] = []

    public init() {}

    /// The sheet to show now, or nil when it waits for the one on the window.
    public mutating func ask(_ sheet: Sheet, windowHasSheet: Bool) -> Sheet? {
        if !windowHasSheet && waiting.isEmpty { return sheet }
        if !waiting.contains(sheet) { waiting.append(sheet) }
        return windowHasSheet ? nil : waiting.removeFirst()
    }

    /// After a sheet ended: the next one to show, or nil.
    public mutating func next(windowHasSheet: Bool) -> Sheet? {
        guard !windowHasSheet, !waiting.isEmpty else { return nil }
        return waiting.removeFirst()
    }
}

/// The page view the window should show next ("Integrations…", a notification's task).
/// A request waits until the page applied it: a reopen of the app or a click on the menu bar
/// item keeps it. Only "Open Tidegap" and a lost connection clear it, and an applied id clears
/// only its own request, so a newer one keeps waiting.
public struct ViewRequestSlot<View: Equatable>: Equatable {
    public struct Request: Equatable {
        public let view: View
        public let id: Int
    }

    public private(set) var request: Request?
    private var count = 0

    public init() {}

    public mutating func ask(_ view: View) {
        count += 1
        request = Request(view: view, id: count)
    }

    public mutating func applied(_ id: Int) {
        if request?.id == id { request = nil }
    }

    public mutating func clear() {
        request = nil
    }
}
