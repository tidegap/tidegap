process.env.TZ = "UTC";
// The popup's version line, update sentence and Reload (updates plan, U9):
// version.js directly, then popup.js against the fake tidegap ui with a fake
// extension API and a fetch that serves the manifest on disk.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { installFakeDom } from "./fake-dom.js";
import { startFakeServer, task } from "./fake-server.js";
import { isNewer, MANUAL_RELOAD, RELOAD_HINT, reloadOffer, updateLine, versionText } from "../src/popup/version.js";

const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((ok) => setTimeout(ok, 25));
};

const NEWER = { state: "newer", running: "0.34.2", installed: "0.34.2", latest: "0.35.0", checked_at: "2026-12-24T10:00:00.000Z", restart_needed: false, command: "tidegap update" };
const UNKNOWN = { state: "unknown", running: "0.34.2", installed: "0.34.2", restart_needed: false, command: "tidegap update" };
const OFF = { state: "off", running: "0.34.2", installed: "0.34.2", restart_needed: false };

describe("version.js", () => {
  it("isNewer compares numbers, not strings; junk reads false", () => {
    assert.equal(isNewer("0.10.0", "0.9.0"), true);
    assert.equal(isNewer("0.35.0", "0.35.0"), false);
    assert.equal(isNewer("0.34.2", "0.35.0"), false);
    assert.equal(isNewer("1.0", "0.99.99"), true);
    assert.equal(isNewer("0.35.0-rc.1", "0.35.0"), false);
    assert.equal(isNewer("v0.35.0", "0.34.2"), true);
    for (const junk of [undefined, null, "", ".", "/", "x.y.z", "0.35.0.1.2", "1".repeat(100), 35])
      assert.equal(isNewer(junk, "0.1.0"), false, String(junk));
  });

  it("versionText names the loaded copy; version_name when the build set one", () => {
    assert.equal(versionText({ version: "0.34.2" }), "Extension 0.34.2");
    assert.equal(versionText({ version: "0.35.0", version_name: "0.35.0-rc.1" }), "Extension 0.35.0-rc.1");
    assert.equal(versionText(undefined), "");
  });

  it("newer: the sentence names the new version, the installed one and the step", () => {
    assert.equal(updateLine({ update: NEWER }), "Tidegap 0.35.0 is out. You have 0.34.2. To update, run tidegap update.");
    const { command, ...noStep } = NEWER;
    assert.equal(updateLine({ update: noStep }), "Tidegap 0.35.0 is out. You have 0.34.2.");
  });

  it("a newer CLI: keys the popup does not know change nothing", () => {
    const future = { ...NEWER, run: { state: "running", target: "cli" }, channel: "beta", notes: { url: "x" } };
    assert.equal(updateLine({ update: future, lines: { window: "w", later: "x" } }), "Tidegap 0.35.0 is out. You have 0.34.2. To update, run tidegap update.");
    assert.equal(updateLine({ update: { ...NEWER, latest: { v: "0.35.0" } }, lines: { update: 7 } }), null);
  });

  it("the server's lines.update wins over the client's sentence", () => {
    assert.equal(updateLine({ update: NEWER, lines: { window: "w", update: "Tidegap 0.35.0 is ready." } }), "Tidegap 0.35.0 is ready.");
  });

  it("unknown, off, current, a newer state without a greater latest and no field: no sentence", () => {
    for (const update of [UNKNOWN, OFF, { ...NEWER, state: "current" }, { ...NEWER, latest: "0.34.2" }, { ...NEWER, latest: "soon" }, undefined, null, "newer"])
      assert.equal(updateLine({ update }), null, JSON.stringify(update));
    assert.equal(updateLine(undefined), null);
  });

  it("disk newer: Reload; disk equal or older: nothing", () => {
    assert.deepEqual(reloadOffer({ loaded: "0.34.2", disk: "0.35.0" }), { line: "Newer files are ready: 0.35.0.", hint: null, button: true });
    assert.equal(reloadOffer({ loaded: "0.34.2", disk: "0.34.2", installed: "0.35.0" }), null);
    assert.equal(reloadOffer({ loaded: "0.34.2", disk: "0.34.1" }), null);
  });

  it("the disk read failed: the CLI's installed version decides, with the manual hint", () => {
    assert.deepEqual(reloadOffer({ loaded: "0.34.2", disk: null, installed: "0.35.0" }), {
      line: "Tidegap 0.35.0 is installed. This extension runs 0.34.2.",
      hint: RELOAD_HINT,
      button: true,
    });
    assert.equal(reloadOffer({ loaded: "0.34.2", disk: null, installed: "0.34.2" }), null);
    assert.equal(reloadOffer({ loaded: "0.34.2", disk: null, installed: null }), null);
  });

  it("no runtime.reload: the line and the manual step, no button", () => {
    assert.deepEqual(reloadOffer({ loaded: "0.34.2", disk: "0.35.0", canReload: false }), { line: "Newer files are ready: 0.35.0.", hint: MANUAL_RELOAD, button: false });
    assert.equal(reloadOffer({ loaded: "0.34.2", disk: null, installed: "0.35.0", canReload: false }).hint, MANUAL_RELOAD);
  });
});

describe("popup.js: the version line, the sentence and Reload", () => {
  const els = installFakeDom(new URL("../src/popup/popup.html", import.meta.url));
  const realFetch = globalThis.fetch;
  const fetched = [];
  const messages = [];
  let disk = "0.34.2";
  let reloads = 0;
  let n = 0;
  let fake;

  // lib/browser.js reads the API once per process, so every open shares this object.
  const reload = () => reloads++;
  globalThis.chrome = {
    storage: { local: { get: async () => fake.settings, set: async () => {} } },
    runtime: {
      sendMessage: async (m) => (messages.push(m), {}),
      openOptionsPage() {},
      getURL: (p) => `chrome-extension://id/${p}`,
      getManifest: () => ({ manifest_version: 3, version: "0.34.2" }),
      reload,
    },
    tabs: { create() {} },
  };

  /** Opens the popup against a server with `update` (undefined: an older CLI). */
  async function open(update, { canReload = true } = {}) {
    fake = await startFakeServer({ tasks: [task("t1")], update });
    if (canReload) globalThis.chrome.runtime.reload = reload;
    else delete globalThis.chrome.runtime.reload;
    await import(`../src/popup/popup.js?case=${n++}`);
    await settle();
    await fake.close();
  }

  before(() => {
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      fetched.push(u);
      if (u.startsWith("chrome-extension://")) {
        if (disk === null) throw new TypeError("Failed to fetch");
        return new Response(JSON.stringify({ manifest_version: 3, version: disk }), { headers: { "content-type": "application/json" } });
      }
      return realFetch(url, init);
    };
  });
  after(() => {
    globalThis.fetch = realFetch;
  });

  it("newer and newer files on disk: the version, the sentence and Reload", async () => {
    disk = "0.35.0";
    await open(NEWER);
    assert.equal(els.about.hidden, false);
    assert.equal(els.version.text, "Extension 0.34.2");
    assert.equal(els["update-line"].hidden, false);
    assert.equal(els["update-line"].text, "Tidegap 0.35.0 is out. You have 0.34.2. To update, run tidegap update.");
    assert.equal(els["reload-line"].text, "Newer files are ready: 0.35.0.");
    assert.equal(els["reload-hint"].hidden, true);
    assert.equal(els.reload.hidden, false);
    assert.equal(els.queue.hidden, false);
  });

  it("Reload calls runtime.reload", () => {
    const before = reloads;
    els.reload.click();
    assert.equal(reloads, before + 1);
  });

  it("an older CLI without the field and the same files on disk: the version only, no empty line", async () => {
    disk = "0.34.2";
    await open(undefined);
    assert.equal(els.version.text, "Extension 0.34.2");
    assert.equal(els.about.hidden, false);
    for (const id of ["update-line", "reload-line", "reload-hint", "reload"]) assert.equal(els[id].hidden, true, id);
    assert.equal(els["update-line"].text, "");
    assert.equal(els.queue.hidden, false);
  });

  for (const [name, update] of [["unknown", UNKNOWN], ["off", OFF]]) {
    it(`state ${name}: the version only`, async () => {
      disk = "0.34.2";
      await open(update);
      assert.equal(els.version.text, "Extension 0.34.2");
      for (const id of ["update-line", "reload-line", "reload-hint", "reload"]) assert.equal(els[id].hidden, true, id);
    });
  }

  it("the disk read fails: the CLI's installed version offers Reload with the manual hint", async () => {
    disk = null;
    await open({ ...UNKNOWN, installed: "0.35.0", restart_needed: true });
    assert.equal(els["reload-line"].text, "Tidegap 0.35.0 is installed. This extension runs 0.34.2.");
    assert.equal(els["reload-hint"].text, RELOAD_HINT);
    assert.equal(els.reload.hidden, false);
  });

  it("a browser without runtime.reload: the line and the hint, no button", async () => {
    disk = "0.35.0";
    await open(UNKNOWN, { canReload: false });
    assert.equal(els["reload-line"].text, "Newer files are ready: 0.35.0.");
    assert.equal(els["reload-hint"].text, MANUAL_RELOAD);
    assert.equal(els.reload.hidden, true);
  });

  it("the popup fetches only the local server and its own files", () => {
    assert.ok(fetched.some((u) => u === "chrome-extension://id/manifest.json"), "the disk manifest was not read");
    const foreign = fetched.filter((u) => !/^http:\/\/127\.0\.0\.1:\d+\/api\//.test(u) && !u.startsWith("chrome-extension://id/"));
    assert.deepEqual(foreign, []);
  });

  it("the popup's worker messages are those of the previous release: { type: 'poll' } only", () => {
    assert.ok(messages.length > 0);
    for (const m of messages) assert.deepEqual(m, { type: "poll" });
  });

  it("the manifest asks for no new permission", () => {
    const m = JSON.parse(readFileSync(new URL("../src/manifest.base.json", import.meta.url), "utf8"));
    assert.deepEqual(m.permissions, ["alarms", "storage", "notifications"]);
    assert.deepEqual(m.host_permissions, ["http://127.0.0.1/*"]);
  });
});
