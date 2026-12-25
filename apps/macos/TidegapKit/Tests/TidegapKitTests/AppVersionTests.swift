import Foundation
import Testing
@testable import TidegapKit

/// The release comparison behind the update hint and the server vetting.
@Suite struct AppVersionTests {
    @Test func partsCompareAsNumbers() {
        #expect(AppVersion.isNewer("0.34.10", than: "0.34.9"))
        #expect(!AppVersion.isNewer("0.34.9", than: "0.34.10"))
        #expect(AppVersion.isNewer("0.35.0", than: "0.34.99"))
        #expect(AppVersion.isNewer("1.0", than: "0.99.99"))
        #expect(!AppVersion.isNewer("0.34", than: "0.34.0"))
        #expect(!AppVersion.isNewer("0.34.1", than: "0.34.1"))
    }

    @Test func aPrereleaseIsOlderThanItsRelease() {
        #expect(AppVersion.isNewer("0.20.0", than: "0.20.0-rc.1"))
        #expect(!AppVersion.isNewer("0.20.0-rc.1", than: "0.20.0"))
        #expect(AppVersion.isNewer("0.20.0-rc.2", than: "0.20.0-rc.1"))
        #expect(AppVersion.isNewer("0.20.0-rc.10", than: "0.20.0-rc.9"))
        #expect(AppVersion.isNewer("0.20.1-rc.1", than: "0.20.0"))
    }

    @Test func aTextThatIsNoVersionIsNeverNewer() {
        for text in ["", "abc", "unknown", "v0.35.0", "0.35.x", "0..35", "0.35.0-", "-rc.1", " 0.35.0"] {
            #expect(!AppVersion.isNewer(text, than: "0.34.1"), "\(text)")
            #expect(!AppVersion.isNewer("0.34.1", than: text), "\(text)")
        }
        #expect(!AppVersion.isNewer(nil, than: "0.20.0"))
        #expect(!AppVersion.isNewer("0.20.0", than: nil))
    }

    @Test func theAlertNamesBothVersionsAndTheCommand() {
        let words = AppVersion.updateAlert(app: "0.34.1", cli: "0.34.2")
        #expect(words.title == "Update the app")
        #expect(words.body == "This app is Tidegap 0.34.1, and the tidegap CLI is 0.34.2. "
            + "This tidegap ui cannot update the app. If you built the app from the Tidegap repository, "
            + "run this command in the root folder of your checkout: git pull && apps/macos/scripts/install.sh")
        // The copied command runs only where the sentence says: the checkout's root folder.
        #expect(words.body.hasSuffix("root folder of your checkout: " + AppVersion.updateCommand))
        #expect(AppVersion.updateCommand == "git pull && apps/macos/scripts/install.sh")
    }
}
