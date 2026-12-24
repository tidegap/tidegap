---
title: TS and Python selectWindow share one JSON fixture, and snippets pin rng because the clean band is a random pick
date: 2026-10-15
last_updated: 2026-12-24
category: best-practices
module: packages/core-ts/test/fixtures/select-window-vectors.json, packages/core-ts/test/fixtures/output-path-rules.json, packages/core-py/src/tidegap/output_path.py (_realpath), packages/core-ts/src/redact.ts (DEFAULT_REDACTION_PATTERNS), packages/core-py/src/tidegap/scheduler.py (_DEFAULT_REDACTION_PATTERNS)
problem_type: best_practice
component: testing_framework
severity: medium
applies_when:
  - "Changing the window-selection policy in core-ts or core-py"
  - "Writing README or doc snippets that call recommendWindow / recommend_window and show output"
  - "Sorting or breaking a tie by a string in both cores"
  - "Writing or changing a regex that both cores hold, such as a default redaction pattern"
  - "Applying a user-supplied regex (redactInReceipt) in both cores, or copying a pattern list into another package"
  - "One core reads a row, a body or a setting that the other core wrote"
  - "Porting a path or security rule from one core to the other"
tags: [parity, fixtures, select-window, rng, vitest, pytest, regex, redaction, unicode, word-boundary, custom-patterns, open-ended-length, openclaw, realpath, letter-case, fuzz]
---

# TS and Python selectWindow share one JSON fixture, and snippets pin rng

## Context

`selectWindow` exists twice: `packages/core-ts/src/select-window.ts` and the Python port in `packages/core-py`. Nothing tied them together, so the two selection policies could drift silently.

## Guidance

**One fixture, read by both suites.** `packages/core-ts/test/fixtures/select-window-vectors.json` holds vectors: `id`, `now`, `deadline`, `rng`, `entries` (datetime, intensity, band) and `expected` (`chosen_datetime`, `chosen_intensity`, `band_size`, `tolerance`, or `null` when no window fits). `select-window.test.ts` (vitest, `it.each`) and `test_select_window.py` (pytest, `parametrize`) both load it, inject `now` and `rng`, and assert the same results. A policy change in one language turns the other suite red. The fixture lives under core-ts; the Python test reaches it by relative path (`parents[2] / "core-ts" / ...`), so do not move it without updating both.

**Why `rng` is in every vector.** Inside the clean band of near-equal hours, the policy picks at random, to spread dispatch load. A vector without a pinned `rng` is not reproducible. Pin `rng` to a constant; `0` yields the strict minimum.

**README snippets pin `rng: () => 0` for the same reason.** Without it, two runs of the snippet return different hours, and the printed output comment would look wrong. The README says so explicitly. The output value itself is a live forecast, so it is a claims row (#33), see [claims-audit-method](claims-audit-method.md).

## Adding a vector

Add one entry to the JSON, run the core-ts vitest suite and the core-py pytest suite in `packages/core-py`. Both must pass with no code change to the tests.

## Order keys must be computed the same way in both languages (batch 37)

A sort or tie-break that both cores sign must use a key that both runtimes compute identically. JS compares strings by UTF-16 code units; Python `str` compares by code points, so the two disagree for ids outside the Basic Multilingual Plane. Python uses `s.encode("utf-16-be", "surrogatepass")` as the key (`surrogatepass` keeps a lone surrogate instead of raising). The fix was proved by one generator that fed the same 3000 random ids to both sides and compared the orders; the committed proof is a shared vector (`vec-models-non-bmp`) plus a Python test that fails with the old key. Rule detail: `../logic-errors/multi-model-receipt-billing.md`.

## A regex class means one thing in `re` and another in JS (#285)

The default redaction patterns exist twice: `DEFAULT_REDACTION_PATTERNS` in `packages/core-ts/src/redact.ts` and `_DEFAULT_REDACTION_PATTERNS` in `packages/core-py/src/tidegap/scheduler.py`, whose comment says it mirrors the TS list exactly. The same pattern text does not match the same strings. Python `re` compiles a `str` pattern with Unicode classes. In JS, `\d`, `\w` and `\b` are ASCII.

- **Write the digits as `[0-9]` in Python.** In `re`, `\d` matches any Unicode digit, for example the Arabic-Indic `٧` (U+0667). #285 writes the Telegram bot token and the Discord webhook patterns with `[0-9]` in Python and keeps `\d` in TS. The check: both near-miss tables hold a token with Arabic-Indic digits and a Discord webhook id in Arabic-Indic digits (`test_default_patterns_leave_near_misses` in `packages/core-py/tests/test_audit_2026_07.py`, "default patterns: channel tokens" in `packages/core-ts/test/redact.test.ts`). A `\d` in the Python pattern fails the Python row.
- **`\b`, `\s` and `/i` are written out in Python (batch 44).** In `re`, a non-ASCII letter is a word character, so a key glued to one (`éAKIA…`, `ключAKIA…`) was redacted by TS and kept by Python. `re.IGNORECASE` folded the Kelvin sign (U+212A) into `[A-Za-z]` in the Bearer body; JS `/i` without `u` does not. `re`'s `\s` adds U+001C-U+001F and U+0085 and drops U+FEFF. Python now spells each class out: `_W0` (`(?<![A-Za-z0-9_])`) for a leading `\b`; `_W1` for a trailing `\b` (gone since #319, which dropped the trailing boundary; see below); `_JS_SPACE` for `\s`; `[Bb][Ee][Aa][Rr][Ee][Rr]` for the Bearer `/i`. `re.ASCII` is not a drop-in fix: it also makes `\s` ASCII-only, and in JS `\s` matches U+00A0.
- **A JS lookbehind is not a consumed prefix in Python.** The TS Discord pattern finds the token after a variable-width lookbehind; `re` has none. A Python pattern that consumed the URL prefix lost the next prefix when a token ran into another webhook URL (the token body can hold `discord`), and left that second token in the clear. Python now finds each prefix with a zero-width lookahead and skips a token that starts inside the previous match, as the JS scan does (`_redact_discord_tokens` in `packages/core-py/src/tidegap/scheduler.py`).
- **The check is one shared table.** `packages/core-ts/test/fixtures/redaction-vectors.json` holds the input and the expected output of each edge case; `packages/core-ts/test/redact.test.ts` and `packages/core-py/tests/test_redaction_parity.py` both read it. Add a row there, not to one core's table. The outputs come from the Node core: generate a new row's `output` with `redactPrompt(input, undefined)`.

Rule: a pattern both cores hold spells out the class it means (`[0-9]`, `[A-Za-z0-9_]`), and its tables in both cores have one row with non-ASCII digits and one with a non-ASCII letter next to the match.

## A key pattern runs to the end of the key, and a custom pattern means what Node means (#319)

- **No trailing `\b`, no fixed length.** `AIza[0-9A-Za-z_\-]{35}\b` kept a Google key whose last character is `-` before a space: `\b` needs a word character on one side, and there was none. `AKIA[0-9A-Z]{16}` and `ghp_[A-Za-z0-9]{36}` matched the first N characters of a longer key and left the tail in the clear. Each vendor pattern is now the prefix, the leading boundary and the body with `{N,}`, so the match runs to the last key character. The Bearer body takes the RFC 6750 characters `~ + / =`; before, the token was cut at the first `+`, `/` or `=` and its tail stayed visible. The fixture rows that expected the old, shorter match were wrong and changed with the fix.
- **Node is the reference for a user's `redactInReceipt` pattern.** The same text compiled differently: Python matched non-ASCII digits for `\d` and applied an inline `(?i)` that Node rejects. Both cores now skip a pattern that opens a `(?` group other than `(?:`, `(?=`, `(?!`, a lookbehind or a named group (`opensUnsupportedGroup` in `packages/core-ts/src/redact.ts`). `(?i:...)` is skipped too, because only Node 24 and later accept it and the result must not depend on the Node version. Python compiles with `re.ASCII`, gives `\s` the JS space set back, and rewrites what `re` spells another way: a named group to `(?P<name>`, a `\k<name>` reference, `[]`, `[^]` (`_compile_custom_pattern` in `packages/core-py/src/tidegap/scheduler.py`). What `re` still cannot compile (a variable-width lookbehind, a JS identity escape such as `\a`) Python skips and Node applies. Rewrite toward Node; where that is impossible, skip, and say so in the docstring.
- **The custom cases live in the shared fixture too.** `redaction-vectors.json` has a `custom` array (`patterns`, `input`, `output`) read by both suites; the first rows failed in Python on main (7 of 10) before the fix.
- **A pattern list copied into another package drifts.** The OpenClaw plugin kept its own notification list with the old fixed-length patterns; #319 replaced it with the core's `redactPrompt`. Import the core function; never copy the list.

## Inputs written by each twin, not only by the reference (#419)

- **The reference twin was wrong.** The shared fixtures were written from Node's point of view: each case was a row as Node writes it, read by both cores. Nobody ran a body that the Python package wrote through Node. Python writes snake_case body keys (`prefer_batch`, `max_tokens`, `system_prompt`, `output_path`, `redact_in_receipt`, `route_weights`); Node read only the camelCase names, so a task the Python package queued and the Node daemon ran lost its Batch opt-out and its token limit. That is a money path (P1). Rule: a shared fixture holds inputs written by each twin. `batch_candidates` and `body_keys` in `packages/core-ts/test/fixtures/task-transition-guards.json` now have rows in both forms, read by both suites.
- **One normalising read per twin, and every reader goes through it.** Node has `parseBody` (`packages/core-ts/src/types.ts`, the key map `PYTHON_BODY_KEYS`), Python has `normalize_body` (`packages/core-py/src/tidegap/types.py`, `_NODE_BODY_KEYS`). A fix in one reader leaves the others wrong: the review of #419 found the reply path (`replyToTask`) dropping the parent's opt-out, and the second round found the page's task title filtering the redaction list before `redactPrompt`, so the title showed what the receipt hid. Grep every read of the keys before you call the change done.
- **When two names of a key disagree, write the rule once, and make it the one that spends less and shows less.** A `null` value is not given; the snake name wins; a `false` opt-out in either name keeps the task off Batch; both redaction lists apply. Both twins hold the same rule and the fixture has a case for each.
- **Build the object with `Object.fromEntries`.** Assigning parsed keys onto a plain object lets a `__proto__` key set the prototype, so `{"__proto__": {"preferBatch": false}}` changed Node's settings and not Python's. `Object.fromEntries` keeps it a plain key.
- **A setting of the wrong type falls back to the safe default, never to "off".** Node read a string redaction value as a list of one-letter patterns and `false` as no redaction, which turned off the default patterns that catch API keys. `redactPrompt` (`packages/core-ts/src/redact.ts`) and `_redact_prompt` now treat a value that is not a list of strings as not given, so the defaults apply.

## Same rules, same sentences, different primitives (#428)

The Python port of Node's `output_path` rules (`packages/core-py/src/tidegap/output_path.py`) copied every rule, its order and its sentences, and the shared fixture `packages/core-ts/test/fixtures/output-path-rules.json` passed in both cores. The review still found an input Python accepted and Node refused.

- **The cause was the primitive, not a rule.** Python's `os.path.realpath` keeps the letter case and the Unicode form it was given. Node's `realpathSync.native` returns the names as they are on disk (`files-at-agent-chosen-paths.md`). On a case-insensitive disk, two nested allowed folders with the outer one spelled in another case and another user's folder between them: Node refused at the outer root's owner walk; Python did not match that root and accepted at the inner one. In the common case Python was only stricter, which is why the fixture did not show it.
- **The fix uses the same primitive.** `_realpath` calls libc `realpath(3)` through `ctypes`, the call behind `realpathSync.native`, and falls back to `os.path.realpath(strict=True)` where libc is missing. Fixture case 30 ("a path spelled in another letter case than the folders on disk") fails with the old call.
- **Fuzz for the dangerous direction, not for equality.** After the fix, a fuzz of about 41k inputs found no input that Python accepts and Node refuses; the differences left were Python being stricter (an empty `HOME`) and two sentences, fixed.

Rule: before you port a security rule, compare the primitives that both cores call (resolve a path, normalise a name, compare two names) on the same inputs. Then fuzz for "the port accepts what the reference refuses". A shared fixture proves only the cases someone thought of.
