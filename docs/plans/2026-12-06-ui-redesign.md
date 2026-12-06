---
title: Tidegap Interface Redesign - Plan
type: feat
date: 2026-12-06
topic: ui-redesign
artifact_contract: ce-unified-plan/v1
product_contract_source: ce-plan-bootstrap
execution: code
---

# Tidegap Interface Redesign - Plan

## Goal Capsule

- **Objective:** a person who runs Tidegap all day opens the page, the Mac window, the menu bar or the extension and sees first what needs them (why tasks will not run, failures with their cause, new results with their last lines, late work by cause), reads and acts on a 200-row list without losing their place, and meets one set of plain words in every surface, in a light and a dark theme of their choice, as drawn in `docs/design/2026-12-05-redesign/design.html`.
- **Means:** the server words and decides everything a surface shows (KTD2, KTD3); the new page is built beside the old one behind a start switch and replaces it in the last PR (KTD1); design system and components first, then one screen per PR, each checked against its mockup ids by one command (KTD8).
- **Authority:** this plan's Product Contract decides what; the Planning Contract decides how; the design files decide look and words. Binding repo rules:
  - `CLAUDE.md` (the gate, generated files, hard rules, git conventions).
  - `docs/spec/ui-client-api.md` (the HTTP contract; every server PR updates it).
  - `docs/solutions/best-practices/loopback-web-ui-hardening.md` (token in the fragment, fixed static map, no CORS).
  - `docs/solutions/best-practices/dependency-free-task-ui-patterns.md` (plain ES modules, no `innerHTML`, focus rules).
  - `docs/solutions/best-practices/client-tokens-and-extension-origins.md` (rights by caller).
  - `docs/solutions/best-practices/webkit-page-routing-as-a-tested-state-machine.md` (Mac window routing).
  - `docs/solutions/best-practices/agent-facing-text-is-a-contract.md` (agent-facing text stays as it is, KTD12).
  - `docs/solutions/developer-experience/performance-gate-counts-not-time.md`, `docs/solutions/best-practices/status-filtered-reads-proven-superset.md` (budgets enforce counts).
  - `docs/solutions/workflow-issues/public-repo-hygiene.md` (invented data only; synthetic session id `11111111-2222-4333-8444-555555555555`).
- **Owner decisions already taken (do not reopen):** Key Decisions KD1-KD6.
- **Execution profile:** 21 PRs, 57 units, at most 3 units per PR (KD3). Three streams at most at once: A (server views, one sequential stream), B (page; may split into B and B' once stream A has ended), C (Mac app and extension). One Opus `ce-work` agent per PR. See Sequencing.
- **Who ships:** per PR, in this order (KD3): work in `.worktrees/<branch>` → the orchestrator renders the PR's mockup ids with `pnpm ui:shot` and looks at them beside the mockups → one `ce-code-review` pass with fixes → tests and the gate → PR, green and reviewed. The orchestrator sends the owner the pictures of each finished screen. A work agent never merges, bumps a version, cuts a release or installs anything on the owner's Mac. Nobody builds or installs the product for the owner until PR21 has merged; then one build and a numbered list of what was done (KD4).
- **Stop conditions:** stop and report when:
  - A change needs a file outside its stream's file list, apart from `CHANGELOG.md` and generated files at the merge turn.
  - A ledger schema change would be needed (KTD5 avoids one; FTS is deferred).
  - A response of `/api/tasks`, `/api/tasks/<id>`, `/api/jobs` or `/api/status` changes for a caller that does not ask for the new fields, a 0.32.0 field of `/api/summary` changes (its new fields are appended), or `readiness.line` changes (KTD6, KTD12).
  - A mockup cannot be matched without a server text, count or sort that no unit names.
  - A rule of R25-R31 would have to bend to match a mockup.
  - A test, QA step or shot needs the real `HOME`, `~/.tidegap`, `~/.claude`, `~/.config/tidegap`, port 47821, the owner's running app, page server or services.
  - A gate fails the same way twice.

---

## Product Contract

### Summary

Replace the page (`packages/cli/ui`), restyle and reword the Mac app (`apps/macos`) and the extension (`apps/extension`) to the chosen design. The design files are committed with this plan in `docs/design/2026-12-05-redesign/` (`design.html`: 52 mockup ids plus `design-system`, light and dark; `design.md`: scenarios, words, tokens, build notes). The server gains view answers that carry every count, group, sort, state, reason and sentence the surfaces draw; the page keeps no logic and no data-dependent words. The new page lives beside the old one until the last screen is done, then one PR makes it the page.

### Problem Frame

On 2026-12-05 two reviewers, answering for the owner from 72 and 58 screenshots, listed what is wrong with the page today (12 shared items): the first screen does not show what needs the person; one fault has three names and two banners; status lines contradict each other; rows hide what a task said or why it failed; internal words and local paths are on every screen; one detail template fits no runner; lists do not survive 200 jobs or 20,000 tasks; the job form mixes widths and formats; actions are hover icons without words; Settings is one 2,400 px page; one green means six things; reading a result happens in a drawer with no Next. GitHub issue #343 lists nine of these as defects seen in the screenshots. The owner chose the Opus design ("берём", 2026-12-05) and delegated its seven open questions (all yes).

Today the page computes much of what it shows: about 20 places sort or group, 12 count, 67 decide a state or an action, 97 compose a sentence, and 24 helpers format times and numbers (Appendix A). The Mac app and the extension each compute the badge, the menu lines and the job lines again, with different words. Each new mockup needs texts the page would otherwise invent a third time.

### Key Decisions

- KD1. **The design is `UI/design-opus` as committed in `docs/design/2026-12-05-redesign/`.** (session-settled: user-directed — chosen over the Fable design after both were shown: "берём".) Governs R1-R24.
- KD2. **The seven open questions of `design.md` are all yes:** one name "background service"; `tidegap install` as a page button; every unread result in "Needs you"; Later and Reschedule merged into "Move…"; the menu bar number counts failures and late tasks only; the Mac window saves downloads natively; the Timeline stays a view beside the 72-hour ribbon. (session-settled: user-directed — the owner delegated them on 2026-12-05 and accepted the recommendations over the alternatives `design.md` lists.) Governs R3, R5, R7, R8, R11, R15, R20, R21.
- KD3. **The owner's process:** PRs of at most 3 units; design system and components first, then the screens; logic, sorting, counters and all texts live in the server; per PR: work → render beside the mockup → one review with fixes → tests → PR; pictures of finished screens go to the owner along the way. (session-settled: user-directed — stated as the binding process for this step.) Governs R1-R3, R23, R24, R32.
- KD4. **No build and no install for the owner until every screen is closed;** then one build and a numbered list. Every PR is shippable on `main` without a release in between. (session-settled: user-directed.) Governs R33, KTD1.
- KD5. **Standing rules:** reliability over features; no silent partial paths; `--json` complete; Python twin parity only for core logic and schema (the page is Node only); docs CLI-first; visible change is expected, so no per-PR owner gate; the final gate is the owner looking at the finished build. (owner, settled.) Governs R25-R33.
- KD6. **What the design may not break** (spec section 8 and section 7 decisions): confirmations as listed; failures, refusals, readiness, mock sources, unread counts and stale readings never hidden; unavailable now = visible, disabled, reason as text; never applicable = not drawn; no "New task" form; the job form is the one job editor and keeps what the user typed; plain words. (owner, settled; see origin: the functional spec of 2026-12-05, sections 7 and 8, not in the repo.) Governs R25-R31.

### Requirements

**Server words and decides (KD3)**

- R1. Every count, group, sort, filter result, state word, action state, reason, time phrase and sentence that a surface shows comes from the page server or the core, formatted in the person's time zone with 24-hour times; the page holds only fixed labels from the server's word list and the few texts it shows before any server answer (KTD2).
- R2. Every action of a task, a job, a channel and an access token has a state: allowed, or not allowed now with a reason sentence; an action the caller can never have is absent (KTD3).
- R3. One needs-you count (failures plus late tasks) and one new-results count are computed once and used by the page, the Mac menu bar, its tooltip and the extension badge (KD2).

**Page: structure (mockups `agenda`, `narrow`, `shortcuts`, `link-expired`, `loading-error`, `not-ready`)**

- R4. One window with a sidebar (views with counts, status, Claude limit, Settings, Shortcuts), the list, and a reading pane with Previous and Next; a 64 px rail between 720 and 1,100 px; one column with a five-tab bottom bar under 720 px; toasts at the sidebar foot.
- R5. One status for "will tasks run" with one name for the fault ("background service"), one banner and one button, and a readiness dialog whose problems each carry their fix (a button, or a copy chip under Details); "Start it with the Mac" runs `tidegap install` on click (KD2).
- R6. Every action has a keyboard path and a mouse path (right-click menu, `⋯`, `.`), and every key has a button; `m` opens Move, `r` stays an alias of it.

**Page: lists at volume (mockups `agenda`, `agenda-many`, `agenda-empty`, `journal`, `journal-find`, `journal-empty`, `timeline`, `jobs`, `jobs-many`, `jobs-empty`, `row-menu`)**

- R7. The Agenda opens on "Needs you" in this order: tasks will not run, failed (cause in one line; one cause = one row with "Retry N"), new results (last lines), late (grouped by cause); then Running with elapsed time, then days with counts and their cleanest hour ("forecast not available yet" when there is none), folded beyond the next few, with same-hour buckets and "Show N more".
- R8. Bulk acts: "Mark N results read", "Dismiss N failures", "Retry N".
- R9. Live changes never move a row under the reader: they collect in a "N new events · Show" pill.
- R10. The Journal searches all finished tasks (title, prompt, job; result text second), filters by status, job, date and runner, shows the total ("4 matches in 20,412 finished tasks"), pages by 1,000 with "Load 1,000 older" and "Jump to a date…", and marks all read.
- R11. The Timeline draws bands behind the curve, markers with counts, hollow markers for "within 5 minutes", a "why this hour" column and the source sentence above the chart; the Agenda carries the 72-hour ribbon.
- R12. Jobs are rows grouped Needs you / Running / Planned / Paused and ended, each with a problem line and its fix, fixed button places, a filter, state buttons with counts and paging by 50.

**Page: reading and acting (mockups `task-*`, `later`, `reschedule`, `toasts`, `confirmations`, `job-history`, `job-run-now`)**

- R13. The task pane draws per runner and status (model, Claude Code, command, job run, batch, cancelled, missing): result or error first, a plain failure sentence with what helps, the raw message folded, "Why <hour>" on a waiting task, "From" with the resume command as a copy chip, the receipt in one sentence; opening an unread task marks it read.
- R14. Reply is one box at the end of a top-to-bottom conversation; a sent reply starts "within 5 minutes" and is never late; no reply box for a failed, cancelled or command task or in the extension.
- R15. Move is one popover: the presets with their times and reasons, then Pick a time (exact, cleanest that day, cleanest before) with 24-hour system pickers, the error under the field and a preview line; Cancel and Move undo for 5 seconds, also with `⌘Z`.
- R16. The job pane holds the job's runs (outcome, grams, receipt, what each said, "Show 20 older"), Run now, Pause and Edit; Run now is grey with its reason while a run runs.

**Page: forms and settings (mockups `job-new-prompt`, `job-new-command`, `job-cadences`, `job-invalid`, `job-read-only`, `settings`, `settings-region`, `settings-limits`, `settings-channels`, `telegram`, `apps`)**

- R17. The job form is one 480 px column with labels above, segmented controls, three sections, limits folded, the first run in the footer, errors after leaving a field or on Save, "Fix N fields to save" beside Save, a conflict state that keeps what was typed, a read-only state, and templates in "No jobs yet".
- R18. Settings has five sections with their own navigation: General (theme System / Light / Dark, version, help), Grid region (one answer, one search list), Run limits (value and source per cell, the cell is the button, a popover editor, cards when narrow), Notifications (Daily summary on top, one list with connected first, one-step forms, Telegram's three steps), Browser extension (tokens with "last used", Create access token).
- R19. The theme choice is stored by the server, applied before first paint in every browser and in the Mac window (KD2).

**Mac app and extension (mockups `mac-*`, `extension-*`)**

- R20. The menu bar shows nothing when all is well, the needs-you number, `!` when tasks will not run, `?` with its cause (three causes), `off`; the menu puts needs-you lines first, Jobs ▸ with problem jobs first, grey items with a reason line, "Notifications and Grid…" and "App Settings…"; a failed job run notifies with Open (KD2).
- R21. The Mac window saves downloads with a native save panel and shows its connection states and first-run sheets with the design's words (KD2).
- R22. The extension takes the page's look and words: reason lines, skeleton, error states with one button, the badge from the server's count; no new functions; "Preview" stays.

**Delivery (KD3, KD4)**

- R23. Each mockup id renders from a seeded, isolated state with one command, light and dark, beside its mockup (KTD8).
- R24. Each screen PR adds the browser QA flows for its screen; the old page's flows keep passing until the old page is removed.

**Rules the design may not break (KD6)**

- R25. Confirmations with Keep: Stop series; Retry of a command task (shows the command and folder); Remove job; Discard changes; Remove a channel; Change and Remove the Telegram token; Disconnect Telegram (with "Also delete the bot token"); Revoke a token. Undo instead of a question: Cancel and Move. No confirmation: Run now, Pause, Resume, region and limit saves, Connect Claude Code.
- R26. Never hidden: failures until dismissed or opened; refusals as "<Action> failed: <server sentence>. Nothing changed."; the readiness sentence in every surface; a mock or sample grid source in words; the unread count; the disconnected state; a stale reading ("old").
- R27. Unavailable now = visible, disabled, with the reason as visible text on the page, as a grey second line in the Mac menu, as a reason line in the extension; never applicable = not drawn.
- R28. No "New task" form; only agents and the CLI queue single tasks; the job form is the only job editor and never loses typed values on a refusal or a conflict.
- R29. Plain words: no tick, dispatcher, daemon, ledger, mcp, quota reset, enqueued or task id in any label, line or toast; a command shows only as a copy chip under a plain sentence or under Details.
- R30. Security: no token or secret value after it was saved (hints only); the page token stays in memory; task text is untrusted and drawn as text; rights by caller come from the server (an extension token never sees Reply, job editing or Settings; the Settings link shows only to callers that may open it).
- R31. Accessibility: focus visible and returned; dialogs and popovers keep focus; colour never the only signal; AA contrast for every text and background pair in both themes; reduced motion; 44 px touch targets when narrow; layouts down to 400 px.

**Performance and compatibility**

- R32. Views stay bounded at 200 rows, 200 jobs and 20,000 tasks: every new view answer whose reads grow with the ledger (status, agenda, task, journal, timeline, jobs, job pane) has enforced count budgets, and no existing budget row rises except the rows each unit names.
- R33. Every PR leaves `main` releasable: the released page is the old page until PR21; existing routes answer older Mac apps and extensions as before.

### Acceptance Examples

- AE1. Covers R3, R20. **Given** 2 unread failures, 1 late task and 12 unread results, **when** the Mac app and the extension poll the summary, **then** the menu bar shows `3`, the tooltip says "3 need you · 12 new results", the extension badge shows `3`, and the Agenda's Needs you block lists Failed 2, New results 12, Late 1.
- AE2. Covers R7, R14. **Given** a reply sent at 14:06 with the background service running, **when** the Agenda loads at 14:08, **then** the reply sits under Running or the next run as "starts within 5 minutes" and not under Late; **when** two checks have passed after its due time without a start, **then** it shows as late with its cause.
- AE3. Covers R2, R27. **Given** the background service is off, **when** the Agenda draws a waiting model task, **then** Run now is drawn grey with "Tasks cannot run now" under it; **given** a command task, **then** Move and Run now are absent and the row menu says "A command task runs at the time it was given. It cannot be moved, run early or replied to."
- AE4. Covers R10, R32. **Given** 20,412 finished tasks of which 4 match "inbox summary", **when** the person searches, **then** the list shows 4 rows grouped by day, the header says "4 matches in 20,412 finished tasks", and the view answer reads at most the matched rows plus one count.
- AE5. Covers R19. **Given** the theme is Dark on a light Mac, **when** a browser opens the page link and when the Mac window opens, **then** the first painted frame is dark in both.
- AE6. Covers R29. **Given** every seeded scenario of the shot harness, **when** each view answer and the word list are scanned, **then** no visible string contains a term R29 bans (tick, dispatcher, daemon, ledger, mcp, quota reset, enqueued, a task id), except copy chips under Details.

### Scope Boundaries

- No new functions beyond the design; the extension gains none (D6).
- No change to what an agent reads: MCP tool texts, `readiness.line`, skill and command texts, Telegram and CLI words (Later and Reschedule stay there) are unchanged (KTD12).
- No ledger schema change, so no Python core work (KTD5).
- No native sidebar, toolbar or job editor in the Mac app (spec D5, T19 decided no).
- Not built, considered:
  - Drag and drop of rows onto a day dock (`dnd.js`, the drop dock): not in the design; Move… and the keyboard cover it. Would change if the owner asks for it back after the final build.
  - An FTS index for Journal search: a `LIKE` search is planned first (KTD5); FTS needs a migration in both cores. Would change if `ui-view-journal` search at 20,000 tasks reports over 150 ms. Follow-up (PR12, #371): measured at 20,000 tasks, a search takes about 250 ms after a ledger change and 174 ms repeated on an unchanged ledger, past the 150 ms mark: the two `LIKE` passes and the match count read every finished row. Accepted for now; FTS is the follow-up. The newest page without a search takes about 50 ms (37 ms repeated).

#### Deferred to Follow-Up Work

- Removing the old boolean `actions` and the client-side badge rule from `docs/spec/ui-client-api.md` one release after PR21, when the Mac app and the extension of that release read `action_states` and `badge`.
- Close issue #343 when PR21 merges (all nine items are folded into units; see Appendix B).

### Assumptions

- Owner's use: 4 jobs, hundreds of tasks, about 200 task events a day while the page is open; the heavy case the views must hold: 200 jobs, 20,000 tasks, 50 pending with 10 in one hour, 20 unread results, 5 unread failures, 120-character titles.
- The browser and the page server run on the same Mac, so the time zone the page reports equals the person's; the server still formats in the zone the page sends.
- `WKWebView` follows `NSWindow.appearance` for `prefers-color-scheme` before the first paint; checked at the final build.
- A `LIKE` scan of 20,000 titles and prompts costs tens of milliseconds in SQLite; `ui-view-journal` measures it before PR18 builds on it.
- The design's mock data is invented; no copy of it is a real account, path or token.

### Sources / Research

- Design: `docs/design/2026-12-05-redesign/design.md` ("Requirements", "Structure", "The scenarios", "What changed and why", "Words", "Design system", "How to build it").
- Inputs not in the repo (local working folder of 2026-12-05): the functional spec (sections 7-11), the design brief, the reviewers' answers, the screenshot index of today's page.
- Issue #343 (nine page defects; Appendix B maps each to a unit).
- Today's code: `packages/cli/ui/*` (about 9,000 lines), `packages/cli/src/ui/*`, `packages/core-ts/src/history.ts` (`taskActions`), `packages/core-ts/src/storage/sqlite.ts` (`countUnread`, `listUnreadForSession`, `newestCutoff`, `taskFingerprints`, `ledgerChangeCount`), `apps/macos/TidegapKit/Sources/TidegapKit/Format.swift`, `apps/extension/src/lib/summary.js`, `apps/extension/src/popup/model.js`.
- Harness to reuse: `scripts/ui-seed.mjs` (seeded ledger, `--serve`, isolated HOME), `scripts/capture-screens.mjs` (playwright-core with the installed Chrome), `scripts/qa/env.mjs`, `scripts/qa/ui-flows.mjs` (S2, S3, S13-S16 groups), `scripts/perf/workloads.mjs` and `scripts/perf/budgets/ui.json`, `packages/cli/test/fixtures/fake-dom.js`.
- Prior plans: `docs/plans/2026-10-15-1619-feat-ebb-ui-v2-plan.md` (the page's patterns), `docs/plans/2026-12-05-batch-46-wave-2-performance.md` (change counter, counter-gated feed, bounded reads).

---

## Planning Contract

### Key Technical Decisions

- KTD1. **The new page lands behind a start switch until the last screen; the old page stays the released page.** The page server started with `TIDEGAP_UI_NEXT=1` serves `packages/cli/ui/next/` instead of `packages/cli/ui/`; without it nothing of the new page is reachable. `ui/next` is left out of the npm package until PR21, which moves the files into `ui/`, deletes the old page, its tests and flows, and removes the switch. The old page gets no change in between. Reason: Tidegap releases often for other work (0.30.0 to 0.32.0 in days), and KD4 needs every merge to be releasable; screen by screen, such a release would ship a half-old, half-new page with two word sets to every user and every Mac window, with no way to opt out. The cost is two page trees for the program and one flip PR. (session-settled: user-directed — the brief asked to decide between a switch and screen by screen; chosen over screen by screen on `main` and over a reachable `/next/` path, which a release would expose.)
- KTD2. **The page draws; the server answers views.** New page-only routes `GET /api/view/<name>` (page token and `macos` client token; `/api/view/words` also for extension tokens) live in `packages/cli/src/ui/views/*.ts`, one module per view, registered in `views/router.ts`. Each answer carries ready-to-draw groups, rows, counts, words, action states and the ledger change count (`version`) it was read at. The page sends the time zone it runs in (`tz`, IANA, validated with `Intl`, else the server's zone); the server formats every time with 24 hours. Relative ages ("Checked 2 min ago") are written at answer time: the page refetches the status view every 60 s while visible and every view at local midnight, and formats nothing. Fixed labels (view names, captions, field labels, headings, hints, ARIA names) come from `GET /api/view/words`, read once at boot. Page-side texts allowed: what the page shows before any server answer (link expired, connecting, disconnected) in `ui/next/boot-words.js`; numbers in the undo bar and the Telegram pairing countdown; value conversion for the system date and time pickers. A unit test fails on any letter-bearing string literal in `ui/next/*.js` outside `boot-words.js` and the allowed token kinds (CSS classes, keys, routes, roles). Governs R1, R29.
- KTD3. **Actions are states with reasons, built on the server from today's rules.** `views/actions.ts` derives `action_states: { <action>: { allowed: true } | { allowed: false, reason } }` from core `taskActions` (unchanged), the readiness, the caller, a running run of the same job, the usage reading and the host (KTD13). An action the caller can never have is absent. An action that asks first carries `confirm: { title, body, keep, go }`. `/api/tasks`, `/api/tasks/<id>` and `/api/jobs` add `action_states` only when asked (`states=1`), so their current bodies stay byte-identical; the old `actions` booleans stay for one release (Deferred). Governs R2, R25, R27.
- KTD4. **One needs-you rule, computed once.** `views/needs-you.ts` classifies: failed = unread failed tasks not dismissed, merged by cause; late = due tasks that two checks with the background service running did not start, or any due task while the service is off ("tasks cannot run"), or tasks held by a running task ("waits for …"), grouped by cause; new results = unread completed tasks. Tasks due "now" (Run now, Retry, a reply) pass the same two-check rule, so they are never late at once. `/api/summary` adds `needs_you { count, failed, late, new_results }`, `badge { text, tone }` (the badge rule's steps 3-6 and the `!`) and `tooltip` lines at the end of its object; clients keep only steps 1 and 2 (`?`, `off`), which only they can see. Reads: `countUnread` (exists), one count of unread failures, the pending rows the summary already reads, and the readiness (`ctx.readiness`, which `/api/summary` does not call today) through a result cache of 30 s shared with the status view, the same lifetime as the service probe's cache. Governs R3, R7, R14, R20, R22.
- KTD5. **Journal search without a schema change.** `views/journal.ts` searches with `LIKE … ESCAPE` over the title, the prompt in `body_json` and the job title (matching job ids first), newest first, paged by a `(completed_at, task_id)` cursor; result text is searched in a second pass only to fill the rest of a page; the total is one `COUNT`. No FTS index: it would need a migration in both cores on the signed ledger. `ui-view-journal` measures the search at 20,000 tasks; over 150 ms reported, FTS becomes a follow-up plan. `TaskStore` keeps its database handle private, so every view read that `list()` cannot serve bounded (the journal page, its count and the first cursor at a date; unread failures by cause; group pages by cursor) is a new read-only method in `packages/core-ts/src/storage/sqlite.ts`, owned by stream A in sequence (PR2, PR6, PR12), each with a parity test against the full read (`status-filtered-reads-proven-superset.md`). They are TypeScript only: no schema change, and the Python core has no consumer. Governs R10, R32.
- KTD6. **Existing routes stay as they are for callers that do not ask.** New fields are opt-in (`states=1`) or appended to `/api/summary`. Byte-identity tests compare `/api/tasks`, `/api/tasks/<id>`, `/api/jobs` and `/api/status` without the new parameters, and the 0.32.0 fields of `/api/summary`, against golden answers recorded from 0.32.0 on the perf fixtures before PR2's first edit of `api.ts`. The Mac app and the extension feature-detect `needs_you`, `badge`, `action_states` and `/api/settings/appearance`, and keep today's behaviour against an older CLI. Governs R33.
- KTD7. **The theme is a server setting applied before the first paint.** Stored as a config key beside the region (`setEnvFileKey`, same file, same guarded-folder rule) behind `GET|POST /api/settings/appearance` (page token, `macos` token). The page server serves `ui/next/index.html` with `data-theme` already set (three cached variants, gzip from memory as today). CSS: `[data-theme=light]`, `[data-theme=dark]`, and `[data-theme=system]` under `prefers-color-scheme`. The Mac app reads the setting before it loads the page and sets `NSWindow.appearance` (system → follow the Mac), so the web view's colour scheme and the window chrome agree on the first frame. A change posts, applies at once, and an `appearance` event on `/api/events` updates other open pages and the Mac window. Governs R19.
- KTD8. **One command renders a mockup id beside its mockup.** `pnpm ui:shot <id>[,<id>…] [--theme light|dark|both] [--out <dir>]` (`scripts/ui-states/shot.mjs`) seeds the id's scenario into an isolated HOME (`scripts/qa/env.mjs`), starts the built CLI's page server on a free port with `TIDEGAP_UI_NEXT=1`, opens the id's route at its viewport, runs its steps and stubs (Playwright route interception for "loading" and "500"), and writes `<id>-<theme>.png`, the `#<id>` section of `docs/design/2026-12-05-redesign/design.html` as `<id>-<theme>-mockup.png`, and both side by side as `<id>-<theme>-side.png` to `$TMPDIR/tidegap-ui-shots/<run>/`, never to the repo. The registry is one file per screen group (`scripts/ui-states/states/<group>.mjs`), so screen PRs never share one; an entry is `ready` once its screen PR has built it. `mac-native` entries print the TidegapKit model snapshot instead of a picture (pictures at the final build). The orchestrator or a Haiku agent runs it, one run at a time, never inside a parallel stream and never beside `pnpm qa ui`. Governs R23.
- KTD9. **The new page's file set exists from PR1, so screen PRs share no file.** PR1 creates every planned module and stylesheet of `ui/next/` as a stub, `index.html` linking all of them, and the static map in `server.ts` listing all of them. Each screen PR fills only its own files. The kit (`tokens.css`, `components.css`, `kit.js`) is owned by PR3 and changed afterwards only by stream B; a parallel page stream that needs a kit change stops and hands it to stream B.
- KTD10. **Tests by layer.** Page modules: `packages/cli/test/ui-next-*.test.ts` with `packages/cli/test/fixtures/fake-dom.js`, as today's page tests. View answers: `packages/cli/test/ui-view-*.test.ts` on seeded ledgers with fake time (quarter-hour fixtures, `docs/solutions/logic-errors/time-of-day-bugs-and-fake-time-sweeps.md`). Browser flows: one file per screen in `scripts/qa/ui-next/`, run by the `ui` area of `pnpm qa` next to `ui-flows.mjs`; `pnpm qa ui` runs once on `main` by the orchestrator after merges. The old page's tests and flows run unchanged until PR21 removes them with the old page. Governs R24.
- KTD11. **Budgets.** Stream A owns `scripts/perf/workloads.mjs` and a new area file `scripts/perf/budgets/ui-views.json`, in sequence: `ui-view-status`, `ui-view-agenda`, `ui-view-task`, `ui-view-jobs`, `ui-view-job`, `ui-view-journal`, `ui-view-timeline` at 0, 1,000 and 20,000 tasks (jobs also at 200 jobs, the job pane at 214 runs), enforced on statements, rows, row bytes and answer bytes, time reported. Answers that do not grow with the ledger (words, usage, move, bulk, job form, settings, channels, tokens) get no workload. Existing rows a PR may raise, and only by its named reads: PR2 `ui-app-poll` `summaryStatements`, `summaryRows`, `summaryRowBytes`, `summaryBytes` (the new counts and the cached readiness, KTD4); PR21 re-bases `ui-page-refresh` (all rows), `ui-static` (all rows) and `pack-cli` (`tarballBytes`, file count) to the new page. `ui-commit` stays unchanged: the `appearance` event is not sent on a ledger commit. Governs R32.
- KTD12. **Agent-facing and CLI text stays.** `readiness.line`, MCP replies, CLI output and `--json`, plugin texts and Telegram words are unchanged; the page's readiness words live in the status view (`problems[]`). Governs R5, R29.
- KTD13. **The Mac app and the extension draw server fields.** `Format.swift`, `summary.js` and `popup/model.js` draw `badge`, `tooltip`, `needs_you`, job `status_line` and `action_states`; local words remain only for states without a server (no token, unreachable, CLI missing or too old, first-run sheets, the native App Settings window). Downloads in the Mac window use `WKDownloadDelegate` with a save panel; the app adds `TidegapMac/<version> (downloads)` to its web view's user agent, and the server's attachment state allows Save there and says "Saving works in the browser" for an older app. Governs R20, R21, R22.
- KTD14. **"Start it with the Mac" is a page button over the install code.** `POST /api/service/install` (page token and `macos` token, rate-limited, one at a time) runs `tidegap install`'s code without prompts; the click is the consent (the rule of `docs/plans/2026-10-30-2136-fix-usage-popover-and-statusline-hook-plan.md` KTD8). Its outcome sentence comes back in the status view. Tests stub `launchctl` and `systemctl` as the install tests do. Governs R5.

### High-Level Technical Design

Who words what, after the program:

```mermaid
flowchart LR
  subgraph Server[page server and core]
    C["core: taskActions, readiness, jobs, usage, ledger"] --> V["views/*.ts: words, actions, needs-you, rows, agenda, status, move, task, journal, timeline, jobs, settings"]
    V --> W1["GET /api/view/* (page, Mac window)"]
    V --> W2["GET /api/summary + needs_you, badge, tooltip"]
    V --> W3["GET /api/tasks, /api/jobs with states=1"]
  end
  W1 --> P["page ui/next: draws, routes, keys, focus"]
  W2 --> M["Mac menu bar, tooltip, menu"]
  W2 --> E["extension badge, popup"]
  W3 --> E
  W3 --> M
```

The switch over the program's life:

```mermaid
stateDiagram-v2
  [*] --> OldPage: PR1 merged (switch off by default; ui/next not packed)
  OldPage --> OldPage: PR2-PR20 merge (old page unchanged; view routes additive)
  OldPage --> NewPage: PR21 (files move to ui/, old page deleted, switch removed)
  NewPage --> [*]: one build for the owner
```

PR dependencies (solid: needed to start; dotted: merge order only, or a gate on one unit where labelled):

```mermaid
flowchart TB
  PR1[PR1 foundation] --> PR3[PR3 design system]
  PR2[PR2 actions, counts, words] --> PR4[PR4 status, usage, theme]
  PR3 --> PR5[PR5 shell]
  PR4 --> PR5
  PR2 --> PR6[PR6 rows, agenda view, bulk]
  PR6 --> PR7[PR7 task detail, failures, Move]
  PR5 --> PR8[PR8 agenda screen]
  PR6 --> PR8
  PR7 -.->|gates U23 only| PR8
  PR2 --> PR9[PR9 jobs views]
  PR8 --> PR10[PR10 task pane]
  PR7 --> PR10
  PR9 --> PR11[PR11 extension]
  PR3 --> PR11
  PR6 --> PR12[PR12 journal, timeline views]
  PR8 --> PR13[PR13 jobs screens]
  PR9 --> PR13
  PR9 --> PR14[PR14 Mac menu]
  PR4 --> PR15[PR15 settings views]
  PR9 --> PR16[PR16 job form]
  PR13 -.-> PR16
  PR4 --> PR17[PR17 Mac window]
  PR7 --> PR17
  PR14 --> PR17
  PR12 --> PR18[PR18 journal, timeline screens]
  PR8 --> PR18
  PR15 --> PR19[PR19 settings screens]
  PR5 --> PR19
  PR15 --> PR20[PR20 notifications, extension tokens]
  PR19 --> PR20
  PR18 --> PR21[PR21 flip]
  PR20 --> PR21
  PR10 --> PR21
  PR16 --> PR21
  PR11 --> PR21
  PR14 --> PR21
  PR17 --> PR21
```

### Mockups: surface, screen, unit, how to render

Viewports: wide 1280×900, mac 1100×760, narrow 420×860, tall 1280×1700. Scenarios (KTD8): `fresh` (empty ledger), `day` (the `ui-seed` mix: waiting, running, batch, completed with receipt and attachments, a question and its reply, failed model, failed command, failed job run, cancelled, late; 6 jobs in every state), `volume` (20,412 finished, 50 pending with 10 at one hour, 20 unread results, 5 unread failures, 120-character titles, look-alike job names; built with `scripts/perf/seed.mjs`), `jobs200`, `service-off`, `usage` (statusline and Codex readings from fixtures), `channels` (fake services, as `scripts/qa/ui-flows.mjs` S2.29), `telegram` (fake Telegram API).

| Mockup id | Surface | Screen (state) | Unit | Scenario · route · steps |
|---|---|---|---|---|
| `agenda` | page | Agenda (healthy) | U21 | day · `#/agenda` · wide and mac |
| `agenda-many` | page | Agenda (volume) | U21 | volume · `#/agenda` |
| `agenda-empty` | page | Agenda (fresh) | U21 | fresh · `#/agenda` |
| `not-ready` | page | shell (service off; connection lost) | U12, U14 | service-off · `#/agenda`; then stop the server |
| `loading-error` | page | shell (loading, load failed, refresh failed) | U12 | day · stubs: hold, 500, 500 after load |
| `timeline` | page | Timeline | U48 | day · `#/timeline` |
| `journal` | page | Journal with a result in the pane | U47 | day · `#/journal/task/<completed>` |
| `journal-find` | page | Journal (search at volume) | U47 | volume · `#/journal?q=inbox%20summary` · Job and Date filters |
| `journal-empty` | page | Journal (nothing yet; no match) | U47 | fresh; day with `q=invoice larch` |
| `task-scheduled` | page | task pane (waiting) | U27 | day · `#/agenda/task/<waiting>` |
| `task-running` | page | task pane (Claude Code running) | U27 | day · `#/agenda/task/<running>` |
| `task-batch` | page | task pane (batch) | U27 | day · `#/agenda/task/<submitted>` |
| `task-completed` | page | task pane (completed) | U28 | day · `#/journal/task/<completed>` |
| `task-reply` | page | task pane (question, reply) | U28 | day · `#/journal/task/<question>` · `R`, type, `⌘↵` |
| `task-failed` | page | task pane (failed model) | U29 | day · `#/agenda/task/<failed>` |
| `task-failed-command` | page | task pane (failed command) | U29 | day · Retry → confirmation |
| `task-job-run` | page | task pane (failed job run) | U29 | day · `#/agenda/task/<job run>` |
| `task-cancelled` | page | task pane (cancelled) | U27 | day · `#/journal/task/<cancelled>` |
| `task-missing` | page | task pane (missing; not loaded) | U27 | day · unknown id; stub 500 |
| `later` | page | Move (presets) | U23 | day · `m` on a waiting row |
| `reschedule` | page | Move (Pick a time) | U23 | day · Move → Pick a time, each mode |
| `row-menu` | page | row menu per row kind | U22 | day · right-click each row kind |
| `confirmations` | gallery, page | confirmation dialogs | U8, then the owning screens | gallery; live in U22, U29, U35, U43, U52-U54 |
| `toasts` | gallery, page | toasts | U8, U23 | gallery; live in U23 |
| `shortcuts` | page | shortcuts dialog | U13 | day · `?` |
| `jobs` | page | Jobs (each state) | U34 | day · `#/jobs` |
| `jobs-many` | page | Jobs (200) | U34 | jobs200 · `#/jobs` |
| `jobs-empty` | page | Jobs (none, templates) | U34 | fresh · `#/jobs` |
| `job-new-prompt` | page | job form (prompt) | U42 | fresh · `#/jobs/new` · fill |
| `job-new-command` | page | job form (command) | U42 | day · `#/jobs/new` · Runs: command |
| `job-cadences` | page | job form (each cadence) | U42 | day · Repeats each value |
| `job-invalid` | page | job form (errors; changed elsewhere) | U43 | day · blur empty fields; change the job through the API |
| `job-read-only` | page | job form (ended; removed; read access) | U43 | day · ended job; removed job; extension-token view |
| `job-history` | page | job pane (runs) | U35 | day · `#/jobs/job/<id>` |
| `job-run-now` | page | Jobs (Run now states) | U34, U35 | day · Run now on a running and an idle job |
| `readiness` | page | readiness dialog | U14 | service-off and day · status → Why? |
| `usage` | page | Claude limits popover | U14 | usage · Claude limit control |
| `settings` | page | Settings › General | U49 | day · `#/settings/general` |
| `settings-region` | page | Settings › Grid region | U50 | day; with `--region PL`; search "Atlantis" |
| `settings-limits` | page | Settings › Run limits | U51 | day · open a cell editor; narrow |
| `settings-channels` | page | Settings › Notifications | U52 | channels · `#/settings/notifications` |
| `telegram` | page | Settings › Notifications › Telegram (4 steps) | U53 | telegram · each step |
| `apps` | page | Settings › Browser extension | U54 | day · page token; Mac window token |
| `link-expired` | page | boot (expired link) | U12 | no token |
| `narrow` | page | every view at 420 px | U12, then each screen | narrow viewport over agenda, pane, settings |
| `mac-menubar` | mac-native | menu bar title, tooltip, menu | U36, U37 | model snapshot |
| `mac-window-states` | mac-native | window states | U44 | model snapshot |
| `mac-first-run` | mac-native | first launch sheets | U44 | model snapshot |
| `mac-settings` | mac-native | App Settings window | U44 | model snapshot |
| `mac-notifications` | mac-native | notifications | U38 | model snapshot |
| `extension-popup` | extension | popup | U30 | day · popup with an extension token |
| `extension-options` | extension | options | U31 | options page |
| `design-system` | gallery | tokens and components | U6-U8 | gallery page |

### Sequencing

- Stream A (server views) runs its PRs one after another: PR2, PR4, PR6, PR7, PR9, PR12, PR15. Stream B (page) runs PR1, PR3, PR5, PR8, PR10, PR13, PR16, PR18; once stream A has ended it may split into B (PR18) and B' (PR19, then PR20). Stream C (native) runs PR11, PR14, PR17.
- Batches, at most 3 streams: (1) PR1, PR2. (2) PR3, PR4. (3) PR5, PR6. (4) PR7; PR8 starts when PR6 has merged and builds U23 after PR7 has merged. (5) PR9, PR10. (6) PR12, PR13, PR11. (7) PR15, PR16, PR14. (8) PR18, PR19, PR17. (9) PR20. (10) PR21.
- Merge order is the PR number. Merge turn, serialized by the orchestrator: rebase on `main`; CHANGELOG entry under `[Unreleased]`; `pnpm gen:tests` (and `pnpm gen:docs` when docs content changed); the gate; merge. After each merge of PR1-PR10, PR12, PR13, PR15, PR16 and PR18-PR21, `pnpm qa ui` runs once on `main`, alone: the server PRs can break the old page, which is still the released one. PR11, PR14 and PR17 change only the clients, which `qa ui` does not drive.
- Per PR (KD3): work → `pnpm ui:shot <the PR's ids> --theme both` by the orchestrator, compared with the mockups → one `ce-code-review` pass with fixes → tests and gate → PR. Pictures of each finished screen go to the owner.

#### Stream file lists

No two PRs that can run at the same time share a file. `CHANGELOG.md`, the README test-count markers and the generated docs files are touched only at the merge turn.

| PR | Stream | Files |
|---|---|---|
| PR1 | B | `packages/cli/src/ui/server.ts`, `packages/cli/package.json`, `packages/cli/ui/next/*` (all stubs), `packages/cli/test/ui-next-static.test.ts` (new), `scripts/ui-states/shot.mjs`, `scenarios.mjs`, `states/*.mjs`, `shot.test.mjs` (all new), `scripts/ui-seed.mjs`, `package.json` (script), `scripts/qa/gate.mjs`, `scripts/qa/ui-next-flows.mjs` (new), `scripts/qa/ui-next/` (new) |
| PR2 | A | `packages/cli/src/ui/views/router.ts`, `words.ts`, `actions.ts`, `needs-you.ts` (new), `packages/cli/src/ui/api.ts`, `summary.ts`, `jobs-api.ts`, `packages/core-ts/src/storage/sqlite.ts` (view reads, KTD5), `packages/core-ts/test/storage-view-reads.test.ts` (new), `packages/cli/test/ui-view-words.test.ts`, `ui-view-actions.test.ts`, `ui-view-needs-you.test.ts`, `ui-api-identity.test.ts`, `fixtures/api-golden-0.32.0/` (new), `ui-summary.test.ts`, `docs/spec/ui-client-api.md`, `scripts/perf/workloads.mjs`, `scripts/perf/budgets/ui.json`, `ui-views.json` (new) |
| PR3 | B | `packages/cli/ui/next/tokens.css`, `components.css`, `kit.js`, `scripts/ui-states/gallery.html`, `gallery.mjs` (new), `scripts/ui-states/states/system.mjs`, `packages/cli/test/ui-next-kit.test.ts`, `ui-next-contrast.test.ts` (new) |
| PR4 | A | `packages/cli/src/ui/views/status.ts`, `usage.ts` (new), `packages/cli/src/ui/appearance.ts`, `service-install.ts` (new), `packages/cli/src/ui/server.ts`, `events.ts`, `views/router.ts`, `packages/cli/test/ui-view-status.test.ts`, `ui-view-usage.test.ts`, `ui-appearance.test.ts`, `ui-service-install.test.ts` (new), `docs/spec/ui-client-api.md`, `scripts/perf/workloads.mjs`, `budgets/ui-views.json` |
| PR5 | B | `packages/cli/ui/next/index.html`, `boot.js`, `boot-words.js`, `app.js`, `api.js`, `state.js`, `shell.js`, `shell.css`, `keys.js`, `status.js`, `packages/cli/test/ui-next-shell.test.ts`, `ui-next-keys.test.ts`, `ui-next-literals.test.ts` (new), `scripts/ui-states/states/shell.mjs`, `scripts/qa/ui-next/shell.mjs` |
| PR6 | A | `packages/cli/src/ui/views/rows.ts`, `agenda.ts`, `bulk.ts` (new), `views/router.ts`, `packages/core-ts/src/storage/sqlite.ts`, `packages/core-ts/test/storage-view-reads.test.ts`, `packages/cli/test/ui-view-rows.test.ts`, `ui-view-agenda.test.ts`, `ui-view-bulk.test.ts` (new), `docs/spec/ui-client-api.md`, `scripts/perf/workloads.mjs`, `budgets/ui-views.json` |
| PR7 | A | `packages/cli/src/ui/views/task.ts`, `failures.ts`, `move.ts` (new), `views/router.ts`, `views/actions.ts`, `views/rows.ts`, `packages/cli/test/ui-view-task.test.ts`, `ui-view-failures.test.ts`, `ui-view-move.test.ts` (new), `docs/spec/ui-client-api.md`, `scripts/perf/workloads.mjs`, `budgets/ui-views.json` |
| PR8 | B | `packages/cli/ui/next/agenda.js`, `agenda.css`, `row.js`, `rows.css`, `row-menu.js`, `move.js`, `undo.js`, `packages/cli/test/ui-next-agenda.test.ts`, `ui-next-rows.test.ts`, `ui-next-move.test.ts` (new), `scripts/ui-states/states/agenda.mjs`, `rows.mjs`, `scripts/qa/ui-next/agenda.mjs` |
| PR9 | A | `packages/cli/src/ui/views/jobs.ts`, `job.ts`, `job-form.ts` (new), `views/router.ts`, `packages/cli/src/ui/jobs-api.ts`, `packages/cli/test/ui-view-jobs.test.ts`, `ui-view-job.test.ts`, `ui-view-job-form.test.ts` (new), `docs/spec/ui-client-api.md`, `scripts/perf/workloads.mjs`, `budgets/ui-views.json` |
| PR10 | B | `packages/cli/ui/next/task-pane.js`, `task-pane.css`, `reply.js`, `attachments.js`, `packages/cli/test/ui-next-task-pane.test.ts` (new), `scripts/ui-states/states/task.mjs`, `scripts/qa/ui-next/task-pane.mjs` |
| PR11 | C | `apps/extension/src/popup/*`, `apps/extension/src/options/*`, `apps/extension/src/lib/summary.js`, `api.js`, `notify.js`, `apps/extension/test/*` (popup, summary, notify, settings), `apps/extension/README.md`, `apps/web/content/docs/05-apps.md` (extension section), `scripts/ui-states/states/extension.mjs`, `scripts/ui-states/ext-shim.js` (new) |
| PR12 | A | `packages/cli/src/ui/views/journal.ts`, `timeline.ts` (new), `views/router.ts`, `packages/core-ts/src/storage/sqlite.ts`, `packages/core-ts/test/storage-view-reads.test.ts`, `packages/cli/test/ui-view-journal.test.ts`, `ui-view-timeline.test.ts` (new), `docs/spec/ui-client-api.md`, `scripts/perf/workloads.mjs`, `budgets/ui-views.json` |
| PR13 | B | `packages/cli/ui/next/jobs.js`, `jobs.css`, `job-pane.js`, `job-pane.css`, `packages/cli/test/ui-next-jobs.test.ts` (new), `scripts/ui-states/states/jobs.mjs`, `scripts/qa/ui-next/jobs.mjs` |
| PR14 | C | `apps/macos/TidegapKit/Sources/TidegapKit/Format.swift`, `Models.swift`, `Events.swift`, `apps/macos/Tidegap/StatusItemController.swift`, `AppModel.swift`, `LocalNotificationChannel.swift`, `apps/macos/TidegapKit/Tests/TidegapKitTests/FormatTests.swift`, `ModelsTests.swift`, `EventsTests.swift`, `MenuSnapshotTests.swift` (new), `apps/macos/README.md`, `apps/web/content/docs/05-apps.md` (Mac section), `scripts/ui-states/states/mac.mjs` |
| PR15 | A | `packages/cli/src/ui/views/settings.ts`, `channels.ts`, `tokens.ts` (new), `views/router.ts`, `packages/cli/src/ui/clients.ts`, `packages/cli/test/ui-view-settings.test.ts`, `ui-view-channels.test.ts`, `ui-view-tokens.test.ts` (new), `ui-clients.test.ts`, `docs/spec/ui-client-api.md` |
| PR16 | B | `packages/cli/ui/next/job-form.js`, `job-form.css`, `packages/cli/test/ui-next-job-form.test.ts` (new), `scripts/ui-states/states/job-form.mjs`, `scripts/qa/ui-next/job-form.mjs` |
| PR17 | C | `apps/macos/Tidegap/WebPageWindow.swift`, `SettingsView.swift`, `TidegapApp.swift`, `apps/macos/TidegapKit/Sources/TidegapKit/PageLoad.swift`, `Connection.swift`, `APIClient.swift`, `Downloads.swift` (new), `apps/macos/TidegapKit/Tests/TidegapKitTests/PageLoadTests.swift`, `ConnectionTests.swift`, `APIClientTests.swift`, `DownloadsTests.swift` (new), `MenuSnapshotTests.swift`, `apps/macos/README.md`, `apps/web/content/docs/05-apps.md` (Mac section) |
| PR18 | B | `packages/cli/ui/next/journal.js`, `journal.css`, `timeline.js`, `timeline.css`, `packages/cli/test/ui-next-journal.test.ts`, `ui-next-timeline.test.ts` (new), `scripts/ui-states/states/journal.mjs`, `timeline.mjs`, `scripts/qa/ui-next/journal.mjs`, `timeline.mjs` |
| PR19 | B' | `packages/cli/ui/next/settings.js`, `settings.css`, `region.js`, `limits.js`, `packages/cli/test/ui-next-settings.test.ts` (new), `scripts/ui-states/states/settings.mjs`, `scripts/qa/ui-next/settings.mjs` |
| PR20 | B' | `packages/cli/ui/next/notifications.js`, `notifications.css`, `telegram.js`, `tokens-section.js`, `qr.js`, `packages/cli/test/ui-next-notifications.test.ts` (new), `scripts/ui-states/states/notifications.mjs`, `scripts/qa/ui-next/notifications.mjs` |
| PR21 | B | everything under `packages/cli/ui/`, `packages/cli/src/ui/server.ts`, `packages/cli/package.json`, `assets/images.lock.json` and brand outputs, `packages/cli/test/ui-*.test.ts` (old page tests removed, `ui-next-*` renamed), `scripts/qa/gate.mjs`, `ui-flows.mjs`, `ui-next-flows.mjs`, `scripts/qa/ui-next/`, `scripts/perf/workloads.mjs`, `budgets/ui.json`, `packages.json`, `scripts/capture-screens.mjs`, `apps/web/public/screens/*`, `apps/web/content/docs/*.md` (page sections), `docs/spec/ui-client-api.md`, `scripts/ui-states/*` |

Files shared across PRs, always in sequence: `views/router.ts`, `docs/spec/ui-client-api.md`, `scripts/perf/workloads.mjs`, `budgets/ui-views.json` (stream A, then PR21); `server.ts` (PR1 → PR4 → PR21); `jobs-api.ts` (PR2 → PR9); `views/actions.ts` (PR2 → PR7); `views/rows.ts` (PR6 → PR7); `packages/core-ts/src/storage/sqlite.ts` and its view-reads test (PR2 → PR6 → PR12); `MenuSnapshotTests.swift` (PR14 → PR17); `apps/web/content/docs/05-apps.md`, `apps/macos/README.md` (PR11 → PR14 → PR17 → PR21); `scripts/qa/gate.mjs` (PR1 → PR21). PR16 and PR13 run in different batches; PR19 and PR20 run one after the other in stream B'.

### System-Wide Impact

- **Clients:** older Mac apps and extensions keep working against every PR (KTD6). New Mac and extension builds work against the released 0.32 CLI by feature detection.
- **Agents:** no agent-facing text changes (KTD12).
- **Ledger:** no schema change; new reads only, each bounded and budgeted (KTD5, KTD11).
- **Package:** `ui/next` is not packed before PR21; PR21 re-bases `pack-cli`.
- **Docs:** page docs change once, in PR21; Mac and extension docs change with their PRs.
- **Owner's install:** nothing changes until the one build after PR21 (KD4).

### Risks and cuts

| Risk or costly item | Recommendation |
|---|---|
| The server words everything: view answers grow and every label waits for a server round trip. | Words are read once at boot and cached by server version; view answers are budgeted (KTD11); the boot words cover the time before the first answer. |
| Search and paging over 20,000 tasks while events arrive: the loaded window, the counts and the "new events" pill disagree. | Every view answer carries `version`; the page never merges events into a loaded list, it shows the pill and refetches on Show (R9); a test runs a search, writes a task, and checks the pill and the refetched counts. |
| Action states in three clients, with old clients connected. | Opt-in `states=1` and additive summary fields (KTD6); byte-identity tests; feature detection in both clients. |
| The pane and keyboard focus (Previous/Next, mark read on open, focus return, rail and bottom-bar breakpoints). | One focus model in U13, tested with the fake DOM; flows per screen at the three widths. |
| Native downloads in `WKWebView` (KD2). | Keep. U18 (PR7) lands the server-side grey "Saving works in the browser" state and the user-agent check (KTD13); U45 lands the delegate and the marker. If the delegate cannot be tested in TidegapKit, U45 ships it behind the marker and the final build checks it. |
| "Start it with the Mac" runs `tidegap install` from the page server, whose environment differs from a terminal (KD2). | Keep. Reuse the install code and the launcher resolution "Start it" already uses (KTD14); tests stub the service manager; the final build checks it on the owner's Mac. |
| An FTS index for Journal search. | Cut for now (KTD5); `LIKE` first, FTS only if the measured search passes 150 ms. It does: about 250 ms at 20,000 tasks (PR12, #371); FTS is a follow-up. |
| Drag and drop onto a day dock (`dnd.js`). | Cut: not in the design; Move… and `m` cover it. |
| Same-hour buckets, folded days, the live pill, the rail width, `⌘Z`, job templates, region search with operator names, time-zone display names. | Keep: each is small once the view answer carries the data, and each answers a volume or plain-words requirement. |
| The 72-hour ribbon on the Agenda and the Timeline view both kept (KD2). | Keep; one forecast helper (created in U16, reused by U33) serves both. |
| The two page trees live for weeks; a fix on the old page is needed meanwhile. | A real defect on the old page is fixed in its own PR on the old files only; PR21's deletion makes it moot. |
| Mac-native mockups cannot be pictured without running the app on the owner's Mac. | Model snapshots in TidegapKit tests (U36-U38, U44); pictures at the final build, which is the owner's gate (KD5). |

---

## Implementation Units

Every unit's rollback is a revert of its PR unless the unit says otherwise: before PR21 no unit changes what a released user sees (KTD1, KTD6). "Moves" cites rows of Appendix A, the places where today's page computes or words something itself.

### Unit Index

| U-ID | Title | Key files | Depends on |
|---|---|---|---|
| U1 | Start switch and the new page's file set | `ui/server.ts`, `ui/next/*` | none |
| U2 | Mockup shot harness | `scripts/ui-states/*` | U1 |
| U3 | Server word list and formatting | `views/words.ts`, `views/router.ts` | none |
| U4 | Action states with reasons | `views/actions.ts` | U3 |
| U5 | Needs-you, late rule, badge | `views/needs-you.ts`, `summary.ts` | U3 |
| U6 | Tokens and themes | `ui/next/tokens.css` | U1 |
| U7 | Controls | `ui/next/kit.js`, `components.css` | U6 |
| U8 | Overlays: popovers, confirmations, toasts | `ui/next/kit.js`, `components.css` | U7 |
| U9 | Status view and "Start it with the Mac" | `views/status.ts`, `service-install.ts` | U3, U4 |
| U10 | Usage view | `views/usage.ts` | U3 |
| U11 | Theme setting | `appearance.ts`, `server.ts` | U3 |
| U12 | Shell: layout, routes, pane, states | `ui/next/shell.js`, `app.js` | U7, U9 |
| U13 | Keyboard, focus and shortcuts | `ui/next/keys.js` | U12 |
| U14 | Sidebar foot: status, readiness, Claude limit | `ui/next/status.js` | U9, U10, U12 |
| U15 | Row presenter | `views/rows.ts` | U4, U5 |
| U16 | Agenda view | `views/agenda.ts` | U15 |
| U17 | Bulk acts | `views/bulk.ts` | U15 |
| U18 | Task detail view | `views/task.ts` | U15 |
| U19 | Failure sentences, attempts, retry confirmation | `views/failures.ts` | U18 |
| U20 | Move presets and preview | `views/move.ts` | U4 |
| U21 | Agenda screen | `ui/next/agenda.js` | U12, U16 |
| U22 | Rows and the row menu | `ui/next/row.js`, `row-menu.js` | U8, U15 |
| U23 | Move popover, undo, `⌘Z` | `ui/next/move.js`, `undo.js` | U20, U22 |
| U24 | Jobs list view | `views/jobs.ts` | U4 |
| U25 | Job pane view | `views/job.ts` | U24 |
| U26 | Job form words | `views/job-form.ts` | U3 |
| U27 | Pane frame and the waiting, running, batch, cancelled, missing states | `ui/next/task-pane.js` | U12, U18 |
| U28 | Completed, reply, attachments | `ui/next/reply.js`, `attachments.js` | U27 |
| U29 | Failed states | `ui/next/task-pane.js` | U19, U27 |
| U30 | Extension popup | `apps/extension/src/popup/*` | U4, U5, U6, U24 |
| U31 | Extension options | `apps/extension/src/options/*` | U30 |
| U32 | Journal view | `views/journal.ts` | U15 |
| U33 | Timeline view | `views/timeline.ts` | U15 |
| U34 | Jobs list screen | `ui/next/jobs.js` | U22, U24 |
| U35 | Job pane screen | `ui/next/job-pane.js` | U25, U34 |
| U36 | Mac menu bar title and tooltip | `Format.swift` | U5 |
| U37 | Mac menu | `StatusItemController.swift` | U36, U24 |
| U38 | Mac notifications | `LocalNotificationChannel.swift`, `Events.swift` | U36 |
| U39 | Region and limits words | `views/settings.ts` | U3, U4 |
| U40 | Channels and Telegram view | `views/channels.ts` | U4 |
| U41 | Tokens and General view | `views/tokens.ts`, `clients.ts` | U4, U11 |
| U42 | Job form layout and controls | `ui/next/job-form.js` | U8, U26 |
| U43 | Job form validation, footer, conflict, read-only | `ui/next/job-form.js` | U42 |
| U44 | Mac window states, first run, App Settings | `PageLoad.swift`, `SettingsView.swift` | U36 |
| U45 | Native downloads | `Downloads.swift`, `WebPageWindow.swift` | U18 |
| U46 | Theme before first paint in the Mac window | `WebPageWindow.swift` | U11 |
| U47 | Journal screen | `ui/next/journal.js` | U22, U32 |
| U48 | Timeline screen | `ui/next/timeline.js` | U33 |
| U49 | Settings frame and General | `ui/next/settings.js` | U12, U41 |
| U50 | Grid region | `ui/next/region.js` | U39, U49 |
| U51 | Run limits | `ui/next/limits.js` | U39, U49 |
| U52 | Notifications list and one-step forms | `ui/next/notifications.js` | U40, U49 |
| U53 | Telegram | `ui/next/telegram.js` | U40, U52 |
| U54 | Browser extension section | `ui/next/tokens-section.js` | U41, U49 |
| U55 | The flip | `ui/`, `server.ts`, `package.json` | all page units |
| U56 | QA and budgets re-based | `scripts/qa/*`, `scripts/perf/*` | U55 |
| U57 | Docs, site screens, issue #343 | `apps/web/content/docs/*`, `apps/web/public/screens/*` | U55 |

### PR1: `ui/next-foundation`

Waits on: nothing.

### U1. Start switch and the new page's file set

- **Goal:** the page server can serve the new page, and nothing of it is reachable otherwise (KTD1, KTD9).
- **Requirements:** R33.
- **Files:** `packages/cli/src/ui/server.ts`, `packages/cli/package.json` (`files` leaves out `ui/next`), `packages/cli/ui/next/` (stubs: `index.html`, `boot.js`, `boot-words.js`, `app.js`, `api.js`, `state.js`, `kit.js`, `tokens.css`, `components.css`, `shell.js`, `shell.css`, `keys.js`, `status.js`, `row.js`, `rows.css`, `row-menu.js`, `move.js`, `undo.js`, `agenda.js`, `agenda.css`, `task-pane.js`, `task-pane.css`, `reply.js`, `attachments.js`, `journal.js`, `journal.css`, `timeline.js`, `timeline.css`, `jobs.js`, `jobs.css`, `job-pane.js`, `job-pane.css`, `job-form.js`, `job-form.css`, `settings.js`, `settings.css`, `region.js`, `limits.js`, `notifications.js`, `notifications.css`, `telegram.js`, `tokens-section.js`, `qr.js`), `packages/cli/test/ui-next-static.test.ts` (new).
- **Approach:**
  1. `TIDEGAP_UI_NEXT=1` read once at server start selects a second fixed static map (same headers, gzip-from-memory and CSP as today; `docs/solutions/best-practices/loopback-web-ui-hardening.md`).
  2. Each stub module exports a `render()` that draws "not built yet" from the word list (no literal), so the shell routes to every view from PR5 on.
  3. `qr.js` starts as a copy of today's `ui/qr.js` (the encoder is pure and stays page-side).
- **Mockups:** none.
- **Acceptance:** without the variable, every old static path answers byte-identically to 0.32.0 and every `ui/next` path answers 404; with it, every listed file answers and no other path does; `npm pack` of `@tidegap/cli` lists no `ui/next` file.
- **Test scenarios:** static map with and without the switch; a path outside the map (`/next/../ui/app.js`, encoded dots) answers 404 in both modes; the token still never appears in any served file; pack file list. Every module of `ui/next` other than PR1's own (`boot.js`, `boot-words.js`, `app.js`, `qr.js`) is either the stub or built; a built module must be loaded by a `packages/cli/test/ui-next-*.test.ts` of its own (the test imports `ui/next/<file>`). A screen PR replaces its stubs and adds that test; it never edits `ui-next-static.test.ts` (rule added in PR3).
- **Verification:** CLI tests; gate; `pnpm perf --check` (`ui-static`, `pack-cli` unchanged).
- **Rollback:** revert.

### U2. Mockup shot harness

- **Goal:** one command renders any ready mockup id beside its mockup, light and dark (KTD8).
- **Requirements:** R23.
- **Files:** `scripts/ui-states/shot.mjs`, `scripts/ui-states/scenarios.mjs`, `scripts/ui-states/states/{shell,system,agenda,rows,task,jobs,job-form,journal,timeline,settings,notifications,extension,mac}.mjs`, `scripts/ui-states/shot.test.mjs` (all new), `scripts/ui-seed.mjs` (exports its seeding helpers; CLI flags unchanged), `package.json` (`ui:shot`), `scripts/qa/gate.mjs` (the `ui` area also runs `ui-next-flows.mjs`), `scripts/qa/ui-next-flows.mjs` (new; runs every file in `scripts/qa/ui-next/`).
- **Approach:**
  1. Registry entries for all 53 ids of the mockup table, each with surface, scenario, route, viewport, steps, stubs and `ready: false`.
  2. Scenarios build on `ui-seed.mjs` and `scripts/perf/seed.mjs`; invented data only, the synthetic session id.
  3. Mockup capture opens the committed `design.html` at `#<id>`, sets its theme switch, and captures that section; the side-by-side image is one HTML page captured by the same browser (no image library).
  4. Renderer as `scripts/capture-screens.mjs` (playwright-core with the installed Chrome or `TIDEGAP_CHROME_PATH`).
  5. Deterministic pictures (review of PR1): every process of a run reads one fixed clock (`scripts/ui-states/clock.mjs`: Sat 5 Dec 2026 11:40, `Europe/Paris`, the day the mockups show) and the page's clock is fixed too; each picture gets a fresh page server on the home as the scenario left it; the home path and the default port are fixed. The same id run twice gives byte-identical pictures. A state the run cannot build (a stub no request reached, a route id not in the ledger, a page error, a ready id with nothing to open) fails the id. The side picture pairs the render with the content area of the mockup's window (title bar or browser bar left out, named in the entry's `chrome`), at the same pixel size.
  6. `scenarios.mjs` is closed after PR1: no later PR lists it. A screen that needs more state than its scenario adds it in its own `states/<group>.mjs` as the entry's `prepare(ctx)` hook (runs after the scenario, on the same clock, before the server starts; may return `{ ids }`). A change every screen needs goes to the orchestrator.
- **Mockups:** none (the tool).
- **Acceptance:** `pnpm ui:shot design-system --theme both` writes the mockup images and reports the render as "not ready"; `pnpm ui:shot all` lists 53 ids; output never lands in the repo.
- **Test scenarios:** the registry has exactly the 52 ids plus `design-system`, each once, in `design.html` order; every entry names an existing scenario; the HOME the harness builds is outside the real home and `~/.tidegap`; `--out` inside the repo is refused; an unknown id exits with the list of ids.
- **Verification:** `node --test scripts/ui-states/shot.test.mjs`; one run of `pnpm ui:shot design-system` by the orchestrator.
- **Rollback:** revert.

### PR2: `ui/api-actions-and-counts`

Waits on: nothing. Separate PR: KD3 (at most 3 units per PR; this group is stream A's foundation).

### U3. Server word list and formatting

- **Goal:** one place on the server words and formats everything the surfaces show (KTD2).
- **Requirements:** R1, R29.
- **Files:** `packages/cli/src/ui/views/words.ts`, `packages/cli/src/ui/views/router.ts` (new), `packages/cli/src/ui/api.ts` (mounts `/api/view/`), `packages/cli/test/ui-view-words.test.ts` (new), `docs/spec/ui-client-api.md` (view routes: scope, `tz`, `version`).
- **Approach:**
  1. The fixed labels of `design.md` "Words" that are not data-dependent, keyed, served by `GET /api/view/words` with a version for caching.
  2. Formatters: 24-hour time, day words (today, tomorrow, weekday, date), durations ("95 min"), grams, counts with thousands separators, relative ages, band words from `packages/core-ts/src/data/bands.json` (one source, Moves dom.js `bandOf`, `timeline.js:127`).
  3. `tz` query parameter validated with `Intl`; else the server's zone.
  4. Router: scope check per view (page token and `macos` token; words also for extension tokens): 403 for a known view the caller may not use, 404 for an unknown view.
- **Mockups:** none.
- **Acceptance:** every formatter gives the design's strings for the design's examples ("Sun 03:00", "today 15:00", "95 min", "20,412", "2.1 g"); a banned-word sweep over the list passes (AE6).
- **Test scenarios:** times across a DST change in `Europe/Paris` and `America/New_York`; midnight and 23:59 day words; an invalid `tz` falls back; a 120-character title passes through unchanged; every term R29 bans absent from every label; an extension token gets words, 403 on any other known view, and 404 on an unknown one.
- **Verification:** CLI tests; gate.
- **Rollback:** revert.

### U4. Action states with reasons

- **Goal:** every task and job action carries allowed or a reason; never-applicable actions are absent (KTD3).
- **Requirements:** R2, R25, R27.
- **Files:** `packages/cli/src/ui/views/actions.ts` (new), `packages/cli/src/ui/api.ts` (`states=1` on task list and detail), `packages/cli/src/ui/jobs-api.ts` (`states=1` on jobs), `packages/cli/test/ui-view-actions.test.ts` (new), `ui-api-identity.test.ts` (extended; it already pins the 0.30.0 reads), `packages/cli/test/fixtures/api-golden-0.32.0/` (new, KTD6), `docs/spec/ui-client-api.md`.
- **Approach:**
  1. Inputs: core `taskActions` and job actions (unchanged), readiness, caller kind, a running run of the job, the usage reading, the host (KTD13, attachment Save filled in by U18).
  2. Reasons from the design: "Tasks cannot run now", "Run now and Move are off while a task runs.", "Already sent to the provider", "A run is running now", "Resume it first", "A secret is missing", "Claude limit until 16:30", "A run already starts at 14:35, within 5 minutes.", the cancelled-task line, the command-task line.
  3. Confirmations (R25) as `confirm` payloads with the design's texts.
  4. Moves: `agenda.js:27,114` (`ranNow`), `row.js:59`, `dialog.js:210-222`, `app.js:617`, `jobs.js:197`.
- **Mockups:** feeds `row-menu`, `job-run-now`, `extension-popup`.
- **Acceptance:** with the service off, Run now on a waiting model task is `{allowed: false, reason: "Tasks cannot run now"}` (AE3); a command task has no `runNow`, `reschedule`, `later` or `reply`; an extension caller has no `reply`; bodies without `states=1` are byte-identical to 0.32.0.
- **Test scenarios:** each status × runner × caller combination against a table; a job with a running run; a paused, an ended and a secret-missing job; Retry on a job run absent and its explanation present; byte identity of `/api/tasks`, `/api/tasks/<id>`, `/api/jobs` without `states=1` on the 0, 1k and 20k fixtures.
- **Verification:** CLI tests; gate.
- **Rollback:** revert.

### U5. Needs-you, late rule, badge

- **Goal:** one needs-you count and one late rule for every surface (KTD4).
- **Requirements:** R3, R7, R14, R20, R22.
- **Files:** `packages/cli/src/ui/views/needs-you.ts` (new), `packages/cli/src/ui/summary.ts`, `packages/core-ts/src/storage/sqlite.ts` (unread failures by cause, KTD5), `packages/core-ts/test/storage-view-reads.test.ts` (new), `packages/cli/test/ui-view-needs-you.test.ts` (new), `ui-summary.test.ts`, `docs/spec/ui-client-api.md` (summary fields; the badge rule's steps 3-6 now come as `badge`), `scripts/perf/workloads.mjs`, `scripts/perf/budgets/ui.json` (`ui-app-poll` summary rows), `scripts/perf/budgets/ui-views.json` (new area).
- **Approach:**
  1. Late causes: tasks cannot run (service off, with "oldest due"), waits for a running task ("Waits for “…”, which has run for 95 min."), the Mac was asleep, two checks passed without a start.
  2. Summary appends `needs_you`, `badge { text, tone }`, `tooltip` (the design's tooltip lines); its other fields stay byte-identical.
  3. Moves: `agenda.js:45` (`isOverdue`), `agenda.js:53` (`isDue`), `app.js:217-220`, `app.js:338-346`, `Format.swift:71-85,103-110,121-128`, `summary.js:52-58,72-96`.
- **Mockups:** feeds `agenda`, `mac-menubar`, `extension-popup`.
- **Acceptance:** AE1 and AE2; `ui-app-poll` rises only by the reads KTD4 names (two counts, one cached readiness read per 30 s) and the bytes of the new fields; the new budget is the measured value.
- **Test scenarios:** Covers AE1. Covers AE2. A Run now task 3 minutes after its press is not late; after two checks with no start it is late with its cause; with the service off every due task is late with one cause; a failure opened or dismissed leaves the count; the badge text for 0, 1, 99, 100 and not-ready (`!`, `! 2`); summary byte identity of the old fields.
- **Verification:** CLI tests; `pnpm perf --check`; gate.
- **Rollback:** revert.

### PR3: `ui/design-system`

Waits on: PR1 (needed to start: the stubs and the harness). Separate PR: KD3 (design system first, at most 3 units).

### U6. Tokens and themes

- **Goal:** the design's tokens in both themes, chosen by `data-theme` (KTD7).
- **Requirements:** R19, R31.
- **Files:** `packages/cli/ui/next/tokens.css`, `packages/cli/test/ui-next-contrast.test.ts` (new).
- **Approach:** the token table and scales of `design.md` "Design system"; `[data-theme=light]`, `[data-theme=dark]`, `[data-theme=system]` with `prefers-color-scheme`; reduced motion turns transitions off; the five band pairs only for the grid.
- **Mockups:** `design-system` (via U7's gallery).
- **Acceptance:** every text and background pair of the table meets its stated ratio (AA 4.5:1 at 12 px at least) in both themes, parsed from the CSS file.
- **Test scenarios:** contrast of every named pair including bands, accent, toast and danger in both themes; `system` resolves to each theme under each media value.
- **Verification:** CLI tests; `pnpm ui:shot design-system --theme both`.
- **Rollback:** revert.

### U7. Controls

- **Goal:** buttons, fields, segmented controls, chips, tags, rows and the disabled-with-reason pair, each from `action_states` (R2).
- **Requirements:** R2, R17, R27, R31.
- **Files:** `packages/cli/ui/next/kit.js`, `packages/cli/ui/next/components.css`, `scripts/ui-states/gallery.html`, `scripts/ui-states/gallery.mjs` (new), `scripts/ui-states/states/system.mjs`, `packages/cli/test/ui-next-kit.test.ts` (new).
- **Approach:**
  1. `actionButton(state)` draws a button and, when not allowed, the grey button plus its reason as visible text; absent state draws nothing.
  2. One form column of 480 px, labels above, a pair splits evenly; field 32, button 28/24/32, touch 44 when narrow; copy chip.
  3. The gallery page imports the kit and draws every component in both themes from a fixture of server words and states.
- **Mockups:** `design-system`.
- **Acceptance:** the gallery matches `design-system` beside the mockup in both themes; no control draws a literal text.
- **Test scenarios:** allowed, not allowed with reason, absent; accessible name equals the visible words; disabled buttons stay focusable for their reason to be read; copy chip copies its value and announces "Copied." from the word list.
- **Verification:** CLI tests; `pnpm ui:shot design-system --theme both`.
- **Rollback:** revert.

### U8. Overlays: popovers, confirmations, toasts

- **Goal:** popovers anchored at an element, confirmations with Keep, toasts at the sidebar foot with undo and an error variant.
- **Requirements:** R6, R15, R25, R26, R31.
- **Files:** `packages/cli/ui/next/kit.js`, `packages/cli/ui/next/components.css`, `scripts/ui-states/gallery.html`, `scripts/ui-states/states/system.mjs`, `packages/cli/test/ui-next-kit.test.ts`.
- **Approach:** a menu is a 3-cell grid (icon, label, time or key) and never covers another menu or a row it does not belong to; dialogs and popovers keep focus and return it; a confirmation draws the server's `confirm` payload; toasts are `role="status"`, refusals `role="alert"` with the red edge, undo bar 5 s.
- **Mockups:** `confirmations`, `toasts` (gallery states).
- **Acceptance:** the gallery states match both mockups in both themes.
- **Test scenarios:** focus trap and return; Escape closes a popover and returns focus to its anchor; a popover near the viewport edge flips side; a second toast stacks above the first; reduced motion removes the slide.
- **Verification:** CLI tests; `pnpm ui:shot confirmations,toasts --theme both`.
- **Rollback:** revert.

### PR4: `ui/api-status-usage-theme`

Waits on: PR2 (needed to start: words and action states). Separate PR: KD3.

### U9. Status view and "Start it with the Mac"

- **Goal:** one status, one banner, one readiness dialog with fixes, in plain words (R5).
- **Requirements:** R5, R26, R29.
- **Files:** `packages/cli/src/ui/views/status.ts`, `packages/cli/src/ui/service-install.ts` (new), `packages/cli/src/ui/server.ts` (route), `views/router.ts`, `packages/cli/test/ui-view-status.test.ts`, `ui-service-install.test.ts` (new), `docs/spec/ui-client-api.md`, `scripts/perf/workloads.mjs`, `budgets/ui-views.json` (`ui-view-status`).
- **Approach:**
  1. `GET /api/view/status`: status words ("Tasks run", "Tasks may not run", "Tasks will not run"), the banner, connection-independent lines, the readiness problems in fix order with their fix kind (Start it, Start it with the Mac, copy path, Open task, Cancel it…), and Details (last check, interval, log and data file under Details only).
  2. `POST /api/service/install` per KTD14.
  3. `readiness.line` unchanged (KTD12).
  4. Moves: `dispatcher.js:13-33`, `app.js:273-279`, `app.js:289,324` and `jobs.js:25` (`TICKER_CODES`), `app.js:318-366`, `app.js:380-395`, `jobs.js:27,223`.
- **Mockups:** feeds `not-ready`, `readiness`.
- **Acceptance:** with the service off the view says "Tasks will not run: Tidegap's background service is not running on this Mac." with Start it and "Start it with the Mac"; no visible string holds a banned word.
- **Test scenarios:** service running, stale (42 min), off, a missing Gemini key, a long-running task holding due tasks; install success, already installed, refused by the service manager, a second click while one runs; an extension token gets 403 on install.
- **Verification:** CLI tests; `pnpm perf --check`; gate.
- **Rollback:** revert.

### U10. Usage view

- **Goal:** the sidebar's Claude limit control and its popover, worded on the server.
- **Requirements:** R1, R26.
- **Files:** `packages/cli/src/ui/views/usage.ts` (new), `views/router.ts`, `packages/cli/test/ui-view-usage.test.ts` (new), `docs/spec/ui-client-api.md`.
- **Approach:** the fullest window, the threshold, "old" readings, Codex, setup and reconnect sentences, Show spend; Moves: `usage.js:45-105`, `usage.js:175-196`, `usage.js:302-306` and its format helpers.
- **Mockups:** feeds `usage`.
- **Acceptance:** each design line for usage renders from fixtures ("Claude 5h · 72% · Resets 16:30", "old · Reading from 13:40, 52 min ago", "No reading yet · Set up", "Could not read them").
- **Test scenarios:** no reading, fresh, stale, unreadable, Codex present, spend requested.
- **Verification:** CLI tests; gate.
- **Rollback:** revert.

### U11. Theme setting

- **Goal:** System, Light or Dark stored by the server and painted from the first frame (KTD7).
- **Requirements:** R19.
- **Files:** `packages/cli/src/ui/appearance.ts` (new), `packages/cli/src/ui/server.ts` (route, `index.html` variants), `packages/cli/src/ui/events.ts` (`appearance` event), `packages/cli/test/ui-appearance.test.ts` (new), `docs/spec/ui-client-api.md`.
- **Approach:** the region setting's storage and guard rules; three cached `index.html` variants for `ui/next` only; rate limit as the region writes.
- **Mockups:** feeds `settings` (Appearance), AE5.
- **Acceptance:** a stored Dark serves `data-theme="dark"` in the first byte stream of `index.html`; a guarded config folder answers 409 as the region route does.
- **Test scenarios:** Covers AE5 (server half). Set and read each value; an unknown value answers 400 with the server's sentence; an extension token gets 403; the event reaches an SSE client; `ui-commit` event counts unchanged.
- **Verification:** CLI tests; `pnpm perf --check`; gate.
- **Rollback:** revert; the stored key is ignored by older versions.

### PR5: `ui/next-shell`

Waits on: PR3, PR4 (both needed to start). Separate PR: KD3 (first screen PR).

### U12. Shell: layout, routes, pane, states

- **Goal:** the window of `design.md` "Structure": sidebar with counts, list, pane; rail and bottom bar; boot, loading, error, offline and expired states.
- **Requirements:** R1, R4, R26, R30.
- **Files:** `packages/cli/ui/next/index.html`, `boot.js`, `boot-words.js`, `app.js`, `api.js`, `state.js`, `shell.js`, `shell.css`, `packages/cli/test/ui-next-shell.test.ts`, `ui-next-literals.test.ts` (new), `scripts/ui-states/states/shell.mjs`, `scripts/qa/ui-next/shell.mjs`.
- **Approach:**
  1. Routes `#/<view>[/<task|job>/<id>]`, plus `#/jobs/new` and `#/jobs/edit/<id>` (the job form) and `#/settings/<section>`; the token leaves the address bar as today.
  2. State keeps the last view answer and its `version`; events mark the view stale and raise the "N new events · Show" pill; nothing reorders under the pointer (R9).
  3. Widths: ≥ 1,100 sidebar 208 + list + pane 440-520; 720-1,100 rail 64; < 720 one column, bottom bar, full-width pane with Back, Previous, Next.
  4. Settings link only when the status view says the caller may open Settings (R30).
  5. `ui-next-literals.test.ts` enforces KTD2's literal rule over every `ui/next` module from now on.
  6. `ui/next/index.html` carries the brand-mark start and end markers and the block `scripts/build-brand.mjs` writes, as today's `index.html` does.
- **Mockups:** `not-ready` (banner, connection lost), `loading-error`, `link-expired`, `narrow` (shell part).
- **Acceptance:** the four ids match their mockups in both themes; the literal test passes.
- **Test scenarios:** route parsing and history; pill count after 3 events, Show refetches once; a hidden page refreshes once on becoming visible (batch 46 rule); expired link page with no token; offline banner after the event stream drops and recovery; Settings link absent for a caller without Settings.
- **Verification:** CLI tests; `pnpm ui:shot not-ready,loading-error,link-expired,narrow --theme both`; `qa ui` after merge.
- **Rollback:** revert.

- **Handed to the server** (one small server PR after #364; the page side lands with PR8). The page draws none of these until the server sends them:
  - the Jobs count in the sidebar (PR9);
  - the Timeline hint "clean now": done in #371 (`status.timeline_hint`, from the forecast cache the Agenda and the Timeline share);
  - the short narrow pill "Claude 72%": done in #367 (`usage.control.short`);
  - a tone per readiness problem: done in #367 (`status.dialog.problems[].tone`);
  - the words of the "N new events · Show" pill: done in #367 (`words.events`);
  - the times in "as of 14:31" and "lost its link at 14:31": done in #367 (`as_of` on every view answer);
  - a "may open Settings" flag (R30): done in #367 (`status.can_open_settings`);
  - key caps inside the shortcut sentences (`Esc`, `f`, `⇧C`, `⌘↵`): done in #367 (`words.shortcuts.lines`);
  - a sentence per view for "Could not load …" ("Could not load finished tasks."): done in #367 (`words.loading.failed`);
  - a `confirm` on the task's `cancel` action state ("Cancel this task?" / Yes, cancel / Keep, design.md "Questions kept"), which "Cancel it…" asks before it cancels once present: done in #367 (also on the `cancel_task` fix).

### U13. Keyboard, focus and shortcuts

- **Goal:** every key has a button and every button reachable by keyboard; the shortcuts dialog.
- **Requirements:** R6, R31.
- **Files:** `packages/cli/ui/next/keys.js`, `packages/cli/test/ui-next-keys.test.ts` (new), `scripts/ui-states/states/shell.mjs`.
- **Approach:** `j`/`k` move the selection and the pane follows; Enter, Escape, `1`-`4`, `/`, `f`, `.`, `?`, `n`, `m` (`r` alias), `c`, `⇧C`, `u`, `R`, `⌘↵`, `⌘Z` dispatch to the view's actions by name; keys never fire inside a field except `⌘↵` and Escape; skip link "Skip to tasks".
- **Mockups:** `shortcuts`.
- **Acceptance:** the dialog matches; each listed key reaches its action through the same path as its button.
- **Test scenarios:** key map per view; keys inside a text field; focus returns to the row after the pane closes; `?` toggles the dialog.
- **Verification:** CLI tests; `pnpm ui:shot shortcuts --theme both`.
- **Rollback:** revert.

### U14. Sidebar foot: status, readiness, Claude limit

- **Goal:** the sidebar foot's status and Claude limit, the readiness dialog and the usage popover.
- **Requirements:** R5, R26.
- **Files:** `packages/cli/ui/next/status.js`, `packages/cli/ui/next/shell.css`, `packages/cli/test/ui-next-shell.test.ts`, `scripts/ui-states/states/shell.mjs`, `scripts/qa/ui-next/shell.mjs`.
- **Approach:** draws U9 and U10 answers; Start it and Start it with the Mac post and show the server's outcome; the status view refetches every 60 s while visible (KTD2); the theme follows the `appearance` event.
- **Mockups:** `not-ready` (sidebar status), `readiness`, `usage`.
- **Acceptance:** the three ids match in both themes.
- **Test scenarios:** each status state; a failed Start it shows "Start it failed: <sentence>. Nothing changed."; the popover's Connect Claude Code posts once; an `appearance` event switches the theme without a reload.
- **Verification:** CLI tests; `pnpm ui:shot not-ready,readiness,usage --theme both`.
- **Rollback:** revert.

### PR6: `ui/api-agenda`

Waits on: PR2 (needed to start); PR4 (merge order only). Separate PR: KD3.

### U15. Row presenter

- **Goal:** one server presenter for a task row in every list: status word, time, lines, preview, band, tags, acts.
- **Requirements:** R1, R7, R13, R27, R29.
- **Files:** `packages/cli/src/ui/views/rows.ts` (new), `packages/cli/test/ui-view-rows.test.ts` (new).
- **Approach:**
  1. Status words of the design (Waiting, Running, In a provider batch, Completed, Failed, Cancelled); one time column value ("Sun 03:00", "now" never paired with a contradicting word, "starts within 5 minutes").
  2. Lines: "Why 15:00: …" with the percent cleaner than now and the estimate; preview = the last lines of a result or the plain error sentence (from U19's classifier once it lands; the raw first line until then); "From" label (folder name and session title, resume command as a chip value; paths only under Details).
  3. Tags (Failed, New result, Late 3 h, Job run, Repeats daily, "Next in series · not queued yet", Batch) and the two or three row acts with `action_states`.
  4. Moves: `dom.js:256-265,271,278,284`, `row.js:26,36,39,103,124-132,155`, `agenda.js:39,110-122,166,174-176`, `journal.js:24,120,138,185,194-203`.
- **Mockups:** feeds `agenda`, `journal`, `row-menu`.
- **Acceptance:** every row variant of the `day` scenario gives the design's words; the issue #343 contradiction ("running · due now · runs on the next tick") cannot occur.
- **Test scenarios:** each status × runner; a reply and a Run now task ("starts within 5 minutes"); a quota-reset series; a 120-character title; a result of 3,000 JSON lines (preview cut, untrusted text kept as text); a session origin with no title; banned-word sweep.
- **Verification:** CLI tests; gate.
- **Rollback:** revert.

### U16. Agenda view

- **Goal:** `GET /api/view/agenda` answers the whole Agenda (R7).
- **Requirements:** R7, R9, R11, R32.
- **Files:** `packages/cli/src/ui/views/agenda.ts` (new), `views/router.ts`, `packages/core-ts/src/storage/sqlite.ts` (group pages by cursor, KTD5), `packages/core-ts/test/storage-view-reads.test.ts`, `packages/cli/test/ui-view-agenda.test.ts` (new), `docs/spec/ui-client-api.md`, `scripts/perf/workloads.mjs`, `budgets/ui-views.json` (`ui-view-agenda`).
- **Approach:**
  1. Groups in R7's order with counts and sub-heads at volume ("Failed · 5"); one cause = one row with "Retry N"; Running with elapsed time; days with count and cleanest hour or "forecast not available yet"; days beyond the next three folded; same-hour buckets ("10 tasks at 21:00 · …, and 7 more"); "Show N more" pages of a group (`group`, `cursor`).
  2. The strip: region, "clean now until 17:00", the 72-hour band ribbon from a forecast helper this unit creates in `views/agenda.ts` and U33 reuses; the jobs line.
  3. Empty state with its three steps.
  4. Moves: `agenda.js:59,69,96,102,144-163,185-232`, `agenda.js:88-106` (drop labels: removed with DnD), `timeline.js:39`, `state.js:73-79,132-160,188`.
  5. Layout rules the mockups imply, as named constants in `views/agenda.ts` (`AGENDA`), so the page never re-derives them: the Agenda is dense from 30 tasks in all (needs you, running, waiting): `agenda` (23 waiting and a few more: under 30) is drawn open, `agenda-many` (50 waiting, 25 needing you) dense; new results show 3, and 2 when dense (`agenda-many`: 2 drawn, "Show 18 more results"); Today and Tomorrow open by date, Today only when dense; an hour with 3 or more tasks is one bucket; an open day shows 4 items. Each side of each boundary has a test.
  6. Order of the days: a waiting row sits at the time `Date.parse` reads (SQL narrows, JavaScript orders). The ledger pages only planned times in both cores' form, whose stored text sorts as the time; the rows without a planned time ("not planned yet") or in another form are placed in memory.
- **Mockups:** feeds `agenda`, `agenda-many`, `agenda-empty`.
- **Acceptance:** `volume` at 20k answers with at most the pending rows, the shown unread rows and the counts (enforced in `ui-view-agenda`); the day header never prints `null` (#343).
- **Test scenarios:** fresh; day; volume; a day without forecast; 10 tasks in one hour; 20 unread results (3 shown, "Show 17 more"); paging a group by cursor while a task is added (the cursor stays stable); clock sweep across midnight; `version` moves on a task write.
- **Verification:** CLI tests; `pnpm perf --check`; gate.
- **Rollback:** revert.

### U17. Bulk acts

- **Goal:** "Mark N results read", "Dismiss N failures", "Retry N" as one request each (R8).
- **Requirements:** R8, R26.
- **Files:** `packages/cli/src/ui/views/bulk.ts` (new), `views/router.ts`, `packages/cli/test/ui-view-bulk.test.ts` (new), `docs/spec/ui-client-api.md`.
- **Approach:** `POST /api/view/bulk { act, group, version }` acts on the rows the caller saw at `version` (ids resolved server-side from the group at that version, capped at the group size); per-row refusals return as one sentence ("2 of 5 could not be retried: …"); each row goes through the same core call as its single act. As built: the body carries the act's `ids` (at most 200), each checked against its state now; `version` refuses only a value ahead of the ledger; read and dismiss write in one transaction; a row already in the state asked for counts as already done.
- **Mockups:** feeds `agenda`, `agenda-many`.
- **Acceptance:** a bulk act changes exactly the rows of the group seen; a row that changed since is skipped and named.
- **Test scenarios:** read 20, dismiss 5, retry 3 with one already retried; a stale `version`; an extension token gets 403; rate limit.
- **Verification:** CLI tests; gate.
- **Rollback:** revert.

### PR7: `ui/api-task-detail-and-move`

Waits on: PR6 (needed to start: the row presenter). Separate PR: KD3.

- **Done in #369** (U18, U19, U20, plus the row menu). Where it differs from the units below:
  - the Move preview is a read, `GET /api/view/move/<id>?mode=&day=&time=`, not a POST; it writes nothing;
  - the pane's place in its list is `?group=<the Agenda group or section id>`: the server finds the task in that group and answers `head.position` `{text, previous, next}`; the page sends no number;
  - the row menu is not on the Agenda row: `GET /api/view/task/<id>?menu=1` answers it when it opens, from the same action states; "Run the job now" there and in the pane is the Jobs view's own state;
  - one undo shape, #367's `{line, kept}`; Move's choices add `send`; a Cancel sent after its window carries `waiting: true` and is refused when the task started meanwhile;
  - U19's job-run line is Retry grey with `The job retries its runs. Next try 05:42.`, the failure count in `action_note`;
  - a waiting `command` task: the page does not offer Run now, Move or Later; the routes still accept them (released behaviour; the owner decides whether the CLI and the routes refuse too).

### U18. Task detail view

- **Goal:** `GET /api/view/task/<id>` answers the pane per runner and status (R13).
- **Requirements:** R13, R14, R21, R26, R30.
- **Files:** `packages/cli/src/ui/views/task.ts` (new), `views/router.ts`, `views/actions.ts` (attachment Save state by host, KTD13), `packages/cli/test/ui-view-task.test.ts` (new), `docs/spec/ui-client-api.md`, `scripts/perf/workloads.mjs`, `budgets/ui-views.json` (`ui-view-task`).
- **Approach:**
  1. Sections per kind (model, Claude Code, command, job run, batch, cancelled, missing) in the design's order: result or error first, Schedule, From, History, Details folded, Attachments, Carbon receipt (one sentence, "signed ✓", "unsigned", "mock"), Conversation and the reply note, Command and Output for a command.
  2. Position in the list the pane was opened from ("2 of 14 today") from the list view's group and cursor.
  3. `open=1` marks an unread task read in the same request.
  4. Moves: `detail.js:112,207-209,231-242,298-304,316,328,342,409,419,468-591,613-643`, `dom.js:308`.
- **Mockups:** feeds `task-*`.
- **Acceptance:** each `task-*` scenario row answers the design's sections and words; a command task has no Conversation and no token count (#343).
- **Test scenarios:** each kind; running Claude Code (prompt hidden, "3 new lines"); an attachment expired, not attached, previewable; Mac user agent with and without the downloads marker; unknown id 404 with the "not here" words; `open=1` twice marks once.
- **Verification:** CLI tests; `pnpm perf --check`; gate.
- **Rollback:** revert.

### U19. Failure sentences, attempts, retry confirmation

- **Goal:** a failure says what happened and what helps; the raw message stays folded (R13).
- **Requirements:** R13, R25, R29.
- **Files:** `packages/cli/src/ui/views/failures.ts` (new), `packages/cli/src/ui/views/task.ts`, `packages/cli/src/ui/views/rows.ts` (preview uses it), `packages/cli/test/ui-view-failures.test.ts` (new).
- **Approach:** classes: rate limit, not signed in, exit code (with the last line), time limit, provider down, batch lost, key missing, unknown (falls back to the error's first line); attempt lines ("Attempt 1 · too many requests (temporary)"); "Tidegap tried twice, 30 minutes apart."; job runs: "No Retry on a job's run: …" with next try and the count to auto-pause; the command retry `confirm` with command and folder. Moves: `detail.js:439-452`, `app.js:450-478`.
- **Mockups:** feeds `task-failed`, `task-failed-command`, `task-job-run`, `agenda` (Failed rows).
- **Acceptance:** each class gives its design sentence; an unknown error never shows exception text beyond the error's own first line.
- **Test scenarios:** one stored error per class from today's providers' real error shapes (invented values); a job run at failure 1 of 3 and at 3 of 3; a command with exit code 2 and a last line of 500 characters.
- **Verification:** CLI tests; gate.
- **Rollback:** revert.

### U20. Move presets and preview

- **Goal:** one Move with the presets, then Pick a time with a preview (R15).
- **Requirements:** R15, R27.
- **Files:** `packages/cli/src/ui/views/move.ts` (new), `views/router.ts`, `packages/cli/test/ui-view-move.test.ts` (new), `docs/spec/ui-client-api.md`.
- **Approach:**
  1. `GET /api/view/move/<id>`: the four presets with times and reasons (After the Claude limit resets from the usage reading, else the design's "Tidegap does not know when your limit resets…" with Connect), the never-earlier note.
  2. `POST /api/view/move/<id>/preview { mode, day, time, finish_by }`: "Runs Sun 6 Dec at 03:00 · very clean 31 g/kWh" or the error under the field ("That time has passed. Pick a time after 14:32.") and Move's reason; the write stays `POST /api/tasks/<id>/postpone`, unchanged.
  3. Moves: `dialog.js:107,122-206,286-296`, `app.js:481-562`.
- **Mockups:** feeds `later`, `reschedule`.
- **Acceptance:** preview and write agree on the hour for every mode; preset reasons match the design.
- **Test scenarios:** each preset at 22:30, 23:30 and 00:10; limit reset known, unknown, passed; each Pick a time mode; a day that is over; DST night.
- **Verification:** CLI tests; gate.
- **Rollback:** revert.

### PR8: `ui/next-agenda`

Waits on: PR5, PR6 (needed to start); PR7 (needed before U23 starts). Separate PR: KD3.

Also draws the fields of ui/api-shell-words: problem tones, cancel confirmation, key caps, per-view load sentence, new-events pill, As-of label, short Claude pill, Settings flag.

### U21. Agenda screen

- **Goal:** the Agenda drawn from U16 (R7, R9).
- **Requirements:** R7, R8, R9, R11.
- **Files:** `packages/cli/ui/next/agenda.js`, `packages/cli/ui/next/agenda.css`, `packages/cli/test/ui-next-agenda.test.ts` (new), `scripts/ui-states/states/agenda.mjs`, `scripts/qa/ui-next/agenda.mjs`.
- **Approach:** sticky day headers; folded days open on click and keep their state per session; group acts call U17; the strip and its Timeline link; the empty state's Copy and New job.
- **Mockups:** `agenda`, `agenda-many`, `agenda-empty`, `narrow` (Agenda).
- **Acceptance:** the ids match in both themes at their viewports; nothing moves while events arrive (pill only).
- **Test scenarios:** draw each scenario answer; "Show N more" appends without moving rows above; bulk act toast and refusal toast; live pill.
- **Verification:** CLI tests; `pnpm ui:shot agenda,agenda-many,agenda-empty,narrow --theme both`; `qa ui` after merge.
- **Rollback:** revert.

### U22. Rows and the row menu

- **Goal:** row variants with words as acts, the right-click menu, `⋯` and `.`.
- **Requirements:** R2, R6, R27.
- **Files:** `packages/cli/ui/next/row.js`, `rows.css`, `row-menu.js`, `packages/cli/test/ui-next-rows.test.ts` (new), `scripts/ui-states/states/rows.mjs`.
- **Approach:** row 32 or 46 px, full-width titles, unread dot, selected and focused states; the menu lists every act with its state, key and reason lines; confirmations from `confirm` payloads (Stop series).
- **Mockups:** `row-menu`, `confirmations` (Stop series).
- **Acceptance:** the id matches for each row kind in both themes; no hover-only act.
- **Test scenarios:** menu items per row kind; disabled items keep their reason; `.` and right-click open the same menu; touch path through `⋯`.
- **Verification:** CLI tests; `pnpm ui:shot row-menu --theme both`.
- **Rollback:** revert.

### U23. Move popover, undo, `⌘Z`

- **Goal:** Move at the row with presets and Pick a time; Cancel and Move undo for 5 s and with `⌘Z`.
- **Requirements:** R15, R25.
- **Files:** `packages/cli/ui/next/move.js`, `packages/cli/ui/next/undo.js`, `packages/cli/test/ui-next-move.test.ts` (new), `scripts/ui-states/states/agenda.mjs`, `scripts/qa/ui-next/agenda.mjs`.
- **Approach:** draws U20; system date and time inputs with 24-hour values; preview on change; nothing sent until the undo window ends (as today).
- **Mockups:** `later`, `reschedule`, `toasts` (live).
- **Acceptance:** the three ids match in both themes.
- **Test scenarios:** each preset; each mode with an error under the field; `⌘Z` within and after the window; undo after a refusal shows the refusal toast.
- **Verification:** CLI tests; `pnpm ui:shot later,reschedule,toasts --theme both`; `qa ui` after merge.
- **Rollback:** revert.

### PR9: `ui/api-jobs`

Waits on: PR2 (needed to start); PR7 (merge order only). Separate PR: KD3.

### U24. Jobs list view

- **Goal:** `GET /api/view/jobs` answers the Jobs list in groups with problem lines (R12).
- **Requirements:** R12, R27, R32.
- **Files:** `packages/cli/src/ui/views/jobs.ts` (new), `views/router.ts`, `packages/cli/src/ui/jobs-api.ts` (`status_line` on `/api/jobs` items with `states=1`), `packages/cli/test/ui-view-jobs.test.ts` (new), `docs/spec/ui-client-api.md`, `scripts/perf/workloads.mjs`, `budgets/ui-views.json` (`ui-view-jobs`).
- **Approach:** groups and state buttons with counts; sort by next run; filter (title, what it runs, where); Planned paged by 50; problem lines with fix (a secret's copy line, sign in, held by the limit, retry planned, the Mac was asleep); guarantee reworded ("Runs every weekday between 00:00 and 08:00, at the cleanest hour."); next and last phrases; empty state with templates. Moves: `jobs.js:18-20,42-86,96-194,210-226,237,323-329,433,440,471-478`.
- **Mockups:** feeds `jobs`, `jobs-many`, `jobs-empty`, `job-run-now`, `mac-menubar` (Jobs ▸), `extension-popup` (Jobs).
- **Acceptance:** each job state of the `day` scenario gives the design's line; 200 jobs answer with at most the shown page plus counts.
- **Test scenarios:** each state (planned, running, retry planned, held by limit, waiting after sleep, failing 2 of 3, paused by you, paused itself, ended, secret missing, wake set); filter matches look-alike names; paging; zone abbreviation when the job's zone differs.
- **Verification:** CLI tests; `pnpm perf --check`; gate.
- **Rollback:** revert.

### U25. Job pane view

- **Goal:** `GET /api/view/job/<id>` answers the job pane: runs with words and totals, acts (R16).
- **Requirements:** R16, R27.
- **Files:** `packages/cli/src/ui/views/job.ts` (new), `views/router.ts`, `packages/cli/test/ui-view-job.test.ts` (new), `docs/spec/ui-client-api.md`, `scripts/perf/workloads.mjs`, `budgets/ui-views.json` (`ui-view-job`).
- **Approach:** "Runs · 214 · 38.4 g CO₂e in all"; run lines (ok, "ok, late", failed, "retried 02:30 ✓", "Ran late: …"); Show 20 older by cursor; Run now, Pause, Resume, Remove…, Edit states; the Run now toast sentences. Moves: `jobs.js:489-503,629,636`.
- **Mockups:** feeds `job-history`, `job-run-now`.
- **Acceptance:** a job with 214 runs answers 20 and the totals.
- **Test scenarios:** no runs yet; a removed job; a running run; paging to the end.
- **Verification:** CLI tests; `pnpm perf --check`; gate.
- **Rollback:** revert.

### U26. Job form words

- **Goal:** the job form's words, errors and first-run footer from the server (R17).
- **Requirements:** R17, R28.
- **Files:** `packages/cli/src/ui/views/job-form.ts` (new), `views/router.ts`, `packages/cli/test/ui-view-job-form.test.ts` (new), `docs/spec/ui-client-api.md`.
- **Approach:** `POST /api/view/job-form/check { fields, touched }` returns per-field errors for touched fields only, "Fix N fields to save: …", the guarantee sentence, the first-run footer, the folder hint for a guarded folder, zone display names ("Paris (CET) · this Mac"); templates for "No jobs yet". The save routes stay as they are. Moves: `job-form.js:24-37,108-137,310-325,664`.
- **Mockups:** feeds `job-new-prompt`, `job-new-command`, `job-cadences`, `job-invalid`, `job-read-only`.
- **Acceptance:** each cadence gives its design sentence; an untouched form answers no error.
- **Test scenarios:** each field error; each cadence; a folder in Documents; an unknown zone; a check while the forecast is missing ("Could not check the first run…").
- **Verification:** CLI tests; gate.
- **Rollback:** revert.

### PR10: `ui/next-task-pane`

Waits on: PR7, PR8 (needed to start). Separate PR: KD3.

### U27. Pane frame and the waiting, running, batch, cancelled, missing states

- **Goal:** the reading pane with Previous, Next, position, Open full width, Close (R13).
- **Requirements:** R4, R13, R31.
- **Files:** `packages/cli/ui/next/task-pane.js`, `task-pane.css`, `packages/cli/test/ui-next-task-pane.test.ts` (new), `scripts/ui-states/states/task.mjs`, `scripts/qa/ui-next/task-pane.mjs`.
- **Approach:** draws U18; opening calls it with `open=1`; `j`/`k` walk the list the pane came from; focus returns to the row; full width under 720 px with Back.
- **Mockups:** `task-scheduled`, `task-running`, `task-batch`, `task-cancelled`, `task-missing`, `narrow` (pane).
- **Acceptance:** the five ids match in both themes.
- **Test scenarios:** Previous at the first row and Next at the last; the list changes while the pane is open (pill, the pane stays); a missing task; a load failure with Retry and Close.
- **Verification:** CLI tests; `pnpm ui:shot task-scheduled,task-running,task-batch,task-cancelled,task-missing --theme both`.
- **Rollback:** revert.

### U28. Completed, reply, attachments

- **Goal:** the completed pane, the reply box at the end of the conversation, attachments (R14, R21).
- **Requirements:** R13, R14, R21, R30.
- **Files:** `packages/cli/ui/next/reply.js`, `packages/cli/ui/next/attachments.js`, `packages/cli/ui/next/task-pane.js`, `packages/cli/test/ui-next-task-pane.test.ts`, `scripts/ui-states/states/task.mjs`.
- **Approach:** Send and `⌘↵` post the reply as today and open the new task; the box keeps its text on a refusal; Save follows its action state (grey "Saving works in the browser" with Open in browser in an older Mac window).
- **Mockups:** `task-completed`, `task-reply`.
- **Acceptance:** the ids match in both themes; the reply never lands under Late (AE2 on screen).
- **Test scenarios:** reply refused keeps the text; reply in the extension absent; attachment states; copy chips for the resume command and the result.
- **Verification:** CLI tests; `pnpm ui:shot task-completed,task-reply --theme both`; `qa ui` after merge.
- **Rollback:** revert.

### U29. Failed states

- **Goal:** failed model, failed command and failed job run panes (R13, R25).
- **Requirements:** R13, R25, R27.
- **Files:** `packages/cli/ui/next/task-pane.js`, `packages/cli/test/ui-next-task-pane.test.ts`, `scripts/ui-states/states/task.mjs`, `scripts/qa/ui-next/task-pane.mjs`.
- **Approach:** draws U19; Retry on a command asks with the command and folder; a job run shows Open job and Run the job now.
- **Mockups:** `task-failed`, `task-failed-command`, `task-job-run`, `confirmations` (Run the command again).
- **Acceptance:** the ids match in both themes.
- **Test scenarios:** retry toast "runs within 5 minutes"; retry while the service is off ("… is set to run now, but tasks cannot run …" with Start it); Keep closes the confirmation.
- **Verification:** CLI tests; `pnpm ui:shot task-failed,task-failed-command,task-job-run --theme both`.
- **Rollback:** revert.

### PR11: `ext/new-look`

Waits on: PR3, PR9 (needed to start). Separate PR: KD3 (stream C).

### U30. Extension popup

- **Goal:** the popup in the page's look and words, drawing server fields (R22).
- **Requirements:** R22, R26, R27, R29.
- **Files:** `apps/extension/src/popup/popup.css`, `popup.html`, `popup.js`, `model.js`, `apps/extension/src/lib/summary.js`, `api.js`, `notify.js`, `apps/extension/test/popup.test.js`, `popup-ui.test.js`, `summary.test.js`, `notify.test.js`, `apps/extension/README.md`, `apps/web/content/docs/05-apps.md` (extension section), `scripts/ui-states/states/extension.mjs`, `scripts/ui-states/ext-shim.js` (new).
- **Approach:** colours copied from `tokens.css` values at build (the extension cannot load the page's CSS); `badge`, `needs_you`, `action_states` (`states=1`) and job `status_line` drawn as sent; feature detection keeps today's drawing on an older CLI; questions kept ("Cancel this task?"); "Preview" stays. Moves: `summary.js:21-58,72-96`, `popup/model.js:8-26,95-112,155-168`, `notify.js:79-89`.
- **Mockups:** `extension-popup`.
- **Acceptance:** the id matches in both themes via the shim; against a 0.32 server the popup works as today.
- **Test scenarios:** connected, not connected, token refused, server down, empty, a disabled Run now with its reason, badge `!`, `?`, `off`, a number.
- **Verification:** `pnpm --filter ./apps/extension test` (as the package names it); `pnpm ui:shot extension-popup --theme both`.
- **Rollback:** revert.

### U31. Extension options

- **Goal:** the options page in the design's words.
- **Requirements:** R22.
- **Files:** `apps/extension/src/options/options.css`, `options.html`, `options.js`, `apps/extension/test/settings.test.js`, `scripts/ui-states/states/extension.mjs`.
- **Approach:** labels and hints of `design.md` "Extension"; Test connection prints the server's counts line.
- **Mockups:** `extension-options`.
- **Acceptance:** the id matches in both themes.
- **Test scenarios:** save without the host permission; test connection connected and refused.
- **Verification:** extension tests; `pnpm ui:shot extension-options --theme both`.
- **Rollback:** revert.

### PR12: `ui/api-journal-timeline`

Waits on: PR6 (needed to start); PR9 (merge order only). Separate PR: KD3.

### U32. Journal view

- **Goal:** `GET /api/view/journal` with search, filters, paging, total and jump (R10, KTD5).
- **Requirements:** R10, R32.
- **Files:** `packages/cli/src/ui/views/journal.ts` (new), `views/router.ts`, `packages/core-ts/src/storage/sqlite.ts` (journal page, count, cursor at a date, KTD5), `packages/core-ts/test/storage-view-reads.test.ts`, `packages/cli/test/ui-view-journal.test.ts` (new), `docs/spec/ui-client-api.md`, `scripts/perf/workloads.mjs`, `budgets/ui-views.json` (`ui-view-journal`).
- **Approach:** `q`, `status`, `job`, `from`, `to`, `runner`, `new`, `cursor`, `limit` (1,000); groups by day with marked match ranges; the header and end lines of the design; Mark all read as a bulk act (U17); jump returns the cursor of a date. Moves: `journal.js:44,75-115`.
- **Mockups:** feeds `journal`, `journal-find`, `journal-empty`.
- **Acceptance:** AE4; at 20k the first page reads at most 1,000 rows plus ties and one count; the search time at 20k is reported (KTD5 trigger).
- **Test scenarios:** Covers AE4. `%`, `_` and quotes in `q`; a match in the result only (second pass); filters combined; a cursor stable under new writes; jump to a date with no tasks; the newest 1,000 of 20,412.
- **Verification:** CLI tests; `pnpm perf --check`; gate.
- **Rollback:** revert.

### U33. Timeline view

- **Goal:** `GET /api/view/timeline`: curve, bands, markers, why column, source sentence (R11).
- **Requirements:** R11, R26.
- **Files:** `packages/cli/src/ui/views/timeline.ts` (new), `views/router.ts`, `packages/cli/test/ui-view-timeline.test.ts` (new), `docs/spec/ui-client-api.md`, `scripts/perf/workloads.mjs`, `budgets/ui-views.json` (`ui-view-timeline`).
- **Approach:** points with band keys; markers per hour with counts and hollow markers for "within 5 minutes"; deadlines; the waiting list with "why this hour" and "Show 4 more at Sun 03:00"; the sample-curve sentence. Moves: `timeline.js:54-98,171-198`.
- **Mockups:** feeds `timeline`, `agenda` (ribbon).
- **Acceptance:** the `day` scenario gives the design's markers and lines; a missing forecast says "Forecast unavailable. The list below is still current."
- **Test scenarios:** mock source; live source; no tasks in 72 h; 10 tasks at one hour.
- **Verification:** CLI tests; `pnpm perf --check`; gate.
- **Rollback:** revert.

### PR13: `ui/next-jobs`

Waits on: PR8, PR9 (needed to start). Separate PR: KD3.

### U34. Jobs list screen

- **Goal:** the Jobs list drawn from U24 (R12).
- **Requirements:** R12, R25, R27.
- **Files:** `packages/cli/ui/next/jobs.js`, `jobs.css`, `packages/cli/test/ui-next-jobs.test.ts` (new), `scripts/ui-states/states/jobs.mjs`, `scripts/qa/ui-next/jobs.mjs`.
- **Approach:** 46 px rows with fixed button places; state buttons; filter; Show N more; Remove… asks first; Run now toasts from the server.
- **Mockups:** `jobs`, `jobs-many`, `jobs-empty`, `job-run-now`.
- **Acceptance:** the ids match in both themes.
- **Test scenarios:** Pause and Resume move the row to its group after the server answers; Run now refused toast; templates open the form pre-filled.
- **Verification:** CLI tests; `pnpm ui:shot jobs,jobs-many,jobs-empty,job-run-now --theme both`; `qa ui` after merge.
- **Rollback:** revert.

### U35. Job pane screen

- **Goal:** the job pane drawn from U25 (R16).
- **Requirements:** R16, R25.
- **Files:** `packages/cli/ui/next/job-pane.js`, `job-pane.css`, `packages/cli/test/ui-next-jobs.test.ts`, `scripts/ui-states/states/jobs.mjs`.
- **Approach:** runs list with Show 20 older; Edit routes to the form in the main column; Remove job… confirmation.
- **Mockups:** `job-history`, `job-run-now` (pane part), `confirmations` (Remove job).
- **Acceptance:** the id matches in both themes.
- **Test scenarios:** paging older runs; a removed job; load failure with Retry.
- **Verification:** CLI tests; `pnpm ui:shot job-history --theme both`.
- **Rollback:** revert.

### PR14: `mac/needs-you-menu`

Waits on: PR9 (needed to start). Separate PR: KD3 (stream C).

The Mac window's "N jobs need you" subtitle reads `jobs_need_you` of `GET /api/view/needs-you` (PR9: the Jobs list's rule, the sidebar's count); `/api/summary` does not carry it.

### U36. Mac menu bar title and tooltip

- **Goal:** the menu bar shows what needs the person (R20).
- **Requirements:** R3, R20, R26.
- **Files:** `apps/macos/TidegapKit/Sources/TidegapKit/Format.swift`, `Models.swift`, `apps/macos/TidegapKit/Tests/TidegapKitTests/FormatTests.swift`, `ModelsTests.swift`, `MenuSnapshotTests.swift` (new), `scripts/ui-states/states/mac.mjs`.
- **Approach:** title from `badge` (nothing, number, `!`, `! 2`), `?` with its three causes and `off` kept local; tooltip lines from `tooltip`; fallback to today's queue title against an older CLI. Moves: `Format.swift:71-85,89-99,103-110,121-141,144-162`.
- **Mockups:** `mac-menubar` (title, tooltip) as a model snapshot.
- **Acceptance:** the snapshot lists the design's titles and tooltip lines for each state.
- **Test scenarios:** each badge state; no token; CLI missing; CLI too old; unreachable; old server without `badge`.
- **Verification:** `cd apps/macos/TidegapKit && swift test`.
- **Rollback:** revert.

### U37. Mac menu

- **Goal:** needs-you lines first, Jobs ▸ with problem jobs first, grey items with a reason line, the renames (R20).
- **Requirements:** R20, R27.
- **Files:** `apps/macos/Tidegap/StatusItemController.swift`, `AppModel.swift`, `apps/macos/TidegapKit/Sources/TidegapKit/Models.swift`, `apps/macos/TidegapKit/Tests/TidegapKitTests/MenuSnapshotTests.swift`, `apps/macos/README.md`, `apps/web/content/docs/05-apps.md` (Mac section).
- **Approach:** a pure menu model in TidegapKit (lines, items, enabled, reason) drawn by `StatusItemController`; "2 need you ▸", "12 new results…", "Next run 15:00"; Jobs ▸ from `/api/jobs?states=1`; "All 12 Jobs…", "New Job on Page…"; "Notifications and Grid…", "App Settings… ⌘,". Moves: `Format.swift:36-63`.
- **Mockups:** `mac-menubar` (menu) as a model snapshot.
- **Acceptance:** the snapshot equals the design's menu for the `day` fixture; a grey Run Now carries "A run is running now".
- **Test scenarios:** no jobs; 12 jobs with 2 failing; an old server without `status_line` (today's lines).
- **Verification:** Swift tests; docs-drift.
- **Rollback:** revert.

### U38. Mac notifications

- **Goal:** "Task completed", "Task failed" with Retry and Open, "Job run failed" with Open, "Clean window now" (R20).
- **Requirements:** R20, R26.
- **Files:** `apps/macos/Tidegap/LocalNotificationChannel.swift`, `apps/macos/TidegapKit/Sources/TidegapKit/Events.swift`, `apps/macos/TidegapKit/Tests/TidegapKitTests/EventsTests.swift`.
- **Approach:** cause lines from the failure sentence the server sends in the task event or detail (U19); Open routes to the pane.
- **Mockups:** `mac-notifications` as a model snapshot.
- **Acceptance:** the snapshot equals the design's four notifications.
- **Test scenarios:** a failed job run has Open and no Retry; a long title is cut; an old server (today's texts).
- **Verification:** Swift tests.
- **Rollback:** revert.

### PR15: `ui/api-settings`

Waits on: PR4 (needed to start); PR12 (merge order only). Separate PR: KD3.

### U39. Region and limits words

- **Goal:** the Grid region and Run limits sections' words and states from the server (R18).
- **Requirements:** R18, R26, R27.
- **Files:** `packages/cli/src/ui/views/settings.ts` (new), `views/router.ts`, `packages/cli/test/ui-view-settings.test.ts` (new), `docs/spec/ui-client-api.md`.
- **Approach:** region: one answer ("France (FR)"), Automatic / Set here / Set at start, region display names with operators, the search ranking (`q`), locked-by-start reason, sample-curve sentence; limits: value and source per cell, "— does not apply", editor hints and refusals. Moves: `region-card.js:20-153,283`, `limits-card.js:20,33,150`.
- **Mockups:** feeds `settings-region`, `settings-limits`.
- **Acceptance:** each region state of the mockup answers its words; "Atlantis" answers the no-match sentence.
- **Test scenarios:** auto, set, started with `--region`, approximate zone, mock source; each limit source; 0 and none.
- **Verification:** CLI tests; gate.
- **Rollback:** revert.

### U40. Channels and Telegram view

- **Goal:** the Notifications section answered by the server: order, states, acts, last line, Telegram steps (R18).
- **Requirements:** R18, R25, R26, R30.
- **Files:** `packages/cli/src/ui/views/channels.ts` (new), `views/router.ts`, `packages/cli/test/ui-view-channels.test.ts` (new), `docs/spec/ui-client-api.md`.
- **Approach:** Daily summary line; connected first, not set up as one line; states and acts per channel; "last message 14:02 ✓" and the failure sentence with its retry time; the forms' labels from the channel descriptors; Telegram pairing, listener and conflict states; one wording for "Telegram refused this token." (spec section 11). Moves: `channel-card.js:13-39,88-169,216-248,461`, `integrations.js:46,58-63,91-150,299`.
- **Mockups:** feeds `settings-channels`, `telegram`.
- **Acceptance:** each channel state of the `channels` scenario answers the design's words; secrets show as hints only.
- **Test scenarios:** each state; a 404 delivery; pairing with time left; another reader; listener off; the "This computer" card absent.
- **Verification:** CLI tests; gate.
- **Rollback:** revert.

### U41. Tokens and General view

- **Goal:** the Browser extension section and General from the server (R18).
- **Requirements:** R18, R25, R30.
- **Files:** `packages/cli/src/ui/views/tokens.ts` (new), `views/router.ts`, `packages/cli/src/ui/clients.ts` (reads `ui-clients-use.json`; never rewrites `ui-clients.json` from a request), `packages/cli/test/ui-view-tokens.test.ts` (new), `ui-clients.test.ts`, `docs/spec/ui-client-api.md` ("Connect the browser extension" makes extension tokens; the Mac app pairs itself).
- **Approach:** "Browser extension · added 2 days ago · last used 5 min ago", the Mac app line, Revoked lines; Create access token grey in the Mac window ("Works in a browser only: …"); General: version, "This page" sentence, help paragraph, theme state from U11. "Last used" lives in its own file beside the registry (`ui-clients-use.json`, by client id, written atomically, at most once a minute per token, a failed write ignored), so a request never rewrites `ui-clients.json` and cannot bring back a token revoked from the CLI meanwhile. Moves: `clients.js:47,63,92`.
- **Mockups:** feeds `apps`, `settings`.
- **Acceptance:** the section answers per caller; the Mac window cannot create a token.
- **Test scenarios:** extension, Mac and revoked tokens; last used never; a write storm updates the use file once a minute; a revoke from the CLI between two uses stays revoked; an unwritable use file does not fail the request.
- **Verification:** CLI tests; gate.
- **Rollback:** revert; older servers ignore the use file.

### PR16: `ui/next-job-form`

Waits on: PR9 (needed to start); PR13 (merge order only). Separate PR: KD3.

### U42. Job form layout and controls

- **Goal:** one 480 px column with segmented controls and three sections (R17).
- **Requirements:** R17, R28.
- **Files:** `packages/cli/ui/next/job-form.js`, `job-form.css`, `packages/cli/test/ui-next-job-form.test.ts` (new), `scripts/ui-states/states/job-form.mjs`, `scripts/qa/ui-next/job-form.mjs`.
- **Approach:** What it does (prompt or command; command trust note, secrets by name with state and copy line, summary step), When (Repeats, days, window, every N hours, zone), Until, Tell me, Limits folded; footer with the first run from U26.
- **Mockups:** `job-new-prompt`, `job-new-command`, `job-cadences`.
- **Acceptance:** the ids match in both themes.
- **Test scenarios:** switching Runs keeps the typed prompt; each cadence; secrets add and remove.
- **Verification:** CLI tests; `pnpm ui:shot job-new-prompt,job-new-command,job-cadences --theme both`.
- **Rollback:** revert.

### U43. Job form validation, footer, conflict, read-only

- **Goal:** errors after leaving a field or on Save, "Fix N fields to save", conflict and read-only states, Discard asks (R17, R25, R28).
- **Requirements:** R17, R25, R28.
- **Files:** `packages/cli/ui/next/job-form.js`, `packages/cli/test/ui-next-job-form.test.ts`, `scripts/ui-states/states/job-form.mjs`, `scripts/qa/ui-next/job-form.mjs`.
- **Approach:** the check call (U26) on blur and on Save; a 409 keeps every field and turns Save off with Reload; ended, removed and read-access states draw the server's sentences.
- **Mockups:** `job-invalid`, `job-read-only`, `confirmations` (Discard).
- **Acceptance:** the ids match in both themes; no typed value is lost on any refusal (R28).
- **Test scenarios:** untouched form shows no error; three errors listed beside Save; conflict then Reload keeps the typed fields; Discard Keep and Discard.
- **Verification:** CLI tests; `pnpm ui:shot job-invalid,job-read-only --theme both`; `qa ui` after merge.
- **Rollback:** revert.

### PR17: `mac/window`

Waits on: PR4, PR7, PR14 (all needed to start). Separate PR: KD3 (stream C).

### U44. Mac window states, first run, App Settings

- **Goal:** the window's own states and sheets, and App Settings, in the design's words (R21).
- **Requirements:** R21, R26.
- **Files:** `apps/macos/TidegapKit/Sources/TidegapKit/PageLoad.swift`, `Connection.swift`, `apps/macos/Tidegap/SettingsView.swift`, `TidegapApp.swift`, `apps/macos/TidegapKit/Tests/TidegapKitTests/PageLoadTests.swift`, `ConnectionTests.swift`, `MenuSnapshotTests.swift`, `apps/macos/README.md`, `apps/web/content/docs/05-apps.md` (Mac section).
- **Approach:** the six causes with their words and act; Launch at Login sheets; App Settings labels. These are native-only words (KTD13).
- **Mockups:** `mac-window-states`, `mac-first-run`, `mac-settings` as model snapshots.
- **Acceptance:** each snapshot equals the design's words.
- **Test scenarios:** each state transition; approval needed; Reconnect after a revoke.
- **Verification:** Swift tests.
- **Rollback:** revert.

### U45. Native downloads

- **Goal:** Save in the Mac window opens a save panel and writes the file (R21, KD2).
- **Requirements:** R21.
- **Files:** `apps/macos/TidegapKit/Sources/TidegapKit/Downloads.swift` (new), `apps/macos/Tidegap/WebPageWindow.swift`, `apps/macos/TidegapKit/Sources/TidegapKit/APIClient.swift`, `apps/macos/TidegapKit/Tests/TidegapKitTests/DownloadsTests.swift` (new), `APIClientTests.swift`.
- **Approach:** `WKDownloadDelegate` with `NSSavePanel`; the user-agent marker (KTD13); the decision logic (file name, overwrite, cancel, failure sentence) in TidegapKit, the panel in the app.
- **Mockups:** `task-completed` (Mac window variant, at the final build).
- **Acceptance:** the model saves to the chosen path, reports a cancelled panel as nothing done, and a failure with its sentence.
- **Test scenarios:** name collision; cancel; write failure; the marker present in the user agent.
- **Verification:** Swift tests; checked in the final build.
- **Rollback:** revert; the server then says "Saving works in the browser" again.

### U46. Theme before first paint in the Mac window

- **Goal:** the Mac window paints the stored theme from the first frame (R19, KTD7).
- **Requirements:** R19.
- **Files:** `apps/macos/Tidegap/WebPageWindow.swift`, `apps/macos/TidegapKit/Sources/TidegapKit/APIClient.swift`, `apps/macos/TidegapKit/Tests/TidegapKitTests/APIClientTests.swift`.
- **Approach:** read `/api/settings/appearance` before the page load; set `NSWindow.appearance`; follow the `appearance` event; an older CLI without the route keeps the system appearance.
- **Mockups:** AE5 (Mac half), at the final build.
- **Acceptance:** the appearance chosen before load equals the stored value for each of the three.
- **Test scenarios:** Covers AE5. Each value; the route missing; the event while the window is open.
- **Verification:** Swift tests; checked in the final build.
- **Rollback:** revert.

### PR18: `ui/next-journal-timeline`

Waits on: PR8, PR12 (needed to start). Separate PR: KD3.

### U47. Journal screen

- **Goal:** the Journal drawn from U32 (R10).
- **Requirements:** R10, R9.
- **Files:** `packages/cli/ui/next/journal.js`, `journal.css`, `packages/cli/test/ui-next-journal.test.ts` (new), `scripts/ui-states/states/journal.mjs`, `scripts/qa/ui-next/journal.mjs`.
- **Approach:** search field that stays visible, filter buttons with popovers, New only, Mark all read, Load 1,000 older, Jump to a date…, marked matches, `/` from anywhere.
- **Mockups:** `journal`, `journal-find`, `journal-empty`.
- **Acceptance:** the ids match in both themes.
- **Test scenarios:** typing debounced to one request per pause; Clear filters; Load older appends; no match state.
- **Verification:** CLI tests; `pnpm ui:shot journal,journal-find,journal-empty --theme both`; `qa ui` after merge.
- **Rollback:** revert.

### U48. Timeline screen

- **Goal:** the Timeline drawn from U33 (R11).
- **Requirements:** R11, R31.
- **Files:** `packages/cli/ui/next/timeline.js`, `timeline.css`, `packages/cli/test/ui-next-timeline.test.ts` (new), `scripts/ui-states/states/timeline.mjs`, `scripts/qa/ui-next/timeline.mjs`.
- **Approach:** SVG curve with band backgrounds, Now mark, markers, deadlines; the list below as the chart's text alternative.
- **Mockups:** `timeline`.
- **Acceptance:** the id matches in both themes.
- **Test scenarios:** select an hour; mock source sentence; forecast unavailable.
- **Verification:** CLI tests; `pnpm ui:shot timeline --theme both`.
- **Rollback:** revert.

### PR19: `ui/next-settings`

Waits on: PR5, PR15 (needed to start). Separate PR: KD3.

### U49. Settings frame and General

- **Goal:** Settings with its own navigation; General with the theme switch (R18, R19).
- **Requirements:** R18, R19, R30.
- **Files:** `packages/cli/ui/next/settings.js`, `settings.css`, `packages/cli/test/ui-next-settings.test.ts` (new), `scripts/ui-states/states/settings.mjs`, `scripts/qa/ui-next/settings.mjs`.
- **Approach:** five sections with their state in the navigation; the theme segmented control posts to U11; no-access and offline states.
- **Mockups:** `settings`, `narrow` (Settings).
- **Acceptance:** the ids match in both themes; a theme change repaints at once and survives a reload.
- **Test scenarios:** each section route; theme change; caller without Settings.
- **Verification:** CLI tests; `pnpm ui:shot settings,narrow --theme both`.
- **Rollback:** revert.

### U50. Grid region

- **Goal:** one answer and one search list (R18).
- **Requirements:** R18, R27.
- **Files:** `packages/cli/ui/next/region.js`, `packages/cli/ui/next/settings.css`, `packages/cli/test/ui-next-settings.test.ts`, `scripts/ui-states/states/settings.mjs`.
- **Approach:** draws U39; Change… opens the search; locked shows the reason and Details.
- **Mockups:** `settings-region`.
- **Acceptance:** the id matches in both themes.
- **Test scenarios:** search and pick; Use automatic; locked by start.
- **Verification:** CLI tests; `pnpm ui:shot settings-region --theme both`.
- **Rollback:** revert.

### U51. Run limits

- **Goal:** the limits table with the cell as the button and a popover editor; cards when narrow (R18).
- **Requirements:** R18, R31.
- **Files:** `packages/cli/ui/next/limits.js`, `packages/cli/ui/next/settings.css`, `packages/cli/test/ui-next-settings.test.ts`, `scripts/ui-states/states/settings.mjs`, `scripts/qa/ui-next/settings.mjs`.
- **Approach:** draws U39; No limit warns first; a refused value shows the server's sentence under the field.
- **Mockups:** `settings-limits`.
- **Acceptance:** the id matches in both themes, wide and narrow.
- **Test scenarios:** save, refuse, No limit, Use default.
- **Verification:** CLI tests; `pnpm ui:shot settings-limits --theme both`; `qa ui` after merge.
- **Rollback:** revert.

### PR20: `ui/next-notifications`

Waits on: PR15, PR19 (both needed to start: the views and the Settings frame). Separate PR: KD3.

### U52. Notifications list and one-step forms

- **Goal:** Daily summary on top, one channel list, one-step Connect forms (R18).
- **Requirements:** R18, R25, R30.
- **Files:** `packages/cli/ui/next/notifications.js`, `notifications.css`, `packages/cli/test/ui-next-notifications.test.ts` (new), `scripts/ui-states/states/notifications.mjs`, `scripts/qa/ui-next/notifications.mjs`.
- **Approach:** draws U40; a card is one step (fill, Connect; Enter submits); Remove asks; Send test toast "Test message sent.".
- **Mockups:** `settings-channels`, `confirmations` (Remove a channel).
- **Acceptance:** the id matches in both themes; the S2.29 cases of today's flows pass on the new page.
- **Test scenarios:** each kind connects from its fixture; a refused value shows inline; Disconnect keeps settings.
- **Verification:** CLI tests; `pnpm ui:shot settings-channels --theme both`; `qa ui` after merge.
- **Rollback:** revert.

### U53. Telegram

- **Goal:** Telegram's three steps, pairing, connected and problem states (R18).
- **Requirements:** R18, R25, R30.
- **Files:** `packages/cli/ui/next/telegram.js`, `packages/cli/ui/next/qr.js`, `packages/cli/test/ui-next-notifications.test.ts`, `scripts/ui-states/states/notifications.mjs`, `scripts/qa/ui-next/notifications.mjs`.
- **Approach:** draws U40; the countdown is the only page-side number; Disconnect asks with "Also delete the bot token"; Change and Remove token ask.
- **Mockups:** `telegram`, `confirmations` (Disconnect Telegram).
- **Acceptance:** the four states match in both themes.
- **Test scenarios:** token refused; pairing expires; another reader; listener off then Start listener.
- **Verification:** CLI tests; `pnpm ui:shot telegram --theme both`.
- **Rollback:** revert.

### U54. Browser extension section

- **Goal:** tokens with last used, Create access token shown once, Revoke asks (R18).
- **Requirements:** R18, R25, R30.
- **Files:** `packages/cli/ui/next/tokens-section.js`, `packages/cli/ui/next/notifications.css`, `packages/cli/test/ui-next-notifications.test.ts`, `scripts/ui-states/states/notifications.mjs`.
- **Approach:** draws U41; the new token shows once with Copy and the steps; the Mac window draws Create grey with its reason.
- **Mockups:** `apps`, `confirmations` (Revoke).
- **Acceptance:** the id matches in both themes for the page and the Mac window token.
- **Test scenarios:** create, copy, done (the token leaves memory); revoke Keep and Revoke.
- **Verification:** CLI tests; `pnpm ui:shot apps --theme both`.
- **Rollback:** revert.

### PR21: `ui/flip`

Waits on: PR1-PR20 (all merged). Separate PR: it changes what released users see and must follow every screen (KD4).

### U55. The flip

- **Goal:** the new page becomes the page; the old page and the switch go (KTD1).
- **Requirements:** R33.
- **Files:** `packages/cli/ui/` (move `ui/next/*` up, delete the old modules including `dnd.js`), `packages/cli/src/ui/server.ts` (one static map, no switch), `packages/cli/package.json`, `assets/images.lock.json` and the brand outputs `pnpm gen:brand` rewrites, `packages/cli/test/ui-*.test.ts` (old page tests removed; `ui-next-*` renamed `ui-*`), `scripts/ui-states/*` (no switch).
- **Approach:** `git mv` keeps the history readable; the static map lists the new files; tests for the server and the views stay as they are; `pnpm gen:brand` and `pnpm gen:images` run on the moved `index.html` and their outputs (`assets/images.lock.json` and any brand output) are committed, so `gen:brand:check` and `gen:images:check` pass.
- **Mockups:** all 45 page ids.
- **Acceptance:** `pnpm ui:shot all --theme both` renders every page id from the default server; no `TIDEGAP_UI_NEXT` remains.
- **Test scenarios:** static map identity with the new list; the old paths 404.
- **Verification:** CLI tests; gate.
- **Rollback:** revert (the old page returns whole).

### U56. QA and budgets re-based

- **Goal:** one set of browser flows and budgets for the new page.
- **Requirements:** R24, R32.
- **Files:** `scripts/qa/ui-flows.mjs` (replaced by the `ui-next` flows), `scripts/qa/ui-next-flows.mjs`, `scripts/qa/ui-next/`, `scripts/qa/gate.mjs`, `scripts/perf/workloads.mjs` (`ui-page-refresh` measures the new page's boot: words, status, agenda), `scripts/perf/budgets/ui.json`, `scripts/perf/budgets/packages.json`.
- **Approach:** the old flows' still-valid checks (token leaves the address bar, expired link, channels fixtures, region, limits, jobs negative paths) are kept in the new files; budgets re-based to measured values plus the usual slack.
- **Mockups:** none.
- **Acceptance:** `pnpm qa ui` passes on the branch once, alone; `pnpm perf --check` passes.
- **Test scenarios:** Test expectation: the flows themselves.
- **Verification:** `pnpm qa ui` (orchestrator, alone); `pnpm perf --check`.
- **Rollback:** revert with U55.

### U57. Docs, site screens, issue #343

- **Goal:** docs and the site show the new page; #343 closes.
- **Requirements:** R33.
- **Files:** `apps/web/content/docs/05-apps.md`, `06-notifications.md`, `07-telegram.md`, `09-config.md`, `10-jobs.md` (page sections), `docs/spec/ui-client-api.md` (page-only routes current), `scripts/capture-screens.mjs`, `apps/web/public/screens/*`.
- **Approach:** docs stay CLI-first; the words match the page; `node scripts/capture-screens.mjs` re-captures the homepage views; the PR body closes #343.
- **Mockups:** none.
- **Acceptance:** docs-drift passes; `pnpm gen:docs:check` passes.
- **Test scenarios:** Test expectation: none -- docs and images; docs-drift checks the claims.
- **Verification:** gate; `node scripts/qa/docs-drift.mjs`.
- **Rollback:** revert.

---

## Verification Contract

| Check | Command | Applies to |
|---|---|---|
| Gate | `pnpm build && pnpm typecheck && pnpm gen:tests:check && pnpm gen:docs:check && node scripts/qa/docs-drift.mjs` | every PR |
| Hygiene | `node scripts/check-hygiene.mjs`, plus the manual grep of `docs/solutions/workflow-issues/public-repo-hygiene.md` | every PR |
| Unit tests | `pnpm --filter @tidegap/cli test`; `pnpm --filter @tidegap/core test` for PR2, PR6, PR12 | PR1-PR10, PR12, PR13, PR15, PR16, PR18-PR21 |
| Script tests | `node --test scripts/ui-states/shot.test.mjs` | PR1, PR3, and every PR that edits a registry file |
| Extension | the extension package's tests | PR11 |
| Swift | `cd apps/macos/TidegapKit && swift test` (trust "Test run with N tests … passed") | PR14, PR17 |
| Budgets | `pnpm perf --check`; the PR description carries `pnpm perf --compare` for its workloads | PR1, PR2, PR4, PR6, PR7, PR9, PR12, PR21 |
| Render check | `pnpm ui:shot <the PR's mockup ids> --theme both`, run by the orchestrator or a Haiku agent, alone, before the review | every PR with mockup ids |
| Browser QA | `pnpm qa ui`, once on `main` after the merge, alone; PR21 also runs it on its branch once | after PR1-PR10, PR12, PR13, PR15, PR16, PR18-PR21 |
| Review | one `ce-code-review` pass per PR, fixes in the same agent; Sonnet reviewers: 1 for page screen PRs, 2 for PR2, PR6, PR7, PR9, PR12 (identity and bounded reads; rules R25-R30), 2 for PR15 (token rights, R30), 2 for PR4 (install route, theme storage), 1 for PR11, PR14, PR17, 2 for PR21 | every PR |

Logs are read with a grep for failures, never whole. No stream runs a browser suite; the render check and `qa ui` run outside the streams, one at a time.

---

## Definition of Done

- Every mockup id of the table renders from its scenario with `pnpm ui:shot` in both themes and was compared with its mockup; the `mac-native` ids have model snapshots and wait for the final build.
- `ui-next-literals.test.ts` passes: the page holds no data-dependent or label text of its own (R1); the banned-word sweep passes over every view answer and the word list (AE6).
- Byte-identity tests pass for every existing route without the new parameters, and for the 0.32.0 fields of `/api/summary` (KTD6); `readiness.line` and every agent-facing text are unchanged (KTD12).
- Every new view workload has enforced budgets; no existing budget row rose except those KTD11 names.
- PR21 merged: one page, no switch, no old page files, tests or flows left; `pnpm qa ui` and `pnpm perf --check` pass on `main`.
- No experiment code, unused stub or abandoned variant remains in any diff; worktrees of merged PRs removed.
- CHANGELOG entries under `[Unreleased]`; docs current; issue #343 closed by PR21.
- The orchestrator then makes the one build for the owner and writes the numbered list of what was done (KD4).

---

## Appendix A: what the page computes or words today, and where it moves

From a read of `packages/cli/ui/*.js`, `apps/macos/TidegapKit/Sources/TidegapKit/Format.swift` and `apps/extension/src/*` on 0.32.0. Kinds: S sort or group, C count, D decision, T text, F format. Totals for the page: S 20, C 12, D 67, T 97, F 24 helpers with about 110 call sites. Line numbers are of 0.32.0.

| File:line | Kind | What it does today | Moves to |
|---|---|---|---|
| `dom.js:256-265` | D | pending, finished, unread from raw status | U15 |
| `dom.js:208,215,221` | D, T | band limits copied from `bands.json`, band words | U3 |
| `dom.js:271,278,284` | T | repeat words, provider and model words | U15 |
| `dom.js:308` | T | event line text | U18 |
| `dom.js:91-198,236,246,289,27` | F | `hm`, `dayLabel`, `relDay`, `when`, `by`, `ago`, `agoAwake`, day math, `durationText`, `grams`, `shortId`, `cutText` (picker conversions at 186-198 stay) | U3 |
| `agenda.js:45,53` | D | `isOverdue`, `isDue` | U5 |
| `agenda.js:27,114` | D | remembered Run now clicks | U4, U5 |
| `agenda.js:39,122` | D, T | run time, "now" and "batch" labels | U15 |
| `agenda.js:59,69,96,102` | D, T | main region, cleanest hour per day, "forecast not available yet" | U16 |
| `agenda.js:110-120,166,174-176` | T | "runs on the next tick", "overdue since …", "▲ hh:mm", "✕ failed" | U15 |
| `agenda.js:144-163` | S, C | attention split, unread failures, sorts and counts | U16 |
| `agenda.js:149-154,185-232` | S, C, T | next run line, day groups, Later bucket, series projection, day counts and titles, empty state | U16 |
| `agenda.js:88-106` | T | drop labels for the day dock | removed with drag and drop (cut) |
| `row.js:26` | D | band per row | U15 |
| `row.js:36,39,103,124-132,155` | T | badges, aria text, projected-row words, status tags | U15 |
| `row.js:59,90-91` | D | which acts a row shows; draggable | U4; drag removed |
| `row.js:113` | T | "Saving…" | U3 (word list) |
| `row.js:139` | F | `shortDay` | U3 |
| `journal.js:24,138,185,194-203` | T | status glyphs, series and reply marks, cancelled fallback, receipt words | U15 |
| `journal.js:44,75-115` | S, C, T | client filters, provider list, sort, day groups, counts, empty and no-match texts | U32 |
| `journal.js:120` | D | receipt band | U15 |
| `timeline.js:39` | D | main region (copy of agenda) | U16 |
| `timeline.js:54-98,171-198` | S, C, T | marker grouping and counts, axis words, legend, empty, list title, deadline words | U33 |
| `timeline.js:127` | D | band guide values | U3 |
| `detail.js:112` | D | mark read on open | U18 |
| `detail.js:207-209,298-304,316,342,409,419,468-591,613-643` | D, T, S | missing task words, sections by status, routing text, attachments, summary, limits rows, conversation, receipt, origin, chain and series, reply and copy toasts | U18 |
| `detail.js:231-242,439-452` | D, T | headline and attempt lines | U18, U19 |
| `detail.js:328` | F | `sizeText` | U3 |
| `app.js:217-220,338-346` | C, D, T | unread badge, pending count and "will not run" lines | U5 |
| `app.js:273-279,289,318-366,380-395` | D, T | dispatcher state, Start button rule, banners, start results, dispatcher dialog | U9 |
| `app.js:413-436` | D, T | next-tick hint, Run now optimistic patch and words | U4, U15 |
| `app.js:450-478` | D, T | command retry confirmation and words | U19 |
| `app.js:481-562` | D, T | day-over rule, guessed hour, moved words, Later texts, reschedule patch | U20 |
| `app.js:565-584,617,613` | T, D | read and unread toasts, stop-series text, "not available for" text | U4, U3 |
| `app.js:66` | D | job id parsed from a task id | U15 (uses `job_id`) |
| `dispatcher.js:13-33` | D, T | the dispatcher pill | U9 |
| `state.js:73-79,132-160,188` | S, D | pending and finished split, series to fetch, regions, forecast at | U16 |
| `state.js:233-238,303-344` | T, D | error words, optimistic patches and their words | U3, U4 |
| `dialog.js:107-206,286-296` | D, T | day bounds, reschedule defaults and checks, Later reason rewrite, hints, moved words | U20 |
| `dialog.js:210-222` | D, T | row menu items and hints | U4 |
| `dnd.js:105-125` | D, S, T | drop rules, the 7-day dock | removed (cut) |
| `jobs.js:18-20,96-194` | D, T, C | "late after 10 minutes", auto-pause count, last and next parts, status line | U24 |
| `jobs.js:25,27,223` | D, T | tick codes, the "tick daemon" line | U9 |
| `jobs.js:42-86,144` | F | `jobTime`, zone offsets, `untilLabel` | U3, U24 |
| `jobs.js:197` | D | which job buttons show | U4 |
| `jobs.js:210-226` | S | job order | U24 |
| `jobs.js:237,323-329,354,361,433,440,471-478` | T, D | secrets lines, run-now and pause words, error words, remove text, active words, empty text | U24 |
| `jobs.js:489-503,629,636` | T, D | run words, "does not exist", "No runs yet" | U25 |
| `job-form.js:24-37,108-137,310-325,664` | D, T | guarded-folder rule and hint, client validation, trust note, first-run and saved words | U26 |
| `usage.js:23,45-105,114,126,149,175-196,302-306` | D, T, S, F | pill and dialog choice, setup sentences, spend words and formats | U10 |
| `clients.js:47,63,92` | T | token lines, capability sentence, revoke text | U41 |
| `region-card.js:20-153,283` | T, D, S | source and data words, notes, override, save rule, search ranking, saved words | U39 |
| `limits-card.js:20,33,150` | T, D | source labels, cell parse and its error, saved and ignored words | U39 |
| `channel-card.js:13-39,88-169,216-248,461` | T, D, S | event labels, quiet hours, pills, order, keep-stored rules, card actions, retry minutes, warnings, "This computer" card | U40 (the card is removed) |
| `integrations.js:46,58-63,82,91-150,299` | S, T, D | card order, listener line, Telegram pill and actions, digest line (`timeLeft` countdown stays) | U40 |
| `Format.swift:36-63` | T, C | job lines, "failure(s)" | U24, U37 |
| `Format.swift:71-85,89-162` | C, T, F | menu bar title, headline, detail counts, tooltip, header, times | U5, U36 |
| `extension lib/summary.js:21-58,72-96` | F, T, C | times, window text, summary line, badge | U5, U30 |
| `extension popup/model.js:8-26,95-112,155-168` | D, T | empty text, run label, job lines, done lines, header | U24, U30 |
| `extension lib/notify.js:79-89` | T | notification words | U30 |

`toast.js`, `copy.js`, `views.js` and `keys.js` hold only fixed labels; they move into the word list with U3 and U12.

---

## Appendix B: issue #343

| Item | Folded into |
|---|---|
| Agenda day header prints `null` | U16 ("forecast not available yet"), U21 |
| A task's status line contradicts itself | U15, U18 |
| Run now offered while nothing runs | U4 (reason "Tasks cannot run now") |
| One fault, two banners, three names | U9, U12, U14 |
| Download offered inside the Mac window | U18 (state), U28, U45 |
| "This computer" card always empty | U40, U52 (removed; one line says where desktop notifications live) |
| A sent reply appears as overdue | U5 (late rule), U28 |
| A shell-command task drawn as a conversation | U18 (sections per runner) |
| "Connect an app" always makes an extension token | U41, U54 ("Connect the browser extension"; the Mac app pairs itself) |

No item is left outside the plan. The old page keeps these defects until PR21, which closes the issue.
