#!/usr/bin/env node
/**
 * Frozen-release check for CHANGELOG.md. CI runs it on every pull request.
 *
 * A feature PR adds entries under `## [Unreleased]` only. A rebase or merge
 * over a release can move a new line into the section the release just dated,
 * because git keeps the line at the same place in the file. This check
 * compares the base with the head (what would land; in CI the PR's merge
 * commit, with its first parent as the base): every dated section of the
 * base must be unchanged in the head. A dated section is every `## [...]`
 * heading except `[Unreleased]`, the `[Inter-release ...]` section included.
 * A typo fix in one fails too.
 *
 * A section the base does not have is allowed only as the first dated section
 * (a release PR dates `[Unreleased]`), and the head must keep `## [Unreleased]`
 * above it, once. The dated sections keep their order. The text above
 * `## [Unreleased]` and the link definitions at the end of the file
 * (`[0.34.0]: https://...`, a release adds one) may change.
 *
 * Line ends are normalized (CRLF to LF) and blank lines at the end of a section
 * are ignored, so a checkout setting or a missing final newline is not a change.
 *
 * Usage: `node scripts/check-changelog.mjs --base <git ref>`. It reads the base
 * with `git show <ref>:CHANGELOG.md` (no shell) and the head from CHANGELOG.md
 * in the current directory. Exit 0: unchanged; 1: a dated section changed;
 * 2: usage error or a base ref that does not resolve.
 * Dependency-free (Node built-ins only). Tests: `scripts/check-changelog.test.mjs`.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const UNRELEASED = "Unreleased";
const MAX_LINE = 160;
const MAX_LINES = 10;
const LINK_DEF = /^\[[^\]]+\]: \S+$/;

/** Split the text into `## ` sections. Returns `{ unreleasedAt, unreleasedCount, sections }`. */
export function parseChangelog(text) {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const sections = [];
  let unreleasedAt = -1;
  let unreleasedCount = 0;
  let current = null;
  for (const line of lines) {
    if (line.startsWith("## ")) {
      const label = line.match(/^## \[([^\]]+)\]/)?.[1] ?? line.slice(3);
      if (label === UNRELEASED) {
        if (unreleasedCount++ === 0) unreleasedAt = sections.length;
        current = null;
      } else {
        current = { label, lines: [line] };
        sections.push(current);
      }
    } else if (current) {
      current.lines.push(line);
    }
  }
  // The link definitions at the end of the file belong to no section: a
  // release adds its compare link there.
  const last = sections.at(-1)?.lines;
  while (last && last.length > 1 && (last.at(-1).trim() === "" || LINK_DEF.test(last.at(-1)))) last.pop();
  for (const section of sections) {
    while (section.lines.at(-1)?.trim() === "") section.lines.pop();
  }
  return { unreleasedAt, unreleasedCount, sections };
}

/** Lines of `a` not matched by a line of `b`, counted as a multiset. */
function minus(a, b) {
  const left = new Map();
  for (const line of b) left.set(line, (left.get(line) ?? 0) + 1);
  return a.filter((line) => {
    const n = left.get(line) ?? 0;
    if (n === 0) return true;
    left.set(line, n - 1);
    return false;
  });
}

/** Compare base and head. Returns `{ ok, sections, problems }`. */
export function checkChangelog(baseText, headText) {
  const base = parseChangelog(baseText);
  const head = parseChangelog(headText);
  const problems = [];
  const headByLabel = new Map();
  for (const section of head.sections) {
    if (headByLabel.has(section.label)) problems.push({ label: section.label, reason: "appears twice in the head" });
    else headByLabel.set(section.label, section);
  }

  if (head.unreleasedAt === -1) problems.push({ label: UNRELEASED, reason: "the head has no `## [Unreleased]` heading" });
  else if (head.unreleasedAt !== 0) problems.push({ label: UNRELEASED, reason: "`## [Unreleased]` is not above every dated section" });
  // A second `[Unreleased]` heading would hide its lines between dated sections.
  if (head.unreleasedCount > 1) problems.push({ label: UNRELEASED, reason: "appears twice in the head" });

  const baseLabels = new Set(base.sections.map((section) => section.label));
  for (const section of base.sections) {
    const now = headByLabel.get(section.label);
    if (!now) {
      problems.push({ label: section.label, reason: "this dated section was removed" });
      continue;
    }
    if (now.lines.join("\n") === section.lines.join("\n")) continue;
    problems.push({
      label: section.label,
      reason: "this dated section changed",
      added: minus(now.lines, section.lines),
      removed: minus(section.lines, now.lines),
    });
  }
  const order = (sections, keep) => [...new Set(sections.map((section) => section.label))].filter((label) => keep.has(label)).join("\n");
  if (order(head.sections, baseLabels) !== order(base.sections, headByLabel)) {
    problems.push({ label: "dated sections", reason: "the order of the dated sections changed" });
  }
  head.sections.forEach((section, index) => {
    if (!baseLabels.has(section.label) && index !== 0) {
      problems.push({ label: section.label, reason: "a new dated section must be the first dated section, directly under `## [Unreleased]`" });
    }
  });

  return { ok: problems.length === 0, sections: base.sections.length, problems };
}

const cut = (line) => (line.length > MAX_LINE ? `${line.slice(0, MAX_LINE - 1)}…` : line);

/** The lines to print for a result. */
export function formatReport(result) {
  if (result.ok) return [`check-changelog: ${result.sections} dated sections unchanged`];
  const out = ["check-changelog: a released CHANGELOG section must not change"];
  for (const { label, reason, added = [], removed = [] } of result.problems) {
    out.push(cut(`  [${label}]: ${reason}`));
    const shown = (lines, sign) => lines.filter((line) => line.trim() !== "").map((line) => `${sign} ${line}`);
    const diff = [...shown(added, "+"), ...shown(removed, "-")];
    if (reason === "this dated section changed" && diff.length === 0) out.push("    (only blank lines or the order of lines changed)");
    for (const line of diff.slice(0, MAX_LINES)) out.push(cut(`    ${line}`));
    if (diff.length > MAX_LINES) out.push(`    ... ${diff.length - MAX_LINES} more lines`);
  }
  out.push("Move the entry under `## [Unreleased]`.");
  return out;
}

function main(args) {
  const at = args.indexOf("--base");
  const ref = at === -1 ? undefined : args[at + 1];
  if (!ref || ref.startsWith("--")) {
    console.error("check-changelog: usage: node scripts/check-changelog.mjs --base <git ref>");
    return 2;
  }
  let baseText;
  try {
    baseText = execFileSync("git", ["show", `${ref}:CHANGELOG.md`], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });
  } catch {
    console.error(`check-changelog: the base ref ${cut(ref)} does not resolve to a CHANGELOG.md; fetch it first (git fetch origin <branch>).`);
    return 2;
  }
  const result = checkChangelog(baseText, readFileSync("CHANGELOG.md", "utf8"));
  const lines = formatReport(result);
  if (result.ok) {
    console.log(`${lines[0]} (base ${cut(ref)})`);
    return 0;
  }
  console.error(lines.join("\n"));
  return 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = main(process.argv.slice(2));
}
