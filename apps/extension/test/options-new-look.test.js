// The options page's new look (redesign U31): Test connection prints the
// server's counts line; the texts for no answer are the extension's; the
// token stays in its own field and in the storage key of 0.32.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { FORBIDDEN_MESSAGE, NO_TOKEN_MESSAGE, OFFLINE_MESSAGE, UNPAIRED_MESSAGE } from "../src/lib/api.js";
import { countsLine, TEXT, testResult } from "../src/options/model.js";
import { installFakeDom } from "./fake-dom.js";
import { startFakeServer, task, TOKEN } from "./fake-server.js";

const ok = (body) => ({ state: "ok", status: 200, body });
const COUNTS = "2 need you · 23 waiting";
const QUEUE = "23 waiting tasks, 2 need you.";

describe("options model: the words of each answer", () => {
  it("the counts line is the server's, after the window line, and after the readiness sentence when there is one", () => {
    assert.equal(countsLine({ tooltip: ["Tidegap", "Clean now until 17:00 · FR", COUNTS, "Claude 5h 72%"] }), COUNTS);
    const notReady = { readiness: { ready: false, line: "Tasks will not run: start it." }, tooltip: ["Tidegap", "Tasks will not run: start it.", "Forecast unavailable", "Nothing waiting"] };
    assert.equal(countsLine(notReady), "Nothing waiting");
  });

  it("the summary's named queue line comes first: the mockup's line, whatever the tooltip says", () => {
    assert.equal(countsLine({ lines: { queue: QUEUE }, tooltip: ["Tidegap", "w", COUNTS] }), QUEUE);
    assert.equal(countsLine({ lines: { queue: "" }, tooltip: ["Tidegap", "w", COUNTS] }), COUNTS);
  });

  it("a summary of 0.32 (no tooltip) gets the active count in the client's words", () => {
    assert.equal(countsLine({ active: 1 }), "1 active task");
    assert.equal(countsLine({ active: 3 }), "3 active tasks");
  });

  it("each answer maps to its title, line and the field it is about", () => {
    assert.deepEqual(testResult(ok({ tooltip: ["Tidegap", "w", COUNTS] }), 47821), { tone: "ok", title: "Connected.", line: COUNTS, field: null });
    assert.deepEqual(testResult({ state: "unpaired", message: NO_TOKEN_MESSAGE }, 1), { tone: "bad", title: NO_TOKEN_MESSAGE, line: TEXT.noToken, field: "token" });
    assert.deepEqual(testResult({ state: "unpaired", message: UNPAIRED_MESSAGE }, 1), { tone: "bad", title: UNPAIRED_MESSAGE, line: TEXT.refusedToken, field: "token" });
    assert.deepEqual(testResult({ state: "offline", message: OFFLINE_MESSAGE }, 1), { tone: "bad", title: OFFLINE_MESSAGE, line: TEXT.offline, field: null });
    assert.equal(testResult({ state: "error", status: 403, message: FORBIDDEN_MESSAGE }, 1).field, "token");
    assert.deepEqual(testResult({ state: "error", status: 404, message: "Tidegap answered 404." }, 5000), { tone: "bad", title: TEXT.wrongAddress(5000), line: "", field: "port" });
    assert.equal(testResult({ state: "error", status: 200, message: "Tidegap sent an answer this extension cannot read." }, 5000).field, "port");
    // The server's sentence of a 409 is shown as it came.
    assert.equal(testResult({ state: "error", status: 409, message: "busy, try later" }, 1).title, "busy, try later");
  });
});

const els = installFakeDom(new URL("../src/options/options.html", import.meta.url));
const tick = () => new Promise((done) => setTimeout(done, 20));
const settle = async () => {
  for (let i = 0; i < 15; i++) await tick();
};
const submit = () => els.form.listeners.submit({ preventDefault() {} });

describe("options.js against a fake tidegap ui", () => {
  let fake;
  let store;
  const sets = [];
  let grant = true;
  before(async () => {
    fake = await startFakeServer({ tasks: [task("t1")], next: { tooltip: ["Tidegap", "Clean now until 17:00 · FR", COUNTS], lines: { readiness: null, window: "Clean now until 17:00 · FR", counts: COUNTS, limits: null, queue: QUEUE } } });
    // What 0.32 left in storage.local: the same keys a user who updates keeps.
    store = { port: fake.settings.port, token: TOKEN, cursor: "c1", seen: ["a"], notify: { finished: true, cleanWindow: false } };
    globalThis.chrome = {
      storage: { local: { get: async () => ({ ...store }), set: async (patch) => (sets.push(patch), Object.assign(store, patch)) } },
      runtime: { getURL: (p) => `chrome-extension://id/${p}` },
      permissions: { request: async () => grant, contains: async () => grant },
      notifications: {},
    };
    await import("../src/options/options.js");
    await settle();
  });
  after(() => fake.close());
  const summaries = () => fake.state.requests.filter((r) => r.path === "/api/summary");

  it("a token stored by 0.32 loads masked into its field and still connects", async () => {
    assert.equal(els.token.value, TOKEN);
    assert.equal(els.token.type, "password");
    assert.equal(els.port.value, String(fake.settings.port));
    assert.equal(els["notify-window"].checked, false);
    els.test.click();
    await settle();
    assert.equal(els.status.textContent, `Connected. ${QUEUE}`);
    assert.equal(summaries().at(-1).auth, `Bearer ${TOKEN}`);
    assert.ok(!els.status.textContent.includes(TOKEN));
  });

  it("one request per press: a second press while the first waits sends nothing", async () => {
    const before = summaries().length;
    els.test.click();
    assert.equal(els.test.disabled, true);
    els.test.click();
    await settle();
    assert.equal(summaries().length, before + 1);
    assert.equal(els.test.disabled, false);
  });

  it("Show reveals the token with its pressed state; Save masks it again and keeps the cursor of the same token", async () => {
    els.show.click();
    assert.equal(els.token.type, "text");
    assert.equal(els.show.attrs["aria-pressed"], "true");
    assert.equal(els.show.textContent, "Hide");
    submit();
    await settle();
    assert.equal(els.token.type, "password");
    assert.equal(els.show.attrs["aria-pressed"], "false");
    assert.equal(els.status.textContent, "Saved.");
    assert.equal(sets.at(-1).token, TOKEN);
    assert.equal("cursor" in sets.at(-1), false);
    assert.equal(store.cursor, "c1");
  });

  it("a wrong token: the refusal and its hint, the token field invalid and described by them, the token not in the text", async () => {
    els.token.value = "tgc_wrong_one";
    els.test.click();
    await settle();
    assert.equal(els.status.textContent, `${UNPAIRED_MESSAGE} ${TEXT.refusedToken}`);
    assert.equal(els.token.attrs["aria-invalid"], "true");
    assert.equal(els.token.attrs["aria-describedby"], "status token-hint");
    assert.ok(!els.status.textContent.includes("tgc_wrong_one"));
    els.token.value = TOKEN;
  });

  it("the server not running: the extension's own text, no field invalid", async () => {
    const closed = await startFakeServer();
    const port = closed.settings.port;
    await closed.close();
    els.port.value = String(port);
    els.test.click();
    await settle();
    assert.equal(els.status.textContent, `${OFFLINE_MESSAGE} ${TEXT.offline}`);
    assert.equal(els.token.attrs["aria-invalid"], undefined);
    els.port.value = String(fake.settings.port);
  });

  it("a refused save: a port out of range saves nothing and marks the port, described by its error", async () => {
    const before = sets.length;
    els.port.value = "70000";
    submit();
    await settle();
    assert.equal(sets.length, before);
    assert.equal(els.port.attrs["aria-invalid"], "true");
    assert.equal(els.port.attrs["aria-describedby"], "port-err port-hint");
    assert.equal(els["port-err"].hidden, false);
    assert.equal(els["port-err"].textContent, TEXT.badPort);
    els.port.value = String(fake.settings.port);
    submit();
    await settle();
    assert.equal(els.port.attrs["aria-invalid"], undefined);
    assert.equal(els["port-err"].hidden, true);
  });

  it("save without the host permission (Firefox): saved, the warning, and Test disabled with its reason until it is granted", async () => {
    chrome.runtime.getURL = (p) => `moz-extension://id/${p}`;
    grant = false;
    submit();
    await settle();
    assert.equal(els.status.textContent, TEXT.noAccess);
    assert.equal(els.test.disabled, true);
    assert.equal(els["test-why"].hidden, false);
    assert.equal(els["test-why"].textContent, TEXT.needsAccess);
    grant = true;
    submit();
    await settle();
    assert.equal(els.test.disabled, false);
    assert.equal(els["test-why"].hidden, true);
    chrome.runtime.getURL = (p) => `chrome-extension://id/${p}`;
  });

  it("without a notifications API (Safari) the switches stay visible, disabled, with the reason", async () => {
    delete chrome.notifications;
    await import("../src/options/options.js?safari");
    await settle();
    assert.equal(els.notifications.hidden, false);
    assert.equal(els["notify-finished"].disabled, true);
    assert.equal(els["notify-window"].disabled, true);
    assert.equal(els["notify-why"].hidden, false);
    assert.equal(els["notify-why"].textContent, TEXT.noNotifications);
  });
});
