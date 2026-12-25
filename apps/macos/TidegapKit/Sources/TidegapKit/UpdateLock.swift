import Foundation

/// `<tidegap home>/update.lock`, read by the CLI's rule (`fileLockHeld` with
/// `holderStaleness`, 60 s): an update holds it while it replaces code on disk, and
/// the app replaces no server meanwhile. It takes nothing and writes nothing.
///
/// The lock reads `<pid> <monotonic ms>\n`. It is free when the file is missing,
/// when that pid is gone, or when the reading is more than 60 s old or ahead of now
/// (a restart). Text in another shape falls back to the mtime, 60 s old by the wall
/// clock. The monotonic clock is Node's `process.hrtime`, which on macOS is
/// `CLOCK_UPTIME_RAW`.
public struct UpdateLock: Sendable {
    public static let staleAfterMs: UInt64 = 60_000

    public let url: URL
    private let monotonicMs: @Sendable () -> UInt64
    private let now: @Sendable () -> Date
    private let isAlive: @Sendable (Int32) -> Bool

    public init(
        tidegapHome: URL,
        monotonicMs: @escaping @Sendable () -> UInt64 = UpdateLock.systemMonotonicMs,
        now: @escaping @Sendable () -> Date = { Date() },
        isAlive: @escaping @Sendable (Int32) -> Bool = UpdateLock.pidAlive
    ) {
        url = tidegapHome.appendingPathComponent("update.lock")
        self.monotonicMs = monotonicMs
        self.now = now
        self.isAlive = isAlive
    }

    public static let systemMonotonicMs: @Sendable () -> UInt64 = { clock_gettime_nsec_np(CLOCK_UPTIME_RAW) / 1_000_000 }

    /// False only when no process `pid` exists; signal 0 sends nothing.
    public static let pidAlive: @Sendable (Int32) -> Bool = { pid in kill(pid, 0) == 0 || errno != ESRCH }

    /// True while a live update holds the lock.
    public var isHeld: Bool {
        guard let attributes = try? FileManager.default.attributesOfItem(atPath: url.path) else { return false }
        if attributes[.type] as? FileAttributeType == .typeRegular,
           let data = try? Data(contentsOf: url), let verdict = holderStale(String(decoding: data, as: UTF8.self)) {
            return !verdict
        }
        guard let mtime = attributes[.modificationDate] as? Date else { return false }
        return now().timeIntervalSince(mtime) * 1000 <= Double(Self.staleAfterMs)
    }

    /// The holder rule on the lock's text, or nil when the text is not `<pid> <ms>`.
    private func holderStale(_ text: String) -> Bool? {
        let body = text.hasSuffix("\n") ? String(text.dropLast()) : text
        let parts = body.split(separator: " ", omittingEmptySubsequences: false)
        guard parts.count == 2, parts.allSatisfy({ !$0.isEmpty && $0.allSatisfy(\.isASCII) && $0.allSatisfy(\.isNumber) }),
              let pid = Int64(parts[0]), let at = UInt64(parts[1]) else { return nil }
        if pid > 1, pid <= Int64(Int32.max), !isAlive(Int32(pid)) { return true }
        let current = monotonicMs()
        return current < at || current - at > Self.staleAfterMs
    }
}
