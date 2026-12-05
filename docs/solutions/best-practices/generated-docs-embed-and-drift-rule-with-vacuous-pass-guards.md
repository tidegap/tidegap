---
title: "Generated docs embeds and a drift rule that cannot pass vacuously (K12 regions, K13 channels, K15-K18 jobs)"
date: 2026-10-20
category: best-practices
module: scripts/build-docs.mjs, scripts/qa/docs-drift.mjs, scripts/qa/docs-drift-jobs.mjs, scripts/qa/docs-drift-plugin.mjs, apps/web/content/docs
problem_type: best_practice
component: documentation
severity: medium
last_updated: 2026-12-04
applies_when:
  - "A docs page repeats facts that live in code (a zone table, per-kind steps, error sentences, CLI help)"
  - "A QA script compares docs with code by scanning the docs for patterns"
  - "A docs page states a number that a code constant enforces (limits, delays, rate limits)"
  - "The same value appears in copy-paste examples in several files (skill, slash command, agent block)"
  - "A drift rule reads source it cannot import (Python source from a Node script) as text"
  - "A checked fact also appears in an encoded form (a badge URL, a table cell, a code block)"
  - "A docs page lists the members of a code constant (a folder list, JSON keys)"
  - "A skill or another agent-facing file must keep a fact in a named section"
tags: [docs, drift, lazy-quantifier, known-bad-fixture, k11, s7-3, generated, embed, qa, vacuous-pass, mutation-check, jobs, parse-back, tool-surface, constants, copy-paste-examples, partial-parse, badge, url-encoding, k5, k22, skill, sections, s7-4]
---

# Generated docs embeds and drift rules

Two uses: the region zone table and K12 (#125), the Notifications page and K13 (#130).

## Pattern

1. **Generate what can be generated.** `scripts/build-docs.mjs` expands `<!-- embed:regions -->` and `<!-- embed:channel-<kind> -->` from the built core (`REGION_CATALOG`, `regionDataSource`, `KIND_DESCRIPTORS`). Steps, fields, presets, default events and error sentences cannot drift because nobody types them. Each embed has a test in `build-docs.test.mjs`. Commit the output (`docs.generated.ts`, `llms-full.txt`).
2. **Drift rule for what stays hand-written.** `docs-drift.mjs` rules compare prose to code:
   - K12: the precedence table lists exactly the `RegionSource` values; every quoted `Unknown zone X. Closest: ...` equals `unknownRegionMessage(X)`; the Ukraine paragraph lists the approximate time zones; the request template exists.
   - K13: kind sections `{#notify-<kind>}` equal the ready registry kinds in card order and each has its embed; every hand-written quoted error code exists in code; every `tidegap channels <sub>` on the page exists and every subcommand is documented on this page or the Telegram page; every quoted `tidegap channels ... --help` block equals real CLI output (captured under `HOME=$(mktemp -d)`).
3. **Vacuous-pass guards.** A scan over empty input passes. Each rule fails when its input is empty or too small:
   - K12: no `RegionSource` values, no quoted "Unknown zone" example, an empty approximate time-zone map.
   - K13: no ready kind, no kind section, an empty core `DELIVERY_CODES`, an empty `CHANNEL_KINDS`, no quoted code, fewer than 5 subcommands, no help block.
   - The #125 review caught K12 passing on empty input. The #130 review added: count every quoted `Usage: tidegap channels` line and fail when a help block has another shape; accept a fence language; check one-word codes in the "(`code`)" form.
4. **Mutation check.** Before the PR, break the docs on purpose (rename an anchor, add an unknown code, edit a help line) and see the rule fail. #130 did this for all four K13 parts.
5. **Scope each scan.** K12's precedence scan reads only the "Grid region" section, so other tables do not match.

## K15: jobs docs (#159)

The Jobs page (`10-jobs.md`) and the tools page (`04-tools.md`) repeat the `schedule_task` surface and the guarantee sentences. Nothing on them is generated, so K15 reads both from the built core.

- **Read the facts from the tool surface, never from a constant in the script.** The `repeat` values come from the `repeat` param enum in `TOOL_SURFACE` (minus `none` and `quota_reset`, the older series). The `every_hours` range comes from the param's `min` and `max`, and K15 also checks them against `MIN_EVERY_HOURS` and `MAX_EVERY_HOURS`. The #159 review added this: the range sentence on the page is built from those values, with no bound typed in the script.
- **Check every place a fact appears, and guard each one.** The parameter table, the Cadence table (backticked values plus one "every N hours" row), the `04-tools.md` "`repeat` set to ... creates" list, and every `` `repeat: <value>` `` on both pages. Each part fails when it finds nothing (at least 5 parameter rows, 3 cadence rows, the tools list present, at least one `repeat:` mention).
- **Parse a quoted sentence back into its input and regenerate it.** Every backticked `runs ...` span is parsed into a schedule (cadence, days, window) and compared with `core.guaranteeText(schedule)`. A typo, a changed wording in core, or a sentence for a schedule core cannot express fails. The parser must accept every shape core prints: the review found that `runs once every Mon and Thu, any time of day` failed until the weekly pattern accepted `once` and the `,` ending.
- **Mutation-check each part.** #159 broke the docs six ways (a `monthly` row, `weekly` dropped from the tools list, `repeat: quota_resets`, `2 to 336`, the tools sentence removed, the "every N hours" row renamed); each failed K15.
- **Stop where a check gets brittle.** Not in K15: the `packages/mcp-server/README.md` repeat list (a table cell mixing signatures and prose) and option names in prose.
- **Guard each shape, not a count (#172).** The #159 guard asked for 3 quoted sentences, so deleting the every-N-hours sentence still passed. K15 now records the shape of each parsed sentence and fails when one of "daily with a window", "weekdays", "weekly" or "every N hours" has none. The `repeat` values come from the parameter row's leading list only, so a backticked cross-reference later in the row is not read as a value, and the row match tolerates a trailing space.

## K16 and K17: jobs limits and the night window (#172)

The #159 known gap (numbers on the Jobs page with no rule) became K16; the "every night" window became K17.

- **K16 reads every number from the built code, never from the script.** Core: `DEFAULT_JOB_CAPS` (command and LLM time limits, budget, output cap, summarize input), `JOB_RETRY_DELAY_MS`, `JOB_AUTO_PAUSE_FAILURES`, `SCRUB_MIN_LENGTH`. CLI build: `JOB_WRITES_PER_MINUTE` and `JOB_PREVIEWS_PER_MINUTE` from `packages/cli/dist/ui/jobs-api.js`, `STDERR_TAIL_BYTES` from `packages/cli/dist/jobs/run-shell.js`. A constant that a docs claim needs must be exported first; #164 and #169 exported the retry delay and the write limit for this rule.
- **One guard per claim.** Each claim is a regex with one capture. A claim with no match on the page fails ("does not state the ..."), a code constant that is missing or not positive fails, and every match must equal the constant. Number words (`three`) map to digits. One guard over all claims together would pass with a claim deleted. Two claims share a shape: the stderr tail reads "errors keep their last 4 KiB" and the summarize input reads "(the last 200 KiB)"; neither pattern matches the other sentence, and a test deletes each sentence to prove it.
- **Cover the copy-paste examples, not only the prose.** The first K17 read only sentences that contain "night". The skill, `defer.md` and `AGENTS_BLOCK` also carry `--daily --window ...` and `--repeat daily --window ...` commands, which users and agents copy as they are; a changed window there passed (#172 review, reproduced). K17 now also collects the window of every such command. The wanted window comes from the `schedule_task` text, and each source (tool text, jobs page, `defer.md`, the skill, `AGENTS_BLOCK`) must name at least one window.
- **Match a docs heading as a line, not a substring.** `check-agent-files` looked for each docs category label anywhere in `llms-full.txt`, so a renamed `## Jobs` heading still passed on the word "Jobs" in the body. `missingCategories` matches a `## <label>` line.
- **Mutation-check each claim.** #172 changed each number, deleted each guarantee shape and changed the window in each source; each failed, and two non-changes (a trailing space after the row pipe, a backticked cross-reference in the row) still passed.
- **Unit tests for the rules.** K15-K17 are pure functions in `scripts/qa/docs-drift-jobs.mjs`: page texts and code values in, the list of problems out. `docs-drift.mjs` reads the files and the built modules and calls them. `scripts/qa/docs-drift-jobs.test.mjs` runs them on small fixture pages and a fake core. For K15 it covers the pass path, the six #159 mutations, a deleted every-N-hours sentence, a quoted sentence that differs from `guaranteeText`, and the two non-changes. A table adds a case for each K15 guard those tests did not trigger: one mutation of the fixture page or the fake core (no `schedule_task`, an empty enum, `every_hours` bounds that differ from core, a `guaranteeText` that throws), compared with the full problem list. A guard with two conditions also gets a case that breaks only one of them (a `days` row without `sun`, `every_hours` without `max`, each core bound alone), so an `||` turned into `&&` fails. With any one guard switched off, at least one case fails. For K16 and K17 it covers one case of each failure kind (a changed number, a second statement of the same limit that disagrees, a deleted claim, a missing code value, a changed window, a source with no window), not every number or every source. CI runs it in the `node --test` step, and so does `pnpm preflight`. K13 follows the same pattern in `scripts/qa/docs-drift-channels.mjs`, with `docs-drift-channels.test.mjs` covering the pass path, each of its eight guards, each failure kind and the tokens it must not read as codes; the CLI's `--help` output comes in through a reader, so the tests need no build.
- **Known gaps.** Every match of a claim must agree with the code, so only a statement that the claim's pattern does not match goes unchecked (for example, the command time limit reworded in its second place); an en-dash window in a multi-sentence source is not read.

## K18: the Python ticker claim, read from Python source as text (#190)

The jobs page section `{#jobs-versions}` names the rows the Python ticker holds and the `TickResult` fields it reports. K18 (`pythonTickerProblems` in `scripts/qa/docs-drift-jobs.mjs`) reads `_TS_ONLY_PROVIDERS = frozenset({...})` from `packages/core-py/src/tidegap/scheduler.py` and the `TickResult` class body from `packages/core-py/src/tidegap/types.py` as text, because the drift script runs under Node and cannot import Python. Only the provider list and the field names are claims that code can check; "the Python ticker never runs a job run" is proven by pytest. Why the Python ticker holds rows: `parity-twin-holds-what-it-cannot-run.md`.

- **A partial parse is a vacuous pass for the items it skips.** The first K18 collected only the set items that matched its quoted-name pattern. An item that was not a `"..."` literal (a constant such as `CODEX`, a single-quoted `'pi'`), or a name with a digit or an underscore, was dropped without a word. The page was then compared with a subset, and a new provider in that form went unchecked (#190 review, P3). K18 now splits the set on commas, requires every item to be a double-quoted literal, fails on an empty set, and accepts `[a-z0-9_-]` in a name. The failure names what it cannot read: `scheduler.py _TS_ONLY_PROVIDERS has items K18 cannot read: CODEX, 'pi'`.
- **Rule for a rule that parses code as text: count the items, count what was read, and fail when the two differ.** The guards above fail on empty input; this one fails on input that is only partly readable. A check over "every match" proves nothing about the items the pattern does not match.
- **One guard per part.** A missing `_TS_ONLY_PROVIDERS` line, an empty set, unreadable items, a missing `TickResult` class, a missing `{#jobs-versions}` section, a missing Python ticker sentence, and a section that names no `TickResult.<field>` each fail alone. A `TickResult.<field>` after the end of the section is not read.
- **Mutation-checked.** A provider removed from the page sentence gives ``does not name `claude-code` ``; a `CODEX` item in the set gives `has items K18 cannot read: CODEX`. `scripts/qa/docs-drift-jobs.test.mjs` has 14 K18 cases.

## K5: a claim in another encoding (#196)

K5 compares every stated tool count with `toolsForHost`: the agent-facing files in `apps/web/public` (`PUBLIC_TOOL_PAGES`) and the README badge must state the MCP count; other files may state either host's count. Its prose pattern needs whitespace before `tools`, so the README badge `MCP-12%20tools` never matched, and a stale badge would have passed the gate (#182 residual). The badge is URL-encoded (`%20` for the space). A scan written for prose skips every claim in another encoding, and the skip looks like a pass.

- **One pattern per encoding.** K5 reads the badge with its own pattern (`MCP_BADGE_RE` in `scripts/qa/docs-drift.mjs`) as a strict claim: the number must equal the MCP count.
- **The claim must exist.** A README without the badge fails ("README.md has no MCP-<n>%20tools badge"), so a deleted or reshaped badge does not pass on nothing.
- **Mutation-checked.** `MCP-13%20tools` fails K5 at the badge line; a removed badge fails with the missing-badge message; both were reverted.

When a rule checks a fact, list every place the fact appears and the form it takes there: prose, a table cell, a URL, a badge, a code block. Each form needs a pattern that has been seen to fail.

## K20 and K21: a docs list of a code constant (#220)

The handoff page lists the protected folders (also on the tools page) and the `queue add --json` keys. K20 compares the folders with the core's `PROTECTED_HOME_DIRS`, K21 the keys with `QUEUE_ADD_JSON_KEYS` from `packages/cli/dist/commands/queue-add.js`, both ways.

- **Export the list, freeze it, and build the output from it.** `queue add` builds its `--json` object from `QUEUE_ADD_JSON_KEYS`, in that order, so the documented keys are the printed keys. Both lists are frozen (#220 review). Reading the TypeScript source as text was rejected: it breaks on formatting.
- **Pick exactly one bullet.** K20 reads the bullet that holds `` `~/.tidegap` `` in `{#handoff-results}` and the tools-page bullet that starts with `` `result_path` ``. K21 reads the one `{#handoff-queue}` bullet that starts with "`--json` prints one object:". Zero or more than one match fails (`oneBullet`), so a copied or moved bullet does not pass on other text.
- **A `#` line inside a code fence is not a heading.** `pageSection` ends a section at the next heading of any level. Its first version also ended it at a shell comment in a fenced block (#220 review); it now tracks fences.
- **A set compare also checks for duplicates.** A name listed twice passes a both-way set difference; `listProblems` fails on it. The order on the page is not checked.
- **Mutation-checked.** #220 removed a folder, added one, removed every span, added a second matching bullet, removed and added a key, emptied the key bullet, moved it under another heading and emptied both code lists in the build. Each edit failed K20 or K21 with its own message.

## K22 and S7.4: facts by section in the skill (#224)

The `tidegap` skill is the agent contract (`../best-practices/agent-facing-text-is-a-contract.md`). K22 keeps four facts in it, and S7.4 checks the names it uses. Since #244 both, with S7.3, K24 and K25, are pure functions in `scripts/qa/docs-drift-plugin.mjs`, tested by `docs-drift-plugin.test.mjs`; `docs-drift.mjs` passes them the file texts and the built code.

- **Read the file by its exact heading lines.** `headingSection` finds the line that equals the heading after `trimEnd` (so a CRLF or a trailing space still matches). The section ends at the next heading of the same or a higher level outside a code fence, so a `###` section ends at the next `###`. The result part reads only `### Claude Code with the Tidegap plugin`: a fact under `### OpenClaw` does not count (#244). A fact that moves to another section fails, and so does a renamed heading. A keyword check over the whole file was rejected: it passes when the fact moves.
- **One part per fact, each with its own message:**
  - `## What Tidegap is`: exactly one sentence contains "one run of one runner". The one-word code spans of that sentence equal `QUEUE_ADD_RUNNERS` of `packages/cli/dist/commands/queue-add.js`, both ways (`listProblems`).
  - `## When a task runs`: one sentence contains `` `--not-before` `` and "not a run time".
  - `## How the result comes back`: one code span equals the first line that `renderNoticeBlock` prints for one stub notice. Other spans start with `--wake`, `tidegap queue wait` and `tidegap queue events`.
  - `## Recurring work: use Tidegap, not cron`: a `--repeat` span, and one span for each job repeat value (the `schedule_task` `repeat` enum without `none` and `quota_reset`, as in K15).
- **Quote what the code prints, and guard the printer.** K22 gets the notice line from `renderNoticeBlock` with a stub record, not from a string in the script. Each of these fails alone: a missing export, an empty line for one task, and any text for an empty list. A missing section, an empty `QUEUE_ADD_RUNNERS` and an empty repeat list also fail alone.
- **S7.4 also checks names.** Each `/tidegap:<name>` in the skill must be a file `packages/claude-code-plugin/commands/<name>.md`. Each tool-shaped name (the S7.3 pattern, without names that end like a field, such as `_id` or `_path`) must be a `TOOL_SURFACE` tool. Each list fails when it is empty.
- **Mutation-checked.** Nine edits each failed with their own message: `/tidegap:postpone` and `check_queue_state` (S7.4); the runner sentence removed, `ollama` removed from it, the `--not-before` sentence removed, "1 task" changed to "2 tasks" in the notice line, `--wake` removed, `weekdays` removed, and the recurring heading renamed (K22).
- **A module with tests once a rule needs a parser.** The first K22 was inline with no tests. #244 needed a `###` reader and a sentence splitter, so the rules moved to the module. The splitter ends a sentence at `.`, `!` or `?` before a space and a capital or a backtick, never at `;` and never after `e.g.`, `i.e.`, `etc.` or `vs.`.
- **A pinned sentence makes a rewording fail the gate.** That is on purpose: change K22 in the same PR as the sentence.
- **K25 caps the skill at 260 lines** (`SKILL_MAX_LINES`). The cap pushes cuts, and the cheap cut is a trap: #244 turned a table of commands and tools into a list and lost the purpose of seven entries (`/tidegap:cancel --all`, `check_queue_status`, `get_grid_forecast` and others; review P2). No rule sees a lost purpose. Compare each entry's purpose before and after a cut by hand, or point to the section that states it.
- **K24: no example output path under a protected home folder.** A concrete path after `--output`, `--result-path`, `output_path` or `result_path` fails when it starts with `~/`, `$HOME/`, `${HOME}/`, `/Users/<name>/` or `/home/<name>/` followed by a core `PROTECTED_HOME_DIRS` entry (`.tidegap`, `.claude`, `Library` and others). An agent copies the example, and the handoff refuses that path. A `<...>` placeholder is skipped. The first version read `${HOME}/` as no path (#244 review, fixed with a test).
- **Known gaps.** The splitter folds whitespace, so a sentence never ends before a bullet or a heading: two facts in adjacent bullets can read as one sentence. K22 checks four facts. The other sentences of the skill have no rule: the claims lens of the review checks them.

## K11, S7.4 and S7.3: a rule that never checked anything (#320)

K11 ("every documented `tidegap … --flag` exists") and S7.4 passed on every run since they were written. Their call pattern was `\btidegap\s+([a-z][a-z -]*?)(...)`: the lazy `*?` stopped after one letter, so the command was `q`, `j` or `p`. No command has that name, the loop hit `continue`, and no flag was ever compared with the CLI. Measured on main after the fix: the old pattern resolves 0 commands across the docs, the READMEs and the plugin files; the shared parser (`cliCalls` in `scripts/qa/docs-drift-plugin.mjs`) finds about 600 calls there. #320 found it while moving S7.3 onto the same kind of parse. The earlier S7.4 mutation checks (above) broke tool and slash-command names, never a flag, so they did not reach the broken part.

- **A rule needs a test that fails on a known-bad fixture.** A rule with no such test is decoration: "the gate is green" says nothing about it. `docs-drift-plugin.test.mjs` now feeds `tidegap frobnicate` and `tidegap queue add --nope` to S7.4 and a misspelled `tidegap queu list` to S7.3, and expects each problem by name.
- **Silent `continue` is a vacuous pass per item.** The parse that skipped every call is the K18 lesson again: a skipped item looks like a passed item. Here an unknown command now fails (`unknown command tidegap …`) instead of being skipped, unless it is a group name alone or with only options (`tidegap queue`, `tidegap channels --help`).
- **One parser for every rule that reads CLI calls.** K11 and S7.4 read calls with an inline function in `docs-drift.mjs` that had no test of its own. They now share `cliCalls`, `commandOf` and `knownFlag`.

## What the rules caught

- `regionRequestUrl` linked to an issue template that did not exist (K12, #125).
- Docs claimed an Electricity Maps key passes any zone; `IT` is an ENTSO-E zone and needs the token.
- The Cadence table and the tools-page list could drift from the `repeat` enum unnoticed until K15 covered them (#159 review).
- The jobs page and the CHANGELOG counted "secret changes" as rate-limited job writes; no route writes a secret (#172 review, found by reading the limiter, not by a rule).

## Costs

- Adding a docs page shifts file numbers (06 was Telegram; Telegram, Receipts, Config, FAQ moved to 07-10 in #130). The drift script, the QA matrix references and cross-links change together.
- Run `node scripts/qa/docs-drift.mjs`, `pnpm gen:docs:check` and `pnpm gen:tests:check` before the PR.
