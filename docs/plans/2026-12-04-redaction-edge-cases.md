---
title: Redaction edge cases (issue #307) - Plan
type: fix
date: 2026-12-04
topic: redaction-edge-cases
artifact_contract: ce-unified-plan/v1
execution: code
---

# Redaction edge cases (issue #307) - Plan

## Goal

Close the three redaction gaps of issue #307 in both cores, with the shared fixture as the contract.

- Authority: issue #307; repo `CLAUDE.md`; `docs/solutions/best-practices/cross-language-select-window-parity.md` (Python twin).
- Owner decisions (do not reopen): redaction never widens what is kept, so when in doubt redact more. Both cores change together. The shared fixture `packages/core-ts/test/fixtures/redaction-vectors.json` is the contract, read by `packages/core-ts/test/redact.test.ts` and `packages/core-py/tests/test_redaction_parity.py`. Node is the reference for custom patterns. No new dependencies, no version bump.
- Files: `packages/core-ts/src/redact.ts`, `packages/core-ts/src/types.ts` (doc comment), `packages/core-py/src/tidegap/scheduler.py`, `packages/core-py/src/tidegap/types.py` (docstring), the two test files, the fixture, `CHANGELOG.md` under `[Unreleased]`.

## Key Technical Decisions

- KTD1. A vendor pattern has no trailing word boundary. It is the prefix plus at least the key's body length, and the match runs to the end of the run of body characters (`{N,}` greedy). The leading boundary stays: a key glued to an ASCII word before it is still kept, as the fixture records. This closes the Google key that ends in `-` before a space, an `AKIA` id with more than 16 characters, a `ghp_` token with more than 36, and a key glued to `_` or a lowercase letter after it. The Slack pattern follows the same rule: its trailing `-` and a glued `_` tail are redacted now.
- KTD2. The Bearer body takes the RFC 6750 token characters: `A-Za-z0-9 - . _ ~ + /` and `=`. The cut-edge prefix table (`VENDOR_KEY_PREFIXES`) and `LEADING_TOKEN` (cut start) get the same body. The cut-edge scrub is in the Node core only (jobs run on the Node daemon).
- KTD5. The OpenClaw plugin's OS-notification scrub (`packages/openclaw-plugin/src/delivery.ts`) held an old copy of the default patterns. It now calls the core `redactPrompt` with the default set, so it cannot drift again.
- KTD3. A custom pattern with a `(?` group other than `(?:`, `(?=`, `(?!`, `(?<=`, `(?<!` and `(?<name>` is skipped in both cores. This takes in `(?i)`, which Node 20-26 reject, and the scoped `(?i:...)`, which only Node 24 and later accept, so the result no longer depends on the Node version. Python-only groups (`(?P<...>`, `(?#...)`, `(?>...)`, conditionals) are skipped as Node skips them. The check reads the pattern once and steps over escapes and character classes.
- KTD4. Python compiles a custom pattern with `re.ASCII`, so `\d`, `\w`, `\b` and their negations match the JS classes. `re.ASCII` narrows `\s`, so `\s` is rewritten to the JS space set (`_JS_SPACE`) and `\S` outside a class to its negation. `\S` inside a class keeps the `re.ASCII` meaning, which takes U+00A0 and U+FEFF too: in a class Python redacts more than Node, in a negated class less (Scope boundaries). A JS named group and its `\k` reference become `(?P<name>` and `(?P=name)`, `[]` becomes `(?!)`, `[^]` becomes `[\s\S]`, and a `-` next to a class escape inside a class is escaped (JS Annex B reads it as a literal).

## Units

### U1. Default patterns: Google `-` end, fixed-length overflow, Bearer `+/=`

- Change: KTD1 and KTD2 in `DEFAULT_REDACTION_PATTERNS`, `VENDOR_KEY_PREFIXES` and `LEADING_TOKEN` (TS) and `_DEFAULT_REDACTION_PATTERNS` (Python; `_W1` goes away); KTD5 in `delivery.ts`.
- Tests: fixture rows change for the Google `-` cases and the Slack trailing dash; new rows for `AKIA` 17, `ghp_` 37, a key glued to `_`, Bearer with `+/=`, and Bearer whose first segment before `+` is short, a key glued to `_id` or `-word` after (the tail goes with the key when it is in the key's body characters, and is kept when it is not). A `scrubCutEdges` test for a Bearer tail with `+/~=` at a cut start; a plugin test for the notification preview.
- Acceptance: `pnpm --filter @tidegap/core test` and `.venv/bin/python -m pytest tests/test_redaction_parity.py` pass on the new rows; the KTD13 cut-edge tests still pass.

### U2. Custom pattern parity: `\d` and `(?i)`

- Change: KTD3 in `redactPrompt` (TS) and `_redact_prompt` (Python); KTD4 in Python. Doc comments on `redactInReceipt` / `redact_in_receipt` name the rule.
- Tests: a `custom` array in the fixture (`patterns`, `input`, `output`), read by both suites: ASCII `\d`, `(?i)`, `(?i:...)`, `(?P<...>`, `\s` with U+00A0 and U+001F, `\w` / `\b` next to a non-ASCII letter, an escaped `\(?` and a `(?` inside a class (not groups), a malformed pattern skipped.
- Acceptance: both suites pass on every `custom` row on Node 26 locally (Node 24+ accepts `(?i:` natively, so the row proves the explicit check).

### U3. CHANGELOG

- Change: one `### Fixed` entry per unit under `[Unreleased]` (U1, U2).
- Acceptance: the gate (`pnpm build && pnpm typecheck && pnpm gen:tests:check && pnpm gen:docs:check && node scripts/qa/docs-drift.mjs`), `pnpm check:versions`, `pnpm gen:tests` output committed, `.venv/bin/ruff check .`.

## Scope boundaries

- Not in this PR (Python skips or narrows a pattern Node applies): a lookbehind of variable width and a JS identity escape such as `\a` or `\8` do not compile in `re`, so Python skips the pattern; in a negated class `\S` keeps the `re.ASCII` meaning, so `[^\S\n]` misses U+00A0 in Python; a quantifier counts UTF-16 units in Node and code points in Python. Python redacts more with `$`, `.`, `\A`, `\Z` and possessive quantifiers. A skipped pattern is not reported to the user.
