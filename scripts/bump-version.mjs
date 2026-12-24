#!/usr/bin/env node
/**
 * Writes a release version into every place `scripts/check-versions.mjs`
 * reads (its `PLACES` list), by field, and dates the CHANGELOG.
 *
 * A JSON place changes only the bytes of its version string: no re-serializing,
 * so indentation, key order and the final newline stay. A line place changes
 * only the version in its matched line. A dependency range, a peer range, an
 * `engines` field or any other mention of the old version is never touched,
 * and `pnpm-lock.yaml` is never read (it holds `workspace:*` links, no
 * workspace versions). The README status line also gets the date. The
 * CHANGELOG gets `## [<new>] — <date>` directly under `## [Unreleased]` (which
 * stays, empty) and the two compare links at the end of the file.
 *
 * Usage: `node scripts/bump-version.mjs <x.y.z> [--date YYYY-MM-DD] [--dry-run] [--allow-empty]`
 * (`pnpm bump <x.y.z>`). `--date` defaults to today in UTC; `--dry-run`
 * prints each place, old → new, and writes nothing; `--allow-empty` releases
 * an empty `[Unreleased]`. Every guard runs before the first write. After
 * writing it runs the check-versions check in-process.
 * Exit 0: bumped; 1: a guard, a write or the check failed (one sentence); 2:
 * usage. A write that fails midway names how to undo the partial bump.
 * It edits files only: no git, no tag, no push. Dependency-free (Node
 * built-ins only). Tests: `scripts/bump-version.test.mjs`.
 */
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PLACES, checkVersions, readPlace, resolveField } from "./check-versions.mjs";

const USAGE = "Usage: node scripts/bump-version.mjs <x.y.z> [--date YYYY-MM-DD] [--dry-run] [--allow-empty]";
const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

class GuardError extends Error {}
const fail = (message) => {
  throw new GuardError(message);
};

/** True when version `a` is greater than `b` (both x.y.z). */
export function isGreater(a, b) {
  const [x, y] = [a, b].map((v) => v.split(".").map(Number));
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
}

/** The [start, end) span of the JSON string value at `keys`; the last one wins, as in JSON.parse. */
export function locateJsonString(text, keys) {
  let i = 0;
  let span;
  const ws = () => {
    while (text[i] === " " || text[i] === "\t" || text[i] === "\n" || text[i] === "\r") i++;
  };
  const string = () => {
    const start = i++;
    while (text[i] !== '"') i += text[i] === "\\" ? 2 : 1;
    return [start, ++i];
  };
  // `depth` counts the keys matched so far, -1 once off the path.
  const value = (depth) => {
    ws();
    const open = text[i];
    if (open === '"') {
      const found = string();
      if (depth === keys.length) span = found;
      return;
    }
    if (open !== "{" && open !== "[") {
      while (i < text.length && !/[\s,\]}]/.test(text[i])) i++;
      return;
    }
    i++;
    ws();
    if (text[i] === (open === "{" ? "}" : "]")) return void i++;
    for (let index = 0; ; index++) {
      let key = index;
      if (open === "{") {
        ws();
        key = JSON.parse(text.slice(...string()));
        ws();
        i++; // the colon
      }
      value(depth >= 0 && depth < keys.length && key === keys[depth] ? depth + 1 : -1);
      ws();
      if (text[i++] !== ",") return;
    }
  };
  value(0);
  return span;
}

/**
 * True when a CHANGELOG section's text holds an entry: a line left after
 * every `<!-- ... -->` is skipped (an unclosed one runs to the end) that is
 * neither blank nor a `###` heading. One walk, no replace, so no marker is
 * left behind for a second pass.
 */
export function hasEntry(text) {
  let shown = "";
  for (let at = 0; at < text.length; ) {
    const open = text.indexOf("<!--", at);
    shown += text.slice(at, open === -1 ? text.length : open);
    if (open === -1) break;
    const close = text.indexOf("-->", open + 4);
    at = close === -1 ? text.length : close + 3;
  }
  return shown.split("\n").some((line) => line.trim() !== "" && !/^#{3,} /.test(line));
}

function writeJson(place, text, from, to) {
  const keys = resolveField(JSON.parse(text), place.field)?.keys;
  const span = keys && locateJsonString(text, keys);
  if (!span || JSON.parse(text.slice(...span)) !== from) fail(`${place.label}: the version field was not found.`);
  return text.slice(0, span[0]) + JSON.stringify(to) + text.slice(span[1]);
}

function writeLine(place, text, to) {
  const m = new RegExp(place.re.source, `${place.re.flags}d`).exec(text);
  const [start, end] = m.indices[1];
  return text.slice(0, start) + to + text.slice(end);
}

const STATUS_DATE = /^(> \*\*Status:\*\* v\S+ \(this release\) · )\d{4}-\d{2}-\d{2}/m;

function writeReadme(place, text, to, date) {
  const next = writeLine(place, text, to);
  if (!STATUS_DATE.test(next)) fail("README.md: the status line has no `(this release) · YYYY-MM-DD` part.");
  return next.replace(STATUS_DATE, `$1${date}`);
}

function writeChangelog(text, from, to, date) {
  const link = new RegExp(`^\\[Unreleased\\]: (\\S+/compare/)v${escape(from)}\\.\\.\\.HEAD$`, "m");
  const base = text.match(link)?.[1];
  if (!base) fail(`CHANGELOG.md has no \`[Unreleased]: .../compare/v${from}...HEAD\` link.`);
  return text
    .replace(/^## \[Unreleased\]\n/m, `## [Unreleased]\n\n## [${to}] — ${date}\n`)
    .replace(link, `[Unreleased]: ${base}v${to}...HEAD\n[${to}]: ${base}v${from}...v${to}`);
}

/** Runs every guard and builds the new texts in memory. Throws GuardError. */
export function planBump(root, to, { date, allowEmpty = false }) {
  if (!VERSION.test(to)) fail(`${to} is not x.y.z (three numbers, no "v", no suffix).`);
  const day = new Date(`${date}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date ?? "") || Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== date) {
    fail("--date needs a real day as YYYY-MM-DD.");
  }

  const { expected: from, mismatches } = checkVersions(root);
  if (mismatches.length > 0) {
    const list = mismatches.map(([label, version]) => `${label} holds ${version}`).join(", ");
    fail(`the tree is not in lockstep at ${from}: ${list}; fix it first (pnpm check:versions).`);
  }
  if (!isGreater(to, from)) fail(`${to} is not greater than the current version ${from}.`);

  const texts = new Map();
  const read = (path) => texts.get(path) ?? readFileSync(join(root, path), "utf8");
  const changelog = read("CHANGELOG.md");
  if (new RegExp(`^## \\[${escape(to)}\\]`, "m").test(changelog)) fail(`CHANGELOG.md already has a section for ${to}.`);
  const unreleased = changelog.match(/^## \[Unreleased\]\n([\s\S]*?)(?=^## |(?![\s\S]))/m);
  if (!unreleased) fail("CHANGELOG.md has no `## [Unreleased]` heading.");
  if (!allowEmpty && !hasEntry(unreleased[1])) {
    fail("[Unreleased] has no entry, so there is nothing to release; pass --allow-empty to release anyway.");
  }

  const labels = [];
  for (const place of PLACES) {
    const text = read(place.path);
    let next;
    if (place.path === "CHANGELOG.md") next = writeChangelog(text, from, to, date);
    else if (place.path === "README.md") next = writeReadme(place, text, to, date);
    else if (place.kind === "json") next = writeJson(place, text, from, to);
    else next = writeLine(place, text, to);
    if (readPlace(place, next) !== to) fail(`${place.label}: the bump did not write ${to}.`);
    texts.set(place.path, next);
    labels.push(place.label);
  }
  return { from, to, date, labels, texts };
}

export function main(argv, { root = join(dirname(fileURLToPath(import.meta.url)), ".."), log = console.log, error = console.error } = {}) {
  const options = { date: new Date().toISOString().slice(0, 10), allowEmpty: false };
  let dryRun = false;
  const positional = [];
  let unknown = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dry-run") dryRun = true;
    else if (arg === "--allow-empty") options.allowEmpty = true;
    else if (arg === "--date") options.date = argv[++i];
    else if (arg.startsWith("--date=")) options.date = arg.slice("--date=".length);
    else if (arg.startsWith("-")) unknown = true;
    else positional.push(arg);
  }
  if (unknown || positional.length !== 1) {
    error(USAGE);
    return 2;
  }

  try {
    const plan = planBump(root, positional[0], options);
    for (const label of plan.labels) log(`  ${label}: ${plan.from} → ${plan.to}`);
    if (dryRun) {
      log(`bump-version: dry run, ${plan.from} → ${plan.to} (${plan.date}), nothing written`);
      return 0;
    }
    let written = 0;
    for (const [path, text] of plan.texts) {
      try {
        writeFileSync(join(root, path), text);
      } catch (err) {
        fail(`writing ${path} failed (${err.code ?? err.message}) after ${written} of ${plan.texts.size} files; undo the partial bump with git checkout -- . and run it again.`);
      }
      written++;
    }
    const { expected, mismatches } = checkVersions(root);
    if (expected !== plan.to || mismatches.length > 0) {
      fail(`check-versions fails after the bump to ${plan.to}; run pnpm check:versions for the places.`);
    }
    log(`bump-version: ${plan.from} → ${plan.to} (${plan.date}) in ${plan.texts.size} files; check-versions passes`);
    return 0;
  } catch (err) {
    if (!(err instanceof GuardError)) throw err;
    error(`bump-version: ${err.message}`);
    return 1;
  }
}

// Node runs the main module from its real path, so compare real paths.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
