// Tests for scripts/check-changelog.mjs (node --test). Strings only, except
// the CLI test, which builds a throwaway git repo in a temp dir.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkChangelog, formatReport, parseChangelog } from "./check-changelog.mjs";

const script = fileURLToPath(new URL("./check-changelog.mjs", import.meta.url));

const BASE = `# Changelog

Intro text.

## [Unreleased]

### Fixed

- An open entry.

## [0.2.0] — 2026-12-24

### Added

- Feature two.

## [Inter-release site & infrastructure] — 2026-05-14 → 2026-05-24

- Site work.

## [0.1.0] — 2026-05-12

- First release.

[Unreleased]: https://example.invalid/compare/v0.2.0...HEAD
[0.2.0]: https://example.invalid/compare/v0.1.0...v0.2.0
`;

const RELEASE = BASE.replace(
  "## [Unreleased]\n\n### Fixed\n\n- An open entry.\n",
  "## [Unreleased]\n\n## [0.3.0] — 2026-12-25\n\n### Fixed\n\n- An open entry.\n",
).replace(
  "[Unreleased]: https://example.invalid/compare/v0.2.0...HEAD\n",
  "[Unreleased]: https://example.invalid/compare/v0.3.0...HEAD\n[0.3.0]: https://example.invalid/compare/v0.2.0...v0.3.0\n",
);

const fail = (base, head) => {
  const result = checkChangelog(base, head);
  assert.equal(result.ok, false, "expected a failure");
  return formatReport(result).join("\n");
};

test("an unchanged file passes", () => {
  const result = checkChangelog(BASE, BASE);
  assert.equal(result.ok, true);
  assert.equal(result.sections, 3);
});

test("a line added under [Unreleased] passes", () => {
  const head = BASE.replace("- An open entry.\n", "- An open entry.\n- A new entry.\n");
  assert.equal(checkChangelog(BASE, head).ok, true);
});

test("the text above [Unreleased] may change", () => {
  assert.equal(checkChangelog(BASE, BASE.replace("Intro text.", "New intro.")).ok, true);
});

test("a line added under the newest dated section fails and names the version and the line", () => {
  const head = BASE.replace("- Feature two.\n", "- Feature two.\n- A misplaced entry.\n");
  const report = fail(BASE, head);
  assert.match(report, /\[0\.2\.0\]/);
  assert.match(report, /\+ - A misplaced entry\./);
  assert.match(report, /Move the entry under `## \[Unreleased\]`\./);
  assert.doesNotMatch(report, /0\.1\.0/);
});

test("a line removed from an old section fails", () => {
  const report = fail(BASE, BASE.replace("- First release.\n", ""));
  assert.match(report, /\[0\.1\.0\]/);
  assert.match(report, /- - First release\./);
});

test("a typo fix in a dated section fails (a dated section is frozen)", () => {
  const report = fail(BASE, BASE.replace("Feature two.", "Feature 2."));
  assert.match(report, /\[0\.2\.0\]/);
  assert.match(report, /\+ - Feature 2\./);
  assert.match(report, /- - Feature two\./);
});

test("a changed dated heading fails", () => {
  const report = fail(BASE, BASE.replace("## [0.1.0] — 2026-05-12", "## [0.1.0] — 2026-05-13"));
  assert.match(report, /\[0\.1\.0\]/);
});

test("the old inter-release section is frozen too", () => {
  const report = fail(BASE, BASE.replace("- Site work.", "- Site work, edited."));
  assert.match(report, /\[Inter-release site & infrastructure\]/);
});

test("a removed dated section fails", () => {
  const head = BASE.replace("## [0.1.0] — 2026-05-12\n\n- First release.\n", "");
  assert.match(fail(BASE, head), /\[0\.1\.0\].*removed/);
});

test("a release (a new first dated section, [Unreleased] kept) passes", () => {
  const result = checkChangelog(BASE, RELEASE);
  assert.equal(result.ok, true, formatReport(result).join("\n"));
});

test("a release may update the link definitions at the end of the file", () => {
  assert.match(RELEASE, /\[0\.3\.0\]: https/);
  assert.equal(checkChangelog(BASE, RELEASE).ok, true);
});

test("a release with an empty [Unreleased] directly above the new section passes", () => {
  assert.match(RELEASE, /## \[Unreleased\]\n\n## \[0\.3\.0\]/);
  assert.equal(checkChangelog(BASE, RELEASE).ok, true);
});

test("a new dated section that is not the first fails", () => {
  const head = BASE.replace("## [0.1.0]", "## [0.1.5] — 2026-06-01\n\n- Backfill.\n\n## [0.1.0]");
  assert.match(fail(BASE, head), /\[0\.1\.5\].*first dated section/);
});

test("a head with no [Unreleased] fails", () => {
  const head = RELEASE.replace("## [Unreleased]\n\n", "");
  assert.match(fail(BASE, head), /no `## \[Unreleased\]` heading/);
});

test("[Unreleased] below a dated section fails", () => {
  const head = BASE.replace("## [Unreleased]\n\n### Fixed\n\n- An open entry.\n\n", "").replace(
    "## [0.1.0]",
    "## [Unreleased]\n\n## [0.1.0]",
  );
  assert.equal(checkChangelog(BASE, head).ok, false);
});

test("two dated sections swapped fail", () => {
  const two = "## [0.2.0] — 2026-12-24\n\n### Added\n\n- Feature two.\n\n";
  const head = BASE.replace(two, "").replace("## [0.1.0]", `${two}## [0.1.0]`);
  assert.match(fail(BASE, head), /order of the dated sections changed/);
});

test("a second [Unreleased] heading between dated sections fails", () => {
  const head = BASE.replace("## [0.1.0]", "## [Unreleased]\n\n- A hidden entry.\n\n## [0.1.0]");
  assert.match(fail(BASE, head), /\[Unreleased\]: appears twice/);
});

test("CRLF line ends do not fail an unchanged section", () => {
  assert.equal(checkChangelog(BASE, BASE.replace(/\n/g, "\r\n")).ok, true);
  assert.equal(checkChangelog(BASE.replace(/\n/g, "\r\n"), BASE).ok, true);
});

test("a missing final newline does not fail an unchanged last section", () => {
  assert.equal(checkChangelog(BASE, BASE.trimEnd()).ok, true);
});

test("an added blank line between sections does not fail", () => {
  assert.equal(checkChangelog(BASE, BASE.replace("- First release.\n", "- First release.\n\n\n").trimEnd()).ok, true);
});

test("the report cuts each line to 160 characters and lists at most 10 lines", () => {
  const added = Array.from({ length: 15 }, (_, i) => `- Entry ${i} ${"x".repeat(300)}`).join("\n");
  const report = formatReport(checkChangelog(BASE, BASE.replace("- Feature two.\n", `- Feature two.\n${added}\n`)));
  const diffLines = report.filter((line) => /^ {4}[+-] /.test(line));
  assert.equal(diffLines.length, 10);
  for (const line of report) assert.ok(line.length <= 160, `too long: ${line.length}`);
  assert.ok(report.some((line) => /5 more lines/.test(line)), report.join("\n"));
});

test("the real CHANGELOG.md passes against itself and every dated heading parses", () => {
  const text = readFileSync(new URL("../CHANGELOG.md", import.meta.url), "utf8");
  const result = checkChangelog(text, text);
  assert.equal(result.ok, true);
  const headings = text.split("\n").filter((line) => line.startsWith("## [")).length;
  assert.equal(parseChangelog(text).sections.length, headings - 1);
  assert.equal(result.sections, headings - 1);
});

test("CLI: compares the base ref with the working tree; a bad ref exits 2", () => {
  const dir = mkdtempSync(join(tmpdir(), "check-changelog-"));
  try {
    const git = (...args) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], {
        cwd: dir,
        stdio: "pipe",
      });
    const cli = (...args) => spawnSync(process.execPath, [script, ...args], { cwd: dir, encoding: "utf8" });
    git("init", "-q");
    writeFileSync(join(dir, "CHANGELOG.md"), BASE);
    git("add", "CHANGELOG.md");
    git("commit", "-q", "-m", "one");
    writeFileSync(join(dir, "CHANGELOG.md"), RELEASE);
    git("commit", "-q", "-am", "two");

    const pass = cli("--base", "HEAD~1");
    assert.equal(pass.status, 0, pass.stderr);
    assert.equal(pass.stdout.trim().split("\n").length, 1);

    writeFileSync(join(dir, "CHANGELOG.md"), RELEASE.replace("- Feature two.\n", "- Feature two.\n- Moved here.\n"));
    const bad = cli("--base", "HEAD");
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /\[0\.2\.0\]/);
    assert.match(bad.stderr, /\+ - Moved here\./);

    const missing = cli("--base", "origin/no-such-branch");
    assert.equal(missing.status, 2);
    assert.match(missing.stderr, /origin\/no-such-branch/);
    assert.doesNotMatch(missing.stderr, /fatal:/);

    assert.equal(cli().status, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
