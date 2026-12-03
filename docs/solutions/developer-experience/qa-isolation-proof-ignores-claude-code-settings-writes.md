---
title: "`pnpm qa` failed with ISOLATION while every step passed: Claude Code rewrites ~/.claude/settings.json on its own"
date: 2026-12-03
category: developer-experience
module: scripts/qa/env.mjs
problem_type: developer_experience
component: testing
severity: medium
applies_when:
  - "A `pnpm qa <area>` run ends with `FAIL ISOLATION` and its log shows `PROOF ~/.claude/settings.json changed`, with no failed step"
  - "Adding a file of the owner's real home to the isolation proof"
tags: [qa, isolation, proof, claude-code, settings, plugins]
---

# The QA isolation proof ignores Claude Code's own settings writes

## Context

`scripts/qa/env.mjs` snapshots the real home before and after a QA stream and fails the run with `ISOLATION` when a proof item changed. The QA processes run with a temp `HOME`, so a change to the real files means a leak.

The proof compared `~/.claude/settings.json` by mtime and size. Claude Code rewrites that file itself: a plugin update or marketplace refresh in another session, or the feedback survey state. On a machine with several Claude Code sessions this happens every few minutes. Four QA runs in one day failed with `ISOLATION` while every step passed.

## Rule

- `~/.claude/settings.json` is compared by content, not by mtime. `settingsFingerprint` parses the file, drops the keys Claude Code manages, and hashes the rest with sorted keys. `CLAUDE_MANAGED_SETTINGS` lists them: `enabledPlugins`, `extraKnownMarketplaces` and `feedbackSurveyState`. Any other top-level key whose name contains "plugin", "marketplace" or "survey" is dropped too.
- A change in any other key is still a breach: `hooks`, `permissions`, `env`, `statusLine`, or the file being created, removed, unreadable or no longer valid JSON. Those are the edits Tidegap's installer and plugin could make.
- The PROOF lines for `~/.tidegap/queue.db`, the `~/.config/tidegap` files, the harness ledger rows and the launchd labels did not change: no other process writes them during a run.
- The fingerprint is a hash, so the log never holds the settings content.

## When you add a proof item

Ask whether anything other than Tidegap writes the file during a run. If it does, compare only the part Tidegap could write (as here), not the mtime. A false `ISOLATION` teaches people to ignore the check, which then hides a real leak.

## Tests

`scripts/qa/env.test.mjs`, "Claude Code's own settings writes are no change": plugin, marketplace and survey rewrites, key order and spacing stay unchanged; a hook, permission, env or statusLine edit, a removed file and broken JSON are changed; an unreadable file is `unreadable:<code>`, not `absent`.
