# Tidegap for Mac

A menu bar app for the local `tidegap ui` server. It opens the full `tidegap ui` page in a window, shows the queue next to the menu bar icon, and sends a notification when a task finishes or a clean window starts. It is a client of the API in [`docs/spec/ui-client-api.md`](../../docs/spec/ui-client-api.md) and never reads `queue.db`. It never creates tasks: your agent does.

## Menu bar item

- **Left click** (or the keyboard activation) opens the Tidegap window. A second click hides it when it is in front; when it is behind another app, the click brings it to front.
- **Right click** or **⌃-click** opens a menu. On top, what the server says needs you: **Tasks will not run: start the background service** when the background service is off, **2 need you** with a submenu per failed or late task (Run Now, Move, Retry, Reply on Page…, Dismiss, Cancel Task…, Open on Page…), **12 new results…** (opens the Journal), and the next run. Then Open Tidegap, a **Jobs** submenu (jobs that need you first, each with Run Now, Pause or Resume, its last run and **Edit on Page…**; then **All N Jobs…** and **New Job on Page…**), **Notifications and Grid…**, **App Settings…** (⌘,), **Launch at Login**, the app's version and **Quit Tidegap** (⌘Q). The version line is grey: **Tidegap 0.34.1**, or **Tidegap 0.34.1 · tidegap CLI 0.34.2** when the attached server runs another CLI version. Above it, **Update Tidegap** when the server reports an update (see "Update the app"); a server without that report shows **Update the app…** when its CLI is newer than the app. The server writes every line of the top part and the Jobs submenu (`GET /api/view/menu`); an act it does not allow shows grey with its reason under it. Cancel, Run Now and Run Again ask the server's question first; a refused act shows the server's sentence. The app asks for the menu only while it opens: it shows the last answer at once and updates it in place. A 0.32 server keeps the older menu with its Jobs submenu. With "?" the menu names the cause and its fix (**App Settings…** or **Retry**).
- **A click on the app** in Finder, Launchpad, Spotlight or the Dock opens the window, whether the app runs or not. A launch by you shows the window; a launch at login does not. While a window is open (the page or App Settings, also when minimized), the app has a Dock icon, a ⌘-Tab entry and its own menu bar (About Tidegap, Settings…, Hide, Quit; Edit; View with Reload; Window). With no window open, it lives in the menu bar only.
- **Title.** Nothing next to the icon when nothing is queued and nothing runs. `3`: three tasks queued. `●`: a task runs; `● 2`: a task runs and two more wait. `!` in front (`!3`, `!` alone): tasks will not run (no tick daemon, no runner). `?`: no token (Reconnect in the window or Settings). `off`: no server.
- **Tooltip** (hover the icon): the clean window and region (`Clean 04:00-09:00 · US-MIDA-PJM`), the counts (`0 active · 1 unread`), the Claude limit line, and the reason tasks will not run. The window subtitle shows the clean window and the counts too. When the page is not on screen, the window shows a native state in its place: a heading, a cause and its fix. The states: connecting, the first run (pairing, with nothing to copy), the page loading, reconnecting after a lost link (**Reload**), the page not reachable (before or after it was shown; **Retry**), access revoked (**Reconnect**), `tidegap` not found or too old (**App Settings…**, **Retry**), the page did not start (the cause under **Details**; **Retry**), and the page did not load (an error answer, a failed load or a stopped web process; **Retry**). Each state leaves by itself when its cause ends: a server that answers again loads a failed page once, at most every 30 s. The first-run view shows only on a Mac with no token that never connected; the mark is `firstRunFinished:<Tidegap home>` in the app's defaults.

Requirements: macOS 14 or later, Xcode 16 or later to build, and the `tidegap` CLI 0.19 or later (or a repo build, see below).

## Build and install

```sh
apps/macos/scripts/build.sh      # ad-hoc signed Release build in apps/macos/build/Tidegap.app
apps/macos/scripts/install.sh    # builds, quits a running copy, installs to ~/Applications, opens it
```

`INSTALL_DIR=/Applications apps/macos/scripts/install.sh` installs elsewhere. Arguments after `--` go to the app (see "Launch arguments").

The build is ad-hoc signed and not notarized. Gatekeeper does not check an app you built yourself. A copy downloaded from a CI artifact needs `xattr -dr com.apple.quarantine Tidegap.app` first.

## Update the app

The app is built from this repository, so it updates from a checkout: run `git pull` there, then `apps/macos/scripts/install.sh`. The right-click menu shows the app's version above **Quit Tidegap**. When the CLI the app runs is newer than the app, the menu also shows **Update the app…**: it opens a sheet with both versions and that command, and **Copy command** puts `git pull && apps/macos/scripts/install.sh` on the pasteboard. The app downloads nothing and runs no script itself. A CLI that is older, equal or unknown shows no update line. The About panel (in the app menu while a window is open) shows the version too.

From the release after 0.36.1, the right-click menu shows **Update Tidegap** when the server's summary reports an update. Its grey line names what one click updates: this app, to the CLI's version, when the installed CLI is newer than the app; else the CLI, to the latest release (then the app, with one more click). The click sends `POST /api/update` with the app's token and `X-Tidegap-Confirm: update`. While the update runs, the item is grey and shows the server's step. When it ends, the menu keeps the server's sentence as one item for 24 hours; a click shows it in a sheet. A refusal (an update already running, a task running, too many updates, a release without archive hashes) shows the server's sentence in a sheet too; the app adds no words of its own. A server that must restart first shows the item grey with its sentence. A server older than this (no update report, or no app update behind `POST /api/update`) keeps the older **Update the app…** sheet. While `~/.tidegap/update.lock` is held (by the CLI's rule: a live holder for at most 60 seconds) or the server reports a running update, the app does not replace or restart its `tidegap ui` server, even on another CLI version.

The CLI can replace an installed app with the release archive of its own version: `tidegap update --app`. It downloads `Tidegap-macos.zip` from GitHub Releases, checks it against the SHA-256 the CLI package records, and refuses a download that carries the `com.apple.quarantine` attribute (it never removes it). It finds the running app only through `~/Library/Application Support/Tidegap/app-process.json` (see "The Mac app's process file" in [`docs/spec/ui-client-api.md`](../../docs/spec/ui-client-api.md)), asks it to quit, waits up to 10 seconds until no process runs from the bundle, keeps the earlier bundle as `Tidegap.app.prev`, opens the new one and waits for it to report its version. When macOS refuses to open it (the CLI asks 7 times in about 16 seconds), or nothing runs from it after 30 seconds, the earlier bundle goes back and opens (this takes up to 30 seconds more). A new app that runs, or may still start, gets up to 90 seconds in total; after that it stays, and the sentence names the backup. From the quit to the last sentence this takes at most about 140 seconds (20 for the quit, 90 for the new app, 30 for the earlier one), and up to 10 seconds more for each `ps` that does not answer. It replaces only a Tidegap bundle that you own, in a folder you can write. When the installed app already is the CLI's version, or a newer one, the command says so and changes nothing. An app that runs from the bundle but wrote no process file (an app older than this) stops the update: quit it first. Each update is new code to macOS, so macOS may ask again for the app's permissions (notifications, launch at login). The server's last sentence of the update says so; the app shows it as it is.

The app writes that process file on each launch (mode 0600, with a `-home` run under that home's `Library/Application Support/Tidegap`): its pid, the start time of its process as the kernel records it, the path of its bundle and its version. It does not delete the file on quit. A quit never waits and never asks, so the quit the update asks for goes through.

## How it connects

1. It reads its client token from `~/Library/Application Support/Tidegap/client-token` (mode 0600). On first launch it runs `tidegap clients add --name "Tidegap for Mac" --kind macos --json` and stores the token.
2. It reads `~/.tidegap/ui.json`. If the pid there is alive, runs `tidegap ui`, and reports the same `cli_version` as `tidegap --version`, it uses that server and does not stop it. An old version, or an orphan (parent launchd) started before the app, gets SIGTERM, then SIGKILL after 3 s; a pid that belongs to another program is left alone. The app then starts its own server; with no port set in Settings it first waits up to 3 s for 47821 to be free, so the browser extension still finds the new one. While connected, the app compares the two versions at most once every 5 minutes and replaces the server the same way after a runtime update.
3. Otherwise it starts `tidegap ui --no-open` itself, and stops only that child on quit or SIGTERM (`killall Tidegap`). The child writes its output to `~/Library/Logs/Tidegap/tidegap-ui.log` (`<dir>/Library/Logs/Tidegap/tidegap-ui.log` with `-home <dir>`), which each start empties. When the child does not start, the window, the tooltip and Settings show the cause: the spawn error, the 10 s time limit, or the last line the child wrote before it exited. After a Node crash that is the `Error: ...` line above the stack, not the `Node.js v...` line Node prints last.
4. After a 401 (the token was revoked) it deletes the token and waits. Only **Reconnect** in the window or in Settings creates a new one.
5. After "tidegap not found" or "Update tidegap to 0.19 or later", it looks again every minute, so an install or an update in a terminal needs no click.

The page in the window gets the same client token, so the "Connected apps" panel is hidden there. Revoke the app from the page in a browser, or with `tidegap clients revoke <id>`.

A link the app opens (a menu item, a notification) goes to the route of the page the server serves (`page` in `GET /api/summary`): `agenda/task/<id>` and `jobs/edit/<id>` become `task/<id>` and `jobs/<id>` on the old page, or on a server without the field.

A download from the page (Save on an attachment, Download avatar) opens the Mac's save panel in the Downloads folder. The window takes only a download from its own page (`127.0.0.1` on the server's port, or a `blob:` of it) and follows no redirect elsewhere. The file name is the server's, cleaned: no folder parts, no leading dot or `~`, no control or bidirectional characters, at most 200 bytes. A name that exists gets a number (`report 2.csv`); no file is replaced. The bytes go to a hidden part file in that folder and move to the name only when complete, so a stopped download leaves nothing. The app adds `TidegapMac/<version> (downloads)` to the window's user agent, so the server enables Save there.

The window paints the theme chosen in Settings › General (System, Light or Dark) from its first frame. The app keeps the last theme it heard in its defaults (`theme:<Tidegap home>`): with a kept theme the page loads at once and the answer of `GET /api/settings/appearance` only repaints, so a restart neither flashes nor waits. Only the very first start, with nothing kept, holds the page for the answer, at most 300 ms (the local answer takes about 1 ms). An `appearance` event repaints the window, its state views and the page at once, without a reload. System follows the Mac. A server without the route (0.32.0) leaves the window to the Mac, as before.

The page keeps its token in memory only. So every reload of the window (the context menu's Reload, Cmd-R, or the page's own Reload) loads a fresh link with the token and opens the view you had. When the page reports a lost token again within 30 s of a fresh link, the app checks its connection instead of reloading; a revoked token then shows **Reconnect**. See "Embedding the page" in the client API.

## Use a repo build of the CLI

Before 0.19.0 is published, the global `tidegap` (0.18) has no `clients` command, and the app shows "Update tidegap to 0.19 or later". Point the app at a repo build instead:

```sh
pnpm install --frozen-lockfile && pnpm build
defaults write com.tidegap.mac tidegapCommand "node $PWD/packages/cli/dist/index.js"
```

Or type the same command in **App Settings > tidegap > Command** and click **Apply and Retry**. The command is split into arguments on spaces; quote a path with spaces. The app runs it without a shell, with your login shell's `PATH`.

`scripts/install.sh` picks the command when neither `-tidegapCommand` nor a stored default is set: `node ~/.tidegap/runtime/cli/dist/index.js` when that file exists; else, when no `tidegap` is on `PATH`, this repo's `packages/cli/dist/index.js` (with a warning when the repo is under `~/Documents`, `~/Desktop` or `~/Downloads`). It prints which one it chose and passes it for that run only.

A repo build still reports version 0.18.0 until the release, so the app accepts a lower version when `clients list --json` works.

To update the installed runtime from this checkout, run `apps/macos/scripts/sync-runtime.sh`. It builds `@tidegap/core` and `@tidegap/cli` and copies their code into `~/.tidegap/runtime/cli` with `rsync --delete`: the CLI's `dist` and `ui`, and the `dist` and `package.json` of `node_modules/@tidegap/core`. It also sets the `version` in the runtime's `cli/package.json`, which `tidegap --version` reads. Then it restarts the channels listener (`launchctl kickstart -k`) and starts the tick without `-k`, so a run in flight is not stopped. It prints the synced commit. It refuses before the build when the runtime is missing, or when the repo names a dependency that the runtime lacks or names with another range; reinstall the runtime in that case. A dependency only the runtime lists (one the repo dropped) does not stop it. An argument or `TIDEGAP_RUNTIME_DIR` names another runtime dir. After a sync, quit and reopen the app: it replaces its `tidegap ui` server by itself only when the version changes.

## Launch arguments

| Argument | Effect |
|---|---|
| `--show-window` | opens the page window at launch, also for a launch at login |
| `-tidegapCommand "<argv>"` | the command for this run only (not saved) |
| `-port <n>` | the port of a server the app starts, for this run only |
| `-home <dir>` | uses `<dir>/.tidegap`, `<dir>/Library/Application Support/Tidegap` and `HOME=<dir>` for the child, so a test run never touches your real data |

Example of an isolated test run:

```sh
apps/macos/scripts/install.sh -- -home /tmp/tidegap-test -port 47931 \
  -tidegapCommand "node $PWD/packages/cli/dist/index.js" --show-window
```

## Launch at login

Off until you turn it on. The launchd tick and channels daemons start at login on their own; this option is only for the app.

- **The offer.** On a launch where the option is off, the app opens its window and asks "Open Tidegap at login?" in a sheet: **Launch at Login** or **Not Now**. The app keeps the answer and asks only once. If the app quits before you answer, the next launch asks again. A launch that finds the option on, or turned off in System Settings, keeps that and does not ask. A launch at login never asks, and a `-home` run never asks.
- **Right-click menu.** **Launch at Login** has a checkmark when System Settings reports it on. When Tidegap is turned off under System Settings > General > Login Items, the item reads **Launch at Login (needs approval)** and a click opens that page. A call that fails shows its reason.
- **After an update.** When the option was on before an update and the new version finds it off, the menu shows one grey line above **Launch at Login**: "Launch at Login went off with the update". The app never turns it on again by itself. The line goes when you turn the option on, and the next launch does not show it again. A `-home` run keeps no such record.
- **App Settings > App.** The same option as a toggle. It reads the state when Settings opens and when the app becomes active again, so an approval in System Settings shows at once. A hint and **Open Login Items** show when an approval is needed.

`scripts/install.sh` never registers the app as a login item; only your click does. A login launch gets no launch arguments, so a `-tidegapCommand` that `install.sh` chose for one run is absent then. Store the command in **App Settings > tidegap > Command** when the app does not find `tidegap` on its own. Turn the option off before you uninstall.

## Notifications

The app asks for permission on its first connect. If you said no, turn it on in System Settings > Notifications > Tidegap. The menu bar item works without it. Two toggles in App Settings choose the events. The app notifies on a final outcome only (a task completed, a task failed, a job's run failed), never on a retry, a start or a move, and once per outcome: what it announced is stored per Tidegap home, so a relaunch, a reconnect or an older answer repeats nothing. An outcome already read on the page or in the extension gets no notification. The server writes each notification (`notices` in `GET /api/summary`): "Task completed" with the task title and the start of its result; "Task failed" with the title and its cause; "Job run failed" with the job's name, the cause and when the job tries again. A click opens the window on that task. A failed task the server allows to retry has **Retry** and **Open**; a command task or a job's run has **Open** only, because their retry runs the command again (the window shows it and asks first). **Retry** sends one request and opens no window; a refused one shows the server's sentence in a second notification. A 0.32 server gets the older notifications: the title and the first line of the failure reason, with a Retry action that opens the window when it is refused. A clean window is scheduled as one pending notification at its start; a "cleanest hour" fallback window never notifies.

## Telegram

**Notifications and Grid…** in the right-click menu opens the page window on Settings. Connect Telegram there: paste a bot token from @BotFather, press Connect, then open the link or scan the QR code on the phone. The card shows the paired chat and whether the listener runs, and offers Send test message and Disconnect. The window uses this app's client token (kind `macos`), which may use the integrations routes; the browser and Safari extensions may not. See [Telegram](../../apps/web/content/docs/07-telegram.md).

## Safari extension

`Tidegap.app` embeds "Tidegap Safari Extension", the `safari` build of `apps/extension` (badge, popup with Later, Cancel and Run now). Safari has no notifications API for extensions, so the app's notifications cover Safari.

The build is ad-hoc signed, so Safari shows it only while unsigned extensions are allowed:

1. Install and open the app once (`apps/macos/scripts/install.sh`).
2. In Safari, turn on Settings > Advanced > "Show features for web developers".
3. Develop > Developer Settings… > "Allow unsigned extensions" (asks for your password).
4. Settings > Extensions: turn on Tidegap.
5. Open the Tidegap extension options from that pane, paste a client token (`tidegap clients add --name safari --kind extension`), and click Save. Allow access to 127.0.0.1 when Safari asks.

Safari turns "Allow unsigned extensions" off each time it quits, so repeat step 3 after every Safari launch. A persistent install needs a Developer ID build.

## Develop

```sh
swift test --package-path apps/macos/TidegapKit
xcodebuild -project apps/macos/Tidegap.xcodeproj -scheme Tidegap -configuration Release build
```

`scripts/build.sh` first runs `scripts/sync-safari-extension.sh`, which builds `apps/extension/dist/safari` with Node and copies it to `SafariExtension/Resources/` (gitignored). Run that script once before building in Xcode.

All logic lives in `TidegapKit` (discovery, launcher, token, API client, event stream, event derivation, formatting). The app target in `Tidegap/` is thin: an AppKit status item (`StatusItemController`) and SwiftUI views for the window and Settings. The project uses a synchronized folder: a new file in `Tidegap/` joins the target without editing `project.pbxproj`. `Info.plist` and `Tidegap.entitlements` are membership exceptions, so they are not copied as resources.

`MARKETING_VERSION` in `Config/Base.xcconfig` follows the lockstep version; `pnpm check:versions` fails when it differs.

## Uninstall

First turn off **Launch at Login** in the right-click menu, so no login item points at a deleted app. Then:

```sh
osascript -e 'tell application id "com.tidegap.mac" to quit'
rm -rf ~/Applications/Tidegap.app ~/Library/"Application Support"/Tidegap
defaults delete com.tidegap.mac
tidegap clients list    # then: tidegap clients revoke <id>
```
