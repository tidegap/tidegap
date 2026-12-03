---
title: TODO Sweep (Batch 44) - Plan
type: fix
date: 2026-12-03
topic: batch-44-todo-sweep
artifact_contract: ce-unified-plan/v1
product_contract_source: ce-plan-bootstrap
execution: code
---

# TODO Sweep (Batch 44) - Plan

## Goal Capsule

- **Objective:** no open item is left in the handoff TODO. Each item is fixed in a PR of this batch, shown done or obsolete with evidence, or named as the owner's with the step he must take. A session bound to a daily job keeps getting its wakes past the 8th day.
- **Means:** seven PRs of at most three units (Sequencing). PR A holds the wake fix (KTD1). The triage table under Product Contract is the item list.
- **Authority:** the Product Contract decides what; the Planning Contract decides how. Binding repo rules:
  - `CLAUDE.md` (the gate, generated files, hard rules, git conventions, isolated `HOME`).
  - `docs/solutions/best-practices/wake-an-idle-session-from-a-stop-hook.md`, `docs/solutions/best-practices/session-notices-claim-once-per-finish.md`.
  - `docs/solutions/logic-errors/compare-and-set-task-transitions.md`, `docs/solutions/logic-errors/floating-jobs-occurrence-sweep.md`.
  - `docs/solutions/best-practices/cross-language-select-window-parity.md` (Python twin).
  - `docs/solutions/developer-experience/deterministic-process-kill-tests.md`, `docs/solutions/logic-errors/time-of-day-bugs-and-fake-time-sweeps.md`.
  - `docs/solutions/workflow-issues/public-repo-hygiene.md`, `docs/solutions/workflow-issues/generated-test-counts-merge-conflict.md`, `docs/solutions/developer-experience/folding-review-fixes-into-commits.md`, `docs/solutions/developer-experience/worktree-environment-setup.md` (PR B needs a venv).
- **Owner decisions already taken (do not reopen):** reliability over features; no silent partial paths; jobs run only on the Node daemon; interrupted counts as failed; notifications on the final outcome only; KD10: MCP never queues shell commands; feature PRs never bump versions; CHANGELOG under `[Unreleased]` only; generated files only through their generators; public repo hygiene; no Rust or Go rewrite; `CONCEPTS.md` is approved, write it; the 8-wake limit is fixed in code, not documented away.
- **Execution profile:** at most 3 agents at once; one Opus `ce-work` agent per PR in `.worktrees/<branch>`; simplify inside each PR. Wave 1: PR A, PR B, PR C. Wave 2: PR D (after PR B merges), PR E, PR F. Wave 3: PR G. One `ce-code-review` per PR at the end, Sonnet reviewers by risk (PR A and PR B: 1; PR C, PR D: 1; PR E, PR F, PR G: 0). `pnpm qa ui` runs once, alone, after the last merge, run by the orchestrator.
- **Who ships:** each PR ends green, with its review done and the diff reviewed. The agent does not merge, bump a version, release or publish.
- **Stop conditions:** stop and report in these cases.
  - A change needs a file outside its unit's list, apart from `CHANGELOG.md`, `packages/core-ts/src/index.ts` (exports) and the generated files.
  - A test or QA step needs the real `HOME`, `~/.tidegap`, `~/.claude`, `~/.config/tidegap`, a running daemon, a LaunchAgent or a live job of the owner.
  - A signed receipt field, an event kind, a ledger column or a `--json` key would have to change. U6 adds one index and no column.
  - A gate fails the same way twice.
  - Evidence shows a Key Technical Decision cannot work.

---

## Product Contract

### Summary

The owner asked on 2026-12-03 to finish everything in the TODO, fast. The triage below checks 136 items against main `bf12db2c`. 73 are work for this batch, in 20 units and 7 PRs. 14 are done (one row holds 24 lines done in batches 36-38), 29 are obsolete and 20 belong to the owner. The largest unit makes the session wake immune to Claude Code's cap on Stop-hook wakes.

### Problem Frame

The TODO collects items from status lines, review deferrals of batches 36 to 43, the batch 35 lists "Not in this batch" (51 rows) and "owner-only" (23 rows), and the follow-up of PR #300. Many were done since; several were never checked again. The open ones are small but real: a lost Batch poll holds a job forever, a failed job run sends its failure before its retry runs, Python redaction differs from Node's, and two local channel kinds resend an alert that may have arrived.

The 8-wake follow-up was a risk, not a seen fault. The rule in Claude Code 2.1.335 is narrower than feared (KTD1): only an `asyncRewake` hook that exits 2 less than 60 seconds after it started can be refused. A refused wake is held for the next turn, not dropped. The waiter still exits 2 at once when a notice is ready at the Stop, so a burst of notices can reach the cap. If the session then ends before the next prompt, a claimed notice is lost.

### Requirements

**Wake and waiter (PR A)**

- R1. A wake from the Tidegap waiter is never refused by Claude Code's Stop-hook wake cap, whatever the count of wakes before it.
- R2. The waiter does not give up on a hook whose identity could not be read once, and its tests pass on node 20 and 22 under CI load.
- R3. The default-ledger check and the `--wake` refusal name the file the hooks read, also on a case-insensitive file system and a legacy-only home.

**Core and parity (PR B)**

- R4. Node and Python redact the same strings, and a channel secret stored in a run's text file is also scrubbed in its base64 and percent-encoded forms.
- R5. A Batch row whose poll keeps failing after its batch must have ended fails with its own marker, frees its job, and is never retried by an automatic path.
- R6. The session-notice query uses an index; a failed PRAGMA restore keeps the original error; progress `seq` stays unique after a tick restart; Python signs a model id with a lone surrogate as Node does.

**Channels (PR C)**

- R7. A Shortcuts or command channel whose child hit its time limit counts the send as maybe-delivered, as HTTP, email and Telegram do.
- R8. A failed job run whose retry is planned sends no channel notice; the retry's outcome does. The end notice of a job survives `jobs remove`.
- R9. Channel URL checks refuse the default page server's port too, and the not-ready undo cannot flip back a mark another process wrote.

**Jobs (PR D)**

- R10. A paused bound job that ends by its date gets its session notice; the notice follows the job row write.
- R11. A usage-limit defer in the summarize step never runs the command again: the run completes with the raw output and a "No summary" line.
- R12. The OS toast, the event details and the CLI show the summary, the stop cause and the job's wake state truthfully.

**Page (PR E)**

- R13. `tidegap ui` uses a grid key added after its start, and says why when the env file is guarded.
- R14. A hidden page stops polling and polls at once when shown again; texts, cuts and layouts listed in the triage match the CLI.

**Clients (PR F)**

- R15. The OpenClaw plugin uses its configured delivery store from the start, releases held notifications one by one, and takes `until` and `count`.
- R16. The Mac app attaches again as soon as its event stream drops, and its server vetting holds for renamed builds, shims and version changes.

**Docs and tools (PR G)**

- R17. `CONCEPTS.md` holds the project's shared vocabulary, and agents can find it.
- R18. The plugin has `/tidegap:reply`; its hooks name the runtime folder they used; drift checks cover the receipts page and check order.

### Triage

Verdicts: `do` (unit), `done` (evidence), `obsolete` (reason), `owner-only` (what the owner must do). Source tags: `T` status lines of the handoff TODO, `P` its "Batch 36 deferred P3s" lines (in order), `S` P3s in its status lines, `N` the batch 35 "Not in this batch" list, `O` the batch 35 owner rows (by triage row number).

| # | Item | Verdict | Evidence or unit |
|---|---|---|---|
| T1 | Claude Code stops Stop-hook wakes after 8 in a row (PR #300 follow-up) | do | U1 |
| T2 | Python redaction `\b` and IGNORECASE parity | do | U4 |
| T3 | A lost Batch poll holds a job | do | U5 |
| T4 | `history.ts:324` strips ZWNJ/ZWJ (attachment display names, not titles) | do | U14 |
| T5 | `CONCEPTS.md` (owner approved) | do | U18 |
| T6 | `handoff-wake.test.ts` timeout flake on node 22 | do | U2 |
| T7 | Shortcuts and command channels cannot tell maybe-delivered | do | U7 (KTD5) |
| T8 | cmux hand checks: status-item Integrations ×3, Usage Reconnect, Retry on the failed task, Jobs submenu | owner-only | Grant Computer Use to cmux on his Mac, or click the five items by hand |
| T9 | Delete `~/.tidegap/runtime/cli.bak-0.25.0` | owner-only | His Mac, not repo work: say "удаляй", the orchestrator runs one inline command |
| T10 | Owner's wrapper `~/.local/bin/tidegap` can go | owner-only | His Mac: the hooks find the runtime since #269; remove the wrapper when convenient |
| T11 | Logs without stamps, leaked temp files, `ui-tick.log` stale | done | #301 (merged 466c8e98) |
| T12 | Telegram `getUpdates` network errors | obsolete | Network faults outside Tidegap, one line per cycle (batch 43 scope) |
| T13 | Remove for an ended job; SMTP maybe-delivered; `waits_for` in extension and Mac | done | #298 |
| T14 | HTTP maybe-delivered, ntfy grapheme cut, page `waits_for` | done | #295 |
| T15 | Install helper parses the `queue list` table for `register-wake` | do | U12 |
| T16 | Usage-limit defer in the summarize step runs the command again (batch 40 open question) | do | U11 (KTD4) |
| T17 | MCP command jobs through approve | obsolete | Decided NO on 2026-11-25 (KD10 stays) |
| T18 | First-turn prompt answered in prose instead of a tool call | obsolete | Model behaviour; plugin self-description shipped (plan 2026-11-02) |
| T19 | Native Mac job edit sheet | obsolete | Decided NO on 2026-11-25; the page form is the editor |
| P1 | Waiter with `--db <other>` removes markers | done | `waiter.ts` `ownsMarkers` (08740d5a) |
| P2 | Wake marker for a task on another ledger | done | `queue-add.ts:192` refuses; MCP `wakeLedgerError` |
| P3 | ABA in the not-ready undo | do | U8 |
| P4 | Legacy `~/.ebb/queue.sqlite` and explicit `--db` | obsolete | Transient until the default file exists; legacy homes only |
| P5 | Prompt hook can show a task once more | obsolete | By design: "intended at-least-once" |
| P6 | No test of `checkTicker` undo wiring | done | `channels-serve.test.ts:312` |
| P7 | Guarded job-secrets file: `GET /api/jobs` lists secrets as missing without the reason | do | U13 |
| P8 | `guardedIn` folder match is case-sensitive | do | U13 |
| P9 | Guarded env file drops region and grid keys with no notice | do | U13 |
| P10 | statusline GUARD signals only the launcher pid | obsolete | By design: "not the case today", launcher is `node <script>` |
| P11 | `isAppInstance` misses another executable name | do | U17 |
| P12 | Server through a non-`exec` shim escapes the parent rule | do | U17 |
| P13 | Other instance's server reused at any version | do | U17 |
| P14 | `loggedHeldReplace` logs once per replace, not per pid | do | U17 |
| P15 | `status.ts:50` third age rule for "Last tick" | do | U12 |
| P16 | OpenClaw releases held notifications all at once | do | U16 |
| P17 | No helper resets the OpenClaw "config read" flag | do | U16 |
| P18 | Node adds `stopped_run` to `cancelled`, Python not | obsolete | By design: only Node stops runs |
| P19 | `killStopped` SIGKILL up to ~350 ms after an empty probe | obsolete | By design: "pre-existing, documented" |
| P20 | Linux zombie keeps the group live | obsolete | By design: old behaviour, waits the grace only |
| P21 | `jobs-runner.test.ts` relies on a 5 ms poll | do | U11 |
| P22 | `after_command` tested on a hand-built error only | do | U11 |
| P23 | Job limiter runs before route checks | obsolete | By design: "same as the reply limiter; leave" |
| P24 | `MAX_PAYLOAD_TEXT` cut by UTF-16 unit | obsolete | Cut now lands on a grapheme edge (#291) |
| P25 | Key sort by code point vs UTF-16 unit | obsolete | By design: receipt keys are fixed ASCII |
| P26 | Python cannot sign a model id with a lone surrogate | do | U6 |
| P27 | Shared vector has no lone-surrogate case | do | U6 |
| P28 | `WEBHOOK_PATH_HOSTS` shared hosts | obsolete | Batch 37 U9 dropped: 1 of 5 hosts confirmed by provider docs |
| P29 | Privacy-hint flake on a time-limit stop | done | 3d4dbaad (hint from state, not clock) |
| P30 | Hook row unreadable at start ends as `hook-gone` | do | U2 |
| P31 | Any parent change of the hook shell counts as `hook-gone` | obsolete | Owner live check 2026-11-12 passed (wake, `/clear`, exit) |
| P32 | No unit cases for `psIdentity` | do | U2 |
| P33 | "File runs alone" not enforced; 2 s bound load-sensitive | do | U2 |
| P34 | Wrapper case does not assert a separate process | do | U2 |
| P35 | CLI suite flake on node 20 with an empty log | obsolete | No test name, no second strike since 2026-11-12 |
| P36 | A throwing PRAGMA restore hides SQLITE_BUSY | do | U6 |
| P37 | Duplicate progress `seq` after a tick restart | do | U6 |
| P38 | `isDefaultLedger` case-sensitive for a missing file | do | U3 |
| P39 | Legacy-only home: refusal names the wrong ledger | do | U3 |
| P40 | Three waiters: pid-file read-then-unlink | obsolete | By design: the wake doc's "the race costs nothing"; a 23-day limit removes the shorter-life concern |
| P41 | Wake task from outside after the second read | obsolete | By design: "inherent, microseconds" |
| P42 | No legacy-only home or three-waiter test | do | U2 |
| S1 | Encoded secrets in attachment text files | do | U4 |
| S2 | Failed attachment image fetch cached until reopen | do | U14 |
| S3 | Tick → attachment sweep untested | do | U12 (the age-only rule stays: a pending row has no attachments) |
| S4a | `next_job_run` skips the planned run while an extra run runs | do | U13 |
| S4b | Page "retry planned" label gaps | do | U14 (cases first) |
| S4c | `task_failed` sent while a job retry remains | do | U8 (KTD6) |
| S5 | OS toast shows raw output, not the summary | do | U11 |
| S6 | Summarize tests without counter file or abort case | do | U11 |
| S7 | `stopped_by` only in `summaryError` text | do | U11 |
| S8 | Page "No summary" cut at 120 with no ellipsis | do | U14 |
| S9 | `jobs edit --summarize <id>` reads the id as the prompt | do | U12 |
| S10 | Paused bound job ending by date: no session notice | do | U10 |
| S11 | Notice written before `updateJobIf` | do | U10 |
| S12 | Waiter on another ledger exits `nothing-pending` | obsolete | Unreachable: hooks pass no `--db`, `--wake` refuses other ledgers |
| S13 | `queue show --json` gives `wake: true` for job runs | do | U12 |
| S14 | `04-tools.md:36` one-off sentence | done | `04-tools.md:36` covers a job repeat |
| S15 | OpenClaw ignores `until` and `count` | do | U16 |
| S16 | `Models.swift` comment lacks `ended` | do | U17 |
| S17 | End notice lost when an ended job is removed | do | U8 |
| S18 | "ends 17 Nov" vs "ends after 2026-11-17" | do | U14 |
| S19 | No test of a job paused during its last run, then ending | do | U10 |
| S20 | No-CLI line names `~/.tidegap/runtime` with `TIDEGAP_RUNTIME_DIR` set | do | U19 |
| S21 | `node` on PATH wins over the tick's pinned node | do | U19 |
| S22 | Page run-now silent about waiting | done | `ui/api.ts:536` `waits_for` (37126fc7) |
| S23 | Docs: wake rule binds the editing session | done | `10-jobs.md:185` |
| S24 | Floating-jobs note rule 3 refresh | done | `floating-jobs-occurrence-sweep.md:60` |
| S25 | Mac app does not poll when the event stream drops | do | U17 |
| S26 | Same as T15 | do | U12 |
| N1 | No `/tidegap:reply` slash command | do | U19 |
| N2 | Three site lint warnings | do | U20 |
| N3 | Codex adapter | obsolete | A feature, not a residual (reliability over features) |
| N4 | `tidegap ui` builds the grid feed once | do | U13 |
| N5 | Hidden page window keeps polling | do | U14 |
| N6 | URL policy reads the UI port from the ledger folder only | do | U8 |
| N7 | URL secret hint shows its host | obsolete | By design (R6 of the channels program): own page behind the token |
| N8 | S2.21 has no Change-token confirm step | do | U15 |
| N9 | Second limiter in `settings.ts`; `isIntegrationsRoute` name | do | U13 (rename; the region limiter is by design) |
| N10 | No browser test of the site video's preload and 390 px | obsolete | `demo-video.test.tsx:12` pins `preload="none"`; `aspect-video` reserves the box |
| N11 | Untested: ntfy invalid server, Slack 5xx and padded, duplicate docs page | do | U9 (empty K13 list is tested: `docs-drift-channels.test.mjs:96`) |
| N12 | Command jobs: background children, `setsid` | obsolete | Decided 2026-11-12: leftovers are kept; no `setsid` on macOS |
| N13 | Test-tool minors (Ctrl-C, `ui-seed` cleanup, `*.lock`, `macos.yml` paths) | done | `macos.yml:10` has `scripts/test/**`; `tmp-leak-guard.test.mjs:37` narrows `.lock`; `ui-seed.mjs:64` cleanup first; Ctrl-C leak reported by the leak guard (cut in plan 2026-10-27-1747, E13) |
| N14 | `run-shell` stop state per worker | obsolete | Batch 37 "Considered": `stop` is the backstop for a run started after the abort |
| N15 | `jobs-runner.test.ts:348` Kiritimati flake | obsolete | No second strike in CI since 2026-11-12 |
| N16 | No drift rule for `{#receipt-models}` | do | U20 |
| N17 | `energySource` "measured" with a typical count | owner-only | Needs a new signed receipt field; owner says yes to a receipt format change |
| N18 | Adapters `total = input + output`; twins differ without a total | owner-only | Changes signed receipt content (excluded by the owner, batch 37); owner says yes to change it |
| N19 | Usage popover and header room measured in Chromium only | do | U15 |
| N20 | Notice query has no index | do | U6 (KTD9) |
| N21 | MCP "outside every allowed folder" tested in core only | do | U20 |
| N22 | OpenClaw plugin tests see the plugin as `any` | do | U16 |
| N23 | `check-hygiene` knows only listed values | obsolete | By design: a list of values that must never return |
| N24 | Usage `fillSetup` dialog has no unit test | do | U15 |
| N25 | Fractional widths 719-720 px | do | U14 |
| N26 | 720 px Agenda badges overlap | do | U15 (repro first) |
| N27 | K20 and K21 do not check order | do | U20 |
| N28 | In-call resend of 408 and 425 | obsolete | Batch 35 "Considered": the task retry covers them |
| N29 | OpenClaw `deliveryStorePath` before the first tool call | do | U16 |
| N30 | Batch 35 list rows done since: OpenClaw OS toggle, `withFileLock`, 31-zone count, app instances, "running again" twice, output cap, group kill, soft cap text, job action limits, preview copies, stopped command, non-BMP order, marker text, age wording, `tick --db` markers, 400-char line, `queue wait` order, `ServerLauncher` shell, settings stall, Python `cancelled`, statusLine guard, "Updated" text, waiter lifetime and races, local `v0.8.2` tag | done | Batch 36 #251-#254, batch 37 #257-#259, batch 38 #262-#265; tag fixed outside the repo |
| O3 | Growth posts (Show HN, Reddit, PH) | owner-only | His accounts; posts gate is QA matrix + release |
| O4 | GSF newsletter email | owner-only | His mail |
| O5 | Claude plugin directory, InfoQ article | owner-only | His paid plan |
| O6 | Composio PR #877 body | owner-only | External repo under his account |
| O10 | npm 2FA-only, bypass token, PyPI tokens | owner-only | Trusted publishing ran since 0.21: revoke the npm bypass token, delete PyPI tokens, set 2FA-only |
| O17 | Store publishing (Chrome, AMO, Edge) | owner-only | Pay the Chrome Web Store fee, then submit |
| O24 | Vercel env keys and renames | owner-only | His Vercel and provider accounts |
| O33 | A real Claude Code limit message for fixtures | owner-only | Copy the message when his account hits a limit |
| O37 | Telegram pairing (also O67) | done | His Telegram gets job notices (status 2026-11-17) |
| O50 | Product Hunt gallery shots (also O52) | owner-only | Tied to the posts decision |
| O51 | Bing, IndexNow, GSC coverage | owner-only | His Search Console and Bing accounts |
| O59 | OpenClaw tarball ships `.map` files | obsolete | Every package ships maps (`tsconfig.base.json:15`); harmless, one rule for all |
| O70 | Stable signing identity for the TCC grant | owner-only | Buy a Developer ID |
| O72 | Glama build | owner-only | His Glama account |
| O119 | Manual S13.7m (Gmail, iCloud), S13.8 (Shortcut from launchd) | owner-only | His mail accounts and Mac |
| O163 | Jobs submenu on the installed app | owner-only | In T8 |
| O191 | IME checks in Safari and the page window (also O240) | owner-only | A real IME on his Mac |
| O215 | Launch at Login step on his Mac | owner-only | His Mac |
| O243 | How Claude Code stops a background hook | obsolete | The waiter no longer depends on it (wake doc, "Not proven yet" paragraph) |

Counts: 138 rows; S26 repeats T15 and O163 is part of T8, so 136 items: do 73, done 14, obsolete 29, owner-only 20.

### Scope Boundaries

- No signed receipt change (N17, N18 stay with the owner).
- No new event kind, ledger column or `--json` key. U6 adds one index in both cores.
- Batch 41 "Deferred to Follow-Up Work" (localized fixed words, a page language control, a command-set status) and its three owner questions are features, not TODO items.

### Sources / Research

- Claude Code hooks reference, https://code.claude.com/docs/en/hooks, "Stop": "after stop hooks have continued the turn eight times in a row, Claude Code overrides the next block and ends the turn. The count of consecutive continuations resets each time Claude calls a tool." "Limitations": "an `asyncRewake` hook that exits with code 2 wakes Claude immediately even when the session is idle."
- Env var, https://code.claude.com/docs/en/env-vars: `CLAUDE_CODE_STOP_HOOK_BLOCK_CAP`, default 8, `0` disables.
- Changelog 2.1.333, https://raw.githubusercontent.com/anthropics/claude-code/main/CHANGELOG.md: "Fixed an `asyncRewake` hook that keeps exiting quickly with code 2 waking Claude in an endless loop; wakes now stop after 8 in a row (`CLAUDE_CODE_STOP_HOOK_BLOCK_CAP` changes it)".
- The local Claude Code 2.1.335 bundle, read only. The wake check takes the hook event, the command and the hook's run time in ms. A run of 2,000 ms or more sets that hook's count to 0, a shorter one adds 1. The wake goes ahead when the sum of counts is at most the cap, or when the run took 60,000 ms or more. Otherwise Claude Code queues the text for the next turn as a passive message, "(started no turn: hook wake limit reached)", and posts "A background hook woke Claude 8 consecutive times—holding its output for the next turn". All counts reset at a session start (not after compaction), at a prompt that is not a Stop-hook continuation, and after a turn with a tool call.
- Code read: `packages/cli/src/handoff/waiter.ts` (`runWakeWaiter`, `check`), `packages/core-ts/src/scheduler.ts` (`pollBatch`, `retryTask`), `packages/core-py/src/tidegap/scheduler.py` (`_poll_batch`, redaction list), `packages/core-ts/src/redact.ts`, `packages/core-ts/src/storage/sqlite.ts` (`listSessionNotices`), `packages/cli/src/channels/drivers/{shortcuts,command}.ts`, `packages/cli/src/channels/emit.ts` (`tickResultEvents`), `packages/cli/src/commands/ui.ts`, `packages/cli/src/commands/install.ts` (`helperScript`), `packages/openclaw-plugin/src/index.ts` (`effectiveConfig`), `apps/macos/TidegapKit/Sources/TidegapKit/{Connection,EventStream}.swift`.
- Research ran inline plus one read-only Sonnet subagent that checked the `P` and `S` lines on `bf12db2c`.

---

## Planning Contract

### Key Technical Decisions

- KTD1. **The waiter never exits 2 before 61 seconds after its start.** A ready notice waits until the floor; every exit-0 path (claude gone, hook gone, session changed, replaced, nothing pending) stays immediate. Claude Code exempts a hook run of 60 seconds or more from the cap, and the hook's shell starts before the waiter, so the hook's measured run is longer than the waiter's. The cost is up to one minute of delay for a notice ready at the Stop; the prompt hook still delivers it at once if the user types. Rejected: a floor just over 2 seconds. It resets only the Tidegap hook's own count; the cap sums the counts of every background hook in the session, so another plugin's quick wakes could still hold a Tidegap wake. Only the 60-second exemption holds whatever other hooks do. Rejected: counting wakes in a file and exiting 0 from the 8th on. The counter cannot see tool calls or prompts, so it would stop wakes that Claude Code allows (a daily job wakes after about 24 hours, far past 60 seconds). Rejected: documenting the cap (owner decision).
- KTD2. **A lost Batch poll fails after its deadline plus 24 hours.** A row goes to a Batch API only with a deadline over 24 hours ahead, and providers end every batch within 24 hours, so a poll that still errors 24 hours after the deadline cannot find a live batch. The row fails with its own marker text ("batch lost: the provider did not answer for <batch id>; check the provider's batch list"). Node `retryTask`, Python `retry_task` and the job sweep refuse to retry it, as they refuse `BATCH_SUBMIT_INTERRUPTED_ERROR`, because a completed batch may already be billed. A failed row frees the job's dispatch guard. A poll answer of `in_progress` never counts.
- KTD3. **Write the ASCII word edge out in Python.** Replace a leading `\b` with `(?<![A-Za-z0-9_])` and a trailing one with `(?![A-Za-z0-9_])`, and replace `re.IGNORECASE` on the Bearer pattern with explicit `[Bb][Ee]…` or an ASCII class. `re.ASCII` is not a drop-in fix: it also makes `\s` ASCII-only (`cross-language-select-window-parity.md:46`).
- KTD4. **A usage-limit defer in the summarize step completes the run.** The run keeps the command's raw output and gets "No summary: the model's usage limit was reached", the same path as a failed summarize step. Running a command twice to get a summary breaks "reliability over features". `10-jobs.md` changes its sentence.
- KTD5. **A local channel child that hit its time limit is maybe-delivered.** Once the child started, it may have sent the message, which is the meaning of maybe-delivered on HTTP and email. A spawn failure, a missing binary or a nonzero exit before the limit stays a plain failure. The alert pair rule then applies as on the other kinds (`compare-and-set-task-transitions.md`).
- KTD6. **A failed job run with a planned retry sends no channel notice.** `tickResultEvents` skips a failed job occurrence when the job's pending run is its retry (the job sweep runs before the emit). The retry's final outcome notifies; the daily summary still lists the failed run. One-off tasks keep their behaviour: their row stays open until the last try.
- KTD7. **Receipts stay as they are.** N17 and N18 change signed content; they wait for the owner.
- KTD8. **`CONCEPTS.md` holds terms only.** One entry per domain noun (task, job, occurrence, extra run, wake, session notice, receipt, ledger, tick, channel, alert pair, maybe-delivered and so on), a one-line meaning and a link to the docs page that owns the rule. It restates no rule, which answers the 2026-10-26 review finding that an earlier version duplicated the docs. It follows `ce-compound`'s `references/concepts-vocabulary.md`, repo-wide bootstrap.
- KTD9. **The notice index is additive.** `CREATE INDEX IF NOT EXISTS` on `tasks(origin_session_id, completed_at)` in both cores' schema setup; no column, no migration step, older readers ignore it. Only Node has the notice query (`listSessionNotices`); the Python index keeps the two schemas equal. A Node test reads `EXPLAIN QUERY PLAN` of `listSessionNotices` and sees the index.
- KTD10. **Encoded secret forms come from the known values.** `scrubValues` also replaces standard and URL-safe base64 and percent-encoding of each secret value of 8 characters or more. No pattern guessing.
- KTD11. **The page server reloads its env file on change.** Before a grid request it compares the env file's mtime and size with the last read and rebuilds the feed when they differ. A guarded file is never read; the status and region routes then carry the guard reason.
- KTD12. **A hidden page pauses its polls.** The page skips its timers while `document.hidden` and polls once on `visibilitychange` to visible. The event stream stays open.

### Sequencing

```mermaid
flowchart LR
  A[PR A wake cap + waiter] --> G[PR G docs + tools]
  B[PR B core parity + lost batch] --> D[PR D jobs]
  C[PR C channels] --> G
  D --> G
  E[PR E page] --> G
  F[PR F OpenClaw + Mac] --> G
  G --> Q[qa ui alone]
```

- Wave 1: PR A, PR B, PR C. Their files do not overlap.
- Wave 2: PR D waits on PR B: both change `packages/core-ts/src/jobs.ts`. PR E and PR F start when a wave 1 slot frees.
- Wave 3: PR G last, so `CONCEPTS.md` names what the batch built. It waits on the others for merge order only.
- Every PR adds `CHANGELOG.md` entries and changes the generated test counts. The second of two PRs to merge takes main's generated files and runs `pnpm gen:tests` and `pnpm gen:docs` (`generated-test-counts-merge-conflict.md`); a CHANGELOG conflict keeps both entries.

### Risks

- **Claude Code changes the wake rule.** The 60-second exemption comes from a bundle, not from the docs. A later version could count long runs too. Then a refused wake is still held for the next turn, so only a session that ends before its next prompt loses a notice. The wake doc gets a re-check line: search the bundle for "holding its output for the next turn" after a Claude Code upgrade.
- **The lost-batch rule fails a live batch.** Only with a provider outage longer than 24 hours past the deadline, which is over 48 hours after submit. The marker tells the user to check the provider's list; nothing retries it.
- **PR E needs a real browser.** U15's WebKit run needs Playwright's WebKit build (one download). The `qa ui` run is the orchestrator's, alone.

---

## Implementation Units

### Unit Index

| U-ID | Title | Files touched (key) | Depends on |
|---|---|---|---|
| U1 | Wake floor | `packages/cli/src/handoff/waiter.ts` | none |
| U2 | Waiter robustness and test stability | `waiter.ts`, `packages/cli/test/handoff-wake*.test.ts` | U1 |
| U3 | Default-ledger edges | `packages/core-ts/src/handoff.ts`, `packages/cli/src/commands/queue-add.ts` | none |
| U4 | Redaction parity and encoded secrets | `packages/core-py/src/tidegap/scheduler.py`, `packages/core-ts/src/redact.ts` | none |
| U5 | Lost Batch poll | `packages/core-ts/src/scheduler.ts`, `packages/core-ts/src/jobs.ts`, `scheduler.py` | none |
| U6 | Ledger and signing edges | `packages/core-ts/src/storage/sqlite.ts`, `task-events.ts`, `sign.py` | U5 |
| U7 | Maybe-delivered for local channels | `packages/cli/src/channels/drivers/{shortcuts,command}.ts` | none |
| U8 | Emit residuals | `packages/cli/src/channels/emit.ts`, `url-policy.ts` | none |
| U9 | Channel test gaps | `packages/core-ts/test/channels-kind-*.test.ts`, `scripts/qa/docs-drift-channels.mjs` | none |
| U10 | Job end and pause edges | `packages/core-ts/src/jobs.ts` | PR B |
| U11 | Summarize step and run truth | `packages/cli/src/providers/command.ts`, `packages/core-ts/src/notify.ts` | none |
| U12 | CLI edges | `packages/cli/src/index.ts`, `commands/{queue,status,install}.ts` | none |
| U13 | Page server | `packages/cli/src/commands/ui.ts`, `packages/cli/src/ui/{jobs-api,server,settings}.ts` | none |
| U14 | Page client | `packages/cli/ui/*.js`, `packages/cli/ui/app.css`, `packages/core-ts/src/history.ts` | none |
| U15 | Page QA | `scripts/qa/ui-flows.mjs`, `packages/cli/test/ui-usage-dialog.test.ts`, `app.css` (N26) | U14 |
| U16 | OpenClaw residuals | `packages/openclaw-plugin/src/{index,delivery}.ts` | none |
| U17 | Mac app residuals | `apps/macos/TidegapKit/Sources/TidegapKit/*.swift` | none |
| U18 | `CONCEPTS.md` | `CONCEPTS.md`, `CLAUDE.md`, `AGENTS.md` | PRs A-F |
| U19 | Plugin command and hooks | `packages/claude-code-plugin/` | none |
| U20 | Checks and site lint | `scripts/qa/docs-drift.mjs`, `packages/mcp-server/test/`, `apps/web/src/` | none |

### PR A: `fix/wake-cap-and-waiter`

Waits on: nothing.

### U1. Wake floor

- **Goal:** no waiter wake can be refused by Claude Code's wake cap (KTD1).
- **Requirements:** R1.
- **Dependencies:** none.
- **Files:**
  - `packages/cli/src/handoff/waiter.ts` (floor constant, gate before the write in `check`, header comment)
  - `packages/cli/test/handoff-wake.test.ts`
  - `packages/cli/test/handoff-wake-process.test.ts` (the real wake case)
  - `scripts/qa/cli-flows.mjs` (S29 wake waits, if they expect a wake within the floor)
  - `apps/web/content/docs/12-handoff.md` (one sentence: a wake comes at least a minute after the turn ended)
  - `docs/solutions/best-practices/wake-an-idle-session-from-a-stop-hook.md` (replace the "Open: … 8 in a row" sentence with the rule, its sources and the re-check line)
- **Approach:**
  1. Export a floor constant of 61,000 ms with a comment that cites the hooks page, the 2.1.333 changelog line and the 60-second exemption.
  2. In the poll loop, a ready notice before the floor leaves the loop waiting: sleep to the floor (or the next poll), then run `check` again. The claim race with the prompt hook stays as today.
  3. Every exit-0 path keeps its timing.
- **Patterns to follow:** `limitMs`/`pollMs` options of `runWakeWaiter` (add a `minWakeMs` option the same way, default the constant). Fake clock and fake process table in `handoff-wake.test.ts`.
- **Test scenarios:**
  - A notice ready at the waiter's start: nothing written before 61 s on fake time; written and exit 2 at the first poll at or after 61 s.
  - A notice that appears at 5 minutes: exit 2 at that poll, no extra wait.
  - The prompt hook claims the notice at 30 s: the waiter exits 0 `claimed-elsewhere` with nothing written.
  - The `claude` process ends at 20 s with a notice ready: exit 0 `claude-gone` at that poll, nothing claimed, marker kept.
  - Nothing pending at the start: exit 0 `nothing-pending` at once, not at 61 s.
  - Real process: the wake case exits 2 no sooner than 61 s after the hook started (its per-test timeout raised to fit).
- **Verification:** `@tidegap/cli` tests pass; `pnpm qa cli` S29 passes.

### U2. Waiter robustness and test stability

- **Goal:** the waiter tolerates one unreadable look at the hook, and its tests stop flaking on node 22 and under load.
- **Requirements:** R2.
- **Dependencies:** U1 (same file).
- **Files:**
  - `packages/cli/src/handoff/waiter.ts` (P30, export `psIdentity` for tests)
  - `packages/cli/test/handoff-wake.test.ts`, `packages/cli/test/handoff-wake-process.test.ts`, `packages/core-ts/test/handoff-enqueue.test.ts` (P42)
  - `packages/cli/vitest.config.ts`
- **Approach:**
  1. P30: a hook row unreadable at the start counts as unknown, with the same 3-look rule as a running wait (`UNKNOWN_IDENTITY_LIMIT`).
  2. T6: run the file 20 times on node 22 with a verbose reporter, name the test that nears the timeout, and move it to fake time or give it a stated per-test timeout. Record the name in the commit.
  3. P33: run `handoff-wake-process.test.ts` in its own fork without parallel files (vitest `poolMatchGlobs` or a project entry), and base the SIGTERM bound on the waiter's poll, not on 2 s.
  4. P32, P34, P42: add the missing cases.
- **Test scenarios:**
  - `psIdentity`: `ps` exits 1 with rows; a timeout with partial stdout; a `comm` with spaces; two unreadable looks then a readable one keep the wait.
  - The hook row unreadable at the start, readable at the next poll: the waiter keeps waiting.
  - The wrapper case asserts the wrapper and the waiter have different pids.
  - A legacy-only home (`~/.ebb/queue.sqlite` only): the refusal and the waiter use the file the hook reads.
  - Three waiters: the newest keeps the pid file; the two older ones exit 0 `replaced`.
- **Verification:** 20 runs of the file on node 22 pass; CI passes on node 20 and 22 and both TZ legs.

### U3. Default-ledger edges

- **Goal:** the default-ledger test and the `--wake` refusal agree with the hooks on every home.
- **Requirements:** R3.
- **Dependencies:** none.
- **Files:**
  - `packages/core-ts/src/handoff.ts` (`isDefaultLedger`), `packages/core-ts/test/handoff-enqueue.test.ts`
  - `packages/cli/src/commands/queue-add.ts` (refusal text), `packages/cli/test/queue-add.test.ts`
  - `CHANGELOG.md` (PR A entries: Fixed, wake floor and waiter)
- **Approach:** P38: when the file does not exist yet, compare the folder's real path and the base name case-insensitively on darwin and win32. P39: the refusal names the path the hook reads (`defaultDbPath()`), the legacy file on a legacy-only home.
- **Test scenarios:**
  - `QUEUE.DB` under the default folder on darwin before the file exists: default.
  - Same on linux: not default.
  - A legacy-only home: the refusal names `~/.ebb/queue.sqlite`.
- **Verification:** `@tidegap/core` and `@tidegap/cli` tests pass.

### PR B: `fix/core-parity-and-lost-batch`

Waits on: nothing. A separate PR because it needs the Python venv and its own review of billing paths (R5); it shares no file with PR A or PR C.

### U4. Redaction parity and encoded secrets

- **Goal:** both cores redact the same strings, and encoded channel secrets are scrubbed (KTD3, KTD10).
- **Requirements:** R4.
- **Dependencies:** none.
- **Files:**
  - `packages/core-py/src/tidegap/scheduler.py` (`_DEFAULT_REDACTION_PATTERNS`)
  - `packages/core-ts/src/redact.ts` (`scrubValues`)
  - `packages/core-ts/test/fixtures/redaction-vectors.json` (new, shared), `packages/core-ts/test/redact.test.ts` (existing; add cases), `packages/core-py/tests/test_redaction_parity.py` (new)
  - `docs/solutions/best-practices/cross-language-select-window-parity.md` (the gap is closed)
- **Approach:** KTD3 for Python. Glued-key rows (`éAKIA…`, `ключAKIA…`, a Kelvin-sign Bearer) go in the shared fixture, which both suites read. KTD10 in `scrubValues`; the attachment writer already calls it.
- **Test scenarios:**
  - Each glued-key row: Node and Python give the same output.
  - A key after a Unicode space (U+00A0) is redacted in both.
  - A secret of 12 characters appears raw, base64, URL-safe base64 and percent-encoded in one text: all four are replaced.
  - A secret of 6 characters: only the raw form is replaced.
- **Verification:** `pnpm --filter @tidegap/core test`; `cd packages/core-py && .venv/bin/python -m pytest` and `ruff check .`.

### U5. Lost Batch poll

- **Goal:** a Batch row whose poll keeps failing past its window fails for good and frees its job (KTD2).
- **Requirements:** R5.
- **Dependencies:** none.
- **Files:**
  - `packages/core-ts/src/scheduler.ts` (`pollBatch` error branch, `retryTask` refusal), `packages/core-ts/src/jobs.ts` (marker constant beside `BATCH_SUBMIT_INTERRUPTED_ERROR`, job sweep without a retry run)
  - `packages/core-py/src/tidegap/scheduler.py` (`_poll_batch`, `retry_task`)
  - `packages/core-ts/test/fixtures/lost-batch-polls.json` (new, shared), `packages/core-ts/test/lost-batch-polls.test.ts` (new), `packages/core-py/tests/test_lost_batch_polls.py` (new)
  - `docs/solutions/logic-errors/floating-jobs-occurrence-sweep.md` (rule 13: a lost poll no longer holds the job)
- **Approach:** in the poll's error branch, when `now > deadline + 24 h`, fail the row with the marker through `failRun` (no retry window); otherwise keep today's return to `submitted`. Both cores read the marker text from the shared fixture in tests.
- **Patterns to follow:** `BATCH_SUBMIT_INTERRUPTED_ERROR` and `interrupted-batch-submit.json`; `freeStrandedPolls` / `_free_stranded_polls`.
- **Test scenarios:**
  - Poll error 1 hour after the deadline: the row stays `submitted`.
  - Poll error 25 hours after the deadline: the row fails with the marker; one `failed` event.
  - `retryTask` and `retry_task` refuse that row with the "check the provider's batch list" message.
  - A job run with the marker: the job sweep records the failure, plans no retry run, and the next planned occurrence can claim (dispatch guard free).
  - Poll `in_progress` 25 hours after the deadline: stays `submitted`.
- **Verification:** Node and Python suites pass; the shared fixture gives the same verdicts.

### U6. Ledger and signing edges

- **Goal:** the notice query is indexed, store errors keep their cause, progress `seq` stays unique, and Python signs any model id Node signs.
- **Requirements:** R6.
- **Dependencies:** U5 (same `scheduler.ts`).
- **Files:**
  - `packages/core-ts/src/storage/sqlite.ts` (index; P36 restore in its own try), `packages/core-py/src/tidegap/scheduler.py` (index in the Python schema)
  - `packages/core-ts/src/task-events.ts`, `packages/core-ts/src/scheduler.ts` (P37: start from `MAX(seq)`)
  - `packages/core-py/src/tidegap/sign.py` (P26), `packages/core-ts/test/fixtures/cross-lang-receipt-vectors.json` (P27 row)
  - Tests: `packages/core-ts/test/storage.test.ts`, `packages/core-ts/test/task-events.test.ts`, `packages/core-py/tests/test_receipt_models.py`, the Python schema test that covers the index
  - `CHANGELOG.md` (PR B entries)
- **Approach:** KTD9. P36: the restore PRAGMA runs in its own try, the original error is rethrown. P37: the recorder reads `MAX(seq)` for the task when it starts. P26: Python escapes a lone surrogate as `\udXXX`, as `JSON.stringify` does, before encoding.
- **Test scenarios:**
  - `EXPLAIN QUERY PLAN` of `listSessionNotices` (Node) names the new index.
  - A fresh Python ledger has the same index after schema setup.
  - A forced SQLITE_BUSY with a failing restore: the thrown error is the busy one.
  - Recorder restarted after 3 lines, with one line dropped: the next `seq` is above the stored maximum.
  - The lone-surrogate vector signs and verifies in both cores with the same bytes.
- **Verification:** both suites pass; `tidegap verify` of an existing ledger still passes (no receipt change).

### PR C: `fix/channel-delivery`

Waits on: nothing. Separate from PR A and PR B by file set; its own review covers outbound sends.

### U7. Maybe-delivered for local channels

- **Goal:** Shortcuts and command channels follow the maybe-delivered rule (KTD5).
- **Requirements:** R7.
- **Dependencies:** none.
- **Files:**
  - `packages/cli/src/channels/drivers/shortcuts.ts`, `packages/cli/src/channels/drivers/command.ts` (timeout → `DeliveryError("timeout", …, maybeDelivered)`)
  - `packages/cli/test/channel-driver-shortcuts.test.ts`, `packages/cli/test/channel-driver-command.test.ts` (existing driver test files; add cases)
  - `apps/web/content/docs/06-notifications.md` ("Failed sends": the local kinds join the rule)
  - `docs/solutions/logic-errors/compare-and-set-task-transitions.md` (the Shortcuts/command bullet)
- **Approach:** set the flag only when the child ran and the limit ended it.
- **Test scenarios:**
  - Child exceeds its limit: `timeout` with `maybeDelivered` true.
  - Binary missing: `no_shortcuts` / `not_found`, flag false.
  - Nonzero exit before the limit: plain failure.
  - A stale-tick alert whose command send timed out: not sent again; "running again" follows once (channels-serve test).
- **Verification:** `@tidegap/cli` tests; `pnpm qa channels`.

### U8. Emit residuals

- **Goal:** channel notices follow the final-outcome rule, survive a remove, and never reach a local page server (KTD6).
- **Requirements:** R8, R9.
- **Dependencies:** none.
- **Files:**
  - `packages/cli/src/channels/emit.ts` (`tickResultEvents`, final notice lookup, not-ready undo)
  - `packages/cli/src/channels/url-policy.ts` (`uiPortsFor` reads the ledger folder and the default state folder)
  - `packages/cli/test/channels-serve.test.ts`, `packages/cli/test/channels-emit.test.ts`, `packages/cli/test/channel-url-policy.test.ts`
- **Approach:**
  1. S4c: skip a failed job occurrence whose job's pending run is its retry.
  2. S17: the end notice of a job that was removed after it ended still goes out: look up the removed job when its end mark is unset.
  3. P3: the undo compares a unique mark value (time plus a random part) so a second writer's equal value is not undone.
  4. N6: the union of both folders' `ui.json` ports.
- **Test scenarios:**
  - Covers the owner rule. A job run fails with a retry planned: no `task_failed`; the retry fails: one `task_failed`; the retry completes: one `task_done`.
  - A job with notify `failures` behaves the same.
  - A job ended by `until`, then removed before the next tick: one end notice.
  - Two processes write the not-ready mark in turn: the first one's undo leaves the second's mark.
  - A webhook URL on `127.0.0.1:<default page port>` with a ledger in another folder: refused `ui_port`.
- **Verification:** `@tidegap/cli` tests; `pnpm qa channels` and `pnpm qa telegram`.

### U9. Channel test gaps

- **Goal:** the untested channel paths of N11 get tests.
- **Requirements:** R7 (coverage).
- **Dependencies:** none.
- **Files:**
  - `packages/core-ts/test/channels-kind-ntfy.test.ts`, `packages/core-ts/test/channels-kind-slack.test.ts`
  - `scripts/qa/docs-drift-channels.mjs` (only if the duplicate-page case shows a gap), `scripts/qa/docs-drift-channels.test.mjs`
  - `CHANGELOG.md` (PR C entries)
- **Approach:** tests first; a test that fails shows a defect, fixed in the same unit.
- **Test scenarios:**
  - ntfy with an invalid server URL: field error `server`.
  - Slack answers 503 and a 200 with a padded `ok`: the right delivery codes.
  - The notifications page with a duplicated `{#notify-<kind>}` section: K13 reports it.
- **Verification:** `@tidegap/core` tests; `node --test scripts/qa/docs-drift-channels.test.mjs`.

### PR D: `fix/jobs-residuals`

Waits on: PR B, needed before this group starts (both change `packages/core-ts/src/jobs.ts`).

### U10. Job end and pause edges

- **Goal:** a bound job's end always reaches its session, in the right order.
- **Requirements:** R10.
- **Dependencies:** PR B.
- **Files:** `packages/core-ts/src/jobs.ts` (`recordJobNotice`, `sweepJob`), `packages/core-ts/test/jobs-sweep.test.ts`
- **Approach:** S10: a paused bound job that ends by date writes a session notice keyed to its last run (or to the job when it never ran) with reason `ended`. S11: write the notice after `updateJobIf` succeeds; a lost compare-and-set writes none.
- **Test scenarios:**
  - Paused bound job, `until` passes: one `ended` notice; the session sees it once.
  - Job paused during its last run, then the run completes and the date passes: final status `ended`, one notice (S19).
  - `updateJobIf` loses to another writer: no notice.
- **Verification:** `@tidegap/core` tests; `pnpm qa cli` S39 steps.

### U11. Summarize step and run truth

- **Goal:** the summarize step never reruns a command, and every surface shows the run's real outcome (KTD4).
- **Requirements:** R11, R12.
- **Dependencies:** none.
- **Files:**
  - `packages/cli/src/providers/command.ts` (the summarize step after a command: KTD4; S7 `stopped_by` in details)
  - `packages/core-ts/src/notify.ts` (S5 toast body prefers `result.summary`)
  - `packages/cli/test/jobs-runner.test.ts` (S6 counter file and abort case; P21 event-based stop), `packages/core-ts/test/run-limits.test.ts` (P22), `packages/core-ts/test/notify.test.ts`
  - `apps/web/content/docs/10-jobs.md` (the defer sentence)
- **Test scenarios:**
  - Summarize hits a usage limit: the run completes once, raw output kept, "No summary: …" line, counter file shows one command run.
  - Summarize throws and times out: counter file shows one run each.
  - Abort during summarize: the run ends as interrupted (failed), command not rerun.
  - The OS toast of a non-ending job run with a summary shows the summary.
  - A summarize stop by its time limit: `stopped_by` in the event details.
  - `after_command` mark set by the real runner path (P22).
- **Verification:** `@tidegap/cli` and `@tidegap/core` tests; `pnpm qa cli` S40 steps.

### U12. CLI edges

- **Goal:** small CLI outputs tell the truth (S9, S13, P15, T15, S3).
- **Requirements:** R12.
- **Dependencies:** none.
- **Files:**
  - `packages/cli/src/index.ts` (S9: a `--summarize` value that is a job id and no id given → error that says to put the id first or use `--summarize=`)
  - `packages/cli/src/commands/queue.ts` (S13: `wake` of a job run reflects the job's wake rule)
  - `packages/cli/src/commands/status.ts` (P15: the shared age rule)
  - `packages/cli/src/commands/install.ts` (T15: the helper takes ids from `queue list --json`, or a `register-wake --scheduled` mode; no table parsing)
  - Tests: `packages/cli/test/jobs-cli.test.ts`, `packages/cli/test/queue.test.ts`, `packages/cli/test/status.test.ts`, `packages/cli/test/install.test.ts`, `packages/cli/test/tick-attachments.test.ts` (S3, new)
  - `CHANGELOG.md` (PR D entries)
- **Test scenarios:**
  - `jobs edit --summarize job-1234abcd`: exits 2 with the hint, job unchanged.
  - `queue show --json` of a run of a job with `--wake never`: `wake: false`.
  - "Last tick" ages read like `queue list` and the page.
  - The generated helper registers each scheduled id and ignores the `last tick:` line.
  - A tick removes attachments older than 30 days and keeps newer ones.
- **Verification:** `@tidegap/cli` tests; `pnpm qa cli`.

### PR E: `fix/page-residuals`

Waits on: nothing. Separate because its proof is the browser run (`pnpm qa ui`), which runs alone at the end.

### U13. Page server

- **Goal:** the page server reads keys added after start and names guard causes (KTD11).
- **Requirements:** R13.
- **Dependencies:** none.
- **Files:**
  - `packages/cli/src/commands/ui.ts` (N4, P9), `packages/cli/src/ui/settings.ts` (P9 region route reason)
  - `packages/cli/src/ui/jobs-api.ts` (P7 secrets reason; S4a planned run while an extra runs)
  - `packages/cli/src/ui/server.ts` (N9 rename `isIntegrationsRoute` to a name that covers `/api/settings`)
  - `packages/cli/src/providers/macos-privacy.ts` (P8 case-insensitive match on darwin)
  - Tests: `packages/cli/test/ui-settings-region.test.ts`, `packages/cli/test/ui-jobs-api.test.ts`, `packages/cli/test/macos-privacy.test.ts`, `packages/cli/test/ui-grid-reload.test.ts` (new)
- **Test scenarios:**
  - An Electricity Maps key written to the env file after start: the next forecast request uses it.
  - Env file guarded: `GET /api/settings/region` and `/api/status` carry the guard reason.
  - Guarded job-secrets file: `GET /api/jobs` marks the secrets unknown with the 409 reason, not missing.
  - An active job whose extra run is running: `next_job_run` is the planned occurrence.
  - `~/documents/x` on darwin: guarded.
- **Verification:** `@tidegap/cli` tests.

### U14. Page client

- **Goal:** the page stops work while hidden and its texts and layouts match (KTD12).
- **Requirements:** R14.
- **Dependencies:** none.
- **Files:**
  - `packages/cli/ui/app.js` (N5 polling), `packages/cli/ui/detail.js` (S8 ellipsis, S2 retry of a failed image), `packages/cli/ui/jobs.js` (S18 "ends after", S4b label cases), `packages/cli/ui/app.css` (N25 range syntax for the 720 px tiers)
  - `packages/core-ts/src/history.ts` (T4: keep U+200C and U+200D between letters in `attachmentDisplayName`, as `channels/notice.ts` does)
  - Tests: `packages/cli/test/ui-detail-attempts.test.ts`, `packages/cli/test/ui-jobs.test.ts`, `packages/cli/test/ui-polling.test.ts` (new), `packages/core-ts/test/history.test.ts`
- **Test scenarios:**
  - `document.hidden` true: no poll fires; visible again: one poll at once.
  - A 150-character "No summary" text: 119 characters plus "…".
  - An image fetch that failed once loads on the next open of the same run.
  - Job label for an ended date: "ends after 17 Nov".
  - Retry labels: a planned retry, a retry of an extra run, a retry with a window, a deferred retry.
  - `نامه‌ها.pdf` (ZWNJ inside a word) keeps its ZWNJ; a leading ZWJ is removed.
- **Verification:** `@tidegap/cli` and `@tidegap/core` tests.

### U15. Page QA

- **Goal:** the browser checks the triage named exist and run.
- **Requirements:** R14.
- **Dependencies:** U14.
- **Files:**
  - `scripts/qa/ui-flows.mjs` (N8 confirm step in S2.21; N26 720 px repro step; N19 an engine option that runs the usage popover and header room steps under WebKit)
  - `packages/cli/test/ui-usage-dialog.test.ts` (new, N24 `fillSetup`)
  - `packages/cli/ui/app.css` (N26 badge fix, only if the step reproduces the overlap)
  - `CHANGELOG.md` (PR E entries)
- **Approach:** the 720 px step measures badge and provider text boxes; if they overlap, this unit fixes the CSS; if not, the step stays as a guard and N26 is recorded as not reproduced. The WebKit run covers only the room and popover steps.
- **Test scenarios:**
  - `fillSetup` with each source (none, statusline, OAuth): the dialog's fields and texts.
  - S2.21: Change token asks to confirm; Cancel keeps the old token.
- **Verification:** `@tidegap/cli` tests. `pnpm qa ui` (Chromium, then the WebKit steps) by the orchestrator, alone, after the last merge of the batch.

### PR F: `fix/openclaw-and-mac`

Waits on: nothing. Separate by file set (OpenClaw and Swift); Swift CI runs only here.

### U16. OpenClaw residuals

- **Goal:** the plugin's config applies from the start and its job arguments match the MCP host.
- **Requirements:** R15.
- **Dependencies:** none.
- **Files:**
  - `packages/openclaw-plugin/src/index.ts` (N29: hold delivery records made before the config is read, then write them to the configured store; S15 `until` and `count` params)
  - `packages/openclaw-plugin/src/delivery.ts` (P16 release held one after another; P17 a reset helper for tests)
  - `packages/openclaw-plugin/test/plugin.test.ts` (N22 typed plugin; new cases), `packages/openclaw-plugin/README.md`
- **Patterns to follow:** batch 36 U9 (held OS notifications until the config is read).
- **Test scenarios:**
  - A task finished by the startup dispatcher before the first tool call: its delivery record lands in the configured store.
  - Three held notifications: released in order, each after the previous one resolved.
  - `schedule_task` with `repeat`, `until` and `count`: the job carries both.
  - The tests compile without `any` for the plugin object.
- **Verification:** `pnpm --filter @vitalini/tidegap test`.

### U17. Mac app residuals

- **Goal:** the app attaches again when the stream drops and vets servers by more than a name.
- **Requirements:** R16.
- **Dependencies:** none.
- **Files:**
  - `apps/macos/TidegapKit/Sources/TidegapKit/EventStream.swift` (a `dropped` signal), `Connection.swift` (poll at once on it)
  - `ServerVetting.swift` (P11 match by bundle path rather than executable name; P12 follow one shim parent), `ServerLauncher.swift` (P13 compare `cli_version` before reuse; P14 log once per held pid)
  - `Models.swift` (S16 comment)
  - `apps/macos/TidegapKit/Tests/TidegapKitTests/` (cases)
  - `CHANGELOG.md` (PR F entries)
- **Test scenarios:**
  - Stream drops: `refreshOnce` runs before the back-off sleep ends.
  - A build with another executable name inside the same `.app`: an app instance.
  - Server started through `sh -c` without `exec`: the shim's parent counts.
  - The other instance's server at another version: not reused; attach replaces it under the hold rule.
  - Two held pids: two log lines, each once.
- **Verification:** `cd apps/macos/TidegapKit && swift test` ("Test run with N tests ... passed").

### PR G: `docs/concepts-and-tooling`

Waits on: PRs A-F, merge order only. Separate so `CONCEPTS.md` describes the code as merged.

### U18. `CONCEPTS.md`

- **Goal:** one glossary of the project's terms that agents find (KTD8).
- **Requirements:** R17.
- **Dependencies:** PRs A-F merged.
- **Files:** `CONCEPTS.md` (new, repo root), `CLAUDE.md` and `AGENTS.md` (one discoverability line each, in "Look here first")
- **Approach:** follow `ce-compound` `references/concepts-vocabulary.md`, repo-wide bootstrap path (`references/refresh/modes.md`, option "Create CONCEPTS.md"), non-interactive. Terms only; each links its docs page. Public repo hygiene applies.
- **Test expectation:** none -- docs only; `node scripts/check-hygiene.mjs` and docs-drift pass.
- **Verification:** the gate passes; every term names a page that exists.

### U19. Plugin command and hooks

- **Goal:** `/tidegap:reply` exists and the hooks report the runtime they used.
- **Requirements:** R18.
- **Dependencies:** none.
- **Files:**
  - `packages/claude-code-plugin/commands/reply.md` (new; calls MCP `reply_task`, same shape as `retry.md`)
  - `packages/claude-code-plugin/hooks/session-start.sh` (S20 names `$TIDEGAP_RUNTIME_DIR` when set), `packages/claude-code-plugin/hooks/find-cli.sh` (S21: the tick plist's pinned node first when it exists, then `node` on PATH)
  - `packages/claude-code-plugin/README.md`, the plugin skill's command list, `scripts/plugin-hooks.test.mjs`
- **Test scenarios:**
  - `TIDEGAP_RUNTIME_DIR=/x` and no CLI: the line names `/x`.
  - A stub tick plist with a pinned node and an older `node` on PATH: the hook runs the pinned one.
  - K22 drift lists `reply` among the commands.
- **Verification:** `node --test scripts/plugin-hooks.test.mjs`; `node scripts/qa/docs-drift.mjs`.

### U20. Checks and site lint

- **Goal:** the remaining check gaps and site lint warnings close.
- **Requirements:** R18.
- **Dependencies:** none.
- **Files:**
  - `scripts/qa/docs-drift.mjs` and its test (N16 rule for `{#receipt-models}` facts; N27 K20 and K21 also compare order)
  - `packages/mcp-server/test/` (N21 "outside every allowed folder" through the MCP tool)
  - `apps/web/src/app/plan/page.tsx`, `apps/web/src/components/best-window.tsx`, `apps/web/src/components/deadline-field.tsx` (N2)
  - `CHANGELOG.md` (PR G entries)
- **Test scenarios:**
  - Drift: a receipts page fact that differs from the code fails the new rule; swapped list order fails K20 and K21.
  - MCP `schedule_task` with a `result_path` outside every allowed folder: the refusal text.
  - `pnpm --filter ./apps/web lint` prints no warnings.
- **Verification:** the gate; `pnpm --filter @tidegap/mcp test`; `pnpm --filter ./apps/web test`.

---

## Verification Contract

| Check | When | Proves |
|---|---|---|
| `pnpm build && pnpm typecheck && pnpm gen:tests:check && pnpm gen:docs:check && node scripts/qa/docs-drift.mjs` | each PR | the repo gate |
| `pnpm --filter @tidegap/cli test` | A, C, D, E | U1-U3, U7, U8, U11-U15 |
| `pnpm --filter @tidegap/core test` | A, B, C, D, E | U3-U6, U9-U11, U14 |
| `cd packages/core-py && .venv/bin/python -m pytest` and `ruff check .` | B | U4-U6 |
| `pnpm --filter @vitalini/tidegap test` | F | U16 |
| `cd apps/macos/TidegapKit && swift test` | F | U17 |
| `pnpm --filter @tidegap/mcp test`, `node --test scripts/plugin-hooks.test.mjs` | G | U19, U20 |
| `pnpm qa cli` | A, D | S29 wake with the floor; S39, S40 job steps |
| `pnpm qa channels`, `pnpm qa telegram` | C | U7, U8 |
| `pnpm qa ui` | orchestrator, alone, after the last merge | U14, U15 |

### Owner check after PR A merges

Optional, on his Mac: queue a wake task that finishes within a minute of a turn's end. Pass: the session wakes about a minute after the turn ended, not at once, with the notice.

---

## Definition of Done

- Every `do` row of the triage is in a merged PR, or its unit records why the item turned out done or obsolete (U15 for N26), and the plan's triage stays true.
- Each PR's checks pass and its `ce-code-review` has no open blocker.
- `CHANGELOG.md` `[Unreleased]` has one entry per user-visible fix; no version bump, release or merge by an agent.
- `CONCEPTS.md` exists and is linked from `CLAUDE.md` and `AGENTS.md`.
- The orchestrator's `pnpm qa ui` passes on main after the last merge.
- No code from abandoned attempts remains in any diff.

---

## Deferred / Open Questions

- Owner-only rows (T8-T10, N17, N18, O-rows) wait for the owner; none blocks a PR.
- None blocking.
- Doc review 2026-12-03: lite (one combined coherence, feasibility and scope reviewer, Sonnet). Applied: two file paths, the Python half of the index test, the N26 fix moved to U15, the count line made explicit, KTD1 now states why a 2-second floor is not enough. Nothing left open.
