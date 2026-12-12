import Foundation

/// Downloads from the page in the Mac window (U45, R21, KTD13). The web view
/// hands a download to `WKDownloadDelegate`; the app asks with a save panel
/// and runs the WebKit calls, and every decision is here: which download is
/// taken, the file name, where the bytes go and the sentence of a failure.
///
/// The bytes stream to a hidden part file in the chosen folder (WebKit writes
/// them, never into memory), and only a complete file is moved to its final
/// name, which is always a free one: a file that exists is never replaced. A
/// failure or a cancel removes the part file. Nothing here opens, runs or
/// changes the attributes of a saved file.
public enum Downloads {
    /// The user agent mark of a Mac window that saves downloads; with it the
    /// server allows Save in the window (`MAC_DOWNLOADS_MARK` in
    /// `packages/cli/src/ui/views/actions.ts`). WebKit appends it to its own
    /// user agent (`applicationNameForUserAgent`).
    public static func userAgentMark(version: String?) -> String {
        let kept = (version ?? "").unicodeScalars.filter { allowedInVersion.contains($0) }
        return "TidegapMac/\(kept.isEmpty ? "0" : String(String.UnicodeScalarView(kept))) (downloads)"
    }

    private static let allowedInVersion = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.+-_")

    /// The origin of the frame a download starts from (`WKSecurityOrigin`).
    public struct Origin: Equatable, Sendable {
        public let scheme: String
        public let host: String
        public let port: Int

        public init(scheme: String, host: String, port: Int) {
            self.scheme = scheme
            self.host = host
            self.port = port
        }

        /// The origin of a navigation action's `sourceFrame`, read without trusting
        /// its non-optional Swift type: WebKit can hand a nil frame at run time.
        /// Nil when there is no frame or no readable origin.
        public init?(sourceFrameOf action: NSObject) {
            guard action.responds(to: NSSelectorFromString("sourceFrame")),
                  let frame = action.value(forKey: "sourceFrame") as? NSObject,
                  frame.responds(to: NSSelectorFromString("securityOrigin")),
                  let origin = frame.value(forKey: "securityOrigin") as? NSObject,
                  let scheme = origin.value(forKey: "protocol") as? String,
                  let host = origin.value(forKey: "host") as? String,
                  let port = origin.value(forKey: "port") as? Int else { return nil }
            self.init(scheme: scheme, host: host, port: port)
        }
    }

    /// True for a download the window takes: started by a frame of the app's
    /// own page and coming from it, `http://127.0.0.1:<port>/…` or a `blob:`
    /// address of that origin (the page hands a file it read with its token
    /// as a `blob:`). Anything else, `data:` included, is refused.
    public static func accepts(_ url: URL?, from source: Origin?, server: URL?) -> Bool {
        guard let source, isServer(source, server: server) else { return false }
        return comesFromServer(url, server: server)
    }

    /// True for a redirect the download follows: only to the app's own page.
    /// The server never redirects a download, so in practice none is followed.
    public static func followsRedirect(to url: URL?, server: URL?) -> Bool {
        guard let url, let origin = origin(of: url) else { return false }
        return isServer(origin, server: server)
    }

    /// True for an answer whose address is the app's own page (a direct link
    /// or a `blob:` of it). The check runs again on the answer, after WebKit
    /// followed or refused any redirect.
    public static func comesFromServer(_ url: URL?, server: URL?) -> Bool {
        guard let url else { return false }
        if url.scheme?.lowercased() == "blob" {
            // `blob:http://127.0.0.1:47821/<uuid>`: the origin is the inner address.
            let inner = String(url.absoluteString.dropFirst("blob:".count))
            guard let innerURL = URL(string: inner), let origin = origin(of: innerURL) else { return false }
            return isServer(origin, server: server)
        }
        guard let origin = origin(of: url) else { return false }
        return isServer(origin, server: server)
    }

    private static func origin(of url: URL) -> Origin? {
        guard let scheme = url.scheme?.lowercased(), scheme == "http", let host = url.host, let port = url.port else { return nil }
        // An address with a user part names another place than its host reads.
        guard url.user == nil, url.password == nil else { return nil }
        return Origin(scheme: scheme, host: host, port: port)
    }

    private static func isServer(_ origin: Origin, server: URL?) -> Bool {
        guard let server, let host = server.host, let port = server.port else { return false }
        return origin.scheme.lowercased() == "http" && origin.host == host && origin.port == port
    }

    // MARK: The file name

    /// The longest name in UTF-8 bytes; APFS allows 255, the free name adds ` 9999`.
    public static let maxNameBytes = 200
    /// The name used when nothing of the server's name is left.
    public static let fallbackName = "download"

    /// The name a download is saved under, from the server's name, which is
    /// not trusted: only its last part, without control, format (bidi,
    /// zero-width) or line characters, without `/`, `\` or `:`, without a
    /// leading `.`, `~` or space, without `..`, at most `maxNameBytes` bytes
    /// with its extension kept.
    public static func safeName(_ raw: String?) -> String {
        var text = (raw ?? "").precomposedStringWithCanonicalMapping
        text = String(String.UnicodeScalarView(text.unicodeScalars.filter { !isDropped($0) }))
        // A path part never survives: a separator, or a look-alike of one, ends a part; the last part is the name.
        text = text.split(whereSeparator: { separators.contains($0) }).last.map(String.init) ?? ""
        while text.contains("..") { text = text.replacingOccurrences(of: "..", with: ".") }
        text = trimmed(bounded(trimmed(text)))
        return text.isEmpty ? fallbackName : text
    }

    /// `/`, `\` and `:`, and the characters drawn like them (fraction, division and
    /// fullwidth slashes, set minus, ratio and their kin), so a name never looks like a path.
    private static let separators: Set<Character> = [
        "/", "\\", ":",
        "\u{2044}", "\u{2215}", "\u{2571}", "\u{29F8}", "\u{FF0F}", "\u{1735}",
        "\u{2216}", "\u{29F5}", "\u{29F9}", "\u{FE68}", "\u{FF3C}", "\u{2572}",
        "\u{2236}", "\u{A789}", "\u{FE13}", "\u{FE55}", "\u{FF1A}",
    ]

    private static func isDropped(_ scalar: Unicode.Scalar) -> Bool {
        switch scalar.properties.generalCategory {
        case .control, .format, .lineSeparator, .paragraphSeparator, .surrogate, .privateUse, .unassigned:
            return true
        default:
            return false
        }
    }

    /// Cuts a name to `maxNameBytes` on a character boundary, keeping a short extension.
    private static func bounded(_ name: String) -> String {
        guard name.utf8.count > maxNameBytes else { return name }
        let ext = (name as NSString).pathExtension
        let keep = !ext.isEmpty && ext.utf8.count <= 16 ? "." + ext : ""
        var stem = keep.isEmpty ? name : String(name.dropLast(keep.count))
        while stem.utf8.count + keep.utf8.count > maxNameBytes { stem.removeLast() }
        return trimmed(stem) + keep
    }

    /// Without a leading `.`, `~` or space (a hidden or home-relative name) and a trailing `.` or space.
    private static func trimmed(_ name: String) -> String {
        let leading = CharacterSet(charactersIn: ".~").union(.whitespaces)
        let trailing = CharacterSet(charactersIn: ".").union(.whitespaces)
        var text = Substring(name)
        while let first = text.unicodeScalars.first, leading.contains(first) { text = text.dropFirst() }
        while let last = text.unicodeScalars.last, trailing.contains(last) { text = text.dropLast() }
        return String(text)
    }

    /// The highest number a taken name gets before the save fails.
    public static let maxNumber = 9999

    /// The first free name in `folder`: `name.ext`, then `name 2.ext`,
    /// `name 3.ext` … Nil when all up to `maxNumber` are taken.
    public static func freeURL(for name: String, in folder: URL, exists: (URL) -> Bool) -> URL? {
        let first = folder.appendingPathComponent(name, isDirectory: false)
        if !exists(first) { return first }
        let ext = (name as NSString).pathExtension
        let stem = ext.isEmpty ? name : (name as NSString).deletingPathExtension
        for number in 2...maxNumber {
            let candidate = folder.appendingPathComponent(ext.isEmpty ? "\(stem) \(number)" : "\(stem) \(number).\(ext)", isDirectory: false)
            if !exists(candidate) { return candidate }
        }
        return nil
    }

    /// The hidden file WebKit streams the bytes into, in the chosen folder,
    /// so a download that stops leaves no half file under the final name.
    public static func partURL(in folder: URL, id: UUID = UUID()) -> URL {
        folder.appendingPathComponent(".tidegap-\(id.uuidString).download", isDirectory: false)
    }

    // MARK: Outcomes

    /// Checks the answer before any byte is written: an address of another
    /// origin is refused, an error answer fails with its status. Nil: go on.
    public static func check(response: URLResponse, server: URL?) -> DownloadOutcome? {
        guard comesFromServer(response.url, server: server) else { return .refused }
        if let http = response as? HTTPURLResponse, http.statusCode >= 400 { return .pageAnswered(http.statusCode) }
        return nil
    }

    /// The bytes are all in `part`: moves them to the first free name for
    /// `wanted` in its folder. A name taken in the meantime gets the next
    /// number; a failed move removes the part file. `replacing`: the user
    /// picked an existing file and confirmed the save panel's own Replace, so
    /// the part takes its place; without that confirmation nothing is replaced.
    public static func finish(part: URL, wanted: URL, replacing: Bool = false, files: DownloadFiles) -> DownloadOutcome {
        let folder = wanted.deletingLastPathComponent()
        if replacing {
            do {
                try files.replace(wanted, with: part)
                return .saved(wanted)
            } catch {
                try? files.remove(part)
                return .writeFailed(folder: folder.lastPathComponent, reason: writeReason(error))
            }
        }
        let name = safeName(wanted.lastPathComponent)
        var lastError: Error?
        for _ in 0..<3 {
            guard let target = freeURL(for: name, in: folder, exists: files.exists) else {
                lastError = nil
                break
            }
            do {
                try files.move(part, to: target)
                return .saved(target)
            } catch {
                lastError = error
                // The name was taken between the check and the move: the next free one.
                if files.exists(target) { continue }
                break
            }
        }
        try? files.remove(part)
        return .writeFailed(folder: folder.lastPathComponent, reason: lastError.map(writeReason) ?? .tooManyNames)
    }

    /// The download stopped before its bytes were complete: removes the part
    /// file and says why.
    public static func abandon(part: URL?, error: Error, files: DownloadFiles) -> DownloadOutcome {
        if let part { try? files.remove(part) }
        let ns = error as NSError
        if ns.domain == NSURLErrorDomain {
            if ns.code == NSURLErrorCancelled { return .cancelled }
            if APIClient.offlineCodes.contains(URLError.Code(rawValue: ns.code)) { return .wentAway }
        }
        let folder = part?.deletingLastPathComponent().lastPathComponent ?? ""
        switch writeReason(error) {
        case .other: return .failed
        case let reason: return .writeFailed(folder: folder, reason: reason)
        }
    }

    static func writeReason(_ error: Error) -> DownloadOutcome.WriteReason {
        let ns = error as NSError
        if ns.domain == NSCocoaErrorDomain {
            switch ns.code {
            case CocoaError.fileWriteNoPermission.rawValue: return .noPermission
            case CocoaError.fileWriteOutOfSpace.rawValue: return .diskFull
            case CocoaError.fileWriteVolumeReadOnly.rawValue: return .readOnly
            default: break
            }
            if let underlying = ns.userInfo[NSUnderlyingErrorKey] as? Error { return writeReason(underlying) }
        }
        if ns.domain == NSPOSIXErrorDomain {
            switch Int32(ns.code) {
            case EACCES, EPERM: return .noPermission
            case ENOSPC, EDQUOT: return .diskFull
            case EROFS: return .readOnly
            default: break
            }
        }
        return .other
    }
}

/// The file operations of a finished or stopped download; tests replace them.
public protocol DownloadFiles: Sendable {
    func exists(_ url: URL) -> Bool
    /// Moves `from` to `to`; fails when `to` exists, never replaces it.
    func move(_ from: URL, to: URL) throws
    /// Puts `part` in place of `target` in one rename; only for a file the user chose to replace.
    func replace(_ target: URL, with part: URL) throws
    func remove(_ url: URL) throws
}

/// The Mac's file system.
public struct LocalDownloadFiles: DownloadFiles {
    public init() {}

    public func exists(_ url: URL) -> Bool {
        FileManager.default.fileExists(atPath: url.path)
    }

    public func move(_ from: URL, to: URL) throws {
        // `moveItem` fails when the destination exists: no file is replaced.
        try FileManager.default.moveItem(at: from, to: to)
    }

    public func replace(_ target: URL, with part: URL) throws {
        guard rename(part.path, target.path) == 0 else { throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno)) }
    }

    public func remove(_ url: URL) throws {
        try FileManager.default.removeItem(at: url)
    }
}

/// How a download ended, and what the window says. The server has no words
/// for these: the page handed the file over already, or the server is gone.
public enum DownloadOutcome: Equatable, Sendable {
    public enum WriteReason: Equatable, Sendable {
        case noPermission
        case diskFull
        case readOnly
        case tooManyNames
        case other
    }

    /// The file is complete under this name.
    case saved(URL)
    /// The save panel was cancelled: nothing done, nothing said.
    case cancelled
    /// Not from the app's own page.
    case refused
    /// The page answered with an error status.
    case pageAnswered(Int)
    /// The page stopped answering before the file was complete.
    case wentAway
    /// The file could not be written in the chosen folder.
    case writeFailed(folder: String, reason: WriteReason)
    /// Any other stop.
    case failed

    /// The sheet's title and line; nil when the window says nothing.
    public var message: (title: String, line: String)? {
        switch self {
        case .saved, .cancelled:
            return nil
        case .refused:
            return ("Download refused", "Tidegap saves only files from its own page. Nothing was saved.")
        case .pageAnswered(let status):
            return ("Download failed", "Tidegap's page answered \(status). Nothing was saved.")
        case .wentAway:
            return ("Download stopped", "Tidegap's page stopped answering before the file was complete. Nothing was saved.")
        case .writeFailed(let folder, let reason):
            let place = folder.isEmpty ? "this folder" : "“\(folder)”"
            let why: String
            switch reason {
            case .noPermission: why = "Tidegap may not write in \(place)."
            case .diskFull: why = "The disk is full."
            case .readOnly: why = "\(place.prefix(1).uppercased() + place.dropFirst()) is read-only."
            case .tooManyNames: why = "\(place.prefix(1).uppercased() + place.dropFirst()) has too many files with this name."
            case .other: why = "The file could not be written in \(place)."
            }
            return ("Download failed", "\(why) Nothing was saved.")
        case .failed:
            return ("Download failed", "The file could not be saved. Nothing was saved.")
        }
    }
}
