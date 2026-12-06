# Tidegap interface redesign

Mockups: `design.html` in this folder (53 sections: the 52 fixed ids in the fixed order, then `design-system`). One Light / Dark switch at its top changes every mockup.

Status: chosen by the owner on 2026-12-05; the seven open questions at the end are all answered yes. The build plan is `docs/plans/2026-12-06-ui-redesign.md`. "R n", "D n", "Fable n" and "Opus n" below cite working notes that are not in this repository; the plan carries the decisions they hold. All names, accounts, paths and numbers in the mockups are invented.

## The idea

1. Tidegap opens on what needs you, in a fixed order: the one reason tasks will not run, failures with their cause, new results with their last lines, late work grouped by cause; the queue comes after, folded by day with counts.
2. The page is one window with three columns: the views on the left, the list in the middle, and the task or job you opened on the right, so twelve results are read with `j` and `k` without closing anything.
3. Every list is built for 200 rows: groups with counts, collapsed days, same-hour buckets, a filter that stays visible, search over the whole history, and paging.
4. Each kind of thing draws its own content: a model task, a Claude Code run, a shell command, a job's run, a batch task, a job in each state, a channel in each setup state, an access token in each state.
5. The look is calm paper and ink with one indigo accent that means "yours to act on"; the five grid colours appear only for the grid, every action is a word, and an action that is not possible now stays visible, grey, with its reason as text.

## Requirements, and where the design meets them

| Requirement | How | Mockups |
|---|---|---|
| Real volume | Groups with counts, collapsed days, "10 tasks at 21:00" buckets, failures with one cause merged, "Show N more", sticky day headers, filter and day jumps that stay on top, search over all finished tasks, paging by 1,000 in the Journal and by 50 in Jobs. Live events never move a row: they collect in a "3 new events · Show" pill. | `agenda-many`, `journal-find`, `jobs-many` |
| Light and dark | Two token sets, each checked for contrast (table below); dark is not an inversion: its accent, bands and surfaces have their own values. | every mockup, switch on top |
| One width, one right edge | Every form is one 480 px column; labels above; a pair of fields splits the column evenly; no field has its own width. | `job-new-prompt`, `job-new-command`, `job-cadences`, `settings-channels`, `apps` |
| System elements not redrawn | macOS window chrome, menus, submenus, tooltips, sheets, notifications and the native Settings form are drawn as macOS draws them, with the system blue highlight; date and time fields are the system pickers, shown with 24-hour values. | `mac-*`, `reschedule` |
| Own steps and states per entity | Task detail differs by runner and status (10 mockups); jobs by cadence and state (12 states); channels by setup state; tokens by state. | `task-*`, `jobs`, `job-cadences`, `telegram`, `settings-channels`, `apps` |
| Plain words | No tick, dispatcher, daemon, ledger, mcp, quota reset, enqueued, task ids in the open; commands only as copy chips under a plain sentence, or under Details. | all |
| Unavailable = visible, disabled, with the reason | Grey button plus a visible reason line on the page, a grey second line in the Mac menu, a reason line in the extension. Never-applicable acts are not drawn; a line says where they live when it helps. | `row-menu`, `jobs`, `job-run-now`, `task-batch`, `mac-menubar`, `extension-popup` |

## Structure

```
Mac menu bar item ── left click ──► Mac window (title "Tidegap", subtitle: clean window · region · N need you)
      │ right click                         │
      ▼                                     ▼  the page (same in the Mac window and a browser tab)
  menu: needs-you lines,           ┌────────────┬──────────────────────────┬───────────────────────┐
  Open, Jobs ▸, Notifications      │ Sidebar     │ List                     │ Pane (opens on click) │
  and Grid…, App Settings…,        │ search  /   │ view title, filter       │ task or job:          │
  Launch at Login, Quit            │ Agenda  4   │ groups with counts       │ Previous / Next       │
                                   │ Journal 12  │ rows: words as actions   │ result or error first │
  native: App Settings window,     │ Jobs     3  │ right-click = row menu   │ acts, sections,       │
  sheets, notifications            │ Timeline    │                          │ Details folded        │
                                   │ ─────────── │                          │                       │
                                   │ Tasks run ● │ toasts: sidebar foot     │                       │
                                   │ Claude 72%  │                          │                       │
                                   │ Settings    │                          │                       │
                                   │ Shortcuts ? │                          │                       │
                                   └────────────┴──────────────────────────┴───────────────────────┘
Widths: ≥ 1100 px: sidebar 208 + list + pane 440–520.  720–1100 px with a pane: the sidebar folds to a 64 px
rail with words under the icons.  < 720 px (narrow, ~420): one column; bottom bar with five labelled tabs
(Agenda, Journal, Jobs, Timeline, Settings); a task opens full width with Back, Previous, Next.
```

- **Views** (sidebar): Agenda (default; the "Needs you" block, then Running, then days), Journal (finished tasks, search, filters, paging), Jobs (grouped by health; the job pane holds its runs; Edit opens the form in the main column), Timeline (72-hour curve plus the waiting list), Settings (its own short navigation: General, Grid region, Run limits, Notifications, Browser extension).
- **Pane** replaces the drawer: no scrim, the list stays usable, Previous and Next walk the list, "Open full width" for long results. Opening an unread task marks it read.
- **Sidebar foot**: "Will tasks run?" status (opens the readiness dialog), the Claude limit (opens the limits panel), Settings, Shortcuts. Toasts appear over this foot, never over rows.
- **Popovers at the element** replace centred dialogs for the row menu (right-click, ⋯, `.`), Move… (Later presets and Pick a time), filters, the limit-cell editor. Real dialogs stay for confirmations, readiness and shortcuts.
- **Agenda strip**: a thin 72-hour band ribbon under the Agenda title with "clean now until 17:00" and a link to the Timeline.
- **Mac window**: the page in a plain window, no native sidebar or toolbar (decision 5). The native side adds what a web view cannot: saving downloads, the theme before first paint, the menu bar and notifications.
- **Extension**: same functions, the page's look and words, "Preview" mark kept.
- **Caller rights**: a caller that may not open Settings sees no Settings link; an extension token never sees Reply, job editing or Settings; the "Browser extension" section in the Mac window lists tokens and shows Create as grey with "works in a browser only".

## The scenarios

**1. First run and setup**
1. Install the CLI and the plugin as today. Launch the Mac app: the window says "Connecting to Tidegap… Setting up this Mac's access. There is nothing to copy." (`mac-first-run`). Or run `tidegap ui`: the browser opens the page.
2. The page opens on the fresh Agenda: "Nothing waiting." with three steps: Copy the `/tidegap:defer` line, New job, Change region (`agenda-empty`).
3. The Mac app asks once in a sheet "Open Tidegap at login?"; if macOS needs approval, a second sheet offers Open Login Items (`mac-first-run`).
4. If tasks cannot run, a red banner says "Tasks will not run: Tidegap's background service is not running on this Mac." with Start it; the sidebar status says the same (`not-ready`). "Why?" opens the readiness dialog with the permanent fix as a copy chip (`readiness`).
5. Optional: Settings › Grid region (`settings-region`), Notifications › Telegram (`telegram`), Claude limits › Connect Claude Code (`usage`), Settings › Browser extension (`apps`).

**2. Queue one task for later and read its result**
1. In Claude Code: `/tidegap:defer summarize my notes --by tomorrow 9am`.
2. The task appears under Tomorrow with its hour and band, "03:00 very clean"; the day header names its cleanest hour (`agenda`). Its pane says "Why 03:00: the cleanest hour before the deadline" (`task-scheduled`).
3. At 03:00 it moves to Running with its elapsed time (`agenda`, `task-running`).
4. It finishes: a macOS notification "Task completed" with the start of the result (`mac-notifications`); the row moves to the top of the Agenda under "Needs you" as "New result" with its last lines (`agenda`).
5. Click the row (or Reply): the pane shows the result first, the receipt in one sentence with "signed ✓", and "From" with the resume command as a copy chip (`task-completed`). Opening marks it read; `j` goes to the next new result.

**3. Make a job, pause it, run it now, edit it, read its runs**
1. Jobs › New job (`jobs`). The form opens in the main column (`job-new-prompt`).
2. Title "Summarize inbox"; Runs: A prompt; Prompt; Runs on: Claude Code · sonnet-4-5; Tools: None; Repeats: Weekdays; Only between 00:00 and 08:00; Time zone pre-filled. The sentence "Runs every weekday between 00:00 and 08:00, at the cleanest hour." shows under When; the footer shows "First run Mon 7 Dec 03:00 · very clean" (`job-new-prompt`, `job-cadences`).
3. Save job: back to the list, toast "Job saved. First run Mon 03:00." (`toasts` pattern).
4. Pause on the row: the row moves to "Paused and ended" ("Paused by you"). Resume: back to Planned with its next run (`jobs`).
5. Run now: toast "“Summarize inbox” runs once more within 5 minutes. Its planned run Mon 03:00 stays." If a run is running, the button is grey with "A run is running now" before any press (`job-run-now`).
6. Click the job: the pane shows its runs with outcome, grams, receipt and what each said; Show 20 older; Edit opens the form with its values (`job-history`).
7. A command job adds the command with the trust note, secrets by name with their state and the copy line for a missing one, and the optional summary step (`job-new-command`).

**4. A task fails and is retried**
1. macOS notification "Task failed" with the cause in one line and Retry (`mac-notifications`).
2. In the Agenda, under "Needs you", the row shows the cause in one line with Retry and Dismiss; failures with one cause are one row with "Retry 3" (`agenda`, `agenda-many`).
3. The pane: the plain sentence, "Tidegap tried twice", Retry next to it; attempts below; the provider's message folded (`task-failed`).
4. Retry on a model task: toast "“…” runs within 5 minutes." Retry on a command task: "Run the command again?" shows the command and folder; Keep or Run again (`task-failed-command`).
5. A job's run has no Retry: its pane says when the job tries again and how close it is to pausing itself, with Open job and Run the job now (`task-job-run`). After three failures the job shows "Paused itself after 3 failed runs in a row: …" under Needs you in Jobs, with Resume (`jobs`).

**5. A task asks a question and the person answers**
1. The new result in "Needs you" shows the result's last lines, so the question is visible without opening (`agenda`).
2. Reply on the row opens the pane with the reply box focused at the end of the conversation (`task-reply`).
3. Type, Send or ⌘↵: toast "Reply queued · starts within 5 minutes."; the pane opens the new task ("Reply: …", "starts within 5 minutes"); it is not counted as late (`task-reply`).
4. Its result arrives like any task, as a new result in Needs you and in the Journal. No reply box exists for a failed, cancelled or command task, or in the extension.

**6. Pair Telegram**
1. Settings › Notifications › Telegram › Open (`settings-channels`).
2. Three steps, paste the token, Connect; the token is checked, saved, never shown again (`telegram` 1).
3. The QR code, the code, the command and the link with Copy, and the time left (`telegram` 2). Scan, press Start in Telegram.
4. "Connected · Paired with @lena_k · Listening ✓"; Send test message (`telegram` 3).
5. A problem shows its sentence and one fix: Check again, Start listener (`telegram` 4). Disconnect asks first with "Also delete the bot token" (`confirmations`).

**7. Check the grid and the usage**
1. The Agenda strip shows "Grid FR · clean now until 17:00" and the 72-hour ribbon; each day header names its cleanest hour (`agenda`).
2. Timeline: the curve with bands, Now, deadlines, markers with counts; the list below says why each hour was picked; a sample source is said above the chart (`timeline`).
3. The sidebar foot shows "Claude 5h · 72% · Resets 16:30"; click opens the windows, Codex and Show spend (`usage`).
4. Settings › Grid region changes the region (`settings-region`). The Mac tooltip and the extension popup show the same clean-window line (`mac-menubar`, `extension-popup`).

**8. Find one old task among thousands**
1. Journal (or `/` from anywhere): type "inbox summary" (`journal-find`).
2. Job: Inbox summary – work; Date: Last 7 days or a range.
3. The matches show by day with the words marked: "4 matches in 20,412 finished tasks". Click one to read it in the pane (`journal-find`, `journal`).
4. Without a search the list ends with "Showing the newest 1,000 of 20,412 · Load 1,000 older · Jump to a date…" (`journal-find`). A job's runs are also in its pane with Show older (`job-history`).

**9. Set a key or a limit**
1. A missing provider key shows in the readiness dialog: "3 Gemini tasks cannot start: there is no Gemini key." with the key name and the file path as a copy chip (`readiness`). There is still no key field on the page.
2. A job secret: its form and its row say "MAIL_PASSWORD is not set" with the copy line `tidegap jobs secrets set MAIL_PASSWORD` (`job-new-command`, `jobs`).
3. Run limits: Settings › Run limits, click a value, type "45m", Save; or No limit (warning first) or Use default; a refused value shows the server's sentence under the field (`settings-limits`). A job's own limits are under "Limits" in its form (`job-new-prompt`).

**10. The Mac app: see what needs attention**
1. The menu bar item: nothing when all is well, "2" when two need you, "!" when tasks will not run, "?" with its cause in the menu, "off" (`mac-menubar`).
2. The tooltip lists the same lines (`mac-menubar`).
3. Left click: the window opens on the last view, the Agenda by default, with Needs you on top (`agenda`).
4. Right click: "2 need you ▸", "12 new results…", "Next run 15:00"; Jobs ▸ with problem jobs first, each with Run Now, Pause, the last run and Edit on Page…; a grey Run Now carries its reason (`mac-menubar`).
5. A failed task arrives as a notification with Retry (`mac-notifications`).

## What changed and why

`[S]` = needs a server change (named). Remarks: "R n" = section 7 item n of the spec; "D n" = section 7 decision n; "Fable n" / "Opus n" = the review items.

| Change | Type | Reason | Answers |
|---|---|---|---|
| Four tabs + top bar → sidebar with counts (Agenda, Journal, Jobs, Timeline), status, Claude limit, Settings, Shortcuts | moved | Counts and state stay visible at every width; no four-shape top bar; search gets a place | R 1, R 11, Fable 26 |
| "Needs you" block: failed (with cause), new results (with last lines), late (grouped by cause); "Mark N read", "Dismiss N", "Retry N" | added, merged | The first screen answers "what needs me"; results that ask a question are visible | D 8, R 1, R 4, R 7, Fable 1, 2, 22, Opus 4, 6 `[S]` result/error preview in list answers; needs-you count and groups; bulk read/dismiss/retry |
| Drawer over a scrim → reading pane with Previous / Next; rail under 1100 px | changed | Read twelve results without closing; list stays usable | R 12, Fable 4 |
| Dispatcher pill + two banners + "Start dispatcher" → one status "Tasks run / may not run / will not run", one banner, one button "Start it", "Why?" dialog | merged, renamed | One fault, one name ("background service"), one fix | R 2, Fable 6, Opus 1, 5 `[S]` new readiness sentences without tick/daemon; problem list with fix kind |
| "due now · runs on the next tick" next to a time → one status word + one time; "within 5 minutes" | renamed | No contradictory status | R 3, Fable 7, Opus 3 `[S]` due line text |
| Run now on a row while tasks cannot run: visible, grey, "Tasks cannot run now" | changed | No act that does nothing | Fable 6, Opus 5 `[S]` reason on action |
| Every action: `{allowed, reason}`; grey with visible reason; never-applicable not drawn | added | Rule of section 8 | D 2 `[S]` actions carry reasons in task and job APIs, the Mac menu and the extension |
| Hover icons ▶ ⏲ ✕ → words (Run now, Move…, Cancel); right-click menu at the row; `.` key | changed | No icon without a word, no hover-only act, menu at the pointer | R 9, Fable 15, Opus 8, 9 |
| Later… + Reschedule… → one "Move…" popover (presets, then Pick a time with three ways) | merged | One wish, one act | R 9, Fable 14 |
| "After limit reset" reason: a CLI command → "Tidegap does not know when your limit resets… Connect it"; available with its time when the reset is known | changed | No terminal answer where the page knows | Fable 16, Opus 18 `[S]` preset uses the usage reading; new reason text |
| Reschedule date/time: browser bubble and 12-hour time → system pickers with 24-hour values, error under the field, Move grey with reason, preview line | changed | One time format; no bubble over buttons | Fable 13, Opus 19 |
| Detail: one template → per runner and status (model, Claude Code, command, job run, batch, cancelled) | changed | A command is not a chat; a cancelled task says why it has no acts | R 6, Fable 9, Opus 14, 25 |
| Failure: raw error first → plain sentence, "tried twice", what helps; raw message folded | changed | Say what happened and the next step | Fable 8, Opus 15 `[S]` failure classes mapped to plain sentences (rate limit, not signed in, exit code, timeout) |
| "Why this hour" sentence on a waiting task | added | The schedule explains itself | Fable 7 `[S]` sentence and "% cleaner than now" |
| Reply button + reply box → the box only, at the end of a top-to-bottom conversation; the row's Reply focuses it | merged | One way to reply; read in order | R 12, Fable 10, Opus 16 |
| Replies and Run now tasks never shown as "late" | changed | A sent reply does not land in Needs you | R 12, Fable 10, Opus 6 `[S]` overdue rule excludes tasks due "now" until two checks pass with the service running |
| Origin "mcp · <home folder>/…" → "From: the Claude Code session … in river-studio" + resume copy chip; path under Details | changed | Name the session, hide paths | Fable 28, rule 8 `[S]` session label (folder name and session title when known) |
| Attachments: Download that fails in the Mac window → Save via a native save dialog; until then grey with "Saving works in the browser" + Open in browser | changed | No button that does nothing | D 7, Fable 27 `[S]` Mac app (WKDownloadDelegate) |
| Journal: three selects + 1,000 cap → search, Status / Job / Date / Runner buttons, "New only", Mark all read, paging, "Jump to a date" | changed, added | Find a task among 20,000 | D 1, R 7, Fable 23, Opus 10 `[S]` search (title, prompt, job, date; result text second), job and date filters, cursor paging, total count |
| Rows show the first or last line of the result or error | added | "What did it say" without a click | R 4, Fable 2, Opus 25 `[S]` preview field |
| Titles: cut at 45 characters → full row width; pane title wraps | changed | Tell long titles apart | R 4, Fable 3, Opus 7 |
| Same-hour bucket "10 tasks at 21:00", "Show N more", collapsed days with counts, day jumps, live-update pill | added | Volume without a wall of rows; nothing moves | R 7, D 8, rule "nothing moves" |
| Day header "null" → "forecast not available yet" | fixed | Product bug shown correctly | R (bugs), Fable 20, Opus 2 |
| Timeline: legend-only bands → bands behind the curve, hollow markers for "within 5 minutes", "why this hour" column, source sentence above | changed | The chart explains itself; mock source in words | Fable 24, Opus 23 |
| Agenda ribbon (72 h bands) | added | Clean window at a glance without a tab | Fable 24 |
| Jobs: 128 px cards with four buttons → 46 px rows grouped Needs you / Running / Planned / Paused and ended; problem line with fix; fixed button places | changed | Health at a glance, 200 rows | R 7, Fable 11, Opus 11, 12 `[S]` state group per job |
| Guarantee "runs at least every 24 h, never sooner than 12 h…" → "Every day" / "Runs about every 6 hours…" | renamed | Plain words | Fable 11, Opus 12 `[S]` guarantee text |
| History and Edit drawers → one job pane (runs, Run now, Pause, Edit); Edit opens the form in the main column | merged | One place per job | Fable 29 `[S]` run count and total carbon |
| Jobs at 200: one-line rows, filter, state buttons with counts, Planned paged by 50, "what it runs and where" | added | Look-alike names stay apart | R 7, Opus 11 |
| Job form: mixed widths, ISO dates, raw zones, errors before typing → one 480 px column, segmented controls, three questions, limits folded, first run in the footer, errors after leaving a field or Save, "Fix 3 fields to save" next to Save | changed | Fields of one width; Save says why it is off | R 8, Fable 12, Opus 13 |
| Time zone shown as "Paris (CET) · this Mac" | renamed | No "Etc/GMT+3" | Fable 12 `[S]` zone display names |
| Job form templates in "No jobs yet" | added | A faster first job | scenario 3 (client only) |
| Settings: one 2,400 px page → five sections with their own navigation and state | changed | Telegram in one click | R 10, Fable 17, Opus 20 |
| Theme switch System / Light / Dark in Settings › General | added | Light by day while the Mac stays dark | D 3 `[S]` theme setting stored by the server, read before first paint (Mac app passes it to the window) |
| Region card: two regions and a flag sentence → one answer + one search list; overridden = grey with reason; zone code explained in words | changed | One region on screen | R 10, Fable 18, Opus 21 `[S]` region display names (e.g. "Mid-Atlantic US, PJM") |
| Run limits table: monospace "not set Edit" × 28 → value + source per cell, cell is the button, popover editor, cards when narrow | changed | Readable, works at 420 px | Opus 22 |
| Channels: ten cards in a grid → one list, connected first, not-set-up as one line; Daily summary at the top of Notifications | changed | Weight follows use | Fable 17, Opus 20 |
| "This computer" card | removed | Empty card; one line says where desktop notifications live | D 7 |
| "Apps" top-bar button → Settings › Browser extension, "Connect the browser extension", "Create access token" | moved, renamed | Named for what it does | D 7 `[S]` "last used" per token |
| Settings link for a caller who cannot open Settings | removed | Rule of section 8 | D 7 |
| Toasts bottom centre → sidebar foot (above the bottom bar when narrow) | moved | Never cover rows and buttons | Fable 25 |
| One green for unread, running, completed, active, clean, primary → indigo accent for act/unread/selection; neutral for completed and running; green-to-red only for the grid | changed | Colour carries one meaning | R 11, Fable 19, Opus 24 |
| Card border + row dividers → tonal surfaces, hover rows, no dividers | changed | Not the dated look | R 11 |
| Keyboard: `m` = Move (Later and Reschedule), `.` = row menu, `f` = filter, `⌘Z` = undo the last Cancel or Move; `r` kept as an alias of Move | changed | Merged acts, a mouse path for each key | rule (accessibility) |
| Mac menu bar: queue size → needs-you number, "!" , "?" with three causes, "off" | changed | Shows what needs the person | D 5, D 7 `[S]` one needs-you count shared by page, Mac, extension; Mac `Format.swift` three "?" texts |
| Mac menu: needs-you lines on top, Jobs ▸ with problem jobs first, "All 12 Jobs…", grey Run Now with reason line; "Integrations…" → "Notifications and Grid…"; "Settings…" → "App Settings…" | changed | One click to the problem; two settings no longer share a name | D 2, D 5 |
| Mac notification for a failed job run with Open | added | A job's run has no Retry | D 2 |
| Mac window states: six causes with their own words and act | changed | "?" split | D 7 |
| Extension: new look, shared words, reason lines, skeleton, error states with one button | changed | One word list | D 6 |

## Words

Texts marked `(server)` come from the server today; `(server, new)` is proposed new server text; the rest is page, Mac or extension text.

### Sidebar, status, top
- Sidebar: Tidegap · Search tasks `/` · Agenda · Journal · Jobs · Timeline · Settings · Shortcuts `?`
- Timeline item hint: "clean now" / "cleanest 03:00"
- Status: "Tasks run · Checked 2 min ago" · "Tasks may not run · Last check 42 min ago" `(server)` · "Tasks will not run · Background service is off · Start it" `(server, new)` · "Disconnected · Retrying in 4 s"
- Claude limit: "Claude 5h · 72% · Resets 16:30" · "Claude 5h · 72% · old · Reading from 13:40, 52 min ago" · "Claude limits · No reading yet · Set up" · "Claude limits ? · Could not read them"
- Mac window subtitle: "Clean now until 17:00 · FR · 4 need you" · "Tasks will not run · 23 waiting" · "Disconnected, retrying" · "Reconnecting…" (Mac, new format)
- Narrow top: "Tasks run", "Claude 72%"; bottom bar: Agenda, Journal, Jobs, Timeline, Settings

### Banners and connection
- "Tasks will not run: Tidegap's background service is not running on this Mac." / "23 waiting tasks and 4 jobs wait for it. Start it here; it runs until the Mac restarts." · Start it · Why? `(server, new)`
- "Disconnected, retrying…" / "The page lost its link to Tidegap at 14:31. Tasks still run in the background. Changes are off until it is back." · Retry now
- "Could not refresh. Showing the list as of 14:31." · Retry
- "Sample curve: synthetic, not a measurement." / "The hours below are not real grid data. Settings › Grid region says how to get live data."
- "3 new events · Show"

### Agenda
- "Agenda" · "23 waiting · next run 15:00" · "Nothing waiting" · Filter · "Filter by title, job or runner"
- Strip: "Grid FR · clean now until 17:00 · next 72 h · Timeline"
- Groups: "Needs you" (sub-heads at volume: "Failed · 5", "New results · 20", "Late · 4") · "Running" · "Today · Sat 5 Dec · 5 · cleanest 15:00 very clean" · "Tomorrow" · "Mon 7 Dec" · "Later · 6 · 12 to 20 Dec" · "forecast not available yet" `(server)`
- Group acts: "Mark 2 results read" · "Mark 20 results read" · "Dismiss 5 failures" · "Show 1 more today" · "Show 18 more results" · "Show 10" · "Show 4" · "Show 6 more tomorrow"
- Row tags: Failed · New result · Late 3 h · Job run · Repeats daily · "Next in series · not queued yet" · Batch · "Same cause · 3 failed"
- Row acts: Retry · Retry 3 · Dismiss · Reply · Mark read · Open running task · Open job · Run now · Move… · Cancel · Show 3
- Row lines: "Waits for “…”, which has run for 95 min. Due tasks start when it ends." `(server, new)` · "Late because tasks cannot run · oldest due 11:06" `(server, new)` · "In a provider batch · answer by Mon 09:00" · "a reply starts within 5 minutes, not at a clean hour" · "cleanest hour before today 23:59" `(server, new)`
- Bucket: "10 tasks at 21:00 · Tag new issues, Inbox summary – personal, Weekly digest, and 7 more"
- Jobs line: "Jobs: 4 active, all ran last night · next Nightly report at 02:00 · Jobs"
- Disabled reasons: "Tasks cannot run now" · "Offline: no change can be sent" `(server, new for the first)`
- Empty: "Nothing waiting." / "Your agents hand Tidegap work that can wait. Tidegap runs it at the cleanest hour of your grid before its deadline and keeps a carbon receipt." / 1 "Queue a task from Claude Code" "Type this in any Claude Code session. Other agents use the schedule_task tool." `/tidegap:defer summarize my notes --by tomorrow 9am` Copy / 2 "Or make a job that repeats" "A prompt or a command every day or week, each time at the cleanest hour." New job / 3 "Check your grid" "France (FR), chosen from your time zone. Live data." Change region / "Later, when you want it: notifications on your phone · Claude limits in the sidebar · the browser extension."

### Loading and errors
- "Loading…" (skeleton rows under real headers)
- "Could not load finished tasks." / "Tidegap answered with an error. Nothing changed." · Retry
- "This task is not here." / "It may have been removed, or the link comes from another Tidegap setup." · Back to the Agenda
- "Could not load this task." / "Tidegap did not answer. Nothing changed." · Retry · Close

### Timeline
- "Timeline · France (FR) · grams of CO₂e per kWh · next 72 hours" · "Source: ENTSO-E, live · updated 14:00" `(server)` · "Now 14:32"
- Legend: very clean · clean · average · dirty · very dirty · "● waiting tasks, number = tasks in that hour · ○ starts within 5 min, not at a clean hour · ┃ deadline"
- "Waiting, by run time · 23 · selected: Sun 03:00 · 6 tasks" · "Show 4 more at Sun 03:00"
- "No tasks in the next 72 hours." · "Forecast unavailable. The list below is still current." `(server)` · "No waiting tasks."

### Journal
- "Journal · 20,412 finished · 11 new" · Mark all read · "Search titles, prompts, jobs and results" · "Status: All" · "Job: Any" · "Date: Any" · "Runner: Any" · New only · Clear filters
- Date menu: Today · Yesterday · Last 7 days · Last 30 days · "Or between"
- "4 matches in 20,412 finished tasks" · "That is all 4 matches. Search covered all 20,412 finished tasks."
- "Showing the newest 1,000 of 20,412 finished tasks." · Load 1,000 older · Jump to a date…
- Row: "Cancelled by you" · "nothing ran"
- Empty: "Nothing finished yet." / "Each task lands here when it ends, with its result, its errors and its carbon receipt. New results also show at the top of the Agenda." · "3 tasks wait in the Agenda"
- No match: "No task matches these filters." / "Nothing failed with “invoice larch” in its title, prompt, job or result. Search covers all finished tasks." · Clear filters

### Task pane
- Header: Previous · Next · "2 of 14 today" · Open full width · Close
- Status words: Waiting · Running · In a provider batch · Completed · Failed · Cancelled
- Lines: "runs today 15:00" · "must finish by today 23:59" · "since 12:57 · 95 min" · "sent 09:10 · answer by Mon 09:00" · "ran today 13:02 · 41 min" · "today 07:36 after 2 tries" · "by you on this page, today 14:06 · nothing ran, no carbon" · "starts within 5 minutes" `(server, new: replaces "due now · runs on the next tick")`
- Why: "Why 15:00: it is the cleanest hour between now and the deadline, 34 g/kWh, 58% less than now. Estimated 0.4 g CO₂e." `(server, new)`
- Acts: Run now · Move… · Cancel · Cancel task · Reply · Copy result · Copy error · Copy output · Copy prompt · Copy title · Copy command · Mark unread · Mark read · Retry · Run again… · Open job · Run the job now · Dismiss · Stop series…
- Lines about acts: "Run now and Move are off while a task runs." · "Already sent to the provider" · "No Retry on a job's run: the job retries by itself. Next try 05:42, before 08:00. This is failure 1 of 3; after 3 in a row the job pauses itself." `(server, new)` · "Run now, Move, Retry and Reply are gone: a cancelled task does not run again. To do this work, ask the agent to queue it again; you can copy the prompt below."
- Sections: Prompt · Schedule (Runs, Must finish by, Not before, Grid, Runs on) · From · History · Details · Result · Attachments · Carbon receipt · Conversation · Attempts · The provider's message · Command · Output · Summary · Progress · "Show all 38 lines" · Show numbers
- Batch: "Anthropic runs this in its Batch service: about half the price, an answer within 24 hours. Tidegap checks for the answer every 5 minutes; nothing waits on you."
- Running: "The prompt is hidden while the task runs. It shows here when the run ends." `(server)` · "3 new lines" · "Ran in a copy of the session “billing-cleanup” in river-studio." `(server)`
- From: "A Claude Code session in river-studio, today 13:40" · "Back to the session that queued this task: run this in a terminal." · `claude --resume 5e55a0b1` Copy
- Receipt: "Ran 13:02 in France (FR) at 31 g/kWh · 2.1 g CO₂e, 9% under the estimate · signed ✓" `(server values)` · "unsigned" · "mock (synthetic, not a measurement)" `(server)`
- Attachments: Open · Save · "Expired: files are kept 7 days" · "Not attached: this file type is not kept" `(server)` · Mac before native save: "Saving works in the browser" · Open in browser
- Failure sentences `(server, new)`: "OpenAI refused the request: too many requests this minute." + "Tidegap tried twice, 30 minutes apart. This limit clears in a minute or two; Retry runs the task within 5 minutes." · "Claude Code is not signed in on this Mac." + "Sign in once in a terminal; the job's next run then works." `claude login` · "The command stopped with exit code 2." + "Its last line: “…”" · Attempt lines "Attempt 1 · too many requests (temporary)"
- Reply: "Conversation · 2 turns" · You · Model · "Reply to continue…" · "Same model, with this conversation. Starts within 5 minutes." · Send ⌘↵ · "A reply runs at the next check, not at a clean hour: you are waiting for it." · "Open the earlier task"

### Move (Later and Reschedule)
- "Move “…”" · One hour later · Tonight · Tomorrow morning `(server presets with times)` · "After the Claude limit resets" · reason: "Tidegap does not know when your limit resets: Claude Code does not share its limits yet. Connect it" `(server, new)` · Pick a time…
- "These choices never move a task earlier. You can undo a move for 5 seconds."
- Pick a time: Exact · Cleanest that day · Cleanest before · "Runs at this exact time. No carbon choice." · "Tidegap picks the cleanest forecast hour of that day." · "Tidegap picks the cleanest hour between now and this time; it becomes the new deadline." · Day · Time · Finish by · "Runs Sun 6 Dec at 03:00 · very clean 31 g/kWh" · Cancel · Move
- Errors `(server)`: "That time has passed. Pick a time after 14:32." · "That day is over. Pick a later day." · reason by Move: "Move needs a later time"

### Row menu
- Open ↵ · Run now n · Move… m · Copy title · Cancel this run c · Stop series… ⇧C ("Asks first. Ends the daily repeat.") · Retry ("The job retries its runs. Next try 05:42.") · Run the job now · Open job "Nightly report" · Mark read u · Dismiss ⌫ · Copy command · Cancel c
- "Tasks cannot run now: the background service is off." · "A command task runs at the time it was given. It cannot be moved, run early or replied to."

### Confirmations (Keep is always the way back)
- "Stop this series?" / "“…” will not repeat. Its waiting run at 16:00 is cancelled too. Earlier results stay in the Journal." · Keep · Stop series
- "Remove the job “…”?" / "Its 2 waiting runs are cancelled. Its 214 finished runs stay in the Journal. This cannot be undone." · Keep · Remove job
- "Discard your changes?" / "You changed Repeats and Window in “…”. Closing now loses them." · Keep editing · Discard
- "Revoke “Chrome on this Mac”?" / "Its access token stops working on its next request. To use the extension again, connect it again for a new token." · Keep · Revoke
- "Disconnect Telegram?" / "Tidegap stops sending to @river_tidegap_bot and stops reading its commands." · "Also delete the bot token" / "You will need a token from @BotFather to connect again." · Keep · Disconnect
- "Run the command again?" / "Within 5 minutes Tidegap runs this on this Mac, as you:" · Keep · Run again
- Kept from today: Remove a channel, Change the Telegram token (when paired), Remove the Telegram token: same pattern (name, effect, Keep).

### Toasts
- "Cancelled “Nightly report”." Undo (5 s bar) · "Kept “Nightly report”." · "Moved to Sun 6 Dec · runs 03:00." Undo
- "“…” runs within 5 minutes." · "“…” is set to run now, but tasks cannot run: the background service is off." Start it
- "Reply queued · starts within 5 minutes." · "Job saved. First run Mon 03:00." · "“Weekly digest” runs once more within 5 minutes. Its planned run Mon 03:00 stays." · "“Weekly digest” will run once more, but tasks cannot run: the background service is off." Start it
- Refusals: "<Action> failed: <server sentence>. Nothing changed." e.g. "Run now failed: a run of this job is already running. Nothing changed." `(server sentence)` · "Pause failed: this job ended 30 Nov. Nothing changed." · "Network error; nothing changed." · "The server could not apply it; nothing changed."
- Settings: "Test message sent." (one text for every channel) · "Copied." · "Revoked “…”."

### Shortcuts dialog
- "Keyboard shortcuts" · Move around: "j k next, previous row; the pane follows" · "↵ open in the pane · Esc close" · "1–4 Agenda, Journal, Jobs, Timeline" · "/ search · f filter this list" · ". open the row's menu" · "? this list" · The selected task: "n Run now" · "m Move… (Later or a time)" · "c Cancel · ⇧C Stop series…" · "u mark read or unread" · "R reply · ⌘↵ send the reply" · "⌘Z undo the last Cancel or Move" · "Every action here is also a button, in the row's menu (right-click or ⋯) and in the task's pane." · Close

### Jobs
- "Jobs · 12 jobs · 4 need you" · Filter jobs · New job · columns Job, Next run, Last run (200: Job, Repeats, Next run, Last run)
- Groups: Needs you · Running · Planned · Paused and ended (200: + Paused, Ended) · state buttons "All 200 · Needs you 6 · Running 2 · Planned 171 · Paused 14 · Ended 7" · "Sorted by next run" · "14 match" · "Show 6 more"
- Lines `(server, reworded)`: "Every weekday, 05:00–07:00 · Command" · "2 runs in a row failed: “calsync: token expired”. One more failure pauses the job." · "Paused itself after 3 failed runs in a row: Claude Code is not signed in on this Mac." · "MAIL_PASSWORD is not set, so its runs fail. Set it in a terminal:" `tidegap jobs secrets set MAIL_PASSWORD` · "Held by your Claude limit until 16:30, then runs before 08:00." · "Retry planned 14:42, before 16:00: the last run hit OpenAI's rate limit." · "Waiting to run: the Mac was off or asleep at 04:00. It runs at the next chance, before 06:00." · "3 runs left" · "Every day · ends after 14 Dec" · "on a failure it wakes Claude Code session 5e55a0b1 (set from Claude Code)" · "Paused by you on 2 Dec" · "Ended 30 Nov: its runs are done. An ended job can only be removed; its 12 runs stay in the Journal." · "last said: “…”"
- Next/last: "Mon, 05:00–07:00 · hour picked when the forecast covers it" · "running since 14:02 · 30 min" · "after 16:30" · "retry 14:42" · "next chance" · "none while paused" · "ended" · "ok today 05:02 · 2.1 g" · "failed today 05:12"
- Acts: Pause · Resume · Run now · Remove… · Edit
- Reasons `(server, new)`: "Resume it first" · "A secret is missing" · "Claude limit until 16:30" · "A run is running now" · "A run is running now (since 14:02). Two runs of one job never overlap." · "A run already starts at 14:35, within 5 minutes."
- Empty: "No jobs yet." / "A job runs a prompt or a command again and again, every day or week, each time at the cleanest hour of its window." · New job · "Morning inbox summary · A prompt to Claude Code · weekdays, 00:00–08:00" · "Nightly report from a script · A command, then a short summary · every day, 00:00–06:00" · "Or ask your agent: “check my mail every weekday morning”."
- Job pane: "Runs · 214 · 38.4 g CO₂e in all" · Planned · ok · "ok, late" · failed · "retried 02:30 ✓" · "Ran late: the Mac was asleep at 02:00." · Show 20 older · "209 older runs" · "No runs yet. The first run is planned Mon 03:00." `(server)` · "This job does not exist any more." · "Could not load the runs." Retry

### Job form
- "New job" · "Edit “…”" · back "Jobs" · sections: What it does · When · Until · Tell me · "Limits: from Settings · 30 min, 1 retry after 30 min, no budget"
- Labels: Title · Runs (A prompt · A command, then a summary) · Prompt · Runs on · Tools (None · Read files only · Web) · Folder · Command · Secrets · Add a secret name · Add · "Then summarize the output with a model" · Repeats (Every day · Weekdays · Some days · Every few hours) · Mon…Sun · Every N hours · Only between … and … · Time zone · Until (No end · A date · A number of runs) · Tell me (Every run · Only failures · Only the summary)
- Hints: "A prompt goes to a model or to Claude Code; its answer is the result." · "It runs on this Mac as you, through the shell, while nobody watches. Add only a command you trust." · "Secrets · passed to the command as environment variables" · "Set its value in a terminal; values never show on this page." · "This folder is in Documents: macOS must let Tidegap's background service read it. System Settings › Privacy & Security › Files and Folders." `(server)` · "The summary step has no tools: it only reads the output." · "Through the channels set in Settings › Notifications." · "A window works with every day, weekdays or some days."
- Guarantee `(server, reworded)`: "Runs every weekday between 00:00 and 08:00, at the cleanest hour." · "Runs once every weekday, Monday to Friday, at the cleanest hour of the day." · "Runs every Mon, Wed and Fri between 22:00 and 06:00 the next morning, at the cleanest hour." · "Runs about every 6 hours: at most 6 hours apart, at least 3, each time at the cleanest hour in between."
- Footer: "First run Mon 7 Dec 03:00 · very clean · 31 g/kWh · picked from the forecast; later runs pick their own hour" `(server)` · "Checking the first run… Save waits for this." · "Could not check the first run. Tidegap did not answer. Try again" · "Needs the check" · Cancel · Save job · Save changes · Saving…
- Errors `(server and page)`: "Give the job a title." · "Pick at least one day." · "Use a time from 00:00 to 23:59." · "Every N hours needs a whole N from 2 to 168." · "Unknown time zone." · "Enter the command to run." · "Enter the prompt." · "Use ~ or a full path." · "Fix 3 fields to save: Title, Days, Window end"
- Conflict: "This job changed while you edited it." / "Reload shows the new version; the fields you typed stay." · Reload · "Save is off until you reload."
- Read-only: "This job ended 30 Nov: its runs are done. An ended job cannot be edited." `(server)` · Remove job… · Close · "You can look at this job but not change it: this access can only read jobs. Change it on the page that tidegap ui opens, or in the Mac app." · "This job was removed. Changes can no longer be saved." `(server)` · "Could not check your access. Close and open the job again." `(server)`

### Readiness dialog
- "Will tasks run? No." / "3 problems stop 23 waiting tasks. Fix them in this order." · "Will tasks run? Yes." / "Last check 2 minutes ago; the next in 3 minutes. Every runner your waiting tasks need is ready."
- Problems `(server, new wording)`: "Tidegap's background service is not running on this Mac." / "Nothing starts until it runs. Start it here; it runs until the Mac restarts." Start it / "To start it with the Mac, run this once in a terminal:" `tidegap install` · "3 Gemini tasks cannot start: there is no Gemini key." / "Add GEMINI_API_KEY to Tidegap's key file; they start at their hour after that." `~/.config/tidegap/env` Copy path · "“…” has run for 95 minutes; due tasks wait until it ends." Open task · Cancel it… · "Tasks may not run: the last check was 42 minutes ago."
- Details: Last check · Checks (every 5 minutes) · Started from this page · Log file · Data file · Close

### Claude limits
- "Claude limits · from Claude Code · 14:26, 6 min ago" · "Tidegap only reads these. “After the Claude limit resets” in Move uses the reset time." · 5 hours · Week · Week, Opus · Codex · "Plus · seen 20 min ago" · resets … · Show spend · "Reads your local Claude Code logs; takes a few seconds."
- "Claude Code does not send its limits to Tidegap yet." / "Connect Claude Code adds one line to Claude Code's settings so it shares its limits after each answer. Nothing else changes, and you can remove it." · Connect Claude Code · "Connected before and the reading stopped? The same place shows Reconnect." · Reconnect

### Settings
- Navigation: General (System theme) · Grid region (FR) · Run limits (defaults) · Notifications · Browser extension
- General: "How the page looks and what this Tidegap is." · Appearance: System · Light · Dark · "Saved in Tidegap, so the Mac window and every browser use it. System follows the Mac: now dark." · Version · This page: "Served by this Mac only. Its link works until Tidegap's page restarts." · Help: Docs · Keyboard shortcuts · "What is where" paragraph
- No access: "Settings open on the page that tidegap ui opens and in the Mac app." `(server)` · Offline: "Could not reach Tidegap. Retrying…"
- Grid region: "France (FR)" · Automatic · Set here · "Set at start" · Sample curve · "From your time zone, Europe/Paris · live data from ENTSO-E" `(server)` · Change region · Change… · Use automatic · "Use Poland (PL)" · "Waiting tasks keep their hour; new hours use the new region." · "Tidegap's page was started with a region, so this choice is locked until it restarts without one." · "Locked by the start option" · "Details · tidegap ui --region PL" · "Approximate: your time zone covers several grids, and this is the largest. Pick yours if it differs. Not listed? Request your region" · "The hours come from a sample curve: synthetic, not a measurement. Live data needs a free ENTSO-E key." · How to add the key · "No grid zone matches “Atlantis”. Try a country, a zone code such as PL, or a grid operator such as PJM."
- Run limits: "What a run gets now. A task's or a job's own value wins over these. Click a value to change it." · Runner · Command time limit · Model time limit · Retries · Wait before a retry · All runners · Commands · Claude Code · Anthropic · OpenAI, Gemini, Ollama · default · all runners · set here · "— does not apply" · editor: No limit · "Use default (30 min)" · Cancel · Save · "Save no limit" · "A duration such as 90s, 30m, 1.5h or 2d." `(server)` · "0 is not a time limit; use No limit instead." `(server, reworded)` · "A run with no time limit holds every other due task while it runs, for hours if it hangs." `(server)` · "Ignored line in the settings file: …" `(server)`
- Notifications: "Where Tidegap tells you that work finished, failed or cannot run." · "Daily summary at 09:00 · for channels with “Daily summary” on · last sent today 09:00" / "Not sent yet." · channel states: Connected · Failing · Off · Not set up · Problem · "Waiting for Telegram · 9:41 left" · events: Task finished · Task failed · Clean window starts · Tasks cannot run · Daily summary · "Quiet at night, 22:00–09:00" · "last message 14:02 ✓" · acts: Open · Send test · Edit · Disconnect · Remove… · Connect · Set up · "The last message did not arrive: the server answered 404 Not Found. Retrying in 5 min. Press Send test to check, or Edit to fix the address." `(server sentence + page)` · "Disconnected; its settings are kept." · "Desktop notifications are set in the Mac app's Settings and in the browser extension's options."
- Email form: "Set up email" · "Tidegap sends through your own mail account. Use an app password, not your main password. Where to get one" · Mail service (Gmail · iCloud · Fastmail · Other) · Your address · App password · Show · Send to · "Same as your address" · "Server and port" · "Connect sends a test message, then saves." · Cancel · Connect `(labels from the server's channel descriptor)`
- Telegram: "Get a message when a task finishes, and send /queue, /later or /cancel from the chat." · steps "Open @BotFather in Telegram." "Send /newbot and pick a name. Use a new bot for Tidegap only." "Paste the token it sends you here." · Bot token · "Connect checks it with Telegram and saves it. It is never shown again." · Connect · "Scan the code with your phone, or open the link, then press Start in Telegram. Or send the command to @river_tidegap_bot." · Code · Command · Link · Open in Telegram · Cancel · Bot · "token ends in 4f2a" · Paired with · Commands "Listening ✓ · /queue, /later, /cancel work" · Last message · Send test message · Change token… · Disconnect… · "Give the bot Tidegap's picture: Download avatar, then in @BotFather send /setuserpic." · "Another program reads this bot's messages." / "Telegram gives each message to one reader only. Stop the other program, or make a new bot for Tidegap." Check again · "Commands do not work: the listener is not running." / "Messages still arrive; /queue and /cancel are not read." Start listener · "On a computer without a listener service" / "Keep this running in a terminal:" `tidegap channels serve` · "Telegram refused this token." `(server, one wording everywhere)`
- Browser extension: "The extension shows your queue in the browser toolbar. It can move, cancel and run tasks and pause jobs; it cannot reply, edit jobs or open Settings." · "Browser extension · added 2 days ago · last used 5 min ago" · "Mac app · paired by itself on 14 Nov · in use now" · Revoked · "Revoked 1 Dec · its token no longer works" · Revoke… · "Connect the browser extension" · "Name so you know it later" · Create access token · "Access token for “Edge on this Mac”" · "Shown only now. Copy it and paste it into the extension's options, under Access token." · Copy · "Click the Tidegap icon in the browser toolbar, then Options." · "Paste the token, press Save, then Test connection." · Done · Mac window: "Works in a browser only: this window uses the Mac app's own access. Open the page from tidegap ui in your browser."

### Expired link
- Browser: "This link has expired." / "Each link works for one run of Tidegap's page. Run this in a terminal for a new link; it opens by itself." `tidegap ui` Copy / "Using the Mac app? Open Tidegap from the menu bar instead."
- Mac window: "Reconnecting to Tidegap…" / "If this stays, press Reload." · Reload

### Mac app
- Menu bar title: (nothing) · "•" · "2" · "! 2" · "!" · "?" · "off"
- Tooltip: "Tidegap" / "Tasks will not run: the background service is off." / "Clean now until 17:00 · FR" / "2 need you · 12 new results · 1 running · 23 waiting" / "Claude 5h 72% · resets 16:30" (clean-window variants kept: "Clean 04:00–09:00 · US-MIDA-PJM", "Cleanest 14:00 · FR", "Forecast unavailable")
- Menu: "Tasks will not run: start the background service" · "2 need you ▸" · "12 new results…" · "Next run 15:00 / Translate the onboarding guide into Polish…" · Open Tidegap · Jobs ▸ · Notifications and Grid… · App Settings… ⌘, · Launch at Login (✓, "(needs approval)") · Quit Tidegap ⌘Q
- Jobs ▸: "Need you" · "Next" · job lines "2 runs failed · next Mon 05:00", "paused after 3 failures", "running since 14:02", "next 02:00 · last ok 03:00" · "All 12 Jobs…" · "New Job on Page…" · "No jobs"; job ▸: Run Now (grey + "A run is running now") · Pause / Resume · "Last run: ok today 08:02" · Edit on Page…
- "?" menus: "No access token / Reconnect in App Settings to make a new one." · "tidegap not found / Set where it is in App Settings." · "tidegap 0.18 is too old / Update it to 0.19 or later, then Retry." · Retry
- Alerts on a failed menu action: "Tidegap is not reachable." · "Access revoked. Reconnect in App Settings." · the server's sentence
- Window states: "Connecting to Tidegap… / Starting the page server on this Mac." · "Tidegap's page is not reachable / It stopped, or it is starting. Tasks still run." Retry · "Access revoked / This app's access token was revoked or removed. Reconnect makes a new one." Reconnect · "tidegap not found / Install it, or set where it is in App Settings." App Settings… · Retry · "Update tidegap to 0.19 or later / Found 0.18. Update it, or point App Settings at a newer one." · "Tidegap's page did not start / It did not answer within 10 seconds." · "Details: exited during start: …"
- First launch: "Connecting to Tidegap… / Setting up this Mac's access. There is nothing to copy." · "Open Tidegap at login? / The menu bar item and its notifications then come back by themselves after a restart. You can change this later in the menu or in App Settings." Not Now · Launch at Login · "Allow Tidegap in Login Items / macOS needs your approval: System Settings › General › Login Items › Allow in the Background › Tidegap." Later · Open Login Items
- App Settings window "Tidegap App Settings": tidegap · Command ("tidegap (found automatically)", "Found automatically: …, 0.31.0") · Port · App · Launch at login ("Approved in System Settings." / the error line) · Notifications · "A task finishes or fails" · "A clean window starts" · Connection · "Connected to Tidegap on this Mac (port 47821), started by this app" / "No token. Reconnect makes a new one." / "tidegap 0.18 is too old. Update to 0.19 or later, or set the command above." / "tidegap not found. Set the command above." · Apply and Retry ("Uses the command and port above.") · Reconnect ("Makes a new access token. The only way back after a revoke.") · Forget Token… ("This app stops talking to Tidegap until Reconnect.")
- Notifications: "Task completed" + title + start of result · "Task failed" + title + cause; Retry, Open · "Job run failed" + title + "Exit code 2. The job tries again at 05:42."; Open · "Clean window now / Clean grid 14:00–17:00 · FR. Waiting tasks can run."

### Extension
- Popup: "Tidegap" · Preview · "Clean now until 17:00 · FR" · "Claude 5h 72% · resets 16:30 · tasks run" · "Needs you · 2" · "Open in Tidegap" · "Waiting · 23" · Later · Cancel · Run now · "in a batch" · "Already sent to the provider" · "21 more in Tidegap" · "Jobs · 12" · Run now… · Pause · Resume · "A run is running now" · "Exact times: open the task in Tidegap." · "Reply and job editing are on the Tidegap page." · Open Tidegap · Options
- Questions kept: "Cancel this task?" Yes, cancel / Keep · "Run this task within 5 minutes?" Yes, run now / Not now · "Run “…” once more now?" Yes, run now / Not now
- Status line: "Working…" · "Cancelled." · "Runs within 5 minutes." · "Moved to Sun 09:00." · the server's sentence
- Errors: "Not connected yet. / Paste an access token in the options. Get one on the Tidegap page: Settings › Browser extension." Open options · "Tidegap did not accept this token. / It was revoked, or Tidegap is older than 0.19. Create a new one on the Tidegap page." · "Tidegap's page is not running. / Start it in a terminal, or open the Mac app." `tidegap ui` · Try again · "Tidegap refused the request. Use an access token from Settings › Browser extension, not the page link."
- Empty: "Nothing waiting. Ask your agent to queue a task."
- Badge: "?" not connected · "off" · "!" error · needs-you number · "now" clean window now · "45m" to the next window · "!" amber prefix when tasks will not run
- Options: "Tidegap · Preview" · "Connect the extension to Tidegap on this computer." · Port · "47821 unless Tidegap's page was started with another port." · Access token · Show · "Make one on the Tidegap page: Settings › Browser extension › Connect the browser extension." · "Notify me when" · "A task finishes or fails" · "A clean window starts" · Save · Test connection · "Connected. 23 waiting tasks, 2 need you." · "Saved, but access to 127.0.0.1 was not granted. Click Save again and allow it."

## Design system

Same values as `#design-system` in the HTML. Contrast is WCAG ratio against `surface`.

| Token | Light | Dark | Use |
|---|---|---|---|
| bg | #f6f6f3 | #141416 | sidebar, page |
| surface | #ffffff | #1a1a1d | lists, panes, cards |
| surface-2 | #f2f2ee | #222226 | hover, Needs-you block, code |
| surface-3 | #e9e9e4 | #2b2b30 | selected nav, counts |
| line | #e6e5df | #2a2a30 | pane edges, section rules |
| line-strong | #d3d2cb | #3b3b43 | field and button borders |
| fg | #1c1c1e (17.0:1) | #ededf0 (14.9:1) | text |
| fg-2 | #4f4f56 (8.1:1) | #b6b6be (8.6:1) | secondary text, previews |
| fg-3 | #6a6a71 (5.4:1) | #8f8f99 (5.4:1) | meta, hints |
| accent | #4c42d9 (6.8:1) | #aaa4ff (7.8:1) | links, unread dot, focus, selected |
| accent-bg / accent-fg | #4c42d9 / #ffffff (6.8:1) | #5a50e0 / #ffffff (5.7:1) | primary button, counts |
| accent-soft | #eeedfc | #262449 | selected row, "New result", focus halo |
| danger | #b8322a (6.0:1) | #ff8f86 (7.9:1) | failed, destructive text |
| danger-bg | #c0352b (white 5.6:1) | #c9473c (white 4.7:1) | confirm-destructive button |
| danger-soft | #fcecea | #3a1e1d | error callouts |
| warn / warn-soft | #8a5a00 / #fbf1dc (5.3:1) | #f0c46a / #33291a (8.7:1) | late, missing, approximate |
| ok / ok-soft | #2a6b46 / #e5f2ea | #82d3a4 / #173023 | connected, signed, "ok" run |
| band very clean | #0e5a39 on #d9f1e3 (6.9:1) | #86e0b0 on #12362a (8.4:1) | grid only |
| band clean | #3b6912 on #e8f2d4 (5.6:1) | #bfe08f on #26341a (9.0:1) | grid only |
| band average | #755600 on #f5ecc9 (5.7:1) | #ecca69 on #3a3116 (8.1:1) | grid only |
| band dirty | #954612 on #f8e0cd (5.2:1) | #f6ab72 on #41291a (7.1:1) | grid only |
| band very dirty | #981c1c on #f6d7d7 (6.2:1) | #ff9e9e on #46201f (7.2:1) | grid only |
| scrim | rgba(24,24,30,.26) | rgba(0,0,0,.5) | behind confirmations only |
| toast | #f4f4f6 on #26262b, action #bdb8ff | #1b1b1e on #ececf0, action #4b42d6 | inverse surface, on purpose: dark toast in light, light toast in dark, so a toast always stands apart from the page under it; the refusal toast adds a red left edge |
| now mark | accent | accent | the "Now" line on the Timeline and the Agenda ribbon |
| Mac menu highlight | system blue #0a64d8 | same | native menus only |

Dark `warn-soft` is #312719 in `packages/cli/ui/next/tokens.css`, not #33291a: changed in implementation for AA (`fg-3` on it is 4.57:1; #33291a gave 4.45:1). The `line-strong` edges stay as drawn (1.5:1 light, 1.6:1 dark on `surface`), an accepted exception recorded in `ui-next-contrast.test.ts`.

| Scale | Values |
|---|---|
| Font | system UI (`-apple-system`, `system-ui`), mono `ui-monospace, SF Mono, Menlo` |
| Type | view title 19/650 · pane title 17/650 (wraps) · reading 13.5/1.6 · row title 13/500 (unread 650) · preview and labels 12.5 · meta 12 · mono 12 |
| Spacing | 4 · 8 · 12 · 16 · 20 · 24 · 32 |
| Radii | 5 tags · 7 controls and rows · 10 cards and popovers · 12 dialogs and windows · pill 999 |
| Sizes | row 32 (one line) / 46 (with preview) · time column 66 (holds the longest value, "Sun 03:00"; every list that uses it) · field 32 · button 28 (small 24, large 32) · touch 44 when narrow · sidebar 208 · rail 64 · pane 440–520 · form column 480 · bottom bar 58 |
| States | row: default, hover (surface-2), selected (accent-soft), focused (2 px accent ring), unread (accent dot + 650), waiting (time + band), disabled (55% opacity) · button: primary, secondary, quiet, destructive, confirm-destructive, disabled at 42% with a visible reason |
| Menus | popover items are a 3-cell grid (icon or empty cell, label, right-aligned time or key); a floating menu never covers another menu or a row it does not belong to |
| Motion | 120 ms / 200 ms, off with reduced motion; nothing scrolls or reorders by itself |

## How to build it

The page stays plain ES modules and CSS, with no framework and no build step: the design needs no component that a framework would make easier, and the current split (`dom.js` helpers, one module per view) maps one-to-one onto the new structure.

**1. Design system and components** (one PR, no behaviour change; light and dark checked by the existing contrast test, extended to the new pairs)
- `packages/cli/ui/tokens.css`: the token table above; `[data-theme=dark]` plus `@media (prefers-color-scheme: dark)` under `[data-theme=system]`.
- `packages/cli/ui/app.css`: shell grid (sidebar / rail / pane / bottom bar breakpoints at 1100, 720, 480), group headers, rows (one and two lines), buttons, tags, chips, the disabled-with-reason pair, popovers, toasts at the sidebar foot; remove card borders plus row dividers.
- `dom.js`: `actionButton({allowed, reason})` that renders the grey button and its reason; status word map (one word per state); 24-hour time and date words.
- `row.js`: row variants by entity (task by status and runner, job, job run); preview line; acts as words; `contextmenu` and `.` open the row menu.
- `views.js`: sidebar instead of tabs, routes `#/<view>/<task|job>/<id>` for the pane, rail and bottom bar.
- `dialog.js`: popover anchored at an element (row menu, Move, filters, cell editor); confirmations with Keep.
- `toast.js`: new placement, undo bar, error variant, `⌘Z`.

**2. Screens**
- `index.html` (sidebar, skip link "Skip to tasks"), `agenda.js` (Needs you groups, Running, day groups with collapse, same-hour buckets, live-update buffer), `timeline.js` (band backgrounds, hollow markers, why column, source sentence), `journal.js` (search, filter buttons, paging, Jump to a date), `detail.js` (pane, Previous/Next, per-runner templates, reply box only), `jobs.js` (groups, row layout, problem lines, 200-row filter and paging), `job-form.js` (one column, segmented controls, sections, footer preview, error timing, templates), `usage.js` (sidebar control + popover), `dispatcher.js` (becomes the readiness dialog), `integrations.js` (Settings navigation and sections, theme setting), `channel-card.js` (list rows, one-step forms), `region-card.js` (one search list), `limits-card.js` (cell buttons, popover editor, narrow cards), `clients.js` (Browser extension section), `keys.js` (`m`, `.`, `f`, `⌘Z`; `r` alias).

**3. Server texts and data** (`packages/cli/src/ui/*`, `packages/core-ts/src/*`), after the running performance batch:
- `history.ts` `taskActions` → `{allowed, reason}`; the same in `jobs-api.ts`; keep the old booleans for one version for older Mac apps and extensions.
- List answers: `preview` (last lines of a result, or the plain error sentence), `needs_you` count and groups (failed by cause, late by cause), `why` sentence for a waiting task.
- Failure classification into plain sentences (rate limit, not signed in, exit code, time limit, provider down).
- Readiness: new sentences without tick/daemon/dispatcher; each problem with a fix kind (button or command).
- Journal: search (`q` over title, prompt, job; result text second via SQLite FTS), `job`, `from`, `to`, cursor paging, total count.
- Job texts: guarantee rewording, state group, run count and total carbon; theme setting; token "last used"; region and zone display names; "within 5 minutes" in place of "on the next tick".

**4. Mac shell** (`apps/macos/Tidegap/*.swift`, `apps/macos/TidegapKit/Sources/TidegapKit/Format.swift`): `Format.statusTitle` from the needs-you count with "!", "?" (three causes), "off"; `StatusItemController.swift` menu (needs-you lines, Jobs with problem jobs first and "All Jobs…", grey items with a second reason line, "App Settings…", "Notifications and Grid…"); `WebPageWindow.swift` native downloads (`WKDownloadDelegate` + save panel) and the theme passed before first paint; `SettingsView.swift` labels; `LocalNotificationChannel.swift` and `Events.swift` ("Job run failed" with Open).

**5. Extension** (`apps/extension/src/*`): popup CSS from the tokens, shared words, reason lines, skeleton, error states; options labels; `background.js` badge from the needs-you count.

**What is hard**
- Search and paging over 20,000 tasks while live events arrive: the loaded window, the counts and the new-events buffer must agree; an FTS index needs a migration.
- Action reasons in three clients at once, with old clients still connected.
- The pane and keyboard focus: Previous/Next, marking read on open, focus return, and the rail and bottom bar breakpoints.
- Native downloads in WKWebView, and the theme before first paint in a window that keeps no storage.
- Keeping rows still under ~200 events a day (buffer, never reorder under the pointer).

## Open questions

1. **One name for the tick daemon: "background service"?** Recommendation: yes; it appears in the banner, the status, the Mac menu and the extension, and "tick" and "daemon" go under Details only.
2. **Make the permanent fix (`tidegap install`) a page button?** Recommendation: yes, as an explicit click that is the consent (like Connect Claude Code, KTD8), labelled "Start it with the Mac"; until then it stays a copy chip under the Start it button.
3. **Do all unread results go into "Needs you", or only failures?** Recommendation: all unread results, showing their last lines; the page cannot know which ones ask a question, and "Mark N read" clears them in one click.
4. **Merge Later and Reschedule into one "Move…"?** Recommendation: yes; `m` opens it, `r` stays as an alias for one version, and the Telegram and CLI words stay as they are.
5. **What does the menu bar number count?** Recommendation: failures plus late tasks only; new results go in the tooltip and the menu's "12 new results…" line, so a normal good night does not leave a number on the menu bar.
6. **Downloads in the Mac window: native save, or grey with "Open in browser"?** Recommendation: native save; ship the grey state with its reason first, in the same release as the redesign.
7. **Keep the Timeline as a view?** Recommendation: yes, as the fourth view, plus the 72-hour ribbon on the Agenda; scenario 7 needs the curve, and the ribbon answers "is it clean now" without leaving the Agenda.
