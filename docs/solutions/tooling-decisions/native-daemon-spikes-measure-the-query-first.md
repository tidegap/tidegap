---
title: "Rewriting a resident daemon in Rust or Go: memory is the runtime, CPU was mostly the query; how the spikes were measured"
date: 2026-12-05
category: tooling-decisions
module: packages/cli (channels daemon, page server, tick), scripts/perf
problem_type: tooling_decision
component: tooling
severity: medium
applies_when:
  - "Someone proposes rewriting a Tidegap daemon (channels, page server, tick) in another language"
  - "Comparing two implementations of one daemon for behaviour or cost"
  - "A conformance run of two Node processes on the same ledger differs"
tags: [rust, go, spike, conformance, daemon, memory-footprint, noise-floor, math-random, delegate, channels, page-server]
---

# Rewriting a resident daemon in another language: measure first

## Context

During batch 46 two spikes (not merged, no PR) replaced the resident channels daemon: one in Rust, one in Go. Both passed a 47-step conformance run against the Node daemon on a fake Telegram Bot API. No language was chosen; the owner has not decided. This note keeps the method and the facts that would decide it.

## What the spikes measured

- **Memory is the runtime.** Idle footprint of the channels daemon: about 2 MB (Rust) and 6.3 MB (Go) against 38-54 MB for the Node daemon. A minimal Node long-poll loop with no Tidegap code still needs 20-36 MB, so no Node fix closes that gap. A lean Node entry would save about 10-15 MB: the shipped daemon loads the tick's whole module graph through one import.
- **CPU was mostly the query, not the language.** On every ledger commit the Node page server re-reads every row and column and builds full records. The Rust snapshot reads six columns. The same six-column read in Node costs about the same per commit as Rust (about 51 ms against 52-59 ms at 20,000 tasks). A Go run with the full-row read was not faster than Node (972 ms against 679 ms per commit at 20,000 tasks, both at a 1-minute load of 57). Fix the query in Node first, then compare languages on what is left.
- **The ports stayed small because writes were delegated.** Read paths were native; every ledger-writing command (`/later`, `/run`, `/cancel`, the job actions) ran the shipped TypeScript in a short-lived Node child (about 82-84 MB peak for 0.1-0.5 s each). A port without that would re-implement about 7,400 lines of scheduler, jobs and channel code and keep them in parity with TypeScript and Python.

## Method

- **One conformance harness, the daemon command line as its only parameter.** It starts both daemons on two copies of one ledger, each with its own fake Bot API, sends each scripted update to both, and compares the outgoing API calls in order, every ledger table, the log lines and the exit codes. The 47 steps cover every command and button kind, a ticker stop and recovery, a 409 and a 500 from `getUpdates`, and a SIGTERM during the poll.
- **Run Node against Node first: that is the noise floor.** Two Node daemons on the same ledger differed in 11-42 places, because the window pick breaks ties in its cleanest band with `Math.random` (`select-window.ts`) and job and postpone plans depend on the minute. Fix `Math.random` (to a constant) in both sides and every child, and shift the clock to line up the runs. Only after Node against Node passes does a difference mean anything.
- **Run the two implementations side by side, at the same time.** Machine load then hits both equally and cancels in the comparison; record the 1-minute load beside each number.
- **Measure footprint, not only RSS.** macOS compresses idle pages, so a Node process's RSS reads lower than its physical footprint.
- **The perf harness can judge such a daemon.** `TIDEGAP_PERF_TICK_CMD` and the other `*_CMD` variables replace the daemon command line; `pnpm perf --check --process-only` checks the budgets that do not need a Node trace (`../developer-experience/performance-gate-counts-not-time.md`).

## Related

- `../best-practices/measure-the-installed-product-before-optimizing.md`
- `../best-practices/status-filtered-reads-proven-superset.md`
- `../best-practices/cross-language-select-window-parity.md`
