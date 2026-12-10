process.env.TZ = "UTC";
// The popup and the options against a server in the shape of v0.32.0 (the
// fake server without `next`): no words view (404), no needs_you, tooltip,
// lines or states fields, no job routes (404), and Cancel refuses any body
// key but `series` (400). Each part keeps 0.32's drawing: never blank, never
// a request 0.32 refuses.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { installFakeDom } from "./fake-dom.js";
import { startFakeServer, task, TOKEN } from "./fake-server.js";

const tick = () => new Promise((done) => setTimeout(done, 25));
const settle = async () => {
  for (let i = 0; i < 20; i++) await tick();
};
// lib/browser.js keeps the first `chrome` it sees: one object, whose storage answers for the part under test.
let stored = {};
globalThis.chrome = {
  storage: { local: { get: async () => ({ ...stored }), set: async (patch) => Object.assign(stored, patch) } },
  runtime: { sendMessage: async () => ({}), openOptionsPage() {}, getURL: (p) => `chrome-extension://id/${p}` },
  tabs: { create() {} },
  permissions: { request: async () => true, contains: async () => true },
  notifications: {},
};
const byClass = (r, cls) => r.find((e) => String(e.attrs.class ?? "").split(" ").includes(cls));

describe("v0.32.0 server: the popup", () => {
  const els = installFakeDom(new URL("../src/popup/popup.html", import.meta.url));
  const row = (id) => els.rows.find((e) => e.attrs["data-task"] === id)[0];
  const btn = (r, action) => r.find((e) => e.tag === "button" && e.attrs["data-action"] === action)[0];
  let fake;
  before(async () => {
    fake = await startFakeServer({
      tasks: [task("a"), task("b", { status: "running" }), task("c", { status: "submitted" })],
      readiness: { ready: true },
      limits: { line: "Claude 5h: 72%, resets 16:30", status: "ok" },
    });
    stored = { ...fake.settings };
    await import("../src/popup/popup.js");
    await settle();
  });
  after(() => fake.close());

  it("draws the queue with 0.32's labels and lines: nothing blank, no Needs you, no Jobs", () => {
    assert.equal(els.status.hidden, true);
    assert.equal(els.loading.hidden, true);
    assert.equal(els["queue-h"].text, "Waiting · 3");
    assert.match(byClass(row("a"), "row-meta")[0].textContent, /^(\w{3} )?14:00$/);
    assert.equal(byClass(row("b"), "row-meta")[0].textContent, "Running");
    assert.equal(byClass(row("c"), "row-meta")[0].textContent, "In a provider batch");
    assert.equal(els.limits.text, "Claude 5h: 72%, resets 16:30");
    assert.equal(els.needs.hidden, true);
    assert.equal(els.jobs.hidden, true);
    assert.equal(els["page-only"].textContent, "Reply and job editing are on the Tidegap page.");
  });

  it("asks only routes 0.32 has, and reads no field it lacks", () => {
    const paths = new Set(fake.state.requests.map((r) => r.path));
    assert.deepEqual([...paths].sort(), ["/api/jobs", "/api/summary", "/api/tasks", "/api/view/words"]);
  });

  it("Cancel asks the kept question and sends a body 0.32 accepts", async () => {
    btn(row("a"), "cancel").click();
    await settle();
    const box = row("a").find((e) => e.attrs["data-confirm"] === "cancel")[0];
    assert.ok(box.textContent.startsWith("Cancel this task?"));
    byClass(box, "yes")[0].click();
    await settle();
    const last = fake.state.requests.filter((r) => r.method === "POST").at(-1);
    assert.equal(last.path, "/api/tasks/a/cancel");
    assert.deepEqual(JSON.parse(last.body || "{}"), {});
    assert.equal(els["action-msg"].text, "Cancelled.");
  });

  it("Later still opens 0.32's presets with its first item highlighted", async () => {
    btn(row("b"), "later").click();
    await settle();
    const items = row("b").find((e) => e.tag === "button" && e.attrs["data-preset"]);
    assert.equal(items.length, 4);
    assert.equal(items[0].attrs.class, "mi hl");
  });
});

describe("v0.32.0 server: the options", () => {
  let els;
  let fake;
  before(async () => {
    fake = await startFakeServer({ tasks: [task("a"), task("b")] });
    els = installFakeDom(new URL("../src/options/options.html", import.meta.url));
    stored = { port: fake.settings.port, token: TOKEN };
    await import("../src/options/options.js");
    await settle();
  });
  after(() => fake.close());

  it("Test connection says Connected with 0.32's count in the client's words", async () => {
    els.test.click();
    await settle();
    assert.equal(els.status.textContent, "Connected. 2 active tasks");
  });
});
