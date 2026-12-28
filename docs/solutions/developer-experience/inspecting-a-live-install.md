---
title: "Inspect a live install without reading secrets: CLI first, then the session markers, the waiter process and scrubbed logs"
date: 2026-12-03
last_updated: 2026-12-28
category: developer-experience
module: packages/cli/src/commands/queue.ts (runQueueShow), packages/cli/src/handoff/waiter.ts, packages/cli/src/handoff/notices.ts, ~/.tidegap/sessions, ~/.tidegap/logs
problem_type: developer_experience
component: tooling
severity: medium
applies_when:
  - "A user reports that a task, a job or a session wake did not happen on a real machine"
  - "An agent must check a user's real install, not a test sandbox"
  - "Deciding whether a missed notice is a bug or the design working"
  - "A failure on a real Mac has a likely cause that nobody has seen in a log yet"
  - "Every git push, gh call or sudo on the machine fails at once with user-lookup or certificate errors"
tags: [runbook, live-install, inspection, wake, waiter, session-markers, logs, secrets, read-at, eia, mock-grid, macos, directory-service, x509, unified-log, hypothesis, root-cause, activity-id]
---

# Inspect a live install without reading secrets

## Context

On 2026-12-03 a daily job bound to a session with `--wake match=<pattern>` matched, and the session did not wake. The cause was the 12 h waiter limit (#300, `../best-practices/wake-an-idle-session-from-a-stop-hook.md`). It was found by inspection of the real install, with no change to it and no secret read. QA and tests never use the real `~/.tidegap`; this runbook is only for a user's own report about their own machine, with their consent.

## Guidance

Read in this order. Each step is read-only unless it says otherwise.

1. **CLI state.** `tidegap status`, `tidegap jobs list` (the job, its cadence, its wake binding), `tidegap queue list --unread` (finished tasks nobody viewed), `tidegap queue list --hook` (the line the SessionStart hook prints), `tidegap queue events <id> --json` (the timeline of one task: the run, the `session_notice` event, `notified`).
2. **One task: `queue show <id> --no-mark-read`.** Plain `queue show` marks a completed or failed task read (`runQueueShow` in `packages/cli/src/commands/queue.ts`). An inspection that reads a task that way removes the unread notice it came to check.
3. **Session markers.** `ls -l ~/.tidegap/sessions/wake ~/.tidegap/sessions/notices ~/.tidegap/sessions/waiters`. A wake marker means a Stop hook will start a waiter; its mtime is the last enqueue, bind or waiter refresh. A file in `waiters/` holds the pid of the current waiter.
4. **The waiter process.** `pgrep -fl 'notices --wait'`. No process while a marker exists means no waiter runs: the session wakes only when a turn ends and starts one.
5. **When the session last ended a turn.** The time of the last user prompt in that session's Claude Code transcript. Read only the timestamps, never the message text. Compare it with the run time from step 1: before #300, a run more than about 12 h after that turn found no waiter.
6. **Logs, scrubbed.** Tail `~/.tidegap/logs/tick.log` and `channels.log` through a filter that masks anything shaped like a token before it reaches the screen or a transcript, for example `tail -n 200 tick.log | sed -E 's/[A-Za-z0-9_:-]{24,}/[redacted]/g'`. Never open the secrets file or `env` files. Before #301 (open as of this writing) these lines carry no time: `launchd` redirection adds none, so a line cannot be placed on the timeline. Place it through the task's events in step 1. A daemon log line must carry its own time.

## Working as designed

Separate these from faults before you call something a bug:

- **A run of a match job that wakes nothing.** In the 2026-12-03 inspection the job's runs printed `OK:` lines, which its pattern does not match, so those runs correctly woke nothing; only the run that matched was a missed wake. Read each run's result text and look for its `session_notice` event before you blame the waiter.
- **`ui-tick.log` is old.** Only the page's Start dispatcher button writes it, and only when no tick daemon runs (`packages/cli/src/ui/dispatcher.ts`).
- **`channels.log` holds Telegram network errors.** One line per failed cycle, with backoff. They are network faults outside Tidegap.
- **`tick.log` says "no EIA API key configured — using mock data".** A configuration state, not a fault: a US region then runs on the deterministic mock curve, `tidegap plan` and `queue add` report `grid_source: mock`, and the plugin's `/tidegap:plan`, `/tidegap:defer` and `/tidegap:check` must repeat that caveat. The fix is the user's: `TIDEGAP_EIA_API_KEY` in `~/.config/tidegap/env` (the Config page, Environment), which the tick and the CLI read.

## Prove a cause from the system log

`tidegap update --app` once rolled back on a real Mac with "did not report its version within 30 seconds" (#460). The first explanation was a slow first launch: an unknown binary, a busy Mac, a Gatekeeper check. It fitted the sentence and the load, and it was wrong: macOS had refused the launch in the first 100 ms. A longer wait, the fix that explanation asks for, would have changed nothing.

- **Write the first explanation down as a hypothesis, with the line that would kill it.** Here: "if the first launch was slow, the log has a check or a start of the new app in those 30 seconds". It had none.
- **The sentence of the program is not evidence for a cause.** It said what the code waited for, not what happened. The code had never read the result of `open`.
- **Tie two log lines by an id, not by their times.** The refusal came 94 ms after `open` started, and an independent recheck still called the cause "in doubt", with reason: another launch request at the same moment could own the error. The activity id settled it. `log show --style ndjson --info --debug --start <time> --end <time>` prints `activityIdentifier`; the request of `open` and the refusal by the system's launch agent carried the same one.
- **In a brief for a debug task,** call the hypothesis a hypothesis, ask for the line that kills it, and ask which field ties the cause to the failure. Say what stays unproven (here: the exit code of `open` in the failed run was never recorded).
- **Read the log soon.** The system keeps info and debug lines for a short time only.

## The machine, not Tidegap: a macOS directory-service outage

Seen in batch 45 on the developer's Mac. Every push and every `gh` call failed at once, in several sessions:

- `id -un` prints the numeric uid instead of the name, and tools say `No user exists for uid <uid>`.
- `gh` fails TLS with an x509 error, status `-26276`.
- Node's `os.userInfo()` throws `ENOENT`; `sudo` refuses.

The system can no longer look up the logged-in user. Nothing in the repo, the network or GitHub causes it; in batch 45 retries and a new token did not fix it, and a reboot did. Recognise it by `id -un` first, stop the batch, write the journal, and resume after the reboot from the pushed branches.

## Why This Matters

A user's report names a symptom ("it did not wake"). Each layer above can cause it: no run, a run that did not match, no notice event, no marker, no waiter, a waiter past its limit. Without the order, an inspection reads logs first, finds no times in them, and guesses. One careless command (`queue show` without `--no-mark-read`, `cat` on a log with a token) changes the state under inspection or leaks a secret into a transcript.

## When to Apply

- A bug report about a wake, a notice, a job run or the daemon on a real machine.
- Before a fix plan names a cause on a live install: confirm which layer failed.

## Related

- `../best-practices/wake-an-idle-session-from-a-stop-hook.md`: the waiter, the markers and the live check of a hook change.
- `../best-practices/session-notices-claim-once-per-finish.md`: the prompt-hook path and read state.
- `../best-practices/replacing-an-app-bundle-from-a-downloaded-archive.md`: what the launch refusal was, and the fix.
- `../logic-errors/sleep-gap-is-not-a-dead-daemon.md`: a gap in the daemon's work that is not a fault.
