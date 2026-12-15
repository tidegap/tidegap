import AppKit
import Foundation

/// The theme chosen in Tidegap (Settings › General), as the server stores it.
public enum ThemeChoice: String, Codable, Equatable, Sendable, CaseIterable {
    case system, light, dark
}

/// Light or dark, as the window and the page are painted.
public enum Appearance: String, Equatable, Sendable {
    case light, dark

    public var name: NSAppearance.Name { self == .dark ? .darkAqua : .aqua }

    /// How an `NSAppearance` paints: dark for any dark variant.
    public init(_ appearance: NSAppearance) {
        self = appearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua ? .dark : .light
    }
}

/// `GET /api/settings/appearance`; the window reads only the stored theme.
public struct AppearanceAnswer: Decodable, Equatable, Sendable {
    public let theme: ThemeChoice

    public init(theme: ThemeChoice) { self.theme = theme }
}

/// What the window paints before and after the page loads (R19). The server's
/// stored theme is the one source of truth; the app keeps the last value it
/// heard (`ThemeMark`) so the next start paints it from the first frame and
/// loads the page at once; the first answer or event corrects it. Only the
/// very first start (nothing kept) holds the page back, for at most
/// `firstStartWait`. "System" leaves the window to the Mac.
public struct WindowTheme: Equatable, Sendable {
    /// How long the very first start holds the page for the server's theme:
    /// the local answer takes a few milliseconds, so this bounds a slow start.
    public static let firstStartWait: Duration = .milliseconds(300)

    /// The theme painted now: the last answer or event, else the kept value.
    public private(set) var choice: ThemeChoice
    /// Nothing was kept and nothing was heard yet: the page waits (at most `firstStartWait`).
    public private(set) var waiting: Bool

    public init(kept: ThemeChoice?) {
        choice = kept ?? .system
        waiting = kept == nil
    }

    /// The appearance the window is given; nil follows the Mac.
    public var windowAppearance: Appearance? {
        switch choice {
        case .system: return nil
        case .light: return .light
        case .dark: return .dark
        }
    }

    /// `windowAppearance` as AppKit takes it.
    public var nsAppearance: NSAppearance? { windowAppearance.map { NSAppearance(named: $0.name)! } }

    /// How the window, its state views and the page are painted on a Mac that is `mac`.
    public func painted(on mac: Appearance) -> Appearance { windowAppearance ?? mac }

    /// What the page in the window gets before its first paint. The new page
    /// is served with `data-theme` set to the stored theme (by the server, so
    /// it is the answer's value); both pages get `prefers-color-scheme` from
    /// the web view, which paints as the window does.
    public func page(_ served: ServedPage, on mac: Appearance) -> PageTheme {
        PageTheme(dataTheme: served == .next ? choice : nil, colorScheme: painted(on: mac), background: PageBackground.hex(served, painted(on: mac)))
    }

    /// The page may load: a theme was kept, heard, or the first start's wait ran out.
    public var mayLoad: Bool { !waiting }

    /// The first start's wait ran out: the page loads with what is painted.
    public mutating func stopWaiting() { waiting = false }

    /// The server's answer to the read. A server without the route (0.32.0)
    /// follows the Mac; a refusal or an unreadable answer keeps what is
    /// painted, so the page never waits on it. Returns the theme to keep for
    /// the next start, nil when there is none to keep.
    public mutating func answered(_ result: APIResult<AppearanceAnswer?>) -> ThemeChoice? {
        waiting = false
        switch result {
        case .ok(let answer):
            choice = answer?.theme ?? .system
            return choice
        case .offline, .unpaired, .error: return nil
        }
    }

    /// An `appearance` event: the stored theme changed on the page, in another
    /// window, by the CLI or in the config file. Returns the theme to keep.
    public mutating func event(_ theme: ThemeChoice) -> ThemeChoice {
        waiting = false
        choice = theme
        return theme
    }
}

/// Reads the stored theme once per server (port and token) and holds the
/// very first start's page for at most `WindowTheme.firstStartWait`. With a
/// kept theme the page loads at once and the answer only repaints. The latest
/// read wins: an older answer that arrives late is dropped.
@MainActor
public final class ThemeReader {
    public private(set) var theme: WindowTheme
    private let mark: ThemeMark
    private let wait: Duration
    private let sleep: @MainActor (Duration) async -> Void
    private let onChange: (WindowTheme) -> Void
    /// The server whose read answered, and the one being read.
    private var heard: String?
    private var asked: String?
    private var reads = 0
    private var waitStarted = false

    /// `onChange` gets every new theme, and the end of the first start's wait.
    public init(
        mark: ThemeMark, wait: Duration = WindowTheme.firstStartWait,
        sleep: @escaping @MainActor (Duration) async -> Void = { try? await Task.sleep(for: $0) },
        onChange: @escaping (WindowTheme) -> Void
    ) {
        self.mark = mark
        self.wait = wait
        self.sleep = sleep
        self.onChange = onChange
        theme = WindowTheme(kept: mark.kept)
    }

    /// Reads the theme of `server` unless it answered or is being read; `again` reads anyway (the stream came back).
    public func ask(server: String, again: Bool = false, read: @escaping @MainActor () async -> APIResult<AppearanceAnswer?>) {
        guard again || (heard != server && asked != server) else { return }
        asked = server
        reads += 1
        let current = reads
        if theme.waiting && !waitStarted {
            waitStarted = true
            Task { [weak self, wait, sleep] in
                await sleep(wait)
                guard let self, self.theme.waiting else { return }
                self.theme.stopWaiting()
                self.onChange(self.theme)
            }
        }
        Task { [weak self] in
            let result = await read()
            guard let self, self.reads == current else { return }
            self.asked = nil
            self.heard = server
            self.mark.keep(self.theme.answered(result))
            self.onChange(self.theme)
        }
    }

    /// An `appearance` event from the stream.
    public func event(_ choice: ThemeChoice) {
        mark.keep(theme.event(choice))
        onChange(theme)
    }
}

/// What the page in the window gets before its first paint.
public struct PageTheme: Equatable, Sendable {
    /// The new page's `data-theme` (set by the server); nil for the released page, which has none.
    public let dataTheme: ThemeChoice?
    /// `prefers-color-scheme` in the web view.
    public let colorScheme: Appearance
    /// The page's `--bg`, also the web view's own background under it.
    public let background: String
}

/// The page's background token (`--bg` in the page's `tokens.css`) per page
/// and appearance. A copy of the token files' values: `ThemeTests` reads both
/// files and keeps the two equal.
public enum PageBackground {
    public static func hex(_ page: ServedPage, _ appearance: Appearance) -> String {
        switch (page, appearance) {
        case (.classic, .light): return "#f6f6f2"
        case (.classic, .dark): return "#101412"
        case (.next, .light): return "#f6f6f3"
        case (.next, .dark): return "#141416"
        }
    }

    /// The web view's background under the page: resolves light or dark with
    /// whatever appearance draws it, so "System" follows the Mac by itself.
    public static func color(_ page: ServedPage) -> NSColor {
        NSColor(name: nil) { appearance in
            rgb(hex(page, Appearance(appearance)))
        }
    }

    static func rgb(_ hex: String) -> NSColor {
        let value = UInt32(hex.dropFirst(), radix: 16) ?? 0
        return NSColor(
            srgbRed: CGFloat((value >> 16) & 0xff) / 255, green: CGFloat((value >> 8) & 0xff) / 255,
            blue: CGFloat(value & 0xff) / 255, alpha: 1
        )
    }
}

/// The last theme the app heard, kept for the next start: `UserDefaults`
/// key `theme:<Tidegap home path>`, beside the first-run mark. Every heard
/// theme is kept, System included, so no key means the very first start.
public struct ThemeMark {
    private let defaults: UserDefaults
    private let key: String

    public init(defaults: UserDefaults, tidegapHome: URL) {
        self.defaults = defaults
        key = "theme:" + tidegapHome.path
    }

    public var kept: ThemeChoice? { defaults.string(forKey: key).flatMap(ThemeChoice.init(rawValue:)) }

    /// Keeps a theme `WindowTheme` returned; nil keeps what is kept.
    public func keep(_ theme: ThemeChoice?) {
        guard let theme, theme != kept else { return }
        defaults.set(theme.rawValue, forKey: key)
    }
}
