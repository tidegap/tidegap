---
title: "A dispatched agent ran prototype commands against the developer's real home before it set up isolation; some read-looking commands write"
date: 2026-12-05
category: workflow-issues
module: development workflow (agent briefs), scripts/qa/env.mjs (createQaEnv), scripts/perf
problem_type: workflow_issue
component: development_workflow
severity: high
applies_when:
  - "Writing a brief for an agent that will run the tidegap CLI, a daemon or a hook"
  - "An agent prototypes or measures a command before the harness exists"
  - "An agent is asked to write a report file outside its own worktree"
tags: [agent-briefs, isolation, real-home, qa-env, read-marks, queue-show, queue-notices, reports]
---

# Dispatched agents and the real home

## What happened

In batch 46 a dispatched agent measured CLI commands for a performance plan. It ran two prototype commands against the developer's real home before it set up an isolated `HOME`. The repo rule ("QA and tests use an isolated `HOME`", `CLAUDE.md`) names QA and tests; it does not name a one-off measurement, and the brief did not either. One of the two commands, `queue notices --hook`, writes: given a session id it claims the notices it prints, so the real session would not see them again.

## Rules for the brief

- **Name the isolation helper and say "also for every prototype and one-off command".** The helper is `createQaEnv` in `scripts/qa/env.mjs` (temp `HOME`, QA shims on `PATH`, no provider keys); `pnpm perf` uses it for every workload. "Use an isolated HOME" without the word "every" leaves room for "just this one command".
- **Say which read-looking commands write.**
  - `tidegap queue show <id>` sets `read_at` on the task (it marks the result read, `packages/cli/src/commands/queue.ts`).
  - `tidegap queue notices --hook` with a session id claims each notice it prints (`session-notices-claim-once-per-finish.md`).
  - `tidegap tick --once` re-plans rows and writes `last_tick_at`.
  - Reading a ledger with a newer build creates its new indexes on open.
- **A real ledger is copied, never opened in place.** When a measurement needs a large real ledger, copy the file into the temp home first.

## Reports from dispatched agents

Dispatched agents could not write report `.md` files into the orchestrator's own folder outside their worktree: the harness refused the write. Ask for the report as the agent's final text, or have a script in the repo generate it into the agent's own worktree.

## Related

- `../developer-experience/qa-isolation-proof-ignores-claude-code-settings-writes.md` (the proof that catches a leak after the fact)
- `review-fan-out-cost-and-bounded-agent-waits.md` (other rules for agent briefs)
- `../best-practices/measure-the-installed-product-before-optimizing.md`
