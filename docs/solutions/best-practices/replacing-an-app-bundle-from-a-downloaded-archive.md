---
title: "Replacing an app bundle from a downloaded archive: check links on the folder that moves as the kernel resolves them, prove the bundle is the user's before the download, stage before the quit"
date: 2026-12-25
last_updated: 2026-12-28
category: best-practices
module: packages/cli/src/update/archive.ts (fetchAndUnpack, treeProblem, realOf), packages/cli/src/update/app.ts (bundlePathOk, userMayReplace, readAppProcess, openApp, startNewApp, reopen, prepareSwap, install), packages/cli/src/update/extension.ts
problem_type: best_practice
component: tooling
severity: high
applies_when:
  - "Code unpacks a downloaded zip or tarball and moves a folder from it into place"
  - "An archive can carry symlinks (ditto, tar and unzip restore them)"
  - "Code replaces an installed app or folder that a recorded file (pid, path) names"
  - "An update must quit a running app before it can replace it"
  - "Code runs `open` on a macOS app right after that app quit"
tags: [update, macos, app-bundle, zip, ditto, symlink, realpath, path-traversal, ownership, uid, process-file, quit, staging, swap-order, launchservices, open, procnotfound]
---

# Replacing an app bundle from a downloaded archive

## Context

`tidegap update --app` (#455) downloads the Mac app's release zip, checks its SHA-256 against the hash this CLI records, unpacks it with `ditto`, quits the running app, swaps `Tidegap.app` by renames (the earlier one stays as `Tidegap.app.prev`) and opens it again. `--extension` does the same for the browser extension's folder. The work unit passed its tests and a simplify pass. The first review round found that the link check looked at the wrong folder, that any bundle with the right bundle id could be replaced, and that a failure that could be known early came after the quit. Round 2 confirmed the fixes. Tests: `packages/cli/test/update-app.test.ts`.

## The link check runs on the folder that moves, and resolves links as the kernel does

- **The wrong belief: a check of the unpack folder covers the bundle inside it.** The first `treeProblem` walked the unpack folder. A link `Tidegap.app/x -> ..` points to the unpack folder, so it passed. But only `Tidegap.app` moves into the user's Applications folder; after the move that link points to whatever sits next to the app. The check now runs on `join(tree, spec.moves)`, the folder that moves (`fetchAndUnpack`).
- **The wrong belief: a link is safe when its text resolves inside the folder.** A link whose text stays inside can escape through a second link: `a -> b/..` where `b` is itself a link to another folder. `path.resolve` treats `..` as text; the kernel applies `..` after it follows `b`. `treeProblem` now refuses a link when its target is absolute, when its text resolves outside, or when `realpathSync.native` of the link resolves outside or not at all. The JavaScript `realpathSync` resolves `..` as text too; the native call resolves it as the file system does.
- **Why it matters here.** A zip can carry symlinks, and `ditto` restores them. The hash anchors the archive to the release, but a check that the release itself cannot hurt the user's folders is cheap and does not depend on the release pipeline staying clean.
- **The walk never descends into a link**, so it ends on any tree, and it counts entries against a limit. An entry that is not a file, a folder or a link is refused.

## "A bundle with our bundle id" is not "our app at a path the user owns"

- **The wrong belief: the right bundle id makes a bundle safe to quit and replace.** The worker reads the app's process file (pid, start time, bundle path, version) and first accepted any bundle at that path whose `CFBundleIdentifier` matched. Anyone who can write the process file could then point the update at another folder with a copy of the app, and a bundle in a folder the user cannot write would fail only after the download, at the swap.
- **The rule now, all checked BEFORE the download** (`runAppUpdate`): the recorded path is absolute, normalized, has no trailing `/` and no line break or NUL, and names a `*.app` folder (`bundlePathOk`; a process file that fails it is ignored). The bundle has an `Info.plist` and the Tidegap bundle id. And it is a real folder, not a link, that this user owns, in a folder this user can write (`userMayReplace`: `lstat`, `uid`, `access(W_OK)` on the parent). A root-owned bundle in `/Applications` is refused with a sentence before anything is downloaded.
- **A process is the app only by its vetted record.** The quit goes only to a recorded pid that started when the record says and runs the bundle's executable (`appAlive`); any other process that runs the bundle's executable stops the update with a sentence (`pidsFrom`). See `vetting-a-process-by-pid-before-signalling.md`.
- **The first update of an older app is a hand step.** An app from before the process file cannot be named safely, so the command refuses and its sentence gives the step: quit the app from its menu, then run the command again (`appRunningUnrecorded`). A real update from such a version went exactly that way; the next one quit the app by itself.

## Everything that can refuse refuses while the app still runs

- **The wrong belief: quit first, then prepare the swap.** The first order quit the app, then moved the new bundle next to it. A move that failed (the Tidegap home and the app on two disks, which `rename` refuses with `EXDEV`; a folder the user cannot write) left the user's app closed with nothing new to open. Simplify by hand found one such case; review found the rest.
- **The order now:** download, hash, unpack, link check, bundle id and version of the new bundle, the running-process check, then `prepareSwap` moves the new bundle to `.Tidegap.app.update` next to the app (same volume, so the swap is renames). Only then does the app get its quit. A leftover `.older` no longer blocks: next to a backup it goes, with no backup it becomes the backup again.
- **After the quit, a failure says whether the app is open again.** A swap that stops puts the earlier bundle back and opens it. A new app that runs but does not report its version is never removed, because a process runs from it (`appUnproven`).
- **General rule.** When an update must take something away from the user (quit an app, stop a service), list every check and every move that can fail, and put each one before that step unless it truly needs the step. What is left after the step is only renames.

## A pid that ended is not an app that macOS forgot

- **The wrong belief: when the old pid is gone, `open` starts the new bundle.** LaunchServices keeps its own list of running apps and drops an entry a moment after the process ended: about 20 ms in one update, about 200 ms in another on a busy Mac. An `open` in that gap logs "matched already running application", sends its event to the dead process and fails with error -600 (`procNotFound`). Nothing is started and nothing is pending.
- **Three clocks, not one.** The recorded pid, the process list and the launch service's list each drop an app at their own time. The process list says when the bundle may be replaced. Only the answer of `open` says whether macOS is ready to start it again.
- **One good run did not prove the launch.** The same code had updated the app on the same Mac about two hours earlier: there the old entry went 22 ms before `open` asked. A step that follows a quit is a race, so a real run that passes shows only who won. What proves the cure is a run where the refusal happens: the log of the first real update with the fix shows one refused `open`, one accepted `open`, and an update that ended after 2 seconds.
- **The second fault hid the first: the result of `open` was ignored.** The update waited 30 seconds for an app that nothing started, rolled back, and said that the new app "did not report its version". A longer wait would not have helped. A slow first launch (Gatekeeper, a loaded Mac) was the obvious guess; the unified log killed it, with no check of the new app in those 30 seconds.
- **The rule now** (`openApp`): a refused `open` is asked again with growing pauses, whatever its text says, and the last refusal goes into the sentence. All attempts share one time limit with the wait for the report. Every `open` counts, also the one that brings the earlier app back.
- **The restore never races a launch.** `open` returns after the process was started or refused, so after an exit nothing is left behind it. An `open` that hit the time limit has no exit code; its launch may still come, so the new bundle stays (`appUnproven`).
- **Exit 0 of `open` is not a running app.** It says that macOS started the process; an app that ends at once gives the same exit 0. "Open again" is said only when `ps` shows a process of the bundle (`reopen`).
- **"The lookup failed" is not "the process ended".** The first wait for the quit asked `ps` for the old pid; a `ps` that failed under load read as a quit, and the swap went on under a running app. The wait now needs a full process list that answers and shows no process of the bundle, which also finds a copy that was opened again meanwhile. The same rule guards every restore.
- **"No line matched" is not "no process" either.** With no UTF-8 locale (a process that launchd started has none) `ps` prints each non-ASCII byte escaped (`M-CM-)` for é), so an app in a folder with such a name never matched and counted as ended. The list is read with `LC_ALL=en_US.UTF-8`, and both paths are compared in NFC (`pidsFrom`).
- **How to look.** `log show --info --debug` for the time window, filtered on the bundle id, `CoreServicesUIAgent` and `launchservicesd`: the "Launch failed in CSUI" line has the error, its activity id (`--style ndjson`, `activityIdentifier`) is the one of the `open` process's "Asking CSUI to launch" line, and "removing application" has the moment the old entry went. The method behind it: `../developer-experience/inspecting-a-live-install.md`, "Prove a cause from the system log".
- **General rule.** Read the result of each command that a later wait depends on. A wait that times out must say what it saw: refused, stopped, or running without a report.

## Related

- `../logic-errors/a-backup-goes-only-after-its-replacement-is-proven.md`: the runtime folder swap; the same backup order, and removes after the outcome.
- `files-at-agent-chosen-paths.md`: real-folder checks by `realpath` for a path someone else chose.
- `running-npm-to-update-the-cli.md`: a remove bounded by the real path.
