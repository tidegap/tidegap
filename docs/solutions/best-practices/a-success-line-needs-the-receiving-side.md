---
title: "A line that promises a later delivery needs evidence from the receiving side: on, off, and a third state, not confirmed"
date: 2026-12-17
category: best-practices
module: packages/cli/src/session/delivery.ts (hookDelivery, wakeNotArmedLine, noticeOffLine, jobWakeNotArmedLine), packages/cli/src/commands/queue-add.ts, packages/cli/src/commands/jobs.ts, packages/mcp-server/src/server.ts
problem_type: best_practice
component: tooling
severity: medium
applies_when:
  - "A command reports that something will happen later through another program (a hook, a daemon, a webhook, a channel)"
  - "A status line is printed after the sender's own write succeeded"
  - "A check cannot find the process or the record it needs to decide"
tags: [wake, notices, hooks, claude-code, status-line, honest-output, three-state, unsure, mcp, json-keys]
---

# A success line needs the receiving side

## Context

Before #397, `tidegap queue add --wake`, `jobs add | edit --wake` and MCP `schedule_task` with `wake_session` printed `wake: on` when the wake marker was written. Only Tidegap's hooks read that marker (the `Stop` hook for the wake, the `UserPromptSubmit` hook for the notice). In a Claude Code session where those hooks did not run (the plugin was off), nothing read it. The session never woke, and the command had said it would. The line reported the sender's own write, not a delivery.

## Rules

- **Back the line with evidence that the receiver exists.** The evidence here is the capture file that the receiver's own `SessionStart` hook writes for this session's `claude` process. No capture, or a capture of another session: the hooks did not run. `hookDelivery` (`packages/cli/src/session/delivery.ts`) owns the rule; the CLI and the MCP server call the same function.
- **Use three states, not two.** `on`: the capture names this session and the environment agrees or is absent. `off`: no capture, or a capture of another session. `unsure`: the facts disagree, for example the capture names this session and `CLAUDE_CODE_SESSION_ID` names another (after `/clear`, or the MCP server's environment fixed at its start). `unsure` prints `not confirmed`, never `on`.
- **"I could not look" is `unsure`, not `off`.** The first version returned `off` when no `claude` ancestor was found. The review changed it: without the process its hook could not have written a capture either, so "not armed" was not known to be true. A missing input to the check never proves the negative.
- **Err toward "not armed".** A wrong "armed" loses a wake in silence; a wrong "not armed" costs one extra `queue wait`. When the rule must guess, it guesses the cheap way.
- **Say only what you know in the reason.** The first off text said the hooks "did not run in this Claude Code session". With the plugin on and the capture removed, that was false. The text now says the hooks "left no record of this Claude Code session": the fact the check saw.
- **One file owns the words.** Every surface (`queue add`, `jobs add | edit`, `schedule_task`, `check_queue_status`) builds its line from the same functions, so the CLI and MCP never drift. Each line names the way out now (`tidegap queue wait <id>` in the background) and the lasting fix (`tidegap delivery on`, #399).
- **Replace the promise, keep the act.** The task is still queued, the marker still written (a later session start with the hooks may deliver) and the exit code is still 0. Only the text changes. In the MCP job reply the not-armed line replaces `wake: on a failure (wakes this session ...)`, which promised a wake it could not know.
- **A JSON key that a case adds is present in every case.** `jobs add | edit --json` gives `wake_armed` and `wake_note` together, `wake_note: null` when there is no line. A key that appears only sometimes breaks a parser on the other path. The documented list lives in `JOBS_WRITTEN_JSON_KEYS`, and docs-drift K29 compares the jobs page with it in order.
- **Name the wrong cases you leave.** The capture of a session whose plugin was switched off mid-session stays until the next session start, so it still reads `on`: the `Stop` and `UserPromptSubmit` hooks write nothing that could tell it. The docs page and the CHANGELOG name it.

## Proof

Mutation runs on #397: the pid rule, the capture rule and the environment rule, each broken in turn, failed the unit tests. The signal inverted failed exactly QA steps S29.10, S39.1 and S39.3 of `pnpm qa cli`. S39.3 runs under a stand-in `claude` that writes no capture, so `off` is deterministic on CI and locally; before the review it ran with no `claude` ancestor, which tested `unsure` by accident.

## When to apply

- Any output that says a notice, a wake, a message or a run will reach someone later.
- Any check whose input can be missing: decide what "could not look" prints before you write the happy path.

## Related

- `wake-an-idle-session-from-a-stop-hook.md`: the waiter that delivers the wake.
- `session-notices-claim-once-per-finish.md`: the prompt-hook path.
- `writing-another-programs-settings-file.md`: `tidegap delivery on`, the fix the lines name.
