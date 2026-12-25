import Foundation

/// Release versions (`0.34.1`, `0.35.0-rc.1`) and the words of the app's update hint.
public enum AppVersion {
    /// The app is built from a checkout; this is its one update path.
    public static let updateCommand = "git pull && apps/macos/scripts/install.sh"

    /// True when `version` is a later release than `other`: numeric parts compared
    /// (`0.34.10` after `0.34.9`), a prerelease (`0.20.0-rc.1`) before its release.
    /// A text that is no version, or nil, is never newer and nothing is newer than it.
    public static func isNewer(_ version: String?, than other: String?) -> Bool {
        guard let a = version.flatMap(parse), let b = other.flatMap(parse) else { return false }
        for index in 0..<max(a.parts.count, b.parts.count) {
            let (x, y) = (a.parts[safe: index] ?? 0, b.parts[safe: index] ?? 0)
            if x != y { return x > y }
        }
        guard let aPre = a.pre else { return b.pre != nil }
        guard let bPre = b.pre else { return false }
        return aPre.compare(bPre, options: .numeric) == .orderedDescending
    }

    /// The alert of "Update the app…" (a server without `POST /api/update` for the app): the two
    /// versions, then the folder to run the copied command in, since its path is relative to it.
    public static func updateAlert(app: String, cli: String) -> (title: String, body: String) {
        (
            "Update the app",
            "This app is Tidegap \(app), and the tidegap CLI is \(cli). "
                + "This tidegap ui cannot update the app. If you built the app from the Tidegap repository, "
                + "run this command in the root folder of your checkout: \(updateCommand)"
        )
    }

    /// `1.2.3` or `1.2.3-pre`: digits between dots, an optional non-empty suffix after the first `-`.
    static func parse(_ text: String) -> (parts: [Int], pre: String?)? {
        let dash = text.firstIndex(of: "-")
        let core = text[..<(dash ?? text.endIndex)]
        let pre = dash.map { String(text[text.index(after: $0)...]) }
        if pre == "" { return nil }
        var parts: [Int] = []
        for part in core.split(separator: ".", omittingEmptySubsequences: false) {
            guard !part.isEmpty, part.allSatisfy(\.isASCIIDigit), let number = Int(part) else { return nil }
            parts.append(number)
        }
        return parts.isEmpty ? nil : (parts, pre)
    }
}

private extension Array {
    subscript(safe index: Int) -> Element? { indices.contains(index) ? self[index] : nil }
}

private extension Character {
    var isASCIIDigit: Bool { isASCII && isNumber }
}
