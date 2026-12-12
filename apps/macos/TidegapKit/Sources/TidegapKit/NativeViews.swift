import AppKit
import SwiftUI

/// One window state in place of the page: a heading, the cause, the fix. It is
/// opaque, so a web view still loading under it never shows a blank document.
/// Every text is a plain `Text` string, never markup.
public struct WindowStateView: View {
    let message: WindowMessage
    let icon: NSImage?
    let onFix: (WindowFix) -> Void

    public init(message: WindowMessage, icon: NSImage? = nil, onFix: @escaping (WindowFix) -> Void) {
        self.message = message
        self.icon = icon
        self.onFix = onFix
    }

    public var body: some View {
        VStack(spacing: 0) {
            if message.showsIcon, let icon {
                Image(nsImage: icon).resizable().frame(width: 48, height: 48).accessibilityHidden(true)
                    .padding(.bottom, 10)
            } else if message.busy {
                ProgressView().controlSize(.small).padding(.bottom, 8)
                    .accessibilityLabel("Working")
            }
            Text(verbatim: message.heading)
                .font(.system(size: 14, weight: .semibold))
                .accessibilityAddTraits(.isHeader)
                .padding(.bottom, 2)
            Text(verbatim: message.line)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            if let details = message.details {
                DisclosureGroup {
                    Text(verbatim: details)
                        .font(.system(size: 11.5))
                        .foregroundStyle(.secondary)
                        .textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                } label: {
                    Text("Details").font(.system(size: 11.5)).foregroundStyle(.secondary)
                }
                .frame(maxWidth: 300)
                .padding(.top, 6)
            }
            if !message.fixes.isEmpty {
                HStack(spacing: 8) {
                    ForEach(message.fixes, id: \.self) { fix in
                        if fix == message.fixes.last {
                            Button(fix.title) { onFix(fix) }.keyboardShortcut(.defaultAction)
                        } else {
                            Button(fix.title) { onFix(fix) }
                        }
                    }
                }
                .padding(.top, 12)
            }
        }
        .font(.system(size: 13))
        .multilineTextAlignment(.center)
        .padding(.horizontal, 24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color(nsColor: .windowBackgroundColor))
        .accessibilityElement(children: .contain)
    }
}

/// What the App Settings form reads besides its bindings.
public struct AppSettingsInput {
    public var connection: ConnectionState
    public var hasToken: Bool
    /// The command found when the field is empty: its path and version.
    public var found: (path: String, version: String?)?
    public var loginStatus: LoginItemStatus
    public var loginMessage: String?

    public init(connection: ConnectionState, hasToken: Bool, found: (path: String, version: String?)?, loginStatus: LoginItemStatus, loginMessage: String?) {
        self.connection = connection
        self.hasToken = hasToken
        self.found = found
        self.loginStatus = loginStatus
        self.loginMessage = loginMessage
    }
}

/// The App Settings acts.
public struct AppSettingsActions {
    public var applyAndRetry: () -> Void
    public var reconnect: () -> Void
    public var forgetToken: () -> Void
    public var openLoginItems: () -> Void

    public init(applyAndRetry: @escaping () -> Void, reconnect: @escaping () -> Void, forgetToken: @escaping () -> Void, openLoginItems: @escaping () -> Void) {
        self.applyAndRetry = applyAndRetry
        self.reconnect = reconnect
        self.forgetToken = forgetToken
        self.openLoginItems = openLoginItems
    }
}

/// The App Settings window: a grouped form, 520 pt wide. The fields have one
/// width and one right edge; an unavailable control stays visible, disabled,
/// with the reason in its caption.
public struct AppSettingsForm: View {
    @Binding var command: String
    @Binding var port: String
    @Binding var launchAtLogin: Bool
    @Binding var notifyFinished: Bool
    @Binding var notifyCleanWindow: Bool
    let input: AppSettingsInput
    let actions: AppSettingsActions
    @State private var confirmForget = false

    /// The width of every text field.
    public static let fieldWidth: CGFloat = 220

    public init(
        command: Binding<String>, port: Binding<String>, launchAtLogin: Binding<Bool>,
        notifyFinished: Binding<Bool>, notifyCleanWindow: Binding<Bool>,
        input: AppSettingsInput, actions: AppSettingsActions
    ) {
        _command = command
        _port = port
        _launchAtLogin = launchAtLogin
        _notifyFinished = notifyFinished
        _notifyCleanWindow = notifyCleanWindow
        self.input = input
        self.actions = actions
    }

    public var body: some View {
        Form {
            Section("tidegap") {
                LabeledContent {
                    TextField("Command", text: $command, prompt: Text(verbatim: AppSettingsWords.commandPrompt))
                        .labelsHidden().textFieldStyle(.roundedBorder).multilineTextAlignment(.leading).frame(width: Self.fieldWidth)
                } label: {
                    labelled("Command", AppSettingsWords.commandCaption(override: command, found: input.found))
                }
                LabeledContent {
                    TextField("Port", text: $port, prompt: Text(verbatim: AppSettingsWords.portPrompt))
                        .labelsHidden().textFieldStyle(.roundedBorder).multilineTextAlignment(.leading).frame(width: Self.fieldWidth)
                        .help("The port of a server this app starts. Empty: the default.")
                } label: {
                    Text("Port")
                }
            }
            Section("App") {
                Toggle(isOn: $launchAtLogin) {
                    labelled("Launch at login", AppSettingsWords.launchCaption(status: input.loginStatus, message: input.loginMessage))
                }
                if input.loginStatus == .requiresApproval {
                    LabeledContent {
                        Button("Open Login Items", action: actions.openLoginItems)
                    } label: {
                        Text("Login Items")
                    }
                }
            }
            Section("Notifications") {
                Toggle("A task finishes or fails", isOn: $notifyFinished)
                Toggle("A clean window starts", isOn: $notifyCleanWindow)
            }
            Section("Connection") {
                connectionLine
                LabeledContent {
                    Button("Apply and Retry", action: actions.applyAndRetry)
                } label: {
                    labelled("Apply and retry", AppSettingsWords.applyCaption)
                }
                LabeledContent {
                    Button("Reconnect", action: actions.reconnect)
                } label: {
                    labelled("Reconnect", AppSettingsWords.reconnectCaption)
                }
                LabeledContent {
                    Button(role: .destructive) { confirmForget = true } label: {
                        Text("Forget Token…").foregroundStyle(input.hasToken ? Color.red : Color.secondary)
                    }
                    .disabled(!input.hasToken)
                    // VoiceOver reads the reason on the disabled button too, not only in the caption.
                    .accessibilityHint(input.hasToken ? "" : AppSettingsWords.forgetUnavailable)
                } label: {
                    labelled("Forget token", input.hasToken ? AppSettingsWords.forgetCaption : AppSettingsWords.forgetUnavailable)
                }
            }
        }
        .formStyle(.grouped)
        .confirmationDialog(AppSettingsWords.forgetConfirmTitle, isPresented: $confirmForget) {
            Button("Forget Token", role: .destructive, action: actions.forgetToken)
        } message: {
            Text(AppSettingsWords.forgetCaption)
        }
        .frame(width: 520)
    }

    private var connectionLine: some View {
        let (tone, text) = AppSettingsWords.connection(input.connection)
        return HStack(alignment: .firstTextBaseline, spacing: 6) {
            Text("●").foregroundStyle(color(tone)).accessibilityHidden(true)
            Text(verbatim: text).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
        }
        .accessibilityElement(children: .combine)
    }

    private func color(_ tone: AppSettingsWords.Tone) -> Color {
        switch tone {
        case .ok: return Color(nsColor: .systemGreen)
        case .working: return Color(nsColor: .systemOrange)
        case .problem: return Color(nsColor: .systemRed)
        }
    }

    private func labelled(_ title: String, _ caption: String?) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(title)
            if let caption {
                Text(verbatim: caption).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
        }
    }
}

extension FirstRunSheet {
    /// The sheet as an `NSAlert`; the app begins it on the page window.
    @MainActor
    public func alert() -> NSAlert {
        let alert = NSAlert()
        alert.alertStyle = warning ? .warning : .informational
        alert.messageText = title
        alert.informativeText = text ?? ""
        for (index, title) in buttons.enumerated() {
            let button = alert.addButton(withTitle: title)
            if index == 1 { button.keyEquivalent = "\u{1b}" }
        }
        return alert
    }
}
