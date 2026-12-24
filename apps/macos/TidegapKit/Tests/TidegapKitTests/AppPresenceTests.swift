import Foundation
import Testing
@testable import TidegapKit

/// The launch window rule and the activation policy rule of the Mac app.
@Suite struct AppPresenceTests {
    /// 'oapp', 'lgit' and 'odoc' as the Apple Event Manager writes them.
    let openApplication: UInt32 = 0x6F61_7070
    let loginItem: UInt32 = 0x6C67_6974
    let openDocuments: UInt32 = 0x6F64_6F63

    // MARK: Launch window

    @Test func aLaunchByTheUserShowsTheWindow() {
        // Finder, Launchpad or Spotlight: an open event without the login item mark.
        #expect(LaunchWindowRule.showsWindow(arguments: ["Tidegap"], eventID: openApplication, launchProperty: nil))
        // The binary started directly: no Apple event at all.
        #expect(LaunchWindowRule.showsWindow(arguments: ["Tidegap"], eventID: nil, launchProperty: nil))
        // An isolated run follows the same rule.
        #expect(LaunchWindowRule.showsWindow(arguments: ["Tidegap", "-home", "/tmp/x"], eventID: openApplication, launchProperty: nil))
    }

    @Test func aLaunchAtLoginStaysSilent() {
        #expect(!LaunchWindowRule.showsWindow(arguments: ["Tidegap"], eventID: openApplication, launchProperty: loginItem))
        #expect(!LaunchWindowRule.showsWindow(arguments: ["Tidegap", "-home", "/tmp/x"], eventID: openApplication, launchProperty: loginItem))
    }

    @Test func theLoginItemMarkCountsOnlyOnTheOpenEvent() {
        #expect(LaunchWindowRule.showsWindow(arguments: ["Tidegap"], eventID: openDocuments, launchProperty: loginItem))
    }

    @Test func showWindowArgumentAlwaysShowsTheWindow() {
        #expect(LaunchWindowRule.showsWindow(arguments: ["Tidegap", "--show-window"], eventID: openApplication, launchProperty: loginItem))
        #expect(LaunchWindowRule.showsWindow(arguments: ["Tidegap", "--show-window"], eventID: nil, launchProperty: nil))
    }

    // MARK: Activation policy

    func window(visible: Bool = false, miniaturized: Bool = false) -> AppPresence.Window {
        AppPresence.Window(isVisible: visible, isMiniaturized: miniaturized)
    }

    @Test func noOpenWindowIsAMenuBarApp() {
        #expect(AppPresence.policy(for: []) == .accessory)
        // Both windows exist but are closed or ordered out.
        #expect(AppPresence.policy(for: [window(), window()]) == .accessory)
    }

    @Test func anyOpenWindowIsARegularApp() {
        #expect(AppPresence.policy(for: [window(visible: true)]) == .regular)
        // The settings window alone keeps the Dock icon after the page window closes.
        #expect(AppPresence.policy(for: [window(), window(visible: true)]) == .regular)
        #expect(AppPresence.policy(for: [window(visible: true), window(visible: true)]) == .regular)
    }

    @Test func aMiniaturizedWindowCountsAsOpen() {
        #expect(AppPresence.policy(for: [window(miniaturized: true)]) == .regular)
        #expect(AppPresence.policy(for: [window(miniaturized: true), window()]) == .regular)
    }
}
