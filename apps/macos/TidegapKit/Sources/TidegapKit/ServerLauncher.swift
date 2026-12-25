import Foundation
import os

public struct CommandOutput: Equatable, Sendable {
    public var status: Int32
    public var stdout: String
    public var stderr: String

    public init(status: Int32, stdout: String = "", stderr: String = "") {
        self.status = status
        self.stdout = stdout
        self.stderr = stderr
    }
}

/// A child process the app started.
public protocol RunningProcess: AnyObject {
    var pid: Int32 { get }
    var isRunning: Bool { get }
    /// SIGTERM.
    func terminate()
    /// SIGKILL, for a child that ignored SIGTERM.
    func kill()
}

/// Runs argv arrays, never a shell string (KTD12). argv[0] is an absolute path.
public protocol ProcessRunner {
    func run(_ argv: [String], environment: [String: String]) async throws -> CommandOutput
    func spawn(_ argv: [String], environment: [String: String]) throws -> RunningProcess
    /// The line of the latest `spawn` child's output that names why it
    /// stopped (`causeLine`), or nil when the runner keeps no output.
    func lastOutputLine() -> String?
}

/// Why `ServerLauncher.start()` has no server (R1, KTD2).
public enum LaunchError: Error, Equatable {
    case tidegapNotFound
    /// The spawn itself failed; the error's localized description.
    case spawnFailed(String)
    /// No ui.json named the child within the start time limit.
    case startTimedOut(seconds: TimeInterval)
    /// The child exited before it wrote ui.json, with the output line
    /// that names why.
    case exitedDuringStart(lastLine: String?)
}

/// Finds the `tidegap` command, runs it, and owns at most one `tidegap ui`
/// child (R13, KTD12). It terminates only a child it started.
public final class ServerLauncher {
    /// The port `tidegap ui` tries when no `--port` is given. When it is
    /// taken the CLI serves on a random port, which the browser extension
    /// does not find.
    public static let defaultUIPort = 47821

    public static let knownPaths = [
        "/opt/homebrew/bin/tidegap",
        "/usr/local/bin/tidegap",
        "~/.local/bin/tidegap",
        "~/Library/pnpm/tidegap",
        "~/.npm-global/bin/tidegap",
        "~/.volta/bin/tidegap",
    ]

    /// How long a login-shell query that failed stands before the next
    /// connect attempt asks again.
    public static let loginShellRetryInterval: TimeInterval = 60

    /// After this launcher replaced a server, a `.replace` verdict within
    /// this time reuses the server instead: a backstop against two app
    /// instances that replace each other's server.
    public static let replaceHoldInterval: TimeInterval = 600

    private static let log = Logger(subsystem: "com.tidegap.mac", category: "server")

    private let runner: ProcessRunner
    private let discovery: Discovery
    private let loginShell: () async -> (path: String?, tidegap: String?)
    private let isExecutable: (String) -> Bool
    private let baseEnvironment: [String: String]
    private let homeOverride: URL?
    private let startTimeout: TimeInterval
    private let pollInterval: TimeInterval
    private let inspector: ProcessInspector
    private let startedAt: Date
    private let killGrace: TimeInterval
    private let versionTimeout: TimeInterval
    private let packageVersion: (String) -> String?
    private let portIsFree: (Int) -> Bool
    private let loginShellTimeout: TimeInterval
    private let now: () -> Date
    private let appExecutable: String?
    private let appPid: Int32
    private let notice: @Sendable (String) -> Void

    /// Settings override: argv such as `["node", "/repo/packages/cli/dist/index.js"]`.
    public var commandOverride: [String]?
    /// Settings override; nil lets `tidegap ui` pick its default port.
    public var port: Int?
    /// `<tidegap home>/update.lock`; nil reads as free.
    public var updateLock: UpdateLock?
    /// The summary's `update.run` is running; set by the connection after each summary. It
    /// counts for `updateHoldLimit` after the last summary that said so: a server that stops
    /// answering in the middle of an update cannot hold replacements for ever.
    public var updateRunning: Bool {
        get { updateSeenRunningAt.map { (0..<Self.updateHoldLimit).contains(now().timeIntervalSince($0)) } ?? false }
        set { updateSeenRunningAt = newValue ? now() : nil }
    }
    /// The longest an update counts as running without a summary that says so again.
    public static let updateHoldLimit: TimeInterval = 900
    private var updateSeenRunningAt: Date?

    /// While an update runs or holds its lock, no server is replaced for its version: the
    /// code on disk is changing, and the update itself restarts what it must.
    public var replacementHeld: Bool { updateRunning || updateLock?.isHeld == true }

    /// The login shell's last answer that had a `PATH`.
    private var shell: (path: String?, tidegap: String?)?
    /// When the last login-shell query returned no `PATH` or no `tidegap`,
    /// or outlived `loginShellTimeout`.
    private var shellFailedAt: Date?
    /// A login-shell query that outlived `loginShellTimeout`. The next try
    /// waits on it instead of starting another zsh.
    private var pendingShell: Task<(path: String?, tidegap: String?), Never>?
    /// A version read that outlived `versionTimeout`. The next call waits
    /// on it instead of starting another, so a shim that never closes stdout
    /// holds one run (its process, pipes and reader threads), not one per check.
    private var pendingVersion: Task<String?, Never>?
    /// When `adoptableServer` last sent SIGTERM to a server it replaced.
    private var lastReplaceAt: Date?
    /// The servers kept under the hold since `lastReplaceAt`, each logged once.
    private var loggedHeldPids: Set<Int32> = []
    public private(set) var child: RunningProcess?
    /// The argv `child` was started with; a Settings change makes it stale.
    private var childArgv: [String]?

    public init(
        runner: ProcessRunner,
        discovery: Discovery,
        loginShell: @escaping () async -> (path: String?, tidegap: String?) = ServerLauncher.queryLoginShell,
        isExecutable: @escaping (String) -> Bool = { FileManager.default.isExecutableFile(atPath: $0) },
        baseEnvironment: [String: String] = ProcessInfo.processInfo.environment,
        homeOverride: URL? = nil,
        startTimeout: TimeInterval = 10,
        pollInterval: TimeInterval = 0.2,
        inspector: ProcessInspector = .system,
        startedAt: Date = Date(),
        killGrace: TimeInterval = 3,
        versionTimeout: TimeInterval = 5,
        packageVersion: @escaping (String) -> String? = ServerLauncher.cliPackageVersion,
        portIsFree: @escaping (Int) -> Bool = ServerLauncher.loopbackPortIsFree,
        loginShellTimeout: TimeInterval = 10,
        now: @escaping () -> Date = Date.init,
        appExecutable: String? = Bundle.main.executablePath,
        appPid: Int32 = getpid(),
        notice: (@Sendable (String) -> Void)? = nil
    ) {
        self.runner = runner
        self.discovery = discovery
        self.loginShell = loginShell
        self.isExecutable = isExecutable
        self.baseEnvironment = baseEnvironment
        self.homeOverride = homeOverride
        self.startTimeout = startTimeout
        self.pollInterval = pollInterval
        self.inspector = inspector
        self.startedAt = startedAt
        self.killGrace = killGrace
        self.versionTimeout = versionTimeout
        self.packageVersion = packageVersion
        self.portIsFree = portIsFree
        self.loginShellTimeout = loginShellTimeout
        self.now = now
        self.appExecutable = appExecutable
        self.appPid = appPid
        self.notice = notice ?? { Self.log.notice("\($0, privacy: .public)") }
    }

    /// Login-shell `PATH` and `command -v tidegap`. An answer with both is
    /// kept for the app's lifetime; with a `commandOverride`, which needs no
    /// `tidegap`, an answer whose `PATH` finds the override's executable is.
    /// A query that returns no `PATH` (or no `tidegap` and no override's
    /// executable), or runs past `loginShellTimeout` (an interactive zsh
    /// ignores SIGTERM, so a startup file that waits on a permission prompt
    /// holds it), counts as failed for `loginShellRetryInterval`. Then the next try waits on the running
    /// query or asks again, so `node` or a `tidegap` installed later through
    /// a version manager is found without a restart. The last answer with a
    /// `PATH` serves meanwhile.
    private func shellInfo() async -> (path: String?, tidegap: String?) {
        if let shell, shell.tidegap != nil || overrideRuns(on: shell.path) { return shell }
        if let shellFailedAt, now().timeIntervalSince(shellFailedAt) < Self.loginShellRetryInterval {
            return shell ?? (nil, nil)
        }
        let query = pendingShell ?? Task { [loginShell] in await loginShell() }
        pendingShell = query
        guard let info = await withTimeout(loginShellTimeout, { await query.value }) else {
            shellFailedAt = now()
            return shell ?? (nil, nil)
        }
        pendingShell = nil
        if info.path != nil { shell = info }
        if info.path == nil || (info.tidegap == nil && !overrideRuns(on: info.path)) { shellFailedAt = now() }
        return shell ?? info
    }

    /// The override's executable is found on `path`, so the answer needs no
    /// `tidegap`. An override whose `node` is not there yet asks again.
    private func overrideRuns(on path: String?) -> Bool {
        guard let first = commandOverride?.first else { return false }
        return findExecutable(first, path: path) != nil
    }

    private var home: String {
        homeOverride?.path ?? baseEnvironment["HOME"] ?? NSHomeDirectory()
    }

    private func expand(_ path: String) -> String {
        path.hasPrefix("~/") ? home + path.dropFirst(1) : path
    }

    /// The command argv with an absolute argv[0]: override, then the login
    /// shell, then known paths. nil means "tidegap not found".
    public func resolveCommand() async -> [String]? {
        let info = await shellInfo()
        if let override = commandOverride, let first = override.first {
            guard let exe = findExecutable(first, path: info.path) else { return nil }
            return [exe] + override.dropFirst()
        }
        if let found = info.tidegap, found.hasPrefix("/"), isExecutable(found) { return [found] }
        for candidate in Self.knownPaths.map(expand) where isExecutable(candidate) {
            return [candidate]
        }
        return nil
    }

    private func findExecutable(_ name: String, path: String?) -> String? {
        let name = expand(name)
        if name.contains("/") { return isExecutable(name) ? name : nil }
        let dirs = (path ?? "") + ":/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
        for dir in dirs.split(separator: ":") where !dir.isEmpty {
            let candidate = "\(dir)/\(name)"
            if isExecutable(candidate) { return candidate }
        }
        return nil
    }

    /// The child's environment: the login-shell `PATH` (GUI apps get only
    /// /usr/bin:/bin:/usr/sbin:/sbin, and `tidegap` is a `#!/usr/bin/env
    /// node` script), plus the command's own folder, where node usually is.
    public func environment(for command: [String]) async -> [String: String] {
        var env = baseEnvironment
        var parts: [String] = []
        if let first = command.first {
            parts.append((first as NSString).deletingLastPathComponent)
        }
        parts.append((await shellInfo().path) ?? env["PATH"] ?? "")
        parts.append("/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin")
        env["PATH"] = parts.filter { !$0.isEmpty }.joined(separator: ":")
        if let homeOverride { env["HOME"] = homeOverride.path }
        return env
    }

    /// `<tidegap> <args…>` to completion.
    public func run(_ args: [String]) async throws -> CommandOutput {
        guard let command = await resolveCommand() else { throw LaunchError.tidegapNotFound }
        return try await runner.run(command + args, environment: await environment(for: command))
    }

    /// Spawns `tidegap ui --no-open` and waits for a `ui.json` naming the
    /// child's pid. A running child is reused while the command and port
    /// it was started with still apply. A failure throws its cause: the
    /// spawn error, an exit before ui.json, or the time limit.
    public func start() async throws -> DiscoveredServer {
        guard let command = await resolveCommand() else { throw LaunchError.tidegapNotFound }
        var argv = command + ["ui", "--no-open"]
        if let port { argv += ["--port", String(port)] }
        if let child, child.isRunning, childArgv == argv,
           let record = discovery.read(), record.pid == child.pid, discovery.isAlive(record.pid) {
            // A runtime update since the spawn leaves the child on old code; it stays while an update runs.
            let version = await currentVersion()
            if version == nil || record.cliVersion == version || replacementHeld {
                return DiscoveredServer(pid: record.pid, port: record.port)
            }
        }
        await retireChild()
        let process: RunningProcess
        do {
            process = try runner.spawn(argv, environment: await environment(for: command))
        } catch {
            throw LaunchError.spawnFailed(error.localizedDescription)
        }
        child = process
        childArgv = argv
        let deadline = Date().addingTimeInterval(startTimeout)
        while Date() < deadline {
            if let found = discovery.find(), found.pid == process.pid { return found }
            if !process.isRunning {
                stop()
                throw LaunchError.exitedDuringStart(lastLine: runner.lastOutputLine())
            }
            try? await Task.sleep(nanoseconds: UInt64(pollInterval * 1_000_000_000))
        }
        // The next spawn must not meet this child on the port.
        await retireChild()
        throw LaunchError.startTimedOut(seconds: startTimeout)
    }

    /// What `tidegap --version` prints for the command the app would launch,
    /// or nil when it cannot tell. The last non-empty stdout line, so a
    /// warning a version manager prints first is ignored. Not cached: a
    /// runtime update changes it. nil after `versionTimeout` (5 s), whatever
    /// the runner's own timeout: a shim child that keeps stdout open must not
    /// hold the poll. A run that timed out is kept in `pendingVersion`; when
    /// it ends late, the next call gets its answer.
    ///
    /// When the command runs the CLI's own `dist/index.js` (directly, through
    /// a symlink, or as `node <file>`), the `version` of its `package.json` is
    /// what `--version` prints, and no process is started (KTD10).
    public func currentVersion() async -> String? {
        let task = pendingVersion ?? Task { [self] in await readVersion() }
        pendingVersion = task
        guard let version = await withTimeout(versionTimeout, { await task.value }) else { return nil }
        pendingVersion = nil
        return version
    }

    /// Inside the `versionTimeout` bound, so a hung login-shell query holds
    /// the check no longer than a hung `--version` run.
    private func readVersion() async -> String? {
        if let command = await resolveCommand(), let file = Self.cliFile(of: command),
           let version = packageVersion(file) {
            return version
        }
        guard let out = try? await run(["--version"]), out.status == 0 else { return nil }
        return lastNonEmptyLine(out.stdout)
    }

    /// The script `command` hands to node: `<tidegap>` or `<…/node> <file>`,
    /// an absolute path. nil for any other form (a shim with arguments, a
    /// relative path), which asks `--version`.
    static func cliFile(of command: [String]) -> String? {
        let file: String
        switch command.count {
        case 1: file = command[0]
        case 2 where (command[0] as NSString).lastPathComponent == "node": file = command[1]
        default: return nil
        }
        return file.hasPrefix("/") ? file : nil
    }

    /// The `version` of `<dir>/package.json` when `file`, with symlinks
    /// resolved, is `<dir>/dist/index.js` of `@tidegap/cli`; nil otherwise
    /// (a version-manager shim, a missing or malformed file, another package).
    /// Read on every call, so a runtime update is seen at the next check.
    public static func cliPackageVersion(_ file: String) -> String? {
        guard let resolved = realpath(file, nil) else { return nil }
        let path = String(cString: resolved)
        free(resolved)
        guard path.hasSuffix("/dist/index.js") else { return nil }
        let dir = ((path as NSString).deletingLastPathComponent as NSString).deletingLastPathComponent
        guard let data = FileManager.default.contents(atPath: dir + "/package.json"),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              json["name"] as? String == "@tidegap/cli",
              let version = json["version"] as? String,
              !version.isEmpty, !version.contains(where: \.isWhitespace)
        else { return nil }
        return version
    }

    /// The ui.json record when it names a live server, on `port` when given.
    public func liveServer(port: Int? = nil) -> DiscoveryRecord? {
        guard let record = discovery.read(), port == nil || record.port == port,
              discovery.isAlive(record.pid) else { return nil }
        return record
    }

    /// The live `ui.json` server, not this launcher's child, when it passes
    /// `ServerVetting.verdict`, else nil. A `.replace` server is terminated
    /// first, so its port is free for `start()`; a foreign process is never
    /// signalled. The argv check runs before `--version` is spawned. A
    /// server another app instance started is reused, and within
    /// `replaceHoldInterval` of this launcher's last replace a `.replace`
    /// server is reused too, so two instances on different runtimes settle
    /// on one server.
    public func adoptableServer() async -> DiscoveredServer? {
        guard let record = discovery.read(), record.pid != child?.pid,
              ServerVetting.isSignallable(record.pid), discovery.isAlive(record.pid),
              let argv = inspector.arguments(record.pid), ServerVetting.isTidegapUI(argv),
              let started = inspector.startTime(record.pid)
        else { return nil }
        let found = DiscoveredServer(pid: record.pid, port: record.port)
        // Without a command there is nothing to start in its place.
        guard await resolveCommand() != nil else { return found }
        let parent = inspector.parent(record.pid)
        let verdict = ServerVetting.verdict(
            record: record,
            argv: argv,
            parent: parent,
            parentIsOtherApp: parent.map(isOwnedByOtherAppInstance) ?? false,
            currentVersion: await currentVersion(),
            appStartedAt: startedAt
        )
        switch verdict {
        case .reuse: return found
        case .foreign: return nil
        case .replace(let reason) where replacementHeld:
            if loggedHeldPids.insert(record.pid).inserted {
                notice("Kept tidegap ui pid \(record.pid) (\(reason)): an update is running")
            }
            return found
        case .replace(let reason):
            // A clock set back makes the time since negative: that ends the hold.
            if let lastReplaceAt, (0..<Self.replaceHoldInterval).contains(now().timeIntervalSince(lastReplaceAt)) {
                if loggedHeldPids.insert(record.pid).inserted {
                    notice("Kept tidegap ui pid \(record.pid) (\(reason)): a server was replaced less than 10 minutes ago")
                }
                return found
            }
            // A pid that failed the re-check was not ours to stop: its port
            // is not waited for either.
            if await retire(record.pid, started: started) {
                lastReplaceAt = now()
                loggedHeldPids = []
                await awaitPortRelease(record.port)
            }
            return nil
        }
    }

    /// A live process, not this app, that runs the app's executable.
    private func isOtherAppInstance(_ pid: Int32) -> Bool {
        pid > 1 && pid != appPid
            && ServerVetting.isAppInstance(inspector.arguments(pid), appExecutable: appExecutable)
    }

    /// The server's `parent` is another app instance, or a process such as a
    /// shell started without `exec` whose own parent is one.
    private func isOwnedByOtherAppInstance(_ parent: Int32) -> Bool {
        if isOtherAppInstance(parent) { return true }
        guard parent > 1, parent != appPid, let grandparent = inspector.parent(parent) else { return false }
        return isOtherAppInstance(grandparent)
    }

    /// On SIGTERM `tidegap ui` removes its ui.json and exits. Each signal
    /// goes only to the process that was vetted: same start time, still
    /// `tidegap ui`, checked right before it is sent, so a pid the kernel
    /// gave to another process meanwhile is left alone. True when SIGTERM
    /// was sent.
    @discardableResult
    func retire(_ pid: Int32, started: TimeInterval) async -> Bool {
        func stillVetted() -> Bool {
            ServerVetting.isSignallable(pid) && discovery.isAlive(pid)
                && inspector.startTime(pid) == started
                && inspector.arguments(pid).map(ServerVetting.isTidegapUI) == true
        }
        guard stillVetted() else { return false }
        inspector.signal(pid, SIGTERM)
        if await waitUntil(killGrace, { !discovery.isAlive(pid) }) { return true }
        guard stillVetted() else { return true }
        inspector.signal(pid, SIGKILL)
        _ = await waitUntil(killGrace) { !discovery.isAlive(pid) }
        return true
    }

    /// Stops the child before a respawn, or after a start that timed out,
    /// and waits for it to exit (SIGKILL after `killGrace`) and, when
    /// ui.json names it, for its port to be free.
    private func retireChild() async {
        guard let child, child.isRunning else { return stop() }
        let port = discovery.read().flatMap { $0.pid == child.pid ? $0.port : nil }
        stop()
        if !(await waitUntil(killGrace, { !child.isRunning })) {
            child.kill()
            _ = await waitUntil(killGrace) { !child.isRunning }
        }
        if let port { await awaitPortRelease(port) }
    }

    /// Waits up to `killGrace` for the default port a stopped server held.
    /// Only without a `--port`: then the CLI would serve on a random port,
    /// while with one it fails and the next attach tries again.
    private func awaitPortRelease(_ released: Int) async {
        guard port == nil, released == Self.defaultUIPort else { return }
        _ = await waitUntil(killGrace) { portIsFree(released) }
    }

    /// Polls `done` every `pollInterval` until it holds (true) or `timeout`
    /// passes (false).
    private func waitUntil(_ timeout: TimeInterval, _ done: () -> Bool) async -> Bool {
        let deadline = Date().addingTimeInterval(timeout)
        while !done() {
            if Date() >= deadline { return false }
            try? await Task.sleep(nanoseconds: UInt64(pollInterval * 1_000_000_000))
        }
        return true
    }

    /// True when a listener could bind 127.0.0.1:`port` now. `SO_REUSEADDR`
    /// as Node sets it, so a socket in TIME_WAIT does not count as taken.
    public static let loopbackPortIsFree: (Int) -> Bool = { port in
        let fd = socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else { return false }
        defer { close(fd) }
        var on: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &on, socklen_t(MemoryLayout<Int32>.size))
        var addr = sockaddr_in()
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = in_port_t(UInt16(port).bigEndian)
        addr.sin_addr.s_addr = inet_addr("127.0.0.1")
        return withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) == 0
            }
        }
    }

    /// Terminates the child this launcher started, and nothing else.
    public func stop() {
        if let child, child.isRunning { child.terminate() }
        child = nil
        childArgv = nil
    }

    /// An interactive login zsh (`-ilc`, so `.zshrc`, where nvm and fnm
    /// set `PATH`, is read): the `PATH` and `command -v tidegap`. Marked
    /// lines keep anything the startup files print out of the result. The
    /// runner's SIGTERM does not stop an interactive zsh; `shellInfo` bounds
    /// the wait.
    public static let queryLoginShell: () async -> (path: String?, tidegap: String?) = {
        let runner = SystemProcessRunner(timeout: 10)
        let script = "printf '__TG_PATH__%s\\n' \"$PATH\"; printf '__TG_BIN__%s\\n' \"$(command -v tidegap)\""
        guard let out = try? await runner.run(["/bin/zsh", "-ilc", script], environment: ProcessInfo.processInfo.environment)
        else { return (nil, nil) }
        return parseLoginShell(out.stdout)
    }

    static func parseLoginShell(_ stdout: String) -> (path: String?, tidegap: String?) {
        func value(_ marker: String) -> String? {
            stdout.split(separator: "\n").last { $0.hasPrefix(marker) }
                .map { String($0.dropFirst(marker.count)) }
                .flatMap { $0.isEmpty ? nil : $0 }
        }
        return (value("__TG_PATH__"), value("__TG_BIN__"))
    }
}

/// Splits a Settings command line into argv: spaces separate, single or
/// double quotes group, a backslash escapes the next character.
public enum CommandLineSplitter {
    public static func split(_ line: String) -> [String] {
        var args: [String] = []
        var current = ""
        var inToken = false
        var quote: Character?
        var escaped = false
        for ch in line {
            if escaped {
                current.append(ch)
                escaped = false
                inToken = true
            } else if ch == "\\" && quote != "'" {
                escaped = true
            } else if let q = quote {
                if ch == q { quote = nil } else { current.append(ch) }
            } else if ch == "\"" || ch == "'" {
                quote = ch
                inToken = true
            } else if ch == " " || ch == "\t" {
                if inToken { args.append(current) }
                current = ""
                inToken = false
            } else {
                current.append(ch)
                inToken = true
            }
        }
        if inToken { args.append(current) }
        return args
    }
}

/// Foundation `Process` runner. The child's output goes to `logURL` when given.
public final class SystemProcessRunner: ProcessRunner {
    private let logURL: URL?
    private let timeout: TimeInterval

    /// `run` terminates a child that is still running after `timeout` seconds.
    public init(logURL: URL? = nil, timeout: TimeInterval = 30) {
        self.logURL = logURL
        self.timeout = timeout
    }

    private func makeProcess(_ argv: [String], environment: [String: String]) -> Process {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: argv[0])
        process.arguments = Array(argv.dropFirst())
        process.environment = environment
        process.standardInput = FileHandle.nullDevice
        return process
    }

    public func run(_ argv: [String], environment: [String: String]) async throws -> CommandOutput {
        let process = makeProcess(argv, environment: environment)
        let out = Pipe()
        let err = Pipe()
        process.standardOutput = out
        process.standardError = err
        return try await withCheckedThrowingContinuation { continuation in
            do {
                try process.run()
            } catch {
                continuation.resume(throwing: error)
                return
            }
            DispatchQueue.global().asyncAfter(deadline: .now() + timeout) {
                if process.isRunning { process.terminate() }
            }
            DispatchQueue.global().async {
                // Drain both pipes at once, so a full stderr pipe cannot block the child.
                var stderr = Data()
                let group = DispatchGroup()
                DispatchQueue.global().async(group: group) {
                    stderr = err.fileHandleForReading.readDataToEndOfFile()
                }
                let stdout = out.fileHandleForReading.readDataToEndOfFile()
                group.wait()
                process.waitUntilExit()
                continuation.resume(returning: CommandOutput(
                    status: process.terminationStatus,
                    stdout: String(decoding: stdout, as: UTF8.self),
                    stderr: String(decoding: stderr, as: UTF8.self)
                ))
            }
        }
    }

    public func spawn(_ argv: [String], environment: [String: String]) throws -> RunningProcess {
        let process = makeProcess(argv, environment: environment)
        var log: FileHandle?
        if let logURL {
            try? FileManager.default.createDirectory(at: logURL.deletingLastPathComponent(), withIntermediateDirectories: true)
            FileManager.default.createFile(atPath: logURL.path, contents: nil, attributes: [.posixPermissions: 0o600])
            log = try? FileHandle(forWritingTo: logURL)
        }
        defer { try? log?.close() }
        process.standardOutput = log ?? FileHandle.nullDevice
        process.standardError = log ?? FileHandle.nullDevice
        try process.run()
        return SystemProcess(process)
    }

    /// How much of the log's end `lastOutputLine` reads.
    static let logTail: UInt64 = 16 * 1024
    /// The longest line `lastOutputLine` returns. The tooltip, the page
    /// window and Settings show it.
    static let maxOutputLine = 300

    /// The `causeLine` of the log, which each `spawn` truncates. Only the
    /// last `logTail` bytes are read; a longer line is cut.
    public func lastOutputLine() -> String? {
        guard let logURL, let log = try? FileHandle(forReadingFrom: logURL) else { return nil }
        defer { try? log.close() }
        guard let size = try? log.seekToEnd() else { return nil }
        try? log.seek(toOffset: size - min(size, Self.logTail))
        guard let data = try? log.readToEnd(), let line = causeLine(String(decoding: data, as: UTF8.self))
        else { return nil }
        guard line.count > Self.maxOutputLine else { return line }
        return String(line.prefix(Self.maxOutputLine - 1)) + "…"
    }
}

/// The last line of `text` that is not blank, trimmed.
func lastNonEmptyLine(_ text: String) -> String? {
    text.split(whereSeparator: \.isNewline)
        .map { $0.trimmingCharacters(in: .whitespaces) }
        .last { !$0.isEmpty }
}

/// The line of a server log that says why the child stopped: the last
/// non-empty one. Node ends an uncaught exception with its version line
/// (`Node.js v22.0.0`); then it is the error line above the stack
/// (`Error: Cannot find module ...`), when there is one.
func causeLine(_ log: String) -> String? {
    let lines = log.split(whereSeparator: \.isNewline)
        .map { $0.trimmingCharacters(in: .whitespaces) }
        .filter { !$0.isEmpty }
    guard let last = lines.last, last.hasPrefix("Node.js v") else { return lines.last }
    return lines.dropLast().last(where: isNodeErrorLine) ?? last
}

/// `TypeError: ...` or `Error [ERR_MODULE_NOT_FOUND]: ...`: how Node
/// prints an uncaught error.
private func isNodeErrorLine(_ line: String) -> Bool {
    guard let colon = line.firstIndex(of: ":") else { return false }
    let words = line[..<colon].split(separator: " ")
    guard let name = words.first, words.count == 1 || (words.count == 2 && words[1].hasPrefix("["))
    else { return false }
    return name.hasSuffix("Error") && name.allSatisfy { $0.isLetter || $0.isNumber }
}

final class SystemProcess: RunningProcess {
    private let process: Process

    init(_ process: Process) {
        self.process = process
    }

    var pid: Int32 { process.processIdentifier }
    var isRunning: Bool { process.isRunning }

    /// SIGTERM: `tidegap ui` removes its ui.json and exits cleanly on it.
    func terminate() {
        process.terminate()
    }

    func kill() {
        if process.isRunning { _ = Darwin.kill(process.processIdentifier, SIGKILL) }
    }
}

/// The value of `operation`, or nil when `seconds` pass first. The
/// operation is neither cancelled nor awaited then, so one that ignores
/// cancellation cannot hold the caller; it runs on until it ends.
func withTimeout<T>(_ seconds: TimeInterval, _ operation: @escaping () async -> T) async -> T? {
    let race = Race()
    return await withCheckedContinuation { continuation in
        let timer = Task {
            guard (try? await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))) != nil else { return }
            if race.finish() { continuation.resume(returning: nil) }
        }
        Task {
            let value = await operation()
            timer.cancel()
            if race.finish() { continuation.resume(returning: value) }
        }
    }
}

/// Who finishes first in `withTimeout`.
private final class Race: @unchecked Sendable {
    private let lock = NSLock()
    private var finished = false
    /// True for the first caller only.
    func finish() -> Bool {
        lock.withLock {
            defer { finished = true }
            return !finished
        }
    }
}
