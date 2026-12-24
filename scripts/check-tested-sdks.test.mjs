// Tests for scripts/check-tested-sdks.mjs (node --test). Fixture strings
// only, never the real tree's lockfile, except the CLI tests, which copy the
// script into a temp tree with fixture files.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkTestedSdks, lockedVersions } from "./check-tested-sdks.mjs";

const lockfile = ({ anthropic = "0.137.0", openai = "7.80.0", cliOpenai = openai } = {}) => `lockfileVersion: '9.0'

importers:

  .:
    devDependencies:
      typescript:
        specifier: ^5.6.3
        version: 5.9.3

  packages/cli:
    dependencies:
      openai:
        specifier: '>=4.70.0'
        version: ${cliOpenai}(undici@7.30.5)(zod@4.6.7)

  packages/core-ts:
    dependencies:
      undici:
        specifier: 7.30.5
        version: 7.30.5
    devDependencies:
      '@anthropic-ai/sdk':
        specifier: ^0.137.0
        version: ${anthropic}(zod@4.6.7)
      openai:
        specifier: ^7.80.0
        version: ${openai}(undici@7.30.5)(zod@4.6.7)
      typescript:
        specifier: ^5.6.3
        version: 5.9.3

  packages/mcp-server:
    dependencies:
      zod:
        specifier: ^4.6.6
        version: 4.6.7

packages:

  openai@7.80.0:
    resolution: {integrity: sha512-x}
`;

const PEERS = { "@anthropic-ai/sdk": ">=0.32.0", openai: ">=4.70.0" };
const manifest = (testedSdks = { "@anthropic-ai/sdk": "0.137.0", openai: "7.80.0" }) => ({
  name: "@tidegap/cli",
  peerDependencies: PEERS,
  ...(testedSdks ? { tidegap: { testedSdks } } : {}),
});

test("reads every importer, without the peer suffix", () => {
  assert.deepEqual(lockedVersions(lockfile()), {
    ".": { typescript: "5.9.3" },
    "packages/cli": { openai: "7.80.0" },
    "packages/core-ts": { undici: "7.30.5", "@anthropic-ai/sdk": "0.137.0", openai: "7.80.0", typescript: "5.9.3" },
    "packages/mcp-server": { zod: "4.6.7" },
  });
});

test("Windows line ends and double-quoted keys parse the same", () => {
  const text = lockfile().replace("'@anthropic-ai/sdk':", '"@anthropic-ai/sdk":').replace(/\n/g, "\r\n");
  assert.deepEqual(lockedVersions(text), lockedVersions(lockfile()));
  assert.deepEqual(checkTestedSdks(manifest(), text), []);
});

test("an SDK under dependencies counts; an importer without it fails", () => {
  const moved = lockfile().replace("    devDependencies:\n      '@anthropic-ai/sdk'", "    optionalDependencies:\n      '@anthropic-ai/sdk'");
  assert.equal(lockedVersions(moved)["packages/core-ts"]["@anthropic-ai/sdk"], "0.137.0");
  const none = lockfile().replace(/( {2}packages\/core-ts:\n(?: {4,}.*\n)*?) {4}devDependencies:\n(?: {6,}.*\n)+/, "$1");
  assert.deepEqual(checkTestedSdks(manifest(), none), [
    "@anthropic-ai/sdk: not a dependency of packages/core-ts in pnpm-lock.yaml",
    "openai: not a dependency of packages/core-ts in pnpm-lock.yaml",
  ]);
});

test("a lockfile this parser cannot read fails, never passes", () => {
  assert.deepEqual(checkTestedSdks(manifest(), ""), ["pnpm-lock.yaml: not lockfileVersion 9.x, the layout this check reads"]);
  assert.match(checkTestedSdks(manifest(), lockfile().replace("'9.0'", "'6.0'"))[0], /not lockfileVersion 9\.x/);
  assert.equal(checkTestedSdks(manifest(), "lockfileVersion: '9.0'\n").length, 2);
});

test("equal record and lockfile: no problems", () => {
  assert.deepEqual(checkTestedSdks(manifest(), lockfile()), []);
});

test("a lockfile bump without the field: names the package", () => {
  const problems = checkTestedSdks(manifest(), lockfile({ openai: "7.81.0" }));
  assert.equal(problems.length, 1);
  assert.match(problems[0], /^openai: recorded 7\.80\.0, pnpm-lock\.yaml resolves 7\.81\.0$/);
});

test("a missing field fails", () => {
  assert.deepEqual(checkTestedSdks(manifest(null), lockfile()), ["packages/cli/package.json: no tidegap.testedSdks field"]);
});

test("a missing or extra entry fails", () => {
  const problems = checkTestedSdks(manifest({ openai: "7.80.0", zod: "4.6.7" }), lockfile());
  assert.deepEqual(problems, [
    "@anthropic-ai/sdk: recorded (missing), pnpm-lock.yaml resolves 0.137.0",
    "zod: recorded but not a peer dependency of the CLI",
  ]);
});

test("a peer SDK that core-ts does not test against fails", () => {
  const m = { ...manifest(), peerDependencies: { ...PEERS, "@google/genai": ">=1.0.0" } };
  assert.deepEqual(checkTestedSdks(m, lockfile()), ["@google/genai: not a dependency of packages/core-ts in pnpm-lock.yaml"]);
});

test("the CLI's own copy of an SDK at another version fails, naming the importer", () => {
  assert.deepEqual(checkTestedSdks(manifest(), lockfile({ cliOpenai: "7.65.0" })), [
    "openai: pnpm-lock.yaml resolves 7.65.0 for packages/cli, 7.80.0 for packages/core-ts; set the packages/cli line to 7.80.0, then run pnpm install --lockfile-only --fix-lockfile",
  ]);
});

test("a record outside the CLI's peer range fails; a range shape the check cannot read fails", () => {
  const m = (openai) => ({ ...manifest(), peerDependencies: { ...PEERS, openai } });
  assert.deepEqual(checkTestedSdks(m(">=7.80.0"), lockfile()), []);
  assert.deepEqual(checkTestedSdks(m(">=7.81.0"), lockfile()), ["openai: recorded 7.80.0 is outside the CLI's peer range >=7.81.0"]);
  assert.deepEqual(checkTestedSdks(m(">=8.0.0"), lockfile()), ["openai: recorded 7.80.0 is outside the CLI's peer range >=8.0.0"]);
  assert.deepEqual(checkTestedSdks(m("^7.0.0"), lockfile()), ["openai: peer range ^7.0.0 is not a >=x.y.z range this check reads"]);
});

// The script resolves the repo from its own path, so a copy in a temp tree
// checks that tree.
function runInTree(cliManifest, lockText) {
  const root = mkdtempSync(join(tmpdir(), "tidegap-sdks-"));
  try {
    mkdirSync(join(root, "scripts"));
    mkdirSync(join(root, "packages/cli"), { recursive: true });
    cpSync(fileURLToPath(new URL("./check-tested-sdks.mjs", import.meta.url)), join(root, "scripts/check-tested-sdks.mjs"));
    writeFileSync(join(root, "packages/cli/package.json"), JSON.stringify(cliManifest));
    writeFileSync(join(root, "pnpm-lock.yaml"), lockText);
    return spawnSync(process.execPath, [join(root, "scripts/check-tested-sdks.mjs")], { encoding: "utf8" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("CLI: equal exits 0", () => {
  const r = runInTree(manifest(), lockfile());
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /@anthropic-ai\/sdk@0\.137\.0, openai@7\.80\.0 match/);
});

test("CLI: a lockfile bump exits 1 naming the package", () => {
  const r = runInTree(manifest(), lockfile({ anthropic: "0.138.0" }));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /@anthropic-ai\/sdk: recorded 0\.137\.0, pnpm-lock\.yaml resolves 0\.138\.0/);
  assert.doesNotMatch(r.stderr, /openai/);
});

test("CLI: a missing field exits 1", () => {
  const r = runInTree(manifest(null), lockfile());
  assert.equal(r.status, 1);
  assert.match(r.stderr, /no tidegap\.testedSdks field/);
});
