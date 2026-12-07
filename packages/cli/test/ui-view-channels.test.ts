/**
 * `GET /api/view/channels` and `POST /api/view/telegram-events` (redesign
 * U40): Settings › Notifications worded on the server, against the fake
 * Telegram API and channels seeded in a temporary ledger. Nothing here sends
 * to a real service; every answer is scanned for each seeded secret.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { mockGridFeed, TaskStore } from "@tidegap/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { writeLast } from "../src/channels/emit.js";
import { writeSecrets } from "../src/channels/secrets.js";
import { LISTENER_META_KEY } from "../src/channels/serve.js";
import { handleApi, type ApiContext } from "../src/ui/api.js";
import { Integrations } from "../src/ui/integrations.js";
import { startFakeTelegram, type FakeTelegram } from "../../core-ts/test/fixtures/fake-telegram.js";

const BANNED = [/\btick/i, /dispatcher/i, /daemon/i, /ledger/i, /\bmcp\b/i, /quota reset/i, /enqueued/i, /task id/i];
/** Sat 5 Dec 2026, 14:32 in Paris. */
const T0 = Date.parse("2026-12-05T13:32:00.000Z");
const MIN = 60_000;
const BOT_TOKEN = "123456:AAbbCCddEEffGGhhIIjjKKllMMnnOOwXyZ";
const CHAT_ID = 987_654_321;
const SLACK_URL = "https://hooks.slack.com/services/T0A3/B0B4/slackSecretPart9Q";
const WEBHOOK_URL = "https://hooks.river.example/notify/hookSecretPart7Z";
const NTFY_TOPIC = "tidegap-topicsecret42";
const SECRETS = [BOT_TOKEN, BOT_TOKEN.split(":")[1]!, String(CHAT_ID), "slackSecretPart9Q", "hookSecretPart7Z", NTFY_TOPIC];

describe("the channels view", () => {
  let dir: string;
  let store: TaskStore;
  let tg: FakeTelegram;
  let envFile: string;
  let secretsFile: string;
  let ctx: ApiContext;
  let now: number;
  let platform: NodeJS.Platform;

  const build = () => {
    ctx.integrations = new Integrations({
      store,
      dbPath: join(dir, "queue.db"),
      envFile,
      secretsFile,
      apiBase: tg.baseUrl,
      installListener: () => {},
      platform,
      home: dir,
      uiPorts: () => [],
      now: () => now,
      pair: { code: "482913", pollTimeoutS: 1 },
    });
  };

  beforeEach(async () => {
    // Pairing reads the wall clock for its deadline; the view reads `now`: both at T0.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0);
    dir = mkdtempSync(join(tmpdir(), "tidegap-view-channels-"));
    store = new TaskStore({ dbPath: join(dir, "queue.db") });
    envFile = join(dir, "env");
    secretsFile = join(dir, "channel-secrets.json");
    tg = await startFakeTelegram({ token: BOT_TOKEN, maxWaitMs: 50, botUsername: "river_tidegap_bot" });
    now = T0;
    platform = "linux";
    ctx = {
      store,
      dbPath: ":memory:",
      feed: mockGridFeed(),
      defaultRegion: "FR",
      quota: () => ({}),
      daemonStatus: () => "unknown",
      now: () => new Date(now),
      caller: "page",
    };
    build();
  });
  afterEach(async () => {
    await ctx.integrations?.close();
    store.close();
    await tg.close();
    rmSync(dir, { recursive: true, force: true });
    vi.useRealTimers();
  });

  const scan = (body: unknown) => {
    const text = JSON.stringify(body);
    for (const s of SECRETS) expect(text).not.toContain(s);
    for (const re of BANNED) expect(text).not.toMatch(re);
  };
  const view = async () => {
    const out = await handleApi(ctx, "GET", "/api/view/channels", new URLSearchParams("tz=Europe/Paris"));
    expect(out.status).toBe(200);
    scan(out.body);
    return out.body as Record<string, any>;
  };
  const entry = (body: Record<string, any>, kind: string) => (body.channels as Record<string, any>[]).find((c) => c.kind === kind)!;
  const pairTelegram = (listener?: Record<string, unknown>) => {
    writeFileSync(envFile, `TIDEGAP_TELEGRAM_BOT_TOKEN=${BOT_TOKEN}\n`);
    store.insertChannel({ id: `telegram-${CHAT_ID}`, kind: "telegram", enabled: true, events: ["task_done", "task_failed", "not_ready"], config: { chat_id: CHAT_ID, label: "@lena_k", quiet: "night" }, createdAt: new Date(T0 - 60 * MIN).toISOString() });
    if (listener) store.setMeta(LISTENER_META_KEY, JSON.stringify(listener));
  };
  const seedChannels = () => {
    store.insertChannel({ id: "slack", kind: "slack", enabled: true, events: ["task_done", "task_failed", "not_ready"], config: {}, createdAt: new Date(T0).toISOString() });
    writeSecrets("slack", { url: SLACK_URL }, secretsFile);
    writeLast(store, "slack", new Date(T0 - 30 * MIN), { ok: true });
    store.insertChannel({ id: "webhook", kind: "webhook", enabled: true, events: ["task_failed"], config: { format: "json" }, createdAt: new Date(T0).toISOString() });
    writeSecrets("webhook", { url: WEBHOOK_URL }, secretsFile);
    writeLast(store, "webhook", new Date(T0 - 30_000), { ok: false, code: "http_404" });
    store.insertChannel({ id: "ntfy", kind: "ntfy", enabled: false, events: ["task_done"], config: { server: "https://ntfy.sh" }, createdAt: new Date(T0).toISOString() });
    writeSecrets("ntfy", { topic: NTFY_TOPIC }, secretsFile);
  };

  it("answers the page and the Mac window, never an extension token", async () => {
    ctx.caller = "macos";
    await view();
    ctx.caller = "extension";
    expect((await handleApi(ctx, "GET", "/api/view/channels", new URLSearchParams())).status).toBe(403);
    expect((await handleApi(ctx, "POST", "/api/view/telegram-events", new URLSearchParams(), { events: [] })).status).toBe(403);
  });

  it("nothing set up: the daily summary, every kind as one line with Set up, and where desktop notifications live", async () => {
    const v = await view();
    expect(v.intro).toBe("Where Tidegap tells you that work finished, failed or cannot run.");
    expect(v.digest).toMatchObject({ label: "Daily summary at", at: "09:00", line: "for channels with “Daily summary” on · Not sent yet." });
    expect(v.channels.every((c: { state: string }) => c.state === "not_set_up")).toBe(true);
    expect(v.channels.every((c: { state_label: string }) => c.state_label === "Not set up")).toBe(true);
    expect(entry(v, "email").form.title).toBe("Set up email");
    expect(entry(v, "email").acts.set_up).toMatchObject({ label: "Set up", opens: "form" });
    expect(entry(v, "email").form.note).toBe("Connect sends a test message, then saves.");
    expect(v.desktop).toMatch(/^Desktop notifications are set in the (Mac|computer) app's Settings and in the browser extension's options\.$/);
    // No "This computer" card.
    expect(v.channels.some((c: { kind: string }) => c.kind === "os")).toBe(false);
  });

  it("each channel state: connected first, then failing with its sentence and retry time, then off; secrets as hints only", async () => {
    seedChannels();
    pairTelegram({ at: new Date(T0 - MIN).toISOString(), state: "ok" });
    store.setMeta("digest_sent", new Date(T0 - 5 * 60 * MIN).toISOString());
    const v = await view();
    expect(v.digest.line).toBe("for channels with “Daily summary” on · last sent today 09:32");
    expect(v.channels.slice(0, 4).map((c: { kind: string; state_label: string }) => [c.kind, c.state_label])).toEqual([
      ["telegram", "Connected"],
      ["slack", "Connected"],
      ["webhook", "Failing"],
      ["ntfy", "Off"],
    ]);
    const slack = entry(v, "slack");
    expect(slack.summary).toBe("Task finished, Task failed, Tasks cannot run · last message 14:02 ✓");
    // A failing row shows its problem and acts, no event line (mockup `settings-channels`).
    expect(entry(v, "webhook").summary).toBeNull();
    expect(Object.keys(slack.acts)).toEqual(["test", "edit", "disconnect", "remove"]);
    expect(slack.acts.test).toMatchObject({ label: "Send test", method: "POST", path: "/api/integrations/channels/slack/test", done: "Test message sent." });
    expect(slack.acts.remove.state.confirm).toMatchObject({ title: "Remove Slack?", keep: "Keep", go: "Remove" });
    expect(slack.form.fields[0]).toMatchObject({ name: "url", secret: true, value: null });
    expect(slack.form.fields[0].stored).toBe("Stored. Leave empty to keep it.");
    expect(slack.events.map((e: { label: string; on: boolean }) => [e.label, e.on])).toEqual([
      ["Task finished", true],
      ["Task failed", true],
      ["Clean window starts", false],
      ["Tasks cannot run", true],
      ["Daily summary", false],
    ]);
    const hook = entry(v, "webhook");
    expect(hook.problem.text).toMatch(/^The last message did not arrive\. .+ Retrying in 1 min\.$/);
    expect(hook.problem.hint).toBe("Press Send test to check, or Edit to fix the address.");
    const ntfy = entry(v, "ntfy");
    expect(ntfy.problem).toEqual({ text: "Disconnected; its settings are kept.", hint: null });
    expect(Object.keys(ntfy.acts)).toEqual(["connect", "edit", "remove"]);
    expect(ntfy.acts.connect).toMatchObject({ path: "/api/integrations/channels/connect", body: { kind: "ntfy" } });
  });

  it("Telegram: the token step, then pairing with the time left", async () => {
    let t = entry(await view(), "telegram");
    expect(t).toMatchObject({ state: "not_set_up", intro: "Get a message when a task finishes, and send /queue, /later or /cancel from the chat." });
    expect(t.token.steps.map((s: { text: string }) => s.text)).toEqual([
      "Open @BotFather in Telegram.",
      "Send /newbot and pick a name. Use a new bot for Tidegap only.",
      "Paste the token it sends you here.",
    ]);
    expect(t.token.field).toMatchObject({ label: "Bot token", hint: "Connect checks it with Telegram and saves it. It is never shown again." });
    expect(t.token.connect.path).toBe("/api/integrations/telegram/token");
    expect(t.token.then.path).toBe("/api/integrations/telegram/pair");

    writeFileSync(envFile, `TIDEGAP_TELEGRAM_BOT_TOKEN=${BOT_TOKEN}\n`);
    t = entry(await view(), "telegram");
    expect(t).toMatchObject({ state: "not_paired", state_label: "Not paired", line: "@river_tidegap_bot · token ends in wXyZ" });
    expect(Object.keys(t.acts)).toEqual(["pair", "change_token", "remove_token"]);

    expect((await ctx.integrations!.handle("POST", ["telegram", "pair"], {})).status).toBe(202);
    now = T0 + 19_000;
    t = entry(await view(), "telegram");
    expect(t).toMatchObject({ state: "pairing", state_label: "Waiting for Telegram" });
    expect(t.pairing.intro).toBe("Scan the code with your phone, or open the link, then press Start in Telegram. Or send the command to @river_tidegap_bot.");
    expect(t.pairing.code).toEqual({ label: "Code", value: "482913", text: "482 913" });
    expect(t.pairing.command).toEqual({ label: "Command", value: "/pair 482913" });
    expect(t.pairing.link.text).toBe("t.me/river_tidegap_bot?start=482913");
    expect(t.pairing.countdown.line).toBe("{t} left");
    expect(t.pairing.countdown.seconds_left).toBeGreaterThan(0);
    expect(t.acts.cancel.path).toBe("/api/integrations/telegram/pair/cancel");
  });

  it("Telegram paired and listening: who it is paired with, commands, acts, Disconnect asks with its box", async () => {
    pairTelegram({ at: new Date(T0 - MIN).toISOString(), state: "ok" });
    const t = entry(await view(), "telegram");
    expect(t).toMatchObject({ state: "connected", line: "@river_tidegap_bot · paired with @lena_k" });
    expect(t.paired_with).toEqual({ label: "Paired with", value: "@lena_k" });
    expect(t.commands.value).toBe("Listening ✓ · /queue, /later, /cancel work");
    expect(t.bot.value).toBe("@river_tidegap_bot · token ends in wXyZ");
    expect(t.summary).toBe("Listening for commands · Task finished, Task failed, Tasks cannot run · quiet 22:00–09:00");
    expect(t.settings.path).toBe("/api/view/telegram-events");
    expect(t.acts.test).toMatchObject({ label: "Send test message", done: "Test message sent." });
    expect(t.acts.disconnect.state.confirm).toEqual({ title: "Disconnect Telegram?", body: "Tidegap stops sending to @river_tidegap_bot and stops reading its commands.", keep: "Keep", go: "Disconnect" });
    expect(t.acts.disconnect.option).toEqual({ label: "Also delete the bot token", hint: "You will need a token from @BotFather to connect again.", key: "forget_token", checked: false });
    expect(t.problems).toEqual([]);
  });

  it("Telegram problems: another reader, the listener off, a refused token, no listener service", async () => {
    pairTelegram({ at: new Date(T0 - MIN).toISOString(), state: "ok", conflict_at: new Date(T0 - MIN).toISOString() });
    let t = entry(await view(), "telegram");
    expect(t.state_label).toBe("Problem");
    expect(t.problems[0]).toMatchObject({ text: "Another program reads this bot's messages.", hint: "Telegram gives each message to one reader only. Stop the other program, or make a new bot for Tidegap." });
    expect(Object.keys(t.problems[0].acts)).toEqual(["check_again", "change_token"]);

    store.setMeta(LISTENER_META_KEY, JSON.stringify({ at: new Date(T0 - 60 * MIN).toISOString(), state: "ok" }));
    t = entry(await view(), "telegram");
    expect(t.problems[0]).toMatchObject({ text: "Commands do not work: the listener is not running.", hint: "Messages still arrive; /queue and /cancel are not read." });
    expect(t.problems[0].acts.start_listener).toMatchObject({ label: "Start listener", path: "/api/integrations/telegram/listener/start" });

    store.setMeta(LISTENER_META_KEY, JSON.stringify({ at: new Date(T0 - MIN).toISOString(), state: "unauthorized" }));
    t = entry(await view(), "telegram");
    expect(t.problems[0].text).toBe("Telegram refused this token.");

    platform = "win32";
    build();
    t = entry(await view(), "telegram");
    expect(t.problems).toEqual([]);
    expect(t.manual).toMatchObject({ lead: "Keep this running in a terminal:", value: "tidegap channels serve" });
  });

  it("a token Telegram refuses reads one sentence, without Connect", async () => {
    writeFileSync(envFile, "TIDEGAP_TELEGRAM_BOT_TOKEN=999:refusedTokenPart\n");
    const t = entry(await view(), "telegram");
    expect(t).toMatchObject({ state: "problem", state_label: "Problem" });
    expect(t.problems[0]).toMatchObject({ text: "Telegram refused this token.", hint: "Paste a new token from @BotFather." });
    expect(Object.keys(t.acts)).toEqual(["change_token", "remove_token"]);
    expect(JSON.stringify(t)).not.toContain("refusedTokenPart");
  });

  it("Telegram's events change without the chat id; no chat answers 409", async () => {
    const none = await handleApi(ctx, "POST", "/api/view/telegram-events", new URLSearchParams(), { events: ["task_done"] });
    expect(none.status).toBe(409);
    scan(none.body);
    // An older chat, no longer paired, listed first: the change goes to the paired chat only.
    store.insertChannel({ id: "telegram-111", kind: "telegram", enabled: false, events: ["task_done"], config: { chat_id: 111, quiet: "off" }, createdAt: new Date(T0 - 120 * MIN).toISOString() });
    pairTelegram({ at: new Date(T0 - MIN).toISOString(), state: "ok" });
    const out = await handleApi(ctx, "POST", "/api/view/telegram-events", new URLSearchParams("tz=Europe/Paris"), { events: ["task_failed"], quiet: "off" });
    expect(out.status).toBe(200);
    scan(out.body);
    const t = entry(out.body as Record<string, any>, "telegram");
    expect(t.events.filter((e: { on: boolean }) => e.on).map((e: { kind: string }) => e.kind)).toEqual(["task_failed"]);
    expect(t.quiet.on).toBe(false);
    expect((out.body as { done: string }).done).toBe("Saved. The next message follows it.");
    expect(store.listChannels().find((c) => c.id === "telegram-111")).toMatchObject({ events: ["task_done"], config: { quiet: "off" } });
    const bad = await handleApi(ctx, "POST", "/api/view/telegram-events", new URLSearchParams(), { events: ["nope"] });
    expect(bad.status).toBe(400);
    scan(bad.body);
  });
});
