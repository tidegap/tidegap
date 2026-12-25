import Foundation

/// How a request ended, the same four outcomes as the extension (U9).
public enum APIResult<Value> {
    case ok(Value)
    /// Connection refused or dropped: no server on the port.
    case offline
    /// 401: the token is unknown or revoked.
    case unpaired
    case error(String)

    public var value: Value? {
        if case .ok(let v) = self { return v }
        return nil
    }

    public func map<U>(_ transform: (Value) -> U) -> APIResult<U> {
        switch self {
        case .ok(let v): return .ok(transform(v))
        case .offline: return .offline
        case .unpaired: return .unpaired
        case .error(let m): return .error(m)
        }
    }
}

extension APIResult: Equatable where Value: Equatable {}

/// The HTTP exchange; tests replace it.
public typealias HTTPTransport = @Sendable (URLRequest) async throws -> (Data, URLResponse)

/// Client of the `tidegap ui` API with a bearer client token (docs/spec/ui-client-api.md).
public struct APIClient: Sendable {
    public let baseURL: URL
    public let token: String
    private let transport: HTTPTransport

    public init(port: Int, token: String, transport: HTTPTransport? = nil) {
        self.baseURL = URL(string: "http://127.0.0.1:\(port)/")!
        self.token = token
        self.transport = transport ?? { request in try await URLSession.shared.data(for: request) }
    }

    /// `tz` asks a newer server to write the tooltip's times in this Mac's
    /// zone; an older one ignores it.
    public func summary(since: String?, timeZone: TimeZone = .current) async -> APIResult<Summary> {
        var components = URLComponents(url: baseURL.appendingPathComponent("api/summary"), resolvingAgainstBaseURL: false)!
        components.queryItems = (since.map { [URLQueryItem(name: "since", value: $0)] } ?? [])
            + [URLQueryItem(name: "tz", value: timeZone.identifier)]
        return await send(request(components.url!), as: Summary.self)
    }

    /// "Later" (`POST /api/tasks/<id>/postpone`). A 409 is `.error(<server line>)`.
    public func postpone(_ taskId: String, _ choice: LaterChoice) async -> APIResult<TaskItem> {
        await post(taskId, "postpone", body: Self.postponeBody(choice))
    }

    /// `POST /api/tasks/<id>/cancel` with `{}`.
    public func cancel(_ taskId: String) async -> APIResult<TaskItem> {
        await post(taskId, "cancel", body: Data("{}".utf8))
    }

    /// `POST /api/tasks/<id>/run-now`, no body: due on the next tick.
    public func runNow(_ taskId: String) async -> APIResult<TaskItem> {
        await post(taskId, "run-now", body: nil)
    }

    /// `POST /api/tasks/<id>/retry`, no body: a failed task is due on the
    /// next tick. A 409 is `.error(<server line>)` (not failed, a run of a
    /// job, or stopped during its Batch submit).
    public func retry(_ taskId: String) async -> APIResult<TaskItem> {
        await post(taskId, "retry", body: nil)
    }

    /// `GET /api/jobs` (active and paused). A 404 is an older server:
    /// `.ok` with `supported: false`, never an error.
    public func jobs() async -> APIResult<JobsAnswer> {
        let url = baseURL.appendingPathComponent("api/jobs")
        return await send(request(url), as: JobList.self, allowNotFound: true)
            .map { JobsAnswer(jobs: $0?.jobs ?? [], supported: $0 != nil) }
    }

    /// `GET /api/view/menu`: the right-click menu's server lines. `.ok(nil)`
    /// from a server without it (404); an answer the app cannot read is `.error`.
    public func menu(timeZone: TimeZone = .current) async -> APIResult<MenuAnswer?> {
        var components = URLComponents(url: baseURL.appendingPathComponent("api/view/menu"), resolvingAgainstBaseURL: false)!
        components.queryItems = [URLQueryItem(name: "tz", value: timeZone.identifier)]
        return await send(request(components.url!), as: MenuAnswer.self, allowNotFound: true)
    }

    /// `GET /api/settings/appearance`: the stored theme, read before the
    /// window loads the page. `.ok(nil)` from a server without the route
    /// (404, 0.32.0). A short wait: the page does not load until it answers.
    public func appearance() async -> APIResult<AppearanceAnswer?> {
        var req = request(baseURL.appendingPathComponent("api/settings/appearance"))
        req.timeoutInterval = Self.appearanceWait
        return await send(req, as: AppearanceAnswer.self, allowNotFound: true)
    }

    /// Seconds the page load waits for the theme at most.
    public static let appearanceWait: TimeInterval = 3

    /// The one request of a menu act, as the server wrote it. A refusal is
    /// `.error` with the server's sentence.
    public func send(_ act: MenuSend) async -> APIResult<Void> {
        guard act.isSafe, let url = URL(string: String(act.path.dropFirst()), relativeTo: baseURL) else {
            return .error("unexpected answer from tidegap ui")
        }
        var req = request(url)
        req.httpMethod = act.method
        if let body = act.body {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try? JSONEncoder().encode(body)
        }
        return await send(req, as: Ignored.self, allowNotFound: false).map { _ in () }
    }

    /// `POST /api/update` on the person's click, with the confirm header the route asks for.
    /// Each answer keeps the server's sentence; a 404 or 501 is a server that cannot update `target`.
    public func startUpdate(_ target: UpdateTarget) async -> APIResult<UpdateStart> {
        var req = request(baseURL.appendingPathComponent("api/update"))
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("update", forHTTPHeaderField: "X-Tidegap-Confirm")
        req.httpBody = Data(#"{"target":"\#(target.rawValue)"}"#.utf8)
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await transport(req)
        } catch let error as URLError where Self.offlineCodes.contains(error.code) {
            return .offline
        } catch {
            return .error(error.localizedDescription)
        }
        guard let http = response as? HTTPURLResponse else { return .error("not an HTTP response") }
        let body = try? JSONDecoder().decode(UpdateAnswer.self, from: data)
        switch http.statusCode {
        case 401: return .unpaired
        case 404: return .ok(.unsupported(nil))
        case 501: return .ok(.unsupported(body?.error))
        case 200..<300:
            if body?.state == "printed", let line = body?.line { return .ok(.printed(line)) }
            return .ok(.started)
        default: return .ok(.refused(body?.error ?? "HTTP \(http.statusCode)"))
        }
    }

    /// The keys of a `POST /api/update` answer the app shows; each read on its own.
    private struct UpdateAnswer: Decodable {
        var state: String?
        var line: String?
        var error: String?

        enum CodingKeys: String, CodingKey { case state, line, error }

        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            state = try? c.decodeIfPresent(String.self, forKey: .state)
            line = try? c.decodeIfPresent(String.self, forKey: .line)
            error = try? c.decodeIfPresent(String.self, forKey: .error)
        }
    }

    /// `POST /api/jobs/<id>/pause`, no body: cancels the pending run.
    public func pauseJob(_ jobId: String) async -> APIResult<Job> {
        await jobAction(jobId, .pause)
    }

    /// `POST /api/jobs/<id>/resume`, no body: one run from now.
    public func resumeJob(_ jobId: String) async -> APIResult<Job> {
        await jobAction(jobId, .resume)
    }

    /// `POST /api/jobs/<id>/run-now`, no body: adds one extra run, due on the next tick; the planned run keeps its time.
    public func runJobNow(_ jobId: String) async -> APIResult<Job> {
        await jobAction(jobId, .runNow)
    }

    /// One job action. The routes take no body (the server answers 400 to
    /// any body). A 409 is `.error(<server line>)`. An id outside the
    /// `Format.jobView` allow-list never reaches the URL path.
    public func jobAction(_ jobId: String, _ action: JobAction) async -> APIResult<Job> {
        guard Format.jobView(jobId) != nil else { return .error("invalid job id") }
        return await post("api/jobs", jobId, action.rawValue, body: nil, as: Job.self)
    }

    public static func postponeBody(_ choice: LaterChoice) -> Data {
        let object: [String: String]
        switch choice {
        case .preset(let preset): object = ["preset": preset]
        case .until(let date): object = ["until": Wire.formatDate(date)]
        }
        return (try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])) ?? Data()
    }

    private func post(_ taskId: String, _ action: String, body: Data?) async -> APIResult<TaskItem> {
        await post("api/tasks", taskId, action, body: body, as: TaskItem.self)
    }

    /// `POST <collection>/<id>/<action>`; JSON headers only with a body.
    private func post<T: Decodable>(_ collection: String, _ id: String, _ action: String, body: Data?, as type: T.Type) async -> APIResult<T> {
        let url = baseURL.appendingPathComponent(collection).appendingPathComponent(id).appendingPathComponent(action)
        var req = request(url)
        req.httpMethod = "POST"
        if let body {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = body
        }
        return await send(req, as: type)
    }

    func request(_ url: URL) -> URLRequest {
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        return req
    }

    private func send<T: Decodable>(_ req: URLRequest, as type: T.Type) async -> APIResult<T> {
        // Without `allowNotFound`, `.ok` always carries a value.
        await send(req, as: type, allowNotFound: false).map { $0! }
    }

    /// With `allowNotFound`, a 404 answers `.ok(nil)`: a route the server lacks.
    private func send<T: Decodable>(_ req: URLRequest, as type: T.Type, allowNotFound: Bool) async -> APIResult<T?> {
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await transport(req)
        } catch let error as URLError where Self.offlineCodes.contains(error.code) {
            return .offline
        } catch {
            return .error(error.localizedDescription)
        }
        guard let http = response as? HTTPURLResponse else { return .error("not an HTTP response") }
        if http.statusCode == 401 { return .unpaired }
        if http.statusCode == 404, allowNotFound { return .ok(nil) }
        guard (200..<300).contains(http.statusCode) else {
            let message = (try? JSONDecoder().decode(ErrorBody.self, from: data))?.error
            return .error(message ?? "HTTP \(http.statusCode)")
        }
        if let ignored = Ignored() as? T { return .ok(ignored) }
        do {
            return .ok(try Wire.decoder().decode(T.self, from: data))
        } catch {
            return .error("unexpected answer from tidegap ui")
        }
    }

    private struct ErrorBody: Decodable { let error: String }

    /// An answer whose body is not read (a menu act's 200 or 204).
    private struct Ignored: Decodable {}

    static let offlineCodes: Set<URLError.Code> = [
        .cannotConnectToHost, .networkConnectionLost, .timedOut, .cannotFindHost, .notConnectedToInternet,
    ]
}
