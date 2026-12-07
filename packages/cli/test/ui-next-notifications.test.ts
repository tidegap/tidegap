/**
 * Settings › Notifications on the new page (ui/next/notifications.js), drawn
 * from the server's own channels answer (`GET /api/view/channels` through
 * handleApi over a test store): the daily summary, every kind in the
 * server's order with its state word, a set-up channel's events, quiet hours
 * and acts. A card is one step: Connect sends what was typed once, and
 * nothing typed stays in the page after it; a refused value shows the
 * server's sentence at its field; Remove asks with the server's words;
 * Disconnect keeps the settings; Send test toasts the server's words.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { mockGridFeed, TaskStore } from "@tidegap/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { writeLast } from "../src/channels/emit.js";
import { writeSecrets } from "../src/channels/secrets.js";
import { handleApi, type ApiContext } from "../src/ui/api.js";
import { Integrations } from "../src/ui/integrations.js";
import { WORDS } from "../src/ui/views/words.js";
import { startFakeTelegram, type FakeTelegram } from "../../core-ts/test/fixtures/fake-telegram.js";
import { doc, FakeEl, installNextDom, texts } from "./fixtures/next-dom.js";

installNextDom();

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const settings = (await import("../ui/next/settings.js")) as Any;
const { BOOT_WORDS } = (await import("../ui/next/boot-words.js")) as Any;
const { ApiError } = (await import("../ui/next/api.js")) as Any;

const VIEW_WORDS = { ...WORDS, not_built: BOOT_WORDS.not_built };
const BOT_TOKEN = "123456:AAbbCCddEEffGGhhIIjjKKllMMnnOOwXyZ";
const SLACK_URL = "https://hooks.slack.com/services/T0A3/B0B4/slackSecretPart9Q";
const WEBHOOK_URL = "https://hooks.river.example/notify/hookSecretPart7Z";

const flush = async (n = 12) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0));
};

const NAV = [
  { id: "general", label: "General", hint: null, tone: null, aria: "" },
  { id: "notifications", label: "Notifications", hint: null, tone: null, aria: "" },
  { id: "extension", label: "Browser extension", hint: null, tone: null, aria: "" },
];

let dir: string;
let store: TaskStore;
let tg: FakeTelegram;
let server: ApiContext;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "tidegap-next-notifications-"));
  store = new TaskStore({ dbPath: join(dir, "queue.db") });
  tg = await startFakeTelegram({ token: BOT_TOKEN, maxWaitMs: 50, botUsername: "river_tidegap_bot" });
  server = { store, dbPath: ":memory:", feed: mockGridFeed(), defaultRegion: "FR", quota: () => ({}), daemonStatus: () => "unknown", caller: "page" } as Any;
  server.integrations = new Integrations({
    store,
    dbPath: join(dir, "queue.db"),
    envFile: join(dir, "env"),
    secretsFile: join(dir, "channel-secrets.json"),
    apiBase: tg.baseUrl,
    installListener: () => {},
    platform: "linux",
    home: dir,
    uiPorts: () => [],
    pair: { code: "482913", pollTimeoutS: 1 },
  } as Any);
});

afterEach(async () => {
  await server.integrations?.close();
  store.close();
  await tg.close();
  rmSync(dir, { recursive: true, force: true });
});

/** Slack connected, the webhook failing, ntfy off: the server's three set-up states. */
function seed() {
  const at = new Date().toISOString();
  store.insertChannel({ id: "slack", kind: "slack", enabled: true, events: ["task_done", "task_failed", "not_ready"], config: { quiet: "night" }, createdAt: at });
  writeSecrets("slack", { url: SLACK_URL }, join(dir, "channel-secrets.json"));
  writeLast(store, "slack", new Date(Date.now() - 60_000), { ok: true });
  store.insertChannel({ id: "webhook", kind: "webhook", enabled: true, events: ["task_failed"], config: { format: "tidegap" }, createdAt: at });
  writeSecrets("webhook", { url: WEBHOOK_URL }, join(dir, "channel-secrets.json"));
  writeLast(store, "webhook", new Date(Date.now() - 30_000), { ok: false, code: "http_404" });
  store.insertChannel({ id: "ntfy", kind: "ntfy", enabled: false, events: ["task_done"], config: { server: "https://ntfy.sh" }, createdAt: at });
  writeSecrets("ntfy", { topic: "tidegap-topicsecret42" }, join(dir, "channel-secrets.json"));
}

async function channelsAnswer(): Promise<Any> {
  const out = await handleApi(server, "GET", "/api/view/channels", new URLSearchParams("tz=Europe/Paris"));
  expect(out.status).toBe(200);
  return out.body;
}

function setup({ post = async () => ({}), offline = false, view }: Any = {}) {
  const root = new FakeEl("div");
  doc.body.append(root);
  const views: string[] = [];
  const posts: Any[] = [];
  const toasts: Any[] = [];
  const refused: Any[] = [];
  const state = { offline };
  const ctx: Any = {
    words: VIEW_WORDS,
    route: { view: "settings", section: "notifications", pane: null, query: "" },
    offline: () => state.offline,
    refused: (label: string, err: Error) => refused.push([label, err.message]),
    toasts: { show: (t: Any) => (toasts.push(t), { dismiss: () => {} }) },
    setHeader: () => {},
    api: {
      view: async (name: string) => {
        views.push(name);
        if (name === "settings") return { title: "Settings", nav: NAV, general: null, region: null, limits: null };
        return view ? view() : channelsAnswer();
      },
      post: async (path: string, body: Any) => {
        posts.push([path, structuredClone(body)]);
        return post(path, body);
      },
    },
  };
  const handle = settings.render(root, VIEW_WORDS, ctx);
  return { root, handle, ctx, views, posts, toasts, refused, state };
}

const rowOf = (root: FakeEl, kind: string) => root.querySelector(`[data-row=${kind}]`)!;
const card = (root: FakeEl) => root.querySelector(".nt-card");
const ctl = (root: FakeEl, name: string) => root.querySelector(`[data-k=f-${name.replace(/[^a-z0-9-]/gi, "-")}]`)!;
const type = (el: FakeEl, value: string) => {
  el.value = value;
  el.fire("input");
};
const submit = (root: FakeEl) => card(root)!.querySelector("form")!.fire("submit");

describe("Settings › Notifications: the list", () => {
  it("reads the channels answer and draws its daily summary, every kind in its order with its state, and the desktop line", async () => {
    const { root, views } = setup();
    await flush();
    expect(views).toEqual(["settings", "channels"]);
    const a = await channelsAnswer();
    const body = root.querySelector(".sbody")!;
    expect(body.querySelector("h2")!.textContent).toBe(a.title);
    const dg = body.querySelector(".nt-dg")!;
    expect(dg.querySelector("label")!.textContent).toBe(a.digest.label);
    expect(dg.querySelector("input")!.value).toBe(a.digest.at);
    expect(texts(dg)).toContain(a.digest.line);
    const rows = body.querySelectorAll(".chrow");
    expect(rows.map((r) => r.getAttribute("data-row"))).toEqual(a.channels.map((c: Any) => c.kind));
    // No channel yet: each kind is one line with Set up; the first one carries the state word and the primary button.
    expect(rows[0]!.querySelector(".sdot")!.textContent).toBe(a.channels[0].state_label);
    expect(rows[0]!.querySelector(".btn.pri")!.textContent).toBe(a.channels[0].acts.set_up.label);
    expect(rows[1]!.querySelector(".sdot")).toBeNull();
    expect(rows[1]!.querySelector(".ac .btn")!.textContent).toBe(a.channels[1].acts.set_up.label);
    expect(body.querySelector(".nt-desk")!.textContent).toBe(a.desktop);
  });

  it("several channels: connected, failing with its problem and acts, off with its sentence, as the server words them", async () => {
    seed();
    const { root } = setup();
    await flush();
    const a = await channelsAnswer();
    const by = (k: string) => a.channels.find((c: Any) => c.kind === k);
    const slack = rowOf(root, "slack");
    expect(slack.querySelector(".sdot.o")!.textContent).toBe("Connected");
    expect(texts(slack)).toContain(by("slack").summary);
    const hook = rowOf(root, "webhook");
    expect(hook.querySelector(".sdot.f")!.textContent).toBe(by("webhook").state_label);
    expect(hook.querySelector(".call.f")!.textContent).toBe(`${by("webhook").problem.text} ${by("webhook").problem.hint}`);
    expect(hook.querySelectorAll(".acts .btn").map((b) => b.textContent)).toEqual(Object.values(by("webhook").acts).map((x: Any) => x.label));
    const ntfy = rowOf(root, "ntfy");
    expect(texts(ntfy)).toContain(by("ntfy").problem.text);
    expect(ntfy.querySelectorAll(".ac .btn").map((b) => b.textContent)).toEqual([by("ntfy").acts.connect.label, by("ntfy").acts.edit.label]);
    // The server's order: connected, failing, off, then the kinds not set up.
    expect(root.querySelectorAll(".chrow").map((r) => r.getAttribute("data-row"))).toEqual(a.channels.map((c: Any) => c.kind));
    // No secret of a channel reaches the page.
    const all = texts(root).join(" ");
    for (const s of ["slackSecretPart9Q", "hookSecretPart7Z", "tidegap-topicsecret42"]) expect(all).not.toContain(s);
  });

  it("a connected channel opens to its event chips, its quiet hours and its acts; a chip and the switch send the change once", async () => {
    seed();
    const { root, posts } = setup({ post: async () => ({ channel: {} }) });
    await flush();
    rowOf(root, "slack").querySelector("[data-k=slack-open]")!.click();
    const slack = rowOf(root, "slack");
    expect(slack.querySelector("[data-k=slack-open]")!.getAttribute("aria-expanded")).toBe("true");
    const chips = slack.querySelectorAll(".evc button");
    expect(chips.map((c) => [c.textContent, c.getAttribute("aria-pressed")])).toEqual([
      ["Task finished", "true"],
      ["Task failed", "true"],
      ["Clean window starts", "false"],
      ["Tasks cannot run", "true"],
      ["Daily summary", "false"],
    ]);
    const sw = slack.querySelector("input[role=switch]")!;
    expect(sw.checked).toBe(true);
    expect(texts(slack)).toContain("Quiet at night, 22:00–09:00");
    expect(slack.querySelectorAll(".acts .btn").map((b) => b.textContent)).toEqual(["Send test", "Edit", "Disconnect", "Remove…"]);
    chips[2]!.click();
    chips[2]!.click();
    await flush();
    expect(posts).toEqual([["/api/integrations/channels/slack/settings", { events: ["task_done", "task_failed", "clean_window", "not_ready"] }]]);
    const sw2 = rowOf(root, "slack").querySelector("input[role=switch]")!;
    sw2.checked = false;
    sw2.fire("change");
    await flush();
    expect(posts[1]).toEqual(["/api/integrations/channels/slack/settings", { quiet: "off" }]);
    // Focus stays on the control that changed.
    expect(doc.activeElement?.getAttribute("data-k")).toBe("slack-quiet");
  });

  it("Send test toasts the server's words; Disconnect keeps the settings (no question, its words as the toast)", async () => {
    seed();
    const { root, posts, toasts } = setup({ post: async () => ({ sent: true, channel: {} }) });
    await flush();
    rowOf(root, "slack").querySelector("[data-k=slack-open]")!.click();
    rowOf(root, "slack").querySelector("[data-k=slack-test]")!.click();
    await flush();
    expect(posts).toEqual([["/api/integrations/channels/slack/test", undefined]]);
    expect(toasts.at(-1)).toEqual({ text: "Test message sent." });
    rowOf(root, "slack").querySelector("[data-k=slack-disconnect]")!.click();
    await flush();
    expect(doc.body.querySelector(".dlg")).toBeNull();
    expect(posts[1]).toEqual(["/api/integrations/channels/slack/disconnect", undefined]);
    expect(toasts.at(-1)).toEqual({ text: "Disconnected; its settings are kept." });
  });

  it("Remove asks with the server's question; Keep sends nothing, Remove sends it once", async () => {
    seed();
    const { root, posts, toasts } = setup({ post: async () => ({ removed: true }) });
    await flush();
    rowOf(root, "slack").querySelector("[data-k=slack-open]")!.click();
    rowOf(root, "slack").querySelector("[data-k=slack-remove]")!.click();
    await flush();
    const dlg = doc.body.querySelector(".dlg")!;
    expect(texts(dlg)).toEqual(["Remove Slack?", "Tidegap stops sending to it and deletes its settings and secrets. To use it again, set it up again.", "Keep", "Remove"]);
    dlg.querySelectorAll("button")[0]!.click();
    await flush();
    expect(posts).toEqual([]);
    rowOf(root, "slack").querySelector("[data-k=slack-remove]")!.click();
    await flush();
    doc.body.querySelector(".dlg")!.querySelectorAll("button")[1]!.click();
    await flush();
    expect(posts).toEqual([["/api/integrations/channels/slack/remove", undefined]]);
    expect(toasts.at(-1)).toEqual({ text: "Removed Slack." });
  });

  it("offline: every write is visible, disabled, with the offline reason beside it; nothing is sent", async () => {
    seed();
    const { root, posts } = setup({ offline: true });
    await flush();
    rowOf(root, "slack").querySelector("[data-k=slack-open]")!.click();
    const test = rowOf(root, "slack").querySelector("[data-k=slack-test]")!;
    expect(test.getAttribute("aria-disabled")).toBe("true");
    expect(texts(test.parentNode!)).toContain(BOOT_WORDS.offline_reason);
    test.click();
    rowOf(root, "slack").querySelector(".evc button")!.click();
    await flush();
    expect(posts).toEqual([]);
    expect(root.querySelector("[data-k=digest]")!.getAttribute("aria-disabled")).toBe("true");
  });

  it("the daily summary sends the time as typed and toasts the server's words; a refusal shows its sentence at the field", async () => {
    let refuse = false;
    const { root, posts, toasts } = setup({
      post: async () => {
        if (refuse) throw new ApiError(400, "Give the time as HH:MM, 00:00 to 23:59.", { code: "invalid", field: "at" });
        return { digest: {} };
      },
    });
    await flush();
    const at = root.querySelector("[data-k=digest]")!;
    at.value = "07:30";
    at.fire("change");
    await flush();
    expect(posts).toEqual([["/api/integrations/digest", { at: "07:30" }]]);
    expect(toasts.at(-1)).toEqual({ text: "Daily summary time saved." });
    refuse = true;
    const at2 = root.querySelector("[data-k=digest]")!;
    at2.value = "7";
    at2.fire("change");
    await flush();
    const now = root.querySelector("[data-k=digest]")!;
    expect(now.getAttribute("aria-invalid")).toBe("true");
    const err = root.querySelector(".nt-dg .err")!;
    expect(err.textContent).toBe("Give the time as HH:MM, 00:00 to 23:59.");
    expect(now.getAttribute("aria-describedby")!.split(" ")).toContain(err.getAttribute("id"));
    expect(doc.activeElement).toBe(now);
  });

  it("Telegram's row shows its state and opens the place its own section fills", async () => {
    const { root } = setup();
    await flush();
    const row = rowOf(root, "telegram");
    expect(row.querySelector(".nm")!.textContent).toContain("Telegram");
    row.querySelector(".ac .btn")!.click();
    expect(texts(rowOf(root, "telegram").querySelector(".nt-tg")!)).toEqual([BOOT_WORDS.not_built]);
    expect(card(root)).toBeNull();
  });
});

describe("Settings › Notifications: the one-step card", () => {
  it("each kind connects from its own fields: what was typed, once, in one request; nothing typed stays after it", async () => {
    const a = await channelsAnswer();
    for (const c of a.channels.filter((x: Any) => x.kind !== "telegram")) {
      doc.body.replaceChildren();
      let release: () => void = () => {};
      const { root, posts, toasts, views } = setup({ post: () => new Promise((r) => (release = () => r({ channel: {} }))) });
      await flush();
      rowOf(root, c.kind).querySelector(`[data-k=${c.kind}-set-up]`)!.click();
      const el = card(root)!;
      expect(el.querySelector("h3")!.textContent).toBe(c.form.title);
      // Every field of the kind, in the server's order, with its label.
      expect(el.querySelectorAll(".fld").map((x) => x.querySelector("label")?.textContent).filter(Boolean)).toEqual(c.form.fields.map((f: Any) => f.label));
      // Focus moves into the card.
      expect(el.contains(doc.activeElement)).toBe(true);
      const typed: Record<string, string> = {};
      for (const f of c.form.fields) {
        if (f.input === "select") {
          typed[f.name] = ctl(root, f.name).value;
          continue;
        }
        const value = f.input === "number" ? "5" : f.input === "url" ? `https://sink.example/${c.kind}-secret-${f.name}` : `${c.kind}-secret-${f.name}`;
        type(ctl(root, f.name), value);
        typed[f.name] = value;
      }
      // A preset may fill fields too: the request holds what the fields hold.
      for (const f of c.form.fields) typed[f.name] = ctl(root, f.name).value;
      for (const k of Object.keys(typed)) if (!typed[k]!.trim()) delete typed[k];
      submit(root);
      submit(root);
      await flush();
      expect(posts, c.kind).toEqual([["/api/integrations/channels/connect", { kind: c.kind, fields: typed }]]);
      expect(card(root)!.querySelector("form")!.getAttribute("aria-busy")).toBe("true");
      release();
      await flush();
      expect(toasts.at(-1)).toEqual({ text: c.form.connect.done });
      expect(card(root)).toBeNull();
      expect(views.filter((v) => v === "channels").length).toBe(2);
      // Nothing typed is left on the page or in a toast.
      const left = [...texts(root), ...root.querySelectorAll("input, textarea").map((i) => i.value), ...toasts.map((t) => t.text)].join(" ");
      expect(left, c.kind).not.toContain("-secret-");
      // Focus is back on the row's Set up.
      expect(doc.activeElement?.getAttribute("data-k")).toBe(`${c.kind}-set-up`);
    }
  });

  it("secret fields are native password inputs with Show; no field autofills", async () => {
    const { root } = setup();
    await flush();
    rowOf(root, "email").querySelector("[data-k=email-set-up]")!.click();
    const pw = ctl(root, "password");
    expect(pw.getAttribute("type")).toBe("password");
    for (const i of card(root)!.querySelectorAll("input, textarea, select")) expect(i.getAttribute("autocomplete")).toBe("off");
    const show = card(root)!.querySelector(".nt-show")!;
    expect(show.textContent).toBe("Show");
    show.click();
    expect(pw.getAttribute("type")).toBe("text");
    expect(show.getAttribute("aria-pressed")).toBe("true");
  });

  it("a refused value shows the server's sentence at its field, marks it, describes it and takes the focus; an advanced one opens its part", async () => {
    let field = "user";
    const { root, posts } = setup({
      post: async () => {
        throw new ApiError(400, "Give the full address, like you@example.com.", { code: "invalid", field });
      },
    });
    await flush();
    rowOf(root, "email").querySelector("[data-k=email-set-up]")!.click();
    type(ctl(root, "user"), "me");
    submit(root);
    await flush();
    const user = ctl(root, "user");
    expect(user.getAttribute("aria-invalid")).toBe("true");
    const err = user.parentNode!.querySelector(".err")!;
    expect(err.hidden).toBe(false);
    expect(err.textContent).toBe("Give the full address, like you@example.com.");
    expect(user.getAttribute("aria-describedby")!.split(" ")).toContain(err.getAttribute("id"));
    expect(doc.activeElement).toBe(user);
    // What was typed stays in its field to be fixed.
    expect(user.value).toBe("me");
    field = "port";
    submit(root);
    await flush();
    expect(user.getAttribute("aria-invalid")).toBeNull();
    const port = ctl(root, "port");
    expect(port.getAttribute("aria-invalid")).toBe("true");
    let d: Any = port.parentNode;
    while (d && d.tagName?.toLowerCase() !== "details") d = d.parentNode;
    expect(d.open).toBe(true);
    expect(posts.length).toBe(2);
  });

  it("a refusal with no field (the test message failed) shows under the form and focuses Connect", async () => {
    const { root } = setup({
      post: async () => {
        throw new ApiError(409, "The test message did not arrive: the server answered 404 Not Found.", { code: "test_failed" });
      },
    });
    await flush();
    rowOf(root, "webhook").querySelector("[data-k=webhook-set-up]")!.click();
    type(ctl(root, "url"), "https://sink.example/hook");
    submit(root);
    await flush();
    const err = card(root)!.querySelector(".nt-ft .err")!;
    expect(err.hidden).toBe(false);
    expect(err.getAttribute("role")).toBe("alert");
    expect(err.textContent).toBe("The test message did not arrive: the server answered 404 Not Found.");
    expect(doc.activeElement?.getAttribute("data-k")).toBe("card-connect");
  });

  it("Edit opens the set-up channel's form with its stored values and its secrets as kept only", async () => {
    seed();
    const { root } = setup();
    await flush();
    rowOf(root, "ntfy").querySelector("[data-k=ntfy-edit]")!.click();
    const el = card(root)!;
    expect(el.querySelector("h3")!.textContent).toBe("Edit ntfy");
    expect(ctl(root, "server").value).toBe("https://ntfy.sh");
    expect(ctl(root, "topic").value).toBe("");
    expect(texts(el).join(" ")).toContain("Stored. Leave empty to keep it.");
  });

  it("Cancel and Escape close the card without a request and put the focus back on the row's control", async () => {
    const { root, posts, handle } = setup();
    await flush();
    rowOf(root, "email").querySelector("[data-k=email-set-up]")!.click();
    type(ctl(root, "user"), "me@example.com");
    expect(handle.unsaved()).toBe(true);
    // No discard question from the server: leaving is not held.
    expect(await handle.mayLeave("#/agenda")).toBe(true);
    card(root)!.querySelector("[data-k=card-cancel]")!.click();
    expect(card(root)).toBeNull();
    expect(handle.unsaved()).toBe(false);
    expect(doc.activeElement?.getAttribute("data-k")).toBe("email-set-up");
    rowOf(root, "email").querySelector("[data-k=email-set-up]")!.click();
    doc.key("Escape");
    expect(card(root)).toBeNull();
    expect(doc.activeElement?.getAttribute("data-k")).toBe("email-set-up");
    expect(posts).toEqual([]);
  });

  it("the card keeps what was typed across a redraw (a settings event), and leaving the route drops it", async () => {
    const { root, handle } = setup();
    await flush();
    rowOf(root, "email").querySelector("[data-k=email-set-up]")!.click();
    type(ctl(root, "user"), "me@example.com");
    handle.setting();
    await flush();
    expect(ctl(root, "user").value).toBe("me@example.com");
    const input = ctl(root, "user");
    handle.leave();
    expect(input.value).toBe("");
  });

  it("a channels answer that failed: the load-failed card with Retry", async () => {
    let fail = true;
    const { root } = setup({
      view: async () => {
        if (fail) throw new ApiError(500, "");
        return channelsAnswer();
      },
    });
    await flush();
    expect(texts(root.querySelector(".sbody")!)).toContain(VIEW_WORDS.loading.retry);
    fail = false;
    root.querySelector("[data-k=retry]")!.click();
    await flush();
    expect(root.querySelector(".nt-list")).not.toBeNull();
  });
});
