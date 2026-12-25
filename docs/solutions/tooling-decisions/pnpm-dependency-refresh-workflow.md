---
title: How to refresh pnpm dependencies here without pnpm update -r side effects or an open override range
date: 2026-09-27
last_updated: 2026-12-24
category: tooling-decisions
module: dependency management
problem_type: tooling_decision
component: tooling
severity: medium
applies_when:
  - "Bumping dependency versions or pnpm.overrides ranges in this repo's root package.json or pnpm-lock.yaml"
  - "Deciding whether a Dependabot PR already covers a security advisory"
  - "An override targets an auto-installed peer, or must cross a major of a transitive package"
  - "A check or a record names one resolved version of a package that several workspace importers resolve"
tags: [pnpm, overrides, lockfile, dependabot, semver, peer-dependency, esm-only, require-esm, engines, npm-overrides, importers, tested-sdks]
---

# How to refresh pnpm dependencies here without pnpm update -r side effects or an open override range

## Context

The 2026-09 models/deps refresh (PR #35, unit U6) bumped the MCP SDK, patched several transitive advisories through `pnpm.overrides`, and closed two critical Next.js RCE advisories. Three workflow decisions from that pass are worth keeping: how to bump in-range versions without noisy diffs, how to write an override range so it can't silently jump a major, and where to check a security floor instead of trusting the tool that proposed it.

## Guidance

**Use `pnpm update -r --no-save` for in-range, lockfile-only bumps.**

This session found that a plain `pnpm update -r` rewrites every workspace `package.json` it touches: it raises version floors in `dependencies`/`devDependencies` (not just the lockfile), re-sorts object keys, and can un-escape unicode elsewhere in the file. On a repo this size that turns a lockfile bump into a large, hard-to-review manifest diff. `--no-save` updates the lockfile within the ranges each `package.json` already declares and leaves the manifests untouched, which is what a routine in-range refresh should produce.

**A `pnpm.overrides` entry must target a caret range (`^x.y.z`), not an open `>=x.y.z`.**

`package.json`'s `pnpm.overrides` (root `package.json`) started with entries like `"fast-uri@<3.1.6": ">=3.1.6"` and `"nanoid@<3.3.18": ">=3.3.18"`. An open lower bound has no ceiling, so pnpm resolved it to whatever is newest at install time — which pulled in a new major outside what the transitive dependents (`ajv` for `fast-uri`, `postcss` for `nanoid`) declared support for:

- `fast-uri@>=3.1.6` resolved to fast-uri 4.x under `ajv`, a major `ajv` doesn't declare.
- `nanoid@>=3.3.18` resolved to nanoid 6.x under `postcss` — nanoid 6 is ESM-only, and `postcss` needs the CommonJS build nanoid 3.x still ships.

Both were fixed by narrowing the target to a caret range pinned at the patched floor, in PR #35: `"nanoid@<3.3.18": "^3.3.18"`, `"fast-uri@<3.1.6": "^3.1.6"`, and the same fix applied to the `hono` and `qs` overrides in the same pass. The rule generalizes: an override exists to patch a specific advisory within the version line the dependents already use, not to let the resolver pick any newer major.

**Check the advisory's floor version, not what a grouped Dependabot PR proposes.**

Dependabot's grouped npm PR (#33) bundled `next` `16.2.11` -> `16.3.0` along with nine unrelated bumps. The advisory this refresh closed needed `next >= 16.3.3` (`next@16.3.6` landed in this PR's `apps/web`). A grouped PR is optimizing for "moves the version forward," not "clears the specific advisory" — always confirm the advisory's stated floor (`npm view <pkg> versions` / the advisory page) before treating a Dependabot PR as sufficient, and reject or supersede a grouped PR that stops short of it.

## Overrides that pnpm does not apply by itself (#400)

The security pass of PR #400 closed four advisories with overrides and found three gaps in the rules above.

**An override on an auto-installed peer changes the spec text, not the resolved version.** `vite` is a peer of `vitest` that pnpm installs by itself. Raising the override to `"vite@<8.1.7": "^8.1.7"` rewrote the peer spec in the lockfile and left `vite@8.1.6` resolved. What worked: remove the `vite@8.1.6` package and snapshot blocks from the lockfile, install with the override set to the exact `8.1.7` (a caret would take the newest 8.x), then set it back to `^8.1.7` and install again. Check the result: only the intended keys move, and `pnpm install --lockfile-only` leaves no diff.

**A caret range cannot help when the fix exists only in a new major.** `css-what` had no patched 6.x; the fix is in 8.1.0, two majors up (`"css-what@<8.1.0": "^8.1.0"`). Such an override is safe only when every consumer is found and run. `pnpm why css-what -r` found one chain, all dev-only in the private extension: `addons-linter` → `cheerio` → `cheerio-select` / `css-select`, each already at its latest version. The extension's test, build and lint ran, plus a `cheerio` selector smoke on the lowest Node in use. A consumer you did not run is a consumer you did not check.

**An ESM-only major under a CommonJS parent raises the Node floor of whoever runs it.** `css-what` 8 is ESM-only and `addons-linter` loads it with `require`. That works only through `require(esm)`, Node 20.19+ or 22.12+; on 20.18 the lint fails with `ERR_REQUIRE_ESM`. The floor belongs in the `engines` of the package that runs the chain (`apps/extension/package.json`: `>=20.19.0`). The work notes said that file already had an `engines` field; it had none, and the review found it by reading the file. Read the manifest before you reason about the field in it. The root `package.json` and the docs said 20.18.1 for development while `vite` 8 needs 20.19: a follow-up PR raised the development floor to `^20.19.0 || >=22.12.0`, not the security PR; the published CLI's floor stays 20.18.1.

**A package outside the workspace needs its own override.** The release tools folder has its own npm lockfile, and `clawhub` pins `semver` exactly, so `npm update semver` did nothing. An npm `overrides` entry with the exact patched version fixed it; check it from a scratch copy with an isolated `HOME` and npm cache (`npm ci --ignore-scripts`, `npm ls semver`, `npm audit`).

## The lockfile resolves a package once per importer (#439)

`pnpm-lock.yaml` resolves each package per importer, not once for the workspace. #439 records the provider SDK versions a release is tested with (`tidegap.testedSdks` in `packages/cli/package.json`) and first read them from the `packages/core-ts` importer's devDependencies. The review found the `packages/cli` importer resolving `openai` at 7.65.0, as an auto-installed peer under `dependencies`, while core-ts had 7.80.0. The CLI's own tests and its bundle load the SDK from the CLI's location, so they ran on 7.65.0, and the record named a version the CLI suite had not run on.

- **"The tested version" is the one the tests' importer resolves.** When several importers resolve the same package, each of them is a version that some suite or bundle runs. Read every importer before you name one version.
- **The fix:** set the CLI importer's line to 7.80.0, then `pnpm install --lockfile-only --fix-lockfile`, which pruned the 7.65.0 entries. `scripts/check-tested-sdks.mjs` (`pnpm check:sdks`) now reads every importer over `dependencies`, `devDependencies` and `optionalDependencies`, and fails on a second version; the message names the importer and the fix.
- **A text parser of the lockfile must fail closed.** It fails when it finds no entry for a package it expects, and when `lockfileVersion` is not the major it was written for (9.x here). A parser that finds nothing and reports nothing passes on any lockfile.
- **Left open:** a Dependabot SDK bump moves the core-ts devDependency and leaves the CLI's auto-installed peer behind. `check:sdks` then fails with the fix in its message (a lockfile line by hand). Listing the SDKs as CLI devDependencies too would let pnpm move both; that is an open decision.

## Why This Matters

A manifest-wide diff from `pnpm update -r` makes the real change (the security-relevant bump) hard to find in review. An open-ended override range converts a targeted patch into an unbounded one that can pull in a major the rest of the tree doesn't support — exactly the nanoid/fast-uri failure this refresh had to unwind. Trusting a grouped Dependabot PR's version number instead of the advisory's floor can leave a repo believing an advisory is closed when it isn't.

## When to Apply

- Any dependency bump in this repo done through `pnpm update` rather than a manual `package.json` edit.
- Any time a new or existing `pnpm.overrides` entry is added or widened.
- Before closing a security ticket on the strength of a Dependabot PR alone.

## Examples

```bash
# In-range, lockfile-only refresh — no manifest diff
pnpm update -r --no-save

# Override: wrong (open range, floats to any newer major)
"nanoid@<3.3.18": ">=3.3.18"

# Override: right (pinned to the patched floor's major)
"nanoid@<3.3.18": "^3.3.18"
```

## Related

- `docs/plans/2026-09-27-2059-chore-models-deps-refresh-plan.md`, R17 and the health-audit-sourced ranges in the Sources section
- `package.json` `pnpm.overrides` — current state of these ranges
- `scripts/check-tested-sdks.mjs` (`pnpm check:sdks`): the tested SDK record, checked against every importer (#439).
