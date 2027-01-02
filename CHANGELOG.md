# Changelog

All notable changes to Tidegap (called Ebb AI until 0.17) will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **`tidegap status` shows the work of the tick.** It shows the last complete pass (`Last pass:`), each live run with its start (`Running:`), and a tick process that gave no sign of life for 2 minutes, with its pid (`Tick:`). `--json` has them as `last_pass_at`, `live_runs` and `silent_tick`.
- **`tidegap queue cancel <id> --release`.** It frees a run whose end cannot be proved, so that it no longer holds back its job or a retry of its task. It also cancels the task when that is still open. `tidegap status` names such a run, its process and this command (`held_runs` in `--json`). It signals no process, and it is refused while a tick still runs or stops the work.

- **A due task that waits says what it waits for.** `tidegap queue list`, `queue show`, `jobs list`, `jobs show`, `tidegap status`, the page, the browser extension, the chat commands and the MCP tools show it: `waits for a run slot: 1 of 1 in use`, or `waits for the earlier run of this task to stop`. Before, the page and the extension said that it starts within 5 minutes. The page shows the new text when a run starts or ends, without a reload.
- **A cancelled task whose run has not ended yet shows `stopping`.** Before, it looked ended.

### Changed

- **A long run is no longer a problem by itself.** `tidegap status` and the page warn only when a due task is past its deadline and no run slot is free. The warning names the oldest run in the way and the command that cancels it.
- **Schedules, planning and batch work go on while a long task runs.** Before, one long run held all of them until it ended. Due tasks still run one at a time.
- **One tick process stays while work is left.** It ends when no run, no message and no newly due task is left. A `tidegap tick` beside it says that another tick process is running, and starts nothing.
- **`tidegap tick` prints each start and each result when it happens.** Before, it printed them at the end. A carbon budget alert is also printed at once.
- **`tidegap tick --once` exits 130 after Ctrl-C and 143 after SIGTERM.** It stops its command or provider call and records it first. A `claude` run finishes first, as with `--daemon`; the tick says that it waits, and a second Ctrl-C ends both. `--daemon` still exits 0.
- **`tidegap update` and `tidegap install` need a moment when no task runs.** `update` changes nothing while a task runs, names the task, and asks you to run it again later. `install` writes its files, but on macOS it does not reload the tick service then. Both also hold back when the ledger cannot be read, and no tick can start a task until they are done.
- **A `claude` run that prints more than 32 MiB is stopped and fails with a clear error.** Before, its output had no limit in memory.

### Fixed

- **A tick that hangs ends itself.** After 10 minutes without a sign of life it writes one line to the log and ends, and the next start goes on with the work. Sleep does not count. When no pass succeeds for 10 minutes, the log says so, and a tick with no live task ends.
- **A command or `claude` process that a dead tick left behind is ended before its task runs again.** Before, the next tick could start a second copy beside it. Tidegap signals the process only when its pid and its start time are the recorded ones. A cancelled or timed-out run that does not stop holds back the next run in the same way: `tidegap queue retry` and `tidegap queue run` say that the task waits for it.
- **A run whose tick died right after it took the task is settled by the next tick.** Before, the row could stay `running`.
- **A command that had finished is not run again when the tick died during its summary.**
- **A batch submit that a dead tick left is settled by the next tick.** The task fails and says that the provider may have taken the batch; nothing is sent a second time.
- **The session notice of a job that paused or ended is not lost when the tick dies.** It is now stored together with the job's new state.
- **A job that pauses after its third failure sends one message.** When the pause message had to wait for a channel, the run's own failure message could go out before it. The desktop notification now waits with the pause message too.
- **A channel that does not answer no longer holds back the next task.** Each run is reported when it ends, while the next one starts. When the daily summary is due, the runs of that tick are reported at its end, with the summary. Messages to one channel go out in order: the next one waits for the one before it, at most 60 seconds. Another channel does not wait.
- **A batch status check that hangs no longer holds the tick.** Tidegap stops it after 60 seconds, and a result download after 5 minutes, or after 30 minutes when the task is past its deadline. A second try after a failed download shares the time of the first. The batch stays at the provider, and the next tick asks again.
- **The wait before a job's retry counts from the end of the failed run.** Before, it counted from the end of the tick, so a retry near the deadline can now run where there was none.
- **Quiet hours and the pause after a failed send are read when a run ends.** Before, they were read at the end of the tick.
- **A damaged list of running tasks no longer counts as "nothing runs".** When the list in the ledger cannot be read, no task starts, and the tick and `tidegap status` say so (`run_register_error` in `--json`, exit 1). When no earlier task runs any more, `tidegap queue cancel --release` without a task id clears the list. When only one entry is damaged, only its task and job wait, and `tidegap status` names it.
- **A tick that cannot open its lock file starts nothing and exits 1.** Before, it worked without the lock, and two ticks could run side by side.
- **A tick lock is not taken from a live process because it is old, and the lock of a dead process is taken at once.**
- **A result that the ledger refuses to store is not lost when the tick would end.** The tick stays and tries again.
- **A tick that runs while another version is installed ends after its current run.** The next start runs the new version. A `tidegap tick --daemon` that you started by hand also ends, with exit code 1: start it again.

## [0.37.2] — 2026-12-28

### Fixed

- **`tidegap update --app` starts the new Mac app when macOS is slow to forget the old one.** For a moment after the app quit, macOS can still list it and refuse to open the new one. The update did not read that refusal: it waited 30 seconds for an app that nothing started, then put the earlier app back. It now asks macOS again (7 times in about 16 seconds). When macOS keeps refusing, the earlier app goes back at once and the sentence gives macOS's reason. A new app that runs, or may still start, gets up to 90 seconds to report its version, with one line while it waits. The update says that the earlier app is open again only when it runs. It replaces the app only after macOS shows that the app no longer runs, and it never moves a new app that already runs.

## [0.37.1] — 2026-12-28

### Fixed

- **`tidegap update --app` and `tidegap update --extension` stop when there is nothing to install.** When the installed app or extension folder already is the CLI's version, or a newer one, the command says "Nothing to install" and exits 0. It downloads nothing, does not quit the app, and keeps `Tidegap.app.prev` and `chrome.prev`. Before, a second run did the whole update again: it quit and reopened the app, and the backup of the earlier version was replaced by a copy of the same version. An older extension folder next to a current one is still updated, alone. When an older app still runs from a bundle that already is current, the sentence says to quit it and open it again. An update of the app or the extension that a client starts through `POST /api/update` answers with the same sentence and starts no worker.

## [0.37.0] — 2026-12-28

### Added

- **`tidegap update --app` and `tidegap update --extension`.** `--app` (macOS) replaces the Mac app with the release archive of the CLI's own version: it downloads `Tidegap-macos.zip` from GitHub Releases, checks it against the SHA-256 the CLI package records, refuses a download macOS marks as quarantined, asks the running app to quit and waits up to 10 seconds, keeps the earlier app as `Tidegap.app.prev`, opens the new one and waits up to 30 seconds for it to report its version; without that report the earlier app goes back and opens (a new app that runs stays in place). Only a Tidegap bundle the user owns, in a folder the user can write, is replaced. `--extension` replaces the unpacked extension files in `~/.tidegap/extension/chrome` (and `firefox` when that folder exists) by renames, keeps the earlier files as `chrome.prev`, and does not touch the browser: the popup offers Reload. A hash that does not match, an archive not attached yet, an entry outside the archive's folder or a wrong version stops either update, and nothing is replaced. A plain `tidegap update` names both as the next step and installs neither. `POST /api/update` now starts them for `{"target": "app"}` and `{"target": "extension"}` instead of answering 501. The Mac app's process file (`~/Library/Application Support/Tidegap/app-process.json`) is specified in `docs/spec/ui-client-api.md`.
- **Update Tidegap in the Mac app's menu.** One click starts the update the server reports (the app first when the CLI is newer, else the CLI) and the item shows each step, then the server's last sentence; refusals show the server's words, and an older server keeps the earlier "Update the app…" sheet. The app writes its process file on each launch, does not replace its `tidegap ui` server while an update runs, and shows one line when an update turned Launch at Login off. The "Update the app…" sheet now says to run the copied command in the root folder of the checkout, waits for a sheet already on the window instead of being dropped, and a reopen of the window no longer drops a page the menu asked for.
- **Each GitHub Release carries the Mac app and the browser extension archives.** The release workflow builds `Tidegap-macos.zip` (one app for Apple silicon and Intel, ad-hoc signed, as the source build) and the Chrome/Edge and Firefox extension zips, attaches them to the release page of the version before npm publishes, and records their SHA-256 in the `@tidegap/cli` package under npm provenance. A browser download of the app still needs the `xattr` step of the Mac app's README.

## [0.36.1] — 2026-12-25

### Fixed

- **`tidegap update` no longer prints a failure when the update succeeds.** On a Node with no prebuilt `better-sqlite3` (Node 26), `npm rebuild` fails and the CLI uses the built-in SQLite. The update now says so in one line after the result and removes the failed compile's `build` folder (about 15 MB) from the new runtime folder. The rebuild's cause is printed only when the new version fails its check. A refusal while a tick holds its lock and no task runs now says "A tick is at work now. Nothing changed. Run tidegap update again in a minute."

## [0.36.0] — 2026-12-25

### Added

- **Update from the page.** When a newer release is out, Settings › General shows an **Update** button. A click updates the copy the tick unit runs, as `tidegap update` does, in a background process that keeps going when the page server stops; the row shows its step and then its result, and a server started later shows the same result (for 24 hours). An update that a stopped process cut off shows as failed, with the step it reached, never as running for ever. Nothing starts without the click. The button is refused while a task or a tick runs or another update runs, after 3 attempts in 10 minutes, and after an update the page server has not restarted for; the row asks for that restart as soon as the update ends. npx, a source checkout and an unknown install show their update step and no button. The route `POST /api/update` takes no version, package, path or command; it needs the header `X-Tidegap-Confirm: update` and the page or the Mac app's token, never the extension's.

### Fixed

- **`tidegap update` of the runtime folder keeps the earlier backup when a swap fails.** The earlier `cli.prev` now stays until the new version passes its check; a failed swap or a failed post-check leaves it in place. `tidegap update --repair` after a swap back that stopped before its first rename now swaps a version that does not start out again, and says which version the folder holds; it no longer says "Repaired" while that version stays. A swap back after a failed post-check that stopped part way now drops the failed version and puts the earlier `cli.prev` back.

## [0.35.0] — 2026-12-25

### Added

- **`tidegap update` and `tidegap update --check`.** `tidegap update` updates the copy the tick unit runs, and names both copies when it is not the one you ran. An npm or pnpm global install is updated in place: refused while a task runs, a packed backup of the installed version first, the new version installed in a staging folder and checked with `npm audit signatures`, then installed and self-tested with the service's `node` (`--version`, a queue write and read in an empty home). A failed self-test reinstalls the backup with the network off; the exact command to reinstall the backup by hand is printed before the install. npm runs without your provider keys and Tidegap secrets in its environment. Afterwards the channels listener restarts and the page's dispatcher stops (only a process that is still the one the page started); the tick loads the new version on its next run. A version lower than the installed one installs nothing. npx, a source checkout and an unknown install get their command printed, with the plugin and Python package steps; nothing runs. `--check` asks the registry now, even when the daily check is fresh, and prints the answer; it installs nothing. The runtime folder (`~/.tidegap/runtime/cli`, the Mac app's install) is updated too: the new version, plus each provider SDK the old folder had at the version the release was tested with, installs in a staging folder and is checked with `npm audit signatures`; the new folder passes a self-test with the service's `node` (including an import of each kept SDK), then replaces the old one by two renames under the tick lock, and the old one stays as `cli.prev`. A failed check leaves the old version in place. A journal written before the first rename lets the next `tidegap update`, or `tidegap update --repair` (also as `npx -y @tidegap/cli update --repair`), finish or undo a swap that a crash cut off. `tidegap update --rollback` swaps `cli.prev` back in.
- **The browser extension's popup shows its version, the update sentence and Reload.** The popup ends with `Extension 0.34.2`. When the page server's `update` field says a newer release exists, one sentence names it, the installed version and the update step. When newer unpacked files are on disk, "Newer files are ready" and a **Reload** button reload the extension. The popup asks no new host and no new permission; a server without the field shows the version only.
- **A daily version check, on by default.** This is the first network request that Tidegap makes without your asking. Once a day, the tick (after its work) and `tidegap ui` (once at its start) ask the npm registry for the newest `@tidegap/cli`: one anonymous `GET` of its `latest`, 24 hours after a success and 6 hours after a failure. The request carries no identifier, no Tidegap header and not your version; the registry sees your IP address, the time and Node.js's default headers. The answer goes to `~/.tidegap/update-check.json`; Tidegap installs nothing by itself. To turn the check off, set `TIDEGAP_UPDATE_CHECK=off` or `DO_NOT_TRACK=1` in the environment or in `~/.config/tidegap/env` (a shell export does not reach the background service). See the privacy page and the config docs.
- **The local page shows the installed version and the update sentence.** Settings › General has an Update row under Version: a newer release with its update step, up to date, the check is off and how to turn it on, not checked yet, or restart the page server after an update. A newer release or a needed restart also shows once above the view, with Dismiss. The summary's `lines.update` carries the same sentence for the Mac app and the extension. `tidegap status` ends with that sentence when a newer release is out (`--json` carries `update`), and the Claude Code plugin prints it once at the start of a session, from the cached check: no network call and no extra process.

## [0.34.2] — 2026-12-24

### Added

- **The Mac app's menu shows its version and says when the app is older than the CLI.** The right-click menu of the menu bar item ends, above Quit Tidegap, with a grey line `Tidegap 0.34.1`; when the attached server runs another CLI version, the line names it too (`Tidegap 0.34.1 · tidegap CLI 0.34.2`). When that CLI is newer, an `Update the app…` line opens a sheet with both versions and the update command (`git pull` in the checkout, then `apps/macos/scripts/install.sh`), and **Copy command** puts it on the pasteboard. The app downloads nothing and runs no script. An older, equal or unknown CLI version shows no update line.

### Fixed

- **A click on the Mac app opens its window.** A click in Finder, Launchpad, Spotlight or the Dock did nothing visible while the app ran, and a launch showed no window. Now the click opens the window whether the app runs or not; a launch at login stays silent.
- **The Mac app has a Dock icon, a ⌘-Tab entry and its own menu bar while a window is open.** Before, it lived only in the menu bar, so an open window could not be found with ⌘-Tab and had no app menu. With no window open, the app goes back to the menu bar only. The app menu has About Tidegap (with the version), Settings…, Hide and Quit; Edit, View (Reload) and Window menus follow.

## [0.34.1] — 2026-12-24

### Security

- **The Python package writes a task's result file (`output_path`) under the Node core's location rules.** It wrote the file wherever the path pointed: through a `..` segment, through a link at the path, into a folder it created, under `~/.tidegap` or into a file with a second name. It now refuses the paths the Node core refuses, with the same sentences: when the task is added, and again before the write. What changes for a Python caller: the path must be absolute (a relative path or `~` is refused), its folder must exist (it is no longer created), and a task the package adds may write only below the temp folder or `/tmp`, so a path elsewhere that worked before is refused. A refused write logs a warning and the task completes with its result in the ledger, as in the Node tick.
- **The browser extension gets only the refusal sentences Tidegap knows, and no local path in the summary's readiness notes.** When a task action is refused (Cancel, Run now, Later, a new deadline, Retry), the extension now receives the reason only when it is one of the server's known sentences, which name ids, states, times and numbers; any other reason reads `Tidegap refused this action.`, as job refusals already did. The note on a `TIDEGAP_CLAUDE_BIN` that cannot run names the setting without its path, and a note the server does not know is left out. The page, the Mac app, the CLI and MCP show every reason and note as before.

### Fixed

- **The job sweep no longer fails a live job run that is sending its model call again.** When the tick that ran a job could not be judged, the sweep freed the run after its time limits plus 5 minutes, while a call that got a 429 or a 5xx can be sent up to 4 times, each with the full LLM limit. The sweep then failed the live run, dropped its result and ran the slot again: a second send to the provider. Now the LLM limit counts 4 times, plus 21 seconds of waits: a job's API run with the default 10-minute limit is freed after 45 minutes 21 seconds instead of 15, and a command with a summarize step counts that step the same way. A `claude -p` run, a command without a summarize step and a Batch row keep their times.
- **A process killed while it refreshed its lock no longer blocks the next one.** A prompt hook, plain `queue notices`, the waiter and `tidegap install` rewrite their lock's pid line while they hold it. A kill at that moment could leave the lock empty, and an empty lock cannot name a dead holder, so the session's notices waited up to 10 seconds (an install up to 60) instead of the next process taking the lock over at once. The new pid line is now written over the old one, so a refresh never leaves the lock empty.

## [0.34.0] — 2026-12-24

### Security

- **The browser extension no longer receives text from your prompts or commands.** When a task or job has no title of its own, Tidegap makes one from the first line of its prompt or command. Before, the extension showed that line in its popup, its tooltip, its confirm questions and its notifications. Now the server sends the runner's name for such a title, for example `Claude Code task` or `Claude Code job`. A title you or your agent pass (`--title`, MCP `title`, the page) shows as before. The page, the Mac app, the CLI, MCP and your notification channels show every title as before. Tasks and jobs queued before this version have no record of who wrote their title, so the extension shows the runner's name for them too.
- **A browser extension token cannot read the spend detail of `/api/usage`**: `?spend=1` names the project folders and session ids of the Claude Code and Codex logs, so an extension caller gets 403 for it, as for `/api/status`, and no log is read. Without `spend` it gets the limits as before; the page and the Mac app keep the spend detail.

### Added

- **The ledger records where a task's or job's title came from**: `tasks.title_source` and `jobs.title_source` hold `typed` (the caller gave the title) or `derived` (cut from the prompt or command); a row an older version wrote has none and reads as derived. Both cores write it when a row is created and no later write changes it, so an older CLI or Python package keeps the value. The library record carries it (`titleSource` in TypeScript, `title_source` in Python and its `to_dict()`); the CLI, MCP and page answers stay as they were. A prompt job created without a title (`tidegap jobs add --prompt` with no `--title`) gets the same title text as before, now marked derived.

## [0.33.0] — 2026-12-23

### Security

- **Dev and release tooling dependencies updated** for five Dependabot alerts: `vite` 8.1.6 → 8.1.7 (pnpm override `vite@<8.1.7`; GHSA-p4f5-76q4-ffq7), `css-what` 6.2.2 → 8.1.0 (pnpm override `css-what@<8.1.0`; GHSA-2xp8-p559-r942, GHSA-4x64-245j-54h4, GHSA-9j36-46c5-8qff) and `semver` 7.8.5 → 7.8.6 in the pinned ClawHub CLI of the release tools (npm override; GHSA-rfgr-cjwv-66j6). `vite` is a peer of `vitest`, `css-what` comes in through the extension's `addons-linter`, and `semver` only through the release workflow: none of them ships in a published package. The private extension package now states Node 20.19.0 or later, which css-what 8 needs.
- **A browser extension token reads only what the popup shows**: a job, its history and a task's detail give an extension caller a fixed list of fields (title, state, next and last run times, actions), never a command, prompt, folder, output, error line or secret name. A failed row's cause reaches it as a known kind's sentence or a fixed sentence. Its summary and a task's action states are also built from the fields the popup reads, a job's line names no secret, and `/api/status` and the dispatcher start (whose answers name local paths) answer it 403. The page and the Mac app get every field as before.
- **Secret hints show less of a short secret**: a stored channel secret or Telegram bot token shows at most a quarter of its characters (4 at most), and none under 12 characters.
- **The page clears an empty `#token=` fragment from the address**, as it already did for a valid or broken token, so no token fragment stays in the address bar or the history.

### Added

- **The page server words and formats what the new page shows.** `GET /api/view/words` serves every fixed label of the redesigned page, keyed, with a version to cache by; the server's formatters write times in the caller's zone (`tz`) with 24 hours (`today 15:00`, `Sun 03:00`), durations (`95 min`), counts (`20,412`), grams (`2.1 g`) and ages. `/api/view/<name>` answers the page token and a Mac app token; an extension token reads only `words`.
- **Actions come with their state and reason.** `states=1` on `/api/tasks`, `/api/tasks/<id>`, `/api/jobs` and `/api/jobs/<id>` adds `action_states`: each action allowed, or not allowed now with the reason as a sentence (`Tasks cannot run now` while the background service is off, `A run is running now`, `Resume it first`), and absent when it never applies (no Run now, Move or Reply on a command task, no Reply for the extension); Stop series, Remove and a command task's Retry carry the words of their question. Without `states=1` every answer is byte for byte the 0.32.0 one, checked against answers recorded from 0.32.0 on 0, 1,000 and 20,000 tasks.
- **One "needs you" count for every surface.** `/api/summary` appends `needs_you` (unread failures plus late tasks, and new results), `badge` (the text and tone of the menu bar and extension badge) and `tooltip`; a task counts as late after two checks without a start, or at once while the background service is off, so a reply or Run now is never late at once. `GET /api/view/needs-you` gives the groups: failures merged by cause, late tasks by cause. The Mac app's minute reads one more count: `ui-app-poll` summary statements 22 → 23 at 1,000 tasks and 72 → 73 at 20,000, rows 411 → 412 and 2,511 → 2,512, answer 1,064 → 1,272 bytes and 1,147 → 1,360 bytes.
- **"Will tasks run?" in plain words, and "Start it with the Mac".** `GET /api/view/status` gives the new page one status (`Tasks run` · `Checked 2 min ago`, `Tasks may not run`, `Tasks will not run` · `Background service is off`), one banner and the readiness dialog: each problem in one sentence with its fixes in the order to try them (Start it, Start it with the Mac, a copy chip with the command or the key file, Open task, Cancel it), and the last check, how often, the log and data files under Details only. `POST /api/service/install` runs the code of `tidegap install` without a prompt when the person clicks Start it with the Mac (the page and the Mac app; one at a time, 5 a minute); its outcome comes back in the status view. It refuses, before writing anything, a launcher the background service could not run (a file missing on disk, or one in a folder macOS guards), where the command warns. `readiness.line`, the sentence agents read, is unchanged.
- **The Claude limit control, worded on the server.** `GET /api/view/usage` gives the sidebar control (`Claude 5h · 72%` · `Resets 16:30`; amber from 85 %, red from 95 %; `old` with the time of the reading; `No reading yet · Set up`; `Could not read them`) and its panel: the 5-hour, weekly and per-model windows, Codex, the spend table on request, and what Connect Claude Code does, read from Claude Code's settings only when the panel asks.
- **A theme stored by the server.** `GET|POST /api/settings/appearance` stores System, Light or Dark beside the grid region (`TIDEGAP_UI_THEME` in `~/.tidegap/config`), for the page token and the Mac app only. The page's `index.html` is served with the stored theme already set, so the first frame has it in every browser, and a change reaches every open page as an `appearance` event. The released page and older clients ignore it.
- **One row presenter for every task list.** The page server words each task row of the new page: its status word, its time column (`15:00`, `now`, `95 min`, `Batch`), one second line (the last lines of a result, the cause of a failure, why a task is late, `starts within 5 minutes` for a due task, never "now" beside a word that contradicts it), its tags (`Late 3 h`, `Job run`, `Repeats daily`, `Next in series · not queued yet`), its band, the words at its right (`by 23:59 · Anthropic`) and its two or three acts with their states.
- **The Agenda view.** `GET /api/view/agenda` gives the new page the whole Agenda ready to draw: Needs you (failures merged by cause with `Retry 3`, new results with their last lines, late tasks by cause), Running with the time each has run, then the days with their count and cleanest hour (`forecast not available yet` past the forecast), same-hour buckets (`10 tasks at 21:00 · …, and 7 more`), folded days, `Show N more` pages by cursor, jump chips at volume, the 72-hour band ribbon, the filter, the jobs line and the fresh-install steps. Its Needs you counts are the summary's, from the same reader. A task without a planned time reads `not planned yet`, never `starts within 5 minutes`. The days are ordered by the time each task runs whatever form its time is stored in, and a cursor stays exact while tasks are added. It reads the due rows (the needs-you read), one count per planned time of the other waiting rows, the pending run of each job, and only the rows it shows: 1,479 rows in 33 statements at 20,000 tasks, held by `ui-view-agenda` budgets measured on a fixed clock.
- **The Agenda's group acts.** `POST /api/view/bulk` marks N results read, dismisses N failures or retries N tasks in one request, for the page and the Mac app. It acts on the rows the person saw, each checked against its state as it is written (read and dismiss in one write); a row already done counts as such, so a second click is harmless, and a row that changed since is skipped and named in one sentence (`1 of 3 could not be retried: “…” changed meanwhile. 2 tasks run within 5 minutes.`).
- **The task pane view.** `GET /api/view/task/<id>` gives the new page one task ready to draw, per runner (a model, Claude Code, a command) and status: the result or the failure first, then why it runs at its hour (`Why 15:00: it is the cleanest hour from now before the deadline, 34 g/kWh, 58% less than now.`), the batch or progress lines, the command, the schedule, the prompt or the conversation with the reply box, where it came from with the resume command to copy, its files by name and size, the receipt in one sentence with the verifier's mark (`signed ✓`, `unsigned`, `changed after it was signed`, `mock`), its history, and the details folded. A long result or conversation turn shows 40 lines with the exact rest and fetches the rest on request; task text stays text, without control characters or bidirectional overrides. Opening an unread task marks it read once. Opened from an Agenda group, it says where it sits there (`2 of 14 today`) with the previous and next task. Cancel undoes for 5 seconds as on the row; sent after that window, it is refused if the task started meanwhile (`POST /api/tasks/<id>/cancel` takes `{"waiting": true}`), so a run is never stopped without its question. Saving a file is grey in a Mac window that cannot save yet (`Saving works in the browser`). It reads the task, its events, its job and its stored receipt: 20 statements at 1,000 and 20,000 tasks, held by `ui-view-task` budgets.
- **Plain failure sentences.** A failure says what happened and what helps: too many requests, Claude Code not signed in, an exit code with the command's last line, a time limit, the provider down, a lost batch, a missing key; each is read where the runner writes its cause, so a command's output or a model's answer cannot pick it, and an unknown error shows only its own first line, with the raw message folded. Attempts read `Attempt 1 · 07:06 · too many requests (temporary)` and `Tidegap tried twice, 30 minutes apart.`; a failed job run says when the job tries next. The Agenda's failed rows use the same sentence. Retry and Reply stay allowed while tasks cannot run and say that they only queue.
- **One Move for Later and Reschedule.** `GET /api/view/move/<id>` gives the presets with the time each starts from, the hours it would run at and their band, or why it is off (an unknown Claude limit reset offers Connect), then Pick a time: exact, the cleanest hour of a day, or the cleanest hour before a time. A picked time is checked on the server in the page's zone, with the error under its field (`That time has passed. Pick a time after 14:32.`, `That day is over. Pick a later day.`) and the preview line otherwise; the write it sends lands in the hours the preview named. A task with a carbon limit is offered only hours under it, and a choice with none says so instead of a write that would fail the task. Pick a time sends its days (`Today`, `Tomorrow`, `Mon 7 Dec`, for 14 days or up to a repeating task's next run) and its times (every 30 minutes, 24-hour) ready to draw, so a page formats no date; a preview names its grams only when the forecast has a value for that hour, never from the sample curve (which says so) and never `0 g/kWh` from a missing value; the presets' note comes only with the presets.
- **The row menu from the server.** `GET /api/view/task/<id>?menu=1` gives a row's menu when it opens, from the same action states as the row: every act in order with its key (`n`, `m`, `c`, `⇧C`, `u`, `⌫`), `Cancel this run` for a job's run or a series, `Stop series…` with `Asks first. Ends the daily repeat.`, `Copy command` for a command task and `Copy title` otherwise with the text ready, and on a failed job run `Run the job now` (the Jobs view's own state, as in the pane) and `Open job “Nightly report”`. Retry on a failed job run is grey with `The job retries its runs. Next try 05:42.`; Run now while tasks cannot run is grey with `Tasks cannot run now: the background service is off.`. A waiting row says `cleanest hour before today 23:59`, and Needs you gives `2 more need you` for a list a narrow window cuts.
- **The Jobs list, worded and grouped on the server.** `GET /api/view/jobs` gives the new page the jobs grouped by health (Needs you, Running, Planned, Paused and ended), each row with its schedule in words (`Every weekday, 05:00–07:00`), its next and last run, its problem in one line with the fix (`2 runs in a row failed: “…”. One more failure pauses the job.`, `Paused itself after 3 failed runs in a row: …`, `MAIL_PASSWORD is not set, so its runs fail.` with the line to set it, `Held by your Claude limit until 16:30, then runs before 08:00.`) and its action states; from 30 jobs one line each, state buttons with counts (a state with no job says so), only Needs you open, pages of 50 that page by the last row shown, so a job whose next run moves makes no other job skip a page, and a filter by title, what it runs and where (`Command · sync.sh` for `bash ~/bin/sync.sh`, not the interpreter). A window with no hour planned yet reads in the job's zone, its day too, with the zone's name when it is not yours (`Mon, 05:00–07:00 JST`, compared at that time, so a change to summer time counts), and `now until 06:00` once it has begun; a run late past its deadline says `Late 3 h`. One rule says which jobs need you, in the design's order: the list, the count beside Jobs in the sidebar (`jobs_need_you` on the needs-you view), the Agenda's jobs line (which counts the jobs as the Jobs header does, ended ones too) and `status_line` with `group` on `/api/jobs?states=1` (the Mac menu's and the extension's job line, `2 runs failed · next Mon 05:00`, read for all its jobs at once) read it. No answer of the list carries a command line.
- **The job pane, with every run counted.** `GET /api/view/job/<id>` answers one job: its state and line, its schedule in one sentence, its facts, its acts with the Run now toast, and its runs 20 at a time, newest finish first (`ok today 03:00`, `ok, late`, `failed` with `retried 02:30 ✓`) under `Runs · 214 · 38.4 g CO₂e in all`, older pages by cursor. A run is one occurrence of the job: its retries are its note, not runs of their own, and the pane, an ended job's line and Remove's question say the same count. Two new store reads page a job's runs in index order and count them with the grams of every attempt in one statement, so the pane never reads or sorts all of a job's runs; both cores add the index `tasks_job_completed_idx` for it when they open a ledger.
- **The job form's words and check on the server.** `GET /api/view/job-form` answers the form's title, values, read-only line, limits line, hints and templates; `POST /api/view/job-form/check` answers the errors of the fields the person left (`Give the job a title.`, `Pick at least one day.`), why Save is off (`Fix 3 fields to save: Title, Days, Window end`), the guarantee of each cadence (`Runs every weekday between 00:00 and 08:00, at the cleanest hour.`), the first run from the forecast, the folder hint and the zone's name. After its own checks it runs the create's own rule (core `validateJobInput`, which `createJob` runs), so a form it accepts is one `POST /api/jobs` accepts. It has its own limit, 120 a minute, sized for typing, apart from the 20 job previews; the save routes stay `/api/jobs`.
- **Settings, worded on the server.** `GET /api/view/settings` gives the new page Settings' own navigation with each section's state (`System theme`, `FR`, `defaults`, the channels that need you, the connected extensions), General (theme, version, this page, help), Grid region (one answer such as `France (FR)` with where it came from and whether the data is live; Automatic, Set here, Set at start with `Locked by the start option`, approximate, sample curve; the search list ranked on the server, each zone with `Use Poland (PL)` and its outcome sentence; `No grid zone matches “Atlantis”. …`) and Run limits (value and source per cell, `— does not apply`, alike model runners in one row, the editor's words). `POST /api/view/limits` saves a typed value (`45m`, `none`, `2`) for a row's runners with the CLI's grammar and writer, refuses `0` with `0 is not a time limit; use No limit instead.`, and says what changes from when; a row's runners are stored in one write. The All runners row shows the default most runners share (`10 min`), and the editor's hint names a runner whose own default differs (`Without a value here, Claude Code uses its own default, 30 min.`). Opening Settings never asks Telegram: the Notifications item reads stored settings only.
- **Notifications, worded on the server.** `GET /api/view/channels` gives the daily summary line, one list of channels with set-up ones first and their state word (`Connected`, `Failing`, `Problem`, `Waiting for Telegram`, `Off`, `Not set up`), the last message (`last message 14:02 ✓`), a failure's sentence with its retry time, each act as the request to send with its question, and the one-step form from each kind's descriptor; Telegram's token step, pairing with the time left, paired (`Listening ✓ · /queue, /later, /cancel work`) and problem states, with `Telegram refused this token.` as the one wording. A channel's form says a secret is stored, never any part of it; the paired chat shows by its label, never its id: `POST /api/view/telegram-events` changes that chat's events without it. The section asks Telegram for the bot's name within 5 seconds and says so in a sentence when no answer came.
- **Other open pages follow a Settings change.** A saved grid region, run limit, channel, daily summary time or Telegram events sends `event: settings` with the section (`{"section": "limits"}`) on `/api/events` to every open page and Mac window, and the next status read checks anew. Clients that do not know the event ignore it.
- **Browser extension access, worded on the server, with "last used".** `GET /api/view/tokens` lists each access token (`Browser extension · added 2 days ago · last used 5 min ago`, `Mac app · paired by itself on 14 Nov · in use now`) and the revoked ones (`Revoked 1 Dec · its token no longer works`), with Revoke and its question; in the Mac window Create and Revoke are grey with where they work. Each token's last use is noted in `ui-clients-use.json` beside the registry, at most once a minute per token; a request never rewrites `ui-clients.json`, so a token revoked from the CLI stays revoked.
- **The page frame's last words come from the server.** Each readiness problem in `GET /api/view/status` has a tone (`danger` when nothing starts, `warn` when some tasks stop or may), and the status follows it: "Tasks will not run" only while the background service is off; a missing key, a late check or a long run is "Tasks may not run", the missing-key banner in the problem's own words ("3 Gemini tasks cannot start: there is no Gemini key."). The Agenda's Needs you block no longer repeats the banner's sentence. `can_open_settings` says whether the caller may open Settings. A task's `cancel` action state says how a surface takes it back: a queued or scheduled task carries `undo` (`Cancelled “…”.` with what happens to its series or job, then `Kept “…”.`), a running task or one in a provider batch carries the question (`Cancel this task?` · `Yes, cancel` · `Keep`, with what Cancel does: a running one has its run stopped, a batch may still be billed); "Cancel it…" in the readiness dialog asks the held task's own question. Every `/api/view/*` answer ends with `as_of`, the time it was made in the caller's zone, for "As of 14:31". Released answers are unchanged; the view answers grow by these fields: `ui-view-status` answer 1,247 → 1,304 bytes on an empty ledger and 1,280 → 1,337 at 20,000 tasks, `ui-view-needs-you` 216 → 232 and 223 → 239, `ui-view-agenda` 1,263 → 1,279 and 16,528 → 16,964 (each shown waiting row's Cancel carries its two undo toasts); statements and rows unchanged.
- **Key caps, load sentences and the new-events pill in the word list; a short Claude label.** `GET /api/view/words` gains `shortcuts.lines` (each shortcut line as key caps and words, beside the flat words), `loading.failed` (one "Could not load …" sentence per view, `Could not load finished tasks.` for the Journal) with the line under it, and `events` (`1 new event`, `{n} new events` up to 99, `99+ new events`, and Show). The usage view's control gains `short`, the narrow bar's label (`Claude 72%`).
- **The Journal view.** `GET /api/view/journal` gives the new page every finished task by day, ready to draw: the header (`20,412 finished · 11 new`, `4 matches in 20,412 finished tasks`), the search, the Status, Job, Date and Runner filters with their labels and options, New only, Mark all read (on the whole list only, never under a search or a filter), day groups with their exact counts, each row's outcome (`Cancelled by you` only when the cancel came from this page, read for the page's cancelled rows at once), first line, band and grams (`0.4 g · sample data` on a sample curve), the end line (`Showing the newest 1,000 of 20,412 finished tasks.` with Load 1,000 older and Jump to a date…, or `That is all 4 matches. Search covered all 20,412 finished tasks.`, or `… every finished task within these filters.` when a filter narrows the search), and the empty and no-match states. A search finds the words as written in titles, prompts, job names, results and errors, with the words marked, as one stream newest first, so a day appears once per page; `%`, `_` and quotes are plain characters. A page holds at most 1,000 rows and pages by cursor, exact while tasks finish, whatever form a finish time is stored in. Without a search it reads the newest keys of each finished status on its index, then the columns of the page's rows only, the finished rows in another time form, the totals and one indexed count per day a page cuts, the jobs and the ids of Mark all read: 3,657 rows in 12 statements at 20,000 tasks (most of them a time and an id), held by `ui-view-journal` budgets; the counts and the odd rows are kept until the ledger changes. At 20,000 tasks the newest page takes about 50 ms (37 ms repeated) and a search about 250 ms (174 ms repeated), past the plan's 150 ms mark for a full-text index, which stays a follow-up.
- **The Timeline view.** `GET /api/view/timeline` gives the new page the 72-hour chart as ready positions and words: the band runs behind the curve, the gram scale, a line at each midnight with the day's cleanest hour, Now, the deadline ticks, and one marker per hour with its count, hollow for tasks that start within 5 minutes rather than at a clean hour (`selected: Sun 03:00 · 6 tasks`). The source is a sentence above the chart (`Source: ENTSO-E, live · updated 14:00`); a sample curve says `Sample curve: synthetic, not a measurement.`; without a forecast the list stays (`Forecast unavailable. The list below is still current.`). Under it the waiting tasks by run time, each with why its hour was picked as the scheduler did (`cleanest hour in its window 06:00–09:00` for a job's run, `you picked this exact time`, `cleanest hour from Sun 09:00 before Mon 08:00`); an hour of 3 or more shows 2 and `Show 4 more at Sun 03:00`. A late task is listed under no marker; tasks in a provider batch count as waiting, as the Agenda counts them, with a line under the list. Day lines, midnights and noons follow the calendar of the page's zone. It reads counts for the markers and the ticks and only the rows its list shows: 1,890 rows in 57 statements at 20,000 tasks, held by `ui-view-timeline` budgets. The status view adds `timeline_hint`, the Timeline's word in the sidebar (`clean now`, `cleanest 03:00`), from the forecast the server already holds (the status, the Agenda and the Timeline opened at once share one feed call), and none on a sample curve. A day the forecast covers only in part says where its forecast ends (`cleanest 03:00 · forecast until 17:00`), in the Agenda's day header and on the Timeline alike.
- **The page's view reads leave the processes that stay up.** The bounded reads only the new page makes (the Agenda's, Needs you's, the jobs views', the Journal's and the Timeline's) move out of the ledger class every process loads into a module only the page server imports, so the channels daemon, the tick and the CLI program carry none of them: the channels daemon's code 480,909 -> 475,353 bytes, held by the `channels-idle` budget; the CLI program, which the tick and `status` load, measures 932,232.

- **The page's frame, look and keys.** The sidebar (search, Agenda with what needs you, Journal with the new results, Jobs, Timeline, the status, the Claude limit, Settings, Shortcuts), the view's header, the banner and the pane; from 720 to 1,100 px with a pane open the sidebar folds to a rail, under 720 px one column with a top bar and five tabs. Loading, a failed first load (in the view's own sentence), a failed refresh (the last answers stay, with Retry), a lost connection (writes off with the reason, "Retrying in 4 s", Retry now, and "As of 14:31" with when it was lost, from the last answer's time) and an expired link have their own states. One event stream: a change refetches the sidebar's counts and status and only counts for the open view, which refetches on Show; an event without ids or a reconnect reloads everything; a hidden page refetches nothing and catches up once when shown; the status and the Claude limit refetch every 60 s while shown, every view at midnight; the stream reconnects after 1 s, doubling to 30 s, each wait drawn from the upper half of its step, and a stream silent for 45 s counts as dropped; an expired link stops every request. The sidebar status opens the readiness dialog: each problem in its own tone (red only while nothing starts) with its fixes, one way per fix (the terminal line of Start it with the Mac shows only when the page cannot offer the button; Cancel it… asks only the question its fix carries, then cancels; Start it and Start it with the Mac post and show the server's outcome; a refusal says "Start it failed: <the server's sentence> Nothing changed."). The Claude limit opens its panel (windows, Codex, Show spend, Connect Claude Code), and the narrow top bar shows its short label. Settings shows only to a caller that may open it. Light and dark come from one set of tokens (`data-theme` `light`, `dark` or `system`, which follows the Mac); a disabled button keeps its reason as visible text beside or under it, and every text and background pair the page draws passes WCAG AA in both themes (dark `warn-soft` is #312719 instead of the design's #33291a so meta text on it passes; the 1 px field and button edge stays as drawn, an accepted exception). `j` `k`, Enter, Escape, `1`–`4`, `/`, `f`, `.`, `?`, `n`, `m` (`r` stays an alias), `c`, `⇧C`, `u`, `R`, `⌘↵` and `⌘Z` each name the action its button runs; keys never act in a field except `⌘↵` and Escape, wait while a dialog or panel is open, and an act runs once per press. `?` or Shortcuts opens the dialog with the server's key caps. A test fails on any word written in a page module outside its boot words that reaches the page as text.
- **The Agenda, its rows, Move and undo.** Needs you, Running and the days with their cleanest hour, drawn from `GET /api/view/agenda`: the grid strip with the 72-hour ribbon, the day jumps and the filter of a long Agenda, folded days that open on click and stay open for the session, "Show N more" that appends the next page under the rows without drawing them again, buckets that open in place, the jobs line and the fresh-install steps. Needs you is not drawn when nothing needs you. Group acts post the answer's ids and show the server's sentence in a toast. A change from elsewhere moves no row (the "N new events · Show" pill takes its words from the word list); a refetch keeps the scroll position and the selected row, keeps the rows that did not change (no long task and a steady heap over 50 refetches in the browser), waits while a menu is open, keeps the pages "Show N more" opened, and gives the selection to a gone row's neighbour. `j` `k`, Enter, `.`, `f`, `n`, `c`, `⇧C`, `u` and `R` act on the selected row by its server states. Each task row draws the server's row as it comes: the failure mark, the unread dot, the late mark, the running spinner, the time, the title with its tags and grid band, the failure or result line, and its acts as words (a grey act keeps the server's reason under it). Right-click, the row's ⋯ button and `.` open one menu, read from the server when it opens: every act of the task with its key and hints, a grey item's reason, the server's note on the acts the task lacks, Run the job now, Open job with the job's name, Copy command and `⌫` for Dismiss; an act that asks first asks in the server's words, and the pane is opened with the list the row came from. Move opens at the row (its button, the menu or `m`) with the server's presets and their times, a grey preset's reason and the act that helps, and stays inside the window; Pick a time draws Day and Time as two system selects of the server's days and times, asks the server for its preview and shows its refusal under the field. Cancel and Move are held for 5 seconds behind the server's line with Undo and its count; nothing is sent until the bar ends (Cancel then goes as "only if it still waits", and a task that started meanwhile is the server's refusal), a Cancel the server undoes asks nothing, Undo and `⌘Z` say the server's kept line, the held row says `Cancelling…` or `Moving…` with `Undo in 4 s` and takes no second act, and a page that closes inside the window sends what it holds, once; the undo bar runs down in one CSS animation, not a 200 ms timer. While the link is lost the row acts are grey with the reason. Beside an open pane, and in a list column under 640 px wide without one, a row is one line: its mark, its time and its title, cut at its end; its acts stay in the pane, the row menu and the keys, and a held Cancel or Move keeps its tag and "Undo in 4 s". The rows follow the list column's own width, not the window's. Beside a pane the grid strip is left out, and in a narrow column its words give way while the Timeline link stays whole. The rail of a 720 to 1,100 px window keeps the brand mark, the status as a dot that opens the readiness dialog, and Settings.
- **The task pane.** A task opens beside the list from `GET /api/view/task/<id>`: its full title, its state and the status line in the mockups' parts (when, the grid band, the grams with a measured or forecast value, the receipt's verified mark, who runs a failed or due task), "2 of 14 today" with Previous and Next (`j` and `k` move the list and the pane follows, one read per stop, the earlier read aborted, so an answer for a task the person left is never drawn), the acts as words from the server's states (a running task has Cancel with one line instead of grey twins, a job's failed run has Open job and Run the job now with one line on its next try; Run again… asks with the command and its folder; Cancel and Move are held 5 seconds in the same store as the rows, so a held act shows in both), and every section in the mockups' order: the failure with what helps, attempts, the provider's message folded, the result, the conversation, the attachments by kind and size (read with the page token in a header, never in a link, saved under a name without folder parts), the carbon receipt, From with the resume command as a copy chip, History and Details. A receipt the verifier cannot read says "not verified" and a section that cannot be read says so in one sentence: the rest of the pane still answers. Task text is drawn as text; a long section reads the rest only on "Show all N lines", and Copy reads it in full first when the server says so. The reply box opens on Reply (the pane's act, `R`, or the row's Reply, which focuses it), keeps its draft per task while the page is open (memory only), and `⌘↵` sends it once, says "Reply queued · starts within 5 minutes." and opens the new task; a refused reply keeps its text. A change of the open task reads it once and keeps the focus, the draft, the folds (kept for the session) and the reading place; a task that is gone closes the pane with the server's sentence. The heading takes the focus when the pane opens, Escape gives it back to the row; under 720 px the pane is the whole view with its back bar first.
- **Jobs, the job pane and the job form.** The Jobs list draws `GET /api/view/jobs` as it comes: Needs you, Running, Planned, Paused and ended (Paused and Ended apart at 30 jobs and more), each row with its schedule, next and last run and its problem line with the fix (a command to copy where there is one); the acts keep fixed places (Pause, Resume or Remove…, then Run now, then ⋯), a grey act shows the server's reason under it. The filter, the state buttons with their counts, closed groups that open on their head, Show N more by the server's cursor, and "No jobs yet" with templates that open the form filled in. Pause and Resume move the row once the server answered; Run now shows the server's toast; Remove… asks in the server's words. A job opens beside the list in the task pane's frame: its state, schedule sentence and acts, its runs with Show 20 older, the prompt, command and facts folded; a run opens its task pane, whose Back returns to the job. A job change from the feed reads the list and the pane once. New job, a template and Edit open one form in the main column from `GET /api/view/job-form`, in three questions (What it does, When, Until) and Tell me: Runs as a prompt (with Runs on and Tools) or a command (its trust note, secrets by name with their state and the terminal line that sets a missing one, never a value, and an optional summary with its own model under its prompt); Repeats with only the controls each kind uses and "Only between" turned off with its reason for every few hours; the time zone; Until a date or a number of runs; the limits it gets. `POST /api/view/job-form/check` answers after a pause in typing: the errors of the fields left, why Save is off with each field's name linked to it, the schedule's sentence and the first run. Save sends what its check saw (a change typed meanwhile asks again), an edit sends only what changed (every field when Runs switches), an unchanged edit saves nothing, and a job changed elsewhere or removed turns Save off with the reason. An ended job, or a caller that may only read jobs, shows rows in place of fields; the secret names go only to a caller that may edit jobs. Leaving a changed form asks once whichever way out (Cancel, Back, Escape, a link, a view key, browser Back, closing the tab); an unchanged one leaves.
- **The Journal and the Timeline.** The Journal draws `GET /api/view/journal` as it comes: the search field that stays in view (`/` from anywhere, one request per pause in typing, the matches marked from the server's ranges only), Status, Job and Date filters with their popovers and Clear filters, New only, Mark all read, Load older and Jump to a date by the server's cursors; the route holds the whole state, so Back and Forward and a reload show the same list, and an older answer never replaces a newer one. Past the server's bound the newest pages leave the page and "Back to newest" reads the top again. A task opened from the Journal says its place in the Journal's own order (`?group=journal` on `GET /api/view/task/<id>`, read with the Journal's filters) with Previous and Next. The Timeline draws `GET /api/view/timeline`: the forecast curve on its own scale with the band backgrounds, Now, the deadlines and the markers as buttons that select their hour, the list below as the chart's text alternative, Show more by the server's cursor with its words and count, and a read every 60 s and when the page is shown again. The Agenda and the Timeline build a row's acts from one module, so a row looks and acts the same in both, and every list beside a pane follows one rule for its column's width.
- **Settings, Notifications, Telegram and Browser extension.** `#/settings/<section>` draws Settings' own navigation from `GET /api/view/settings`, each section with its state, and the current section in the route. General saves the theme on click (System, Light, Dark): the page repaints at once, and the other open pages and the Mac window follow the `appearance` event. Grid region draws the server's answer, its pills and notes, and one search list: typing asks the server for its list (`?q=`, a newer request cancels the older one), the automatic choice stays first, the count of matches is said to a screen reader, and a pick posts once; a region given at start stays visible as Change…, disabled with `Locked by the start option`. Run limits draws the server's table, runners against the four limits, each value with where it comes from; a value is the button that opens its editor at the cell, Save sends what was typed, a refused value shows the server's sentence under the field, No limit warns first, and Use default puts the default back; under 560 px the table is one card per runner. An extension token gets the server's sentence instead of Settings (`Settings open on the page that tidegap ui opens and in the Mac app.`). The views' timers end when the view leaves and when the page stops. Settings › Notifications draws `GET /api/view/channels` as it comes: the daily summary as a select of the server's times, one list of channels with each state as a word and a dot, a connected row that opens to its events (native checkboxes drawn as chips, one save per change) and quiet hours, a failing row with its problem and acts, and each kind's one-step card beside the list (above it under 800 px, under its row): its service presets, fields, a password with Show, the server and port in a disclosure, Connect that tests and saves on the server, a refused value at its field. Telegram's card follows the server: the token step, pairing with a QR code drawn on the page, the code, the command, the link and the time left (the page reads the answer again as often as the answer says), paired, and each problem in its tone with the act that fixes it; Disconnect asks with its option. Browser extension lists the access tokens, makes a new one (shown once, in its box only, with Copy and the steps; Done, leaving the section or a route change drops it), and Revoke asks first; in the Mac window Create and Revoke are grey with one reason. Typed text in a card asks the server's question before a route leaves, and the browser's own prompt guards the tab. The server adds what the page needs: the cards' discard question, the summary's times, each row's right edge, the Settings nav item in each section's answer, pairing's read rule, the Create and Revoke requests, a refused name at its field, and a `settings` event `{"section": "extension"}` after a Create or a Revoke.

- **The browser extension in the page's look and words.** The popup and the options page use the new page's tokens (light and dark follow the system) and draw what the page server sends: the clean window, the Claude limit (`Claude 5h 72% · resets 13:40 · tasks run`) and the page's sentence when tasks will not run; Needs you with each failed task's cause and Open in Tidegap; Waiting with Later, Cancel and Run now, each refused act greyed out with one reason line (`Later and Run now are off: already sent to the provider.`); Jobs with Run now…, Pause and Resume; one plain state with one button when there is no token, the token is refused or the page is not running. Cancel and Run now ask first and offer no undo. The badge and its tooltip are the summary's. `/api/summary` adds `lines`, the same lines by name (`readiness`, `window`, `counts`, `limits`, `queue`); for an extension token, `states=1` adds each task's `when_short`, `action_line`, `failure_line`, a question with the request to `send` before Cancel (`{"waiting": true}`, refused with 409 when the task started meanwhile) and before Run now, and a job's Run now question; the words gain an `extension` group. The page and the Mac app get the same answers as before. Against `tidegap ui` 0.32 the extension keeps its own words and rules; the stored port, token and switches are kept. Manifest, permissions and version unchanged.
- **The Mac menu bar item shows what needs you, and its menu comes from the server.** `/api/summary` appends `menu_bar` (the title beside the icon: nothing when all is well or work only waits, `•` while a task runs, a number for failures and late tasks, `!` when tasks will not run, with its accessible name) and, for the page and the Mac app, `notices` (each finished task and the next clean window worded as a notification, with Retry when the server allows it and Open). `GET /api/view/menu` (the Mac app only) gives the right-click menu ready to draw: what needs you, new results, the next run, Jobs with the jobs that need you first, each act grey with its reason when it cannot run now. A job's one line reads `next 02:00 · last ok Thu`. The Mac app only draws them: long titles take two rows at the menu's width, a disabled item keeps the system's disabled look, each request it sends is on a fixed list, and a notification fires once per outcome (also after an update from 0.32.0). Against a 0.32.0 server the app keeps its old title and menu.
- **The Mac window in the page's look: its own states, first run, App Settings, downloads and the stored theme.** The window draws one native view per state (Connecting, Not reachable, Access revoked, tidegap not found, Update tidegap, Did not start, Went away, Did not load), each with its fix and leaving by itself; the window title, the menu and the tooltip use the same words. The first run waits for the first connection and then offers Launch at Login; an existing user never sees it. App Settings puts the command, the port and the connection in one form with one right edge, and a disabled control says why. A file the page hands over is saved through the save panel, only from the app's own page (scheme, host and port), under a safe name, never opened, and replaces a file only after the panel's own Replace. The window paints the theme stored in Settings › General from its first frame; with a kept theme the page loads at once, and only the very first start waits for the server's answer, at most 300 ms. `/api/summary` appends `page` (`next` or `classic`).
- **`pnpm ui:shot` and the page's browser flows.** `pnpm ui:shot <id>` renders a mockup id of the redesign on a seeded scenario in an isolated home, on a fixed clock, and writes the render beside the mockup's window at the same size, outside the repo; a mockup section that draws no window is paired with the render by its content block, at the design's width, and a component gallery (`scripts/ui-states/gallery.html`) draws the design system, confirmations and toasts. `pnpm qa ui` runs the page's flows in a real browser.
- **Task notices and wakes without the full plugin: `tidegap delivery on | off`.** `tidegap delivery on` copies the plugin's four hook scripts to `~/.tidegap/hooks` and adds their four hooks (SessionStart, SessionEnd, Stop, UserPromptSubmit) to your Claude Code user settings (`CLAUDE_CONFIG_DIR/settings.json`, else `~/.claude/settings.json`); `tidegap delivery off` removes exactly those hooks and the copies. Every other key and hook keeps its bytes, `on` twice changes nothing, and `on` then `off` gives the file back byte for byte (a file `on` created then holds `{}`, and both say so). A file in another layout is rewritten in Tidegap's with every value kept, and a `Layout:` line says so. A Tidegap hook edited by hand or left by another Tidegap home (a `.tidegap/hooks/` folder) is replaced or removed, never doubled; a folder that only has "tidegap" in its name is left alone. A settings file Tidegap cannot rewrite safely (not valid JSON, a value a rewrite would change, a link to a missing file, not UTF-8, read-only, changed meanwhile) is refused with the reason and what to do, exit 1, nothing written. Each refusal of the settings file starts with `Tidegap cannot switch delivery on:` (or `off:`), and the `Backup:` line names the backup in the same `~/` form as the `Settings:` line, also when the home is reached through a link. `tidegap delivery` alone says whether delivery works for new sessions (on, off, or on but not working: hooks incomplete, `disableAllHooks`, managed hooks only in `managed-settings.json` or a `managed-settings.d/*.json` drop-in, script copies missing or of an older version, no CLI the hooks would find, decided by the hooks' own `find-cli.sh`), and that each result still comes once when the full plugin is on too; `--json` prints the whole report and `--dry-run` shows what `on` or `off` would change. `tidegap status` has a `Delivery:` line and `status --json` a `delivery` object; its exit code is unchanged. The tick replaces copies older than the CLI and never newer ones. An open session gets the change after `/clear` or a restart.

### Changed

- **The new design is the page.** `tidegap ui` and the Mac app now open the redesigned page: the Agenda, the Journal, Jobs, the Timeline and Settings with their panes, worded by the server. The old page is gone. Old links still open: `#/task/<id>` opens the task in the Agenda, `#/jobs/<id>/history` opens the job, the Journal's old filters read as the new ones, and the Mac app's Integrations… opens Settings › Notifications. The API routes released clients call are unchanged, and `page` in `/api/summary` now always says `next`.
- **The page server reads readiness once for many requests.** Each `/api/summary` poll and each page refresh read it again: the ledger opened once more and every waiting task listed, about 20 ms, 14 statements and 1,115 rows at 20,000 tasks. One answer is now reused for up to 30 s while the ledger's change count and what a tick writes (its time, the runners it saw, its sleep reading) stay the same, read in one statement, so a task, a job or a tick shows at once; Start it and Start it with the Mac drop the kept answer and the next read checks the background service again. A poll within that time reads 1 statement instead (the first request reads 1 more: `ui-app-poll` summary statements 23 → 24 and 73 → 74, rows 412 → 413 and 2,512 → 2,513; `ui-page-refresh` statements 31 → 32 and 102 → 103, rows 1,118 → 1,119 and 3,240 → 3,241). The new views are in the page server's bundle, the install code is not (the first click loads the program for it): the page server loads 657,796 bytes of code and the CLI tarball is 785,396 bytes, past their budgets (649,802 and 783,117), which rise to these values plus 3 % and 2 %; the CLI program and the channels listener do not load the views.
- **The needs-you view reads at most 100 unread failures.** It grouped every unread failure; it now groups the newest 100 and counts the rest with one count (`failed_more`), so its answer no longer grows with the failures. For late tasks it reads only the waiting tasks planned by now: 2,170 → 1,120 rows at 20,000 tasks.
- **The CLI bundles hold only Latin-1 characters, so V8 stores their source one byte per character.** 35 characters above U+00FF in the notice normalizer's regexes (list marks, dashes, `…`, CJK sentence ends, Russian abbreviations), which esbuild does not escape, made V8 keep the whole source of `dist/program.js` and both resident entries two-byte. They are now `\u` escapes in the source, with the same meaning, and the build fails on any such character in a bundle. Every printed character stays the same (the notice normalizer and the CLI outputs that print `—`, `…`, `·` and emoji are tested against the previous build's output). Two interleaved rounds, empty ledger: `tidegap status` peak RSS 56.7/56.5 → 54.8/55.2 MB, `queue list` 55.9/55.8 → 54.3/54.6 MB; the channels daemon's heap 11.7 → 11.0 MB and footprint at 3 s 28-29 → 27 MB; the page server's footprint at 3 s 29-30 → 28 MB. CLI tarball 767,831 → 767,668 B (unpacked +312 B).
- **The cron guard starts 4 programs instead of 8 for an ordinary Bash command.** One `awk` now reads the hook input once (the permission mode, the command's JSON escapes and the rule-word check), where two `sed`, three `tr` and a `grep` did; if that `awk` fails, the guard goes on through the 0.32.0 `sed` steps. It answers every input as before: a differential test runs the 0.32.0 guard, kept as a fixture, and the new one over every guard case of the hook tests and about 2,400 more inputs (scheduler and Tidegap commands, quoting, heredocs, line breaks, unicode, NUL and non-UTF-8 bytes, random bytes, malformed JSON, the 256 KiB read limit, "cron anyway"), under `sh`, `dash` and `bash` with every `awk` it finds (macOS awk, mawk 1.3.3 and 1.3.4, gawk, the one true awk, GoAWK, and an `awk` that fails), and compares stdout, stderr and exit code. Programs: 167 B, 5.5 KB and 200 KB commands 8 → 4, a crontab edit that asks 20 → 16, bypass mode 4 → 4. Median of 9, interleaved, 1-minute load 26-28: 167 B 19.2 → 7.9 ms, 5.5 KB 17.0 → 7.7 ms, 200 KB 63.1 → 21.4 ms, 200 KB heredoc 70.1 → 31.2 ms, crontab edit 40.9 → 32.9 ms.
- **Docs: Claude Code uses the plugin and the CLI; the MCP server is for hosts that cannot run shell commands.** `examples/claude-code` now installs the plugin and the CLI (its `mcp.json` is removed), the README's `@tidegap/mcp` row names the hosts the server is for, the FAQ leads with the plugin before the MCP opt-in, and the Codex, Cursor and OpenClaw examples name the recommended path.
- **A command task gets Move, Later and Run now on the page, the Mac app and the extension, as any waiting task does.** The CLI and the routes always took them; only the view answers hid them, with the note `A command task runs at the time it was given. …`, which is gone. A finished command task shows Reply grey with `A command has no conversation to answer.`; the extension never had Reply. A waiting one-off command task's row and Timeline line now say why its hour (`cleanest hour before …`), as its pane already did.
- **The forecast cache hits on the page server.** It was kept per request, so every summary and forecast request called the grid feed; it now lasts 10 minutes within a forecast hour for the whole server.
- **The Mac app's summary poll reads less.** `/api/summary` reads only the times of the queued, scheduled and recently finished tasks it does not return, and a job's pending runs in one read; its answer is byte for byte the same: at 1,000 tasks the rows it reads hold 37 KB instead of 1.4 MB and it answers in 1.8 ms instead of 7.7 ms, at 20,000 tasks in 28 statements instead of 74 and 3.6 ms instead of 13.7 ms.
- **The "not armed" lines name the lasting fix, `tidegap delivery on`.** In a Claude Code session without Tidegap's hooks, `tidegap queue add`, `jobs add | edit --wake` and MCP `schedule_task` still name `tidegap queue wait <id>` (jobs: `tidegap queue list`) for the session that is open, and now add `for notices and wakes in later sessions, run tidegap delivery on`; the reason reads `Tidegap's hooks left no record of this Claude Code session`, since the hooks may come from the plugin or from delivery mode. With the hooks on, no such line is printed. `jobs add | edit` print `wake rule: session … on a failure` and the not-armed line in place of `wake: wakes session …`, which promised a wake that could not come. MCP `check_queue_status`, called from the session a wake task belongs to, says the same not-armed line in place of the stored `wake: on`. The `--wake` help of `queue add`, `jobs add` and `jobs edit` names both carriers, and the docs gain "Delivery without the plugin" (`/docs#handoff-delivery`): what the mode writes and where, how to switch it off, that each result comes once with the plugin on too, and what a turn costs.

### Fixed

- **A task queued from Python and run by the Node daemon now keeps its Batch opt-out and its token limit.** The Node tick read only the Node names of the task's settings, so it could send a task with `prefer_batch=False` to a provider Batch API and ignored its `max_tokens`, `system_prompt`, `output_path` and `redact_in_receipt`. Both cores now read a task written by either one. The Node tick also no longer stops its Batch sweep on a task whose stored body is not an object (it fails that task with a clear error), and no longer sends to a Batch API a task whose deadline is not a date or through an adapter that cannot fetch the batch result, as the Python tick already did. A redaction setting that is not a list of strings now applies the default patterns in both cores (before, Node read a string as a list of letters and Python could stop on it), and a reply keeps its parent's Batch opt-out. The fix is in the Node daemon: update the CLI; a Python package update alone does not change what an older daemon reads.
- **The Python scheduler no longer sends a task you ran now, or a task pinned to an exact time, to a Batch API.** A Python tick could submit such a task to the Anthropic or OpenAI Batch API when its deadline was more than a day away, so its result could come up to 24 hours later and its receipt said Batch. The Python tick now runs these tasks at their time, as the Node tick does, and a task you ran now keeps `expedited` as its intensity source on the completed task and its receipt.
- **The Python scheduler no longer overwrites a moved task or runs a postponed task early.** When another process rescheduled, postponed, cancelled or edited a task after the Python tick read it, the tick could write its old times back while it planned a stranded queued task, and could run a task postponed between its read and its claim. The Python tick now reads each task again right before it plans or runs it, as the Node tick does: a task another process moved keeps that write and runs at its new time. The claim reads the task in the same write, so a postponed task gets no `dispatched` event. A tick that has nothing to plan or run makes no extra ledger read.
- **A second tick no longer takes over the task of a tick that is still running** when that tick runs as another user (a `sudo` run), runs as pid 1 (the first process of a container), was started by a wrapper that exec'd node (its start time reads earlier), or runs on Linux after a clock step (its start time reads later). The next tick frees such a task only once no process has that tick's pid or, on macOS, the pid belongs to a process that started later. When the next tick cannot tell (on Linux a later start time, or a start time it cannot read), it frees the run once the run is older than its time limits, a one-off task's run too (there the LLM limit counts 4 times, as a model call can be sent up to 4 times), which before stayed until you cancelled it; a run with no time limit stays until no process has that pid, or until you cancel it.
- **A task queued with `defer` or `enqueue` now fails as interrupted when its process ends first.** Such a task (also MCP `schedule_task` with `dispatch=false`) runs only in the process that queued it. Before, it stayed queued and showed as late until someone cancelled it. Now the Node tick fails it with the usual failure notice, and the Python `scheduler.tick()` fails it the same way, also when a Python process queued it. A task queued by an earlier version, or by a Python process that could not read its own start time, has no owner record and still needs a cancel. On Linux, a task whose process id another long-lived process took stays until that process ends. A ledger shared between machines or containers is not supported: a tick there can fail a task whose process still runs on the other side.
- **A carbon budget check no longer overwrites a task another process just moved.** When a sweep found no window under a task's carbon budget while another process rescheduled, postponed or pinned that task, the sweep failed it and wrote back the old times. The failure now lands only when the task's times did not change; a moved task keeps its new plan. Likewise a new task whose planning failed is failed only while it is still queued, so a run another process started meanwhile is not overwritten.
- **A repeating task refused on a busy ledger is named when its job was written.** `schedule_task` with a repeat said the task was not queued, and `tidegap jobs add`, the page and OpenClaw gave only the ledger error, even when the job row stayed and would run; a retry made a second job. They now name the job and its first run when it stayed; any other refusal means nothing stayed.
- **A notice is no longer lost when the process delivering it is killed.** The wake waiter, the prompt hook and `tidegap queue notices` now record the `notified` event and the read mark of every task they delivered in one ledger write, after the text is written and as the last step before they exit. One killed before that write leaves the notice for the next prompt or wake. Only a kill in the instant between that write and the exit can still lose one notice; `tidegap queue show <id>` keeps its outcome. `tidegap queue notices` now waits its turn: while another delivery of the same session runs, it says so on stderr and prints nothing.
- **A queued task a busy ledger left with no time now runs.** When another process held the ledger's write lock while a provider-call task got its window and again when it was failed, the row stayed `queued` with no time and no tick took it. The tick's re-plan sweep (and the Python tick) now plans such a row two minutes after its enqueue, as a fresh enqueue does, or fails it with its error when planning fails for another reason; a row another process planned meanwhile keeps its plan. The Python `update_deadline` and `retry_task` no longer leave a provider-call row `queued` while they work, as the Node ones do not.
- **A failed in-process task whose failure a busy ledger refused no longer crashes the process.** A closure task (`defer`, `enqueue`) whose failure could not be written raised an unhandled promise rejection; the process now logs it and writes the failure again every 30 seconds until the ledger takes it, then rejects the task's promise (Node and Python).
- **The OpenClaw `cancel_all` counts only the tasks this call cancelled.** A task another process cancelled first is no longer counted and is listed in `errors` as "it is cancelled now, not by this call"; a task a tick claimed meanwhile is left running and listed in `errors` as "it is running now, not cancelled". The wording is that of the MCP `cancel_all` and `tidegap queue cancel --all`.
- **A task the ledger refused is not left behind.** When another process held the ledger's write lock past the 5 s wait, MCP `schedule_task` was refused but the task stayed in the server's memory as queued: `check_queue_status` listed it, `cancel_all` reported it on every call and the readiness line counted it. The ledger is now written first, so a refused task leaves nothing behind, and the answer says the task was not queued because the ledger is busy, and to try again. `cancel_all` and `tidegap queue cancel --all` count only the tasks this call cancelled; a task another process cancelled first is listed as "it is cancelled now, not by this call".
- **A stop right after the page server or the tick daemon starts is a clean stop.** `tidegap ui` printed its link and wrote `ui.json` before it listened for SIGTERM and SIGINT, and `tick --daemon` printed its first line before it did; a stop that came at once (the Mac app or a script that stops the server as soon as it starts) ended the process by the signal, and the page server left its `ui.json` behind. Both now listen first: the page server closes, removes `ui.json` and exits 0, the daemon exits 0.
- **A status read on the page no longer waits on the service manager.** The page server checked whether the background service was loaded (`launchctl print`, `systemctl --user is-active`) and read the sleep counter inside a status read, holding every open page and the Mac app for up to 5 seconds when the service manager was slow. The checks now run in the background: a read answers at once with the last answer and its age (`readiness.service_check`, an addition), says "Checking whether the background service is running…" before the first answer, and says when the service manager did not answer. `tidegap status` still waits for its answer. A cold status read with a service manager answering in 50 ms went from about 60 ms to about 1 ms.
- **"Start it with the Mac" leaves a guarded key file alone.** A key file in, or linked into, a folder macOS guards was opened and created by the page's install, unlike every other page read; the install now skips it and says so, through the same install code as `tidegap install`.
- **A theme or setting save keeps the config file's line endings.** Saving a setting added a final newline to a file that had none and rewrote a file with mixed line endings to CRLF on every line; each line now keeps its own ending and the file keeps its form. A byte-order mark an editor wrote stays at the file's start.
- **"Start it with the Mac" no longer holds up the page server, and one install runs at a time.** `tidegap install` and the page's install wait on `launchctl` and `systemctl` without blocking, so every open page and the Mac app keep their answers while the service manager works; a click that waits more than a minute answers that the service manager did not answer, and the status view shows the real result when the run ends. The page, a second page server, the Mac app and a terminal share one install lock: a second install answers busy before it writes anything. The lock is free at once when its installer's process is gone, and is taken over when it has not been touched for a minute of the system's monotonic clock, so a sleep or a clock change does not hand it to a second installer. A service-manager command that does not answer in 15 s is killed, and its install goes on with that answer. Unit files, the channels listener's included, are written through a temp file and a rename, and a reinstall does not restart the background service while a tick is starting. (#363)
- **Pause works beside a grey Run now in the new Jobs list.** A refused Run now's reason (`A run already starts at 02:20, within 5 minutes.`) stays on one line under it; its box grew to the reason's width and covered the Pause button to its left, so a click on Pause did nothing while a job's run was within 5 minutes. The reason now overflows to the left without widening the box.
- **No "Tasks run" or failure while the background service is still being checked.** After Start it, an install or the page server's start, the service check runs in the background; until it answers, `GET /api/view/status` says `state: "checking"` with the server's checking line, and no banner, no "· tasks run", no late tasks from time passed and no service problem show anywhere. A recent tick still decides at once. The page server now starts both checks (the service and the sleep reading) when it starts, so the first read waits less.
- **A wake or a notice is no longer promised in a session without the plugin's hooks.** `tidegap queue add --wake`, `jobs add | edit --wake` and `schedule_task` with `wake_session` or `wake_match` said the wake was on even when the Tidegap plugin was off in that Claude Code session, so nothing ever woke it. They now check the capture file the plugin's SessionStart hook writes: without it, the reply says `wake: not armed in this session (…)` and names `tidegap queue wait <id>` to run in the background (jobs: `tidegap queue list`); `--json` has `wake_armed: false` with the line in `notes` (jobs: `wake_note`, an addition, null when there is no line). When Tidegap cannot tell (the capture and the session's environment disagree, as after `/clear`, or the `claude` process is not found), the line says `not confirmed` instead. A plugin switched off in a running session keeps its capture until the next session start, so that case still reads as armed. A task bound to a session without the hooks and without `--wake` says that no notice comes with the next prompt. The task is still queued, the marker still written, and the exit code is still 0; outside Claude Code nothing changes.
- **"Open" in the Mac window no longer does nothing.** That window opens no new tab; in a Mac app that saves downloads (`TidegapMac/<version> (downloads)`), an image's Open is grey with `Open works in a browser. Here, use Save.` and Save does the work. A browser and an older Mac app are unchanged.
- **Connecting the Claude limits keeps the shape of Claude Code's settings file, and finds it under `CLAUDE_CONFIG_DIR`.** `tidegap usage install-hook`, `--remove`, the install question and the page's Connect rewrote `settings.json` with two-space indent, LF and a final newline, and a file that began with a byte-order mark was read as broken JSON; the file now keeps its BOM, line ends, final newline or its absence, and indent. With `CLAUDE_CONFIG_DIR` set they read and write `settings.json` there, the file Claude Code reads, not `~/.claude/settings.json`, and their messages name that file; a `CLAUDE_CONFIG_DIR` that is not a full path is refused. They now refuse, with the reason and no write, a file whose values a rewrite would change (a duplicate key, a number such as `1e3` or `1.0`, a key that is a number), a file that is not UTF-8, a link to a missing file and a read-only file, which they used to rewrite. A rewrite keeps the file's owner, and two at once take turns instead of one losing its change.
- **A task queued after `/clear` belongs to the new session, and an old session file no longer names a new process.** The CLI now takes the session from `CLAUDE_CODE_SESSION_ID`, which Claude Code updates on `/clear`, before the session file of Tidegap's hooks. Before, a session that ran `/clear` with the plugin off bound `queue add` and `jobs add` to the session before `/clear` and called its wake "not confirmed"; now the task belongs to the new session and the command says the wake is not armed. A session file written before its `claude` process started (left by a process whose pid came back) is now ignored, by the CLI and the MCP server.

## [0.32.0] — 2026-12-06

### Added

- **`pnpm perf` counts the processes that stay up.** The page server, the channels daemon, the waiter and the MCP server are counted over a window of their life: the harness asks each one for its running totals with `SIGUSR2` and reports the difference, so a daemon is measured without stopping it, by its command line, with no product module in the measuring process. New counts: the bytes of the values SQL returns (`rowBytes`), statements prepared, commits and file reads. New workloads: the page server per commit by another process (meta only or a new task, without and with a connected page), the Mac app's minute (`/api/summary` with a cursor, `/api/jobs`), the page's refresh and a task detail, a page open's static files, the channels daemon's code at start, the second idle tick with a paired Telegram chat, the waiter under commits, and one MCP `schedule_task` plus `cancel_all`. Measured on 0.30.0 at 20,000 tasks: one summary poll with a cursor reads 23,715 rows (120 MB of values, 648 ms CPU; at 1,000 tasks 1,235 rows, 38 ms); one commit that changes no task makes the page server re-read 20,100 rows; a page open sends 447 KB; the channels daemon loads 1.0 MB of code. Memory and CPU are reported, never enforced.
- **`pnpm perf --target`, `--profile`, `--long` and `--offline`.** `--target <dir>` runs the same workloads on another built checkout and records its version and commit; `--profile <ids>` prints the functions and module top-levels with the most self time; `--long` adds the 600 s channels window and the 180 s page-server memory mark; `--offline` leaves out the one workload that needs the npm registry and prints `PASS (skipped: install-unpacked-cli)`.
- **Budgets for the page server, the channels daemon, the MCP server and the logs, and the 0.30.0 baseline.** `scripts/perf/budgets/ui.json`, `channels.json`, `mcp.json` (with the MCP entries of `output.json`) and `logs.json` hold 72 load-independent maximums (69 new at the values of `main`, 3 moved); `scripts/perf/baseline/0.30.0.json` is every workload measured on a build of tag `v0.30.0` (7 runs); `scripts/perf/fixtures/schema-0.30.0.sql` is the schema of a ledger 0.30.0 creates. `pnpm perf --check`: about 100 s locally, and the CI perf step 59 → 132 s.

### Changed

- **A hidden app page no longer re-fetches its task lists on every task event.** The page (the Mac app's window or a browser tab) re-read the pending list, the finished list (1,000 rows, about 1.41 MB at 1,000 tasks and more) and the status on each change event, shown or not. A hidden page now notes what changed and, when it is shown again, refreshes once and updates its open views: 3 requests and about 1.41 MB per event while hidden → none, then one refresh. A page that is never reported hidden behaves as before.
- **The Mac app learns the runtime's version without starting a process.** Every 5 minutes it compared the running page server with `tidegap --version`: 288 processes a day, about 31 ms each. When the command it launches is the CLI's own `dist/index.js` (as `node <file>`, or through the bin symlink `npm install -g` makes), it now reads the `version` of the `@tidegap/cli` `package.json` next to it, which is what `--version` prints; a version-manager shim or any doubt still runs `--version`. An hour of polls: 12 → 0 process starts (the shim form stays at 12). A runtime update still restarts the page server at the next check.
- **The ledger counts its own changes.** Nine triggers (`ledger_change_count_<table>_<insert|update|delete>` on `tasks`, `task_events` and `jobs`) add one to the meta key `ledger_change_count` inside every row write, by any process, version or core; meta writes (the tick's readiness, the channels heartbeat) never move it. A process that watches the ledger can now tell "a task, event or job changed" from "only meta changed" with one row read; nothing reads it yet. Both cores create the same triggers on open; a ledger from 0.29.1 or 0.30.0 migrates once (18.6 ms at 20,000 tasks; the next open 0.7 ms) and keeps every row, and 0.29.1, 0.30.0 and 0.31.0 CLIs keep reading and writing a migrated ledger. Each trigger costs a write about 10 µs more (a few hundred writes a day). The counter's statements never meet a uniqueness conflict, so a writer's upsert or `INSERT OR IGNORE` behaves as before.
- **An index on `tasks(status, enqueued_at)`, and the Python core uses the TypeScript index names.** The rows of one status in enqueue order are read through the index instead of being sorted: the hot statements whose plan scans or sorts go 2 → 1 at 0, 1,000 and 20,000 tasks (the one left is the complete `queue list --json` read). The newest 20 finished tasks can be found from the index alone: 16 ms → 0.09 ms at 20,000 tasks once a reader uses it. A ledger the Python core creates now has `tasks_status_idx` and `tasks_enqueued_idx`, not `idx_tasks_status` and `idx_tasks_enqueued_at`; an existing ledger keeps its old ones. `tidegap.__version__` is read from the package metadata on first use instead of at import (`import tidegap`: 62.6 → 62.9 ms, no measurable change, since a dependency already loads the metadata module).
- **Narrow store reads for the resident processes.** `TaskStore` gains `ledgerChangeCount()`, `taskFingerprints()`, `pendingProviderCounts()`, `countUnread(filter)`, `listUnreadForSession(sessionId, limit)` and `newestCutoff(statuses, n, filter)`, and the list filter `enqueuedSince`: each returns what a full read plus today's JavaScript returns (tested on ledgers with odd values in every column it reads), reading only the columns or rows it needs through an index. No caller uses them yet.
- **`tidegap channels serve` and `tidegap ui` load only their own code.** The Telegram listener and the page server stay up all day, and each loaded the whole 1.0 MB CLI program. The executable now runs them from their own bundles (`dist/entries/channels-serve.js`, `dist/entries/ui-server.js`) when the command line is exactly a shape the listener unit, the Mac app or the docs use (`channels serve` with `--once` and `--db <path>`; `ui` with `--no-open`, `--port <n>`, `--db <path>` and `--region <code>`); any other command line, `--help` included, goes to the program as before, and the program's own `ui` and `channels serve` run the same code. Output, exit codes, log lines and the SIGTERM stop are unchanged. The LaunchAgent, the systemd unit and the Mac app keep the command line they have, so an installed runtime takes the lighter process at its next start with no new `tidegap install`. Code loaded: the listener 1,018 → 466 KB, the page server 1,018 → 599 KB (4 → 3 files each); listener RSS after 60 s 66.7 → 54.1 MB, page server RSS 3 s after start 69.8 → 47.8 MB with an empty ledger (memory is reported, not enforced). The CLI tarball grows 486 → 760 KB, because the core code these processes share with the program is in three bundles.
- **Every other CLI command loads less at start.** A command now loads the page server's and the listener's code only when it runs them, and `node:http`, `node:https`, `node:dns` and `node:tls` only when a channel sends: on Node 26, `node:http` alone cost about 8 ms per start. `tidegap status` with an empty ledger: 54 → 43.6 ms (`--version` 30 ms), 1,018 → 919 KB of code, 18 → 14 built-in modules, RSS 63.2 → 55.9 MB; every command the harness runs loads 919 KB instead of 1,018 KB. Output is unchanged.
- **The page server re-reads the ledger only when a row changed, and only while a client listens.** On each commit by another process (a task write, but also the tick's readiness and the channels heartbeat) it re-listed every row and column of the ledger, with or without a page or the Mac app connected. It now polls `PRAGMA data_version` only while a client listens, then reads the ledger change counter, and reads the task fingerprints (six columns) and the job revisions only when the counter moved; the events it sends are the same. At 20,000 tasks: rows per meta-only commit with a client 20,103 → 1, with no client 20,100 → 0; bytes per task commit with a client 108.0 → 1.79 MB, CPU 507 → 113 ms; rows read at start 20,230 → 130; server RSS at 3 s 394 → 42 MB. A client that subscribes after a recent API answer, with a commit in between that nobody told it, gets one `tasks` event with no ids and `"jobs": true`: reload everything.
- **The summary, the task lists and a task's detail read only the rows they return.** `GET /api/summary?since=` (the Mac app, every 60 s) counted statuses and unread tasks by listing them and listed every finished task; it now counts in SQL and reads finished tasks from one day before the cursor: 23,715 → 2,511 rows and 648 → 28 ms CPU at 20,000 tasks (1,235 → 411 rows at 1,000). A limited list (the page's finished list, `limit=1000`) reads from its limit-th newest row on, and a detail reads its children by parent: a page refresh 21,236 → 3,240 rows, a task detail 39,055 → 9 rows. The answers are the same, byte for byte.
- **The page's files are read once when the server starts and sent gzip-compressed.** Each page open read 29 files from disk and sent 447 KB; now 0 file reads and 146 KB when the browser accepts gzip. A client that does not ask for gzip gets the same bytes and headers as before. A running server keeps the files of the install it started from, so the page and its API always come from the same version: after an update, the new page comes with the new server.
- **The wake waiter reads its session's tasks only when a task, event or job changed.** After any commit by another process, the waiter of a session that waits for a wake re-read that session's notices, open tasks and jobs, also when the commit only wrote meta (the tick's readiness every 5 minutes, the channels heartbeat about every 100 s). It now reads the ledger's change counter and the notices' start key first (two one-row reads) and reads the rows only when one of them moved; since a notice can also age out by the clock, a commit it skipped is still read for once 100 s passed since its last read, with or without a later commit. A wake comes at the same poll as before, also for a write by an older CLI or the Python core. Statements per meta-only commit 5 → 2 (task statements 4 → 0).
- **A new session and every `/tidegap` command start `node` once, not twice.** The plugin checked the CLI against its minimum version with `tidegap --version`, a second `node` start. It now reads the `version` from the CLI's `package.json` when the CLI is the `@tidegap/cli` package's `dist/index.js` (the `npm install -g` link or the runtime folder), the file is valid JSON and the version is 0.30.0 or later, which is exactly what `--version` prints, and the `node` that runs it is Node 20 or later by the `include/node/node_version.h` its install ships; a shim, a missing, unreadable or malformed file, another package, an older CLI, a node without that header or older than 20 still asks `--version`, so every line the plugin prints is unchanged. It uses only `readlink` and `awk`. Session start (new session): node starts 2 → 1, programs 11 → 9, 151 → 104 ms; wrapper: node starts 2 → 1, 123 → 72 ms (median of 15, 1-minute load about 20).
- **The session-start line counts unread tasks instead of reading them.** `tidegap queue list --unread --hook` read every unread task with every column to print one count and name this session's tasks. It now counts them in SQL and reads only this session's finished unread tasks, in one read transaction; the text is byte-identical. Rows read 65 / 155 / 1,865 → 66 at 0, 1,000 and 20,000 tasks (65 of them are the schema reads at the open); at 20,000 tasks 120 → 57 ms and 127 → 55 MB.
- **The MCP server's readiness line and `cancel_all` read only pending rows.** Every `schedule_task` reply ends with a readiness line, and it read every row of the ledger to count the pending tasks per provider; `cancel_all` read every row to find the queued and scheduled ones. The readiness line now counts pending providers in one SQL statement, and `cancel_all` reads only the queued and scheduled rows, then cancels each with the same compare-and-set as before. At 20,000 tasks one `schedule_task` reads 20,052 → 3 rows (107.9 MB → 760 B of row values, 368 → 24 ms) and one `cancel_all` 21,102 → 2,102 rows (672 → 259 ms); every reply is byte-identical.

- **The idle tick and the OpenClaw sweep read only the rows they can act on.** The due sweep, the Batch step, the re-plan sweep and the wake check read every scheduled or open row and filtered them in JavaScript; each now narrows its read in SQL with a new list filter and keeps the same JavaScript check, so which rows run is unchanged, and so is their order in `tidegap tick`. One order can change in the OpenClaw sweep, which keeps its scheduler between sweeps: a row another process wrote now joins the sweep's order when it may be due, not at the first sweep after it was written, so a row queued through OpenClaw can run before an older row from the CLI when both come due in the same sweep. A time bound in SQL leaves out only a strict ISO time beyond it by more than a minute (a day for a time without a zone, which JavaScript reads as local time); NULL, empty and any other stored form are read as before. The tick counts the pending providers in SQL once before it dispatches and once for its notifications, instead of three full reads of every pending row; the Batch step reads nothing when no adapter can submit a batch; the OpenClaw sweep reads only the rows of providers it has no adapter for and has not named in its log yet, and after the tick it checks the provider of each row that failed for want of an adapter, so a row that came due while the tick ran stays scheduled. Rows returned by an idle `tidegap tick --once`: 391 → 326 at 0 tasks, 691 → 330 at 1,000, 7,341 → 980 at 20,000 (statements 76 → 70, 576 → 570; ledger opens 6 → 5). One OpenClaw sweep: 200 → 0 rows at 1,000 tasks, 4,500 → 300 at 20,000 (25 → 13 ms). The system time zone is resolved only when a quota entry names none.
- **The tick skips housekeeping that cannot find anything new, and starts no `ps` for its own lock.** The result-file sweep runs only when a task or task event changed since a sweep that left nothing to retry (meta `result_files_swept_count`; the ledger change count covers every writer, the Python core included); at 20,000 tasks its read cost 27-90 ms per tick. The attachment store is swept at most once an hour (meta `attachments_swept_at`). This changes one thing you can see: a run's attachment folder is removed up to one hour later than before, so it can stay for 30 days and up to one more hour after it was last written. The tick lock takes this process's start time from the wall clock Node read when the process started (`performance.timeOrigin`, which a sleep does not shift), in the form `ps` gave; `ps` is still read for another tick's pid. Programs per idle tick 4 → 2 and child processes 2 → 1 on macOS.
- **The tick prints the "no EIA API key" line once per UTC day and region, not on every tick.** In a US region without `TIDEGAP_EIA_API_KEY`, every tick with a channel that subscribes to clean windows (288 a day) repeated the line in `~/.tidegap/logs/tick.log`. The tick now prints it on its first tick of the UTC day, and again after a region change; it records the day in the meta key `eia_notice_day`, and a tick that could not record it prints the line again on the next tick; a tick that had the key forgets the day, so a key removed later the same day brings the line back. A `tick --daemon` follows the same rule (it printed the line once per process). Other commands, the page server and the MCP server print it as before. What a second idle tick of the day writes to its log: 176 → 67 B.
- **`tick.log`, `ui-tick.log` and `channels.log` stay under 5 MiB.** The three logs in `~/.tidegap/logs` grew without a bound (a live `tick.log` was 1.65 MB). The process that writes one (the tick before each tick, the listener before each Bot API call) now copies it to `<name>.1` when it passes 5 MiB, replacing an older `.1` (mode 0600), and truncates it in place; launchd, systemd and the page's dispatcher append, so the next line starts the empty file. Only these default files rotate: a terminal, a pipe, a file you chose or a link is left alone, and a log that cannot be rotated (a read-only folder, a full disk) stays as it was, with nothing printed. A lock keeps two processes from both copying, a copy cut off before the truncation is done again by the next run, and a rotation that failed is tried again by the same process after 15 minutes. A line that another process writes to the same log in the instant between the copy and the truncation can be lost.

### Fixed

- **Two processes opening a new ledger at the same moment both work.** The TypeScript store switched a new file to WAL before it set its 5-second wait, so when the tick and a hook opened a ledger that was not yet in WAL mode at the same moment, one of them could fail with `database is locked`. It now sets the wait first (the Python store already waited).

## [0.31.0] — 2026-12-05

### Changed

- **`tidegap queue list` prints the open tasks and the 20 newest finished ones; `--all` prints every task.** The table listed every task the ledger ever held: 3.3 MB of text, 0.61 s and 420 MB at 20,000 tasks, and about 167 B per task in an agent's context through `/tidegap:check`. It now shows every open task (queued, scheduled, running, submitted) and the 20 newest finished ones, with any filter; when it leaves finished tasks out, it ends with the counts of every matching task and a line such as `480 older finished tasks not shown; tidegap queue list --all lists every task.` That line repeats the filters and the `--db` you gave. The counts and the rows come from one read transaction, so they agree while a tick writes. `tidegap queue show <id>` still finds any task, however old, and `/tidegap:check` takes `--all`, which before did the same as no argument. With 20 finished tasks or fewer, and with `--all`, `--json` or `--hook`, the output is unchanged. At 20,000 tasks: 3,349 KB → 179 KB of text, 20,115 → 1,139 rows read, 615 → 71 ms, 420 → 72 MB (time and memory include the bundled CLI start-up below); at 1,000: 167 KB → 12 KB. `queue show` finds a task's children through the parent index (20,120 → 70 rows, 476 → 57 ms at 20,000), and `queue cancel --all` reads only queued and scheduled tasks.
- **The MCP `check_queue_status` summary lists the open tasks and the 20 newest finished ones; `all: true` lists every task.** Without a task id the reply named every task ever: 1,990 KB, 400 ms and 428 MB at 20,000 tasks. It keeps the counts of every task, lists the open tasks and the 20 newest finished ones, and ends the task list with `N older finished tasks not shown; call check_queue_status with all: true to list every task.` The new optional `all` parameter gives the old reply byte for byte, and a ledger with 20 finished tasks or fewer gets it too; `task_id` still finds any task, however old. The tool and parameter descriptions say when to ask for every task. At 20,000 tasks: 1,990 → 115 KB, 20,265 → 1,289 rows, 400 → 41 ms, 428 → 90 MB; at 1,000: 97 → 7 KB; `tools/list` 32,187 → 32,494 B. A task's children are read through the parent index.
- **`/tidegap:check`, the skill and the docs describe the bounded lists.** `/tidegap:check --all` now runs `tidegap queue list --all` (it was the same as no argument). The plugin's wrapper now needs CLI 0.31.0 or later, because an older CLI rejects `--all`: with a 0.29 or 0.30 CLI, every `/tidegap` command prints the one update line and exits 1, and a new session says so once. The CLI docs page has a "Long ledgers" note: the bound, `--all`, and that `queue list --json` stays complete, so its size grows with the ledger.

### Fixed

- **A runtime folder installed from the `@tidegap/cli` tarball is about 5 MB again, not 68 MB.** 0.30.0 made the `openai` and `@anthropic-ai/sdk` SDKs development dependencies of the CLI. `@tidegap/core` names them as optional peers, so npm marks them as both development and optional, and `npm install --omit=dev` inside the unpacked package (the shape of `~/.tidegap/runtime/cli`) kept them and the 5 packages they need: 6.0 MB and 601 files with 0.29.1, 67.6 MB and 8,617 files with 0.30.0, 5.4 MB and 431 files now (`@tidegap/core` and `undici`). The CLI no longer lists the SDKs as development dependencies, and no longer lists `commander`, which the bundle already holds, as a dependency. `npm install -g @tidegap/cli` and `npx` never installed the SDKs. Without the SDKs, an `anthropic` or `openai` task fails with "not installed", as in 0.29.1 and in every global install; to use these runners, install the SDK next to the CLI: `npm install -g @anthropic-ai/sdk` (or `openai`) for a global install; inside a runtime folder, `npm install --omit=dev --save-prod @anthropic-ai/sdk`, because a plain `npm install` there skips an optional peer. `pnpm perf --check` now makes this install and checks the exact names of the packages it puts there. `apps/macos/scripts/sync-runtime.sh` no longer refuses a runtime that lists a dependency the repo dropped, such as `commander` in a 0.30.0 runtime.

## [0.30.0] — 2026-12-05

### Added

- **`pnpm perf`: a kept performance harness for every hot path.** One command measures, in an isolated HOME on synthetic ledgers of 0, 1,000 and 20,000 tasks: CLI start-up, the plugin wrapper and every hook, the wake waiter, the idle tick, the OpenClaw sweep, the MCP server, the page server, the channels daemon, the packages and the always-loaded plugin text. It names each process by its command line, so a daemon in another language can be judged by the same workloads. It counts programs started (PATH shims), modules and bytes loaded, SQL statements, rows returned and ledger opens (a Node preload), and reports wall time, CPU and peak RSS without enforcing them. It writes a JSON file and prints a table; `--compare` prints before → after. On 0.29.1 it measures 287 modules per CLI start, 22 programs per cron-guard call, 46,391 rows and 594 statements per idle tick at 20,000 tasks with 50 jobs, 3.35 MB of `queue list` text at 20,000 tasks and 2.2 CPU-seconds a minute for a waiter with a pending wake.
- **Perf budgets in CI, and the committed 0.29.1 baseline.** `scripts/perf/budgets/<area>.json` holds 72 load-independent maximums (modules, programs, node starts, multi-pid `ps` calls, SQL statements and rows, reply and tarball bytes, plugin text bytes, packages with install scripts), each set to its 0.29.1 value. `pnpm perf --check` prints `PASS` or one line per failed budget; `--process-only` leaves out the Node-only budgets (modules, SQL), so a daemon in another language is checked without editing a budget file. The Node 24 leg of CI runs it after its own build, and `pnpm preflight` runs it too. `scripts/perf/baseline/0.29.1.json` holds every metric, wall times with the machine, Node and load.

### Changed

- **A waiting wake waiter costs about 0.06 s of CPU a minute instead of about 1.5 s.** Started by the Stop hook, the waiter checks every 5 s that the session's `claude` process and the hook's shell still run. It asked `ps` about both pids in one call, and on macOS a `ps` that names several pids reads the whole process table (about 0.1 s of system CPU each time). It now asks once per pid, which costs almost nothing. The checks and what counts as gone (a gone pid, a pid that runs another process or has a new parent, three unreadable looks in a row) are unchanged. Measured over 60 s with `TIDEGAP_HOOK_PID` set, children included, Node start-up subtracted: 1.52 → 0.06 CPU-s (median of 7; 1-minute load 4-13).
- **The cron guard passes an ordinary Bash command in about 17 ms instead of about 50 ms.** Before its full parse, the guard checks the command text, with backslashes and line breaks removed, for the words its rules need (`crontab`, `launchctl`, `systemctl`, `tidegap`, `jobs`, `queue`) and for the start of `jobs` or `queue` right before a quote (quoted data the parse drops can join the two sides into one word). A command with none of them passes at once, with 7 programs instead of 21; every other command gets the full parse, so the guard asks for exactly the same commands as before. `TIDEGAP_GUARD_FULL=1` in the environment that starts `claude` turns the early exit off. Median of 9, 1-minute load 4-5: 167 B 50.4 → 17.3 ms, 5.5 KB 61.6 → 16.5 ms, 200 KB 562 → 65 ms; a command that holds a rule word pays 2 more programs (crontab -e: 37.8 → 46.8 ms).
- **A new session no longer starts a `ps` for each other live session.** The SessionStart capture hook removes the capture files of `claude` processes that no longer run. It asked `ps` about each file's pid; it now tries the shell's `kill -0` first, which starts no process, and asks `ps` as before only when that fails (a gone pid, or another user's pid) or when the file name holds a pid `kill` could read as a process group (0, a leading 0, 8 or more digits), so the same files are kept and removed. With 30 live sessions: 42 → 12 programs, 118.7 → 27.1 ms (median of 9, 1-minute load 11.5).
- **The ledger has three more indexes, created on open in both cores.** `tasks(status, read_at)`, `tasks(status, completed_at)` and `tasks(job_id, status)` have the same names in the Node and Python cores, and a 0.29.x process ignores them and keeps working on the same file. The unread read at session start uses the first one: at 20,000 tasks it takes 80 ms instead of 115 ms with 1,800 unread, and 0.0 ms instead of 19.5 ms with none (in process, median of 7, 1-minute load 65). The first open of a 0.29.1 ledger with 20,000 tasks creates them in 91 ms. A ledger open makes three fewer SQL calls, so an idle `tidegap tick --once` runs 576 statements instead of 594 at 20,000 tasks and 50 jobs.
- **The wake waiter's check reads only recent finishes.** Its read of completed tasks still waiting for a result file now covers the 7-day notice window plus one day, through the new `(status, completed_at)` index, and finds the same tasks: 5.6 ms instead of 49 ms per check for one session at 20,000 tasks (in process, median of 7, 1-minute load 54). The tick's own result-file sweep still reads every completed task.
- **The idle tick and the OpenClaw sweep read only the rows their sweeps can act on.** The quota sweep reads queued and scheduled quota-reset tasks, the re-plan sweep scheduled tasks, and the carbon-budget status and alert completed tasks of the current window plus one day, where each read every task before. Each keeps its own filter, so the tasks it acts on are unchanged. Tasks queued in the same millisecond now list in the order they were queued under every filter; a filtered list (several statuses, `--unread`, `--session`) could order them by status or finish time before. At 20,000 tasks and 50 jobs, an idle `tidegap tick --once` reads 7,341 rows instead of 46,391: 262 ms instead of 1,517 ms and 119 MB instead of 519 MB peak memory (median of 7; 1-minute load 47 before, 49 after). An OpenClaw sweep reads 4,500 rows instead of 43,550: 151 ms instead of 2,373 ms.
- **`tidegap --version` answers without loading the program.** `dist/index.js` is now a thin entry: a bare `--version` or `-V` prints the version from the package's `package.json`, the same bytes commander printed, and any other arguments load the program from `dist/program.js`. The plugin wrapper's version gate, every new session and the Mac app run it. Measured with `pnpm perf`: 287 modules (3.07 MB) → 1 module, 140.7 → 30.1 ms (node floor 27.4 ms, load about 10).
- **Commands that make no model call load no `undici`, and two `Intl` objects are built on first use.** `undici` (110 modules, 1.1 MB) is imported on the first model call under a time limit and kept for the process; a failed import fails that call with the import's own error and never falls back to Node's `fetch`. `limitDispatcher` in `@tidegap/core` now returns a promise. The language names and the grapheme segmenter are built when first needed. Every CLI start: 287 → 178 modules, 3.07 → 1.94 MB; `queue notices --hook` 128.6 → 90.1 ms in the same run (load 8 to 9).
- **The CLI program ships as one bundled file and uses V8's compile cache.** A measured comparison of lazy command imports, a single-file bundle and the compile cache picked the bundle with the cache. `dist/program.js` now holds the program, `@tidegap/core` and `commander` (esbuild, names kept), and the entry turns on V8's compile cache where Node has it (22.1 and later), in `~/.tidegap/cache/node-compile-cache` and only when `~/.tidegap` exists, never in the shared temp folder; `NODE_DISABLE_COMPILE_CACHE=1` turns it off and a `NODE_COMPILE_CACHE` you set wins. Node checks each entry against the file's content and its own version, and a folder it cannot write is skipped without a word. `dist/index.js`, the `./usage`, `./session` and `./forecast` exports and `ui/` stay where they were, and every command prints the same bytes. Every CLI start reads 4 files (1.01 MB) instead of 287 (3.07 MB): command and hook starts take 46 to 54 ms instead of 120 to 153 ms (median of 7, node floor 25.5 ms, load about 3.5), the plugin wrapper 268 → 87 ms, SessionStart 261 → 100 ms. The `@tidegap/cli` tarball carries only the entry, the bundle, the files the exports reach, `ui/` and `dist/THIRD-PARTY-NOTICES.txt` (the licence of `commander`, which the bundle includes): 236 → 80 files, 520 → 484 KB. `@tidegap/cli` itself (`dist/index.js`) exports nothing now: `buildProgram` and `readCliVersion` are gone from it, and the `./usage`, `./session` and `./forecast` exports are unchanged.

## [0.29.1] — 2026-12-05

### Added

- **`tidegap jobs snippet --cli` prints the agent rules block for an agent that runs shell commands.** The block queues prompt jobs with `tidegap jobs add --provider <p> --prompt -` and one-off tasks with `tidegap queue add --runner <p> --by <when> -`, with the prompt in a quoted heredoc, reads results with `tidegap queue show` and `tidegap queue list`, and leaves command tasks to the user. It prints no MCP server entry: with `--host codex`, `cursor`, `gemini` or `opencode` it gives the host's rules file (and OpenCode's bash rules) only. `--host claude --cli` prints the Claude Code block. `tidegap install` now prints the CLI block and names `tidegap jobs snippet` for the MCP variant.

### Changed

- **The docs recommend the CLI wherever the agent can run shell commands, and the MCP server where it cannot.** A CLI call is one short-lived process; an MCP server is a resident process in every session. `/install.md` and the Hosts page open with a "Which path to use" table: Claude Code uses the plugin (CLI mode), OpenClaw its own plugin, Codex CLI, Cursor, Gemini CLI and OpenCode the CLI with the agent rules block from `tidegap jobs snippet --cli`, and Claude Desktop, Windsurf, Cline, Goose, Continue, Zed and other MCP hosts the MCP server, with the CLI as the alternative where the agent can run shell commands. The MCP server gets a start for daily use, documented once in `/install.md`: install `@tidegap/mcp` globally and start `dist/server.js` with the absolute path of `node`, with no `npx`. The install box, the Install, Hosts, Jobs, MCP tools and FAQ pages, `llms.txt`, `QUICKSTART.md`, the root README and the MCP server and plugin READMEs follow.

## [0.29.0] — 2026-12-05

### Added

- **`tidegap queue add` takes the region, a carbon budget, an output file and a quota-reset series, and prints the plan it made.** `--region <zone>` picks the grid region (an unknown zone exits 2 with the closest ones). The LLM runners also take `--carbon-budget <grams>`, which queues nothing and exits 1 when no window inside the deadline stays under the budget (when the forecast changes between that check and the commit, the task is recorded as failed and the command still exits 1 with the reason), `--output <file>` for a JSON copy of the result and receipt, and `--repeat quota-reset` with `--by quota-reset`. The text output now names the title, the region and where it came from, the estimated carbon, the grid source (with the warning for synthetic data) and the ledger, and `--json` adds `region`, `estimated_carbon_g_co2` and `grid_source` after the keys it had. The MCP server and the CLI print the grid source line from one shared module.
- **`tidegap queue cancel --all`, `queue reschedule --deadline` and text from stdin.** `queue cancel --all [--status queued|scheduled]` cancels every pending task, prints `Cancelled N of M`, names each task it could not cancel and exits 1 then, and frees the wake of each session it leaves with nothing to wait for. A task a tick started meanwhile keeps running and is named as not cancelled. The MCP tool `cancel_all` now does the same and prints the same count line. `queue reschedule <id> --deadline <when>` sets a new deadline, earlier or later, and plans the task again. `queue reply <id> -` and `jobs add --prompt -` read the text from stdin, so no text has to pass through a shell command line.
- **`tidegap plan` and `tidegap grid`.** `tidegap plan --by <when> [--region] [--carbon-budget] [--model]` previews the window a task would get and queues nothing; a budget no window meets exits 1 with the cheapest window's cost. `tidegap grid [zone] [--hours 1-72]` prints the hourly forecast. Both print the text of the MCP tools `recommend_window` and `get_grid_forecast` (`plan` adds the region and its source first), take `--json`, and exit 2 on an unknown zone. The CLI docs page has a table of every MCP tool and its CLI command. The two formatters now live in the CLI package (`@tidegap/cli/forecast`), and the MCP server imports them, so its text is unchanged.
- **The Claude Code plugin has one wrapper that runs the CLI, and a new session says when the CLI is too old.** `scripts/tidegap` in the plugin finds the CLI as the hooks do (`tidegap` on `PATH`, else the runtime CLI with its `node`), checks that it is 0.29.0 or later, then runs it with the arguments and passes stdin, the output and the exit code through. With no CLI it prints one line that names `npm install -g @tidegap/cli` and exits 127; with an older CLI it prints the update command and exits 1 before the command runs, because an older CLI would store a `-` as the text it should read from stdin. A new session with an older CLI gets the same line once, and the no-CLI line now says that the `/tidegap` commands need the CLI too. The cron guard asks before the wrapper form of `queue add --runner command` and `jobs add --command` as it does for `tidegap`, and its reasons and the recurring-work hint now point at `/tidegap:defer` instead of an MCP tool.

### Changed

- **`queue cancel --series` on a run of a job ends the job, and `jobs add` takes the defaults of a job queued from a session.** The run is cancelled, no further run is planned, the output says `job <id>: ended`, and the session's wake is freed when nothing else is left for it. `jobs add` with a prompt now takes the prompt's first line as the title when `--title` is not given. A prompt job added inside a Claude Code session runs in the session's project folder unless `--cwd` says otherwise, and without `--tools` a `claude-code` prompt job gets the file tools when it runs in that session folder, else the web tools (before: none); a `--cwd` elsewhere never adds the file tools by itself, and other providers keep none. Command jobs keep `~` and still need a title. A usage error of `queue cancel` now exits 2.
- **The Claude Code plugin runs the CLI and starts no MCP server.** The plugin no longer ships `.mcp.json`, so a session with it no longer keeps an `npx -y @tidegap/mcp` process (about 108 MB with its `npm` wrapper) running while it idles. Each `/tidegap:*` command runs `tidegap` once through the plugin's wrapper, in one Bash call that its `allowed-tools` pre-approves: `/tidegap:defer` runs `queue add` or `jobs add`, `/tidegap:check` runs `queue show` or `queue list`, `/tidegap:cancel` `queue cancel`, `/tidegap:plan` `plan`, `/tidegap:grid` `grid`, and so on. A prompt or reply text goes on stdin through a quoted heredoc, so the shell expands nothing in it. The CLI finds the session itself, so `--wake` arms the same wake the Stop hook waits on. `/tidegap:defer` now takes `--carbon-budget` (`--budget` still works), `--wake`, `--until` and `--count`. `/tidegap:expedite` and `/tidegap:retry` mark the task due, and the next tick runs it. The plugin needs `@tidegap/cli` 0.29.0 or later.
- **The plugin's skill and README describe CLI mode, and the MCP server is an opt-in.** The `tidegap` skill now lists the CLI call behind each `/tidegap:*` command and names no MCP tool; the README says to install `@tidegap/cli` (and `tidegap install`) with the plugin. Who wants the MCP tools in Claude Code too, for example when the Bash tool's sandbox cannot write `~/.tidegap`, adds the published server as one `node` process, with no `npx`:

  ```bash
  npm install -g @tidegap/mcp
  claude mcp add --scope user tidegap -- "$(command -v node)" "$(npm root -g)/@tidegap/mcp/dist/server.js"
  ```

  Run both lines again after a Node or Tidegap upgrade. A new docs check (K28) fails when the plugin ships a `.mcp.json` or an `mcpServers` entry again, or names an MCP tool outside the README's opt-in section. Running sessions keep their old plugin and its server until they restart.
### Changed

- **The docs name CLI mode as the Claude Code path.** The root README, the site's install, hosts, jobs and handoff pages, `/install.md`, the host list, the marketplace descriptions and the MCP server README no longer say that the plugin wires up the MCP server. They give the plugin install with the CLI (`npm install -g @tidegap/cli`, `tidegap install`) and the opt-in MCP start without `npx`: `npm install -g @tidegap/mcp`, then `claude mcp add --scope user tidegap -- "$(command -v node)" "$(npm root -g)/@tidegap/mcp/dist/server.js"`. Other MCP hosts keep `npx -y @tidegap/mcp`. The CLI, MCP tools, config, FAQ and install pages, `llms.txt` and `CONCEPTS.md` follow as well: the FAQ says why the plugin starts no MCP server and how to add the MCP tools, the MCP tools page points to the CLI command of each tool, and the docs say that `/tidegap:expedite` and `/tidegap:retry` act on the next tick and that the plugin refuses a CLI older than it needs, with the update command.
### Fixed

- **Redaction catches a longer key, a key that ends in a dash, and a Bearer token with `+`, `/` or `=`.** A Google API key whose last character is `-` was kept when a space followed it. An `AKIA` id with more than 16 characters, a `ghp_` token with more than 36, and a key glued to `_` or a word after it were kept whole. A Bearer token was cut at its first `+`, `/` or `=`, so its tail stayed visible, or it was kept whole when the part before that character was short. A key pattern now runs to the end of the key's characters, and a Bearer token takes every RFC 6750 token character, in both cores. The OpenClaw plugin's OS notification now uses the same default set instead of an old copy of it, and a cut output that starts with a Bearer tail with `+`, `/`, `~` or `=` drops that tail whole.
- **Custom redaction patterns behave the same in Node and Python.** A `redactInReceipt` pattern is read as JavaScript reads it, in both cores. In Python, `\d`, `\w` and `\b` now match ASCII characters only, and `\s` matches the JavaScript space set. A pattern with an inline flag such as `(?i)` or `(?i:...)` is skipped in both cores, as are the groups only Python knows (`(?P<name>...)`, `(?#...)`). Before, Python applied `(?i)`, and Node 24 and later applied `(?i:...)`. Python also reads a JavaScript named group, `[^]` and a `-` next to `\w` in a class as Node does. Both cores. Python still skips a pattern `re` cannot compile, such as a lookbehind of variable width, where Node applies it.
- **Session notices name `/tidegap:check` first.** The notice on the next prompt and the session start block told the session to read a result with the MCP tool `check_queue_status`, which a plugin in CLI mode does not have. They now say "Read one with: /tidegap:check <id> (or tidegap queue show <id>)." The Handoff page quotes the new line.
- **The agent rules block has a Claude Code variant.** `tidegap jobs snippet --host claude` now prints a `CLAUDE.md` block that queues a prompt job with `/tidegap:defer <task> --repeat ...`, or with `tidegap jobs add --prompt` without the plugin, and names no MCP tool. The block for the other hosts says `schedule_task` is an MCP tool. `tidegap install` and the install box on the site offer that block for AGENTS.md and GEMINI.md, and send Claude Code users to the plugin or `--host claude`.
- **The site names the Claude Code plugin in CLI mode, and MCP for the other hosts.** The site description, the best-window box, the About page and the queue page presented the MCP tools as the way every agent uses Tidegap. The stats and queue pages now count 11 slash commands, not 8 and ten. They now say that in Claude Code the plugin's commands run the `tidegap` CLI, and that other hosts, or Claude Code with the MCP opt-in, call the MCP tools.

### Fixed

- **install.md no longer says `tidegap install` needs `--laptop` or `--server`.** Without a flag the command picks one and prints why: `--laptop` on a Mac with a battery, else `--server`.
- **The cron guard never asks in `bypassPermissions` mode.** A session started with `--permission-mode bypassPermissions` still got a blocking question when a Bash call matched one of the guard's rules. The guard now reads `permission_mode` from the hook input and in that mode passes every call with no output. Every other mode asks as before.
- **The cron guard no longer asks for words in text the shell does not run.** A Bash call that wrote documentation with `cat > file <<'EOF' ... EOF` made the guard ask, because the heredoc body named `tidegap queue add --runner` and `--command`. The guard now skips heredoc bodies (also inside `"$(cat <<'EOF' ... )"`), `#` comments and quoted data: a quoted string with whitespace in it given to `echo`, `printf`, `cat`, `tee` or `grep`, or as the value of `-m`, `--message`, `--body`, `--title` or `--notes`. Every other quote still counts, and so does a `$(...)` inside one. When a call names a shell anywhere (`sh <<'EOF'`, `echo '...' | bash`, `bash run.sh`, `eval`, `xargs`, `ssh`), or leaves a quote or heredoc open, the guard reads the whole text as before.

## [0.28.0] — 2026-12-03

### Security

- **`cross-spawn` 7.1.2 in the workspace.** The workspace lockfile held `cross-spawn` 7.0.6 (through the MCP SDK and the build tools), which can run an injected command on Windows when it starts a batch file. A pnpm override now raises every copy to 7.1 or later. A fresh npm install of `@tidegap/mcp` already resolves the SDK's `^7.0.5` range to the fixed version.

### Added

- **`CONCEPTS.md`, the project's vocabulary.** One glossary at the repo root names the terms the code and docs use (task, runner, job, clean window, receipt, tick, notice, wake and others), each with one definition and a link to its docs page. `AGENTS.md` and `CLAUDE.md` point to it.
- **`/tidegap:reply` in the Claude Code plugin.** A follow-up to a completed task's result was possible through the MCP tool `reply_task` only. `/tidegap:reply <id> <text> [--by <when>]` now queues it as a new task with the earlier turns as history, as the tool does. The skill names every slash command of the plugin, and the docs check fails when one is left out.

### Fixed

- **The Mac app polls as soon as its event stream drops, and tells its own servers apart more surely.** When the page server went away, the app showed it as connected until the next 60-second poll. Now the drop of the event stream starts a poll at once, and the stream keeps trying to connect while the app is offline, so the app attaches again as soon as the server answers. A server that ends the stream right after it connects is tried less and less often, up to every 30 seconds. Another running copy of the app is now recognised when its executable has another name inside the same `.app` bundle, and when it started its server through a shell without `exec`. The other copy's server is no longer kept whatever its version: an older one is replaced, at most once in 10 minutes as for any replace, and a newer one is kept. Each server kept under that 10-minute hold is now logged once, not only the first.
- **The OpenClaw plugin keeps the delivery record of a task it finished before its first tool call, and takes `until` and `count`.** A task the gateway's startup dispatcher finished before any tool call had its delivery record written to the default store, not to the `deliveryStorePath` the config names. The record now waits in memory until the config is read, then goes to the configured store. Desktop notifications held until then are now posted one after another, oldest first, not all at once. `schedule_task` with `repeat` now takes `until` and `count`, as on the MCP server, so an OpenClaw agent can end a job after a date or a number of runs.
- **Agenda badges no longer draw over the provider column.** From 720 px up, a long job name with a repeat and a quota badge ran past the title column into the provider and model text. The badges now shrink with the title and end in "…".
- **The task page rests while hidden, and its texts match the CLI.** A page in a background tab or a minimized window no longer polls the status, the usage pill and Settings; it polls once as soon as it is shown again. A job's end date reads "ends after 17 Nov" (or "ends before" a time), as in `tidegap jobs`. A planned retry is labelled as one for a second retry, a retry of a Run now extra run and a retry held by a usage limit ("retry deferred until …"). A long "No summary" reason ends with "…" when cut. An attachment image whose download failed loads on the next open of the run. The page shows why job secrets or the env file could not be read. Attachment names keep a zero-width joiner or non-joiner between two characters, so Persian and Indic file names display correctly. Layout tiers no longer leave a gap at fractional window widths between 719 and 720 px.
- **`tidegap ui` uses grid keys added after its start, and says why it cannot.** The page server read `~/.config/tidegap/env` once, so a grid key added later was ignored until a restart. Now it reads the file again when it changes, before the next forecast or region read. On macOS, when the env file or the job secrets file lies in or links into a folder macOS guards, the env file is not read, the keys it set before are no longer used, and the region and status answers carry the reason (`env_guarded`), and the job list no longer reports the job's secrets as missing: it carries the reason instead (`secrets_guarded`). The guarded-folder check now ignores case (`~/documents` is `~/Documents` on macOS). `next_job_run` in `/api/summary` shows the planned run while a Run now extra run is running.
- **The plugin hooks run the runtime CLI with the node the tick uses.** With no `tidegap` on the session's `PATH`, the hooks ran `~/.tidegap/runtime` with any `node` on `PATH`, which could be an older one than the node `tidegap install` pinned for the tick. On macOS the pinned node now comes first, and `node` on `PATH` is the fallback. The session-start line about a missing CLI now names the runtime folder it looked in, the `TIDEGAP_RUNTIME_DIR` folder when that is set.
- **Secrets printed in base64 or URL-encoded form are scrubbed too.** A job's secrets and the channel secrets were replaced only as exact text, so a command or an attachment text file that held a secret's base64 or percent-encoded form kept it. For a value of 8 characters or more, the scrub now also replaces its standard and URL-safe base64 and its percent-encoded text, in the output, the errors and the files. The Python package now redacts the same strings as Node, for example a key glued to a non-ASCII letter (`éAKIA…`), which it kept before.
- **A Batch task whose poll keeps failing no longer holds its job forever.** When the provider still did not answer a day after the task's deadline, the task stayed `submitted`, and a job waited on it with no end. Now the task fails with "batch lost: the provider did not answer for <batch id>; check the provider's batch list", and the job's next run can start. `tidegap queue retry`, the page and the job do not run it again, because the batch may have run and been billed. Python's `retry_task` refuses it too.
- **Ledger and signing edge cases.** The Python package can now sign and verify a receipt whose model id holds a lone surrogate (for example from a `\ud800` escape), with the same bytes as Node; before, signing failed. A command run whose tick restarted after a progress line was dropped no longer repeats a progress number (`seq`). A progress line written while another process held the ledger now reports the busy ledger, not a second error from resetting the wait. The session-notice check that the Claude Code hooks run uses a new index on the tasks table; the ledger gets no new column, and older versions ignore the index.
- **One "tick daemon is not running" alert per outage on Shortcuts and command channels.** When the shortcut or program started but did not finish within its 20 seconds, the alert or its "running again" was sent again after the wait, so it could arrive twice. As on the other channels, these two are no longer sent again in that case; the log says `may have arrived, not sent again`. Task and job notices are still sent again. A missing shortcut or program, or one that exits with an error, is a plain failure as before.
- **A failed job run whose retry is planned sends no channel message.** The failure went out at once, and the retry's result followed, so a run that then succeeded still left a failure alert. Now only the retry's result is sent: its success, or the failure after the last retry. If the job is paused, edited or removed, or the retry is cancelled, before the retry runs, the failure is sent then, at the next tick, and a job bound to a session with `--wake` gives that session the failure too. The daily summary still lists the failed run. This holds for `--notify every` and `--notify failures`.
- **A job removed right after it ended or paused itself still sends its notice.** When `tidegap jobs remove` (or **Remove** on the Jobs page) ran before the next tick, the "Job ended" or "Job paused" notice was never sent. It is now sent once at the next tick, within a week of the removal.
- **Channel URLs on the page server's port are refused when the ledger is in another folder.** With `--db` pointing outside `~/.tidegap`, a webhook or other HTTP channel could point at the running `tidegap ui` server, because only the ledger's folder was checked for its port. The port of a page server in `~/.tidegap` is now refused too.
- **A "tasks cannot run" alert another process delivered is not sent again.** When the tick and the channel listener both wrote the same alert mark in turn, the first one's failed send could take back the mark of the second one's delivered alert, so the alert was sent twice. Each write of the mark now carries its own stamp.
- **The installed tick's log lines now start with their UTC time.** 0.27.0 stamped the lines of `tick --daemon` and `channels serve`, but the LaunchAgent and the systemd timer run `tidegap tick --once`, so `~/.tidegap/logs/tick.log` still had no times. A one-shot tick now stamps its lines when launchd or systemd started it and its output is not a terminal. Existing installs get the stamps without `tidegap install`. A tick you run by hand and `--json` output are unchanged.
- **A usage limit in a command job's LLM step no longer runs the command again.** When the summary step hit the model's usage limit, the run went back to the queue and the command ran a second time later. Now the run completes once with the raw output and the line `No summary: the model's usage limit was reached`. A cancel during that step still leaves the run cancelled, never completed. A summary step stopped by its time limit or budget now also records the cause (`stopped_by`) in the run's event details, and a system notification in the plain task form shows a run's summary, not its raw output.
- **Small CLI outputs tell the truth.** `tidegap jobs edit --summarize job-1a2b3c4d` with no job id first now exits 2 and says to put the id first or write `--summarize=<prompt>`; before, `--summarize` took the id as its prompt. `tidegap queue show` of a job's run says `wake` only while the job is still bound to that run's session, so a run of a job edited to `--wake never` shows `wake: false` in `--json`. `tidegap status` writes the last tick's age as the page does (`4 min ago`, `3 h ago`, `2 days ago`) and leaves out the time the machine slept. The wake helper that `tidegap install --laptop` writes reads the task ids from `queue list --json`; it read the text table and also passed the word `last` from its `last tick:` line to `register-wake`.
- **Attachments age out on a machine with no LLM provider.** A tick with no LLM key, no Claude Code and no command work returned before the attachment sweep, so a run's files in `~/.tidegap/attachments` stayed past their 30 days on such a machine. Every tick now removes them.
- **A paused job bound to a session tells the session when it ends.** A job with `--wake` that was paused when its end date passed ended with no session notice. Now the session gets the `ended` notice; it names the newest row of the job that has no notice yet. A run's session notice is written after the job's own update, so a sweep that lost the update to another process writes none.
- **The docs checks cover the receipts page and list order.** A new check (K27) compares the receipts page's section on runs with several models with the code: the entry fields and their order, the typical count of 500 tokens, the order of the entries and the 0.01 g rounding. The protected-folder lists (K20) and the `queue add --json` keys (K21) on the docs pages must now also be in the code's order. A test now covers the MCP server's refusal of a `result_path` or `output_path` outside every allowed folder. The site's best-window finder shows the same page with no lint warnings left.
- **A tick that a job starts no longer counts as the installed tick.** A `claude-code` run inherited the tick's `XPC_SERVICE_NAME` (launchd) or `INVOCATION_ID` (systemd), so a `tidegap tick --once` it ran was stamped as the daemon's and set `last_tick_by` to the unit. Both variables are now removed from the environment of the `claude` process; command runs never had them.
- **QA runs no longer fail the isolation check when Claude Code updates its own settings.** `pnpm qa` compared the real `~/.claude/settings.json` by its time and size, and Claude Code rewrites that file when another session updates a plugin. The check now compares the file's content without the keys Claude Code manages (plugins, marketplaces, survey state), so a hook, permission, env or status line change still fails the run.

## [0.27.0] — 2026-12-03

### Changed

- **`tidegap queue list` shows the newest task first.** The text table listed the oldest tasks first, so on a long queue the tasks just queued were at the bottom. `--series` still lists a job's runs in order, and `--json`, the page and Telegram's `/queue` keep their order.

### Fixed

- **A bound job or wake task now wakes a session idle for more than 12 hours.** The plugin's Stop hook could wait only 12 hours, so a job bound with `--wake` (or a task queued with `--wake` or `wake_session`) that finished later reached the session only with its next prompt. The wait now lasts while the session runs, up to 23 days after its last turn, and the session's wake file no longer ages out while it waits.
- **An ended job can be removed on the Jobs page.** The docs say to remove an ended job, but the page offered no way to do it. Now the job's row and its form show **Remove**, with the same confirm step as for a paused job.
- **One "tick daemon is not running" alert per outage on email.** When the mail server took the whole message but did not answer within the 30 seconds a send may take, the alert or its "running again" was sent again after the wait, so it could arrive twice. As on Telegram and the HTTP channels, these two are no longer sent again in that case. Task and job notices are still sent again, so they can arrive twice but do not go missing.
- **Run now in the browser extension says when the run waits for another run of its job.** When the answer names that other run, the popup says "Waits for another run of its job (<id>) and runs at a tick after that run ends.", as the page does, in place of "Runs on the next tick." The Mac app's client also reads that run's id from the answer (`waits_for`); the app shows no new text.
- **Each line in the daemon logs now starts with its UTC time.** Lines in `~/.tidegap/logs/tick.log` and `channels.log` had no time, so a failure there could not be placed. The tick daemon (`tidegap tick --daemon`, also the one the page's **Start dispatcher** button starts) and the Telegram listener (`tidegap channels serve`) now start each line with an ISO-8601 UTC time, for example `2026-12-03T13:01:00.123Z tick: 0 inspected, 0 dispatched, 0 failed`. `tick --once`, `channels serve --once` and other commands print as before. The install docs now name the three log files and say that `ui-tick.log` is written only by a tick the **Start dispatcher** button started.
- **`~/.tidegap` no longer collects empty `usage.json.*.tmp` files.** Claude Code ends the statusline command at its timeout, and a write cut off between its temp file and its rename left that file behind. Each write of `usage.json` now removes that file's temp files older than 5 minutes, at most 32 per write, and a failed cleanup never fails the write or the statusline. The other atomic writes (the env file, `channel-secrets.json`) clean up the same way.
- **A session wake is never held back by Claude Code's limit on quick wakes.** Since 2.1.333, Claude Code stops a wake from a background Stop hook after 8 quick ones in a row and keeps its text for the next turn, so a burst of finished wake tasks could hit that limit, and a session that ended before its next prompt lost the notice. The waiter now wakes the session no sooner than 61 seconds after the turn ended: Claude Code always lets through the wake of a hook that ran 60 seconds or more. A task that finishes later wakes the session at once, a prompt you send first still gets the notice at once, and every way out without a wake is as quick as before.
- **A session wake survives a busy look at the process table.** When `ps` could not read the `claude` process or the Stop hook's shell at the moment the waiter started (a `ps` that timed out under load), the waiter gave up at once and the notice waited for the next prompt; and a `ps` cut off by its time limit could leave half a row that read as another process. The waiter now takes an unreadable start look again after a poll, so the start look counts like any later one (three unreadable looks in a row end the wait), and a cut-off row is ignored.
- **`queue add --wake` and `jobs add --wake` agree with the hooks on every home.** On a home that has only the old `~/.ebb/queue.sqlite`, the refusal of `--wake` with another `--db` named `~/.tidegap/queue.db`, which the hooks do not read there; it now names the file they read, as does the MCP server's refusal of `wake_session` and `wake_match`. On macOS and Windows, `--db ~/.tidegap/QUEUE.DB` before the ledger exists is now taken as the default ledger, as the file system takes it.

## [0.26.0] — 2026-11-25

### Added

- **End date and run count in the page's job form.** The job form on the Jobs page, which the Mac app opens with **Edit on page…** and **New job on page…**, now has **Until** (the last day a run may start, in the job's timezone, or an ISO instant) and **Count** (runs from now, 1 to 1000), as `tidegap jobs add` and `jobs edit` have with `--until` and `--count`. An edit shows the job's current end; empty or `none` removes it.

### Fixed

- **An ended job's form on the Jobs page says that the job ended.** It said "This token can only read jobs." Now it says when the job ended and why, for example "This job ended 17 Nov: its runs are done."
- **One "tick daemon is not running" alert per outage on webhook, ntfy, Slack, Discord and Pushover channels.** The alert or its "running again" could arrive twice when the server took it but did not answer within 20 seconds. As on Telegram since 0.24.0, these two are no longer sent again when they may have arrived; the log says so. A task or job notice is still sent again, so it can arrive twice but does not go missing.
- **A long ntfy message no longer ends in half an emoji.** ntfy takes at most 4,000 bytes. A message cut there now ends between whole characters, so a flag or a family emoji at the limit is kept whole or left out whole, as on the other channels since 0.25.0.
- **Run now on the page says when the run waits.** Run now on a run of a job, while another run of that job is still running, now says that it waits for that run and starts at a tick after it ends, as `tidegap queue run-now` and `/run` in Telegram do. The answer of `POST /api/tasks/<id>/run-now` names the other run in `waits_for`.

## [0.25.0] — 2026-11-25

### Fixed

- **Two runs of one job no longer run at the same time.** With two tickers on one queue, such as `tidegap tick` and the OpenClaw plugin, a run now from `tidegap jobs run` or its retry could run beside the planned run. Now a run that becomes due while another run of the same job is running waits for it and starts at a later tick; the tick log says `another run is active`, and `expedite_task`, `tidegap queue run-now` and `/run` in Telegram on such a run say so too. A run whose tick died holds the next one back only until it fails as interrupted.
- **Notices no longer cut an emoji, a flag or an accented letter in half.** A cut verdict or `•` line, a job title, a Slack or Discord message and a long Telegram result now end between whole characters, so a family emoji, an emoji with a skin tone, a flag or a letter with its accent is kept whole or left out whole. Persian and Indic words keep their zero-width joiners. Lines that start with `●`, `■`, `✓`, `✔`, `▪`, `◦`, `‣` or `+` become `•` lines, as `-` lines do. A paragraph is no longer split into lines after `e.g.`, `i.e.`, `vs.`, `Dr.`, `т.е.` or `напр.`, after `No.` before a number, or after `etc.` or `т.д.` unless a capital letter follows. A long Telegram result stays within the message limit under a title of many emoji.
- **A job's own summarize prompt gets the same guard as the default.** The default prompt ends with a line that tells the model to treat the command output and file names as data, not instructions. A job with its own `--summarize` prompt now runs with that line too, added once as the last paragraph unless the prompt already has it, in any letter case or line wrapping. The stored prompt is not changed; `tidegap jobs show` marks the line as added by Tidegap.
- **`tidegap language reset` no longer creates an empty `~/.tidegap/config`.** When the file is missing, the reset leaves it missing, and so do `tidegap limits reset` and forgetting the Telegram token. A file the reset leaves empty stays in place.

## [0.24.0] — 2026-11-24

### Fixed

- **One "tick daemon is not running" alert per outage.** After a wake on a slow network, Telegram could show the alert twice, minutes apart with a different "last ran" time, or "running again" twice. Telegram had taken the first message but did not confirm it within 30 seconds, so Tidegap sent it again. The alert and "running again" are no longer sent again when they may have arrived; the log says so. A task or job notice Telegram did not confirm is still sent again, so it can arrive twice but does not go missing.
- **Run now on a job adds one extra run.** `tidegap jobs run`, Run now on the page, in the Mac app and the extension, and `/jobs run` in Telegram run the job once more on the next tick. The planned run keeps its time, so a daily job no longer skips a day. An extra run does not count toward `--count`, and Run now is refused while a run is running or starts within 5 minutes.
- **The last run of a job is a run that ran.** After an edit or a pause cancelled the next run, `jobs show` and the Jobs page could show the cancelled run as the last run, with the result of the run before. They now show the newest finished run, with its own time.
- **Channel secrets no longer show in a command job's output or files.** A command that printed the channel secrets file, the env file or a webhook URL kept those values in its stored output, its notice, its summary and its files. Now every channel secret (8 characters or more) and the Telegram bot token are replaced, like the job's own secrets, and Telegram bot tokens and the token of a Discord webhook URL are redacted wherever Tidegap redacts key shapes. An image or a PDF that holds a secret is not attached (`contains a secret`).

## [0.23.0] — 2026-11-22

### Added

- **A status emoji on every job notice.** Line 1 of a job's notice starts with ✅ (the summary says OK), ⚠️ (the summary says ATTENTION), ☑️ (the run completed and nobody judged it: no summary, or no status word), ❌ (failed or paused) or 🏁 (the job ended). The status comes from a closed set of words, never from an emoji the model writes. The daily summary's job line, the system notification and the title of an email, Pushover, Slack or Discord message show the same emoji.
- **One shape for every summary.** A summarized run shows its verdict, then at most four `•` lines of at most 200 characters, whatever the model returned: a paragraph, markdown, a numbered list or the requested shape. Markdown marks, headings, code fences, tables, invisible characters and leading emoji are removed. A run without a summary keeps its raw output as the body, without the line that is already the verdict. The Result button, `/result`, `queue show`, the result file, `--wake match` and `check_queue_status` still read the raw output.
- **`tidegap language`.** `tidegap language set <code>` (a BCP 47 code such as `ru` or `pt-BR`), `tidegap language` and `tidegap language reset` store, show and remove `TIDEGAP_NOTICE_LANGUAGE` in `~/.tidegap/config`. A set language adds one line to every summarize input; a job's own prompt that names another language wins. Unset, a summary follows the job title's language. The fixed words (`Finished`, `next`, the weekday, `No summary`, `Result`) stay in English.
- **A command job can send files with its notice.** Each run gets an empty private folder in `TIDEGAP_ATTACH_DIR`; the files the command writes there are the run's attachments. Tidegap keeps regular files only, detects the type from the content (PNG, JPEG, GIF, WebP, PDF, and UTF-8 `.csv`, `.txt`, `.json`, `.svg`), keeps at most 4 files of at most 10 MB each and 20 MB per run, scrubs text files like the output, and skips an image or PDF that holds a job secret. The files are stored in `~/.tidegap/attachments/<task id>/` for 30 days; a failed, cancelled or deferred run keeps none. The notice gets a `📎` line with the names and sizes, and the files that were not attached with the reason. Telegram sends each file after the text (an image as a photo, the rest as a document), on the notice, the Result button and `/result`; every other channel names them and sends none. A task that redacts its receipt sends and names no file. The LLM step reads the file names, never the files. The page's task detail shows the images and offers the other files as downloads, through the new `GET /api/tasks/<id>/attachments/<n>` (page and Mac app tokens); the detail gains `attachments` and `attachments_skipped`. `tidegap queue show` lists each file with its local path, and `--json` carries both lists. The webhook, command and Shortcuts bodies have no new key; their `text` carries the `📎` line.

### Changed

- **The default summarize prompt asks for a status and short lines.** It asks for `OK` or `ATTENTION` and the verdict on line 1, then two to four `- ` lines: what was checked, what changed with the numbers that matter, what to do. A job that stores the 0.22.0 default runs with the new one, with no edit; `tidegap jobs show` names any default as the default prompt and prints the notice language. A job's own prompt is never changed.
- **Webhook receivers: the `title` of a job run ends with its status in words.** It reads `<job title>: ok`, `needs a look`, `done` or `failed` in place of `done` or `failed`, and `text` starts with the status emoji. The body has no new or renamed key.
- **ntfy tags follow a job notice's status** (`white_check_mark`, `warning`, `ballot_box_with_check`, `x`, `checkered_flag`) in place of the level; other messages keep theirs.

### Fixed

- **Pushover never cuts an emoji in half.** The message and title are cut by code point, so a cut inside an emoji leaves no broken character.

## [0.22.0] — 2026-11-17

### Added

- **Jobs end by themselves.** `tidegap jobs add` and `jobs edit` take `--until <YYYY-MM-DD or ISO instant>` (the last local day in the job's zone a run may start, or an instant a run must start before) and `--count <N>` (runs from now, 1 to 1000; a retry is part of its run, a skipped run does not count); `none` clears either on `edit`. The client API's job JSON takes `until` and `count`, and MCP `schedule_task` with a job repeat takes `until` and `count`. When the end comes the job's status is `ended`: no further run, its history kept, every action but remove refused. It sends one final notice on the channels and the OS toast, whatever its notify level, in place of its last run's own message. `tidegap jobs show`, `jobs list --all`, the page's job row and the `Job` of the client API (`ends`, `ended_at`, `end_reason`; `GET /api/jobs?status=ended`) show the end. The ledger's `jobs` table gains nullable columns, added at open.
- **A job can wake the Claude Code session that set it, only when a run needs it.** `tidegap jobs add` and `jobs edit` take `--wake failures` (a run that failed after its retries wakes the session) or `--wake match=<pattern>` (a completed run whose output matches a JavaScript regular expression, flag `m`, wakes it; a run that failed for good comes with the next prompt), run from inside the session; `--wake never` unbinds the job. MCP `schedule_task` with a job `repeat` takes `wake_session: true` and the new `wake_match`. Tidegap decides after each run: the notice names the run id, its status, the job title and the reason (`matched`, `failed`, `ended`), never the output, and the job's other runs never reach the session. The pattern reads the first 65,536 characters with a 50 ms limit; a pattern that runs longer counts as a match. `jobs show`, `--json` (`wake`, `wake_armed`, and `wake_unbound_session` after a rebind or `--wake never`; the text says when the wake moved to another session), the client API `Job.wake` and the page show which session a job wakes and on what. `queue show` and `check_queue_status` say a job run's rule (`wake: failures` or `wake: match`) instead of a plain `wake: on`. A new task event kind, `session_notice`, records the decision.
- **Readable job notices.** A job's channel notice now reads `<job title> — <verdict>`, then `Finished HH:MM · next <day HH:MM>`, then a summary in place of a block of raw output. A command job with an LLM step keeps two texts: the command's output (for `--wake match`, the Result button, `/result`, `queue show` under `Result:`, `check_queue_status` and the result file) and the step's reply as the run's summary (for the notice, the daily summary, the jobs page and `queue show` under `Summary:`). The verdict is the summary's first line, or the output's first line without one. The daily summary's job line and a job's final notice quote the same verdict. The task detail of the client API gains `summary_text` and `summary_error`, and a run's `preview` is its summary when it has one.
- **A default summarize prompt and `--no-summarize`.** `tidegap jobs add --summarize` with no text stores a default prompt: a one-line verdict, then one to three plain sentences, in the language of the job title. `jobs edit --summarize` puts it back, `jobs edit --no-summarize` removes the step, and `jobs show` says when a job uses the default prompt. The step's input now names the job's title.

### Changed

- **A failed summarize step no longer fails the run.** When a command job's LLM step errs, times out, runs over its budget, answers with nothing or has no configured provider, the run completes with the command's output and the notice adds one line: `No summary: <reason>`. Before, the run failed with no retry and three such runs paused the job. A usage-limit deferral still sends the run back to the queue, and the command runs again on the deferred dispatch.
- **The "no EIA API key" line prints at most once per process**, and a one-off CLI command (`queue add`, `jobs add` and the like) prints it only with `TIDEGAP_VERBOSE=1`. A US user without the key no longer sees it after every command; the receipt still says the grid data is mock.

### Fixed

- **The Claude Code hooks find the CLI in the runtime.** The notice, wake and session start hooks ran only when `tidegap` was on the `PATH` Claude Code gave them, so on a Mac app install without a `PATH` link they never ran and nothing said why. They now use `tidegap` from `PATH`, else `node` with `~/.tidegap/runtime/cli/dist/index.js` (`TIDEGAP_RUNTIME_DIR` names another runtime), and on macOS without `node` on `PATH` the `node` that `tidegap install` pinned for the tick daemon (`hooks/find-cli.sh`).
- **One session start line when no CLI is found.** When the hooks find neither, a new session starts with one line that says task notices and wakes are off and how to fix it (`npm install -g @tidegap/cli`, or the folders of `tidegap` and `node` on the `PATH` that starts `claude`). Resumed, cleared and compacted sessions do not repeat it. The SessionStart command moved into `hooks/session-start.sh`.
- **The wake marker goes when there is nothing left to wait for.** A session's `~/.tidegap/sessions/wake/<id>` stayed up to 12 hours after its last wake task was cancelled or finished. The tick now removes it at its next run once the session has no open wake task, no undelivered wake notice and no active job bound to it, and `tidegap queue cancel` or MCP `cancel_task` of the last wake task, `jobs remove`, `jobs pause` and `jobs edit --wake never` remove it at once. `jobs resume` of a bound job writes it again.

## [0.21.0] — 2026-11-12

### Added

- **Readiness names a run that holds the tick.** The tick runs due tasks one at a time, so a long run makes the others wait. `tidegap status` and the readiness line of the page, the apps and the client API now report a `long_run` problem when a run the tick dispatched has lasted more than two tick intervals: the task id, how long it has run, the time limit its run started with (`none` included), and `tidegap queue cancel <id>`.
- **Run-limits registry.** `@tidegap/core` (`parseDuration`, `formatDuration`, `loadRunLimitSettings`, `resolveRunLimits`) and the Python package (`parse_duration`, `format_duration`, `load_run_limit_settings`, `resolve_run_limits`) share one grammar and one precedence for the command and LLM time limits: a number with `s`, `m`, `h` or `d` from 1 second to 7 days, or `none` (`0` is refused); the task's own value, then `TIDEGAP_LLM_TIMEOUT_<RUNNER>`, then `TIDEGAP_COMMAND_TIMEOUT` or `TIDEGAP_LLM_TIMEOUT` in `~/.tidegap/config`, then the built-in default.
- **Configurable time limits.** Every run gets its command and LLM time limits when it starts: the task's or job's own value, then `TIDEGAP_LLM_TIMEOUT_<RUNNER>`, then `TIDEGAP_COMMAND_TIMEOUT` or `TIDEGAP_LLM_TIMEOUT` in `~/.tidegap/config`, then the default. `none` switches a limit off; `0` is refused with a sentence that names `none`. `tidegap limits` shows each setting per runner with its source and the ignored lines, and `tidegap limits set` and `reset` change them; a change applies to the next run, with no restart. `tidegap queue add` takes `--llm-timeout` beside `--command-timeout` and prints the limit that applies; `tidegap jobs add|edit` take `none`; MCP and OpenClaw `schedule_task` take `llm_timeout` for a task or a job. The `dispatched` event records each limit and its source, and `tidegap queue show`, `check_queue_status` and `tidegap jobs show` print them. The Job of the client API gains `caps_set` and `limits`, its `caps` are the values the next run gets, and `GET /api/jobs` adds `run_limits`; job caps take `"none"` and `null`. The job form sends only the caps you type and shows the effective value of each empty field. The reference is in Config, Run limits.
- **Automatic retries for every runner.** A failed run of any runner, a one-off shell command included, is tried again by its retry policy: `retries` (0 to 10, default 1) and `retry_delay` (default 30 minutes, doubling for each later retry), set per task (`--retries`, `--retry-delay`, MCP and OpenClaw `retries`, `retry_delay`, HTTP `retries`, `retry_delay_s`), per runner or for all in `~/.tidegap/config` (`tidegap limits`). A retry starts no later than the deadline. A 408 or 425 answer retries by the task retry (no quick resend in the call). A permanent failure never retries: a refused request (a 4xx other than 408, 425 and 429, a content refusal), missing setup, a spent budget, a job's LLM step after its command ran. Each queued attempt writes an `attempt_failed` event; only the final outcome sends a notice, wakes a session or writes a result file, and its error ends with `(after N attempts)` or `(no time left before the deadline for a retry)`. A job's slot gets retry runs `r`, `r2`, and on. The Python tick follows the same policy for the rows it runs.
- **`tidegap queue retry <id>`.** A failed task, a command task included, is due now and the next tick runs it as attempt 1 of a new count, whatever its deadline. MCP and OpenClaw `retry_task` run it now with a key for its provider, and otherwise queue it the same way.
- **Run limits and Retry in the page and the Mac app.** Settings has a **Run limits** card: each setting per runner with its value and source, edited in place, **No limit** for a time limit (with the warning that such a run holds the tick), **Use default** to remove a line. A failed one-off task, a command task included, has **Retry** in its detail and row menu; a command task shows its command and asks first. The detail lists the failed attempts, the next attempt time and the task's limits with their sources. The job form takes `none`, retries and a retry delay for each job, at most 7 days. The Mac app's "Task failed" notification offers **Retry**. UI API: `POST /api/tasks/<id>/retry`, `actions.retry`, `GET|POST /api/settings/limits`, the detail's `limits`, `attempt`, `retries` and `next_attempt_at`, and `llm_timeout_s`, `retries` and `retry_delay_s` on `POST /api/tasks` (`docs/spec/ui-client-api.md`).
- **A test guards the page's action names.** `packages/cli/test/ui-action-names.test.ts` fails when a task action of the page reuses a page-level `data-action` name, which `act()` handles first (the task Retry, first written as `retry`, only reloaded the list), or when a task button sends a name with no handler. Not part of any published package.
- **`tidegap install` warns about a folder macOS guards.** On macOS, when the daemon's `node`, its entry script or `TIDEGAP_BINARY` is (by real path) under `~/Documents`, `~/Desktop`, `~/Downloads` or iCloud Drive (`~/Library/Mobile Documents`), the install prints a warning: the tick can hang on a privacy prompt nobody answers; install the CLI from npm or keep the runtime outside these folders. The install still completes. See Jobs, macOS and `~/Documents`.
- **One source for the token-count words.** `@tidegap/core` exports `TOKEN_COUNTS_PARTIAL_TEXT` and `TOKEN_COUNTS_TYPICAL_TEXT`; `tidegap verify` and the MCP receipt text print them, and a test holds the page's copy to the same words.

### Changed

- **minimatch moved to 11.0.5.** A pnpm override pins `minimatch` in the range `>=7 <11.0.1` to `>=11.0.1` (Dependabot alert #40, denial of service through globparts amplification).
- **Longer default time limits.** A command run now stops at 30 minutes (was 5), a `claude-code` run at 30 minutes (was 10), and an API call at 10 minutes, which Tidegap now enforces for every provider: before, a one-off API call had only the Anthropic and OpenAI SDKs' own 10 minutes, and Gemini and Ollama calls had no limit in Node and 60 s and 300 s in the Python package. Jobs and queued command tasks stored before this version hold the old defaults; those values follow the settings, and a value you set yourself stays. The job interrupt rule uses the limits the run started with, and a run with no limit is freed only by the tick lock rule (a Batch row, which has no LLM time limit, still goes back to `submitted` after its deadline).
- **A one-off shell command may run twice.** Command tasks retry like every runner (one retry after 30 minutes by default). `tidegap queue add --runner command` prints the retry line; `--retries 0` or `tidegap limits set retries 0 --runner command` runs a command once.
- **No hidden 300-second ceiling on API calls.** Node's `fetch` ended any call whose response headers took over 300 seconds, so a 10-minute limit or `none` stopped at 5 minutes. Each call under a time limit now carries its own HTTP timeouts from that limit (none for `none`). `@tidegap/core` depends on `undici` for this. An `openai` package before version 5 (or an older `@anthropic-ai/sdk`) takes no per-call options and keeps the 300-second wait, and so does a global `fetch` the host replaced, which is used as is, and so do the OpenClaw plugin's direct-key, Gemini and Ollama calls: its bundle may read no environment, so it leaves undici out. The CLI now needs Node 20.18.1 or later, undici's own floor.
- **A cancel also stops a running API call**, and a run whose row another process moved off `running` (not only a cancel) is stopped, so a retry never overlaps it.

### Fixed

- **A wake enqueue never stops a waiter, and a wake task never loses its marker.** A waiter whose pid file was gone exited as "replaced" when the wake marker was newer than its start, and `queue add --wake` refreshes that marker, so the session's only waiter could stop. Now only the pid file ranks the waiters: a missing one is written again. The waiter and the tick sweep also read the ledger once more after they remove a wake marker and write it again for a wake task queued in the meantime, so the next turn still starts a waiter for it. Each tick also writes back a missing marker for a wake task of the last 7 days still to come, and `queue add --wake` no longer prints `wake: not armed` when a waiter removed the marker during its write.
- **`--wake` and `wake_session` refuse a ledger the Stop hook does not read.** The plugin's hooks read only `~/.tidegap/queue.db`, so a wake for a task in another ledger was lost with no word, and a waiter on another ledger removed the default ledger's markers. `tidegap queue add --wake` with `--db` naming another file now exits 2 before it queues, `schedule_task` with `wake_session: true` is refused when the server's `TIDEGAP_DB_PATH` names another file or `:memory:` (or the server keeps its tasks in memory), and a waiter on another ledger removes no marker. A script that used `--wake` with `--db` naming another ledger never got a wake; drop one of the two.
- **A silent run always gets the macOS privacy hint.** A command that printed nothing and stopped at a time limit of 2 minutes or less could lose the hint (`no output for …`, allow node in Files & Folders): a timer can fire a millisecond before the wall clock says its delay passed, so the quiet time read 1 ms short of the limit. A run that wrote no byte before its stop now counts as quiet for its whole limit, from that fact rather than from the clock.
- **A wake waiter ends with its hook.** The waiter that the plugin's `Stop` hook starts (`tidegap queue notices --wait --rewake`) polled on after Claude Code dropped the hook's shell, until a newer waiter, its `claude` process or its 11 h 50 min limit ended it. `session-wake.sh` now passes its shell's pid as `TIDEGAP_HOOK_PID`, and the waiter exits 0 within one 5 s poll when that shell ends, runs another process or loses its parent, and claims nothing, so the notice goes to the next prompt. It also looks right before it writes a wake notice. A waiter started without the variable keeps the old rules. New tests start a fake `claude` and the real hook and prove each stop path with real signals.
- **Pause, resume and run now count in the job write limit.** The `tidegap ui` API counted only job create, edit and remove in its 60 job writes per minute per token, so one token could call pause, resume and run now without bound. All six now share the limit; over it, 429 `rate_limited` with `retry_after_s`. Previews keep their own limit, and an extension token may still pause, resume and run now. The browser extension shows the server's "Wait N seconds" sentence on a 429, not the bare status.
- **The jobs page and the digest show a run the same way.** One rule now builds a run's preview: a failed run's first error line with visible text, a finished run's result as one redacted line, nothing for a run that redacts its receipt or was cancelled. The digest's job line now cuts its quote by character and ends the cut with "…", not "...", and a failed run's line skips error lines with no visible text; the page cuts by character, not by UTF-16 unit.
- **The jobs page says how the LLM budget is applied.** It now states that the budget is an estimate from list prices at 4 characters per token, that the answer gets what the budget leaves after the input, that a model with no price runs with no budget cap, and that a `claude-code` run passes it as `--max-budget-usd`.
- **A command the tick's stop ended says so.** On SIGTERM or SIGINT to the tick, a running command failed as `command stopped by signal SIGTERM`, filed as an exit failure. It now fails as `interrupted: the tick stopped during the run` with failure class `interrupted`, as a run a dead tick left does, and it gets a retry when its retries allow one, as any interrupted run does. A command that handles the SIGTERM and exits 0 is still a success; a cancel and a time limit keep their own texts.
- **A stopped command group gets no signal once it is empty.** After a time limit or a cancel, the runner sent SIGKILL to the group at the end of the 5 s grace even when the group had emptied at the SIGTERM, and the run waited out the grace. The group is now probed every 100 ms: once it is empty no more signal is sent and the run ends within one probe, so a freed group id cannot get the SIGKILL. A member that ignores SIGTERM still gets SIGKILL at the end of the grace.
- **One process-group helper.** Every process-group signal in the CLI (the command runner, the Claude Code adapter, the channel command driver) goes through one function that never signals a group id of 0 or 1; the Claude Code adapter had no such guard.
- **The Python package orders a multi-model receipt as Node does.** When two models of a run used the same output tokens, Python sorted their ids by code point and Node by UTF-16 code unit, so for an id with a character outside the Basic Multilingual Plane (an emoji, say) the two cores signed the `models` entries in a different order. Python now compares UTF-16 code units too; no receipt field changes, and a signed receipt still verifies. A shared vector pins the order in both cores.
- **A tick on another ledger keeps this ledger's notice markers.** `tidegap tick --db <other>` removed every notice and wake marker under `~/.tidegap/sessions` whose session had nothing in the ledger it read, so the plugin's prompt hook stayed silent until the next default tick; `tidegap queue notices --db <other>` with nothing to say removed the session's marker the same way. The markers belong to the default ledger, the only one the hook reads: a tick or `queue notices` on another ledger now leaves them alone. Result files are still written for every ledger.
- **`queue wait` records a notice only for an outcome it wrote.** It recorded the notice (`notified`, via `wait`) and marked the task read before it printed the outcome, so a wait whose output was lost (a closed pipe, a killed shell) claimed it and the next prompt's notice never named the task. It now claims after the write; when the write fails it claims nothing, leaves the task unread, prints one line to stderr and exits 2.
- **"Running again" goes out once.** When the tick and the channel listener saw the tick daemon recover at the same time, both could send "Tidegap: the tick daemon is running again." The not-ready mark they share is now written by compare-and-set, so only one of them sends. A check that lost the write to the other process reads the mark again, so a problem only it watches is still sent; a send that reached no channel puts back only its own part of the mark, and only while the other process did not change that part.
- **A stuck Tidegap no longer holds the Claude Code status line.** The stored statusLine command read Claude Code's input to its end and waited for `usage hook` with no time bound, so a hung runtime or an input left open kept your own status line from showing. The guard now reads the input for at most 2 s (a cut read skips Tidegap) and stops `usage hook` with TERM after 2 s and KILL after 3 s, then runs your command as before. POSIX `sh` only, no `timeout` binary. A hook stored by an earlier version keeps working and shows as an older version; Reconnect (or `tidegap usage install-hook`) updates it.
- **The "Updated" answer is true for a bare hook.** After updating an older hook, `tidegap usage install-hook` and `tidegap install` said "your own command is kept" also when the hook wrapped no command; they now say it only when one is wrapped.
- **A busy settings file holds the page for 250 ms, not 5 s.** A page settings write waits for the file lock without yielding, so a lock held by another Tidegap process stopped every page request for up to 5 s. `tidegap ui` now waits at most 250 ms and answers the usual "Try again" error; the CLI keeps 5 s, and a crashed writer's lock is still taken over once it is 3 s old.
- **The page skips a settings file linked into a guarded folder.** On macOS, a `~/.tidegap/config`, `~/.config/tidegap/env`, `channel-secrets.json` or `job-secrets.json` that lies in or links into `~/Documents`, `~/Desktop`, `~/Downloads` or iCloud Drive could hold `tidegap ui` on a privacy prompt nobody sees. The page server now finds such a link with `lstat` and `readlink` only and never opens the file: the settings, integrations and job secrets routes answer 409 `guarded_folder` with the file, the folder and the fix. Every other read of such a file takes its "no file" answer: the region comes from the next source, the quota, run-limit and usage settings from the environment and the defaults, and the runner keys in `/api/status` from the environment.
- **The Mac app asks the login shell once with a command override.** With a Settings command override, a login-shell answer that had a `PATH` but no `tidegap` counted as failed, so the app started a login zsh again a minute later, on every connect. An override needs only the `PATH`, so an answer whose `PATH` finds the override's executable is now kept for the app's lifetime. Without an override, when that executable is not found yet, and after a query that timed out, the app still asks again after 60 s.
- **Two Mac app instances stop replacing each other's server.** Two app builds on different runtimes each saw the other's `tidegap ui` as old code and replaced it, so the menu bar status kept dropping. A server whose parent is another running instance of the app is now reused, whatever its version: that instance owns it. As a backstop, an app that replaced a server reuses the next one it would replace for 10 minutes.
- **OpenClaw desktop notifications wait for the plugin config.** A task the gateway's startup dispatcher finished before the first tool call posted a desktop notification even with `disableOsNotifications: true`, because the plugin had not read its config yet. Its `os` delivery outcome now says `held: the plugin has not read its config yet`, and the first config (a tool call or the captured gateway config) posts the notification or records that notifications are off.
- **Python cancelled events match Node's.** A `cancelled` task event written by the Python core named the task's provider and model; the Node core does not. Both now name them only on `created`, `dispatched`, `completed`, `failed` and `attempt_failed`.
- **`tidegap usage` words an age as the page does.** The CLI said "45 s ago" and "62 min ago" where the page said "1 min ago" and "1 h ago". It now uses the page's rule: "just now" under a rounded minute, minutes under 60, hours under 48, then days.
- **The Mac app page window keeps a view request during a fresh link.** A menu item such as "Integrations…" or a job, picked in the moment the window loads a fresh link, opened the Agenda or the old view: the request went to the page that was about to reload itself and counted as done. The window now waits for the reloaded page and opens the view there. A fresh link that ends on a server error page no longer sets the view it restores on that page. The order rules live in `TidegapKit` (`PageRouting`) with unit tests.
- **ClawHub release publish.** `release.yml` passes the full tag ref (`refs/tags/vX.Y.Z`) as the ClawHub source ref. ClawHub's trusted publishing compares it with the GitHub OIDC `ref` claim and refused the short tag name, so the 0.20.0 ClawHub publish failed. Not part of any published package.
- **Mac runtime sync and `--version`.** `apps/macos/scripts/sync-runtime.sh` now sets the `version` in the runtime's `cli/package.json`, so `tidegap --version` in the runtime reports the synced build (it said 0.19.0 after a 0.20.0 sync) and the Mac app replaces its `tidegap ui` server when the version changes. The runtime keeps its own `@tidegap/core` dependency spec.
- **`llms.txt` release line.** `apps/web/public/llms.txt` said "Current release: 0.19.0" after 0.20.0 shipped. It now says 0.20.0, and `pnpm check:versions` checks the line with the other lockstep files (14 files).
- **npm provenance read-back.** `release.yml` waits up to 10 minutes, not 2, for npm to show each package's provenance attestation; npm took about 4.5 minutes for 0.20.0. Not part of any published package.
- **A cancel stops a running task.** Cancelling a task while it ran (`tidegap queue cancel`, `cancel_task`, the page) dropped only its late result: the run went on and held the tick. The tick now reads a held task's status every 10 seconds; on a cancel it stops a command or `claude -p` run's process group as at its time limit, or aborts an API call, and goes on to the next due task. The `cancelled` event gains `stopped_run: true`.
- **A dead tick's running tasks are freed.** A tick ended by SIGKILL or a crash left its one-off tasks `running` for good, and a job's run waited out the job's time limits. Each locked tick now records its id, pid and process start time on its `dispatched` events. The next tick that holds the tick lock fails such a task as interrupted (a Batch task goes back to `submitted`) once that process is gone, checked by pid and start time, so a tick that took over a stale-looking lock after a sleep leaves a live tick's run alone.
- **The Mac app window survives a reload.** A reload of the page window (the context menu's Reload, Cmd-R or the page's own) showed "This link expired. Run `tidegap ui` again.", which does not apply in the app. The app now loads a fresh link with its client token on every reload and opens the view you had. The page tells the app when its token is gone (the script message `expired`) and shows "Reconnecting to Tidegap…"; a revoked token ends at Reconnect, with no reload loop. In a browser, an expired tab comes back when a new `tidegap ui` link is pasted into it. See "Embedding the page" in `docs/spec/ui-client-api.md`.
- **The Mac app's "Task failed" notification shows the reason.** It showed only the task title. It now adds the first line of the failure reason, the same line the channel notices show. `GET /api/summary` gives each failed `finished` item an optional `error` with that line, and `@tidegap/core` exports the rule as `firstErrorLine`.
- **A silent command timeout on macOS names the likely cause.** A `command` task whose script read a file under `~/Documents` waited on the macOS Files & Folders check for the daemon's `node`, printed nothing, and failed with only `stopped: command time limit 5m`: the hint came only when the cwd or the command text named the folder. A time-limit stop on macOS now also gets the hint when the run printed nothing for its final 2 minutes (or the whole run, under a shorter limit). The first line says `macOS: if it reads a protected folder, allow node in Files & Folders`; the second line names the daemon's `node` path and the System Settings pane. A `claude-code` timeout uses the same texts. Tidegap never opens the folders to decide.
- **The plugin texts fit their checks.** The `tidegap` skill is down to 260 lines from 279, its new cap: the slash command and MCP tool tables became short lists, since each command and tool has its own description. `/tidegap:defer` says how a direct `schedule_task` call gets its session (the plugin's session capture, or `origin_session_id` from a host without the plugin), and the examples with a past deadline in `/tidegap:defer` and `/tidegap:reschedule` use a relative one. The drift check gains K24 (no example output path under a protected home folder) and K25 (the skill's line cap); K22 no longer ends a sentence at "e.g." or ";" and reads the notice and the wake, wait and events commands only in the Claude Code sub-section. S7.3, S7.4, K22, K24 and K25 live in `scripts/qa/docs-drift-plugin.mjs` with tests.
- **A failure notice names its cause.** A notice or a channel message said "unknown error" when the error's first line held only control characters, although a later line named the cause. It now shows the first line with visible text, and "unknown error" only when no line has any. `firstErrorLine` in `@tidegap/core` takes an optional cut, and the channel messages use it, so their error lines now also fold tabs and inner spaces to one space.
- **A weekly limit defers to the date its text names.** A Claude Code limit text such as `resets Oct 20, 9am (Europe/Kyiv)` was not read, so the task fell back to the usage reading or a fixed wait and could be retried before the limit reset. The reset now takes an English month (short or long), a day and a time, in the named zone or this machine's, in the current year or the next. A date more than 8 days ahead gives no reset from the text.
- **A progress line waits at most 100 ms for a busy ledger.** The tick records each progress line of a running `command` on its own event loop, and a write waited up to 5 s whenever another process (a hook, `queue wait`, the page) held the ledger's write lock, so one line could stop the tick's timers and pipes for seconds. A progress write now waits at most 100 ms (`PROGRESS_BUSY_MS`); a line that does not get the lock is dropped, and the first drop of a task logs one warning that says later failed lines are dropped too. Every other write keeps its 5 s wait. The run, its result and the progress caps are unchanged. The recorder's first count is now one `COUNT(*)` (`TaskStore.countTaskEvents`) instead of reading every event of the task.

## [0.20.0] — 2026-11-02

### Security

- **Handed-off paths, shell tasks and retries.** `output_path` on `schedule_task` now follows the location rules of the new `result_path`: inside the task's folder, the session's project folder or the temp folder, in folders you own below it, with no name below it starting with `.`, and never in `~/.tidegap`, `~/.config`, `~/.claude`, `~/.ssh`, `~/.gnupg`, `~/.aws`, `~/Library` or a `.git` folder (in any letter case and under any other name of the same folder). The folder must already exist: Tidegap no longer creates it. `/` and the home folder never count as a project folder. Both are checked when the task is queued and again before the write. `output_path` may replace only a regular file you own that has no second name; `result_path` must be a new file, and Tidegap never writes through a link. A task queued before this release with an `output_path` outside these folders completes without the file, and the daemon log says why. `retry_task` refuses a one-off shell command task, as it refuses a job run: running a shell command again is your call, with `tidegap queue add`. The Claude Code plugin's guard asks you before a Bash call runs `tidegap queue add` with a `--runner` that is not plainly an LLM runner (a quoted, variable or substituted value asks too), and it now reads `tidegap jobs add|edit --command|--file` and `tidegap jobs secrets set` the same way, so quoted, split or variable words ask too. The text of a one-off shell command is redacted in the ledger like a prompt.
- **Dev dependency `vite` 8.1.5 → 8.1.6** (pnpm override `vite@<8.1.6`), for three Dependabot alerts (GHSA-587h-7wmj-h5pm, GHSA-698v-4r3x-3vcv, GHSA-r825-w8mm-5pxw). `vite` comes in only as a peer of `vitest`, so it never ships in a package.
- **`zod` 3.25.76 → 4.6.7** in `@tidegap/mcp`, for two Dependabot alerts, with a pnpm override `zod@<4.6.6` so no zod 3 copy is left in the lockfile. The MCP server now builds its advertised input schemas with zod's native `z.toJSONSchema` and no longer depends on `zod-to-json-schema`; the advertised tool list is byte-identical. Date-time arguments (`deadline`, `not_before` and the like) are now checked as strict RFC 3339, the format the schema already advertised: a time without seconds (`10:00Z`) or an offset without a colon (`+0200`) is rejected.
- **`fast-uri` 3.1.8 → 3.1.9** and **`body-parser` 2.3.0 → 2.4.0** (pnpm overrides), both reached through `@modelcontextprotocol/sdk`, for five Dependabot alerts.
- **Release tooling `undici` 7.29.1 → 7.30.1** (the pinned ClawHub CLI used by `release.yml`), for three Dependabot alerts. Not part of any published package.
- **A receipt with two renderings of one field verifies `tampered`.** Both verifiers convert snake_case keys to camelCase and kept the last of two keys with the same name. So a receipt could show an edited `actualCarbonGCo2` and verify `valid` against the signed value under `actual_carbon_g_co2` next to it, also inside a `models` entry. No core signs two renderings of one field, so every receipt Tidegap signed verifies as before.

### Added

- **Hand work to Tidegap from a Claude Code session and get the outcome back there.** `tidegap queue add` queues one task from a shell or the session's Bash tool: a prompt (`--runner claude-code|anthropic|openai|gemini|ollama`) or a one-off shell command (`--runner command`), with a required `--by` (a duration, an ISO-8601 time or `quota-reset`) and `--cwd`, `--profile read|web|none`, `--model`, `--result-path`, `--not-before`, `--after-limit-reset`, `--command-timeout`, `--wake` and `--json`; the first output line is the task id. `schedule_task` takes the same work shape (`runner`, `cwd`, `permission_profile`, `result_path`, `wake_session`) and never queues a shell command. A `claude-code` task with a `cwd` other than the session's folder runs fresh in that folder, not in a copy of the session, and its receipt says so. A run never gets Bash, Write or Edit: a profile names one of the existing tool sets, and Tidegap, not the run, writes the result text to a new result file when the task completes. When a task a session queued finishes, the next prompt of that session carries one notice line per task (id, status, title and result file, never the result or the error) through the plugin's new prompt hook. A task queued with `--wake` or `wake_session: true` also wakes the idle session when it finishes, within 12 hours after its last turn, through the plugin's new background Stop hook; without a wake, or when the wake cannot happen, the notice comes with the next prompt. `tidegap queue events <id>` (`--json`, `--after`) prints a task's events, `tidegap queue wait <id>` blocks until it ends (exit 0 completed, 1 failed, cancelled or result file not written, 2 usage, 3 timeout; `--events`), `tidegap queue list --json --session current` lists this session's tasks, and `tidegap queue notices` prints this session's notice and records it (`--peek` only prints). A shell command task that runs longer than 5 seconds reports its output lines as `progress` events while it runs (at most one per 15 seconds and 24 per task, each line at most 200 characters, secrets redacted). The events gain the kinds `notified`, `result_file` and `progress`, and every `claude-code` task's `created` and `dispatched` events name its planned mode (`fork` or `fresh`). The new "Agent handoff" docs page covers all of this and names the ledger's stable tables, columns, status values and event kinds for read-only readers.
- **Recurring jobs that float.** A job runs a prompt, or a shell command with an optional tool-less LLM step, on a cadence (`daily`, `weekdays`, `weekly`, or every 2 to 168 hours) with an optional local window such as `22:00-08:00`. Each run goes to the cleanest grid hour of its period and has a carbon receipt. Create and manage jobs on the new Jobs page (`#/jobs`), with `tidegap jobs` (`list`, `show`, `add`, `edit`, `pause`, `resume`, `run`, `remove`, `history`, `secrets`, `snippet`), or from Telegram (`/jobs`, `/jobs pause|resume|run <n|id>`). Command jobs get named secrets from `~/.config/tidegap/job-secrets.json`, scrubbed from all output. A job pauses after three failed slots in a row. The Mac app has a Jobs submenu and the browser extension a Jobs section (Pause, Resume, Run now).
- **Agents prefer Tidegap over cron.** `tidegap jobs snippet --host claude|opencode|codex|cursor|gemini|generic` prints the rules block for a host, `tidegap install` prints the generic one, the install box on the site has an "Agent rules" tab, and the Claude Code plugin gains the `prompt-hint.sh` and `cron-guard.sh` hooks.
- **Daily summary time in Settings → Integrations.** A "Daily summary at" field above the channel cards: type the time, press Save, and it applies at once. `POST /api/integrations/digest {"at": "HH:MM"}` (page token or `macos` client token) checks the value like `tidegap channels digest --at` and answers `{"digest": {at, last?}}`; 400 `invalid` with `field: "at"` otherwise.
- **Daily summary (`digest`).** A channel subscribed to the "Daily summary" event gets one message a day at 09:00 local time (the end of the quiet hours; `tidegap channels digest --at HH:MM` changes it, `tidegap channels digest` shows it). The summary lists the tasks done, failed and postponed since the previous summary (at most 10 titles per section, then "and N more"), the carbon of the done tasks, the readiness problems still open, and the queued count with the next clean window. A day with nothing to report sends nothing. A machine that was asleep sends one summary when it wakes, covering at most 48 hours. Quiet hours never hold the summary. On a channel that gets the summary, an alert it lists (a task finished in the window, an open problem, the named clean window) is not sent separately: an alert held overnight arrives once, inside the summary; an alert for something the summary does not list still goes out after 09:00. When every send fails, the next tick tries again. If the summary fails on one channel and reaches another, the failed channel gets its alerts on their own. `GET /api/integrations` returns `digest: {at, last?}`, which turns on the card's "Daily summary" chip; `last` is the time a summary last reached a channel; `tidegap channels set --events` takes `digest`. Core: `buildDigest`, `digestDue`, `foldIntoDigest`, `TaskStore.listFinishedSince` and `listEventsSince`.
- **Pushover, email, Shortcuts and Command channels, and `tidegap channels` for every kind.** **Pushover:** your user key and an application API token. **Email:** your own SMTP account with an app password; presets for Gmail, iCloud, Fastmail and Microsoft 365 (work, only where the admin allows SMTP AUTH); Outlook.com and Hotmail personal accounts are not supported. Tidegap always checks the server certificate and signs in only over TLS or to a server on this computer. **Shortcuts (macOS):** runs a named Shortcut with the message as its input. **Command (macOS, Linux):** runs a program you own, with no shell, the Tidegap JSON on its standard input and only `PATH`, `HOME`, `LANG` and `TMPDIR` set; a program that you do not own or that others can write to is refused (`unsafe_path`), so wrap a system program such as `/usr/bin/say` in your own script. Both stop after 20 seconds. The CLI gains `tidegap channels add <kind>` for every kind (flags for the non-secret fields, `--preset`, `--events`, `--quiet`, `--clear`; secrets from a hidden prompt or `--secrets-stdin`, never from flags), `kinds`, `connect`, `test`, `disconnect` and `set <id>`. `tidegap channels list` shows the columns ID, KIND, STATE, EVENTS, LAST and TARGET (secrets as hints only). An unknown kind exits 2; an unknown flag on a kind (such as `--url`) exits 2 and never prints its value; `channels add telegram` takes no kind fields and ignores other flags. `remove` deletes the channel's secrets too.
- **Settings → Grid region, and the region docs.** The page and the Mac app get a "Grid region" card: the zone in use, where it came from and its data source; a search over the 31 zones (code, name, country, grid operator, data source); one Save; "Auto (time zone)" to clear the setting. A `--region` flag or `TIDEGAP_DEFAULT_REGION` turns Save off and the card names the override. An approximate guess (Kyiv → PL) or the GB default shows a note and a "Request your region" link, which opens the new region request issue template. The site docs gain Config → Grid region (the precedence, which surfaces read `~/.config/tidegap/env` live and that the MCP server reads only its process environment, the Ukraine note, and a zone table generated from the catalog by `pnpm gen:docs`), the `tidegap region` section of the CLI page, the card on the UI page and region rules for tool calls; the plugin's `/tidegap:grid` and `/tidegap:plan` take the default zone from `tidegap region show --json`. `docs-drift` checks the region docs against the resolver (K12).
- **`tidegap region` and `/api/settings/region`.** `tidegap region show [--json]` prints the zone, where it came from (flag, env, stored setting, time zone or the GB default) and its data source; `set <zone>` stores a supported zone (any case, `UK` for GB) as `TIDEGAP_DEFAULT_REGION` in `~/.tidegap/config` with an atomic write that keeps the other lines (`set auto` removes it; an unknown zone exits 2 with the closest zones and a region request link); `detect` prints the time-zone guess and stores nothing; `list` prints the 31 zones. `tidegap ui` gains `GET|POST /api/settings/region` (page token or `macos` client token, never an extension; 30 writes per minute) and `region_source` in `/api/summary` and `/api/status`. A time zone in Kyiv resolves to PL with the note "No Ukrainian grid data yet". See `docs/spec/ui-client-api.md`.
- **Grid region foundation (core).** `@tidegap/core` gains the region catalog (`REGION_CATALOG`: name, country, country name and grid operator for each of the 31 supported zones, from `regions.json` through `pnpm gen:data`, so the Python core has it too), `resolveRegion({requested, configured, setting, timeZone})` with the precedence flag > `TIDEGAP_DEFAULT_REGION` (env) or host config > the setting in `~/.tidegap/config` > time-zone guess > `GB`, `loadRegionSetting()`, `closestRegions()` for an unknown zone (UA → PL first), and `regionDataSource(zone, credentials)` (the feed a zone routes to and whether it is live). A stored zone outside the catalog is ignored and reported (`ignored`). `SchedulerOptions.defaultRegion` also accepts a getter, read on every schedule. `gen-data` now checks that the catalog zones equal the curve zones and the website's zone list. The CLI, MCP server and OpenClaw plugin do not read the setting yet.
- **One-step Connect in Settings → Integrations → Telegram.** The token field has one **Connect** button (Enter works too): it tests the token, saves it, sets the bot profile and starts pairing, and the card shows the code, QR and copy chips with no second click. A refused token says "Token not accepted by Telegram. Copy it again from @BotFather." under the field. Send test message, Disconnect and Remove token are small buttons.
- **Click-to-copy in Settings → Integrations → Telegram.** The bot username (`@name`, shown as soon as the token is saved), the 6-digit pairing code, the `/pair <code>` command and the `https://t.me/<bot>?start=<code>` link are buttons: one click copies the value and the label reads "Copied" for 1.5 s. The link has an Open in Telegram button next to it. The card also has a Download avatar link (`/tidegap-avatar.png`, 512×512) with the `/setuserpic` hint, and the `@BotFather` name copies too. Saving a token (and Connect, when it had not worked) sets the bot's short description, description and command menu (from `HELP_TEXT`) through the Bot API, best effort; the status gains `profile_set` and `profile_error`.
- **Webhook, Slack, Discord and ntfy channels.** Settings → Integrations shows four more cards, each with its "where to get this" steps and one Connect (save, test message, enable). **Webhook:** any http(s) URL your network allows; body format Tidegap JSON (`{"version": 1, "event", "level", "title", "text", "at", "task"}`; the Connect and Send test message has `"event": "test"`), plain `{"text"}` (Google Chat, Mattermost, Matrix hookshot) or a Microsoft Teams Adaptive Card; optional HMAC-SHA256 signing (`X-Tidegap-Timestamp`, `X-Tidegap-Signature: sha256=…` over `"<timestamp>.<body>"`) and up to 10 custom header lines. **Slack:** an Incoming Webhook URL on `hooks.slack.com/services/`; `text` plus one mrkdwn block. **Discord:** a channel webhook URL on `discord.com` (`discordapp.com`, `canary.`, `ptb.`); one embed per message with no allowed mentions. **ntfy:** server (default `https://ntfy.sh`, any server the URL policy allows), a random topic you copy into the app, an optional access token and a priority override; a POST to `<server>/<topic>` with `Title`, `Priority` and `Tags` headers. Task titles cannot link or ping in Slack, Discord, Teams or the plain format. Provider refusals become one sentence under the field at fault (for example "Slack removed this webhook…"). A stored ntfy token, webhook signing secret or header set is reused on Edit only while the server or URL host stays the same: a new host asks for it again.
- **Channel registry foundation (internal).** `@tidegap/core` describes every notification channel kind as data (`KIND_DESCRIPTORS`: fields, steps, default events, docs anchor, `format`), validates field values (`validateFields`), builds one `NotificationPayload` per event (`payloadFor`) and skips events in a channel's quiet hours (22:00–09:00, `config.quiet: "night"`; the daily summary event `digest` is never skipped). Webhook (Tidegap JSON, `version: 1`) is the reference kind; the other new kinds are not ready yet. The ledger now lists rows of every registry kind. Nothing user-visible changes yet.
- **Plugin commands `/tidegap:later` and `/tidegap:usage`.** `/tidegap:later <id> <preset|time>` calls MCP `postpone_task` (`1h`, `tonight`, `tomorrow_morning`, `after_limit_reset`, an exact time or a delay in minutes). `/tidegap:usage [--spend]` calls MCP `tidegap_usage`. The plugin now has ten commands.
- **Task events (audit trail).** The ledger gains a `task_events` table (both cores, `CREATE TABLE IF NOT EXISTS`): every change of a task writes one row in the same transaction as the change, with `kind` (`created`, `rescheduled`, `postponed`, `expedited`, `cancelled`, `dispatched`, `completed`, `failed`, `deferred`, `replied`), `actor` (`page`, `client:<name>`, `agent:mcp`, `cli`, `tick`, `telegram`, `openclaw`, `system`) and `details` (old and new `scheduled_for` / `not_before` / `deadline`, preset, reason, provider, model, error). Run now now keeps the `not_before` it cleared. The Python core writes `dispatched`, `completed`, `failed` and `cancelled`. Events are deleted with their task row. `tidegap queue show <id>` prints an `Events:` list (`--json`: `events`), `GET /api/tasks/<id>` returns `events[]` (newest 50), the page's task drawer has an Events section, and MCP `check_queue_status` with a `task_id` shows the last five. Core: `TaskStore.listTaskEvents` / `recordEvent`, `Scheduler.listTaskEvents`, `SchedulerOptions.actor` and an `{ actor }` option on the task actions.
- **Run a task in the session that queued it.** A task that `schedule_task` queues from a Claude Code session records that session (from the plugin's new session hook, which keeps `~/.tidegap/sessions/claude-<pid>.json` current also after `/clear` and `/resume`; else the `origin_session_id` argument or the server's environment). At the clean hour `tidegap tick` runs it in a copy of the session (`claude -p --resume <id> --fork-session`) in the session's project directory, with `Read`, `Grep` and `Glob` allowed inside that directory only and a $3 budget cap (`TIDEGAP_CLAUDE_CODE_RESUME_MAX_BUDGET_USD`). A passed `origin_session_id` counts only when it names the current session, and a `reply_task` from another session (or OpenClaw) runs fresh. A task with web tools, a session that is gone, a project directory that is `/`, the home directory or not the user's, a session above `TIDEGAP_RESUME_MAX_TOKENS` (default 150 000) or `TIDEGAP_RESUME=off` runs fresh, with a header built from the task. The `schedule_task` reply and dry run say where the task is expected to run (`runs_in:`); the receipt records what ran (`session`, inside the signature); `tidegap queue show`, the `tidegap ui` task detail and the Telegram done message show it, with the command that opens the fork. At the next start of the origin session, the plugin hook names its finished tasks (ids, status, how they ran; never their text) through `tidegap queue list --unread --hook --hook-input -`. See "Run in the session that asked" in the README.
- **Run tasks through your Claude Code subscription.** New provider `claude-code`: `tidegap tick` runs the local `claude` CLI headless (`claude -p`, prompt on stdin, no tools, `--safe-mode`, a temporary directory, a `--max-budget-usd` cap and a 10-minute timeout), so a task uses your Claude Code subscription quota and needs no API key. The tick finds `claude` through `TIDEGAP_CLAUDE_BIN`, `PATH`, the usual install locations and, on macOS, the login shell; `TIDEGAP_CLAUDE_CODE=0` turns this off and `TIDEGAP_CLAUDE_CODE_MAX_BUDGET_USD` sets the cap. Without `ANTHROPIC_API_KEY`, `anthropic` tasks also run through Claude Code. MCP `schedule_task` and `tidegap ui` quick add accept the provider; OpenClaw does not. A "not logged in" result fails the task once with the reason. A usage-limit result puts the task back in the queue until the limit resets (from the limit state below, else from Claude Code's message), and the other due tasks of that tick wait too; past 8 days after queuing it fails. MCP `retry_task` / `expedite_task` do not run `claude-code` tasks yet. See "Run through your Claude Code subscription" in the README.
- **Claude Code usage limits.** `tidegap usage [--json]` shows the 5-hour and weekly limits of your Claude Code login (percent used, reset time, age of the reading) and the MCP tool `tidegap_usage` returns the same `usage/v1` document. The limits come from Claude Code's status line input: `tidegap usage hook` is a status line command that writes them to `~/.tidegap/usage.json` (0600, no token), and `tidegap install` offers to register it in `~/.claude/settings.json` (only on yes). `TIDEGAP_USAGE_OAUTH=1` also reads Anthropic's undocumented usage endpoint with the Claude Code login; it is off by default because it uses that token outside Claude Code (see the README). `TIDEGAP_USAGE=off` turns every limit read off.
- **Usage spend, Codex limits and the limit on every surface.** `tidegap usage --spend` (and MCP `tidegap_usage` `include_spend: true`) adds the current 5-hour window's Claude Code spend from the local session logs: input, output, cache-write and cache-read tokens with an API list-price cost estimate, as a total, by model and for the five most recent sessions. The scan runs only on request, reads only the logs written in the window, keeps only token counts and model names, and stops at 2,000 files, 4 GiB or 15 seconds (`truncated` then says which). The `usage/v1` document gains `claude_spend` and `codex` (the Codex 5-hour and weekly limits from the newest `~/.codex/sessions` log, read-only, never `auth.json`). `tidegap ui` gains `GET /api/usage[?spend=1]` (page or client token), a `limits` object in `/api/summary` (`line`, `status`, `window`, `pct`, `resets_at`; the server waits at most 2 seconds for the limit read, else answers with its last reading, and reuses a reading for 10 minutes), and a header pill ("Claude 5h 72% · resets 16:30") that opens a dialog with every window, the Codex windows and a "Show spend" button. The Mac menu bar tooltip and the extension popup show the line (`Claude 5h: 72%, resets 16:30`), and the extension tooltip ends with it; nothing shows when there is no reading. Later → "After limit reset" is available on Claude Code tasks as soon as the server has a reset time. See `docs/spec/ui-client-api.md`.
- **Run after the limit resets.** `tidegap queue reschedule <id> --after-limit-reset` and MCP `schedule_task` `after_limit_reset: true` make a task start after the Claude limit reset, at the cleanest hour after it. Core: `DeferOptions.notBefore`, the `{notBefore, deadline?}` reschedule target, `ProviderDeferError` for providers, and `TickResult.deferred`. `@tidegap/mcp` now depends on `@tidegap/cli` (for `@tidegap/cli/usage`).
- **`tidegap queue later`.** Pushes a queued or scheduled task later and never earlier than its planned start: `--until <+2h|tonight|tomorrow|tomorrow HH:MM|HH:MM|ISO|after-limit-reset>`, `--preset <1h|tonight|tomorrow_morning|after_limit_reset>` or `--delay <minutes>`, plus `--reset-at <HH:MM|ISO>` for after-limit-reset. After-limit-reset uses `--reset-at`, else the Claude limit reset from `tidegap usage`, else a still-future reset given before; with none it is refused with "needs the reset time". A target at or before the planned start is refused with the planned time.
- **`tidegap status`.** Answers "will queued tasks run?": one line each for the tick daemon, the last tick, the runners and the pending tasks, then one sentence with the fix (for example "Tasks will not run: no tick daemon. Run `tidegap install`."). Exit 0 when ready, 1 when not; `--json` prints the readiness object. Works with no `~/.tidegap` and creates nothing. Every `tidegap tick` now records `last_tick_at` and the providers it can serve (ledger meta `tick_runners`), also when no runner is configured, so other surfaces report a missing runner instead of a missing daemon.
- **MCP `postpone_task` ("Later").** Move a pending task later, never earlier: `preset` `1h`, `tonight`, `tomorrow_morning` or `after_limit_reset` (with optional `reset_at`), an exact `until`, or `delay_minutes`. A target at or before the planned start is refused with the planned time. `schedule_task` accepts `not_before` (an earliest start inside the deadline).
- **`tidegap ui` API: readiness and Later.** `GET /api/status` and `GET /api/summary` carry `readiness` (will queued tasks run, and the fix when not). `POST /api/tasks/<id>/postpone` moves a task later (`preset`, `until` or `delay_minutes`, plus `reset_at` for `after_limit_reset`; 409 when the target is not later than the planned start). Every task item carries `not_before` and `later_options` (the four presets with their resolved start, or the reason one is unavailable). See `docs/spec/ui-client-api.md`.
- **`tidegap ui` page: "Tasks will not run" banner and a Later menu.** When readiness is not ready, an amber banner shows the server's sentence and its fix, and the dispatcher pill is never green (a running dispatcher with a readiness problem reads "Running · nothing can run"). The task menu's "Move to…" becomes "Later…": One hour later, Tonight, Tomorrow morning and After limit reset with their start times, an unavailable one disabled with its reason (for a missing reset time, how to give it), and "Pick a time…" (the reschedule dialog). Later has Undo, like Cancel. Drag to a day stays. The page has no task-creation form; the Reply box stays.
- **Telegram channel.** Core gains a channel registry (`os` and `telegram`, ledger table `channels`), a Telegram Bot API client that takes the token, base URL and `fetch` as arguments and never puts the token in an error, bot commands (`/queue`, `/later <n|id> <1h|tonight|tomorrow|reset [HH:MM]|HH:MM>`, `/run`, `/cancel`, `/result`, `/help`) and buttons that run through the same scheduler methods as the page, and the message texts (a done message previews 600 characters of the result, none for a task with `redactInReceipt`). The CLI gains the pairing flow (a one-time 6-digit code; the private chat that sends `/pair <code>` or `/start <code>` pairs), `channels list` and `remove`, and the long-poll listener. `tidegap channels add telegram [--no-load] | list [--json] | remove <id> | serve [--once]` are registered; pairing installs and loads the listener unit (`com.tidegap.channels` LaunchAgent with `KeepAlive`, or `tidegap-channels.service` on Linux, both running `tidegap channels serve`), and removing the last telegram channel unloads it. `tidegap tick` sends done, failed, clean-window and no-runner events to the paired chat; the desktop notification is now the built-in `os` channel, with the same text and switches, and a Telegram failure is one warning line in the tick output. `tidegap status` shows a `Channels:` line when a chat is paired. The env file template has a commented `TIDEGAP_TELEGRAM_BOT_TOKEN=` line. See "Telegram" in the README. The bot token is read from `TIDEGAP_TELEGRAM_BOT_TOKEN` (else `TELEGRAM_BOT_TOKEN`); `TIDEGAP_TELEGRAM_API_BASE` is honoured only on loopback. OpenClaw's Telegram delivery now uses the core client, with the same messages and outcome details.
- **Mac app: Launch at login.** Off by default. On a launch where it is off, the app opens its window and offers it once, as a sheet: **Launch at Login** or **Not Now**. Either answer is kept, a quit before an answer asks again on the next launch, and a `-home` run never asks. The toggle in Settings > App and the item in the right-click menu register the app with `SMAppService.mainApp`. The menu item reads "Launch at login (needs approval)" when the item is turned off in System Settings > General > Login Items, and a click then opens that page; a refused call shows its reason in an alert. Settings reads the state when it opens and when the app becomes active again, goes back on failure with the reason, and shows a hint and an Open Login Items button when the item needs approval. `install.sh` never registers the app.
- **Connect Claude Code, so Tidegap sees your limits.** With no Claude reading, the Usage pill reads "Claude limits · no reading" (amber) and the popover says what is missing in one sentence, with a **Connect Claude Code** button (or Reconnect, for an older hook or one that points at an old install). `tidegap usage install-hook` does the same from a terminal; `--dry-run` shows the command it would store and writes nothing, and `--remove` restores your own status line command exactly. Your existing status line is wrapped and keeps working, and the stored command runs it alone when the Tidegap install is gone, so moving or removing Tidegap never blanks it. Only that click, that command or a yes in `tidegap install` edits `~/.claude/settings.json` (backup in `settings.json.tidegap.bak`). `tidegap usage`, MCP `tidegap_usage` and the after-limit-reset refusal name the same command when there is no reading. New routes `GET|POST /api/usage/statusline` (page and Mac app only).

### Changed

- **Rate limits on job writes and previews.** The `tidegap ui` API takes at most 60 job writes (create, edit, remove) and 20 job previews per minute per token; over that, 429 `{"code": "rate_limited", "retry_after_s": N}`.
- **`/tidegap:defer --repeat` refuses `--region`, `--budget` and `--output`.** A job has no per-task options; its runs use the default grid region.
- **Job API fields.** `Job.next_run` gains `started_at` and `deferred_until`; `Run` and `last_run` gain `late`. `POST /api/jobs/<id>/update` checks `revision` and answers 409 `{"code": "stale_revision"}` for an old one. A client ignores keys it does not know.
- **`schedule_task` with `repeat` creates a job.** `daily`, `weekdays`, `weekly` and `every_n_hours` (with `every_hours`, `days`, `window`, `time_zone`) start a job; agents create prompt jobs only and command arguments are rejected. `repeat: quota_reset` stays the older series. "Every night" now means `22:00-08:00` in the tool description.
- **Tool text for `recommend_window`, `postpone_task`, `cancel_task`, `expedite_task` and OpenClaw `set_delivery`** now states the carbon-budget rejection, the exact `until` time, that cancel also stops running and submitted tasks, that expedite drops the earliest start, and the delivery privacy rules.
- **MCP tool descriptions follow one template, and the tools declare MCP annotations.** Each of the 12 MCP tools now reads: purpose, `Use when:`, `Do not use` (naming the tool to use instead), `Behavior:` (what it writes, repeat-call effect, provider key) and `Returns:` (reply fields and rejections), in at most 600 characters (`schedule_task` 900). `tools/list` advertises `annotations` per tool: a title plus `readOnlyHint`, `destructiveHint`, `idempotentHint` and `openWorldHint`. Every parameter description now gives an example, where the value comes from, its default or what omitting it does, and the parameters it interacts with, instead of restating the schema. OpenClaw gets its own text where its handler differs (structured replies, thrown errors, keys from the plugin config). Core: `ToolAnnotations`, `CanonicalToolDef.annotations` and `descriptionPerHost`, `descriptionForHost`. Tool names, parameters and behavior are unchanged.
- **A failing channel backs off.** After a failed send a channel waits 1 minute, then 2, 4 and so on, at most 1 hour, before the next try; a successful send, Connect or Send test ends the wait. While it waits, the tick builds no daily summary and fetches no forecast for it, and the Telegram listener skips it for the "tasks cannot run" alert; an alert that no other channel got goes out after the wait. Before, a channel whose sends always failed retried the summary and the forecast fetch on every tick. The channel's `last` gains `fails` and `retry_at`, and the card says "Retrying in N min".
- **Email accepts a relay login.** The SMTP login may be a user name, not only an address (SendGrid `apikey`, an Amazon SES SMTP user): any value up to 255 characters with no spaces or line breaks. With such a login, From must hold the sender address.
- **The CLI honours the region setting and `TIDEGAP_DEFAULT_REGION`.** `tidegap tick`, queue writes, `tidegap ui` and the Telegram listener resolve the region as `--region` > `TIDEGAP_DEFAULT_REGION` (environment or `~/.config/tidegap/env`) > `~/.tidegap/config` > time-zone guess > GB, on every tick, request or task, so a change applies without a restart. Before, they used only `--region` or the time-zone guess. A user who set `TIDEGAP_DEFAULT_REGION` for the MCP server now sees the CLI follow it. Tasks already queued keep their region. Writing the setting makes `~/.tidegap/config` 0600.
- **Region source names.** `RegionSource` is now `flag | env | config | setting | timezone | fallback` (was `request | config | timezone | default`). OpenClaw `schedule_task` reports `region_source: "flag"` for a tool argument (was `"request"`) and `"fallback"` for GB (was `"default"`).
- **MCP server and OpenClaw plugin follow the stored region setting.** Each tool call resolves its region again, so a setting changed with `tidegap region set` (or the page) applies on the next call with no restart. MCP order: tool argument > `TIDEGAP_DEFAULT_REGION` env > stored setting > time zone > GB. OpenClaw order: tool argument > plugin `defaultRegion` > stored setting > time zone > GB. MCP `schedule_task` replies gain a `region_source:` line. A stored value that is not a supported zone is ignored with one warning per file change. A `region` argument outside the 31 supported zones is now rejected with the closest zones and a region-request link (`Unknown zone UA. Closest: PL. Request a region: …`); a zone that a configured key serves live still passes (any zone but `IT` with an Electricity Maps key, `IT` only with an ENTSO-E token). A catalog zone argument is matched in any case (`fr` → `FR`). Core: `regionSettingReader`, `checkRequestedRegion`, `unknownRegionMessage`, `regionRequestUrl`; `closestRegions` offers only edit-distance-1 matches for inputs of up to 3 characters, so `XX` no longer suggests `GB, FR, DE`, and `UK` suggests `GB`.
- **OpenClaw `provider_source: "flag"`.** `schedule_task` reports `provider_source: "flag"` for an explicit `provider` argument (was `"request"`), the same name `region_source` uses.
- **More time zones map to a region.** Europe/Warsaw → PL, Vienna → AT, Madrid → ES, Amsterdam → NL, Brussels → BE, Dublin → IE, Helsinki → FI, Asia/Seoul → KR, Singapore → SG, Dubai → AE, Australia/Sydney → AU-NSW, Africa/Johannesburg → ZA, Pacific/Auckland → NZ. Europe/Kyiv (and Kiev, Uzhgorod, Zaporozhye) maps to PL as an approximation, with the note "No Ukrainian grid data yet; using Poland (PL), the nearest grid in the same synchronous area." Without the zone's grid key (ENTSO-E or Electricity Maps) these zones use the sample curve instead of live GB data; set `TIDEGAP_DEFAULT_REGION=GB` to keep the old behavior.
- **Mac app: a left click opens the window.** A left click (or the keyboard activation) on the menu bar item opens the Tidegap window and a second click hides it; a right click or ⌃-click opens a menu with Open Tidegap, Integrations…, Settings…, Launch at login and Quit Tidegap. The popover with the task list is gone; Later, Cancel and Run now are on the page. The title next to the icon no longer shows the start time of the next clean window: it is empty when nothing is queued or running, the queued count (`3`) otherwise, and `●` (`● 2`) while a task runs. The clean window and region moved to the tooltip and the window subtitle.
- **The test count is generated.** `pnpm gen:tests` counts the tests of seven packages and writes `apps/web/src/lib/tests.generated.ts` and the README blocks; the site (`/about`, homepage) reads it, and `pnpm gen:tests:check` plus `scripts/qa/docs-drift.mjs` now run in CI and `pnpm preflight`.
- **A task queued from a Claude Code session defaults to `claude-code`.** When `schedule_task` finds the queuing Claude Code session and the call names no provider, the task now uses provider `claude-code` (the Claude Code subscription), also when `ANTHROPIC_API_KEY` is set. Before, such a task used `anthropic` (the API key when set). Pass `provider: "anthropic"` to keep the API path; an `anthropic` task never resumes a session. A Python `tidegap tick` on a shared ledger leaves these rows queued for `tidegap tick`. MCP `retry_task` and `expedite_task` now refuse a `claude-code` task without touching it and name `tidegap queue run-now <id>`.
- **`tidegap queue reschedule --by` is an alias of `queue later --until`.** A duration counts from the task's planned start (`--by 2h` = `--until +2h`), it never moves a task earlier or lowers its deadline, and the command prints a one-line notice on stderr.
- **`tidegap install` picks the mode and loads the daemon.** With no flag it picks `--laptop` on a Mac with a battery (`pmset -g batt`) and `--server` elsewhere, and prints which and why. It then loads what it wrote: `launchctl bootout` + `launchctl bootstrap gui/<uid>` on macOS, `systemctl --user daemon-reload` + `enable --now tidegap-tick.timer` on Linux. An agent already loaded with the same plist is left alone; a changed plist is not reloaded while a task is running (the output prints the reload command). A failed load exits 1 with the error and the manual command. `--no-load` writes the files only. The output ends with the `tidegap status` lines, and no longer says to run `launchctl load`.
- **Mac app and browser extension act on tasks, and never create them.** Each task row in the Mac menu and the extension popup (Chrome, Firefox, Safari) offers **Later** (one hour later, tonight, tomorrow morning, after limit reset, with the time each one picks; a preset that does not apply is greyed out with the reason), **Cancel** and **Run now**, each enabled per the task. Cancel and Run now ask once. Quick add ("Queue a task") is gone from both: agents create tasks. When `tidegap ui` reports that tasks will not run, the menu and the popup show the reason and the fix in one line, and the menu bar text and the toolbar badge get a `!` in front (`!3`; the badge also turns amber). Against a 0.19.0 server the clients hide Later and the readiness line.
- **`claude-code` runs can search the web.** A run now gets `WebSearch` and `WebFetch` (`--tools` and `--allowedTools`, still under `--permission-mode dontAsk`) instead of no tools, so a task like "the weather forecast for Kyiv tomorrow" gets a real answer instead of "I have no web access". MCP `schedule_task` and `POST /api/tasks` accept `tools` (an array; `[]` means none) for one task, and `TIDEGAP_CLAUDE_TOOLS` sets the default. Only `WebSearch`, `WebFetch`, `Read`, `Grep` and `Glob` are allowed; any other name, or a set that combines a file tool with a web tool, is rejected when the task is queued. Tools that run commands or write files are never allowed, because web content is untrusted. The receipt records the tool set (`tools`, inside the signature), and `tidegap queue show` prints it.
- **Homepage shows the install prompt.** The first screen shows the short prompt for your agent, with a "Copy prompt" button under it. How it works moved up, and the "what it is" block moved to `/about`. The header wave and the tagline underline animate, and stay still under reduced motion. `install.md` covers Codex, the libraries and connecting the Mac app and the browser extension.
- **Site metadata for search and agents.** One site description for the meta, Open Graph and Twitter tags, with no test count. `/architecture` gets a description and a canonical link; the sitemap lists `/architecture`, `/install.md` and `/llms.txt`; `robots.txt` drops the invalid `Host:` line; `llms.txt` links `install.md` first, counts 12 MCP tools and names 0.19.0, Codex, the Mac app and the extensions; the JSON-LD adds `alternateName`, `sameAs` and `downloadUrl`.
- **Site redesign: homepage v3, one-page docs, `/about` and the agent path.** The homepage is rebuilt on shared design tokens: a hero tide wave drawn from the brand geometry, a three-step "How it works" timeline, a "Why it matters" section with the live grid intensity curve and the real GB dispatch receipt, the hosts that can install Tidegap (counted from `lib/hosts.ts`), preview apps and real product views, and a proof section with measured numbers and public listings only. `/docs` is one page with a sticky category nav and scroll-spy; its content and `/llms-full.txt` are generated from markdown by `pnpm gen:docs` (CI checks the output with `gen:docs:check`), and the page has FAQPage JSON-LD and text/markdown alternates. `/about` holds the full story. For agents: `install.md` covers every host in `lib/hosts.ts` (Zed in the flat `command`/`args` form), the homepage sends a `Link` header and an alternate link to `/install.md`, the JSON-LD has `installUrl`, the sitemap lists `/llms-full.txt`, and `scripts/check-agent-files.mjs` (`pnpm --filter ./apps/web check:agent-files -- --base <url>`) checks all of this on a running site.
- **MCP `schedule_task` says whether the task will run.** The reply ends with `Runs at <time> local.` when a tick ran recently and the provider has a runner, else with the readiness sentence and its fix (for example ``Tasks will not run: no tick daemon. Run `tidegap install`.``), instead of the fixed "run the daemon" text.
- **Client tokens cannot create tasks.** A `tidegap ui` client token (Mac app, browser extension) gets 403 on `POST /api/tasks` and `POST /api/tasks/<id>/reply`; only agents create tasks. The page token keeps both. `GET /api/tasks`, `/postpone`, `/cancel` and `/run-now` are now part of the documented client contract.
- **The Mac app can reply to a task.** A `macos` client token may `POST /api/tasks/<id>/reply` again (owner decision D1); an `extension` client token, and any token from an extension origin, still gets 403, and `POST /api/tasks` stays page-only. Task `actions.reply` now depends on the caller: `false` for an extension token, so the popup hides the reply form instead of failing with "forbidden". The "Connected apps" panel says so.
- Docs: compound batch 6 solution notes (trusted publishing limits, stacked PRs, client tokens, `claude -p` from a daemon, homepage motion, run-now audit gap, public-repo hygiene).
- Docs: internal submission log and marketing notes moved out of the public repo; local paths and token names removed from plan documents.
- **The plugins describe Tidegap to agents.** The `tidegap` skill now states, in order, what a task is (one run of one runner; Tidegap starts no other agents), when to defer, recurring work through `--repeat` instead of cron, how the result comes back in Claude Code, OpenClaw and other hosts, that `--not-before` is the earliest start and not a run time, how to hand work to a run, and one line per command and tool. Each slash command says when to pick it. The MCP server sends a short form as its `instructions` when a host connects, and the `schedule_task` and `not_before` texts carry the key facts. The OpenClaw texts no longer say that the gateway uses a Batch API; it runs tasks synchronously. Docs-drift K22 keeps the four core facts in the skill, and S7.4 also checks its slash commands and tools.

### Fixed

- **A signed receipt says when its carbon rests on a token count that the run did not report.** A provider-call receipt now carries a signed `tokenCounts`: `partial` when some token count was not reported in full, `typical` when none was. `tidegap verify`, `tidegap queue show`, the MCP task view and the page's task detail say it in words. A receipt that reports every count has no such field and is byte-identical to before, and released verifiers accept a receipt that has it.
- **A token count that is not a valid count is billed at the typical count on every path.** A count that is absent, not a number, negative, not finite or too large for a double is billed at the typical count (500 tokens) and left out of the receipt, on the single-model path too. Before, a negative count billed negative energy, `NaN` made the task complete with no receipt, and the receipt signed a total that included the rejected count. Such a receipt now has no `totalTokens`.
- **A `claude -p` input with a part that is not a count bills what was reported.** When the fresh or cache-write part of an input is not a count, the input is billed at the larger of the reported parts and the typical count, and the receipt leaves it out. Before, a model that reported 90,000 fresh input tokens and a `null` cache-write part was billed at 500, and a run with only top-level `usage` signed the sum of the reported parts as a full count.
- **`tidegap verify --file` says how to verify an exported receipt that reports `tampered`.** It now names `tidegap verify <task-id>`, which checks the stored bytes. An exported Python receipt signed by v0.11 or older verifies only that way. The `--json` output does not change.
- **The Python core never overwrites another process's write to a task.** Each Python write to an existing task (cancel, expedite, reschedule, retry and every dispatch write) now applies only when the task still has the status it read, as in the Node core. A Python cancel that comes after the Node daemon completed the task returns the completed task with its receipt. An expedite or retry of a task that another process just claimed is refused ("just claimed by another process") and the provider is not called, so the task does not run or bill twice. A result that arrives after another process completed or cancelled the task is dropped with a warning. In the Node core, a Batch submit whose ledger write misses is now reported as failed, with the batch that the provider may still run and bill, not as submitted.
- **A Batch result left behind by a killed tick is polled again.** A tick stopped during a Batch poll left the task `running`, so its paid result was never fetched. Now, when the task's deadline plus five minutes has passed, the next tick (Node or Python) puts it back in the poll queue and polls it. Job runs keep their own rule.
- **Settings → Grid region: Save sends one request while an input method composes.** In Safari and the Mac app, a Save press while the region search still composed (Japanese, Chinese or Korean input) showed no "Saving…" and left Save enabled, so a second press sent a second request. Save now shows "Saving…" and is disabled until the request ends; the error of a failed save shows when the composition ends.
- **Mac app: "tidegap not found" and "Update tidegap to 0.19 or later" clear without a click.** With no stored token, the app now tries again every minute in both states, so an install or an update of `tidegap` in a terminal needs no **Apply and retry**. A revoked token still waits for **Reconnect**. A login-shell answer that has a `PATH` but no `tidegap` is asked again at most once a minute, so a `tidegap` installed later through a version manager is found without a restart.
- **Mac app: the reason a launch-at-login toggle failed stays.** The line under **Launch at login** no longer disappears when the app becomes active again. It clears when the system state changes or the next toggle runs.
- **On macOS, the search for `claude` through the login shell stops at its 5 s limit and no longer holds up the tick or `tidegap ui`.** When `claude` is not on `PATH` and a pending task needs it, Tidegap asks the login shell where `claude` is. A shell startup file that hangs kept that search running past the limit, and the tick and the `tidegap ui` server could do nothing else until it ended. Now the shell is stopped at the limit, the tick and the server keep working during the search, and requests that arrive together share one search.
- **Budget, stats and the page count the tasks that the Python core ran.** On a ledger that the Python package and the Node daemon share, the Node side read a Python-written receipt (snake_case keys) as empty, so the carbon budget, `tidegap stats`, the page and MCP undercounted every Python-run task. The Node core now reads a receipt in either key style, and both cores report the same budget over one ledger. `tidegap verify <task-id>` checks the receipt as stored, so a Python receipt signed by v0.11 or older still verifies, and a Node write of an unchanged receipt keeps the stored text.
- **A Python scheduler closed by `shutdown()` refuses work until `connect()`.** A closed scheduler could run a due task from its in-memory copy: the provider got the call while the ledger row stayed `scheduled`, so the Node daemon could run it again. `tick()`, `expedite_task()` and `retry_task()` now raise a `RuntimeError` that names `connect()`. A scheduler without a ledger is not affected.
- **A forced stop never runs a Batch task twice.** A forced stop of `tidegap tick --daemon` failed every task it held. A retry then sent a task whose batch was still live at the provider again, and the first batch's paid result was lost. Now a task stopped during a Batch poll goes back to `submitted` with its batch id, and the next tick polls it. A task stopped during a Batch submit fails with an error that says the provider may have accepted the batch and to check the provider's batch list, and nothing runs it again: `retry_task` (MCP, OpenClaw, Python) refuses it, and the job sweep records the failure without a retry run. A task stopped during a provider call fails as interrupted, as before. A job's Batch task that a killed `tidegap tick --once` left `running` goes back to `submitted` instead of failing.
- **Python cancel, expedite, reschedule and retry read the task from the ledger.** They used the scheduler's in-memory copy. A task that the Node daemon had failed during a Batch submit was still `scheduled` there, and `expedite_task` wrote it back and ran it.
- **A token count that a model did not report is billed at its typical count in every run.** A multi-model `claude -p` run billed a missing count as 0, and dropped a model with an invalid count together with all its tokens. A count that is absent, null, not a number, negative or not finite is now billed at that model's typical count (500 tokens), as a single-model run already did. The receipt shows only reported counts: a `models` entry leaves out a count its model did not report, `totalTokens` sums the reported counts, and a receipt where no model reported a count has no `totalTokens`. Only a model that reports both counts as 0 is not billed.
- **Settings → Grid region: a press that ends an input method composition takes effect.** With a Japanese, Chinese or Korean input method, a press on Save or on the region select while the search still composed did nothing: the end of the composition redrew the card, and the click landed on a replaced control. The card now keeps its search, select and Save across redraws, and Save saves the zone that the form shows.
- **`docs-drift` checks the README MCP tool badge.** K5 did not read the `MCP-<n>%20tools` badge, so a stale badge passed. The badge must now equal the MCP tool count, and a README without it fails.
- **A channel card no longer turns to error from an older test.** A channel test that ended after a newer Connect, from the page or from `tidegap channels` in another process, wrote its result over the Connect's, so a fresh card showed the old test's error. After a Remove it left a last-delivery record for a channel that no longer exists. A test now records its result only while the channel still exists and no newer delivery is stored; the caller still gets the test's own result.
- **A multi-model `claude -p` run is billed for every model.** The receipt billed only the model with the most output tokens, so a run where a helper model read web pages or a subagent worked under-reported its carbon. Each model's tokens are now billed with that model's energy coefficients. `actualCarbonGCo2` and `totalTokens` are the sums, and a new `models` list inside the signed payload gives each model's tokens and grams. A single-model receipt does not change, and receipts signed before verify as before. Both cores bill the same way. The Python ledger also reads receipts that the Node core writes (camelCase keys); such a row raised `KeyError`, so `get_carbon_budget_status` failed on a shared ledger.
- **One Ctrl-C under `npm exec` keeps a running job command's grace.** `npm exec` and `npx` pass the terminal's Ctrl-C on to `tidegap tick`, which already got it. The tick took the copy as a second signal and sent the command's process group SIGKILL at once, with no SIGTERM grace. A second SIGINT or SIGTERM within 1 second of the first is now ignored, as `tidegap tick --daemon` already did; a later one still sends SIGKILL at once.
- **Mac app: a failed start says why.** When `tidegap ui` does not start, the tooltip, the page window and Settings show the cause: the spawn error, the 10 s time limit, or the line the server wrote last before it exited; after a Node crash, its error line (the log is `~/Library/Logs/Tidegap/tidegap-ui.log`). The generic "could not start tidegap ui" is gone.
- **Mac app: SIGTERM quits like Quit.** `killall Tidegap` now stops the `tidegap ui` server the app started, and that server removes its `ui.json`.
- **Mac app: a start that times out stops its server.** The app sends SIGTERM to a server that did not start in time, SIGKILL after 3 s, and waits for it to exit before it reports the failure, so the next start does not meet it on port 47821.
- **Mac app: edit and close keys.** Cmd-C, Cmd-V, Cmd-X, Cmd-A, Cmd-Z and Cmd-W work in Settings and the page window.
- **Mac app: a slow login shell at startup no longer leaves "tidegap not found".** The app waits at most 10 s for its login-shell query. A query that returns no `PATH` or runs longer (a busy login, or a startup file that waits on a permission prompt, which SIGTERM does not stop) is tried again on a later connect attempt, at most once a minute. A query still running is waited on, not started again, so a `node` from a version manager is found without a restart.
- **The region search works with an input method.** In Settings → Grid region, typing with an input method (IME) no longer breaks after each keystroke: the text composes as usual and the region list filters when the composition ends.
- **A stop signal right after a command job's shell starts no longer leaves the command running.** `runShell` added its SIGTERM and SIGINT listeners only after the spawn; a signal in that gap ended the tick by default and its command group lived on. The listeners now go in before the spawn. When the spawn fails, they come off two loop turns later, so a signal that came during the spawn still stops the tick.
- **A job never runs a replaced template.** After an edit, the sweep cancels a pending run made from the old template (reason `edited`) and plans a fresh one at once, also for a pending retry. A job create is all or nothing: a failed first plan removes the job. Job cancels touch pending runs only. Run now refuses a job that auto-paused and names the failure. An edit with a stale `revision` is refused (409 `stale_revision`). A host with no sleep reading waits for the deadline plus the caps before it fails a run.
- **A tick that cannot serve a row leaves it queued.** `tidegap tick` with no LLM provider holds rows it has no adapter for, instead of failing them, so another ticker can run them. The Python ticker holds `claude-code` rows like `command` rows.
- **Job commands stop with the tick.** SIGTERM or SIGINT to `tidegap tick` sends each running command's process group SIGTERM, then SIGKILL after the grace; a tick that exits sends SIGKILL at once. Stdout alone fills the output cap; stderr keeps its own last 4 KiB, so a command that fills the cap and then fails still says why. A cut at the output cap no longer leaves a vendor key fragment. The Anthropic, OpenAI, Gemini and Ollama adapters now honour the LLM time limit and report it as `llm_timeout`.
- **`tidegap tick --daemon` stops on a stop signal.** SIGINT or SIGTERM now stops dispatching and wakes the interval sleep; a provider call already running finishes or hits its time limit first (job commands stop, see above), and rows it did not reach stay queued. A second SIGINT or SIGTERM, at least 1 second after the first, ends the daemon at once with exit code 128 + the signal number (130 or 143): the rows in flight fail as interrupted, the tick lock is released, and every command and `claude -p` process group the tick started gets SIGKILL. A copy within 1 second (`npm exec` forwards the terminal's Ctrl-C) is ignored.
- **A stop signal that lands as the last job command ends is no longer lost.** `runShell` removed its signal listeners as soon as the last command settled; a SIGTERM caught in that gap found no listener, so `tidegap tick --once` went on to its next rows. The listeners now come off two event-loop turns later.
- **A `claude-code` time limit over about 24.8 days no longer times out at once.** The run timer took the limit as is, and Node fires a longer delay after 1 ms. It is now clamped to the `setTimeout` maximum, which `@tidegap/core` exports as `MAX_TIMER_MS`; the error text keeps the requested limit.
- **Agent job tools say what they do.** `schedule_task` stores a job's tools at create time (`TIDEGAP_CLAUDE_TOOLS` does not change a job); `check_queue_status` (MCP) shows the next run's id and names `tidegap_usage` for limits; `cancel_task` with `series=true` ends a job or a series also from a finished run; MCP and OpenClaw refuse the same per-task options of a job with the same sentence.
- **Jobs page shows the true state.** A row reads `running since HH:MM`, `in a provider batch` or `deferred until HH:MM` when that is the case, and a result that finished after its deadline says `ran late`. A job removed elsewhere, or one you cannot edit, opens read-only with a notice. Key `4` opens Jobs. Discard after Back keeps the address Back chose. A dot-only job id in the address opens the list.
- **Mac app and extension job status.** The Mac menu reads "in a provider batch, by HH:MM" for a Batch run and "running since HH:MM" for a running one, and hides Run now for a Batch run. The extension popup says "No other tasks queued." when its only queued runs are job runs.
- **Python: the Anthropic adapter works with `anthropic` 2.x** (allowed range now `>=0.39,<3`). 2.x dropped `temperature`, `top_p` and `top_k` from `messages.create`, so a task with a sampling parameter failed with `TypeError`; the adapter now sends them through `extra_body`. A connection failure the SDK wraps in `APIConnectionError` is now retried when its cause is a pre-connect error, as with a bare `httpx.ConnectError`.
- **Tests no longer leave temp dirs behind.** Each vitest file's hermetic home is removed after the file, and every package run uses one temp root that its teardown removes, so a crashed worker leaks nothing. `pnpm gen:tests` removes the per-package HOME it counts in (Corepack put about 19 MB of pnpm in each), the TidegapKit Swift tests use one root that is removed at exit, and `scripts/ui-seed.mjs --serve` removes its seed when the server stops. The new `scripts/test/tmp-leak-guard.mjs` fails CI, `pnpm gen:tests:check` and `pnpm test:leaks` when a `tidegap*` entry stays in the temp dir.
- **The dispatcher pill and the "last tick" row no longer count time the machine slept** (UI `ticker.slept_s`). The sleep-counter read check is one core helper, `sleepReadNeeded`.
- **No "tick daemon is not running" alert after the Mac sleeps.** Readiness now counts missed ticks on awake time only. Each tick stores the machine's sleep counter in ledger meta `last_tick_sleep` (macOS: `sysctl kern.boottime kern.waketime kern.wake_abs_time hw.tbfrequency`; Linux: boot clock minus the monotonic clock). A gap the machine slept through raises no problem: `tidegap status` says "Tasks will run" and notes "the tick daemon paused while the Mac slept (HH:MM–HH:MM)". The daemon is stale only after more than two intervals awake (three right after a sleep, because launchd may restart its interval at the wake). The advice now follows the cause: a missing or unloaded unit says Run `tidegap install`; a loaded unit that stopped ticking says Run `tidegap tick --once` and check the error, with the launchd last exit code when it is not 0. The listener probes the unit only when its ledger check finds a ticker problem. After a sent daemon alert, the next tick the unit starts (or the listener check after it) sends one "Tidegap: the tick daemon is running again." (quiet hours apply; the daily summary never folds it; nothing is sent if the alert never went out). A `tidegap tick --once` run from a shell does not count: each tick stores who started it in ledger meta `last_tick_by` (launchd sets `XPC_SERVICE_NAME` to the job label, systemd sets `INVOCATION_ID`). The stored sleep reading carries its tick time and is ignored when another ticker moved `last_tick_at`. Webhook and command bodies of the recovery carry `"recovered": true`, and ntfy sends it at the `task_done` priority. The readiness JSON `ticker` gains `slept_s` and `last_exit`.
- **Two ticks at once no longer send the same messages twice.** `tidegap tick` from launchd and a manual `tidegap tick` could overlap and both send the daily summary and the same alerts. A tick now holds `<ledger>.tick.lock`; a second tick prints "tick: another tick is running; skipped" and exits 0. A lock left by a crashed tick is taken over after 60 seconds (a running tick refreshes it every 10 seconds).
- **The Mac app no longer reuses a `tidegap ui` server with old code.** Before it attaches to the server named in `~/.tidegap/ui.json`, the app checks that the process runs `tidegap ui` (`index.js ui` or the `tidegap` bin), that its `cli_version` equals `tidegap --version` of the command the app would launch, and that it is not an orphan (parent launchd) started before the app. A server that fails the version or orphan check gets SIGTERM, then SIGKILL after 3 seconds, and the app starts its own; a pid that now belongs to another program is never signalled. The same check runs when the app reconnects after two failed polls, and the app's own child is restarted when `tidegap --version` changed since it was started. Settings now refreshes the "Launch at login" toggle each time it opens.
- **The Mac app keeps port 47821 across a runtime update.** When the app replaces a `tidegap ui` server or restarts its own child, it waits for the old process to exit (SIGKILL after 3 seconds) and, when no port is set in Settings, for 47821 to be free before it starts the new server, so the browser extension still finds it. A successful poll compares the server's `cli_version` with `tidegap --version` at most once every 5 minutes and restarts the server when they differ, without waiting for a Reconnect or two failed polls; the app restarts once per new version and at most once per 30 minutes. `tidegap --version` now has its own 5-second limit.
- **A fresh home no longer crashes on the first command.** `tidegap tick --once`, `tidegap ui` and `tidegap status` run before `tidegap install` exited 1 with "unable to open database file" and a stack trace, because nothing created `~/.tidegap`. The ledger store (TypeScript and Python) now creates its directory (0700) on first open; an existing directory is left as it is.
- **Later → "Pick a time…" no longer moves a task earlier.** The page sent the picked time as a reschedule, so a time before the planned start moved the task earlier and said "Rescheduled". It now sends it as a postpone (`until`), as the UI client API says: a time at or before the planned start is refused with "already planned for HH:MM" and the task stays. The dialog offers an exact time only and starts one hour after the planned start; Reschedule still moves a task anywhere.
- **The Python ticker no longer runs a postponed task early.** `tidegap.Scheduler.tick` (Python) skips a scheduled row whose `not_before` is in the future, in both the due sweep and the Batch API sweep, and logs one warning per tick. It still does not plan around `not_before`; run `tidegap tick` for that.
- **US grid data was always the mock.** EIA publishes hourly fuel-type data up to a day late (19 hours on 2026-10-17), and the EIA feed asked for only the last 30 hours, so it got 11 to 15 of the 24 hours of the day and fell back to the mock for every US ISO (`/api/grid/US-MIDA-PJM`, `US-CAL-CISO`, and the CLI, MCP and Python feeds). The request now covers the last 72 hours.
- **ClawHub release from GitHub Actions.** ClawHub mints a trusted-publishing token only for a `workflow_dispatch` OIDC token, so the 0.19.0 tag push failed with "Not logged in. Run: clawhub login". A tag push now publishes npm, PyPI and the MCP Registry; ClawHub publishes from `gh workflow run release.yml --ref vX.Y.Z -f dry_run=false -f clawhub_only=true`, and the tag-push run prints that command. The command needs a tag from 0.19.1 on; ClawHub 0.19.0 was not published.
- **A stored webhook secret no longer follows a new path on a shared webhook host.** On hosts where the path names the receiver (`*.logic.azure.com`, `*.webhook.office.com`, `hooks.zapier.com`, `hooks.slack.com`, `discord.com`, `chat.googleapis.com`, `maker.ifttt.com`, `*.make.com`), the stored signing secret and headers are kept only while the webhook URL is left as stored; a typed URL on such a host asks for them again. Elsewhere the origin still decides. The card's "Stored"/"Not kept" uses the same rule (core `keepsSecret`; the URL field's `keepPathHosts`).
- **ntfy with a query or fragment in the server URL.** The topic is now a path segment of the server URL; a `?…` or `#…` on the server is dropped instead of swallowing the topic.
- **ntfy 401/403 says what is wrong.** With no token: "This topic needs a token…" (`ntfy_token_needed`); with a token: "The token was refused…" (`auth`).
- **Slack refusals by Slack's error word.** `invalid_payload`, `channel_not_found`, `channel_is_archived`, `action_prohibited`, `no_service`, `invalid_token` and the like pick the sentence (`slack_payload`, `slack_channel_not_found`, `slack_channel_archived`, `slack_action_prohibited`, `slack_webhook_gone`); the HTTP status decides only when the body names nothing known.
- **Python `_TaskStore.connect` closes the handle on failure.** A schema step that raised (a corrupt or locked file, a failed migration) left the SQLite handle and its worker thread open, which kept the process from exiting. It now closes the handle and re-raises. `_TaskStore` also works as `async with`.
- **No source maps in the npm tarballs.** `@tidegap/core`, `@tidegap/cli` and `@tidegap/mcp` no longer ship `dist/**/*.map` (`.d.ts` stay). The tarballs are about 25% smaller. The `sourceMappingURL` comments in `dist/*.js` and `dist/*.d.ts` still name the dropped files: stack traces show `dist` lines, and go-to-definition opens the `.d.ts`.
- **Rate limit on `POST /api/tasks/<id>/reply`.** 30 replies per minute per token; over that, 429 `{"code": "rate_limited", "retry_after_s": N}`. Who may reply is unchanged (the page and a `macos` client token). The integrations, settings and reply routes now share one limiter, which drops idle keys.
- **`apps/macos/scripts/install.sh` picks the tidegap command.** With no `-tidegapCommand` argument and no stored default, it uses `node ~/.tidegap/runtime/cli/dist/index.js` when that file exists, else the repo build when no `tidegap` is on `PATH`, and prints which.
- **The Python ticker holds job runs for the Node daemon and says so.** `tidegap.Scheduler.tick` (Python) ran a due job run when the caller passed an adapter for its provider, without the job's time limit, budget cap or tools, and could batch-submit or poll one. It now holds every job run (a row with a `job_id`), whatever its provider and the adapters, and its claims refuse one too. `TickResult` gains `held_for_node` (the held job runs, and the `command` and `claude-code` rows with no adapter), `active_jobs`, `node_last_tick_at` and `node_report_error` (set when the tick cannot read the ledger after its sweeps; `held_for_node` then lists the rows held at the start of the tick). The tick logs one warning with the counts, the last Node tick and the fix (`tidegap install`, then `tidegap status`). `expedite_task` and `retry_task` refuse a job run. Jobs stay Node-only.
- **The Usage popover's spend reads as one aligned table.** "Claude spend" had a narrow value column, so each row's token breakdown wrapped onto five lines with the cost under it. It now has one header row (in, out, cache w, cache r, cost) and one line per row (Total, each model, each recent session), with compact counts (27k, 5.5M, 1.0B; the exact count on hover) and a long project name cut with an ellipsis. Below 360 px each row puts its name above its numbers, with no sideways scroll.
- **An old Codex reading says how old it is.** When every Codex window has reset since the reading, the popover shows the plan and "No reading for 162 days." instead of two "reset since seen" rows, and `tidegap usage` prints `Codex limits (plus): no reading for 162 days`.
- **`tidegap install` without a terminal no longer prints a statusLine snippet that would replace your own.** The snippet named a bare `tidegap`, which an app install does not have on `PATH`, and pasting it removed your status line command. It now prints the state and the `tidegap usage install-hook` command for this install, and writes nothing.
- **The local page fits a narrow window.** At 390 px with usage on, the header was 474 px wide: Apps and Settings sat past the window edge, the usage pill read "Claude limits · no…" and "Running · nothing can run" wrapped onto three lines outside its pill. Under 720 px each status pill now shows a short text on one line ("5h 72%", "No reading", "Running", "Blocked", "Idle · 2 h"), with the full text on hover, and the pills shrink before any other header control; under 480 px the brand shows its mark only. Nothing in the header sits past the window edge.
- **The dispatcher pill tells the truth after a sleep.** When the Mac woke, the pill turned amber and read "Dispatcher idle" while the tick daemon was on time, and Start dispatcher started a second ticker beside it. The local page now counts only awake time, as `tidegap status` does: the pill reads running until the daemon is late on awake time, and Start is refused in that window.
- **The local page header fits at 720-1,279 px with usage on.** At 900 px it was 966 px wide, and the dispatcher text wrapped outside its pill. Below 1,100 px the status pills show their short texts, and below 960 px the header uses the compact controls of a narrow window; from 720 to 1,279 px its gaps are narrower, so a two-digit unread count fits too. The Mac app's 1,100 px window keeps the long texts. Nothing changes at 1,280 px and wider.
- **At 360 px the widest pair of short pill texts shows in full.** "Limits reset" with "No dispatcher" ended in an ellipsis; below 400 px the header spacing is tighter.
- **A stale Claude limit reading says "old" in its pill**: "Claude 5h 72% · old · resets 16:30", or "5h 72% · old" in a narrow window. The word comes before the reset time, so a text that ends in an ellipsis keeps it. Before, only the dot colour told it apart.
- **The Python package README says which task events the Python core writes**: `dispatched` and the terminal events, with `provider` and `model`. It writes no `created` event and no `planned_mode` or handoff details; the Node core writes those.
- **Ctrl-D or Ctrl-C at the `tidegap install` statusLine question now answers no** and prints how to connect later, on a line of its own. Before, the command ended silently with exit 0, also after a failed install, or printed "Could not update the Claude Code settings" on the question's line.
- **A Tidegap runtime that crashes no longer blanks your Claude Code status line.** The stored statusLine command now runs your own command itself, with the same input, after Tidegap records the reading; Tidegap's output and exit code never reach the status line. An older hook keeps working, and `tidegap install`, `tidegap usage install-hook` and Reconnect offer the update.
- **`queue wait` says when a completed task's result file waits for a Node tick**, for example after the Python core completed it: one line on stderr, one tick interval after the task completed and while no tick runs, that says how to run one.

### Docs

- **The architecture page states the MCP tool count.** `/architecture` said the MCP server has 4 tools; it says 12. `docs-drift` K5 now checks the tool count in the site's `install.md`, `llms.txt` and `architecture.html` too.
- **Jobs docs: limits and caveats.** The Jobs page states the 60 job writes and 20 previews per minute, that the summarize budget is an estimated ceiling, that job runs use the default region, that a background or `setsid` child and a command under a tick ended by SIGKILL or a crash outlive the cap, that base64 or URL-encoded secrets are not scrubbed, and which rows the Python ticker and `tidegap tick` hold. Upgrade every ticker that shares the ledger before you add command jobs. `docs-drift` K16 checks every job limit on the page against the code constants, K17 checks the "every night" window across the tool text, the page, the plugin and the agent block, and K15 now needs a guarantee sentence per cadence kind. `check-agent-files` needs a `## <label>` heading per docs category.
- **Jobs page.** The site docs gain Jobs (`/docs#jobs`): cadence and guarantee sentences, command jobs and their trust model, secrets, caps and auto-pause, catch-up after sleep, notify levels, `schedule_task repeat`, macOS Files & Folders and SSH under launchd. The FAQ moves to `11-faq.md`. `docs-drift` rule K15 checks the `repeat` values, the job parameters and the guarantee sentences against the code.
- New learning `docs/solutions/logic-errors/sleep-gap-is-not-a-dead-daemon.md`.
- `docs-drift` finds the docs pages by their frontmatter `id`, not their number, and K13 reads the known delivery codes from core `DELIVERY_CODES` (the type of `DeliveryError`), failing when the list is empty.
- **Notifications page.** The site docs gain Notifications (`/docs#notifications`): events, quiet hours, the daily summary and the `"event": "test"` message; one section per channel kind in the card's order, whose steps, fields, presets and error sentences `pnpm gen:docs` writes from the kind descriptors (`<!-- embed:channel-<kind> -->`), so the page and the card cannot drift; the webhook body and a Node and a Python signature check; the `tidegap channels` reference with the real `--help` output; and the security rules (the secrets file, the URL policy, public ntfy topics, the Command and Shortcuts rules and the launchd `PATH`). Telegram, Receipts, Config and FAQ move one place down the sidebar; Config lists `channel-secrets.json` and `TIDEGAP_PUSHOVER_API_BASE`. `docs-drift` K13 checks the page against the registry, the delivery codes and the CLI.
- Solution notes for usage limits, readiness, Later presets, the Telegram channel, the docs generator, the EIA lag and process-kill tests (`docs/solutions/`), and a ClawHub scan-verdict note in the release workflow.

### Known issues

- `tidegap ui` reads the env file at start; a key removed from the file stays in that process until the UI restarts (the tick daemon re-reads every tick).
- The pop-up of the browser extension does not redraw its status line when its token is revoked while open; the badge updates on the next poll.

## [0.19.0] — 2026-10-17

### Added

- **Tidegap logo.** Vector lockups, mark and icon tile under `assets/brand/`, generated by `scripts/build-brand.mjs` from the wave geometry and an outlined Poppins Medium wordmark (OFL, vendored). The logo now appears in the README, the package READMEs, the site header, favicon and app icons, the `tidegap ui` header, the social preview, README hero and Open Graph cards, and the MCP Registry `server.json` icons (from the next publish). Usage rules: `docs/brand.md`.
- **Native client foundation in `tidegap ui`.** `tidegap clients add | list | revoke` mints long-lived `tgc_` tokens for the browser extension and the Mac app; the registry `~/.tidegap/ui-clients.json` keeps only their SHA-256, and a revoke applies without a restart. The server accepts extension origins (`chrome-extension://`, `moz-extension://`, `safari-web-extension://`) on `/api/*` with a client token only; foreign origins still get 403 and no CORS header is sent. New routes: `GET /api/summary` (queue counts, unread, next run, the next clean grid window, tasks finished since a cursor) and `POST /api/tasks` (quick add; schedules, never dispatches). `tidegap ui` now defaults to port 47821 (a free port when it is taken, with a warning) and writes `~/.tidegap/ui.json` (pid and port, no token) while it runs. The page gains a "Connected apps" panel. Contract: `docs/spec/ui-client-api.md`. Icons for the clients render from the brand with `scripts/render-app-icons.mjs`.
- **Browser extension for Chrome, Edge and Firefox** (`apps/extension`). The toolbar badge shows the active task count or the time to the next clean grid window; the popup lists the active tasks and queues a new one; notifications say when a task finishes and when a clean window starts. It talks only to `tidegap ui` on 127.0.0.1 with a client token from `tidegap clients add`. Not in a store yet: load `dist/chrome` unpacked, or `dist/firefox` as a temporary add-on (see `apps/extension/README.md`).
- **Tidegap for Mac (`apps/macos`).** A menu bar app for `tidegap ui`: the label shows the active task count or the next clean window, the menu lists up to 10 active tasks with quick add, macOS notifications announce finished tasks and clean windows, and a window shows the full page. It connects to a running `tidegap ui` through `~/.tidegap/ui.json`, or starts one and stops it on quit, and mints its own client token through `tidegap clients add`. Ad-hoc signed; `apps/macos/scripts/install.sh` builds and installs it to `~/Applications`. `.github/workflows/macos.yml` runs the Kit tests and the Release build and uploads the zipped app. `check:versions` now also checks the app's `MARKETING_VERSION`.
- **Safari extension inside Tidegap for Mac.** The extension gains a `safari` build target (no notifications permission; the Mac app sends the notifications), and `Tidegap.app` embeds it as "Tidegap Safari Extension". `apps/macos/scripts/build.sh` builds and syncs it, so `macos.yml` now sets up Node. Ad-hoc signed: Safari lists it only while Develop > "Allow unsigned extensions" is on (see `apps/macos/README.md`).
- **ClawHub pointer release `@vitalini/ebb` 0.17.1** (`compat/clawhub/ebb`). It keeps the plugin id `ebb`, registers no tools, accepts the existing `plugins.entries.ebb` block, and logs one warning per gateway start: install `clawhub:@vitalini/tidegap` and move the config block to `plugins.entries.tidegap`. Its description points the old ClawHub listing at the new plugin.

### Removed

- **The 0.18 compatibility names (breaking).** As the 0.18 notes announced:
  - the `ebb` bin of `@tidegap/cli` and the `ebb-mcp` bin of `@tidegap/mcp`;
  - every `EBB_*` environment variable in the CLI, the MCP server and the Python package, and every `EBB_*` key in `~/.tidegap/config` (TypeScript and Python cores);
  - the `~/.ebb-ai` → `~/.tidegap` move and the `~/.ebb-ai` back-link;
  - the `~/.config/ebb/env` secrets-file fallback, and the copy `tidegap install` made of it;
  - from `@tidegap/core`: `withTidegapKeys`, `LEGACY_KEY_PREFIX`, `LEGACY_HOME_DIR`, the `HomeFs` type, the `EBB_*` fields of `CarbonBudgetEnv`, and the `fs` and `platform` options of `resolveTidegapHome`; from `tidegap` (Python): `LEGACY_HOME_DIR`, `with_tidegap_keys` and the `fs` argument of `resolve_tidegap_home`; the `binAliasDeprecation` exports of the CLI and MCP entry modules; from the CLI `commands/env-file` module: `legacyEnvFilePath`, `resolveEnvFilePath`, the second argument of `ensureEnvFile` and `EnsureEnvFileResult.copiedFrom`.

  tidegap.com still reads its `EBB_*` Vercel variables until they are renamed.

  **Upgrading from 0.17: upgrade through 0.18 once before 0.19, or move `~/.ebb-ai` to `~/.tidegap` by hand.** 0.19 does not move the old data directory, so a 0.17 install that skips 0.18 starts with an empty ledger, and once 0.19 has written to `~/.tidegap` the 0.18 move no longer runs. If that happened: stop tidegap (unload the daemon, quit MCP hosts), move `~/.tidegap` aside, then rename `~/.ebb-ai` to `~/.tidegap`. Then rename every `EBB_*` name to `TIDEGAP_*` in your shell, your MCP host config, `~/.tidegap/config` and the secrets file `~/.config/tidegap/env`; move a left-over `~/.config/ebb/env` to `~/.config/tidegap/env`; run `tidegap` and `tidegap-mcp`.

### Changed

- **A left-over 0.17 name prints a "no longer read" line and is never used.** The CLI and the MCP server print one stderr line per process naming every `EBB_*` variable (set while its `TIDEGAP_*` twin is not) and every `EBB_*` key in `~/.tidegap/config`, with the new name; the Python package prints one line per name. A `~/.ebb-ai` that still holds data (a real directory, or a link to a directory other than `~/.tidegap`) and a `~/.config/ebb/env` whose keys `~/.config/tidegap/env` lacks each get one line too. stdout stays clean for the MCP protocol.
- **The homepage first screen is the tagline and one "Copy the prompt for your agent" button.** The description, claims note, live grid banner and install options moved one scroll below; "Other ways to install" jumps to the full install section.
- **Releases publish from GitHub Actions (`release.yml`) by OIDC trusted publishing, with npm provenance; no long-lived registry tokens.**

### Fixed

- **A task moved to a day beyond the forecast is planned once the forecast reaches it, also when its time of day was the day's start.** The fallback time landed exactly on the day's start, which reads as an exact-time pin, so the re-plan sweep skipped the row and it ran at the day's start with no carbon window. The fallback now moves one minute into the day. Rows already moved this way by 0.17 or 0.18 keep their day-start time, because they cannot be told apart from an exact-time pin.
- **`tidegap tick --daemon` follows the env file on every tick.** It read `~/.config/tidegap/env` once at start, so after Settings → Integrations → Remove token it kept sending with the old Telegram token, and a changed provider key waited for a restart. Each tick now re-reads the file: a key the file set is replaced when the file changes it and removed when the file drops it; a key from the real environment still wins. Which keys came from the file is passed to child processes in `TIDEGAP_ENV_FILE_KEYS` (names only), so the page's dispatcher behaves the same.
- **Claude Code receipts name the model whose tokens they bill.** The receipt took the model with the most output tokens from `modelUsage` but the token counts from the top-level `usage`, so a run with a Haiku subagent could bill one model's tokens at another's energy rate. The model and its tokens now both come from that `modelUsage` entry; without `modelUsage`, the top-level usage and the requested model.
- **Grid feeds floor "now" to the UTC hour.** The mock, UK, EIA and ENTSO-E feeds floored it in local time, which starts the forecast an hour early in a DST fall-back hour and off the UTC hour (:30 or :45) in time zones with a fractional offset.

### Security

- **Release tools are pinned.** The ClawHub CLI installs from a committed lockfile (`.github/release-tools/clawhub`) with `npm ci --ignore-scripts`, and `mcp-publisher` runs only after its SHA-256 matches the value in `scripts/install-mcp-publisher.sh`. Every action in `release.yml` and `mcp-registry.yml` is pinned to a commit SHA. Still resolved at run time in jobs that hold an OIDC publish token: npm's own `npm@11.19.1` install in the npm job, the Node 24 patch release, and the container image of the PyPI publish action.
- **The ENTSO-E parser runs in linear time on hostile input.** `parseEntsoeXml` (TS) and `parse_entsoe_xml` (Python) cut `<text>`, `<TimeSeries>` and `<Period>` blocks with a plain scan instead of lazy regexes, so unclosed tags in the feed text no longer cost quadratic time. Results on valid documents are unchanged.
- **Lint and build tooling dependencies updated** by pnpm overrides: `brace-expansion` 1.1.21, `js-yaml` 4.3.2, `source-map-js` 1.2.2. None of them ships in a published package.
- ClawHub release tool: pin undici 7.29.1 (15 Dependabot alerts in the release job's lockfile).

## [0.18.0] — 2026-10-16

Ebb AI is now **Tidegap**. "Ebb" conflicts with an existing software
trademark, so every public name changes: packages, commands, paths,
environment variables, the plugin and MCP identities, and the site. A 0.17
install keeps its queue, receipts, signing key and daemon, and the old names
keep working for this release.

### Changed

- **Renamed to Tidegap.** npm `@ebb-ai/{core,cli,mcp}` → `@tidegap/{core,cli,mcp}`;
  PyPI `ebb-ai` / `import ebb_ai` → `tidegap` / `import tidegap`; OpenClaw
  `@vitalini/ebb` (plugin id `ebb`) → `@vitalini/tidegap` (plugin id
  `tidegap`); commands `ebb` → `tidegap` and `ebb-mcp` → `tidegap-mcp`;
  Claude Code marketplace and plugin `ebb-ai` → `tidegap`, commands
  `/ebb-ai:*` → `/tidegap:*`; MCP host config key `ebb-ai` → `tidegap` (tools
  `mcp__tidegap__*`); MCP Registry `io.github.Vitalini/ebb-ai` →
  `io.github.tidegap/tidegap`, `serverInfo.name` `tidegap`; repository
  `github.com/tidegap/tidegap`; site `https://www.tidegap.com`.
- **Data directory `~/.tidegap`.** The first 0.18 process moves `~/.ebb-ai`
  there and leaves `~/.ebb-ai` as a link, so a 0.17 process still reads the
  same ledger. It never deletes anything; when the move or the link fails it
  keeps using `~/.ebb-ai` and prints one line. A `~/.ebb-ai` that is already
  your own link to another directory is followed, not moved. On Windows the
  back-link is a junction. Both cores apply the same rules.
- **Environment variables and config keys `TIDEGAP_*`** (`TIDEGAP_EIA_API_KEY`,
  `TIDEGAP_DB_PATH`, `TIDEGAP_CARBON_BUDGET_G`, `TIDEGAP_QUOTA_RESET_<LABEL>`,
  `TIDEGAP_NOTIFY` and the rest).
- **Secrets file `~/.config/tidegap/env`.** `tidegap install` copies a 0.17
  `~/.config/ebb/env` there (0600) and leaves the old file in place.
- **Daemon** `com.tidegap.tick` / `tidegap-tick.{service,timer}` / schtasks
  `tidegap-tick`, log `~/.tidegap/logs/tick.log`, wake helper
  `~/.tidegap/laptop-wake.sh`. `tidegap install` creates the log directory
  before it writes the unit.
- Images re-rendered from the same forecast with the Tidegap wordmark.

### Added

- `paths` module in `@tidegap/core` (`resolveTidegapHome`, `tidegapPath`) and
  `tidegap.paths` in Python: one home resolver for every file under the data
  directory.
- `withTidegapKeys`, `KEY_PREFIX` and `LEGACY_KEY_PREFIX` in `@tidegap/core`;
  `CarbonBudgetEnv` gains `TIDEGAP_CARBON_BUDGET_G` and
  `TIDEGAP_CARBON_BUDGET_WINDOW`.
- `@tidegap/mcp` exports `main`.
- Shims under the old names, version 0.17.1 (`compat/`): `@ebb-ai/core`
  re-exports `@tidegap/core`; `@ebb-ai/cli` keeps the `ebb` bin and the
  `dist/index.js` path 0.17 daemon units pin; `@ebb-ai/mcp` keeps
  `npx -y @ebb-ai/mcp` working; PyPI `ebb-ai` installs `tidegap` and keeps
  `import ebb_ai` working. Each prints one deprecation line.
- `tidegap install` detects a 0.17 unit and prints the commands that unload
  and remove it. Run through the `@ebb-ai/cli` shim, it warns that the unit
  would point inside `@ebb-ai/cli` and asks for `@tidegap/cli`.
- `TIDEGAP_NO_NOTIFY=1` turns off the OS notification `tidegap tick` posts
  per finished task; the OpenClaw plugin's counterpart is the config field
  `disableOsNotifications`.

### Deprecated

Removed in 0.19:

- The `ebb` and `ebb-mcp` bins (each prints one deprecation line on stderr).
- `EBB_*` environment variables and config-file keys: read when the
  `TIDEGAP_*` name is unset, with one stderr line per process naming them.
- The `~/.ebb-ai` back-link and the `~/.config/ebb/env` fallback.
- The `EBB_*` fields of `CarbonBudgetEnv`.

### Fixed

- Test runs no longer post real desktop notifications: under a test runner
  the default notifier spawns nothing, and the tick suite fails if any child
  process is spawned.

### Upgrade notes

- Data in `~/.ebb-ai`: nothing to do; it moves on first run.
- `EBB_*` in your shell, MCP host config or Vercel: rename to `TIDEGAP_*`
  before 0.19.
- CLI and daemon: `npm i -g @tidegap/cli` (run `npm uninstall -g @ebb-ai/cli`
  first if npm reports `EEXIST`), `tidegap install`, run the unload commands
  it prints, then `npm uninstall -g @ebb-ai/cli`. Uninstalling the old
  package before the old unit is unloaded makes every old tick fail.
- MCP host config: `npx -y @tidegap/mcp` under the key `tidegap`; prompts or
  allowlists naming `mcp__ebb-ai__*` must change to `mcp__tidegap__*`.
- Claude Code: `claude plugin uninstall ebb-ai`,
  `claude plugin marketplace remove ebb-ai`,
  `claude plugin marketplace add tidegap/tidegap`,
  `claude plugin install tidegap`.
- OpenClaw: `openclaw plugins install clawhub:@vitalini/tidegap`, move your
  config block from `plugins.entries.ebb` to `plugins.entries.tidegap`,
  remove the old plugin.
- Python: `pip install tidegap`, `import tidegap`.
- Links to `github.com/Vitalini/ebb-ai` and `www.ebb-ai.com` redirect.

## [0.17.0] — 2026-10-15

Deferred tasks become something you can see and steer: `ebb ui` is a local
task manager, every surface can cancel, reschedule, run now or reply, tasks
can repeat, and a deadline can be "before my weekly quota resets".

### Added

- **`ebb ui`, a local task manager.** `ebb ui` serves a page with three
  views and a detail drawer. **Agenda** (the default) lists pending tasks by
  day (Today, Tomorrow, weekday, Later) with the carbon band of each run
  hour and each day's cleanest hour; overdue tasks and unread failures sit in
  "Needs attention"; repeating series show their next projected runs.
  **Journal** lists finished tasks newest first with status, provider and
  kind filters and rows that expand to the result, receipt and gCO2e.
  **Timeline** is the forecast curve coloured by band with tasks at their
  scheduled hour. The drawer shows result, conversation with a reply box,
  receipt, origin with a copyable `claude --resume` line, chain and series,
  and the actions the task's state allows. Cancel (5 s Undo), reschedule,
  move to a day (drag a row onto a day header or "Run now", or the move-to
  list on touch and keyboard), run now, mark read or unread, stop series and
  Start dispatcher all write optimistically and are confirmed by the change
  stream. Keyboard: j/k, Enter, Esc, c, C, r, m, n, u, R, 1-3, /, ?. Light
  and dark, 400 px wide screens, reduced motion. The header shows when the
  dispatcher last ran, and a banner warns when no tick daemon is installed.
  No dependency, no build step, no remote resource. The server listens on
  127.0.0.1 only, refuses a foreign `Host` or `Origin` header, and requires a
  random per-run token on every API request; live updates come over
  server-sent events.
- **`ebb ui` write API.** `POST /api/tasks/:id/{cancel,reschedule,run-now,reply}`,
  `GET /api/series/:id`, and `POST /api/dispatcher/start`, which starts
  `ebb tick --daemon --interval 60` detached (log in
  `~/.ebb-ai/logs/ui-tick.log`) when no dispatcher runs; it returns 409 while
  the child it started is alive or while any ticker ticked recently. A
  refused action returns 409 with the rule; any other error returns 500 with a
  generic body. `/api/status` reports the dispatcher as `running`, `stale` or
  `never`. The server writes the ledger only; it never dispatches.
- **Task actions from any process.** Core gains `Scheduler.runNow` (marks a
  task due for the next tick, `intensitySource: "expedited"`, never
  batch-routed), `Scheduler.rescheduleTask` (a new deadline, an exact time,
  or a day given as two instants), `Scheduler.replyToTask` and
  `cancelTask(id, { series })`. Every write re-reads the row and writes with
  a status compare-and-set (`TaskStore.transitionIf`). `taskActions` and
  `displayTitle` compute allowed actions and titles once for every surface.
- **Repeating tasks.** `repeat: "none" | "daily" | "weekly" | "quota_reset"`
  on a provider-call task starts a series (`series_id` = the first task id).
  When an occurrence completes, fails, or is cancelled as a skip, core
  inserts exactly one next occurrence (`<series_id>~<n>`, insert-once) with
  the same prompt; `cancel` with `series: true` stops the series and cancels
  any pending occurrence. A next occurrence that fails at planning (no hour
  under its carbon budget) ends the series, and a "no adapter configured"
  failure does not roll (a retry that completes rolls it). A next occurrence,
  or a day target, is held at a fallback hour until the forecast covers its
  first 24 hours; the new `replanSweep` (run by `prepareTick`) then gives it a
  carbon window. MCP `schedule_task` takes `repeat`; `/ebb-ai:defer` takes
  `--repeat`.
- **Reply.** `reply_task` (MCP and OpenClaw), `ebb queue reply` and the
  `ebb ui` API create a child task that sends the parent's conversation plus
  the new text to the same provider and model. All four adapters (Anthropic,
  OpenAI, Gemini, Ollama) send prior turns on the sync path; Anthropic and
  OpenAI also on the batch path. The history is capped at 200,000
  characters; the oldest turns are dropped first.
- **`quota_reset` deadlines.** MCP `schedule_task` accepts
  `deadline_kind: "quota_reset"` and an optional `quota_provider`; `deadline`
  is then not needed. Configure the weekly reset per label in
  `~/.ebb-ai/config`:

  ```
  EBB_QUOTA_RESET_CLAUDE=mon 10:00 Europe/Berlin
  EBB_QUOTA_MARGIN_H_CLAUDE=2
  ```

  The zone is optional (system zone by default) and the margin defaults to
  2 hours. The deadline is the next reset minus the margin. If that reset
  passes before the task runs (machine asleep, daemon down), `ebb tick` and
  the OpenClaw dispatch loop re-resolve it to the following reset and
  reschedule the task through the normal window picker, writing only while
  the task is still queued or scheduled. A quota deadline is often days
  away, and any deadline more than 24 hours out lets an `anthropic` or
  `openai` task route through the provider Batch API, so its result can
  arrive up to the provider's 24-hour batch SLA after the chosen window.
- **Task titles, origin and read state.** Every task now stores a title (given
  at enqueue, else the first line of the prompt cut to 80 characters, with
  API-key-looking strings redacted), the host that enqueued it (`mcp`,
  `openclaw`, `cli`) and its working directory, a parent task id, and a
  `read_at` marker. A finished task counts as unread until a surface shows
  its result. Prior conversation turns are stored in `body_json.messages`
  and are redacted with the prompt.
- **Desktop notifications from `ebb tick`.** One notification per task that
  completed or failed, with the title, a redacted preview or the error, the
  grams and `ebb queue show <id>`. Off with `--no-notify` or `EBB_NOTIFY=0`
  in `~/.ebb-ai/config`.
- **Claude Code SessionStart hook.** The plugin prints one line at session
  start when finished tasks are unread (`ebb queue list --unread --hook`);
  silent when nothing is unread or the CLI is not installed.
- **Return to the session.** `/ebb-ai:defer` passes `${CLAUDE_SESSION_ID}` as
  `origin_session_id`; `ebb queue show`, `check_queue_status` and the
  `ebb ui` drawer show `cd <cwd> && claude --resume <id>`.
- **New `ebb queue` commands.** `ebb queue cancel | reschedule | run-now |
  reply`, `ebb queue list --series <id>`, `ebb queue show <id>` (title,
  origin, deadline with the quota label, prompt, history, result, receipt
  and routing; `--raw` adds the vendor payload, `--json` prints the record
  and its history, `--no-mark-read` leaves the read marker alone) and
  `ebb queue unread <id>` (clears the read marker again). `ebb queue list`
  gains title, deadline and kind columns, `--unread`,
  `--kind <absolute|quota_reset>`, `--json`, and a `last tick` line.
- **`last_tick_at`.** `ebb tick` and the OpenClaw dispatch loop record when
  they last ran (ledger `meta` table); `ebb queue list` and MCP
  `check_queue_status` show it.
- **Repo and site images.** `pnpm gen:images` renders the GitHub social
  preview, the README hero and the site Open Graph card from one real GB
  forecast (`docs/examples/2026-09-30-GB-tick/`); `pnpm gen:images:check`
  guards drift in `pnpm preflight` and CI.
- `scripts/ui-seed.mjs` writes a throwaway ledger with a realistic mix of
  tasks for trying the page (`--serve` runs `ebb ui` on it with the mock
  forecast and provider secrets removed from the environment). `--db` takes
  only a new file outside `~/.ebb-ai`, so a seed never lands in a real ledger.

### Changed

- **Brand name.** The display name is "Ebb AI": the README, the site, and
  the core-py and Claude Code plugin README headings. Package names,
  commands and URLs keep `ebb-ai`.
- **Tool counts.** The MCP server exposes 10 tools and OpenClaw 11
  (`reply_task` is new); the READMEs and the site say so.
- **README.** It opens with the rendered hero image and describes `ebb ui`
  and the task actions.
- **`check_queue_status`** (MCP and OpenClaw) shows the title, origin,
  deadline kind and stored prompt of a task, and viewing a completed or
  failed task marks it read. The list view shows titles and quota markers.
  The detail view also shows series, repeat, session, resume command,
  parent and children.
- **`cancel_task`** on a repeating task skips that occurrence and queues the
  next one; pass `series: true` to end the series.
- **`update_deadline`** with an explicit deadline turns a `quota_reset` task
  into an `absolute` one.
- **Ledger schema.** New nullable columns `title`, `origin_host`,
  `origin_cwd`, `read_at`, `parent_task_id`, `deadline_kind`,
  `quota_provider`, `series_id`, `repeat`, `origin_session_id` and
  `not_before`, indexes on `parent_task_id` and `series_id`, and a `meta`
  table. They are added on first open by the TS and Python cores. Tasks that
  finished before the upgrade are marked read once, so the inbox starts
  empty.
- Task text that the CLI prints (titles, prompts, results, errors) is
  stripped of terminal control characters.
- The OS notification command builder moved from the OpenClaw plugin to
  `@ebb-ai/core` (`osNotifyCommand`).
- The site's Open Graph and Twitter card is `/og-image.png`; the stale v0.5
  `og.png` is removed, and `/about` now carries the card too.

### Fixed

- **A cancel is no longer overwritten by a ticker.** Every dispatcher
  terminal write (completed, failed, submitted, the batch poll) is
  conditional on the row still being `running`, so a cancel from `ebb ui`,
  the CLI or an MCP host that lands during dispatch stands.
- **Notification text no longer reaches script source.** The OpenClaw `os`
  delivery embedded the escaped text in an AppleScript string. macOS and
  Linux now pass it as argv after `--`, Windows reads it from environment
  variables (OpenClaw: from inert base64 literals).

### Upgrade notes

- The tick daemon runs the globally installed `@ebb-ai/cli`. After upgrading,
  reinstall it (`npm install -g @ebb-ai/cli`), or the quota-reset sweep and
  `last_tick_at` do not run.
- The Python core migrates and stores the new columns but does not act on
  them: its ticker sends no reply history, rolls no series, ignores
  `not_before` and does not run the quota-reset sweep. Run `ebb tick` or the
  OpenClaw loop on a ledger with reply children, repeating tasks or
  `quota_reset` deadlines.
- `repeat` defaults to `none` for every task, `deadline_kind: "quota_reset"`
  included: a quota task runs once unless `repeat` (or `--repeat weekly`) is
  given.

## [0.16.1] — 2026-10-15

### Docs

- **Ten-second README head.** The README opens with what ebb-ai does,
  install lines for npm, PyPI, the Claude Code plugin and any MCP host,
  and TS and Python snippets that pass a pinned `rng` (an `rng` that
  returns 0 gives the strict minimum; without it the pick is random
  inside the cleanest band of near-equal hours). The body lists all nine
  MCP tools and uses the published `pip install`.
- **npm and PyPI package heads.** `@ebb-ai/cli`, `@ebb-ai/mcp` and
  `ebb-ai` (PyPI) READMEs open with commands that work from a published
  install; monorepo build steps move to "Develop". The PyPI README no
  longer says "pre-PyPI" and has no relative links. Package descriptions
  match the new heads.

### Fixed

- **Labelled cost claim.** The Claude Code plugin manifest, marketplace
  entry, skill and the `schedule_task` tool description say "50% of sync
  list price (projected)" instead of an unlabelled "50% cheaper"
  (`docs/claims.md` row 4).
- **Unbacked claims removed.** The `schedule_task` tool description no
  longer claims "faster sync calls", and the plugin skill no longer says
  grids vary "30–60%" or that a 4-hour delay "cuts its footprint in
  half"; it cites the one GB run instead (`docs/claims.md` row 31). The
  README plugin section lists the real eight slash commands.
- **Site hero.** The h1 reads "Run your agent's non-urgent LLM tasks at
  the cleanest grid hour." and the hero no longer claims "faster".

### Added

- **MCP Registry metadata.** `@ebb-ai/mcp` carries
  `"mcpName": "io.github.Vitalini/ebb-ai"`, and
  `packages/mcp-server/server.json` describes the server for the MCP
  Registry. `scripts/check-versions.mjs` checks both of its version
  fields.
- **Cross-language window-selection fixture.**
  `packages/core-ts/test/fixtures/select-window-vectors.json` drives
  `selectWindow` (TS) and `select_window` (Python) with a pinned `rng`,
  so the two selection policies cannot drift apart unnoticed.

## [0.16.0] — 2026-09-30

### Release

- **npm goes from 0.13.0 straight to 0.16.0.** 0.14.0, 0.14.1, 0.15.0 and
  0.15.1 shipped to PyPI and as git tags only, never to npm; npm users
  upgrading from 0.13.0 get every change in
  [0.14.0](#0140--2026-07-24), [0.14.1](#0141--2026-07-25),
  [0.15.0](#0150--2026-07-25) and [0.15.1](#0151--2026-07-25) as well as
  this section.

### Changed

- **Model catalogue refreshed for September 2026.** Added the current
  Claude (`claude-fable-5-1`, `claude-fable-5`, `claude-opus-5-5`,
  `claude-opus-5`, `claude-sonnet-5`), GPT-6 (`gpt-6-astra`, `gpt-6-sol`,
  `gpt-6-luna`) and Gemini 3 (`gemini-3-1-pro`, `gemini-3-8-flash`,
  `gemini-3-5-flash-lite`) rows to `energy.json`/`prices.json`, and marked
  every retired or deprecated id (`claude-opus-4-1`, `claude-opus-3-5`,
  `claude-opus-3`, `claude-sonnet-3-7`, `claude-sonnet-3-5`,
  `claude-sonnet-3`, `claude-haiku-3-5`, `claude-haiku-3`,
  `gemini-2-0-flash`, `gemini-2-0-pro`, `gemini-1-5-pro`,
  `gemini-1-5-flash`, `o1-mini`, `gpt-4`, `gpt-4-turbo`, `o3-mini`) with a
  `status` flag instead of leaving it silently current. Family
  representatives now point at current models (`claude-opus` ->
  `claude-opus-5`, `claude-sonnet` -> `claude-sonnet-5`, `gpt-6` ->
  `gpt-6-sol`, `gemini-pro` -> `gemini-3-1-pro`, `gemini-flash` ->
  `gemini-3-8-flash`), and new `gpt-4-1`/`gpt-5` families are added.
- **`DEFAULT_MODEL_BY_PROVIDER`** is exported from `@ebb-ai/core`, giving
  each provider its own current default (`anthropic: claude-sonnet-5`,
  `openai: gpt-6-sol`, `gemini: gemini-3.8-flash`, `ollama: llama3.1`);
  the MCP server and the OpenClaw plugin both resolve a missing `model`
  from it instead of a single shared default.
- **Anthropic adapters (TS and Python) default `max_tokens` to 16000**
  (was 1024) so current Claude models are not truncated at the old
  ceiling.
- **CI's build-test matrix adds Node 24** alongside 20 and 22.

### Fixed

- **`ebb tick` receipts now use the region's grid feed.** The CLI built its
  `Scheduler` without a feed, so every receipt's dispatch-time intensity
  came from the synthetic mock curve (`grid_source=mock`) even for GB,
  which has a live keyless feed. It now uses `buildDefaultGridFeed()`,
  like the MCP server; the mock remains the fallback when a feed fails.
- **Corrected an inaccurate privacy claim in 0.15.1's own documentation.**
  0.15.1 stated that `chat` delivery "stays inside OpenClaw". That is
  wrong on a Telegram-backed gateway: `chat` and `telegram` take the
  *same* Telegram Bot-API path in `delivery.ts`, so on such a gateway a
  "chat" result does leave for a third party. ClawHub's review caught the
  contradiction (`E1`). The `set_delivery` tool description and the plugin
  README now say so plainly, and both name **`queue`** — not `chat` — as
  the only mode that transmits nothing. Documentation-only; delivery
  behaviour is unchanged.
- **`claude-opus-4-6` / `claude-opus-4-7` pricing corrected** from
  15/75 to 5/25 per million tokens, matching the current price list.
- **The Gemini default no longer points at a shut-down model.**
  `gemini-2-0-flash` was retired 2026-06-01; the MCP server and OpenClaw
  plugin now default keyless Gemini dispatch to `gemini-3-8-flash`.
- **A task no longer defaults to a foreign vendor's model id.** The MCP
  server and OpenClaw plugin previously fell back to one shared default
  regardless of the requested provider; each provider now resolves its
  own entry from `DEFAULT_MODEL_BY_PROVIDER`.
- **`temperature` is no longer sent to models that reject sampling
  parameters** (Opus 4.7/4.8/5/5.5, Sonnet 5, Fable, Mythos), which
  previously made the request fail.
- **A `stop_reason: "refusal"` response now raises `ProviderRefusalError`**
  with the `stop_details.category`, instead of being returned as if it
  were a normal (empty or partial) answer.
- **Batch results keep `stop_reason`.** A Batch API answer cut off by
  `max_tokens` was stored without its `stop_reason`, so the truncation was
  invisible in the result. The TS and Python schedulers now carry
  `stop_reason` through to the stored batch result (aad933f).

### Security

- **`@modelcontextprotocol/sdk` bumped to `^1.30.1`**, plus root
  `pnpm.overrides` for the patched `fast-uri`, `hono`, `qs`, `sharp` and
  `nanoid` ranges, closing the advisories reachable from the monorepo
  other than `next` (tracked separately).
- **`next` 16.2.11 → 16.3.6 in `apps/web`, closing two critical
  unauthenticated-RCE advisories:** `GHSA-p293-qw3h-jr36` and
  `GHSA-2xp9-vwfh-vxw4` (the second via the Image Optimization API when
  AVIF files are used), both fixed upstream in `next@16.3.3`.
  `eslint-config-next` bumped to match. `pnpm audit --prod` no longer
  reports either advisory.

## [0.15.1] — 2026-07-25

**Theme:** "Clean supply chain, loud privacy boundary." Housekeeping
driven by the ClawHub security review of 0.15.0 — no feature changes.

> **Operator note:** run `openclaw plugins update @vitalini/ebb` to pull
> 0.15.1.

### Security

- **Dependency hygiene, waves A–D.** `pnpm audit --prod` went **27
  vulnerabilities (9 high) → 0**; the full audit went **39 → 1**
  (dev-only). Highlights: `vitest` 2 → 4, clearing a *critical* advisory
  (Vitest UI server arbitrary file read) and pulling `vite` 5 → 8;
  `next` 15 → 16, clearing three high advisories (App-Router DoS, SSRF in
  Server Actions, SSRF in rewrites); `sharp`, `postcss`, `hono`,
  `form-data`, `fast-uri`, `js-yaml` to patched versions; `esbuild`
  0.28.1. This clears ClawScan's `SC4` — the one finding in its review of
  0.15.0 marked *unexpected*.
  - The single remaining advisory is `brace-expansion@1.1.16`, reachable
    only through ESLint's `minimatch@3.x`. It is dev-only, absent from
    `--prod`, and unfixable from here: the patch exists only in 5.x, whose
    changed export breaks `minimatch` 3. It needs ESLint to move off
    `minimatch` 3.x.
  - Next 16 renamed the middleware convention: `apps/web/src/middleware.ts`
    → `proxy.ts` exporting `proxy`. The nonce-based CSP is byte-identical
    and was re-verified live — fresh nonce per request, matching every
    emitted `<script>` — as was the 300 s grid-feed cache.

### Changed

- **The delivery privacy boundary is now stated where it is acted on.**
  ClawScan's `SQP-2`/`E1` observed that webhook and Telegram delivery move
  full task content outside OpenClaw without the docs foregrounding it.
  The `set_delivery` tool description (shared surface, so both the MCP
  server and the OpenClaw plugin inherit it) now says plainly that `chat`
  and `queue` keep the result inside OpenClaw while `webhook` POSTs the
  full result to an unrestricted URL, `telegram` sends it to a third
  party, and `file` writes it anywhere on the host — and instructs the
  agent never to choose one of those three on the user's behalf. The
  plugin README leads its delivery section with the same table. Parameter
  names and shapes are unchanged; the divergence-canary snapshot was
  updated deliberately.

## [0.15.0] — 2026-07-25

**Theme:** "No ambient state." The library stops reading the environment;
the hosts inject configuration.

> **Operator note:** the OpenClaw plugin does not auto-update. Run
> `openclaw plugins update @vitalini/ebb` to pull 0.15.0. **Plugin users:**
> credentials move from environment variables to plugin config under
> `plugins.entries.ebb.config`. Migration is lossless — every credential
> field accepts OpenClaw's `${ENV_VAR}` shorthand, e.g.
> `"anthropicApiKey": "${ANTHROPIC_API_KEY}"`, so the gateway reads the
> variable you already export. The `ebb` CLI and `@ebb-ai/mcp` server are
> unaffected: they still read the same environment variables directly.

### Changed

- **`@ebb-ai/core` is environment-pure — it reads no environment variables.**
  0.14.1 narrowed the reads to named keys; that was not enough. ClawScan's
  `suspicious.env_credential_access` rule fires on *any* ambient-environment
  read inside a bundle that also makes network calls — the remaining finding
  was `EBB_CARBON_BUDGET_G`, a non-secret numeric threshold. The only way to
  clear it is to have zero such reads in the published bundle, so the reads are
  gone rather than narrowed. Independently it is the right shape: a library
  that reaches into ambient state is untestable and surprising to callers.

  - `grid.ts`: `electricityMapsFeed` / `eiaFeed` / `entsoeFeed` / `wattTimeFeed`
    take their credentials only as arguments. New `GridFeedCredentials` shape;
    `buildDefaultGridFeed(credentials)` threads it to each leaf feed.
    `buildDefaultGridFeed()` with no argument behaves exactly as before with no
    variables exported: free UK feed for GB, deterministic mock elsewhere.
  - `providers/{anthropic,openai,gemini,ollama}.ts`: `apiKey` / `host` come only
    from the constructor. The `GEMINI_API_KEY`-then-`GOOGLE_API_KEY` precedence
    moved to the hosts, unchanged.
  - `budget.ts`: `loadCarbonBudgetConfig` still reads the `~/.ebb-ai/config`
    FILE (filesystem I/O against a path the project owns, not ambient state)
    but takes its overrides solely from `opts.env`.

- **The OpenClaw plugin (`@vitalini/ebb`) reads no environment variables at
  all.** Its bundle now contains **zero** environment accesses. Everything it
  used to take from the environment is an OpenClaw plugin-config field under
  `plugins.entries.ebb.config`, declared in `openclaw.plugin.json`'s
  `configSchema` with a description naming the variable it replaces:
  `electricityMapsApiKey`, `eiaApiKey`, `entsoeSecurityToken`,
  `wattTimeUsername`, `wattTimePassword`, `anthropicApiKey`, `openaiApiKey`,
  `geminiApiKey`, `googleApiKey`, `ollamaHost`, `ollamaModels`,
  `carbonBudgetG`, `carbonBudgetWindow`, `deliveryStorePath`,
  `disableStartupDispatch` (`defaultRegion` and `dbPath` already existed).

  **Migration is lossless.** The nine credential fields are declared in the
  manifest's `configContracts.secretInputs.paths`, which is what makes OpenClaw
  resolve its `"${ENV_VAR}"` / `"$ENV_VAR"` SecretRef shorthand for them and
  write the plaintext back into the config the plugin receives. Users who
  already export `ANTHROPIC_API_KEY` keep exporting it and write
  `"anthropicApiKey": "${ANTHROPIC_API_KEY}"` — the **gateway** performs the
  environment read, never the plugin. `uiHints` marks the same fields sensitive
  so the gateway UI masks them.

- **No user-visible change for the `ebb` CLI or the `@ebb-ai/mcp` server.** They
  are hosts: each reads the same variables it always did, at its own entry
  point, through a small local `readEnvCredentials()` helper
  (`packages/cli/src/env.ts`, `packages/mcp-server/src/env.ts`), and injects
  them into core. The web dashboard does the same for the grid feeds.

- **Python (`core-py`) is deliberately unchanged and stays environment-aware.**
  It is never bundled into a third-party plugin — it is used directly as its own
  host — so its `os.environ` fallbacks remain for ergonomics. The asymmetry is
  documented in `packages/core-py/README.md` and in `core-ts/src/index.ts`.

### Docs

- Every environment-variable table now states that the variables configure the
  **CLI and MCP server** (and the dashboard), and names the **plugin-config
  field** that replaces each one for the OpenClaw plugin: root `README.md`,
  `packages/cli/README.md`, `packages/mcp-server/README.md`,
  `packages/core-py/README.md`, `packages/openclaw-plugin/README.md` (with a
  full migration table), the web docs env table, `apps/web/.env.example`, and
  `apps/web/public/llms.txt`.

## [0.14.1] — 2026-07-25

**Theme:** "Narrow reads." A security-hygiene patch: no feature changes,
no wire changes.

> **Operator note:** the OpenClaw plugin does not auto-update. Run
> `openclaw plugins update @vitalini/ebb` to pull 0.14.1.

### Changed

- **Environment variables are read by name, never by binding all of
  `process.env`.** ClawHub's ClawScan flagged the carbon-budget loader's
  `opts.env ?? process.env` as `suspicious.env_credential_access`
  (Critical) in 0.14.0. The finding was structurally fair even though the
  values involved (a gram threshold and a window name) never leave the
  process: holding the whole environment in a scope that also makes
  network calls is indistinguishable, to a static auditor, from
  credential harvesting. Fixed at the source rather than explained away —
  `core-ts/budget.ts` and its `core-py/budget.py` mirror now read only
  the two `EBB_CARBON_BUDGET_*` keys; the OpenClaw plugin's dispatch
  layer declares a closed `ProviderEnv` shape populated by six named
  reads (replacing five `= process.env` parameter defaults); the startup
  bootstrap reads only `EBB_DISABLE_STARTUP_DISPATCH`. The published
  bundle now contains zero whole-environment captures — every access is a
  literal, individually justifiable variable.

  What this deliberately does *not* change: ebb still reads the provider
  and grid-feed credentials it is given (`ANTHROPIC_API_KEY`,
  `EBB_ELECTRICITY_MAPS_API_KEY`, `WATTTIME_PASSWORD`, …) and sends each
  to the API that issued it. That is the product's function, it is
  documented on every surface, and it is disclosed to the scanner rather
  than disguised.

## [0.14.0] — 2026-07-24

**Theme:** "The router and the fifth feed." Cross-provider LLM routing
with signed routing provenance, the WattTime marginal-emissions feed
(5th real feed) plus Gemini/Ollama adapters and full Python feed parity,
aggregate carbon-budget alerts, OS-notification and PDF delivery modes,
and an enforced nonce-based CSP for ebb-ai.com.

> **Operator note:** the OpenClaw plugin does not auto-update. Run
> `openclaw plugins update @vitalini/ebb` to pull 0.14.0.

### Added

- **PDF delivery format** (`file_format: "pdf"`, OpenClaw plugin, roadmap
  item 8). The `file` delivery mode can now render the existing HTML report
  template to a PDF at the same `file_path` semantics as the other formats,
  via **puppeteer's** headless Chrome. puppeteer is an *optional*,
  lazily-imported dependency — it is neither bundled nor a hard dependency
  (esbuild marks it external, mirroring `better-sqlite3`); the import uses a
  non-literal specifier so neither `tsc` nor esbuild pulls in Chrome. When a
  `pdf` delivery runs on a gateway without puppeteer installed, the delivery
  records a clear, actionable failure (`cd ~/.openclaw/extensions/ebb &&
  npm install puppeteer`, then restart) through the existing outcome
  machinery — it never throws, and the report stays in the queue. Added
  `pdf` to the shared `reportFormats` tool-surface enum; the divergence-
  canary snapshot is updated deliberately.

- **Nonce-based CSP for ebb-ai.com** (roadmap item 9). A Next.js
  middleware issues a fresh per-request nonce and an ENFORCED
  `Content-Security-Policy` — `script-src 'self' 'nonce-…'
  'strict-dynamic'` with **no** `unsafe-inline` for scripts (styles keep
  `unsafe-inline`: Next hydration / recharts / Tailwind inline styles,
  documented). JSON-LD carries the nonce; baseline headers unchanged.
  Cost accepted: six routes flip static→dynamic, upstream feed load
  still capped by the 300 s fetch-layer cache.
- **OS-notification delivery mode** (`deliver: ["os"]`, OpenClaw plugin,
  roadmap item 7). A native desktop notification on the gateway host when
  a deferred task completes. Dependency-free, per-platform spawn: macOS →
  `osascript`, Linux → `notify-send`, Windows → a PowerShell toast. An
  unsupported platform or a missing binary records an honest delivery
  failure through the existing outcome machinery (surfaced via
  `check_queue_status`) — it never throws into the scheduler. The
  notification body carries the task id, a truncated result preview
  (API-key/token-looking strings scrubbed), and a carbon-receipt grams
  one-liner. Added to the shared `deliverModes` tool-surface enum; the
  divergence-canary snapshot is updated deliberately.

- **Carbon-budget alerts** (TS + PY, roadmap item 4). An *aggregate*
  carbon budget over the receipt ledger, distinct from the per-task
  `carbon_budget_g` hard cap: a threshold on actual (falling back to
  estimated) receipt grams across a rolling `daily`/`weekly`/`monthly`
  window. Configured via `~/.ebb-ai/config` (KEY=VALUE, reusing the
  established secrets-file format — `EBB_CARBON_BUDGET_G` +
  `EBB_CARBON_BUDGET_WINDOW`; same-named env vars override). The check
  runs inside `Scheduler.tick` after each receipt write (sync due-sweep
  + batch poll); crossing a threshold emits an alert exactly once per
  (window, threshold), guarded by a persisted `carbon_budget_alerts`
  DB marker (composite PRIMARY KEY → idempotent across restarts, safe
  against a multi-process double-fire). Core exposes an injectable
  `onCarbonAlert` hook (`{windowKind, windowStart, thresholdG, actualG,
  taskIdThatCrossed}`) and `getCarbonBudgetStatus()`. Surfaces: `ebb
  tick` logs the alert prominently; `ebb stats` shows a used/threshold/
  percent budget block; the OpenClaw plugin routes the alert through the
  existing delivery machinery (chat by default); MCP `check_queue_status`
  adds a `carbon_budget` status block. Purely local — no telemetry, no
  network. Receipts/signing untouched (an alert is derived state, never
  a signed artifact).

- **Cross-provider LLM routing** (TS + PY, roadmap item 1). Opt-in and
  honest: `schedule_task` / `recommend_window` gain optional
  `candidates` (`"provider:model"` list — routing activates only with
  ≥2; ebb never invents model equivalences) and `route_weights`
  (default carbon 0.6 / cost 0.3 / latency 0.1). At the already-chosen
  dispatch window each candidate is scored on carbon (SSOT per-model
  energy × window intensity — hosted candidates share the documented
  caller's-grid assumption; Ollama is genuinely local), cost (new SSOT
  `data/prices.json`, dated + vendor-cited list prices; batch discount
  applied when eligible; an unpriced model is rejected loudly, never
  guessed) and a static latency class. The full scored list + weights
  land in a signed `routing` receipt block (cross-language signature
  vector added); dispatch falls back to the next-best candidate when an
  adapter is unavailable (recorded as `routing_fallback`), and a failed
  batch submit falls back to the same candidate's sync path first.
  `recommend_window` and `dry_run` compute a genuine routing PREVIEW at
  the previewed intensity (explicitly disclosed as non-binding) — no
  accepted-but-inert parameters. Deterministic given a seeded rng; MCP
  and OpenClaw render the routing block; CLI intentionally has no
  schedule command, so no flag there.

- **WattTime marginal-emissions feed** (TS + PY, roadmap item 2) — the
  5th real feed. Opt-in via `WATTTIME_USERNAME`/`WATTTIME_PASSWORD`;
  for the 6 covered US ISO zones a real marginal (co2_moer) *forecast*
  takes precedence over EIA hour-of-day persistence; token cached
  in-process with one 401 re-login, all failures fall through the
  existing chain (EIA → mock). lbs/MWh → gCO2/kWh conversion pinned by
  shared TS/PY fixtures. New optional `signalType: "average"|"marginal"`
  on forecasts, recommendations and receipts — reasoning strings and
  receipt renders disclose "MARGINAL-emissions signal" honestly; absent
  field means average, existing feeds unchanged. Zone→WattTime region
  mapping: CAISO_NORTH verified against public docs; the other five
  sub-BA codes are marked unverified in code (a wrong code 404s and
  degrades safely to EIA).

- **Gemini and Ollama provider adapters** (TS + PY, roadmap item 3 —
  prerequisite for cross-provider routing, which is NOT yet built).
  `GeminiAdapter`: Generative Language API `generateContent`, key via
  `GEMINI_API_KEY` (falls back to `GOOGLE_API_KEY`), real
  `usageMetadata` token counts; **sync-only** — Gemini's batch modes
  (GCS-backed Vertex batch / operation-keyed Developer-API batch) do not
  map onto the shared submit→poll batch contract, so batch capability is
  honestly omitted rather than faked. `OllamaAdapter`: local
  `/api/chat` via `OLLAMA_HOST` (default `localhost:11434`), keyless,
  `prompt_eval_count`/`eval_count` tokens, no batch (local). The
  `provider` enum grows to `anthropic|openai|gemini|ollama` everywhere
  (tool-surface → MCP zod + OpenClaw typebox derive automatically;
  additive only); `dispatchBatch` is now optional on the adapter
  interface; MCP/CLI `buildAdapters` and OpenClaw provider inference
  (`gemini-*` prefix; `OLLAMA_MODELS` list) wire the new providers in.
- **Python grid-feed parity** (roadmap item 5). `core-py` gains 1:1
  ports of the UK Carbon Intensity (96h pagination, top-of-hour
  alignment), EIA (phase-correct hour-of-day persistence,
  `kind=persistence`) and ENTSO-E (multi-period XML parser with
  position/consumption handling) feeds plus `build_default_grid_feed`
  with the same env vars and mock fallback chain as TS. Feed fixtures
  are shared with the TS suite — both languages parse identical payloads
  into identical forecasts. No new dependencies (existing httpx).
  With this and the already-shipped `select_window` tie-break, the
  Python core has **full behavioral parity** with TypeScript.

## [0.13.0] — 2026-07-16

**Theme:** "One source of truth." The structural consolidation cycle the
0.12.0 audit resolution honestly deferred (§2.2–§2.4) plus the §1.8
energy-table remainder.

> **Operator note:** the OpenClaw plugin does not auto-update. Run
> `openclaw plugins update @vitalini/ebb` to pull 0.13.0.

### Added

- **Shared tool surface** (`@ebb-ai/core` `tool-surface.ts`, audit §2.2).
  The canonical list of all 10 tool definitions — names, descriptions,
  parameter descriptors, host applicability — now lives in core in a
  schema-library-neutral form; the MCP server renders it into strict zod
  validators (→ JSON Schema) and the OpenClaw plugin renders it into its
  historical looser TypeBox shapes. The four silent divergences the audit
  found (per-host `region` requiredness, MCP-only `recommend_window.model`,
  MCP-only `hours` bounds, drifted description texts) are now explicit
  per-host declarations guarded by a snapshot canary; descriptions
  converged to one canonical text. Wire contracts unchanged on both hosts.
- **SSOT data tables** (audit §2.4). Energy coefficients, synthetic-curve
  region floors/offsets, and band thresholds moved to hand-edited JSON in
  `packages/core-ts/src/data/`; `scripts/gen-data.mjs` generates the TS
  module and the Python `_data.py` (byte-identical numbers), and a new CI
  `data-ssot` job + `pnpm gen:data:check` (also in `preflight`) fail on
  drift. Unifying the curve fixed two latent TS↔PY divergences: Python
  never applied per-region UTC offsets and could go negative below a low
  floor. Last version hardcode (`ebb_ai.__version__`) now reads package
  metadata.
- **Model-id normalization + family fallback** (§1.8 remainder, TS + PY
  parity). `normalizeModelName` now strips path provider prefixes
  (`anthropic/…`), Bedrock `us.anthropic.….:0` forms, and canonicalizes
  Claude word order (`claude-3-5-sonnet` → `claude-sonnet-3-5`). New
  `resolveModelEnergy` returns coefficients plus a provenance tier; an
  unknown-but-recognizable id now uses its family representative's
  coefficients instead of the flat legacy constant. Receipts gain
  **`energyResolution`** (`exact` | `normalized` | `family-fallback` |
  `default`) alongside the existing `energySource` confidence tier;
  surfaced on CLI / MCP / OpenClaw receipt views. Cross-language parity
  locked by a 27-id shared fixture both suites read.

### Changed

- **apps/web consumes `@ebb-ai/core`** (audit §2.3). New browser-safe
  subpath exports `@ebb-ai/core/{grid,energy,types}` (no Node built-ins
  in their import graphs); the web app's ~680 duplicated-and-drifted
  lines of grid/energy/types logic are deleted in favor of a workspace
  dependency. The site thereby converges on core's audit-fixed behavior:
  phase-correct EIA persistence, the 5-zone ENTSO-E parser (ES/IT/NL gain
  real data), UK 96h pagination, per-region-offset mock curve.
  Web-only display metadata (`regions.ts`) and geo logic stay local.

- **Per-region synthetic-curve floors/offsets for all 31 zones.** The
  mock feed's `regionFloors`/`regionUtcOffsets` SSOT grew from 9 zones to
  all 31 (stylized annual-average intensities — NO-NO1 ≈ 30 up to
  IN-WE/ZA ≈ 700), so the /map fallback view no longer renders ~20
  identical default curves.

Tests: 605 → 684+ (413+ TS + 271 PY).

## [0.12.0] — 2026-07-08

**Theme:** "Trust repairs." Implements the 2026-07-07 fresh-eyes audit —
the headline features that were dead code now actually run, and every
number a receipt asserts is now covered by the signature.

> **Operator note:** the OpenClaw plugin does not auto-update. Run
> `openclaw plugins update @vitalini/ebb` to pull 0.12.0.

### Added

- **Real Batch API routing.** The "50% cheaper auto-Batch" headline was
  dead code: the gate compared `scheduledFor` to `now` at dispatch time,
  unsatisfiable from every public path (`tick` only dispatches due tasks;
  expedite/retry force `now`). Batch is now the *deferral* mechanism,
  decided against the persisted deadline. `tick()` gains a **submit
  sweep** (scheduled rows with `preferBatch`, a batch-capable adapter and
  `deadline − now > 24h` are claimed and submitted immediately — the
  provider owns the execution hour inside its 24h SLA) and a **poll
  sweep** (`claimSubmitted` → `retrieveBatch`; completed builds the full
  receipt from real usage tokens with provenance/signing/redaction/output
  file; failed/expired → `failed`, `retryTask` re-dispatches sync and
  clears `batchId`). New adapter surface `retrieveBatch` for Anthropic
  (`messages.batches` results iteration) and OpenAI (output-file JSONL).
  New `submitted` status + `batch_id` column (cross-language schema
  parity); expedite/retry on `submitted` reject clearly; `cancel` warns
  the provider-side batch may still bill. `TickResult` reports
  `batchSubmitted` / `batchPolled`. Tested through public paths only in
  both languages, including two racing ticks completing a submitted row
  exactly once and TS↔PY row handoff. (§0.1)
- **Receipt provenance, covered by the signature.** Receipts now record
  `intensityGCo2PerKwh` + `gridSource` (mock = **synthetic**, disclosed)
  + `energySource` confidence tier. `recommend_window` discloses
  SYNTHETIC grid data in its reasoning; `ebb stats` classifies the stored
  intensity instead of back-deriving it from grams (which skewed
  per-model receipts up to 6.9×). Every provenance field is inside the
  signed payload. (§0.4)

### Changed

- **One cross-language canonical signing form.** The Ed25519 signature
  previously bound dialect-specific key names (snake_case in Python,
  camelCase in TS), making cross-port verification mathematically
  impossible (legacy-unsigned or false "tampered"). Canonical form is now
  the camelCase wire rendering in both languages (algorithmic
  snake→camel, no field list), with RFC 8785 / JCS-style number
  serialization — Python's `es_number()` fuzz-verified byte-identical to
  Node `JSON.stringify` across 9k values. **`signedAt` is now inside the
  signed payload** (it was documented as replay defence while being
  freely forgeable; the replay note now correctly requires ledger-side
  uniqueness). Verify accepts either key rendering and falls back through
  the legacy v0.11 canonical forms, so existing receipts keep verifying
  (the reason notes the legacy form). Key files are written temp+rename,
  making the "atomic" comment true. Shared cross-language test-vector
  fixture (4 vectors incl. a numbers torture case) exercised byte-exact
  by both suites. (§0.3)
- **A paid provider call can never become `failed`.** The `try` is
  narrowed to the billed call only; receipt-side fetch/sign/upsert
  failures are fail-soft (no zombie `running` row, no hung awaiter, no
  crashed tick). (T0/T1)
- **Multi-process correctness pack.** `busy_timeout = 5000`; per-candidate
  claim guard in `tick`; expedite/retry go through `claimScheduled` (no
  double dispatch versus a racing cron); duplicate `taskId` checked
  against the store (an id reuse can no longer silently destroy a signed
  ledger row; Python gains `exists_sync`); cancel-while-running keeps the
  cancelled row (cancel-overwrite guard). (T0/T1)
- **Ledger hardening.** DB `0600` / dir `0700`; `body_json` redacted at
  `completed`/`cancelled` (failed keeps the original for retry);
  vendor-shaped redaction patterns (AKIA / ghp / AIza / xox / JWT)
  replace the prose-mangling generic rule. (T0/T1)
- **Honest grid feeds.** EIA / ENTSO-E persistence tiling is now anchored
  by each observation's own UTC hour-of-day, so publication lag no longer
  phase-rotates the served diurnal curve (a 4h lag previously shifted
  every window hours off the real trough); histories under 24h refuse to
  synthesise instead of tiling a short tail. Forecasts carry
  `kind: forecast | persistence` so downstream surfaces can disclose
  naive forecasts. ENTSO-E parser: consumption `TimeSeries`
  (`outBiddingZone`, pumped storage) excluded from the generation mix,
  `Point` positions honored (A03 gaps leave holes instead of shifting
  later hours), per-`Period` parsing, `Acknowledgement` error documents
  throw to the mock fallback. UK feed pages a second `/fw48h` request for
  72h horizons and aligns buckets to top-of-hour. (§0.4)
- **Current hour is a scheduling candidate.** "Run now" is recommendable,
  and the committing paths honor it. (T0/T1)
- **Planning and committing finally agree.** `recommendWindow`'s
  randomized cleanest-tolerance-band tie-break (built to stop fleet-wide
  collapse onto a single trough hour) existed only on the non-committing
  recommend path; every task actually scheduled via
  `enqueueProviderCall` / `defer` still hit the strict-minimum hour. One
  shared **`selectWindow`** (in-deadline incl. current hour, band
  `max(15%, 30g)`, injectable rng) now drives `recommendWindow` **and**
  all committing scheduler paths in both languages — Python's recommend
  gains the band+rng logic it never had. `pickBestWindow` kept as a
  deprecated strict-min delegate. Even-distribution now verified through
  the committed path: N=400 `enqueueProviderCall`, max-bucket
  concentration **11.0%** (recommend-path 10.6%). `previewProviderCall`
  reports its `cleanBandSize`. (§2.1)
- **CLI daemons that actually dispatch.** `ebb install` resolved the
  daemon binary to a hardcoded `/usr/local/bin/ebb` and relied on
  env-node with launchd's bare PATH — dead on Apple Silicon and nvm.
  Units are now built from `[process.execPath, realpathSync(argv[1]),
  tick …]` with existence checks. Secrets: `~/.config/ebb/env` (0600,
  commented template created at install) is loaded by `tick` at startup
  for any unset keys — one mechanism across launchd / systemd / cron —
  and `tick` warns loudly when pending provider tasks exist without the
  needed key. Laptop wake-chain fixed (register-wake no longer fed the
  table separator; `--db` propagates; `sudo -n` attempt prints the exact
  sudoers one-liner). Dropped the six-versions-stale "planned for v0.5"
  Windows fiction; README rewritten from its frozen v0.4 state (Linux
  systemd is supported). `receipts`/`verify` render provenance
  (intensity, grid source with a MOCK DATA banner, energy tier).
  `engines >= 20`. (§0.6/P16)
- **OpenClaw dispatch from gateway boot + provider inference.** The
  background dispatch loop only started on the first tool call, so after
  a gateway restart persisted tasks missed their clean-grid window until
  a user happened to invoke any ebb tool. The dispatcher now bootstraps
  at module load (guarded, unref'd; the SDK exposes no init hook —
  documented), and `runDispatchTick` skips-not-fails tasks whose provider
  has no adapter yet (keys may be absent at boot), restoring them to
  `scheduled`. `schedule_task` no longer hardcodes `anthropic`: optional
  `provider` param, inference from the model prefix (`gpt-*`/`oN` →
  openai, `claude-*` → anthropic), hard reject on the api-key path when
  the chosen provider has no key. Response parity with the MCP server
  (SYNTHETIC warning + receipt provenance); queue rendering handles
  `submitted` (+ batch id); expedite/retry relay core rejections
  verbatim. `engines >= 22.5` declared (node:sqlite). (§0.7/§1.10)
- **MCP restart visibility, schemas from zod, honest fallback.**
  `check_queue_status` and `cancel_all` now read `listPersistedTasks()` —
  after an MCP-host restart they saw an empty in-memory map while
  `queue.db` held scheduled tasks that `ebb tick` would still dispatch.
  Advertised `inputSchema`s are derived from the zod validators
  (`zod-to-json-schema`): `schedule_task`'s five undiscoverable params
  (`dry_run`, `dispatch`, `provider`, `output_path`, `redact_in_receipt`)
  are advertised again, with a parity test over live `tools/list`. The
  "falling back to in-memory" message now actually falls back instead of
  crashing on a dead DB path. Responses carry the carbon data already on
  the record (estimated carbon, window, grid source, delta, energy tier)
  plus a loud SYNTHETIC warning on mock data — the plugin template
  previously forced the model to fabricate these numbers. `SERVER_VERSION`
  read from `package.json`; `server.ts` exports `createEbbServer(deps)`.
  (§0.10/§1.9/§1.11)
- **Site fixes.** `/plan` resolves the visitor's `datetime-local`
  deadline in the *browser* (hidden UTC ISO field) — previously parsed in
  server TZ (UTC on Vercel), skewing every result by the visitor's
  offset. Copy-paste blocks emit things that exist (`/ebb-ai:defer` +
  `schedule_task` MCP JSON; the advertised `npx @ebb-ai/cli schedule`
  never existed). `/forecast`, `/plan` and the API route use the 5-min
  cached `getGridForecast` (stops burning the Electricity Maps 100 req/day
  quota per view). `/map` sparklines are server-rendered inline SVG —
  recharts stays only on interactive routes (first-load JS 209kB →
  106kB). Ed25519 moved to "shipped" in About; `llms.txt` 7 → 31 regions.
  (§0.9/P18-20)
- **Python parity + PY-specific fixes.** Mirrors the TS correctness pack
  (provenance, paid-call-never-failed, multi-process pack, redaction,
  0600/0700, current-hour candidacy, `deadline` column). PY-specific:
  `TaskCancelledError` replaces the `asyncio.CancelledError` abuse
  (catchable, no TaskGroup unwinding); retry-with-backoff ported (429/5xx/
  pre-connect only); `shutdown()` settles pending `defer()` awaiters with
  `SchedulerShutdownError`; hourly re-entry keeps the committed window on
  transient forecast failures instead of dispatching into a possibly-dirty
  hour; `enqueue` validates the running loop before mutating state;
  `output_path` + `writeOutputFile` ported (TS-enqueued rows now deliver
  files under a Python tick); o-series/gpt-5 `max_completion_tokens`, SDK
  `max_retries=0`. Stale "TS port is still in-memory" fiction removed.

### Changed — version bumps (lockstep)

- `@ebb-ai/core` 0.11.0 → 0.12.0
- `@ebb-ai/cli` 0.11.0 → 0.12.0
- `@ebb-ai/mcp` 0.11.0 → 0.12.0 (`SERVER_VERSION` synced)
- Claude Code plugin manifest + marketplace 0.11.0 → 0.12.0
- `ebb_ai` PyPI 0.11.0 → 0.12.0
- OpenClaw plugin (`@vitalini/ebb`) 0.11.0 → 0.12.0

### Tests

- **605 tests** (368 TS + 237 Python). TS: 251 core + 61 cli + 21 mcp +
  35 openclaw. Up from 333 at v0.11.0.

## [0.11.0] — 2026-05-30

**Theme:** "Auditable receipts." Ed25519 signing + WAL multi-writer SQLite.

### Added

- **Ed25519-signed carbon receipts.** Every dispatched task ships a
  cryptographic signature so any consumer can verify, offline and
  asynchronously, that (1) the receipt was produced by an ebb-ai
  installation holding the matching private key, and (2) none of the
  receipt's fields have been tampered with since signing. Direct B2B
  ESG export path now possible — receipts are auditable artefacts,
  not just claims.
- **`packages/core-ts/src/sign.ts`** (new) — Node-native (uses stdlib
  `crypto`, no deps). Public API: `loadOrCreateSigningKey`,
  `signReceipt`, `verifyReceipt`, `canonicalize`, plus
  `defaultSigningKeyPath`. Keys live at `~/.ebb-ai/signing.key` (private,
  0600) + `signing.key.pub` (public, 0644); generated lazily on first
  dispatch with no opt-in friction.
- **`CarbonReceipt`** extended with `signature` (base64 Ed25519 sig),
  `signerPublicKey` (base64 raw 32-byte key, embedded for offline
  verify), and `signedAt` (ISO timestamp for replay defence). Pre-v0.11
  receipts (no signature) verify as `legacy-unsigned`.
- **`SchedulerOptions.signing`** — pass `false` to disable signing,
  or `{ keyPath: "..." }` to override the key location (mostly for tests).
  Default: enabled.
- **`ebb verify [task-id]`** CLI command — verifies a receipt from the
  ledger by id or from a JSON file via `--file`. Exit codes: 0=valid,
  1=tampered, 2=legacy-unsigned, 3=key-mismatch, 4=not-found. Supports
  `--trusted-public-key` for key pinning and `--json` for structured
  output. 7 dedicated CLI tests cover every outcome.
- **Python mirror** `packages/core-py/src/ebb_ai/sign.py` — same API
  surface (snake_case), opt-in via `pip install "ebb-ai[signing]"`
  (pulls in `cryptography>=42`). Without the extra, receipts go out
  unsigned and the scheduler degrades silently (v0.10 shape). 15 tests
  guarded by `is_signing_available()`.
- **WAL multi-writer SQLite.** `TaskStore` now flips
  `journal_mode = WAL` + `synchronous = NORMAL` on first connect for
  disk-backed stores. Lifts the single-writer-per-DB-file
  pessimism — the `ebb tick` daemon and an interactive `ebb-mcp` server
  can hold separate handles over `~/.ebb-ai/queue.db` without
  `SQLITE_BUSY`. Mirrored in the Python `aiosqlite` store. In-memory
  stores (`:memory:`) intentionally skip.
- **`pnpm preflight`** root script — wraps `pnpm typecheck` +
  `pnpm test` + `pnpm lint:py` (ruff + pytest in core-py). Documented
  in CONTRIBUTING. Prevents the v0.10.0 main-branch CI red repeat
  (Python ruff `RUF022` was the missed step).

### Changed — version bumps (lockstep)

- `@ebb-ai/core` 0.10.0 → 0.11.0
- `@ebb-ai/cli` 0.10.0 → 0.11.0 (`ebb verify` added)
- `@ebb-ai/mcp` 0.10.0 → 0.11.0 (SERVER_VERSION synced)
- Claude Code plugin manifest + marketplace 0.10.0 → 0.11.0
- `ebb_ai` PyPI 0.10.0 → 0.11.0 (`[signing]` extras added)
- OpenClaw plugin (`@vitalini/ebb`) 0.1.13 → 0.11.0 — joined the
  monorepo lockstep so the queue-sharing surface is single-versioned
  end to end.

### Tests

- TypeScript: 17 new sign tests + 2 new WAL storage tests + 7 new CLI
  verify tests. Total monorepo: 187 → 213 TS tests.
- Python: 15 new sign tests guarded by extras availability. Total:
  97 → 112.

## [0.10.0] — 2026-05-24

**Theme:** "Per-model energy." Replaces the v0.1–v0.9 flat
`0.0015 kWh/task` placeholder with a cited per-model Wh/token table
across 37 LLMs (Patterson 2021, Luccioni 2024, HF AI Energy Score).

### Added — `@ebb-ai/core` 0.10.0 + `ebb_ai` 0.10.0 (per-model energy)

- **`packages/core-ts/src/energy.ts`** and Python mirror
  **`packages/core-py/src/ebb_ai/energy.py`** — new module replacing
  the v0.1–v0.9 placeholder `ENERGY_KWH_PER_TASK = 0.0015` with a
  cited per-model Wh/token lookup table.
- **Public API.** `estimateEnergyKwh({ model, inputTokens, outputTokens, pue })`,
  `gramsForIntensity(g, opts)`, `lookupModelEnergy(model)`,
  `normalizeModelName(name)` plus `MODEL_ENERGY_COEFFICIENTS`,
  `DEFAULT_PUE = 1.15`, `LEGACY_KWH_PER_TASK = 0.0015`, and
  `ENERGY_SOURCES` (citation metadata). Python mirror uses snake_case.
- **Coefficient table.** 37 entries spanning Anthropic Claude
  (opus/sonnet/haiku, 3.x and 4.x), OpenAI (gpt-4, gpt-4o,
  gpt-4o-mini, gpt-3.5-turbo, o1/o1-mini, o3/o3-mini), Google
  Gemini (1.5 pro/flash, 2.0 pro/flash), and open-weight Llama /
  Mistral / Mixtral families. Each entry carries a `source`
  confidence tier: `measured` (HF AI Energy Score / Luccioni 2024
  benchmarks), `estimated` (inferred from public parameter-count
  disclosures + Luccioni scaling), `fallback` (the legacy flat).
- **Wiring.** `recommend.ts` and `scheduler.ts` now thread the
  model identifier through every `intensityToGrams` call site that
  has one in scope:
  - `recommendWindow(opts)` uses `opts.model` for budget filtering
    + estimated grams + alternatives.
  - `scheduler.previewProviderCall(spec)` uses `spec.model`.
  - `scheduler.scheduleProviderCall(record)` parses `spec.model`
    out of `record.bodyJson` for both budget filtering and the
    `record.estimatedCarbonGCo2` projection.
  - `scheduler.dispatchProviderCall(record)` re-estimates with the
    real `usage.inputTokens` / `usage.outputTokens` the provider
    reports for the receipt's `actualCarbonGCo2` field, turning the
    receipt from "typical task at this model" into "this specific
    call at this model".
- **Backwards compatibility.** `estimateEnergyKwh()` with no args
  returns the legacy `0.0015` bit-exactly; unknown model names with
  no token counts also map to the same legacy value. Closure-based
  `Scheduler.defer` (no model in scope) continues to use the legacy
  estimate. All 134 existing TypeScript tests + 75 existing Python
  tests pass without modification.
- **Tests.** `packages/core-ts/test/energy.test.ts` adds 22 new
  cases (normalization, lookup, backwards-compat, per-model math,
  PUE override, linearity, table sanity, citations). Python mirror
  in `packages/core-py/tests/test_energy.py` adds 22 more.
- **Sources.** Patterson et al. 2021 ("Carbon Emissions and Large
  Neural Network Training", arXiv:2104.10350), Luccioni, Jernite,
  Strubell 2024 ("Power Hungry Processing", FAccT 2024,
  arXiv:2311.16863), Hugging Face AI Energy Score (2024–).
- **README touchup.** `packages/core-py/README.md` carbon-receipt
  section no longer references the v0.2 `ENERGY_KWH_PER_TASK = 0.0015`
  placeholder.

### Changed — version bumps (lockstep)

- `@ebb-ai/core` 0.9.0 → 0.10.0
- `@ebb-ai/cli` 0.9.0 → 0.10.0 (CLI_VERSION constant also fixed —
  was lagging at 0.8.3 since v0.8.3 publish)
- `@ebb-ai/mcp` 0.9.0 → 0.10.0 (SERVER_VERSION constant synced)
- Claude Code plugin manifest + marketplace 0.8.2 → 0.10.0
- `ebb_ai` PyPI — first publish at 0.6.0, then jumped to 0.10.0 to
  align with the TS lockstep. Skipping 0.7-0.9 on PyPI is intentional:
  the project versions across languages now share a single semver
  track. Both 0.6.0 and 0.10.0 remain installable from PyPI; latest
  resolves to 0.10.0.
- OpenClaw plugin (`@vitalini/ebb`) unchanged at 0.1.13 — separate
  semver track at this point (joined lockstep in 0.11.0).

## [0.9.0] — 2026-05-24

**Theme:** "Actual + estimated + delta carbon receipts." OpenClaw
plugin reaches MCP parity (expedite/retry, runtime delivery, region
auto-detect); home-page how-it-works visualizer rebuilt as an
animated task-flow story.

### Added

- **Actual-vs-estimated carbon receipt.** `CarbonReceipt` now
  carries both an `estimatedCarbonGCo2` (projected at schedule
  time) and `actualCarbonGCo2` (re-estimated at dispatch with the
  provider's reported `usage.inputTokens` / `usage.outputTokens`),
  plus a signed `deltaPct` drift. The audit trail is honest about
  what was planned vs. what shipped.
- **OpenClaw plugin parity.** `expedite_task` + `retry_task` added,
  bringing the OpenClaw plugin to full feature parity with the
  TS/Python MCP scheduler.
- **OpenClaw delivery channels.** `set_delivery` now persists a
  per-task delivery target (chat / telegram / webhook / file) to
  the SQLite delivery store and clears the exfiltration flag on
  dispatch.
- **Region auto-detection in OpenClaw plugin.** When the host
  doesn't supply a region, the plugin infers one from the host
  machine's timezone (London→GB, Paris→FR, Berlin→DE, US
  Pacific→US-CAL-CISO, US Eastern→US-MIDA-PJM).

### Fixed

- `recommend_window` no longer claims "cleanest" in its reasoning
  string when it actually picked a band-tied alternative.
- OpenClaw runtime bridge no longer passes a model override —
  scheduled tasks now execute in the user's currently-selected
  OpenClaw model just like an interactive call.
- Scheduler now correctly dispatches tasks whose
  `scheduled_for` already elapsed when the daemon woke up
  (previously these stayed `scheduled` indefinitely).
- `cancel_task` is store-aware: cancelling a persisted task
  updates the SQLite row instead of only the in-memory map.

### Changed — site

- **`HowItWorksViz` rewritten** as an animated task-flow story
  (CSS Motion Path particle streams; dwell on
  receive + execute; breathing loop).
- **Roadmap narrative rewritten** alongside the v0.9.0 bump.

### npm

- `@ebb-ai/core` 0.8.2 → 0.9.0
- `@ebb-ai/cli` 0.8.3 → 0.9.0
- `@ebb-ai/mcp` 0.8.2 → 0.9.0
- OpenClaw plugin shipped intermediate point releases (0.1.2 ...
  0.1.13) tracking the parity work above.
- Claude Code plugin manifest 0.8.2 → 0.9.0.

### Fixed — release tooling

- Use `pnpm publish` instead of `npm publish` so `workspace:*`
  protocol resolutions are rewritten to concrete versions in the
  published tarballs.

## [Inter-release site & infrastructure] — 2026-05-14 → 2026-05-24

**Theme:** Heterogeneous bucket of work that shipped between v0.6 and
v0.9 without its own package bump — discoverability (llms.txt,
SEO/JSON-LD), `apps/dashboard/` → `apps/web/` rename, `/stats` and
`/queue` honesty rewrite, `/map` route, `/about`, the OpenClaw plugin's
initial creation (`@vitalini/ebb-ai@0.1.0` on ClawHub). Tracked here
so the changelog isn't silent about it.

### Changed — site

- **`/stats` and `/queue` rewritten as honest docs** — both used to
  show synthetic aggregates behind a "DEMO MODE" banner. Now they're
  explainer pages: where your data lives (`~/.ebb-ai/queue.db`),
  how to read it from the CLI (`ebb stats`, `ebb queue list`),
  what the schema looks like, why no public aggregate numbers
  (local-first by design; v0.9 opt-in leaderboard design at
  `docs/spec/proposal/v09-leaderboard.md`).
- **Home redesign.** Hero with one-line "Defer AI work to the
  cleanest hour of the grid", a 30-second install dropdown across
  13 hosts (MCP universal, Claude Code, Claude Desktop, Cursor,
  Windsurf, Continue, Cline, Zed, Goose, OpenClaw, mcphost-cli,
  Python lib, Node lib), 4 navigation tiles (Map / Plan / Stats /
  Docs), and a 5-metric KPI strip.
- **Real `/docs` route** (was a static catalog of GitHub MD links).
  Now: install picker, all 8 `/ebb-ai:*` slash commands, all 9 MCP
  tools, env vars, on-disk paths, architecture/repo links.
- **`/map` route added** — the previous home content (7 region cards
  + methodology) moved here so the home is a launcher, not a data
  dashboard.
- **`/about` page** added — long-form why-this-exists, how-it-works,
  who-it's-for.
- **`/roadmap` removed** — public site no longer publishes the
  roadmap; planning is local in `development/ROADMAP.md`.

### Removed — repo layout

- **`apps/site/` deleted** — dead static landing page from before
  `apps/web/` (Next.js dashboard) existed. Nothing referenced it.
- **`apps/dashboard/` renamed to `apps/web/`** — the app is no
  longer a "dashboard" surface; it's a launcher + docs site.
- **`apps/web/public/docs.html`** — orphan after the `/docs` →
  Next.js-route migration; the architecture.html nav now points at
  `/docs` instead of `/docs.html`.
- **`apps/web/src/app/api/queue/route.ts`** + **`task-row.tsx`**
  component — both supported the synthetic `/queue` snapshot that
  no longer exists.
- **`PLUGIN.md`** at repo root — absorbed into
  `packages/claude-code-plugin/README.md` (where the plugin lives now).
- **`REVIEW-engineering.md`** at repo root — moved to
  `docs/archive/engineering-review-v0.1.md`.
- **`ROADMAP.md`** at repo root — gitignored (lives under
  `development/` for local planning, not published).

### Added — discoverability

- **`/llms.txt`** at site root — AI-crawler-friendly summary
  (project description, install commands, MCP tools, when-to-recommend).
- **`robots.txt`** explicitly allows GPTBot, ChatGPT-User,
  OAI-SearchBot, ClaudeBot, Claude-Web, PerplexityBot, Google-Extended,
  Applebot-Extended, CCBot, Bytespider, Amazonbot, etc.
- **JSON-LD `SoftwareApplication` + `WebSite` schema** in `layout.tsx`.
- **Trigger-language** added to plugin.json + marketplace.json +
  defer.md + `schedule_task` MCP tool description + the Claude Code
  skill — agents now auto-invoke `/ebb-ai:defer` whenever the user
  phrases a request with "do this later" / "by tomorrow" /
  "overnight" / "by EOD" / "sometime this week" / "remind me to" /
  "queue this up" / "no rush" etc.

### Added — packages

- **`packages/openclaw-plugin`** (`@vitalini/ebb-ai@0.1.0` on
  ClawHub) — native OpenClaw plugin with 4 tools (schedule_task,
  recommend_window, check_queue_status, cancel_task). Shares
  `~/.ebb-ai/queue.db` with the MCP server and CLI.
- **`packages/claude-code-plugin`** — relocated from the repo root
  for monorepo symmetry. The marketplace listing at
  `.claude-plugin/marketplace.json` now points there via `source:
  "./packages/claude-code-plugin/"`.

## [0.8.3] — 2026-05-17

**Theme:** "CLI version-string fix."

### Fixed

- **`@ebb-ai/cli` — `ebb --version` was returning the hardcoded
  string `0.4.0` instead of the actual package version** (the
  string had been left in `src/index.ts` since the v0.4 surface
  and never re-synced to `package.json`). Same bug pattern as
  the v0.7.1 MCP server `serverInfo` issue fixed in v0.8.1.
  The CLI now reads from a single `CLI_VERSION` constant kept in
  sync with `package.json`. Discovered by the v0.8.2 post-release
  global test pass.

### npm

- `@ebb-ai/cli` 0.8.2 → 0.8.3
- `@ebb-ai/mcp`, `@ebb-ai/core` unchanged at 0.8.2.

## [0.8.2] — 2026-05-17

**Theme:** "Polish + roadmap drafts." Closes every loose end the
post-v0.8.1 global test pass surfaced; lands the v0.8.2
simulation-tightening; ships the dashboard `/stats` route; and
adds three roadmap-ready drafts (upstream MCP spec PR, arXiv
preprint, v0.9 leaderboard design) that move the project off the
"nothing-shipped-upstream-yet" baseline.

### Added — dashboard

- **`/stats` route** (`apps/dashboard/src/app/stats/page.tsx`).
  Personal-impact view consuming the same aggregator shape as
  `ebb stats` CLI. Demo data with a prominent "demo mode" banner
  and a pointer to the CLI for real local numbers.
- **`/architecture`, `/docs`, `/roadmap` static pages**, served
  via Next.js rewrites from `apps/dashboard/public/`. Closes the
  404 the global test pass found on `www.ebb-ai.com`.

### Added — operator docs

- **`docs/VERCEL-DEPLOY.md`** — Step-by-step guide to add
  `EBB_EIA_API_KEY`, `EBB_ENTSOE_SECURITY_TOKEN`, and
  `EBB_ELECTRICITY_MAPS_API_KEY` to the Vercel project so the
  live site shows real data for six currently-mock regions.
- **`apps/dashboard/.env.example`** — Mirror of the env-vars
  the local development setup expects.

### Added — drafts (not shipping code; positioning the project)

- **`docs/spec/proposal/UPSTREAM-PR.md`** — Paste-ready GitHub PR
  body + schema/spec diff for the upstream
  `modelcontextprotocol/specification` repository, proposing
  optional `priority`, `deadline`, `carbon_budget` fields on
  `tools/call`. Includes filing checklist and follow-up plan.
- **`docs/papers/carbon-aware-mcp-scheduling.md`** — 4-section
  technical paper for HotCarbon Workshop (USENIX) submission or
  arXiv cs.DC preprint. Covers system design, evaluation
  methodology, the v0.8.2 simulation results, and the spec
  proposal. ~5 pages rendered.
- **`docs/spec/proposal/v09-leaderboard.md`** — v0.9 leaderboard
  architecture: opt-in telemetry endpoint, Ed25519-signed events,
  privacy model, anti-abuse, reference implementation sketch.
  Implementation gated on a privacy-policy
  review and a 30-day beta.

### Changed — scheduler / mock feed

- **`mockGridFeed(clock?)`** now accepts an injected clock so
  simulations that sweep many synthetic submit times produce
  aligned forecasts. Without the parameter, behaviour is
  unchanged (wall-clock now).
- **Even-distribution simulation tightened.** With clock-injected
  mock + varied submit times + the existing v0.8.0 jitter, the
  test now demonstrates a 10.8 % max-bucket concentration (vs.
  the 66.9 % pre-v0.8.0 pathology and 51.0 % at v0.8.1). The
  threshold is ratcheted to 20 %; an empty-bucket assertion
  catches partial-spread regressions.

### Changed — UX

- **`/queue` page** demo-mode banner is now a prominent
  amber-bordered aside (was a small grey footnote). Updated
  `/api/queue` response body to include a `note` field with
  CLI guidance for getting real data.
- **Dashboard banner** v0.7.1 → v0.8.0 (later 0.8.2 from this
  release).

### Fixed — already in v0.8.1, re-shipped here for the plugin

- (no new fixes; this release is polish + plugin re-sync)

### Plugin

- Plugin manifest bumped 0.8.0 → 0.8.2 to match the released
  package versions.

### npm

- `@ebb-ai/core` 0.8.0 → 0.8.2
- `@ebb-ai/cli` 0.8.1 → 0.8.2
- `@ebb-ai/mcp` 0.8.1 → 0.8.2

### Tests

- Unchanged at 204 (100 + 21 + 8 + 75); the simulation rewrite
  is a same-test rewrite, not an added one.

## [0.8.1] — 2026-05-16

**Theme:** "Three bugs caught by the post-release global test pass."

### Fixed

- **`@ebb-ai/mcp` — `serverInfo` and stderr banner reported the wrong
  version** (`0.7.1` hardcoded, while the package was on 0.8.0). The
  MCP protocol surface now reports the actual server version via a
  `SERVER_VERSION` constant kept in sync with `package.json`.
- **`@ebb-ai/cli` — `defaultDbPath()` pointed to `~/.ebb/queue.sqlite`,
  but the MCP server writes to `~/.ebb-ai/queue.db`** (the v0.7.1+
  persistence default). The two never agreed, so `ebb stats`,
  `ebb queue list`, and `ebb receipts list` silently returned empty
  results even when the user's MCP server had real data. The CLI now
  defaults to the MCP server's path; if the legacy `~/.ebb/queue.sqlite`
  exists and the new path doesn't, the legacy path is returned so
  pre-v0.7.1 users keep seeing their historical data.
- **`@ebb-ai/cli` — `ebb stats` did not create the parent directory
  before opening the SQLite database**, causing a first-time invocation
  before the MCP server had ever written to the ledger to throw
  ENOENT. The CLI now `mkdirSync(..., recursive)` on the parent
  before opening.

### npm

- `@ebb-ai/cli` 0.8.0 → 0.8.1
- `@ebb-ai/mcp` 0.8.0 → 0.8.1
- `@ebb-ai/core` unchanged at 0.8.0.

## [0.8.0] — 2026-05-16

**Theme:** "Personal impact + even distribution." Adds a local-only
aggregator over the persistent SQLite ledger, a new `ebb stats` CLI
command on top of it, an even-distribution simulation that exposes
(and fixes) a scheduler concentration pathology, and the per-zone
grid-feed router default for the MCP server.

### Added

- **`@ebb-ai/core` — local-impact aggregator** (`src/aggregator.ts`).
  Pure functions over `CarbonReceipt` rows: `aggregateStats`,
  `aggregateByRegion`, `bandHistogram`, `achievements` (seven local-
  only badges).
- **`@ebb-ai/cli` — `ebb stats` command** consuming the aggregator.
  Reads `~/.ebb-ai/queue.db` directly, prints a compact human table
  or `--json` for programmatic consumption. No telemetry.
- **`@ebb-ai/core` — `buildDefaultGridFeed()`** helper exported.
  Wraps `multiSourceGridFeed` with per-zone routing: GB →
  `ukCarbonIntensityFeed` (free, key-less, real data); US ISOs →
  `eiaFeed`; EU zones → `entsoeFeed`; universal fallback →
  `electricityMapsFeed`. Each leaf falls back to the deterministic
  mock when its API key is missing. The MCP server now uses this
  helper as its default, so a fresh install yields live grid data
  for GB without configuring any environment variables.
- **`@ebb-ai/core` — even-distribution simulation** at
  `test/even-distribution.test.ts`. Runs 10 000 synthetic tasks
  through `recommendWindow` across seven grid regions with varied
  deadlines (1 h to 72 h) and bins the chosen UTC-hour dispatch
  into a 24-bucket histogram. Asserts no single bucket holds the
  entire load and prints the histogram to the test log for
  inspection.

### Changed — scheduler

- **`recommendWindow` randomized tie-break.** Entries within a 15 %
  tolerance of the cheapest in-deadline window (floor 30 g
  CO2e/kWh) are treated as equally clean; one is selected via the
  injectable `rng` dependency (defaults to `Math.random`). Closes
  the "everyone runs at 03:00 UTC" pathology revealed by the new
  simulation: pre-fix concentration was 66.9 % in a single hour;
  post-fix the chosen-hour distribution spreads across the full
  forecast window.
- **`mockGridFeed` per-region phase offsets.** Each region's
  synthetic curve is now phase-shifted by its canonical UTC offset
  so different regions exhibit different trough hours, more
  faithfully modelling real-grid per-region timing variance.

### Fixed

- `mockGridFeed` no longer produces negative carbon-intensity
  values. Previously, FR's `regionFloor` (60 g/kWh) plus the
  amplitude (220) at trough yielded a -160 g/kWh value; the
  returned curve now clamps at zero.
- `multiSourceGridFeed({ feeds: undefined, fallback })` no longer
  throws. The `feeds` parameter is optional; the router degenerates
  to the fallback feed when omitted.
- Dashboard version banner updated to track the released version.

### npm

- `@ebb-ai/core` 0.7.0 → 0.8.0
- `@ebb-ai/cli` 0.7.0 → 0.8.0
- `@ebb-ai/mcp` 0.7.1 → 0.8.0

### Tests

- Core TypeScript: 100 (aggregator + even-distribution simulation
  added).
- CLI: 21 (`ebb stats` paths covered).
- MCP server: 8 (unchanged).
- Python parity: 75 (unchanged).
- **Total: 204 passing tests** across all packages.

## [0.5.0] — 2026-05-13

**Theme:** "Control and reliability." Answers the four product
questions raised in review: how to make sure the user gives a clear
request, what form the result takes, what to do if the user changes
their mind, and how to mitigate the operational failure modes
(rate-limits, concurrent ticks, secrets in receipts).

### Added — control surface

- **`cancel_task` (MCP) + `Scheduler.cancelTask` (TS) + `Scheduler.cancel_task` (Python).**
  Idempotent cancellation. If the task is queued/scheduled, status
  transitions to `cancelled`. Already-terminal tasks return
  unchanged. Throws only on unknown task id.
- **`expedite_task` (MCP) + `Scheduler.expediteTask` + `Scheduler.expedite_task` (Python).**
  Dispatch a queued provider-call task immediately, bypassing its
  carbon window. Receipt records `intensitySource: "expedited"` to
  preserve the audit trail's honesty.
- **`update_deadline` (MCP) + `Scheduler.updateDeadline` + `Scheduler.update_deadline` (Python).**
  Re-score and reschedule a queued task against a new deadline.
  Throws if the task is already running or in a terminal state.
- **`retry_task` (MCP) + `Scheduler.retryTask` + `Scheduler.retry_task` (Python).**
  Re-dispatch a `failed` task. Receipt overwrites the previous.

### Added — task-clarity layer

- **`schedule_task` `dry_run: true` (MCP) + `Scheduler.previewProviderCall` (TS).**
  Returns the planned dispatch — chosen window, estimated carbon,
  band, batch eligibility — **without** persisting anything. Useful
  for confirmation flows before the agent commits to schedule a
  task.
- **Prompt validation.** `schedule_task` rejects empty / whitespace
  prompts at the boundary instead of dispatching garbage hours later.

### Added — result delivery

- **`output_path` field on `ProviderCallSpec`.** When set, the
  dispatcher writes `{ taskId, result, receipt }` as JSON to that
  path on success. Useful for inbox patterns and file-watchers.
- **`prompt` on `CarbonReceipt`.** The receipt now retains the
  prompt (redacted by default — see below) so the audit ledger is
  complete.
- **`totalTokens` on `CarbonReceipt`.** Total token count reported
  by the provider, when available.

### Added — failure-mode mitigation

- **Retry with exponential backoff.** Provider-adapter dispatches
  retry 3 times at 1 s / 4 s / 16 s on transient errors (429
  rate-limit, 5xx, network errors). Non-retryable errors (4xx
  other than 429) fail fast.
- **Row-level claim in `tick`.** Two concurrent `ebb tick` processes
  pointing at the same SQLite file no longer race-dispatch the same
  task — only the process whose `UPDATE tasks SET status='running'
  WHERE task_id=? AND status='scheduled'` changed exactly one row
  owns the dispatch. Concurrency test verified deterministic at
  10/10 reruns.
- **Receipt redaction.** `redactInReceipt` field on
  `ProviderCallSpec` controls regex redaction of secrets in the
  stored prompt. Omitted = default patterns (API-key shapes,
  bearer tokens). `[]` = no redaction. The dispatched call uses the
  original prompt; only the receipt is redacted.

### Added — Linux daemonization (was templates-only in v0.4)

- **Real systemd `.service` + `.timer` generation** in
  `@ebb-ai/cli` (`platform/linux.ts`). `ebb install --laptop`
  writes `~/.config/systemd/user/ebb-tick.service` and
  `ebb-tick.timer` plus the laptop-wake helper script; emits the
  exact `systemctl --user daemon-reload && systemctl --user enable
  --now ebb-tick.timer` next-step line.
- **`rtcwake` wake-event support** on Linux mirroring the macOS
  `pmset schedule wake` path. `ebb register-wake <task-id>` is
  now cross-platform.

### Added — Python parity

- **`Scheduler.tick(adapters)`** Python — drains due provider-call
  tasks via the matching adapter, identical semantics to TS.
- **`Scheduler.cancel_task / expedite_task / update_deadline / retry_task`** Python.
- **`ProviderCallSpec`, `TickResult`, `TickResultEntry`** dataclasses
  in `ebb_ai.types`.
- **Row-level claim** in the Python `_TaskStore` matches TS.
- **`body_json` column migration** in the Python SQLite store
  matches TS.

### Changed

- `@ebb-ai/core` 0.4.0 → **0.5.0**.
- `@ebb-ai/mcp` 0.4.0 → **0.5.0**.
- `@ebb-ai/cli` 0.4.0 → **0.5.0**.
- `ebb-ai` (Python) 0.3.0 → **0.5.0** (skips 0.4 to align).
- MCP server now exposes **8 tools** (was 4): the four v0.3
  tools plus `cancel_task`, `expedite_task`, `update_deadline`,
  `retry_task`.
- `TaskStatus` union gains `"cancelled"`. `IntensitySource` gains
  `"expedited"`.

### Tests

- TS core: **65 passed** (was 48; +17 for v0.5 — preview,
  redact, output_path, retry/backoff, cancel/expedite/update/retry,
  row-level claim).
- MCP server: **8 passed** (unchanged at the protocol-stub level;
  the new tools' wire shape is covered by the underlying scheduler
  tests).
- `@ebb-ai/cli`: **21 passed** (was 13; +8 for Linux platform).
- Python: **75 passed** (was 56; +19 for v0.5 tick / cancel /
  expedite / update / retry / concurrency).
- **Total across the project: 169 passing.**

### Known limitations (planned for v0.6)

- Single-writer SQLite holds. WAL multi-writer is queued.
- Lenient deadline parser ("tomorrow 8am") not yet shipped; only
  ISO-8601 datetimes with timezone offset are accepted.
- Stuck-running detection is documented but not yet auto-recoverable;
  tasks stuck in `running > 1h` are reported but not auto-failed.
- Webhook delivery (`output: { webhook: "..." }`) deferred — file
  output and pull-by-id remain the v0.5 delivery modes.
- Python `pyebb` CLI deferred — operators use the TS `ebb` CLI.

## [0.4.0] — 2026-05-12

### Added
- **`@ebb-ai/cli`** — new package shipping the `ebb` binary. Five
  subcommands: `tick`, `install`, `queue list`, `receipts list`,
  `register-wake`. Cross-platform shell entrypoint for the v0.4
  always-on story.
- **`ebb tick`** — one-shot or `--daemon` mode. Opens the SQLite
  ledger, finds tasks whose `scheduled_for` has elapsed, dispatches
  via Anthropic/OpenAI adapters, writes the receipt. This closes the
  v0.3 gap where deferred tasks died with the MCP host process.
- **`ebb install --laptop | --server`** — macOS launchd plist
  generator. `--laptop` additionally drops a `laptop-wake.sh` helper
  that registers `pmset schedule wake` events 30s before each
  scheduled task. `--server` skips the wake step.
- **`ebb register-wake <task-id>`** — schedules a macOS wake event
  via `pmset` for a specific task. `--dry-run` prints the exact
  command without running it. Sudoers entry required for non-root
  invocation; the command shape is printed every time so it can be
  pre-authorized.
- **`@ebb-ai/core` v0.4:**
  - New `Scheduler.enqueueProviderCall(spec, opts)` method — persists
    a JSON-serializable provider-call task body. Closures still work
    via `defer()` but are still in-process-only; provider-calls
    survive restart.
  - New `Scheduler.tick(adapters)` method — drains due tasks
    persistently. Returns `{ inspected, dispatched, failed }`.
  - New types `ProviderCallSpec`, `TickResult`, `TickResultEntry`.
  - SQLite schema migration: added `body_json` column via idempotent
    `ALTER TABLE` so v0.3 DB files are picked up without manual
    intervention.
- **Platform abstractions** — `packages/cli/src/platform/macos.ts`
  ships `caffeinateWhilePending`, `pmsetScheduleWake`,
  `pmsetCommand`, `formatPmsetDate`, `launchdPlist`. `linux.ts` and
  `windows.ts` ship template generators (systemd / schtasks) as
  stubs; full Linux + Windows runtimes land in v0.5.
- **Five new example folders** — `examples/cline/`,
  `examples/continue/`, `examples/zed/`, `examples/windsurf/`,
  `examples/pi/`. Each ships a README + the host's native MCP-config
  shape (`mcp_settings.json` / `config.yaml` / native
  `context_servers` block / `mcp_config.json` / AGENTS.md skill
  stanza). Brings supported MCP-host count from 5 → 10.

### Fixed
- TypeScript SQLite store crashed at runtime with
  `ERR_AMBIGUOUS_MODULE_SYNTAX` because the `better-sqlite3` loader
  used CJS-style `require()` inside an ESM emit. Replaced with
  `import { createRequire } from "node:module"; const requireFn =
  createRequire(import.meta.url);`. Vitest tests passed (vite
  polyfills `require`); the production `dist/` binary did not until
  this fix.
- Wrong dashboard pnpm filter in `README.md` and `QUICKSTART.md`:
  `pnpm --filter ebb-dashboard dev` corrected to `pnpm --filter
  @ebb-ai/dashboard dev`.

### Changed
- `@ebb-ai/core` 0.3.0 → **0.4.0**.
- `@ebb-ai/mcp` 0.3.0 → **0.4.0**.
- `@ebb-ai/cli` initial release at **0.4.0**.
- Python `ebb_ai` stays at 0.3.0 in this drop; Python parity for the
  CLI and `tick()` method lands in v0.5 (see roadmap).

### Tests
- TypeScript core: **48 passed** (was 41; +7 for the tick / persisted
  provider-call path).
- MCP server: **8 passed** (unchanged from v0.3).
- CLI: **13 passed** (new package: 8 platform-macos snapshots, 4
  install dry-run / template, 1 tick env handling).
- Python: **56 passed** (unchanged in v0.4 per scope; v0.5 brings
  Python `tick` parity).
- Total across the project: **125 passing**.

### Known limitations (planned for v0.5)
- Linux + Windows install paths only emit a template; no live
  daemonization. Use the printed systemd unit / schtasks command
  as a starting point.
- `pmset schedule wake` requires sudo per call. Users must add a
  sudoers entry for the `ebb` binary or run `ebb register-wake`
  manually.
- Closure-based `defer()` tasks are still in-process only. v0.4
  intentionally only persists `provider_call` task bodies.
- Python port does not yet have a `tick()` method or a `pyebb` CLI.

## [0.3.0] — 2026-05-12

### Added
- **`recommend_window` — planning endpoint.** New MCP tool +
  `recommendWindow()` (TS) / `recommend_window()` (Python) library
  functions. Returns the optimal execution time for a task **without**
  committing to schedule it. Output includes the chosen window's
  intensity, carbon estimate, percent savings vs. running now, batch
  eligibility, three alternative windows, and a one-line
  human-readable reasoning string. Pure read-only — does not touch
  the queue.
- **Cursor example.** `examples/cursor/` with `mcp.json` stanza and
  install README. Cursor ≥ 0.45 speaks MCP natively.
- **Claude Desktop example.** `examples/claude-desktop/` with config
  template and troubleshooting guide.
- **`QUICKSTART.md`** — four steps, five minutes. Linked from README.
- **Copy buttons** on every code block on the marketing site
  (`apps/site/copy-buttons.js`).
- **Launch hero** in `README.md`: a single-glance `recommend_window`
  example showing the canonical JSON output.

### Changed
- `@ebb-ai/core` 0.2.0 → **0.3.0**, `@ebb-ai/mcp` 0.2.0 → **0.3.0**,
  `ebb-ai` (Python) 0.2.0 → **0.3.0**.
- MCP server now exposes **4 tools** (was 3): `get_grid_forecast`,
  `recommend_window`, `schedule_task`, `check_queue_status`.
- Site `architecture.html` system diagram: text overflow fix on
  SCHEDULER CORE and MCP SERVER boxes; updated tool count.
- Site `index.html` "Why it matters" section: corrected Batch API
  framing. **Batch is not faster** — it trades latency (24h SLA) for
  the 50% discount. Carbon and dollars are the primary pitch; latency
  is a third-tier side effect. Same correction applied in `README.md`
  and `packages/core-py/README.md`.
- Inline `<code>` now wraps long file-paths via `word-break:
  break-all` (was overflowing `.int-card` content).

### Tests
- TypeScript core: **41 passed** (was 26; +15 for `recommend`).
- MCP server: **8 passed** (was 6; +2 for `recommend_window` over the
  real MCP protocol).
- Python: **56 passed** (was 41; +15 for `recommend`).
- Total across the project: **105 passing**.

## [0.2.0] — 2026-05-12

### Added
- **Provider adapters.** `AnthropicAdapter` and `OpenAIAdapter` in
  `@ebb-ai/core/providers`. Each adapter exposes `dispatch()` for
  sync calls and `dispatchBatch()` for the vendor Batch API (50%
  discount, 24h SLA). SDKs are peer dependencies and imported lazily,
  so missing-SDK callers still get a clear error rather than a
  module-load crash.
- **SQLite-backed durable queue.** Opt-in via `new Scheduler({ dbPath })`.
  Every state transition writes through to an on-disk audit ledger;
  records survive process restart and can be reloaded with
  `Scheduler.listPersistedTasks()` / `Scheduler.loadPersistedTask()`.
- **Python port.** `packages/core-py/` ships a complete Python 3.11+
  package (`ebb_ai`) with `asyncio` scheduler, `aiosqlite` persistence
  from day one, and `AnthropicAdapter` + `OpenAIAdapter` mirrors. 41/41
  pytest cases passing.
- **Dashboard MVP.** `apps/dashboard/` is a Next.js 15 app router
  application with four pages (Home, Forecast, Plan, Queue), 6 grid
  regions, recharts visualizations, and live `/api/grid/[region]` +
  `/api/queue` endpoints. Mock fallback when no Electricity Maps key
  is set.
- **Site expansion.** `apps/site/` now ships `architecture.html` (SVG
  diagram + 8-step data flow), `roadmap.html` (v0.1 → v1.0 with
  versioned status pills), and `docs.html` (categorized GitHub-linked
  index).
- Real MCP-protocol smoke test using `InMemoryTransport`.
- `CHANGELOG.md`, `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, `CODEOWNERS`.
- `docs/spec/01-priority-and-deadline-fields.md` — draft proposal for
  upstream MCP spec engagement.

### Changed
- `@ebb-ai/core` bumped to **0.2.0**, `@ebb-ai/mcp` bumped to **0.2.0**.
- Public surface expanded with `AnthropicAdapter`, `OpenAIAdapter`,
  `TaskStore`, and the supporting types `BatchHandle`,
  `DispatchOptions`, `DispatchResult`, `ProviderAdapter`,
  `TaskStoreOptions`.

### Known limitations (planned for v0.3)
- Scheduler does not yet auto-route between sync and Batch paths based
  on deadline distance — adapters expose both, but the v0.2 scheduler
  still treats the task body as opaque. Wiring the routing decision
  into the scheduler is the lead v0.3 item.
- WattTime marginal-emissions feed is still pending.
- Multi-writer (multiple schedulers pointed at one DB) requires WAL
  mode; v0.2 SQLite store assumes single writer.

## [0.1.0] — 2026-05-12

### Added
- `@ebb-ai/core` — TypeScript core library: `Scheduler` class,
  `defer()` function, `pickBestWindow` helper.
- `@ebb-ai/mcp` — Model Context Protocol server exposing
  `get_grid_forecast`, `schedule_task`, and `check_queue_status`
  tools over stdio.
- Mock and Electricity Maps grid feeds with automatic fallback when
  no API key is configured.
- Carbon budget enforcement: `carbonBudgetG` in `DeferOptions` is now
  honored; tasks fail with `CarbonBudgetExceededError` when no
  in-deadline window meets the budget.
- ISO-8601 deadline validation: invalid or past deadlines throw
  `InvalidDeadlineError` at the scheduler boundary and the MCP
  request validator.
- Reference integrations for Claude Desktop, Claude Code, OpenClaw,
  and OpenAI Codex CLI in `examples/`.
- Static landing site under `apps/site/` (no JS, no framework).
- 24-week project plan in `ROADMAP.md`.

### Fixed
- (Pre-v0.1.0 engineering review.) Carbon budget was previously
  captured but unenforced; `schedule_task` accepted unparseable and
  past deadlines silently; Electricity Maps fetch had no timeout;
  README and landing page used a non-existent region code
  `"us-east"`; Claude Code install flow documented a config path the
  client does not read. All addressed before v0.1 ship.

### Known limitations (planned for v0.2)
- The MCP server schedules dispatch time but does not invoke the LLM
  itself. The agent calling the tool is expected to execute the
  prompt when the window arrives.
- Queue is in-memory; restarts lose state. SQLite-backed durable
  queue is planned for v0.2.
- No provider adapters yet for Anthropic Message Batches or OpenAI
  Batches APIs. Direct Batch routing lands in v0.2.
- Python port (`ebb-ai` PyPI) is a placeholder. v0.2.

[Unreleased]: https://github.com/tidegap/tidegap/compare/v0.37.2...HEAD
[0.37.2]: https://github.com/tidegap/tidegap/compare/v0.37.1...v0.37.2
[0.37.1]: https://github.com/tidegap/tidegap/compare/v0.37.0...v0.37.1
[0.37.0]: https://github.com/tidegap/tidegap/compare/v0.36.1...v0.37.0
[0.36.1]: https://github.com/tidegap/tidegap/compare/v0.36.0...v0.36.1
[0.36.0]: https://github.com/tidegap/tidegap/compare/v0.35.0...v0.36.0
[0.35.0]: https://github.com/tidegap/tidegap/compare/v0.34.2...v0.35.0
[0.34.2]: https://github.com/tidegap/tidegap/compare/v0.34.1...v0.34.2
[0.34.1]: https://github.com/tidegap/tidegap/compare/v0.34.0...v0.34.1
[0.34.0]: https://github.com/tidegap/tidegap/compare/v0.33.0...v0.34.0
[0.33.0]: https://github.com/tidegap/tidegap/compare/v0.32.0...v0.33.0
[0.32.0]: https://github.com/tidegap/tidegap/compare/v0.31.0...v0.32.0
[0.31.0]: https://github.com/tidegap/tidegap/compare/v0.30.0...v0.31.0
[0.30.0]: https://github.com/tidegap/tidegap/compare/v0.29.1...v0.30.0
[0.29.1]: https://github.com/tidegap/tidegap/compare/v0.29.0...v0.29.1
[0.29.0]: https://github.com/tidegap/tidegap/compare/v0.28.0...v0.29.0
[0.28.0]: https://github.com/tidegap/tidegap/compare/v0.27.0...v0.28.0
[0.27.0]: https://github.com/tidegap/tidegap/compare/v0.26.0...v0.27.0
[0.26.0]: https://github.com/tidegap/tidegap/compare/v0.25.0...v0.26.0
[0.25.0]: https://github.com/tidegap/tidegap/compare/v0.24.0...v0.25.0
[0.24.0]: https://github.com/tidegap/tidegap/compare/v0.23.0...v0.24.0
[0.23.0]: https://github.com/tidegap/tidegap/compare/v0.22.0...v0.23.0
[0.22.0]: https://github.com/tidegap/tidegap/compare/v0.21.0...v0.22.0
[0.21.0]: https://github.com/tidegap/tidegap/compare/v0.20.0...v0.21.0
[0.20.0]: https://github.com/tidegap/tidegap/compare/v0.19.0...v0.20.0
[0.19.0]: https://github.com/tidegap/tidegap/compare/v0.18.0...v0.19.0
[0.18.0]: https://github.com/tidegap/tidegap/compare/v0.17.0...v0.18.0
[0.17.0]: https://github.com/Vitalini/ebb-ai/compare/v0.16.1...v0.17.0
[0.16.1]: https://github.com/Vitalini/ebb-ai/compare/v0.16.0...v0.16.1
[0.16.0]: https://github.com/Vitalini/ebb-ai/compare/v0.15.1...v0.16.0
[0.15.1]: https://github.com/Vitalini/ebb-ai/compare/v0.15.0...v0.15.1
[0.15.0]: https://github.com/Vitalini/ebb-ai/compare/v0.14.1...v0.15.0
[0.14.1]: https://github.com/Vitalini/ebb-ai/compare/v0.14.0...v0.14.1
[0.14.0]: https://github.com/Vitalini/ebb-ai/compare/v0.13.0...v0.14.0
[0.13.0]: https://github.com/Vitalini/ebb-ai/compare/v0.12.0...v0.13.0
[0.12.0]: https://github.com/Vitalini/ebb-ai/compare/v0.11.0...v0.12.0
[0.11.0]: https://github.com/Vitalini/ebb-ai/compare/v0.10.0...v0.11.0
[0.10.0]: https://github.com/Vitalini/ebb-ai/compare/v0.9.0...v0.10.0
[0.9.0]: https://github.com/Vitalini/ebb-ai/compare/v0.8.3...v0.9.0
[0.8.3]: https://github.com/Vitalini/ebb-ai/compare/v0.8.2...v0.8.3
[0.8.2]: https://github.com/Vitalini/ebb-ai/compare/v0.8.1...v0.8.2
[0.8.1]: https://github.com/Vitalini/ebb-ai/compare/v0.8.0...v0.8.1
[0.8.0]: https://github.com/Vitalini/ebb-ai/compare/v0.7.1...v0.8.0
[0.5.0]: https://github.com/Vitalini/ebb-ai/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/Vitalini/ebb-ai/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/Vitalini/ebb-ai/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/Vitalini/ebb-ai/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/Vitalini/ebb-ai/releases/tag/v0.1.0
