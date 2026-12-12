import AppKit
import SwiftUI
import TidegapKit

/// App Settings (U44): the Kit's `AppSettingsForm` on the stored settings,
/// launch at login and the connection.
struct SettingsView: View {
    @Environment(AppModel.self) private var model
    @AppStorage(SettingsKey.command) private var command = ""
    @AppStorage(SettingsKey.port) private var port = 0
    @AppStorage(SettingsKey.notifyFinished) private var notifyFinished = true
    @AppStorage(SettingsKey.notifyCleanWindow) private var notifyCleanWindow = true
    /// The command this Mac finds without an override, read when the window opens.
    @State private var found: (path: String, version: String?)?

    var body: some View {
        AppSettingsForm(
            command: $command,
            port: Binding(
                get: { port == 0 ? "" : String(port) },
                set: { port = Int($0.trimmingCharacters(in: .whitespaces)) ?? 0 }
            ),
            launchAtLogin: Binding(get: { launchAtLogin.isOn }, set: { launchAtLogin.set($0) }),
            notifyFinished: $notifyFinished,
            notifyCleanWindow: $notifyCleanWindow,
            input: AppSettingsInput(
                connection: model.state, hasToken: model.controller.token != nil, found: found,
                loginStatus: launchAtLogin.status, loginMessage: launchAtLogin.message
            ),
            actions: AppSettingsActions(
                applyAndRetry: { model.retry() },
                reconnect: { model.reconnect() },
                forgetToken: { model.forgetToken() },
                openLoginItems: { launchAtLogin.openSystemSettings() }
            )
        )
        .onAppear { launchAtLogin.refresh() }
        .task(id: command) { found = command.isEmpty ? await model.foundCommand() : nil }
        // Back from System Settings: the toggle follows an approval made there.
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in
            launchAtLogin.refresh()
        }
        .fixedSize(horizontal: false, vertical: true)
    }

    private var launchAtLogin: LaunchAtLogin { model.launchAtLogin }
}
