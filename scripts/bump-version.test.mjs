// Tests for scripts/bump-version.mjs (node --test). Every test bumps a copy
// of the versioned files in a temp dir, never the repo itself.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PLACES, checkVersions } from "./check-versions.mjs";
import { hasEntry, main } from "./bump-version.mjs";
import { checkChangelog } from "./check-changelog.mjs";

const repo = fileURLToPath(new URL("..", import.meta.url));
const PATHS = [...new Set(PLACES.map((place) => place.path))];
const CURRENT = JSON.parse(readFileSync(join(repo, "packages/core-ts/package.json"), "utf8")).version;
const [major, minor, patch] = CURRENT.split(".").map(Number);
const NEXT = `${major}.${minor}.${patch + 1}`;
const DATE = "2026-12-31";
const UNRELEASED_BODY = /## \[Unreleased\]\n[\s\S]*?(?=\n## \[)/;
const setUnreleased = (body) => (text) => {
  assert.match(text, UNRELEASED_BODY, "CHANGELOG.md has no [Unreleased] section before a release");
  return text.replace(UNRELEASED_BODY, `## [Unreleased]\n${body}`);
};

/**
 * A temp copy of every versioned file (plus the two scripts, for the CLI tests).
 * The copy's [Unreleased] holds one entry, whatever the real tree holds today:
 * right after a release it is empty, and the bump refuses an empty one.
 */
function copyTree(t) {
  const root = mkdtempSync(join(tmpdir(), "tidegap-bump-version-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const p of [...PATHS, "scripts/check-versions.mjs", "scripts/bump-version.mjs"]) {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    cpSync(join(repo, p), join(root, p));
  }
  edit(root, "CHANGELOG.md", setUnreleased("\n### Fixed\n\n- A test entry.\n"));
  return root;
}
const read = (root, p) => readFileSync(join(root, p), "utf8");
const edit = (root, p, fn) => writeFileSync(join(root, p), fn(read(root, p)));
const snapshot = (root) => Object.fromEntries(PATHS.map((p) => [p, read(root, p)]));

/** Runs `main` on `root` and collects what it prints. */
function bump(root, ...args) {
  const out = [];
  const err = [];
  const code = main(args, { root, log: (line) => out.push(line), error: (line) => err.push(line) });
  return { code, stdout: out.join("\n"), stderr: err.join("\n") };
}

/** Lines of `after` that differ from `before` (files of equal line count). */
function changedLines(before, after) {
  const a = before.split("\n");
  const b = after.split("\n");
  assert.equal(b.length, a.length, "line count changed");
  return a.flatMap((line, i) => (line === b[i] ? [] : [{ from: line, to: b[i] }]));
}

test("a bump of a copy of the real tree changes only the version lines", (t) => {
  const root = copyTree(t);
  const before = snapshot(root);
  const r = bump(root, NEXT, "--date", DATE);
  assert.equal(r.code, 0, r.stderr);
  const after = snapshot(root);
  const esc = CURRENT.replaceAll(".", "\\.");
  for (const p of PATHS.filter((p) => p !== "CHANGELOG.md")) {
    const changed = changedLines(before[p], after[p]);
    const expected = p === "packages/mcp-server/server.json" ? 2 : 1;
    assert.equal(changed.length, expected, `${p}: ${JSON.stringify(changed)}`);
    for (const { from, to } of changed) {
      let want = from.replace(new RegExp(esc), NEXT);
      if (p === "README.md") want = want.replace(/· \d{4}-\d{2}-\d{2}/, `· ${DATE}`);
      assert.equal(to, want, p);
    }
  }
  assert.deepEqual(checkVersions(root).mismatches, []);
  assert.equal(checkVersions(root).expected, NEXT);
});

test("the CHANGELOG gets a dated heading under [Unreleased] and two compare links", (t) => {
  const root = copyTree(t);
  const before = read(root, "CHANGELOG.md");
  assert.equal(bump(root, NEXT, "--date", DATE).code, 0);
  const after = read(root, "CHANGELOG.md");
  const url = "https://github.com/tidegap/tidegap/compare";
  const want = before
    .replace("## [Unreleased]\n", `## [Unreleased]\n\n## [${NEXT}] — ${DATE}\n`)
    .replace(
      `[Unreleased]: ${url}/v${CURRENT}...HEAD\n`,
      `[Unreleased]: ${url}/v${NEXT}...HEAD\n[${NEXT}]: ${url}/v${CURRENT}...v${NEXT}\n`,
    );
  assert.notEqual(want, before);
  assert.equal(after, want);
  const result = checkChangelog(before, after);
  assert.ok(result.ok, JSON.stringify(result.problems));
});

test("a dependency range equal to the old version is kept (the 0.33.0 failure)", (t) => {
  const root = copyTree(t);
  edit(root, "packages/core-ts/package.json", (text) =>
    text.replace(
      '"peerDependencies": {\n',
      `"peerDependencies": {\n    "gte-sdk": ">=${CURRENT}",\n    "caret-sdk": "^${CURRENT}",\n    "exact-sdk": "${CURRENT}",\n`,
    ).replace('"version":', `"engines": { "tidegap": "${CURRENT}" },\n  "version":`),
  );
  edit(root, "packages/cli/package.json", (text) =>
    text.replace(/\n}\n$/, `,\n  "optionalDependencies": { "x": "${CURRENT}" }\n}\n`),
  );
  edit(root, "packages/core-py/pyproject.toml", (text) =>
    text.replace('"httpx>=0.27",', `"httpx>=0.27",\n    "tidegap-extra>=${CURRENT}",`),
  );
  edit(root, "apps/web/public/llms.txt", (text) => `${text}TIDEGAP_MIN_CLI = ${CURRENT}. Needs ${CURRENT} or newer.\n`);
  edit(root, "README.md", (text) => `${text}\nRequires tidegap >= ${CURRENT}.\n`);
  const r = bump(root, NEXT, "--date", DATE);
  assert.equal(r.code, 0, r.stderr);
  const core = read(root, "packages/core-ts/package.json");
  for (const kept of [`"gte-sdk": ">=${CURRENT}"`, `"caret-sdk": "^${CURRENT}"`, `"exact-sdk": "${CURRENT}"`, `"tidegap": "${CURRENT}"`]) {
    assert.ok(core.includes(kept), kept);
  }
  assert.equal(JSON.parse(core).version, NEXT);
  assert.ok(read(root, "packages/cli/package.json").includes(`"x": "${CURRENT}"`));
  assert.ok(read(root, "packages/core-py/pyproject.toml").includes(`"tidegap-extra>=${CURRENT}"`));
  assert.ok(read(root, "apps/web/public/llms.txt").includes(`TIDEGAP_MIN_CLI = ${CURRENT}. Needs ${CURRENT} or newer.`));
  assert.ok(read(root, "README.md").includes(`Requires tidegap >= ${CURRENT}.`));
});

test("a JSON file keeps tabs, CRLF line ends, key order and a missing final newline", (t) => {
  const root = copyTree(t);
  const p = "packages/openclaw-plugin/package.json";
  const odd = `{\r\n\t"name":"x",\r\n\t"dependencies": {"y": "${CURRENT}"},\r\n\t"version"  :  "${CURRENT}",\r\n\t"z": [1, {"version": "${CURRENT}"}]\r\n}`;
  writeFileSync(join(root, p), odd);
  assert.equal(bump(root, NEXT, "--date", DATE).code, 0);
  assert.equal(read(root, p), odd.replace(`"version"  :  "${CURRENT}"`, `"version"  :  "${NEXT}"`));
});

test("the marketplace bump changes the tidegap plugin entry only", (t) => {
  const root = copyTree(t);
  const p = ".claude-plugin/marketplace.json";
  edit(root, p, (text) =>
    text.replace('"plugins": [\n', `"plugins": [\n    { "name": "other", "version": "${CURRENT}" },\n`),
  );
  assert.equal(bump(root, NEXT, "--date", DATE).code, 0);
  const plugins = JSON.parse(read(root, p)).plugins;
  assert.equal(plugins.find((x) => x.name === "other").version, CURRENT);
  assert.equal(plugins.find((x) => x.name === "tidegap").version, NEXT);
});

test("--dry-run prints each place old -> new and writes nothing", (t) => {
  const root = copyTree(t);
  const before = snapshot(root);
  const r = bump(root, NEXT, "--dry-run", "--date", DATE);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(snapshot(root), before);
  for (const place of PLACES) assert.ok(r.stdout.includes(place.label), place.label);
  assert.ok(r.stdout.includes(`${CURRENT} → ${NEXT}`), r.stdout);
});

/** Asserts a guard: exit 1, one line naming `pattern`, and no file written. */
function assertGuard(root, args, pattern) {
  const before = snapshot(root);
  const r = bump(root, ...args);
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.stderr, pattern);
  assert.equal(r.stderr.split("\n").length, 1, r.stderr);
  assert.deepEqual(snapshot(root), before);
}

test("guard: a version that is not x.y.z", (t) => {
  const root = copyTree(t);
  for (const bad of ["1.2", `v${NEXT}`, `${NEXT}-rc.1`, "01.2.3", "a.b.c"]) assertGuard(root, [bad], /not x\.y\.z/);
});

test("guard: a version that is not greater than the current one", (t) => {
  const root = copyTree(t);
  assertGuard(root, [CURRENT], /not greater than/);
  if (minor > 0) assertGuard(root, [`${major}.${minor - 1}.${patch + 9}`], /not greater than/);
  assertGuard(root, ["0.0.1"], /not greater than/);
});

test("guard: a place that does not hold the current version", (t) => {
  const root = copyTree(t);
  edit(root, "apps/macos/Config/Base.xcconfig", (text) => text.replace(/^MARKETING_VERSION = .*$/m, "MARKETING_VERSION = 0.0.1"));
  assertGuard(root, [NEXT], /not in lockstep.*Base\.xcconfig/);
});

test("guard: a just-released tree (empty [Unreleased]) is refused and nothing is written", (t) => {
  const root = copyTree(t);
  edit(root, "CHANGELOG.md", setUnreleased("\n"));
  assertGuard(root, [NEXT], /^bump-version: \[Unreleased\] has no entry, so there is nothing to release; pass --allow-empty/);
});

test("--allow-empty bumps a just-released tree and check-versions passes on it", (t) => {
  const root = copyTree(t);
  edit(root, "CHANGELOG.md", setUnreleased("\n"));
  const r = bump(root, NEXT, "--allow-empty", "--date", DATE);
  assert.equal(r.code, 0, r.stderr);
  assert.match(read(root, "CHANGELOG.md"), new RegExp(`## \\[Unreleased\\]\\n\\n## \\[${NEXT.replaceAll(".", "\\.")}\\] — ${DATE}\\n`));
  assert.deepEqual(checkVersions(root).mismatches, []);
  assert.equal(checkVersions(root).expected, NEXT);
});

test("guard: subsection headings and a comment alone are an empty [Unreleased]", (t) => {
  const root = copyTree(t);
  edit(root, "CHANGELOG.md", setUnreleased("\n### Fixed\n\n<!-- next entries -->\n\n### Added\n\n"));
  assertGuard(root, [NEXT], /\[Unreleased\] has no entry/);
});

test("hasEntry: only blank lines, ### headings and comments are no entry", () => {
  // Visible text: "<!-" before the comment and "- y -->" after it.
  assert.equal(hasEntry("### Fixed\n\n<!-<!-- x -->- y -->\n"), true);
  assert.equal(hasEntry("### Fixed\n\n<!-- an unclosed comment\n- hidden entry\n"), false);
  assert.equal(hasEntry("<!-- note --> - an entry after a comment\n"), true);
  assert.equal(hasEntry("### Added\n<!--\n- an entry inside a comment\n-->\n\n"), false);
  assert.equal(hasEntry("<!-- a --><!-- b -->\n### Fixed\n  \n"), false);
  assert.equal(hasEntry("- a plain entry\n"), true);
});

test("a write that fails midway names the partial bump and how to undo it", (t) => {
  const root = copyTree(t);
  const last = join(root, "CHANGELOG.md");
  chmodSync(last, 0o444); // the last place written; the temp dir's removal still deletes it
  const r = bump(root, NEXT, "--date", DATE);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /^bump-version: writing CHANGELOG\.md failed \(EACCES\) after \d+ of \d+ files; undo the partial bump with git checkout -- \./);
});

test("guard: the CHANGELOG already has a section for the new version", (t) => {
  const root = copyTree(t);
  edit(root, "CHANGELOG.md", (text) => text.replace(/\n\[Unreleased\]: /, `\n## [${NEXT}] — 2020-01-01\n\n[Unreleased]: `));
  assertGuard(root, [NEXT], /already has a section/);
});

test("guard: a bad --date or an unknown option", (t) => {
  const root = copyTree(t);
  assertGuard(root, [NEXT, "--date", "2026-13-01"], /--date/);
  assertGuard(root, [NEXT, "--date"], /--date/);
  const before = snapshot(root);
  assert.equal(bump(root, NEXT, "--force").code, 2);
  assert.equal(bump(root).code, 2);
  assert.deepEqual(snapshot(root), before);
});

test("the CLI resolves the repo from its own path and exits 0 / 1", (t) => {
  const root = copyTree(t);
  const cli = join(root, "scripts/bump-version.mjs");
  const ok = spawnSync(process.execPath, [cli, NEXT, "--date", DATE], { encoding: "utf8" });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(read(root, "packages/core-ts/package.json")).version, NEXT);
  const check = spawnSync(process.execPath, [join(root, "scripts/check-versions.mjs")], { encoding: "utf8" });
  assert.equal(check.status, 0, check.stderr);
  const again = spawnSync(process.execPath, [cli, NEXT], { encoding: "utf8" });
  assert.equal(again.status, 1);
  assert.match(again.stderr, /^bump-version: /);
});
