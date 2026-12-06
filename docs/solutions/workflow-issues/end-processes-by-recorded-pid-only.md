---
title: "Never end a process by name or pattern: macOS pkill and pgrep read options written after the pattern as more patterns; end only a pid recorded at start"
date: 2026-12-06
category: workflow-issues
module: agent briefs, scripts that start background processes (servers, waits, watchers)
problem_type: workflow_issue
component: development_workflow
severity: critical
applies_when:
  - "A script or an agent cleans up processes it started (a server, a wait loop, a watcher)"
  - "Writing a brief for an agent that may start background processes"
  - "Any command line with pkill, killall, pgrep or kill and a pattern"
tags: [pkill, pgrep, killall, macos, bsd, getopt, process-cleanup, agents, briefs, recorded-pid, safety]
---

# End processes by recorded pid only

## What happened

A dispatched agent on the machine this batch ran on cleaned up its own wait loops with a command of this shape:

```sh
pkill -f "sleep 30" -U "$(id -u)" -P 1
```

The intent was "processes of this user, whose parent is pid 1, that match `sleep 30`". On macOS, `pkill` and `pgrep` (the BSD tools) stop reading options at the first argument that is not an option. Everything after the pattern became more patterns: `-U`, the user id, `-P` and `1`. With `-f` each pattern is matched against the whole command line, and `1` occurs in almost every one. The command signalled almost every process of the user on the machine: every running agent session (including the ones working on this batch) and the local databases and services. Nothing failed with an error; the processes were just gone.

On Linux (procps, GNU getopt) options after the pattern are still parsed as options, so the same line does what it says. A command that is safe on one system is destructive on the other.

## Rules

- **Never end a process by name or pattern.** No `pkill`, `killall`, `pgrep … | xargs kill`, `kill $(pgrep …)`, `kill -1`, and no kill of a process group you did not create. Not with `-f`, `-U` or `-P`, and not "just for a leftover `sleep`".
- **End only a pid you recorded when you started the process:** `cmd & pid=$!`, later `kill "$pid"`. In Node, keep the `ChildProcess` and call `child.kill()`. A process whose pid you did not record is left alone and named in the report. A leftover `sleep`, server or wait loop is harmless; a wrong kill is not.
- **A read-only `pgrep` puts every option before the pattern** (`pgrep -U <uid> -f "<pattern>"`), and its output is never piped into a kill.
- **Every agent brief carries these rules in its own text,** not as a link to another file. The incident happened in a session whose brief did not repeat a rule that lived in another repository's agent notes. A rule an agent does not see in its brief does not exist for that agent.
- Before ending a process that the product itself started (a daemon, the page server), vet it by pid as in `../best-practices/vetting-a-process-by-pid-before-signalling.md`.

## Related

- `dispatched-agents-and-the-real-home.md` (what an agent may and may not touch on the owner's machine)
- `../best-practices/vetting-a-process-by-pid-before-signalling.md`
- `../developer-experience/deterministic-process-kill-tests.md`
