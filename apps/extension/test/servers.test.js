// The popup and the options against servers that do not answer as Tidegap:
// nothing listens, 401, 403, 500, a body that is not JSON, JSON that is not a
// summary, and one that never answers. Each gives one plain state with one
// button (the popup) or one line (Test connection): never a blank or a broken
// page, and the token in no text.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, describe, it } from "node:test";
import { installFakeDom } from "./fake-dom.js";
import { TOKEN } from "./fake-server.js";

const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((done) => setTimeout(done, 25));
};
let stored = {};
globalThis.chrome = {
  storage: { local: { get: async () => ({ ...stored }), set: async (patch) => Object.assign(stored, patch) } },
  runtime: { sendMessage: async () => ({}), openOptionsPage() {}, getURL: (p) => `chrome-extension://id/${p}` },
  tabs: { create() {} },
  permissions: { request: async () => true, contains: async () => true },
  notifications: {},
};

/** A server that answers every request with `status` and `body`; `hang` never answers. */
async function serve({ status = 200, body = "", hang = false }) {
  const server = createServer((req, res) => {
    if (hang) return;
    res.writeHead(status, { "content-type": "application/json" });
    res.end(body);
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return {
    port: server.address().port,
    close: () => {
      server.closeAllConnections();
      return new Promise((done) => server.close(done));
    },
  };
}

/** A port nothing listens on. */
async function deadPort() {
  const s = await serve({});
  await s.close();
  return s.port;
}

const UNREADABLE = "Tidegap sent an answer this extension cannot read.";
const CASES = [
  { name: "nothing listens", popup: "Tidegap's page is not running.", button: "Try again", options: "Tidegap's page is not running." },
  { name: "401", status: 401, body: '{"error":"unauthorized"}', popup: "Tidegap did not accept this token.", button: "Open options", options: "Tidegap did not accept this token." },
  { name: "403", status: 403, body: '{"error":"forbidden"}', popup: /^Tidegap refused the request\./, button: "Open options", options: /^Tidegap refused the request\./ },
  { name: "500", status: 500, body: '{"error":"secret detail"}', popup: "Tidegap answered 500.", button: "Try again", options: "Tidegap answered 500." },
  { name: "a body that is not JSON", body: "<html>hello</html>", popup: UNREADABLE, button: "Try again", options: /^Something answers on port \d+, but not as Tidegap\./ },
  { name: "JSON null", body: "null", popup: UNREADABLE, button: "Try again", options: /^Something answers on port \d+, but not as Tidegap\./ },
  { name: "another program's JSON", body: '{"hello":"world"}', popup: UNREADABLE, button: "Try again", options: /^Something answers on port \d+, but not as Tidegap\./ },
];

const matches = (text, want) => (want instanceof RegExp ? want.test(text) : text.startsWith(want));

describe("the popup against a server that does not answer as Tidegap", () => {
  let n = 0;
  for (const c of CASES) {
    it(`${c.name}: one plain state with one button, nothing else drawn`, async () => {
      const s = c.status || c.body ? await serve(c) : null;
      stored = { port: s?.port ?? (await deadPort()), token: TOKEN };
      const els = installFakeDom(new URL("../src/popup/popup.html", import.meta.url));
      await import(`../src/popup/popup.js?case=${n++}`);
      await settle();
      await s?.close();
      assert.equal(els.status.hidden, false);
      assert.ok(matches(els.status.textContent, c.popup), els.status.textContent);
      const buttons = els.status.find((e) => e.tag === "button" && e.textContent !== "Copy");
      assert.deepEqual(buttons.map((b) => b.textContent), [c.button]);
      assert.equal(els.loading.hidden, true);
      for (const id of ["needs", "queue", "jobs", "limits", "readiness"]) assert.equal(els[id].hidden, true, id);
      assert.ok(!els.status.textContent.includes(TOKEN));
      assert.ok(!els.status.textContent.includes("secret detail"));
    });
  }

  it("a server that does not answer yet: the loading rows stay; when it drops the connection, the offline state", async () => {
    const s = await serve({ hang: true });
    stored = { port: s.port, token: TOKEN };
    const els = installFakeDom(new URL("../src/popup/popup.html", import.meta.url));
    await import(`../src/popup/popup.js?case=${n++}`);
    try {
      await settle();
      assert.equal(els.loading.hidden, false);
      assert.equal(els.status.textContent, "");
    } finally {
      await s.close();
    }
    await settle();
    assert.equal(els.loading.hidden, true);
    assert.ok(els.status.textContent.startsWith("Tidegap's page is not running."));
  });
});

describe("Test connection against a server that does not answer as Tidegap", () => {
  let els;
  let n = 0;
  after(() => {
    stored = {};
  });
  for (const c of CASES) {
    it(`${c.name}: one line, the token not in it`, async () => {
      const s = c.status || c.body ? await serve(c) : null;
      stored = { port: s?.port ?? (await deadPort()), token: TOKEN };
      els = installFakeDom(new URL("../src/options/options.html", import.meta.url));
      await import(`../src/options/options.js?case=${n++}`);
      await settle();
      els.test.click();
      await settle();
      await s?.close();
      assert.ok(matches(els.status.textContent, c.options), els.status.textContent);
      assert.ok(!els.status.textContent.includes(TOKEN));
      assert.equal(els.test.disabled, false);
    });
  }
});
