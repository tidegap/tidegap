---
title: "A provenance column (typed or derived): readers fail closed, a writer sets the permissive value only on a real change, and every output that spreads the record leaks it"
date: 2026-12-24
category: best-practices
module: packages/core-ts/src/jobs.ts (jobTitle, editedTitle), packages/core-ts/src/storage/sqlite.ts, packages/cli/src/commands/queue.ts, packages/cli/src/ui/titles.ts
problem_type: best_practice
component: database
severity: medium
applies_when:
  - "Adding a column that records where a value came from, and a reader trusts the value more for one of its states"
  - "An edit form sends back a stored value that today's normalisation would rewrite"
  - "Adding a field to a record that a JSON output, an API answer or a fixture spreads"
tags: [title-source, provenance, fail-closed, spread, json-output, invariance-test, ledger-column, jobs, queue-show]
---

# A provenance column: fail closed, change on a real change, never spread

## Context

PR #423 added `tasks.title_source` and `jobs.title_source`: `typed` when a person or an agent wrote the title, `derived` when core cut it from the prompt or the command. PR #424 then shows a title to the browser extension only when its source is exactly `typed`. So `typed` is the permissive value: a wrong `typed` puts the first line of a prompt in front of the extension. The review of #423 found two P2 defects, both of the kind every such column invites.

## Guidance

- **Readers fail closed.** NULL (rows written before the column, a row with no title) and any unknown value read as `derived`. `shownTaskTitle` and `shownJobTitle` in `titles.ts` test `=== "typed"`, never `!== "derived"`.
- **A writer sets the permissive value only when the value really changed.** A job edit marked the title `typed` when the page sent back the unchanged stored title. The stored title predated today's cut or redaction rules, so `validTitle` normalised it to other text, and the comparison of the new text with the stored one said "changed". `editedTitle` in `jobs.ts` now also compares the raw sent text with the stored title: `same = next === job.title || title === job.title`. Compare the input before normalisation as well as after.
- **A new field leaks through every spread.** `queue show --json` printed `titleSource`, because it built its output as `{ result, ...rest } = record`. The fix strips the key by name (`titleSource: _titleSource`) and `queue.test.ts` checks it is absent. A strip by name leaks the next column the same way, so the real guard is an invariance test: #424 stores `typed`, `derived` and NULL in every row and job, and requires byte-equal answers from the page, the Mac app, `queue list --json` and `queue show --json` (`ui-extension-titles.test.ts`, MCP `server.task-visibility.test.ts`).

## When to Apply

Before a new column merges, list every place that spreads the record (`grep -n "\.\.\.record\|\.\.\.rest\|\.\.\.task\|\.\.\.job"`), and give each output an invariance test over every stored value of the column. See also `loopback-web-ui-hardening.md` ("A title reaches an extension only through `titles.ts`") and `shared-sqlite-ledger-migrations.md`.
