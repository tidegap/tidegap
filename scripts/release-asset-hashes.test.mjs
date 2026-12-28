// Tests for scripts/release-asset-hashes.mjs (node --test). Fixture archives
// (a few bytes each, not real zips) in a temp folder; never the real tree's
// manifest.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { assetNames, checkAssets, hashAssets, withAssets } from "./release-asset-hashes.mjs";

const SCRIPT = fileURLToPath(new URL("./release-asset-hashes.mjs", import.meta.url));
const VERSION = "9.9.9";
const sha = (text) => createHash("sha256").update(text).digest("hex");
const manifest = () => ({ name: "@tidegap/cli", version: VERSION, tidegap: { testedSdks: { openai: "7.80.0" } }, dependencies: {} });

/** A temp folder with one fixture archive per release asset; its content is its name. */
function withArchives(fn) {
  const dir = mkdtempSync(join(tmpdir(), "tidegap-assets-"));
  try {
    for (const name of assetNames(VERSION)) writeFileSync(join(dir, name), name);
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("assetNames: the app zip and the Chrome and Firefox zips of the version", () => {
  assert.deepEqual(assetNames(VERSION), ["Tidegap-macos.zip", "tidegap-extension-chrome-9.9.9.zip", "tidegap-extension-firefox-9.9.9.zip"]);
});

test("hashAssets: the SHA-256 of each archive, no problems", () => {
  withArchives((dir) => {
    const { assets, problems } = hashAssets(dir, VERSION);
    assert.deepEqual(problems, []);
    assert.deepEqual(assets, Object.fromEntries(assetNames(VERSION).map((n) => [n, { sha256: sha(n) }])));
  });
});

test("hashAssets: a missing zip is a problem", () => {
  withArchives((dir) => {
    unlinkSync(join(dir, "Tidegap-macos.zip"));
    const { assets, problems } = hashAssets(dir, VERSION);
    assert.deepEqual(problems, [`Tidegap-macos.zip: missing in ${dir}`]);
    assert.equal("Tidegap-macos.zip" in assets, false);
  });
});

test("hashAssets: an empty zip is a problem", () => {
  withArchives((dir) => {
    writeFileSync(join(dir, "Tidegap-macos.zip"), "");
    assert.deepEqual(hashAssets(dir, VERSION).problems, [`Tidegap-macos.zip: empty in ${dir}`]);
  });
});

test("hashAssets: a zip of another version is a problem", () => {
  withArchives((dir) => {
    writeFileSync(join(dir, "tidegap-extension-chrome-9.9.8.zip"), "old");
    assert.match(hashAssets(dir, VERSION).problems.join("\n"), /tidegap-extension-chrome-9\.9\.8\.zip: not a release archive of 9\.9\.9/);
  });
});

test("withAssets: sets tidegap.assets, keeps testedSdks and the key order", () => {
  const out = withAssets(manifest(), { a: { sha256: "x" } });
  assert.deepEqual(out.tidegap, { testedSdks: { openai: "7.80.0" }, assets: { a: { sha256: "x" } } });
  assert.deepEqual(Object.keys(out), Object.keys(manifest()));
});

test("checkAssets: equal hashes pass", () => {
  withArchives((dir) => {
    assert.deepEqual(checkAssets(withAssets(manifest(), hashAssets(dir, VERSION).assets), dir), []);
  });
});

test("checkAssets: a wrong hash fails naming the archive", () => {
  withArchives((dir) => {
    const recorded = withAssets(manifest(), hashAssets(dir, VERSION).assets);
    writeFileSync(join(dir, "tidegap-extension-firefox-9.9.9.zip"), "rebuilt");
    assert.deepEqual(checkAssets(recorded, dir), [`tidegap-extension-firefox-9.9.9.zip: manifest records ${sha("tidegap-extension-firefox-9.9.9.zip")}, archive is ${sha("rebuilt")}`]);
  });
});

test("checkAssets: no tidegap.assets field fails", () => {
  withArchives((dir) => {
    assert.deepEqual(checkAssets(manifest(), dir), ["manifest: no tidegap.assets field"]);
  });
});

test("checkAssets: a recorded archive that is not of the version fails", () => {
  withArchives((dir) => {
    const recorded = withAssets(manifest(), { ...hashAssets(dir, VERSION).assets, "Tidegap-old.zip": { sha256: "x" } });
    assert.deepEqual(checkAssets(recorded, dir), ["Tidegap-old.zip: recorded but not a release archive of 9.9.9"]);
  });
});

const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" });

test("CLI: write sets the field, then check passes", () => {
  withArchives((dir) => {
    const path = join(dir, "package.json");
    writeFileSync(path, `${JSON.stringify(manifest(), null, 2)}\n`);
    const w = run("write", dir, path);
    assert.equal(w.status, 0, w.stderr);
    assert.match(w.stdout, new RegExp(`^${sha("Tidegap-macos.zip")}  Tidegap-macos\\.zip$`, "m"));
    const written = JSON.parse(readFileSync(path, "utf8"));
    assert.equal(written.tidegap.assets["Tidegap-macos.zip"].sha256, sha("Tidegap-macos.zip"));
    assert.deepEqual(written.tidegap.testedSdks, { openai: "7.80.0" });
    const c = run("check", dir, path);
    assert.equal(c.status, 0, c.stderr);
  });
});

test("CLI: write twice gives the same bytes (2-space indent, final newline)", () => {
  withArchives((dir) => {
    const path = join(dir, "package.json");
    writeFileSync(path, `${JSON.stringify(manifest(), null, 2)}\n`);
    assert.equal(run("write", dir, path).status, 0);
    const once = readFileSync(path, "utf8");
    assert.equal(run("write", dir, path).status, 0);
    assert.equal(readFileSync(path, "utf8"), once);
    assert.equal(once, `${JSON.stringify(withAssets(manifest(), hashAssets(dir, VERSION).assets), null, 2)}\n`);
  });
});

test("CLI: write with a missing zip exits 1 and leaves the manifest", () => {
  withArchives((dir) => {
    const path = join(dir, "package.json");
    const before = `${JSON.stringify(manifest(), null, 2)}\n`;
    writeFileSync(path, before);
    unlinkSync(join(dir, "tidegap-extension-chrome-9.9.9.zip"));
    const r = run("write", dir, path);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /tidegap-extension-chrome-9\.9\.9\.zip: missing in/);
    assert.equal(readFileSync(path, "utf8"), before);
  });
});

test("CLI: check with a changed archive exits 1", () => {
  withArchives((dir) => {
    const path = join(dir, "package.json");
    writeFileSync(path, JSON.stringify(withAssets(manifest(), hashAssets(dir, VERSION).assets)));
    writeFileSync(join(dir, "Tidegap-macos.zip"), "other build");
    const r = run("check", dir, path);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Tidegap-macos\.zip: manifest records [0-9a-f]{64}, archive is [0-9a-f]{64}/);
  });
});

test("CLI: a bad command exits 2", () => {
  assert.equal(run("check", "dir-only").status, 2);
});
