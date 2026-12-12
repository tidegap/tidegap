import Foundation
import Testing
@testable import TidegapKit

/// A file system in memory: which names exist, what moved, what was removed,
/// and a failure to throw on the next move.
final class FakeDownloadFiles: DownloadFiles, @unchecked Sendable {
    var files: Set<URL>
    var moved: [(URL, URL)] = []
    var removed: [URL] = []
    /// Thrown by the next move.
    var moveError: Error?
    /// A name that appears right before the next move (another program saved it).
    var appearsBeforeMove: URL?

    init(_ files: Set<URL> = []) { self.files = files }

    func exists(_ url: URL) -> Bool { files.contains(url.standardizedFileURL) }

    func move(_ from: URL, to: URL) throws {
        if let appears = appearsBeforeMove {
            files.insert(appears.standardizedFileURL)
            appearsBeforeMove = nil
        }
        if let error = moveError {
            moveError = nil
            throw error
        }
        guard !exists(to) else { throw CocoaError(.fileWriteFileExists) }
        files.remove(from.standardizedFileURL)
        files.insert(to.standardizedFileURL)
        moved.append((from, to))
    }

    func remove(_ url: URL) throws {
        files.remove(url.standardizedFileURL)
        removed.append(url)
    }

    func replace(_ target: URL, with part: URL) throws {
        if let error = moveError {
            moveError = nil
            throw error
        }
        files.remove(part.standardizedFileURL)
        files.insert(target.standardizedFileURL)
        moved.append((part, target))
    }
}

/// A navigation action and its frame as KVC reads them; `frame` nil is the run-time nil frame.
final class FakeAction: NSObject {
    @objc let sourceFrame: FakeFrame?
    init(_ frame: FakeFrame?) { sourceFrame = frame }
}

final class FakeFrame: NSObject {
    @objc let securityOrigin: FakeOrigin
    init(_ origin: FakeOrigin) { securityOrigin = origin }
}

final class FakeOrigin: NSObject {
    @objc(protocol) let scheme: String
    @objc let host: String
    @objc let port: Int
    init(_ scheme: String, _ host: String, _ port: Int) { self.scheme = scheme; self.host = host; self.port = port }
}

/// Native downloads in the Mac window (U45): which download is taken, the
/// file name, the free name, and how a stopped download ends.
@Suite struct DownloadsTests {
    let server = URL(string: "http://127.0.0.1:47830/#token=secret-token")!
    let page = Downloads.Origin(scheme: "http", host: "127.0.0.1", port: 47830)
    let folder = URL(fileURLWithPath: "/tmp/tidegap-downloads-test/Chosen", isDirectory: true)

    // MARK: The user agent mark

    @Test func theMarkIsWhatTheServerLooksFor() throws {
        // `MAC_DOWNLOADS_MARK` in packages/cli/src/ui/views/actions.ts.
        let serverMark = try NSRegularExpression(pattern: #"\bTidegapMac/[\w.+-]+ \(downloads\)"#)
        for version in ["0.33.0", "1.0.0-beta.2", nil, "", "1.0 (x)/y\u{202E}"] {
            let ua = "Mozilla/5.0 AppleWebKit/605.1.15 (KHTML, like Gecko) " + Downloads.userAgentMark(version: version)
            #expect(serverMark.firstMatch(in: ua, range: NSRange(ua.startIndex..., in: ua)) != nil, "\(String(describing: version))")
        }
        #expect(Downloads.userAgentMark(version: "0.33.0") == "TidegapMac/0.33.0 (downloads)")
        #expect(Downloads.userAgentMark(version: nil) == "TidegapMac/0 (downloads)")
        #expect(Downloads.userAgentMark(version: "1.0 (x)/y") == "TidegapMac/1.0xy (downloads)")
    }

    // MARK: Accept or refuse

    @Test func onlyTheAppsOwnPageIsAccepted() {
        let taken = [
            "http://127.0.0.1:47830/api/tasks/t-1/attachments/1",
            "http://127.0.0.1:47830/tidegap-avatar.png",
            "blob:http://127.0.0.1:47830/4f1c8e7a-0000-4000-8000-000000000000",
        ]
        for text in taken {
            #expect(Downloads.accepts(URL(string: text), from: page, server: server), "\(text)")
        }
        let refused = [
            "https://127.0.0.1:47830/a.png",
            "http://127.0.0.1:47831/a.png",
            "http://localhost:47830/a.png",
            "http://example.com/a.png",
            "http://127.0.0.1:47830@example.com/a.png",
            "http://user@127.0.0.1:47830/a.png",
            "blob:http://example.com/4f1c8e7a",
            "blob:http://example.com:47830/4f1c8e7a",
            "blob:http://127.0.0.1:9/4f1c8e7a",
            "blob:https://127.0.0.1:47830/4f1c8e7a",
            "blob:null/4f1c8e7a",
            "data:text/plain,hello",
            "file:///etc/passwd",
            "about:blank",
        ]
        for text in refused {
            #expect(!Downloads.accepts(URL(string: text), from: page, server: server), "\(text)")
        }
        #expect(!Downloads.accepts(nil, from: page, server: server))
        #expect(!Downloads.accepts(URL(string: taken[0]), from: page, server: nil))
    }

    @Test func aDownloadStartedByAnotherOriginIsRefused() {
        let url = URL(string: "http://127.0.0.1:47830/tidegap-avatar.png")
        #expect(!Downloads.accepts(url, from: Downloads.Origin(scheme: "http", host: "example.com", port: 80), server: server))
        #expect(!Downloads.accepts(url, from: Downloads.Origin(scheme: "http", host: "127.0.0.1", port: 47831), server: server))
        #expect(!Downloads.accepts(url, from: nil, server: server))
    }

    @Test func noRedirectLeavesThePage() {
        #expect(Downloads.followsRedirect(to: URL(string: "http://127.0.0.1:47830/other.png"), server: server))
        #expect(!Downloads.followsRedirect(to: URL(string: "http://example.com/a.png"), server: server))
        #expect(!Downloads.followsRedirect(to: URL(string: "http://127.0.0.1:9/a.png"), server: server))
        #expect(!Downloads.followsRedirect(to: URL(string: "https://127.0.0.1:47830/a.png"), server: server))
        #expect(!Downloads.followsRedirect(to: nil, server: server))
    }

    @Test func theAnswerIsCheckedBeforeAnyByteIsWritten() {
        let ok = URLResponse(url: URL(string: "blob:http://127.0.0.1:47830/4f1c")!, mimeType: "image/png", expectedContentLength: 5_000_000_000, textEncodingName: nil)
        #expect(Downloads.check(response: ok, server: server) == nil)
        let moved = HTTPURLResponse(url: URL(string: "http://example.com/a.png")!, statusCode: 200, httpVersion: nil, headerFields: nil)!
        #expect(Downloads.check(response: moved, server: server) == .refused)
        let missing = HTTPURLResponse(url: URL(string: "http://127.0.0.1:47830/api/tasks/t/attachments/1")!, statusCode: 404, httpVersion: nil, headerFields: nil)!
        #expect(Downloads.check(response: missing, server: server) == .pageAnswered(404))
    }

    // MARK: The name

    @Test func everyBadNameIsMadeSafe() {
        let cases: [(String?, String)] = [
            ("report.pdf", "report.pdf"),
            ("../../etc/passwd", "passwd"),
            ("/Users/someone/.ssh/id_rsa", "id_rsa"),
            (#"..\..\win.ini"#, "win.ini"),
            ("a:b.txt", "b.txt"),
            ("dir/", "dir"),
            (".hidden", "hidden"),
            ("...", "download"),
            ("..", "download"),
            ("~root", "root"),
            ("~/notes.txt", "notes.txt"),
            ("report..final.txt", "report.final.txt"),
            ("a\u{202E}gnp.exe", "agnp.exe"),
            ("a\u{2066}b\u{2069}.txt", "ab.txt"),
            ("a\u{200B}b\u{FEFF}.txt", "ab.txt"),
            ("a\u{0000}b\nc\u{7F}.txt", "abc.txt"),
            ("line\u{2028}sep.txt", "linesep.txt"),
            ("  spaced .txt. ", "spaced .txt"),
            ("e\u{301}te\u{301}.txt", "été.txt"),
            ("", "download"),
            (nil, "download"),
            ("\u{202E}", "download"),
            ("Users\u{2215}me\u{2215}evil.sh", "evil.sh"),
            ("Users\u{2044}me\u{FF0F}evil.sh", "evil.sh"),
            ("C\u{FF1A}\u{FF3C}win\u{2216}evil.bat", "evil.bat"),
            ("a\u{29F8}b\u{2236}c.txt", "c.txt"),
        ]
        for (raw, safe) in cases {
            #expect(Downloads.safeName(raw) == safe, "\(String(describing: raw))")
        }
    }

    @Test func aLongNameIsCutAndKeepsItsExtension() {
        let long = Downloads.safeName(String(repeating: "a", count: 400) + ".png")
        #expect(long.utf8.count <= Downloads.maxNameBytes)
        #expect(long.hasSuffix("a.png"))
        let wide = Downloads.safeName(String(repeating: "🌊", count: 120) + ".csv")
        #expect(wide.utf8.count <= Downloads.maxNameBytes)
        #expect(wide.hasSuffix("🌊.csv"))
        let noExt = Downloads.safeName(String(repeating: "b", count: 300))
        #expect(noExt.utf8.count == Downloads.maxNameBytes)
    }

    @Test func aTakenNameGetsANumber() {
        let a = folder.appendingPathComponent("a.png")
        let a2 = folder.appendingPathComponent("a 2.png")
        let taken: Set<URL> = [a, a2]
        #expect(Downloads.freeURL(for: "a.png", in: folder) { taken.contains($0) } == folder.appendingPathComponent("a 3.png"))
        #expect(Downloads.freeURL(for: "b.png", in: folder) { taken.contains($0) } == folder.appendingPathComponent("b.png"))
        #expect(Downloads.freeURL(for: "notes", in: folder) { $0.lastPathComponent == "notes" } == folder.appendingPathComponent("notes 2"))
        #expect(Downloads.freeURL(for: "a.png", in: folder) { _ in true } == nil)
    }

    @Test func thePartFileIsHiddenInTheChosenFolder() {
        let part = Downloads.partURL(in: folder)
        #expect(part.deletingLastPathComponent().standardizedFileURL == folder.standardizedFileURL)
        #expect(part.lastPathComponent.hasPrefix("."))
        #expect(Downloads.partURL(in: folder) != part)
    }

    // MARK: The source frame (finding D of the PR17 review)

    @Test func aDownloadWithNoSourceFrameIsRefusedAndNeverCrashes() {
        let blob = URL(string: "blob:http://127.0.0.1:47830/4f1c8e7a-0000-4000-8000-000000000000")
        let framed = FakeAction(FakeFrame(FakeOrigin("http", "127.0.0.1", 47830)))
        #expect(Downloads.Origin(sourceFrameOf: framed) == page)
        #expect(Downloads.accepts(blob, from: Downloads.Origin(sourceFrameOf: framed), server: server))
        let frameless = FakeAction(nil)
        #expect(Downloads.Origin(sourceFrameOf: frameless) == nil)
        #expect(!Downloads.accepts(blob, from: Downloads.Origin(sourceFrameOf: frameless), server: server))
        #expect(Downloads.Origin(sourceFrameOf: NSObject()) == nil, "an object without the property is no frame")
        #expect(DownloadOutcome.refused.message?.line == "Tidegap saves only files from its own page. Nothing was saved.")
    }

    // MARK: Finish and stop

    @Test func aFileTheUserConfirmedToReplaceIsReplaced() {
        let part = Downloads.partURL(in: folder)
        let existing = folder.appendingPathComponent("a.png")
        let files = FakeDownloadFiles([part, existing])
        #expect(Downloads.finish(part: part, wanted: existing, replacing: true, files: files) == .saved(existing))
        #expect(files.moved.count == 1)
        #expect(files.files == [existing.standardizedFileURL])
        let failing = FakeDownloadFiles([part, existing])
        failing.moveError = CocoaError(.fileWriteNoPermission)
        #expect(Downloads.finish(part: part, wanted: existing, replacing: true, files: failing) == .writeFailed(folder: "Chosen", reason: .noPermission))
        #expect(failing.removed == [part])
        #expect(failing.exists(existing), "a failed replace leaves the old file")
    }

    @Test func aCompleteFileMovesToAFreeNameAndReplacesNothing() {
        let part = Downloads.partURL(in: folder)
        let existing = folder.appendingPathComponent("a.png")
        let files = FakeDownloadFiles([part, existing])
        let outcome = Downloads.finish(part: part, wanted: existing, files: files)
        #expect(outcome == .saved(folder.appendingPathComponent("a 2.png")))
        #expect(files.exists(existing))
        #expect(!files.exists(part))
        #expect(outcome.message == nil)
    }

    @Test func theChosenNameIsMadeSafeToo() {
        let part = Downloads.partURL(in: folder)
        let files = FakeDownloadFiles([part])
        #expect(Downloads.finish(part: part, wanted: folder.appendingPathComponent(".a\u{202E}.png"), files: files) == .saved(folder.appendingPathComponent("a.png")))
    }

    @Test func aNameTakenDuringTheMoveGetsTheNextNumber() {
        let part = Downloads.partURL(in: folder)
        let files = FakeDownloadFiles([part])
        files.appearsBeforeMove = folder.appendingPathComponent("a.png")
        #expect(Downloads.finish(part: part, wanted: folder.appendingPathComponent("a.png"), files: files) == .saved(folder.appendingPathComponent("a 2.png")))
        #expect(files.removed.isEmpty)
    }

    @Test func aFailedMoveRemovesThePartAndSaysWhy() {
        let part = Downloads.partURL(in: folder)
        let files = FakeDownloadFiles([part])
        files.moveError = CocoaError(.fileWriteOutOfSpace)
        let outcome = Downloads.finish(part: part, wanted: folder.appendingPathComponent("a.png"), files: files)
        #expect(outcome == .writeFailed(folder: "Chosen", reason: .diskFull))
        #expect(files.removed == [part])
        #expect(files.files.isEmpty)
        #expect(outcome.message?.line == "The disk is full. Nothing was saved.")
    }

    @Test func allNamesTakenFailsAndRemovesThePart() {
        let part = Downloads.partURL(in: folder)
        var taken: Set<URL> = [part, folder.appendingPathComponent("a.png")]
        for n in 2...Downloads.maxNumber { taken.insert(folder.appendingPathComponent("a \(n).png")) }
        let files = FakeDownloadFiles(taken)
        #expect(Downloads.finish(part: part, wanted: folder.appendingPathComponent("a.png"), files: files) == .writeFailed(folder: "Chosen", reason: .tooManyNames))
        #expect(!files.exists(part))
    }

    @Test func aStoppedDownloadLeavesNoPartAndNoFile() {
        let cases: [(Error, DownloadOutcome)] = [
            (URLError(.cancelled), .cancelled),
            (URLError(.networkConnectionLost), .wentAway),
            (URLError(.cannotConnectToHost), .wentAway),
            (URLError(.timedOut), .wentAway),
            (NSError(domain: NSPOSIXErrorDomain, code: Int(ENOSPC)), .writeFailed(folder: "Chosen", reason: .diskFull)),
            (CocoaError(.fileWriteNoPermission), .writeFailed(folder: "Chosen", reason: .noPermission)),
            (NSError(domain: "WebKitErrorDomain", code: 1), .failed),
        ]
        for (error, expected) in cases {
            let part = Downloads.partURL(in: folder)
            let final = folder.appendingPathComponent("a.png")
            let files = FakeDownloadFiles([part])
            #expect(Downloads.abandon(part: part, error: error, files: files) == expected, "\(error)")
            #expect(!files.exists(part))
            #expect(!files.exists(final))
        }
        // The panel was cancelled before WebKit had a destination: nothing to remove.
        let files = FakeDownloadFiles()
        #expect(Downloads.abandon(part: nil, error: URLError(.cancelled), files: files) == .cancelled)
        #expect(files.removed.isEmpty)
    }

    @Test func theWordsOfEachOutcome() {
        let cases: [(DownloadOutcome, String?, String?)] = [
            (.saved(folder.appendingPathComponent("a.png")), nil, nil),
            (.cancelled, nil, nil),
            (.refused, "Download refused", "Tidegap saves only files from its own page. Nothing was saved."),
            (.pageAnswered(404), "Download failed", "Tidegap's page answered 404. Nothing was saved."),
            (.wentAway, "Download stopped", "Tidegap's page stopped answering before the file was complete. Nothing was saved."),
            (.writeFailed(folder: "Chosen", reason: .noPermission), "Download failed", "Tidegap may not write in “Chosen”. Nothing was saved."),
            (.writeFailed(folder: "Chosen", reason: .readOnly), "Download failed", "“Chosen” is read-only. Nothing was saved."),
            (.writeFailed(folder: "", reason: .tooManyNames), "Download failed", "This folder has too many files with this name. Nothing was saved."),
            (.writeFailed(folder: "Chosen", reason: .other), "Download failed", "The file could not be written in “Chosen”. Nothing was saved."),
            (.failed, "Download failed", "The file could not be saved. Nothing was saved."),
        ]
        for (outcome, title, line) in cases {
            #expect(outcome.message?.title == title, "\(outcome)")
            #expect(outcome.message?.line == line, "\(outcome)")
        }
    }

    // MARK: On disk, in a temporary folder

    @Test func onDiskTheExistingFileStaysAndTheNewOneGetsANumber() throws {
        let dir = tempDir()
        let existing = dir.appendingPathComponent("result.csv")
        try Data("old".utf8).write(to: existing)
        let part = Downloads.partURL(in: dir)
        try Data("new".utf8).write(to: part)
        let outcome = Downloads.finish(part: part, wanted: existing, files: LocalDownloadFiles())
        let saved = dir.appendingPathComponent("result 2.csv")
        #expect(outcome == .saved(saved))
        #expect(try String(contentsOf: existing, encoding: .utf8) == "old")
        #expect(try String(contentsOf: saved, encoding: .utf8) == "new")
        #expect(!FileManager.default.fileExists(atPath: part.path))
    }

    @Test func onDiskAConfirmedReplaceSwapsTheFileInOneRename() throws {
        let dir = tempDir()
        let existing = dir.appendingPathComponent("result.csv")
        try Data("old".utf8).write(to: existing)
        let part = Downloads.partURL(in: dir)
        try Data("new".utf8).write(to: part)
        #expect(Downloads.finish(part: part, wanted: existing, replacing: true, files: LocalDownloadFiles()) == .saved(existing))
        #expect(try String(contentsOf: existing, encoding: .utf8) == "new")
        #expect(try FileManager.default.contentsOfDirectory(atPath: dir.path) == ["result.csv"])
    }

    @Test func onDiskAStoppedDownloadRemovesItsPart() throws {
        let dir = tempDir()
        let part = Downloads.partURL(in: dir)
        try Data("half".utf8).write(to: part)
        #expect(Downloads.abandon(part: part, error: URLError(.networkConnectionLost), files: LocalDownloadFiles()) == .wentAway)
        #expect(try FileManager.default.contentsOfDirectory(atPath: dir.path).isEmpty)
    }
}
