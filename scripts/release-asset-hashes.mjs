#!/usr/bin/env node
/**
 * Release archive hashes, run by the release workflow's `verify` and
 * `github-release` jobs.
 *
 * The release attaches the Mac app and the browser extension archives to the
 * GitHub Release. The CLI package carries their SHA-256 under
 * `tidegap.assets` in its `package.json`, so the hashes ride under the npm
 * provenance attestation and `tidegap update` can check a download against
 * them. The committed `package.json` has no `assets` field: `write` adds it in
 * the workflow, after the build and before `pnpm pack`, so only the packed
 * tarball holds it.
 *
 *   node scripts/release-asset-hashes.mjs write <dir> [<manifest>]
 *   node scripts/release-asset-hashes.mjs check <dir> <manifest>
 *
 * `<dir>` holds exactly the archives `assetNames(version)` lists, `version`
 * being the manifest's (lockstep) version. `<manifest>` defaults to
 * `packages/cli/package.json` of this repo. `write` sets the field; `check`
 * compares a manifest (for example one read out of the packed tarball) with
 * the archives. Both print `<sha256>  <name>` per archive and exit 1, naming
 * each problem, on a missing, empty, extra or changed archive.
 * Dependency-free (Node built-ins only). Tests: `scripts/release-asset-hashes.test.mjs`.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const CLI_MANIFEST = "packages/cli/package.json";
export const MACOS_APP = "Tidegap-macos.zip";

/** The archive names of one release; the extension names follow `apps/extension/scripts/build.mjs` (`zipName`). */
export function assetNames(version) {
  return [MACOS_APP, `tidegap-extension-chrome-${version}.zip`, `tidegap-extension-firefox-${version}.zip`];
}

export function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/**
 * Hashes the archives in `dir` as `{ name: { sha256 } }`, in `assetNames`
 * order. `problems` names each missing or empty archive and each `.zip` not listed.
 */
export function hashAssets(dir, version) {
  const expected = assetNames(version);
  const present = readdirSync(dir).filter((name) => name.endsWith(".zip"));
  const problems = [
    ...expected.filter((name) => !present.includes(name)).map((name) => `${name}: missing in ${dir}`),
    ...expected.filter((name) => present.includes(name) && statSync(join(dir, name)).size === 0).map((name) => `${name}: empty in ${dir}`),
    ...present.filter((name) => !expected.includes(name)).map((name) => `${name}: not a release archive of ${version} (expected ${expected.join(", ")})`),
  ];
  const assets = {};
  for (const name of expected.filter((n) => present.includes(n))) assets[name] = { sha256: sha256File(join(dir, name)) };
  return { assets, problems };
}

/** A copy of `manifest` with `tidegap.assets` set; every other field and its order stay. */
export function withAssets(manifest, assets) {
  return { ...manifest, tidegap: { ...manifest.tidegap, assets } };
}

/** Compares `manifest.tidegap.assets` with the archives in `dir`. Returns problems; empty when they agree. */
export function checkAssets(manifest, dir) {
  const { assets, problems } = hashAssets(dir, manifest.version);
  const recorded = manifest.tidegap?.assets;
  if (!recorded || typeof recorded !== "object") return [...problems, "manifest: no tidegap.assets field"];
  for (const [name, { sha256 }] of Object.entries(assets)) {
    const have = recorded[name]?.sha256;
    if (have !== sha256) problems.push(`${name}: manifest records ${have ?? "(missing)"}, archive is ${sha256}`);
  }
  for (const name of Object.keys(recorded).filter((n) => !assetNames(manifest.version).includes(n))) {
    problems.push(`${name}: recorded but not a release archive of ${manifest.version}`);
  }
  return problems;
}

function main([command, dir, manifestPath]) {
  const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
  if (!["write", "check"].includes(command) || !dir || (command === "check" && !manifestPath)) {
    console.error("usage: release-asset-hashes.mjs write <dir> [<manifest>] | check <dir> <manifest>");
    return 2;
  }
  const path = manifestPath ? resolve(manifestPath) : join(repo, CLI_MANIFEST);
  const manifest = JSON.parse(readFileSync(path, "utf8"));
  const hashed = hashAssets(dir, manifest.version);
  const { assets } = hashed;
  const problems = command === "check" ? checkAssets(manifest, dir) : hashed.problems;
  if (problems.length > 0) {
    console.error(`release-asset-hashes: ${command} failed for ${path}`);
    for (const problem of problems) console.error(`  ${problem}`);
    return 1;
  }
  if (command === "write") writeFileSync(path, `${JSON.stringify(withAssets(manifest, assets), null, 2)}\n`);
  for (const [name, { sha256 }] of Object.entries(assets)) console.log(`${sha256}  ${name}`);
  console.log(`release-asset-hashes: ${command === "write" ? "wrote" : "checked"} tidegap.assets in ${path}`);
  return 0;
}

// Node runs the main module from its real path, so compare real paths (a
// temp tree on macOS sits behind the /var -> /private/var link).
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
