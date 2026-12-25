---
title: Launch at login in a menu bar app; offer once as a sheet, show every SMAppService status, test without real login items
date: 2026-10-30
last_updated: 2026-12-24
category: best-practices
module: apps/macos/TidegapKit/Sources/TidegapKit/LaunchAtLogin.swift, apps/macos/Tidegap (TidegapApp.swift, StatusItemController.swift, SettingsView.swift, AppModel.swift)
problem_type: best_practice
component: tooling
severity: medium
applies_when:
  - "An LSUIElement (menu bar) app asks the user something at launch"
  - "Code registers the app with SMAppService.mainApp, reads its status or opens Login Items"
  - "A test must cover login-item or defaults behavior without touching the real ones"
  - "A script replaces an app bundle that may be registered as a login item"
  - "A menu bar app is opened from the Finder, Launchpad, Spotlight or the Dock while it runs, or opens a window"
  - "An ad-hoc signed app is updated in place and must keep its permissions"
tags: [macos, smappservice, login-item, launch-at-login, lsuielement, nsalert, sheet, sigterm, reopen, activation-policy, tcc, ad-hoc]
---

# Launch at login in a menu bar app

## Context

The owner restarted the Mac. The launchd tick and channels daemons ran, the menu bar app did not. Launch at login (#107) was off by default, and it sat only in the right-click menu and in Settings, which are easy to miss. A menu click could fail without a word: the reason sat in `LaunchAtLogin.message`, which only Settings showed. PR #198 made the app ask once and made every login-item outcome visible.

## Guidance

### 1. The offer at launch is a sheet, never `runModal`

- Show it with `NSAlert.beginSheetModal(for:)` on the page window (`StatusItemController.offerLaunchAtLogin`). The app turns SIGTERM into `NSApp.terminate`, and an open `runModal` alert holds Quit and SIGTERM (`vetting-a-process-by-pid-before-signalling.md`, "SIGTERM quits like Quit"). An unanswered launch-time `runModal` would make `install.sh` escalate to SIGKILL, which skips `applicationWillTerminate` and leaves the `tidegap ui` server running. It can also hold a logout or a restart, which is the event this feature exists for.
- Record the answer only from the two buttons. Any other end of the sheet (the app quits) records nothing, so the next launch asks again. `answer(_:)` writes the flag first, then acts, so a failed `register()` is still an answer.
- `enabled` or `requiresApproval` at launch count as answered: write the flag, show nothing. `requiresApproval` means the user turned the item off in System Settings, which is a choice. There is no public API to tell a login launch from a manual one, and this rule makes it unnecessary: a login launch reads `enabled`.
- A `-home` launch (an isolated run) never offers and never writes the flag (`isolated: model.paths.homeOverride != nil`).
- Start a follow-up sheet (the approval hint, or the reason a call failed) on the next main-queue turn (`DispatchQueue.main.async`), after the first sheet has left the window. A success needs no sheet; the code relies on macOS to announce a new login item.
- The menu's own alerts stay `runModal` (KTD5). A click opens them and the user answers at once.

### 2. Map every status and show every outcome

| Status | Menu checkmark | Menu title | Click |
|---|---|---|---|
| `enabled` | on | Launch at login | `unregister()` |
| `notRegistered`, `notFound` | off | Launch at login | `register()` |
| `requiresApproval` | off | Launch at login (needs approval) | opens Login Items, calls nothing else |

- `LoginItemStatus.init(_: SMAppService.Status)` maps the four values. `@unknown default` reads as `notRegistered` (`LaunchAtLogin.swift:21`). Why that is honest: every path on it shows a result. The offer asks; a click calls `register()`; a call that leaves the item off says "Launch at login is still off. Check General > Login Items in System Settings." A fifth `.unknown` case would add a row to every switch, for a value that, per the review, no macOS from 14 to 26 returns.
- A click re-reads the state first (`menuClick()`), so the menu never acts on a stale value.
- A refused call always shows its reason: an alert from the menu, a sheet from the offer, a caption in Settings. A call that ends in `requiresApproval` shows the hint with **Open Login Items**, which calls `SMAppService.openSystemSettingsLoginItems()` through the service.
- Approval happens outside the app. Settings re-reads the state on `NSApplication.didBecomeActiveNotification` as well as on open. The menu re-reads it each time it opens.
- A failure line outlives a refresh, not a new toggle (batch 27). `LaunchAtLogin` records the status at which it set a failure line. `refresh()` keeps the line while the status still equals that one and clears it when the status changes, so a user who comes back from System Settings with nothing changed still sees why. `set(_:)` clears the line before it calls the service, so `menuClick()`, which runs `refresh()` and then `set`, returns only its own toggle's outcome. The approval hint wins over a failure line, as before.
- The connection retries what the user fixes outside the app, too (batch 27). With no token, the 60 s poll runs the connect sequence again after "tidegap not found" or "needs update" (`ConnectionState.pollMayConnect`); only "revoked" waits for **Reconnect**. A login-shell answer with a `PATH` and no `tidegap` counts as a failed lookup, so the login shell is asked again at most once a minute, and its `PATH` serves meanwhile.

### 3. Test without the real login items or defaults

- `LoginItemService` is a protocol with `status`, `register()`, `unregister()` and `openSystemSettings()`. `MainAppLoginItem` is the only real one. No view calls `SMAppService`; the app target does not import `ServiceManagement`.
- The offer's flag storage is injected: `isAnswered` and `markAnswered` closures. The app wires them to `UserDefaults.standard` under `launchAtLoginOffered`; tests pass a local object that also counts writes.
- `SMAppService` is named in one test only, `statusMapsEverySystemValue`. `SMAppService.Status(rawValue: 99)` builds an unknown value for the `@unknown default` row.
- `FakeLoginItem.statusAfterRegister` covers a `register()` that succeeds but leaves `requiresApproval` or `notRegistered`.
- Isolation checks that must print nothing (or the one mapping test): `grep -rn UserDefaults apps/macos/TidegapKit/Tests`, `grep -rn SMAppService apps/macos/TidegapKit/Tests`, `grep -rn SMAppService apps/macos/Tidegap`.

## Why This Matters

- A launch-time `runModal` breaks the scripts and the logout that depend on Quit and SIGTERM. The failure shows only when nobody answers the prompt, which is exactly the unattended case.
- A silent login-item failure looks like "the feature does not work". The user then has no path to System Settings and no reason to read.
- A test that calls the real `SMAppService` changes the developer's login items. A test that writes `UserDefaults` changes the app's real domain.

## When to Apply

- Any prompt an `LSUIElement` app shows without a user click, not only this offer.
- Any code that reads `SMAppService` status or calls `register()`.
- A reinstall script for an app that may be a login item.

## Examples

The offer decision, all in TidegapKit (`LaunchAtLoginOffer.isDue()`):

```swift
guard !isolated, !isAnswered() else { return false }   // -home, or answered before
launchAtLogin.refresh()
switch launchAtLogin.status {
case .enabled, .requiresApproval:                      // the user already chose
    markAnswered()
    return false
case .notRegistered, .notFound:
    return true
}
```

Tests: `LaunchAtLoginTests` (`statusMapsEverySystemValue`, `menuClickInApprovalOpensSystemSettingsOnly`, `menuClickReadsTheStateFirst`, `registerThatLeavesTheItemOffSaysSo`, and others) and `LaunchAtLoginOfferTests` (`isolatedLaunchNeverOffersNorWrites` for all four statuses, `requiresApprovalAtLaunchRecordsTheOfferWithoutAsking`, `refusedRegisterReturnsTheReasonAndStillRecords`, and others).

## A menu bar app is still opened like any app (#437)

The belief was "an `LSUIElement` app is used through its status item only". A user clicked the app in the Finder while it ran, and nothing happened. macOS sends a running app a reopen event on a Finder, Launchpad, Spotlight or Dock click, and the app had no `applicationShouldHandleReopen`. With the page window open, the app also stayed an accessory: no Dock icon, no Cmd-Tab entry, and the menu bar showed the name of the app behind it. To the user the app looked invisible.

- **Answer the reopen.** `applicationShouldHandleReopen` shows the page window, as a left click on the status item does, and returns `false`.
- **Run as a regular app while a window is open.** `AppPresence.policy(for:)` in TidegapKit is a pure function with tests: `regular` while the page or the settings window is visible or miniaturized (its Dock tile holds it), `accessory` otherwise. `StatusItemController.updatePresence` is the one place that applies it. A window being shown counts as open before it is ordered front, and a closing window counts as closed. Set the policy BEFORE `NSApp.activate()`, so the activation goes to a regular app.
- **Tell a login launch from a user launch.** `LaunchWindowRule.showsWindow` reads the launch Apple event: `kAEOpenApplication` with `keyAEPropData` = `keyAELaunchedAsLogInItem` is a login launch and stays silent (no window, and no launch-at-login offer either; the review found that the offer still opened at login). Read the event in `applicationDidFinishLaunching`, while it is still the current Apple event. No event at all counts as a user launch, the safe side.
- **A regular app needs a main menu.** SwiftUI builds its own main menu; the app adds its missing items (Settings…, Reload) into those menus by action, idempotently.

The review could not prove these without a real session, so they are QA steps on the installed copy: a silent launch at a real login; the menu bar after Cmd-W and then a status item click, when the app is still active at the switch to `regular` (a stale menu bar is possible and not fixed; `NSApp.deactivate()` was rejected because Apple says not to call it normally); the menus after a reopen; the Finder click itself. `lsappinfo info -only ApplicationType` reads `Foreground` with the window open and `UIElement` after Cmd-W. Tests: `AppPresence` and `LaunchWindowRule` cases in TidegapKit; the app-target wiring (`updatePresence`, the menu additions, the Apple event read) has no test.

## A line that states a cause checks the cause (#455)

After an update, the menu shows "Launch at Login went off with the update" when launch at login was on before the new version and is off now (`LoginItemLapse` in `LaunchAtLogin.swift`). The first version showed it also when the user had turned the setting off himself, so the line blamed the update for his own choice. Now "was on" is cleared when the user turns it off, in the app or in System Settings, and the line shows only when the app can tell the update caused it. A user-facing line that names a cause must check that cause, not only the effect.

## Open

- **Does a registration survive `install.sh`?** Not known as of 2026-10-30. `install.sh` deletes `~/Applications/Tidegap.app` and copies a new ad-hoc build to the same path, with the same bundle id `com.tidegap.mac`. An ad-hoc build has no team identifier and gets a new signature on each build. It is not documented whether the login-item record follows the bundle id, the path or the signature. How to check, after launch at login is on:
  1. Run `apps/macos/scripts/install.sh` again (no `-home`).
  2. No offer sheet appears (`defaults read com.tidegap.mac launchAtLoginOffered` prints `1`).
  3. The right-click **Launch at login** has a checkmark, and Settings > App shows the toggle on. Both read `SMAppService.mainApp.status`, so this is the status after the reinstall.
  4. Restart and log in: the menu bar item appears without a click.
  A lost checkmark means the reinstall dropped the registration. Then the "register at every launch when the stored choice is on" option, rejected in the plan, needs a new look. Record the result here.
- **An ad-hoc update does not keep privacy grants (partly settled 2026-12-24).** The first draft of the updates plan assumed that replacing the bundle keeps the app's permissions. Its recheck corrected that: macOS records the designated requirement with each privacy grant, and the designated requirement of ad-hoc signed code is tied to that version of the code (Apple TN3127). Each ad-hoc build is a new identity to the privacy database, so a grant keyed to it is asked again; only a stable signing identity (a Developer ID) keeps it. See `docs/plans/2026-12-24-updates-plan.md`, KTD12 and "Unverified claims". Still not verified: whether notification permission and the login item follow the bundle id, the path or the designated requirement, and whether `open` of a replaced bundle starts the new code. The check above stays the way to find out; a CI runner holds no grant, so it runs on a real Mac.
- **Quit with the offer sheet open** (plan U5 step 2): expected to go through, not yet checked on a real Mac.
- `NSApp.activate(ignoringOtherApps:)` before the menu alerts is deprecated on macOS 14 (review P3, not fixed). It matches the other alerts in `StatusItemController`, and the build shows no warning from it.

## Related

- PR #198; plan `docs/plans/2026-10-30-1642-feat-macos-launch-at-login-plan.md`.
- `vetting-a-process-by-pid-before-signalling.md`: SIGTERM quits like Quit, and the `install.sh` stop sequence.
- `../logic-errors/login-shell-query-that-ignores-sigterm.md`: a login launch with a slow login shell.
