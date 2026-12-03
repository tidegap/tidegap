import Darwin
import Foundation
import Testing
@testable import TidegapKit

@Suite struct EventStreamTests {
    @Test func tasksEventGivesIds() {
        var p = SSEParser()
        let events = p.feed("event: tasks\ndata: {\"ids\":[\"a\",\"b\"]}\n\n")
        #expect(events.count == 1)
        #expect(events[0].taskIds == ["a", "b"])
    }

    @Test func keepAlivesAreIgnored() {
        var p = SSEParser()
        #expect(p.feed(": keep-alive\n\n").isEmpty)
        #expect(p.feed("event: hello\ndata: {}\n\n").map(\.event) == ["hello"])
    }

    @Test func splitChunksParse() {
        var p = SSEParser()
        #expect(p.feed("event: ta").isEmpty)
        #expect(p.feed("sks\ndata: {\"ids\":[\"x\"]").isEmpty)
        let events = p.feed("}\n\n")
        #expect(events.first?.taskIds == ["x"])
    }

    @Test func crlfLinesParse() {
        var p = SSEParser()
        let events = p.feed("event: tasks\r\ndata: {\"ids\":[\"c\"]}\r\n\r\n")
        #expect(events.first?.taskIds == ["c"])
    }

    /// The server ends the stream after its hello: the app hears of the drop
    /// at once, not after the back-off before the next connect.
    @Test func streamThatEndsSignalsADropBeforeTheBackOff() async throws {
        let server = try #require(OneShotSSEServer())
        let signals = SignalLog()
        let stream = EventStream(port: server.port, token: "t") { await signals.append($0) }
        let started = Date()
        stream.start()
        defer { stream.stop() }
        while await signals.all.count < 2, Date().timeIntervalSince(started) < 1.5 {
            try await Task.sleep(nanoseconds: 10_000_000)
        }
        #expect(await signals.all == [.hello(reconnected: false), .dropped])
        #expect(Date().timeIntervalSince(started) < 1.5)
    }

    /// Only a stream that stayed up resets the back-off; one that drops right
    /// after its hello, or never says hello, waits longer each time.
    @Test func backOffResetsOnlyAfterAStreamThatStayedUp() {
        #expect(EventStream.nextAttempt(3, upFor: EventStream.stableAfter) == 1)
        #expect(EventStream.nextAttempt(3, upFor: 0.1) == 4)
        #expect(EventStream.nextAttempt(3, upFor: nil) == 4)
        #expect((1...7).map(EventStream.backOff) == [2, 4, 8, 16, 30, 30, 30])
    }
}

actor SignalLog {
    private(set) var all: [StreamSignal] = []
    func append(_ signal: StreamSignal) { all.append(signal) }
}

/// A loopback listener that answers one request with an event stream holding a
/// single `hello`, then closes the connection. Later connects are refused.
final class OneShotSSEServer: @unchecked Sendable {
    let port: Int
    private let fd: Int32

    init?() {
        let fd = socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else { return nil }
        var addr = sockaddr_in()
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = 0
        addr.sin_addr.s_addr = inet_addr("127.0.0.1")
        var len = socklen_t(MemoryLayout<sockaddr_in>.size)
        let ok = withUnsafeMutablePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                bind(fd, $0, len) == 0 && listen(fd, 1) == 0 && getsockname(fd, $0, &len) == 0
            }
        }
        guard ok else {
            close(fd)
            return nil
        }
        self.fd = fd
        self.port = Int(UInt16(bigEndian: addr.sin_port))
        Thread.detachNewThread { [fd] in
            let conn = accept(fd, nil, nil)
            close(fd)
            guard conn >= 0 else { return }
            var buf = [UInt8](repeating: 0, count: 4096)
            _ = read(conn, &buf, buf.count)
            let reply = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n"
                + "event: hello\ndata: {}\n\n"
            _ = reply.withCString { write(conn, $0, strlen($0)) }
            // End the reply, then read until the client closes, so the close
            // sends no reset that could reach the client before the hello.
            shutdown(conn, SHUT_WR)
            while read(conn, &buf, buf.count) > 0 {}
            close(conn)
        }
    }
}
