import Foundation

/// `app-process.json` next to `client-token`: how `tidegap update --app` finds this
/// running app, by pid and kernel start time, never by a process name (spec, "The Mac
/// app's process file"). Written on each launch, atomically and with mode 0600. It is
/// never deleted on quit: the CLI vets the pid, and the next launch writes it again.
public struct AppProcessFile: Sendable {
    public static let name = "app-process.json"

    public struct Record: Codable, Equatable, Sendable {
        public var pid: Int32
        /// The kernel start time of `pid`, ISO 8601 UTC with milliseconds.
        public var startedAt: String
        /// The app bundle, absolute, with no trailing `/`.
        public var bundlePath: String
        /// `CFBundleShortVersionString`.
        public var version: String

        enum CodingKeys: String, CodingKey {
            case pid, version
            case startedAt = "started_at"
            case bundlePath = "bundle_path"
        }

        public init(pid: Int32, startedAt: String, bundlePath: String, version: String) {
            self.pid = pid
            self.startedAt = startedAt
            self.bundlePath = bundlePath
            self.version = version
        }
    }

    public let directory: URL

    public init(directory: URL) {
        self.directory = directory
    }

    public var url: URL { directory.appendingPathComponent(Self.name) }

    /// The record of process `pid`, or nil when the kernel gives no start time.
    /// The start time is the kernel's, not the time of this call: the CLI compares
    /// it with `ps -o lstart=` of the pid.
    public static func record(
        pid: Int32, bundlePath: String, version: String,
        startTime: (Int32) -> TimeInterval? = ProcessInspector.system.startTime
    ) -> Record? {
        guard let started = startTime(pid) else { return nil }
        var path = bundlePath
        while path.count > 1, path.hasSuffix("/") { path.removeLast() }
        return Record(pid: pid, startedAt: Wire.formatDate(Date(timeIntervalSince1970: started)), bundlePath: path, version: version)
    }

    /// Writes `record` through a temp file in the same folder and a rename.
    public func write(_ record: Record) throws {
        let fm = FileManager.default
        try fm.createDirectory(at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        let tmp = directory.appendingPathComponent("\(Self.name).\(UUID().uuidString).tmp")
        guard fm.createFile(atPath: tmp.path, contents: try encoder.encode(record), attributes: [.posixPermissions: 0o600]) else {
            throw CocoaError(.fileWriteUnknown)
        }
        if rename(tmp.path, url.path) != 0 {
            try? fm.removeItem(at: tmp)
            throw CocoaError(.fileWriteUnknown)
        }
    }

    public func read() -> Record? {
        guard let data = try? Data(contentsOf: url) else { return nil }
        return try? JSONDecoder().decode(Record.self, from: data)
    }
}
