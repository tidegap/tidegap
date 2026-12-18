---
title: "Writing another program's settings file: refuse what you cannot keep byte for byte, know your own entries by their exact folder, rehearse on a copy, and never put an older copy of your scripts over a newer one"
date: 2026-12-17
category: best-practices
module: packages/cli/src/claude-settings.ts (readClaudeSettings, formatClaudeSettings, commitClaudeSettings), packages/cli/src/commands/delivery.ts, packages/cli/src/delivery/scripts.ts (installDeliveryScripts, deliveryScriptsState, refreshDeliveryScripts, versionOlder)
problem_type: best_practice
component: tooling
severity: high
applies_when:
  - "A command adds or removes entries in a file that another program owns (Claude Code's settings.json, a shell profile, an editor config)"
  - "A command must later remove exactly the entries it added, from a file the user also edits"
  - "A background run keeps copies of files that a package ships"
  - "A change is first run against a user's real file"
tags: [claude-code, settings-json, delivery, hooks, lossless-write, refuse-not-force, bom, crlf, symlink, utf-8, read-only, chown, file-lock, recognition, false-positive, manifest, downgrade, rehearsal, byte-compare]
---

# Writing another program's settings file

## Context

`tidegap delivery on | off` (#398, #399) adds four hooks to Claude Code's user settings (`$CLAUDE_CONFIG_DIR/settings.json`, else `~/.claude/settings.json`) and copies the scripts they run to `~/.tidegap/hooks/`. The file is Claude Code's and the user's, not Tidegap's. The plan's word was "lossless". Two reviews found eleven ways in which the first version lost something, and one P1: `off` would have deleted a user's own hook.

## Refuse, never force

`readClaudeSettings` refuses with a fixed reason, and nothing is written, when the file:

- is not one JSON object (comments, an array, broken JSON, an empty file);
- is not UTF-8 (a non-fatal decoder writes U+FFFD back in silence: decode with `fatal: true`);
- would change a value on a parse and print: a duplicate key (the first one goes), `1e3`, `1.0`, an integer past 2^53, an integer-like key such as `"2"` (JavaScript moves it before the other keys). The check compares the value tokens of the file with those of the reprint;
- is a link to a missing file (`existsSync` follows the link, so the first version replaced the link with a plain file);
- has no owner write bit (`access W_OK`; a rename writes the folder, not the file, so it ignores the file's mode);
- changed between the read and the write (the compare and the write run under `withFileLock(<target>)`).

A refusal names the reason and the fix (`--json`: `settings_unreadable | settings_read_only | settings_changed | settings_not_written`). The user fixes the file; Tidegap never repairs it.

## What "lossless" has to mean

- The bytes outside the change keep their shape: the BOM, the line end (LF or CRLF), the final newline or its absence, the indent.
- The owner and group stay (`chown` the temp file to the target's before the rename) and so does the mode.
- A layout that a parse and print changes while every value stays (spacing, `\u` escapes, an inline array) is reported, not hidden: a `Layout:` line says the file was reprinted and that the backup keeps the old one.
- The path shown is the path written. With `CLAUDE_CONFIG_DIR` set, the messages name that file. A value that is not a full path (relative, or `~/...` that no shell expanded) is refused: resolved against the working folder, it made a folder named `~`.
- The proof is `on` then `off` byte-identical, on a fixture shaped like a real file: several events, groups with matchers, a `statusLine`. `on` twice changes nothing. One accepted loss is named: an empty `"hooks": {}` present before `on` is gone after `off`.

## Know your own entries by the exact folder

The first recognizer took any command whose path held `tidegap` and `/hooks/<script name>` for Tidegap's. A user's checkout at `.../src/tidegap/hooks/session-wake.sh` matched, so `on` would replace and `off` would remove the user's hook (#399 review, P1). Now only a `.tidegap/hooks/` folder counts, case-sensitive, and the script name must end the path there (`OLD_FOLDER` in `commands/delivery.ts`). The test "recognises only Tidegap's scripts" (`packages/cli/test/delivery.test.ts`) holds six false positives and the quoted forms. Rule: a remover matches the exact form it writes, never a substring of the product name.

## Copies the tool keeps in the user's home

The tick refreshes the script copies after an upgrade. Three rules came from the review:

- **Never put an older version over a newer one.** A downgraded CLI, or a second older CLI on the machine, would replace newer copies. `refreshDeliveryScripts` copies only when the manifest names an older version (`versionOlder`); newer copies count as `current`.
- **Never re-create what `off` removed.** No manifest and no script means `absent`, and the tick writes nothing, even when another file is left in the folder.
- **Repair a half copy.** The manifest is written last, so a copy cut short has scripts and no manifest, and the tick copies it again. The report calls a folder with a script or the manifest gone `missing`, and `on` copies again.

`installDeliveryScripts` reads every source before it writes any file. A test compares each copy byte for byte with the source, and `package-files.test.ts` holds the packed CLI's scripts byte-identical to the plugin's, their only source. The report's "no CLI the hooks would find" runs the shipped `find-cli.sh` itself rather than a TypeScript copy of its logic, so the two cannot drift.

## What the report cannot see

The report reads `managed-settings.json` and the `managed-settings.d/*.json` drop-ins beside it (in name order, hidden and non-`.json` files skipped), which can switch user hooks off. MDM profiles, the Windows registry and server-managed policy are invisible to it; the code comment and the docs say so instead of reporting `on`.

## Failures after the write

`off` writes the settings first, then removes the copies. A copy that cannot be removed used to throw a raw error with the settings already written. Now the command exits 0, says the scripts run nothing now and names the folder to clean by hand (`--json`: `scripts.error`). Once the main change is written, a later step's failure is a line, not an exit that suggests nothing happened.

## Rehearse on a copy before the first real write

The first `delivery on` on a real machine ran only after a rehearsal: the real settings file copied with `cp -p` into a private temporary home, `HOME` and `CLAUDE_CONFIG_DIR` pointed at it, then `on --dry-run` (no `Layout:` line allowed), `on`, a check that only the four Tidegap entries were added, `off`, and `cmp` of the copy with the original (silent). A hash of the real file before and after showed it untouched, and the same hash was checked again right before the one real write. Any difference, refusal or `Layout:` line stops the run. The file's content is never printed.

## Related

- `a-success-line-needs-the-receiving-side.md`: the lines that name `tidegap delivery on`.
- `files-at-agent-chosen-paths.md`: path checks and create-only writes for files the tool owns.
- `channels-one-step-connect-secrets-file-and-atomic-lock.md`: `withFileLock` and the atomic write.
- `../developer-experience/qa-isolation-proof-ignores-claude-code-settings-writes.md`: Claude Code also writes this file.
