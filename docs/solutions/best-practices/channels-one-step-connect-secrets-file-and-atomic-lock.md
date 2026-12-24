---
title: "Channels: one-step Connect, a secrets file outside process.env, and one atomic writer with a lock"
date: 2026-10-20
last_updated: 2026-12-24
category: best-practices
module: packages/cli/src/channels (channel-setup.ts, secrets.ts), packages/cli/src/atomic-file.ts, packages/cli/src/commands/install.ts (install lock), packages/core-ts/src/channels (registry.ts, kinds/)
problem_type: best_practice
component: tooling
severity: high
applies_when:
  - "Adding a notification channel kind or any card that stores a credential"
  - "Two processes (the CLI and tidegap ui) write the same file"
  - "A lock is held for a long run (an install), across sleep and clock changes"
  - "A stored secret must follow, or not follow, a field the user can edit"
tags: [channels, connect, secrets, file-lock, atomic-write, keepWith, clear, registry, install-lock, monotonic-clock, stale-lock]
---

# Channels: one-step Connect, secrets file, atomic lock

PRs #115 (registry), #117 (transport), #119 (setup module and API), #120 (card), #122 and #126 (kinds). Plan: `docs/plans/2026-10-19-integrations-all-channels.md`; wire contract: `docs/plans/2026-10-19-channels-api-contract.md`.

## One-step Connect (owner rule R1)

The owner rule: a card is one step. The user fills the fields and presses Connect (Enter submits). There is no separate Save or Test click before it.

`ChannelSetup.connect(kind, fields, {events?, quiet?, clear?})` does, in this order:

1. Merge: an omitted, `null` or empty field takes the stored value.
2. Validate against the kind descriptor (`validateFields`, `KindField.pattern` and `invalid`, `KindDescriptor.validate`).
3. URL policy check (see `channels-url-policy-and-child-process-rules.md`).
4. Send a real test message with the typed values (`event: "test"`).
5. Only then write secrets, the ledger row and `channel_last:<id>`.

A failure at 1-4 writes nothing. A second Connect for the same id shares the first test send. Why: a "Saved" card that cannot deliver is worse than an error at the moment the user still has the provider page open. Errors are placed by the route's `code` (`invalid`, `test_failed` plus `field`), never by HTTP status.

Order of side effects matters (#119 review):

- Connect rollback: a failed ledger write must not strand written secrets; a failed last-delivery write must not revert secrets under a saved row.
- `remove()` deletes the secrets before the row. A failed secrets write then leaves a visible row, not orphaned secrets.
- While a request is in flight, every control on the card waits (one `pending` flag per card, #120). A second Connect would get the first result.

## Secrets file, not the env file

Secrets of every kind except Telegram live in `~/.config/tidegap/channel-secrets.json` (0600, directory 0700). `loadEnvFileIntoProcess` copies each env-file key into `process.env`, and children other than `claude -p` inherit it. The secrets file is read on every send and never enters `process.env`. A malformed file reads as empty and is kept as `.bak` on the next write. Answers carry hints only: last 4 characters, plus the host for a URL (`host …abcd`, with `http://` in front when not https, so the card can read the origin back; `stored` for a very short value).

A hint that shows the host is itself a secret for capability-URL hosts (Pipedream); this is a known open item.

## One writer, one lock

`setEnvFileKey` and `writeSecrets` share `packages/cli/src/atomic-file.ts`. The CLI and `tidegap ui` can write at once, so a read-modify-write needs a lock held over the whole cycle, not just an atomic rename.

- Lock file `<file>.lock`, created exclusively, held over read, modify and write.
- Write path: 0600 temp file in the same directory, fsync, rename, directory fsync.
- Stale lock: older than 3 s (shorter than the 5 s wait, so a waiter can take over). The taker first renames it to a name only it knows, then deletes it. Two takers that both saw it stale cannot both move it. If the moved file turns out fresh, it is put back.
- A writer deletes the lock only while the inode is still its own.
- `withFileLock` blocks the UI event loop up to 5 s while a CLI writer holds the lock (accepted, listed as a follow-up).

The first version (#119 before review) used a 10 s stale age and plain delete. The review found the double-takeover race.

### A lock held for a long run: the install lock (#391)

Before #391 the page's install had only an in-memory `running` flag: a second click on the same page server got 409 busy. A flag in one process guards nothing in another, so `tidegap install` in a terminal, a second page server and the Mac app could all write and load the unit at once (issue #363). Any guard between the CLI, the page server and the apps is a file on disk.

`runInstall` takes `<data home>/install.lock` through the same `tryFileLock` before it writes anything, holds it to the end and touches it every 5 s. A dry run takes no lock. The second installer writes nothing: CLI exit 1, page 409 busy.

An install can run for a minute, so the 3 s mtime rule above does not fit. The first version used "not touched for 60 s". The review (F3) found three ways that wall-clock age fails:

- A Mac asleep for more than 60 s mid-install hands the lock to a second installer at wake, before the holder's next touch.
- A wall clock set back makes a dead lock look fresh for a long time.
- A killed installer blocks every install for 60 s.

The rule now (`INSTALL_LOCK_STALENESS` in `packages/cli/src/commands/install.ts`, through the `LockStaleness` hook of `atomic-file.ts`): the lock text is `<pid> <monotonic ms>` (`process.hrtime`), written at create and at each touch. The lock is stale when that pid is gone (`kill(pid, 0)` answers ESRCH), or when the reading is more than 60 s old or ahead of now (written before a restart). The monotonic clock does not move in sleep or on a wall-clock change, so neither frees a held lock, and a dead holder frees it at once. A text that is not in this form falls back to the mtime rule. A reused pid after a crash falls back to the 60 s age.

The review (F2) also found a spin: a dangling symlink at the lock path made `open` fail with EEXIST and `stat` fail with ENOENT, which read as "released, try again", forever, on the event loop. The takeover and the release now `lstat` the path and judge a link as itself (`install.test.ts`, "a symlink at the install lock is judged as itself…").

### A touch in two syscalls leaves an empty lock (#431)

`handoff-delivery-lock-process.test.ts` failed about once in ten CI runs with `expected '' to match /^<pid> /`. It looked like a slow runner. An empty lock is a value the product should never write, and it was the product: the touch truncated the lock to 0 bytes, then wrote the stamp, two syscalls. A holder killed between them left an empty file. An empty text names no holder, so the next taker fell back to the mtime rule and waited for a dead holder: 10 s for the delivery lock, 60 s for the install lock. A kill loop proved it: 87 empty locks in 200 kills.

- **Write over the old text, then cut it to the new length** (`tryFileLock` in `packages/cli/src/atomic-file.ts`: `ftruncateSync(fd, writeSync(fd, stamp, 0))`). A kill between the two leaves the old or the new stamp, never nothing.
- **Then ask the opposite question.** A new stamp shorter than the old text would leave a tail. Only the holder writes its lock, with the same pid and a clock that never falls, so the new stamp is never shorter; and a hand-built "stamp plus tail" file reads as no holder, never as a wrong live holder. `packages/cli/test/atomic-file-stamp.test.ts` pins each half-written state.
- **A flaky test that reads an impossible value points at the product.** Before you add a wait to the test, ask which code could write that value, and kill a process in a loop at that point.
- Open: the gap between the lock's create and its first stamp (temp file plus link would close it), and a stamp with no newline still reads as valid.

## keepWith and clear[]

`KindField.keepWith: "<owner field>"` (#122): an empty secret input reuses the stored secret only while the owner field's origin is unchanged. ntfy token follows `server`; webhook secret and headers follow `url`; SMTP password follows `host`. A new host drops the stored secret, so a secret never follows an address the user retyped. Origins are compared, except on the owner field's `keepPathHosts` (multi-tenant webhook hosts: `*.logic.azure.com`, `hooks.zapier.com`, `hooks.slack.com`, `discord.com`…), where origin and path must both match. Core `keepsSecret` is the one rule; the card (`keepsStored`) mirrors it and a test runs both over the same table. The card sees a secret owner only as its hint (host and last 4 characters), so on a path host a typed URL drops the secret even when unchanged, on both sides: a rule the card cannot evaluate is one it cannot show (#126 fix: http to https shows "Not kept").

Empty means keep, so a user could not remove an optional secret. `clear: string[]` (#126) fixes it: names of the kind's optional secret fields; their stored values are dropped on success. A required secret or a non-secret name is 400 `invalid`. A value typed for the same name wins over `clear`. The card says "Stored" only while the server keeps the value; optional stored secrets get Clear/Keep.

## Review lessons

- Test fixtures never hold a real-looking key. The SMTP test certificate is generated with `openssl` at test time (#126).
- A new kind needs: descriptor, driver, a fake receiver case under `scripts/qa/channels/<kind>.mjs`, and the secrets-log check ("fixture secret values: 0 hits in test output and the QA log").
- Related: `shared-setup-module-for-cli-and-local-settings-api.md`, `telegram-channel-security.md`.
