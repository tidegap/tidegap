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

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { mockGridFeed, TaskStore } from "@tidegap/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { writeLast } from "../src/channels/emit.js";
import { writeSecrets } from "../src/channels/secrets.js";
import { LISTENER_META_KEY } from "../src/channels/serve.js";
import { handleApi, type ApiContext } from "../src/ui/api.js";
import { ClientRegistry } from "../src/ui/clients.js";
import { Integrations } from "../src/ui/integrations.js";
import { WORDS } from "../src/ui/views/words.js";
import { startFakeTelegram, type FakeTelegram } from "../../core-ts/test/fixtures/fake-telegram.js";
import { doc, FakeEl, installNextDom, texts, win } from "./fixtures/next-dom.js";

installNextDom();

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const settings = (await import("../ui/next/settings.js")) as Any;
const { BOOT_WORDS } = (await import("../ui/next/boot-words.js")) as Any;
const { ApiError } = (await import("../ui/next/api.js")) as Any;
const { qrSvg } = (await import("../ui/next/telegram.js")) as Any;
const { QrCode } = (await import("../ui/next/qr.js")) as Any;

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

  it("Telegram's row shows its state; Set up opens Telegram's card in the card's place", async () => {
    const { root } = setup();
    await flush();
    const row = rowOf(root, "telegram");
    expect(row.querySelector(".nm")!.textContent).toContain("Telegram");
    row.querySelector(".ac .btn")!.click();
    expect(card(root)!.getAttribute("data-card")).toBe("telegram");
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

// ── Telegram ─────────────────────────────────────────────────────────────

/** The page's requests answered by the real server (handleApi), refusals as the page's ApiError. */
async function realPost(path: string, body: Any) {
  const out = await handleApi(server, "POST", path, new URLSearchParams(), body ?? {});
  if (out.status >= 400) {
    const b = out.body as Any;
    throw new ApiError(out.status, typeof b?.error === "string" ? b.error : "", { code: b?.code, field: b?.field, body: b });
  }
  return out.body;
}

const CHAT_ID = 777001;
/** A paired chat with its token and, when given, the listener's heartbeat. */
function pairTelegram(listener?: Record<string, unknown>) {
  writeFileSync(join(dir, "env"), `TIDEGAP_TELEGRAM_BOT_TOKEN=${BOT_TOKEN}\n`);
  store.insertChannel({ id: `telegram-${CHAT_ID}`, kind: "telegram", enabled: true, events: ["task_done", "task_failed", "not_ready"], config: { chat_id: CHAT_ID, label: "@lena_k", quiet: "night" }, createdAt: new Date().toISOString() });
  if (listener) store.setMeta(LISTENER_META_KEY, JSON.stringify(listener));
}
const running = () => ({ at: new Date().toISOString(), state: "ok" });
const tgCard = (root: FakeEl) => root.querySelector("[data-card=telegram]");
const tgEntry = async () => (await channelsAnswer()).channels.find((c: Any) => c.kind === "telegram");
const openTg = (root: FakeEl) => rowOf(root, "telegram").querySelector("[data-k=telegram-open]")!.click();

/** The SVG's dark rects back into a grid of modules (quiet zone of 4 taken off). */
function modulesOf(svg: FakeEl, n: number): boolean[][] {
  const grid = Array.from({ length: n }, () => Array<boolean>(n).fill(false));
  for (const r of svg.querySelectorAll("rect")) {
    if (r.getAttribute("fill") !== "#000000") continue;
    const x = Number(r.getAttribute("x")) - 4;
    const y = Number(r.getAttribute("y")) - 4;
    for (let i = 0; i < Number(r.getAttribute("width")); i++) grid[y]![x + i] = true;
  }
  return grid;
}

describe("Settings › Notifications: Telegram", () => {
  it("the QR code is drawn in the page from the link: every module of the encoder, the quiet zone and a white plate, no image", () => {
    // Known codes at level M: a 37-character link is a version 3 symbol (29 modules a side), a 44-character one version 4 (33).
    for (const [link, version, size] of [["https://t.me/tg_test_bot?start=123456", 3, 29], ["https://t.me/river_tidegap_bot?start=482913", 4, 33]] as const) {
      const qr = QrCode.encodeText(link, QrCode.Ecc.MEDIUM);
      expect([qr.version, qr.size]).toEqual([version, size]);
      const svg = qrSvg(link) as FakeEl;
      expect(svg.tagName.toLowerCase()).toBe("svg");
      expect(svg.getAttribute("viewBox")).toBe(`0 0 ${size + 8} ${size + 8}`);
      const plate = svg.querySelectorAll("rect")[0]!;
      expect([plate.getAttribute("width"), plate.getAttribute("fill")]).toEqual([String(size + 8), "#ffffff"]);
      const grid = modulesOf(svg, qr.size);
      for (let y = 0; y < qr.size; y++) for (let x = 0; x < qr.size; x++) expect(grid[y]![x], `${x},${y}`).toBe(qr.getModule(x, y));
      // The three finders: a dark 7x7 ring, a light ring, a dark 3x3 centre.
      for (const [ox, oy] of [[0, 0], [qr.size - 7, 0], [0, qr.size - 7]] as const)
        for (let y = 0; y < 7; y++) for (let x = 0; x < 7; x++) expect(grid[oy + y]![ox + x]).toBe(Math.max(Math.abs(x - 3), Math.abs(y - 3)) !== 2);
      expect(svg.querySelectorAll("image").length).toBe(0);
    }
  });

  it("the token step: the three steps as a named list with Copy on @BotFather, one native password field; Connect sends the token once, then pairing; nothing typed stays", async () => {
    const { root, posts, toasts, views } = setup({ post: realPost });
    await flush();
    rowOf(root, "telegram").querySelector("[data-k=telegram-set-up]")!.click();
    const el = tgCard(root)!;
    const a = await tgEntry();
    expect(el.querySelector("h3")!.textContent).toBe("Telegram");
    const ol = el.querySelector("ol")!;
    expect(ol.getAttribute("aria-labelledby")).toBe(el.querySelector("h3")!.getAttribute("id"));
    expect(ol.querySelectorAll("li").map((li) => li.textContent.replace("Copy", ""))).toEqual(a.token.steps.map((s: Any) => s.text));
    expect(ol.querySelector("li .cpy")!.textContent).toContain("@BotFather");
    const inp = el.querySelector("[data-k=f-token]")!;
    expect([inp.getAttribute("type"), inp.getAttribute("autocomplete")]).toEqual(["password", "off"]);
    expect(el.querySelector(`label[for=${inp.getAttribute("id")}]`)!.textContent).toBe(a.token.field.label);
    expect(doc.activeElement).toBe(inp);
    type(inp, BOT_TOKEN);
    el.querySelector("form")!.fire("submit");
    el.querySelector("form")!.fire("submit");
    await flush(40);
    expect(posts.map((p) => p[0])).toEqual(["/api/integrations/telegram/token", "/api/integrations/telegram/pair"]);
    expect(posts[0]![1]).toEqual({ token: BOT_TOKEN });
    expect(toasts.map((t) => t.text)).toEqual([a.token.connect.done]);
    expect(views.filter((v) => v === "channels").length).toBeGreaterThanOrEqual(2);
    // Pairing now; the token is nowhere on the page, in a field or a toast.
    expect(tgCard(root)!.querySelector("[data-k=tg-code]")!.textContent).toBe("482 913");
    expect(inp.value).toBe("");
    const left = [...texts(root), ...root.querySelectorAll("input").map((i) => i.value), ...toasts.map((t) => t.text)].join(" ");
    expect(left).not.toContain(BOT_TOKEN);
    expect(left).toContain("token ends in");
  });

  it("a refused token shows the server's sentence at the field, marks it and takes the focus; what was typed stays to be fixed", async () => {
    const { root, posts } = setup({ post: realPost });
    await flush();
    rowOf(root, "telegram").querySelector("[data-k=telegram-set-up]")!.click();
    type(tgCard(root)!.querySelector("[data-k=f-token]")!, "999999:ZZwrongWrongWrongWrongWrongWrong12");
    tgCard(root)!.querySelector("form")!.fire("submit");
    await flush(40);
    expect(posts.map((p) => p[0])).toEqual(["/api/integrations/telegram/token"]);
    const inp = tgCard(root)!.querySelector("[data-k=f-token]")!;
    expect(inp.getAttribute("aria-invalid")).toBe("true");
    const err = tgCard(root)!.querySelector(".err")!;
    expect(err.textContent).toBe("Token not accepted by Telegram. Copy it again from @BotFather.");
    expect(inp.getAttribute("aria-describedby")!.split(" ")).toContain(err.getAttribute("id"));
    expect(doc.activeElement).toBe(inp);
    expect(inp.value).toBe("999999:ZZwrongWrongWrongWrongWrongWrong12");
    // Cancel closes the card and empties the field.
    tgCard(root)!.querySelector("[data-k=tg-cancel]")!.click();
    expect(tgCard(root)).toBeNull();
    expect(inp.value).toBe("");
  });

  it("pairing: the QR code, the code, the command and the link with Copy, Open in Telegram and Cancel, the time left as a timer that is not read out", async () => {
    writeFileSync(join(dir, "env"), `TIDEGAP_TELEGRAM_BOT_TOKEN=${BOT_TOKEN}\n`);
    await realPost("/api/integrations/telegram/pair", {});
    const { root, posts } = setup({ post: realPost });
    await flush(30);
    openTg(root);
    const a = await tgEntry();
    const el = tgCard(root)!;
    const p = a.pairing;
    expect(el.querySelector(".sdot")!.textContent).toMatch(new RegExp(`^${a.state_label} · (10:00|9:5\\d) left$`));
    const timer = el.querySelector("[role=timer]")!;
    expect(timer.getAttribute("aria-live")).toBeNull();
    expect(el.querySelector(".qr svg")).not.toBeNull();
    const chips = el.querySelectorAll(".nt-pcol .cpy").map((c) => c.firstElementChild!.textContent);
    expect(chips).toEqual([p.command.value, p.link.text]);
    expect(el.querySelector("[data-k=tg-open]")!.getAttribute("href")).toBe(p.open.href);
    el.querySelector("[data-k=telegram-cancel]")!.click();
    await flush(30);
    expect(posts.map((x) => x[0])).toEqual(["/api/integrations/telegram/pair/cancel"]);
  });

  it("the countdown counts to the server's deadline and at zero reads the answer again once; leaving the section and the route clears its timer", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    try {
      const expires = new Date(Date.now() + 3_000).toISOString();
      const pairing = { intro: "i", code: { label: "Code", value: "482913", text: "482 913" }, command: { label: "Command", value: "/pair 482913" }, link: { label: "Link", value: "https://t.me/b?start=482913", text: "t.me/b?start=482913" }, open: { label: "Open in Telegram", href: "https://t.me/b?start=482913" }, copy: "Copy", countdown: { expires_at: expires, seconds_left: 3, line: "{t} left" } };
      const answer = async () => {
        const a = await channelsAnswer();
        const i = a.channels.findIndex((c: Any) => c.kind === "telegram");
        a.channels[i] = { ...a.channels[i], state: "pairing", state_label: "Waiting for Telegram", tone: "warn", token: null, pairing, acts: { cancel: { label: "Cancel", state: { allowed: true }, method: "POST", path: "/api/integrations/telegram/pair/cancel" } } };
        return a;
      };
      const { root, views, handle } = setup({ view: answer });
      await flush();
      openTg(root);
      const timer = () => tgCard(root)!.querySelector("[role=timer]")!.textContent;
      expect(timer()).toBe("0:03 left");
      expect(vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(1_000);
      expect(timer()).toBe("0:02 left");
      const before = views.length;
      vi.advanceTimersByTime(2_000);
      await flush();
      // One read at zero; the page draws what the server says (still waiting here), not "expired" of its own.
      expect(views.length).toBe(before + 1);
      // While the server still holds that deadline: a read every 3 s, five in all.
      vi.advanceTimersByTime(3_000);
      await flush();
      expect(views.length).toBe(before + 2);
      for (let i = 0; i < 10; i++) {
        vi.advanceTimersByTime(3_000);
        await flush();
      }
      expect(views.length).toBe(before + 5);
      expect(tgCard(root)!.querySelector(".sdot")!.textContent).toBe("Waiting for Telegram · 0:00 left");
      // A new deadline: the timer runs again; the route leaves (as the app stops): no timer is left.
      pairing.countdown = { expires_at: new Date(Date.now() + 60_000).toISOString(), seconds_left: 60, line: "{t} left" };
      handle.setting();
      await flush();
      expect(vi.getTimerCount()).toBe(1);
      handle.leave();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("another settings section drops the countdown's timer", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      writeFileSync(join(dir, "env"), `TIDEGAP_TELEGRAM_BOT_TOKEN=${BOT_TOKEN}\n`);
      await realPost("/api/integrations/telegram/pair", {});
      const { root, ctx, handle } = setup();
      await flush(30);
      openTg(root);
      expect(vi.getTimerCount()).toBe(1);
      ctx.route.section = "general";
      handle.setting();
      await flush(30);
      expect(tgCard(root)).toBeNull();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("pairing that expired on the server: at zero the page reads the answer and shows the server's sentence with Connect", async () => {
    await server.integrations!.close();
    server.integrations = new Integrations({ store, dbPath: join(dir, "queue.db"), envFile: join(dir, "env"), secretsFile: join(dir, "channel-secrets.json"), apiBase: tg.baseUrl, installListener: () => {}, platform: "linux", home: dir, uiPorts: () => [], pair: { code: "482913", pollTimeoutS: 1, timeoutMs: 1_200 } } as Any);
    writeFileSync(join(dir, "env"), `TIDEGAP_TELEGRAM_BOT_TOKEN=${BOT_TOKEN}\n`);
    await realPost("/api/integrations/telegram/pair", {});
    const { root, views } = setup({ post: realPost });
    await flush(30);
    openTg(root);
    expect(tgCard(root)!.querySelector("[role=timer]")).not.toBeNull();
    const before = views.length;
    await new Promise((r) => setTimeout(r, 4_000));
    await flush(30);
    expect(views.length).toBeGreaterThan(before);
    const el = tgCard(root)!;
    expect(el.querySelector(".call b")!.textContent).toBe("No code arrived within 10 minutes. Press Connect to get a new code.");
    expect(el.querySelector("[data-k=telegram-pair]")!.textContent).toBe("Connect");
    expect(el.querySelector("[role=timer]")).toBeNull();
  });

  it("paired: who with, commands and the last message as the server words them, its events and quiet hours, its acts, the avatar link", async () => {
    pairTelegram(running());
    const { root } = setup();
    await flush(30);
    const a = await tgEntry();
    expect(rowOf(root, "telegram").querySelector(".sdot.o")!.textContent).toBe("Connected");
    openTg(root);
    const el = tgCard(root)!;
    expect(texts(el.querySelector(".kv")!)).toEqual([a.bot.label, a.bot.value, a.paired_with.label, a.paired_with.value, a.commands.label, a.commands.value, a.last.label, a.last.value]);
    expect(el.querySelectorAll(".evc button").map((b) => [b.textContent, b.getAttribute("aria-pressed")])).toEqual(a.events.map((e: Any) => [e.label, String(e.on)]));
    expect(el.querySelector("input[role=switch]")!.checked).toBe(true);
    expect(el.querySelectorAll(".nt-acts .btn").map((b) => b.textContent)).toEqual(["Send test message", "Change token…", "Disconnect…"]);
    expect(el.querySelector("[data-k=telegram-disconnect]")!.classList.contains("dng")).toBe(true);
    const av = el.querySelector(".nt-av a")!;
    expect([av.getAttribute("href"), av.textContent]).toEqual([a.avatar.href, a.avatar.link]);
    expect(el.querySelector(".nt-av")!.textContent).toBe(`${a.avatar.before} ${a.avatar.link}${a.avatar.after}`);
  });

  it("Disconnect asks with the server's words and its option, not ticked; Keep sends nothing; ticked, the body asks to delete the token", async () => {
    pairTelegram(running());
    const { root, posts } = setup({ post: async () => ({}) });
    await flush(30);
    openTg(root);
    tgCard(root)!.querySelector("[data-k=telegram-disconnect]")!.click();
    await flush();
    let dlg = doc.body.querySelector(".dlg")!;
    expect(texts(dlg)).toEqual(["Disconnect Telegram?", "Tidegap stops sending to @river_tidegap_bot and stops reading its commands.", "Also delete the bot token", "You will need a token from @BotFather to connect again.", "Keep", "Disconnect"]);
    const box = dlg.querySelector("input[type=checkbox]")!;
    expect(box.checked).toBe(false);
    dlg.querySelectorAll("button")[0]!.click();
    await flush();
    expect(posts).toEqual([]);
    tgCard(root)!.querySelector("[data-k=telegram-disconnect]")!.click();
    await flush();
    doc.body.querySelector(".dlg")!.querySelectorAll("button").at(-1)!.click();
    await flush();
    expect(posts.at(-1)).toEqual(["/api/integrations/telegram/disconnect", {}]);
    tgCard(root)!.querySelector("[data-k=telegram-disconnect]")!.click();
    await flush();
    dlg = doc.body.querySelector(".dlg")!;
    dlg.querySelector("input[type=checkbox]")!.checked = true;
    dlg.querySelectorAll("button").at(-1)!.click();
    await flush();
    expect(posts.at(-1)).toEqual(["/api/integrations/telegram/disconnect", { forget_token: true }]);
  });

  it("Change token asks first on a paired bot (Keep keeps the card as it was, Change token opens the token step); Remove token asks with its words", async () => {
    pairTelegram(running());
    const { root, posts } = setup();
    await flush(30);
    openTg(root);
    tgCard(root)!.querySelector("[data-k=telegram-change-token]")!.click();
    await flush();
    expect(texts(doc.body.querySelector(".dlg")!)).toEqual(["Change the bot token?", "A token of another bot ends the pairing with this chat; you then pair again.", "Keep", "Change token"]);
    doc.body.querySelector(".dlg")!.querySelectorAll("button")[0]!.click();
    await flush();
    expect(tgCard(root)!.querySelector("[data-k=f-token]")).toBeNull();
    tgCard(root)!.querySelector("[data-k=telegram-change-token]")!.click();
    await flush();
    doc.body.querySelector(".dlg")!.querySelectorAll("button").at(-1)!.click();
    await flush();
    expect(tgCard(root)!.querySelector("[data-k=f-token]")).not.toBeNull();
    expect(posts).toEqual([]);
  });

  it("a saved token with no chat: Connect (pair), Change token without a question, Remove token asks with the server's words", async () => {
    writeFileSync(join(dir, "env"), `TIDEGAP_TELEGRAM_BOT_TOKEN=${BOT_TOKEN}\n`);
    const { root, posts } = setup({ post: async () => ({}) });
    await flush(30);
    openTg(root);
    const el = tgCard(root)!;
    expect(el.querySelectorAll(".nt-acts .btn").map((b) => b.textContent)).toEqual(["Connect", "Change token…", "Remove token…"]);
    el.querySelector("[data-k=telegram-remove-token]")!.click();
    await flush();
    expect(texts(doc.body.querySelector(".dlg")!)).toEqual(["Remove the bot token?", "Tidegap deletes the saved token. You will need a token from @BotFather to connect again.", "Keep", "Remove token"]);
    doc.body.querySelector(".dlg")!.querySelectorAll("button").at(-1)!.click();
    await flush();
    expect(posts).toEqual([["/api/integrations/telegram/disconnect", { forget_token: true }]]);
    tgCard(root)!.querySelector("[data-k=telegram-change-token]")!.click();
    await flush();
    expect(doc.body.querySelector(".dlg")).toBeNull();
    expect(tgCard(root)!.querySelector("[data-k=f-token]")).not.toBeNull();
  });

  it("another reader: the problem in the row and in the card with Check again (reads again, sends nothing) and Change token", async () => {
    pairTelegram({ at: new Date().toISOString(), state: "ok", conflict_at: new Date().toISOString() });
    const { root, posts, views } = setup();
    await flush(30);
    const row = rowOf(root, "telegram");
    expect(row.querySelector(".sdot.f")!.textContent).toBe("Problem");
    expect(texts(row).join(" ")).toContain("Another program reads this bot's messages.");
    openTg(root);
    const call = tgCard(root)!.querySelector(".call")!;
    expect(call.querySelector("b")!.textContent).toBe("Another program reads this bot's messages.");
    expect(call.querySelectorAll(".btn").map((b) => b.textContent)).toEqual(["Check again", "Change token…"]);
    const before = views.length;
    call.querySelector("[data-k=telegram-p0-check_again]")!.click();
    await flush(30);
    expect(views.length).toBe(before + 1);
    expect(posts).toEqual([]);
  });

  it("listener off: Start listener sends its request and toasts the server's words; refused token and the manual case show their sentences", async () => {
    pairTelegram({ at: new Date(Date.now() - 60 * 60_000).toISOString(), state: "ok" });
    const { root, posts, toasts } = setup({ post: async () => ({}) });
    await flush(30);
    openTg(root);
    const call = tgCard(root)!.querySelector(".call")!;
    expect(call.querySelector("b")!.textContent).toBe("Commands do not work: the listener is not running.");
    call.querySelector("[data-k=telegram-p0-start_listener]")!.click();
    await flush(30);
    expect(posts).toEqual([["/api/integrations/telegram/listener/start", undefined]]);
    expect(toasts.at(-1)).toEqual({ text: "Listener started." });
    store.setMeta(LISTENER_META_KEY, JSON.stringify({ at: new Date().toISOString(), state: "unauthorized" }));
    const unauthorized = await tgEntry();
    expect(unauthorized.problems[0].text).toBe("Telegram refused this token.");
  });

  it("offline: Telegram's writes are visible, disabled, with the offline reason; nothing is sent", async () => {
    pairTelegram(running());
    const { root, posts } = setup({ offline: true });
    await flush(30);
    openTg(root);
    const test = tgCard(root)!.querySelector("[data-k=telegram-test]")!;
    expect(test.getAttribute("aria-disabled")).toBe("true");
    expect(texts(test.parentNode!)).toContain(BOOT_WORDS.offline_reason);
    test.click();
    await flush();
    expect(posts).toEqual([]);
  });
});

/**
 * Settings › Browser extension (ui/next/tokens-section.js), drawn from the
 * server's own tokens answer (`GET /api/view/tokens` through handleApi over
 * a client registry in a temp folder); Create and Revoke go through
 * handleApi too. The new token is shown once: after Done, a route that
 * leaves or a read of the list it is in no element, toast or refusal.
 */
describe("Settings › Browser extension", () => {
  function registry(): Any {
    const reg = new ClientRegistry(dir);
    server.clients = reg;
    return reg;
  }

  /** Every text and field value under `el`. */
  function everything(el: FakeEl): string {
    const out: string[] = [];
    for (const n of [el, ...el.all()]) {
      out.push(String((n as Any).value ?? ""));
      for (const v of Object.values((n as Any).attrs ?? {})) out.push(String(v));
    }
    out.push(el.textContent);
    return out.join("\n");
  }

  function setupTokens({ caller = "page", offline = false, clipboard }: Any = {}) {
    server.caller = caller;
    const root = new FakeEl("div");
    doc.body.append(root);
    const views: string[] = [];
    const posts: Any[] = [];
    const toasts: Any[] = [];
    const refused: Any[] = [];
    const answers: Any[] = [];
    const state = { offline };
    const prev = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    if (clipboard) Object.defineProperty(globalThis, "navigator", { configurable: true, value: { clipboard } });
    const ctx: Any = {
      words: VIEW_WORDS,
      route: { view: "settings", section: "extension", pane: null, query: "" },
      offline: () => state.offline,
      refused: (label: string, err: Error) => refused.push([label, err.message]),
      toasts: { show: (t: Any) => (toasts.push(t), { dismiss: () => {} }) },
      setHeader: () => {},
      api: {
        view: async (name: string) => {
          views.push(name);
          // A fresh answer each read, as from the server.
          if (name === "settings") return { title: "Settings", nav: structuredClone(NAV), general: null, region: null, limits: null };
          const out = await handleApi(server, "GET", `/api/view/${name}`, new URLSearchParams("tz=Europe/Paris"));
          return out.body;
        },
        post: async (path: string, body: Any) => {
          posts.push([path, structuredClone(body)]);
          const out = await handleApi(server, "POST", path, new URLSearchParams(), body ?? {});
          answers.push(out.body);
          if (out.status >= 400) throw new ApiError(out.status, (out.body as Any).error, { body: out.body });
          return out.body;
        },
      },
    };
    const handle = settings.render(root, VIEW_WORDS, ctx);
    const restore = () => {
      if (prev) Object.defineProperty(globalThis, "navigator", prev);
    };
    return { root, handle, ctx, views, posts, toasts, refused, answers, state, restore };
  }

  const nameField = (root: FakeEl) => root.querySelector("[data-k=tk-name]")!;
  const submit = (root: FakeEl) => root.querySelector(".tk-cn form")!.fire("submit");
  const newCard = (root: FakeEl) => root.querySelector(".tk-new");

  it("the server's tokens in its order with their lines; a revoked one stays listed, grey, with no Revoke; no token or hash anywhere", async () => {
    const reg = registry();
    const now = Date.now();
    const { client: chrome } = reg.add({ name: "Chrome on this Mac", kind: "extension" }, new Date(now - 2 * 86_400_000));
    reg.add({ name: "Tidegap for Mac", kind: "macos" }, new Date(now - 20 * 86_400_000));
    const { client: old } = reg.add({ name: "Firefox on the old laptop", kind: "extension" }, new Date(now - 30 * 86_400_000));
    reg.revoke(old.id, new Date(now - 6 * 86_400_000));
    const hashes = JSON.stringify(JSON.parse(readFileSync(join(dir, "ui-clients.json"), "utf8")));
    const { root } = setupTokens();
    await flush(30);
    const a = (await handleApi(server, "GET", "/api/view/tokens", new URLSearchParams("tz=Europe/Paris"))).body as Any;
    expect(root.querySelector(".sbody h2")!.textContent).toBe(a.title);
    expect(root.querySelector(".sbody .nt-main .hint")!.textContent).toBe(a.intro);
    const rows = root.querySelectorAll(".tk .chrow");
    expect(rows.map((r) => r.getAttribute("data-row"))).toEqual(a.tokens.map((t: Any) => t.id));
    expect(rows.map((r) => r.querySelector(".nt-b .hint")!.textContent)).toEqual(a.tokens.map((t: Any) => t.line));
    expect(rows[0]!.querySelector(`[data-k=rv-${chrome.id}]`)!.textContent).toBe("Revoke…");
    expect(rows[2]!.classList.contains("rvk")).toBe(true);
    expect(texts(rows[2]!.querySelector(".nm")!)).toEqual(["Firefox on the old laptop", "Revoked"]);
    expect(rows[2]!.querySelector("button")).toBeNull();
    expect(root.querySelector(".tk-cn h4")!.textContent).toBe(a.connect.title);
    expect(root.querySelector(".tk-cn label")!.textContent).toBe(a.connect.name_label);
    expect(nameField(root).getAttribute("placeholder")).toBe(a.connect.name_placeholder);
    expect(nameField(root).getAttribute("maxlength")).toBe(String(a.connect.name_max));
    const all = everything(root);
    for (const sha of hashes.match(/[0-9a-f]{64}/g) ?? []) expect(all).not.toContain(sha);
    expect(all).not.toContain("tgc_");
  });

  it("no token yet: the server's empty sentence and the connect form", async () => {
    registry();
    const { root } = setupTokens();
    await flush(30);
    expect(root.querySelector(".tk-empty")!.textContent).toBe("No access token yet. Connect the browser extension below.");
    expect(root.querySelector("[data-k=tk-create]")!.textContent).toBe("Create access token");
  });

  it("create, copy, done: one request per press, the token shown once in its box, focused and named; after Done it is gone from the page", async () => {
    const reg = registry();
    const written: string[] = [];
    const { root, posts, answers, toasts, refused, restore } = setupTokens({ clipboard: { writeText: async (t: string) => void written.push(t) } });
    try {
      await flush(30);
      type(nameField(root), "Edge on this Mac");
      submit(root);
      submit(root);
      await flush(30);
      expect(posts).toEqual([["/api/clients", { kind: "extension", name: "Edge on this Mac" }]]);
      const token = answers[0].token as string;
      expect(token.startsWith("tgc_")).toBe(true);
      const card = newCard(root)!;
      const box = card.querySelector("[data-k=tk-token]")!;
      expect(box.tagName.toLowerCase()).toBe("textarea");
      expect(box.hasAttribute("readonly")).toBe(true);
      expect(box.value).toBe(token);
      expect(doc.activeElement).toBe(box);
      const title = card.querySelector("h3")!;
      expect(box.getAttribute("aria-labelledby")).toBe(title.getAttribute("id"));
      expect(title.textContent).toBe("Access token for “Edge on this Mac”");
      expect(card.querySelector(".call")!.textContent).toBe("Shown only now. Copy it and paste it into the extension's options, under Access token.");
      expect(card.querySelectorAll("ol li").map((li) => li.textContent)).toEqual(["Click the Tidegap icon in the browser toolbar, then Options.", "Paste the token, press Save, then Test connection."]);
      // The token is the box's value only: no text node, attribute, toast or refusal holds it.
      expect(root.textContent).not.toContain(token);
      for (const el of root.all()) for (const v of Object.values((el as Any).attrs ?? {})) expect(String(v)).not.toContain(token);
      // The list shows the new token's row, never the token; the name field is empty again.
      const row = root.querySelector(`[data-row=${reg.list()[0].id}]`)!;
      expect(row.querySelector(".nm")!.textContent).toBe("Edge on this Mac");
      expect(nameField(root).value).toBe("");
      card.querySelector("[data-k=tk-copy]")!.click();
      await flush();
      expect(written).toEqual([token]);
      expect(texts(card)).toContain("Copied.");
      card.querySelector("[data-k=tk-done]")!.click();
      await flush();
      expect(newCard(root)).toBeNull();
      expect(box.value).toBe("");
      expect(everything(root)).not.toContain(token);
      expect(everything(doc.body)).not.toContain(token);
      expect(JSON.stringify([toasts, refused, win.location.hash])).not.toContain(token);
      expect(doc.activeElement?.getAttribute("data-k")).toBe("tk-name");
    } finally {
      restore();
    }
  });

  it("a failed copy leaves the token in its box, selected and focused, with no copied word", async () => {
    registry();
    const { root, restore } = setupTokens({ clipboard: { writeText: async () => Promise.reject(new Error("denied")) } });
    try {
      await flush(30);
      type(nameField(root), "Edge");
      submit(root);
      await flush(30);
      const card = newCard(root)!;
      const box = card.querySelector("[data-k=tk-token]")!;
      card.querySelector("[data-k=tk-copy]")!.click();
      await flush();
      expect(doc.activeElement).toBe(box);
      expect(box.value.startsWith("tgc_")).toBe(true);
      expect(texts(card)).not.toContain("Copied.");
    } finally {
      restore();
    }
  });

  it("leaving the route, or a new read of the list, drops the token; while shown the browser's own leave prompt is kept", async () => {
    registry();
    const first = setupTokens();
    await flush(30);
    type(nameField(first.root), "Edge");
    submit(first.root);
    await flush(30);
    const box = newCard(first.root)!.querySelector("[data-k=tk-token]")!;
    const token = first.answers[0].token as string;
    expect(first.handle.unsaved()).toBe(true);
    // No server words to ask before an in-page route: the route goes.
    expect(first.handle.mayLeave).toBeUndefined();
    first.handle.leave();
    expect(box.value).toBe("");
    expect(everything(first.root)).not.toContain(token);
    doc.body.replaceChildren();

    const second = setupTokens();
    await flush(30);
    type(nameField(second.root), "Edge 2");
    submit(second.root);
    await flush(30);
    const box2 = newCard(second.root)!.querySelector("[data-k=tk-token]")!;
    expect(box2.value.startsWith("tgc_")).toBe(true);
    // The frame reads the settings answer again (a settings event): the list is read again and the token goes.
    second.handle.setting();
    await flush(30);
    expect(newCard(second.root)).toBeNull();
    expect(box2.value).toBe("");
    expect(second.handle.unsaved()).toBe(false);
  });

  it("a refused name shows the server's sentence at the field, marked and focused; nothing is made", async () => {
    const reg = registry();
    const { root, posts } = setupTokens();
    await flush(30);
    submit(root);
    await flush(30);
    expect(posts).toHaveLength(1);
    const f = nameField(root);
    expect(f.getAttribute("aria-invalid")).toBe("true");
    const err = root.querySelector(".tk-cn .err")!;
    expect(err.textContent).toBe("name must be 1 to 64 characters");
    expect(f.getAttribute("aria-describedby")).toContain(err.getAttribute("id"));
    expect(doc.activeElement).toBe(f);
    expect(newCard(root)).toBeNull();
    expect(reg.list()).toEqual([]);
  });

  it("Revoke asks with the server's words; Keep sends nothing; Revoke removes the row, toasts the server's words and moves the focus", async () => {
    const reg = registry();
    const { client: a1 } = reg.add({ name: "Chrome on this Mac", kind: "extension" });
    const { client: a2 } = reg.add({ name: "Edge on this Mac", kind: "extension" });
    const { root, posts, toasts } = setupTokens();
    await flush(30);
    root.querySelector(`[data-k=rv-${a1.id}]`)!.click();
    await flush();
    let dlg = doc.body.querySelector(".dlg")!;
    expect(dlg.querySelector("h3")!.textContent).toBe("Revoke “Chrome on this Mac”?");
    expect(dlg.querySelector("p")!.textContent).toBe("Its access token stops working on its next request. To use the extension again, connect it again for a new token.");
    expect(dlg.querySelectorAll("button").map((b) => b.textContent)).toEqual(["Keep", "Revoke"]);
    dlg.querySelectorAll("button")[0]!.click();
    await flush();
    expect(posts).toEqual([]);
    expect(reg.list()).toHaveLength(2);
    root.querySelector(`[data-k=rv-${a1.id}]`)!.click();
    await flush();
    dlg = doc.body.querySelector(".dlg")!;
    dlg.querySelectorAll("button").at(-1)!.click();
    await flush(30);
    expect(posts).toEqual([[`/api/clients/${a1.id}/revoke`, undefined]]);
    expect(toasts.at(-1)).toEqual({ text: "Revoked “Chrome on this Mac”." });
    expect(reg.list().map((c: Any) => c.id)).toEqual([a2.id]);
    expect(root.querySelector(`[data-k=rv-${a1.id}]`)).toBeNull();
    // The revoked one stays listed, grey, at the end.
    expect(root.querySelectorAll(".tk .chrow").map((r) => r.getAttribute("data-row"))).toEqual([a2.id, a1.id]);
    expect(doc.activeElement?.getAttribute("data-k")).toBe(`rv-${a2.id}`);
  });

  it("the Mac window: Create and Revoke are visible, grey, with the server's reason; pressing them sends nothing", async () => {
    const reg = registry();
    const { client } = reg.add({ name: "Chrome on this Mac", kind: "extension" });
    const { root, posts } = setupTokens({ caller: "macos" });
    await flush(30);
    const reason = "Works in a browser only: this window uses the Mac app's own access. Open the page from tidegap ui in your browser.";
    const create = root.querySelector("[data-k=tk-create]")!;
    expect(create.getAttribute("aria-disabled")).toBe("true");
    const why = root.querySelector(`#${create.getAttribute("aria-describedby")}`)!;
    expect(why.textContent).toBe(reason);
    expect(nameField(root).getAttribute("aria-disabled")).toBe("true");
    const rv = root.querySelector(`[data-k=rv-${client.id}]`)!;
    expect(rv.getAttribute("aria-disabled")).toBe("true");
    expect(texts(root.querySelector(`[data-row=${client.id}]`)!)).toContain(reason);
    create.click();
    submit(root);
    rv.click();
    await flush(30);
    expect(posts).toEqual([]);
    expect(doc.body.querySelector(".dlg")).toBeNull();
  });

  it("offline: Create and Revoke are visible, disabled, with the offline reason; nothing is sent", async () => {
    const reg = registry();
    reg.add({ name: "Chrome on this Mac", kind: "extension" });
    const { root, posts } = setupTokens({ offline: true });
    await flush(30);
    expect(root.querySelector("[data-k=tk-create]")!.getAttribute("aria-disabled")).toBe("true");
    expect(texts(root.querySelector(".tk-cn")!)).toContain(BOOT_WORDS.offline_reason);
    submit(root);
    await flush(30);
    expect(posts).toEqual([]);
  });
});
