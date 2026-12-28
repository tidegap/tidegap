/**
 * `tidegap update --extension` (updates plan U12, KTD11, KTD13) and the
 * archive download it shares with `--app`: fakes for fetch and exec, a temp
 * Tidegap home. No network, no program runs, no browser is touched.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { downloadTo, extensionAsset, MAX_ARCHIVE_BYTES, releaseUrl } from "../src/update/archive.js";
import { extensionDir, runExtensionUpdate } from "../src/update/extension.js";
import { UPDATE_RUN_FILE } from "../src/update/run-file.js";
import type { UpdateExec } from "../src/update/run.js";
import { words } from "../src/update/words.js";
import { fakeFetch, quietHost, storedZip, tempWorld, type Reply } from "./update-archive-helpers.js";

const V = "0.37.0";
const CHROME = extensionAsset("chrome", V);
const FIREFOX = extensionAsset("firefox", V);
const URL_CHROME = releaseUrl(V, CHROME)!;
const URL_FIREFOX = releaseUrl(V, FIREFOX)!;
const ZIP = storedZip(["manifest.json", "popup/", "popup/popup.js"]);

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

interface Opts {
  zip?: Buffer;
  recorded?: Record<string, Buffer>;
  table?: Record<string, Reply>;
  /** The version the fake unpack writes to manifest.json. */
  unpackedVersion?: string;
  /** Extra entries the fake unpack makes (a link out of the tree). */
  unpackExtra?: (dest: string) => void;
}

function world(o: Opts = {}) {
  const zip = o.zip ?? ZIP;
  const w = tempWorld("u-ext-", o.recorded ?? { [CHROME]: zip, [FIREFOX]: zip });
  roots.push(w.root);
  const f = fakeFetch(o.table ?? { [URL_CHROME]: { status: 200, body: zip }, [URL_FIREFOX]: { status: 200, body: zip } });
  const calls: [string, string[]][] = [];
  const exec: UpdateExec = async (cmd, args) => {
    calls.push([cmd, args]);
    if (cmd === "ditto" && args[0] === "-x") {
      const dest = args[3]!;
      mkdirSync(join(dest, "popup"), { recursive: true });
      writeFileSync(join(dest, "manifest.json"), JSON.stringify({ manifest_version: 3, version: o.unpackedVersion ?? V }));
      writeFileSync(join(dest, "popup", "popup.js"), "// new");
      o.unpackExtra?.(dest);
      return { status: 0, stdout: "", stderr: "" };
    }
    return { status: 1, stdout: "", stderr: `unexpected ${cmd}` };
  };
  const out: string[] = [];
  const err: string[] = [];
  const ctx = {
    running: V,
    platform: "darwin" as const,
    home: w.home,
    tidegapHome: w.tidegapHome,
    env: {},
    exec,
    fetchAsset: f.fetch,
    cliManifest: w.manifest,
    host: quietHost(w.tidegapHome, new Map()),
    now: () => new Date("2026-12-25T10:00:00Z"),
    out: (l: string) => out.push(l),
    err: (l: string) => err.push(l),
  };
  const chrome = extensionDir(w.tidegapHome, "chrome");
  /** An installed extension folder of `version` with a marker file. */
  const install = (dir: string, version: string, marker = "old") => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "manifest.json"), JSON.stringify({ version }));
    writeFileSync(join(dir, "marker"), marker);
  };
  const leftovers = () => readdirSync(w.tidegapHome).filter((n) => n.startsWith(".update-"));
  const run = () => JSON.parse(readFileSync(join(w.tidegapHome, UPDATE_RUN_FILE), "utf8")) as Record<string, unknown>;
  return { ...w, ctx, f, calls, out, err, chrome, install, leftovers, run };
}

const version = (dir: string) => (JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as { version: string }).version;

describe("tidegap update --extension", () => {
  it("scenario 7: the extension folder is replaced by a rename; the earlier files stay as the backup", async () => {
    const w = world();
    w.install(w.chrome, "0.36.1");
    w.install(`${w.chrome}.prev`, "0.36.0", "older");
    const ino = statSync(w.chrome).ino;
    expect(await runExtensionUpdate(w.ctx)).toBe(0);
    expect(version(w.chrome)).toBe(V);
    // The earlier folder itself moved to the backup: same inode, same marker.
    expect(statSync(`${w.chrome}.prev`).ino).toBe(ino);
    expect(readFileSync(join(`${w.chrome}.prev`, "marker"), "utf8")).toBe("old");
    expect(w.out).toEqual([words.extensionUpdated("Chrome", V, w.chrome)]);
    expect(w.out[0]).toContain("Reload");
    expect(w.leftovers()).toEqual([]);
    expect(w.run()).toMatchObject({ state: "done", target: V });
    expect(w.calls.map(([c]) => c)).toEqual(["ditto"]);
    expect(w.calls[0]![1].slice(0, 2)).toEqual(["-x", "-k"]);
  });

  it("with no folder yet: places the files and says to load them unpacked once", async () => {
    const w = world();
    expect(await runExtensionUpdate(w.ctx)).toBe(0);
    expect(version(w.chrome)).toBe(V);
    expect(existsSync(`${w.chrome}.prev`)).toBe(false);
    expect(w.out).toEqual([words.extensionPlaced(V, w.chrome)]);
    expect(w.f.urls).toEqual([URL_CHROME]);
  });

  it("no folder but the backup a stopped update left: the files go in, the backup stays, and the sentence is the update's", async () => {
    const w = world();
    w.install(`${w.chrome}.prev`, "0.36.1");
    expect(await runExtensionUpdate(w.ctx)).toBe(0);
    expect(version(w.chrome)).toBe(V);
    expect(version(`${w.chrome}.prev`)).toBe("0.36.1");
    expect(w.out).toEqual([words.extensionUpdated("Chrome", V, w.chrome)]);
  });

  it("updates the Firefox folder too when it exists", async () => {
    const w = world();
    w.install(w.chrome, "0.36.1");
    w.install(extensionDir(w.tidegapHome, "firefox"), "0.36.1");
    expect(await runExtensionUpdate(w.ctx)).toBe(0);
    expect(version(extensionDir(w.tidegapHome, "firefox"))).toBe(V);
    expect(w.f.urls).toEqual([URL_CHROME, URL_FIREFOX]);
  });

  it.each([
    ["this CLI's version", V, "the CLI is 0.37.0. Nothing to install."],
    ["newer than this CLI", "0.38.0", "the CLI is 0.37.0, an older version. Nothing to install."],
  ])("every folder is %s: nothing is fetched or renamed, and the backup stays", async (_name, installed, end) => {
    const w = world();
    const firefox = extensionDir(w.tidegapHome, "firefox");
    w.install(w.chrome, installed);
    w.install(`${w.chrome}.prev`, "0.36.1", "older");
    w.install(firefox, installed);
    const inodes = () => [w.chrome, `${w.chrome}.prev`, firefox].map((p) => statSync(p).ino);
    const before = inodes();
    expect(await runExtensionUpdate(w.ctx)).toBe(0);
    const line = (browser: string, dir: string) => `${browser} extension files ${installed} are installed at ${dir}; ${end} If the Tidegap popup says "Newer files are ready", press Reload.`;
    expect(w.out).toEqual([`${line("Chrome", w.chrome)} ${line("Firefox", firefox)}`]);
    expect(w.f.urls).toEqual([]);
    expect(w.calls).toEqual([]);
    expect(inodes()).toEqual(before);
    expect(version(`${w.chrome}.prev`)).toBe("0.36.1");
    expect(existsSync(join(w.tidegapHome, UPDATE_RUN_FILE))).toBe(false);
  });

  it("Chrome current and Firefox older: only Firefox is fetched and replaced", async () => {
    const w = world();
    const firefox = extensionDir(w.tidegapHome, "firefox");
    w.install(w.chrome, V);
    w.install(`${w.chrome}.prev`, "0.36.1", "older");
    w.install(firefox, "0.36.1");
    const ino = statSync(w.chrome).ino;
    expect(await runExtensionUpdate(w.ctx)).toBe(0);
    expect(w.f.urls).toEqual([URL_FIREFOX]);
    expect(statSync(w.chrome).ino).toBe(ino);
    expect(version(`${w.chrome}.prev`)).toBe("0.36.1");
    expect([version(firefox), version(`${firefox}.prev`)]).toEqual([V, "0.36.1"]);
    expect(w.out).toEqual([`${words.extensionCurrent("Chrome", V, w.chrome, V)} ${words.extensionUpdated("Firefox", V, firefox)}`]);
  });

  it.each([
    ["no manifest", undefined],
    ["a manifest that is not JSON", "{"],
    ["a manifest with an empty version", '{"version":""}'],
  ])("a folder with %s: the update goes on", async (_name, manifest) => {
    const w = world();
    mkdirSync(w.chrome, { recursive: true });
    if (manifest !== undefined) writeFileSync(join(w.chrome, "manifest.json"), manifest);
    expect(await runExtensionUpdate(w.ctx)).toBe(0);
    expect(version(w.chrome)).toBe(V);
    expect(w.f.urls).toEqual([URL_CHROME]);
  });

  it("scenario 1: a hash mismatch replaces nothing and unpacks nothing", async () => {
    const w = world({ table: { [URL_CHROME]: { status: 200, body: storedZip(["manifest.json", "evil.js"]) } } });
    w.install(w.chrome, "0.36.1");
    expect(await runExtensionUpdate(w.ctx)).toBe(1);
    expect(w.err).toEqual([words.hashMismatch("Chrome extension")]);
    expect(version(w.chrome)).toBe("0.36.1");
    expect(existsSync(`${w.chrome}.prev`)).toBe(false);
    expect(w.calls).toEqual([]);
    expect(w.leftovers()).toEqual([]);
    expect(w.run()).toMatchObject({ state: "failed" });
  });

  it("scenario 2: an archive not attached yet (404) says so and replaces nothing", async () => {
    const w = world({ table: {} });
    w.install(w.chrome, "0.36.1");
    expect(await runExtensionUpdate(w.ctx)).toBe(1);
    expect(w.err).toEqual([words.notAttached("Chrome extension", V)]);
    expect(w.err[0]).toContain("not attached to the GitHub release yet");
    expect(version(w.chrome)).toBe("0.36.1");
    expect(w.leftovers()).toEqual([]);
  });

  it("a CLI with no tidegap.assets says so before any download", async () => {
    const w = world({ recorded: {} });
    w.install(w.chrome, "0.36.1");
    expect(await runExtensionUpdate(w.ctx)).toBe(1);
    expect(w.err).toEqual([words.noHashes(V)]);
    expect(w.f.urls).toEqual([]);
    expect(version(w.chrome)).toBe("0.36.1");
  });

  it("an entry outside the folder replaces nothing and unpacks nothing", async () => {
    const zip = storedZip(["manifest.json", "../escape.js"]);
    const w = world({ zip, table: { [URL_CHROME]: { status: 200, body: zip } } });
    w.install(w.chrome, "0.36.1");
    expect(await runExtensionUpdate(w.ctx)).toBe(1);
    expect(w.err[0]).toBe(words.archiveBad("Chrome extension", 'an entry outside its folder: "../escape.js"'));
    expect(w.calls).toEqual([]);
    expect(version(w.chrome)).toBe("0.36.1");
  });

  it("a link in the unpacked tree that points out of it replaces nothing", async () => {
    const w = world({ unpackExtra: (dest) => symlinkSync("../../../outside", join(dest, "popup", "link")) });
    w.install(w.chrome, "0.36.1");
    expect(await runExtensionUpdate(w.ctx)).toBe(1);
    expect(w.err[0]).toContain("a link that points out of the archive");
    expect(version(w.chrome)).toBe("0.36.1");
    expect(w.leftovers()).toEqual([]);
  });

  it("a wrong version in the archive replaces nothing", async () => {
    const w = world({ unpackedVersion: "0.36.9" });
    w.install(w.chrome, "0.36.1");
    expect(await runExtensionUpdate(w.ctx)).toBe(1);
    expect(w.err).toEqual([words.wrongVersion("Chrome extension", "0.36.9", V)]);
    expect(version(w.chrome)).toBe("0.36.1");
    expect(existsSync(`${w.chrome}.prev`)).toBe(false);
  });

  it("a redirect to http: is refused, and nothing is replaced", async () => {
    const w = world({ table: { [URL_CHROME]: { status: 302, headers: { location: "http://objects.example/x.zip" } } } });
    w.install(w.chrome, "0.36.1");
    expect(await runExtensionUpdate(w.ctx)).toBe(1);
    expect(w.err[0]).toBe(words.downloadFailed("Chrome extension", "a redirect to http: that is not plain https"));
    expect(w.f.urls).toEqual([URL_CHROME]);
    expect(version(w.chrome)).toBe("0.36.1");
  });

  it("an archive over the size cap is refused and the temp folder is removed", async () => {
    const w = world({ table: { [URL_CHROME]: { status: 200, body: ZIP, headers: { "content-length": String(MAX_ARCHIVE_BYTES + 1) } } } });
    w.install(w.chrome, "0.36.1");
    expect(await runExtensionUpdate(w.ctx)).toBe(1);
    expect(w.err[0]).toBe(words.downloadFailed("Chrome extension", `${MAX_ARCHIVE_BYTES + 1} bytes`));
    expect(w.leftovers()).toEqual([]);
    expect(version(w.chrome)).toBe("0.36.1");
  });
});

describe("the archive download", () => {
  const dest = (w: { root: string }, name: string) => join(w.root, name);

  it("asks with no headers and manual redirects, and follows an https redirect", async () => {
    const w = world();
    const f = fakeFetch({ "https://a.example/x": { status: 302, headers: { location: "https://b.example/y" } }, "https://b.example/y": { status: 200, body: ZIP } });
    expect(await downloadTo(f.fetch, "https://a.example/x", dest(w, "a.zip"))).toEqual({ ok: true, bytes: ZIP.length });
    expect(f.urls).toEqual(["https://a.example/x", "https://b.example/y"]);
    expect(Object.keys(f.inits[0] as object).sort()).toEqual(["method", "redirect", "signal"]);
    expect((statSync(dest(w, "a.zip")).mode & 0o777).toString(8)).toBe("600");
  });

  it("refuses a redirect past the hop limit, and one with a user name", async () => {
    const w = world();
    const loop = fakeFetch({ "https://a.example/x": { status: 302, headers: { location: "https://a.example/x" } } });
    expect(await downloadTo(loop.fetch, "https://a.example/x", dest(w, "b.zip"), { maxRedirects: 3 })).toEqual({ ok: false, reason: "redirect", detail: "more than 3 redirects" });
    expect(loop.urls).toHaveLength(4);
    const cred = fakeFetch({ "https://a.example/x": { status: 302, headers: { location: "https://u:p@b.example/y" } } });
    expect(await downloadTo(cred.fetch, "https://a.example/x", dest(w, "c.zip"))).toMatchObject({ ok: false, reason: "redirect" });
    expect(cred.urls).toHaveLength(1);
  });

  it("stops a body that grows over the cap, and calls a body shorter than its length a short read", async () => {
    const w = world();
    const big = fakeFetch({ "https://a.example/x": { status: 200, body: Buffer.alloc(100) } });
    expect(await downloadTo(big.fetch, "https://a.example/x", dest(w, "d.zip"), { maxBytes: 50 })).toMatchObject({ ok: false, reason: "too_large" });
    const short = fakeFetch({ "https://a.example/x": { status: 200, body: Buffer.alloc(10), headers: { "content-length": "20" } } });
    expect(await downloadTo(short.fetch, "https://a.example/x", dest(w, "e.zip"))).toEqual({ ok: false, reason: "short", detail: "10 of 20 bytes" });
  });

  it("ends a download that never answers at its time limit", async () => {
    const w = world();
    const stalled = (_url: string, init: { signal: AbortSignal }) =>
      new Promise<never>((_, fail) => init.signal.addEventListener("abort", () => fail(new Error("aborted"))));
    expect(await downloadTo(stalled, "https://a.example/x", dest(w, "f.zip"), { timeoutMs: 20 })).toEqual({ ok: false, reason: "timeout", detail: "no answer in time" });
  });

  it("builds the URL only from a release version and the asset name", () => {
    expect(releaseUrl("0.37.0", "Tidegap-macos.zip")).toBe("https://github.com/tidegap/tidegap/releases/download/v0.37.0/Tidegap-macos.zip");
    for (const v of ["", "0.37", "../0.37.0", "0.37.0/../../x", "0.37.0 "]) expect(releaseUrl(v, "a.zip")).toBeUndefined();
  });
});
