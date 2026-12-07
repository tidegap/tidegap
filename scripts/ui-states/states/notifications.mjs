// Mockup ids of the notifications group for `pnpm ui:shot` (fields: scripts/ui-states/shot.mjs).
// An entry turns `ready` when its screen is built.

import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { FAKE_TG_TOKEN, waitFor, writeEnvFile } from "../../qa/env.mjs";
import { SHOT_NOW } from "../clock.mjs";
import { withStore } from "../scenarios.mjs";

/** Scripts the scenario's fake receiver: `status` for the webhook's path, or every path back to 200. */
async function sinkAnswers(sink, status) {
  await fetch(`${sink}/_script`, { method: "POST", body: JSON.stringify({ path: "/hook", steps: [{ status: status ?? 200 }] }) });
}

/**
 * Each Notifications picture: the scenario's webhook (connected) and ntfy
 * (off), then the state its variant names, reached the way a person reaches
 * it. The receiver is scripted at the start of every picture, so no picture
 * depends on the one before it.
 */
async function channelsSteps({ page, built, variant }) {
  const sink = built.sink;
  await page.waitForSelector("#content .sbody .nt-list", { timeout: 15_000 });
  const row = (kind) => `#content [data-row=${kind}]`;
  const failing = async () => {
    await sinkAnswers(sink, 404);
    await page.click(`${row("webhook")} [data-k=webhook-open]`);
    await page.click(`${row("webhook")} [data-k=webhook-test]`);
    await page.waitForSelector(`${row("webhook")} .sdot.f`, { timeout: 15_000 });
    // Closed again, as the list shows a failing channel.
    await page.click(`${row("webhook")} [data-k=webhook-open]`);
  };
  const openEmail = async () => {
    await page.click(`${row("email")} [data-k=email-set-up]`);
    await page.waitForSelector("#content .nt-card [data-k=f-user]");
  };
  await sinkAnswers(sink);
  if (variant === undefined) {
    // The mockup's state: the webhook failing, the email card open.
    await failing();
    await openEmail();
  } else if (variant === "none") {
    for (const id of ["webhook", "ntfy"]) {
      await page.click(`${row(id)} [data-k=${id}-open]`);
      await page.click(`${row(id)} [data-k=${id}-remove]`);
      // Go is the box's last button.
      await page.click(".dlg button >> nth=-1");
      await page.waitForSelector(`${row(id)} [data-k=${id}-set-up]`, { timeout: 10_000 });
    }
  } else if (variant === "several") {
    await page.click(`${row("webhook")} [data-k=webhook-open]`);
    await page.waitForSelector(`${row("webhook")} .evc`);
  } else if (variant === "quiet-on") {
    await page.click(`${row("webhook")} [data-k=webhook-open]`);
    await page.click(`${row("webhook")} [data-k=webhook-quiet]`);
    await page.waitForSelector(`${row("webhook")} [data-k=webhook-quiet]:checked`, { timeout: 10_000 });
  } else if (variant === "problem") {
    await failing();
  } else if (variant === "digest-set") {
    await page.selectOption("#content [data-k=digest]", "07:00");
    // The server's toast says it was saved.
    await page.waitForSelector(".toasts .toast", { timeout: 10_000 });
  } else if (variant === "refused") {
    await openEmail();
    await page.fill("#content .nt-card [data-k=f-user]", "me");
    await page.click("#content .nt-card [data-k=card-connect]");
    await page.waitForSelector("#content .nt-card [aria-invalid=true]", { timeout: 10_000 });
  } else if (variant === "connecting") {
    await openEmail();
    await page.fill("#content .nt-card [data-k=f-user]", "lena@mail.example");
    await page.fill("#content .nt-card [data-k=f-password]", "app-password-shots");
    await page.click("#content .nt-card [data-k=card-connect]");
    await page.waitForSelector("#content .nt-card form[aria-busy=true]", { timeout: 10_000 });
  }
}

const TG_CHAT = 5_550_001;

/** A paired chat as the pairing leaves it, with the listener's heartbeat `listener` (none: no listener). */
async function pairedChat({ home, db }, listener) {
  writeEnvFile(home, [`TIDEGAP_TELEGRAM_BOT_TOKEN=${FAKE_TG_TOKEN}`]);
  await withStore(db, (s) => {
    s.insertChannel({ id: `telegram-${TG_CHAT}`, kind: "telegram", enabled: true, events: ["task_done", "task_failed", "not_ready"], config: { chat_id: TG_CHAT, label: "@lena_k", quiet: "night" }, createdAt: new Date(SHOT_NOW - 86_400_000).toISOString() });
    if (listener) s.setMeta("telegram_listener", JSON.stringify(listener));
  });
}

/**
 * Each Telegram picture, reached as a person reaches it (the token typed,
 * Connect, the code sent from the chat), or with the paired chat and its
 * listener's heartbeat written into the home the picture starts from.
 */
async function telegramSteps(hook) {
  await reachTelegram(hook);
  if (hook.size.width !== 1440) return;
  // The block render: the state's row, card and question on a stage of the mockup block's width.
  await hook.page.evaluate(() => {
    const stage = document.createElement("div");
    stage.id = "shot-stage";
    // The section's classes, so the clones keep their card frames.
    stage.className = "sbody nt";
    Object.assign(stage.style, { position: "fixed", inset: "0 auto auto 0", width: "1376px", display: "flex", gap: "28px", alignItems: "flex-start", padding: "8px 0 24px", zIndex: "99", background: "var(--bg)" });
    const parts = [document.querySelector("#content .nt-card[data-card=telegram]"), document.querySelector("#content [data-row=telegram]"), document.querySelector(".dlg")];
    for (const live of parts.filter(Boolean)) {
      const part = live.cloneNode(true);
      Object.assign(part.style, { position: "static", flex: "none", width: `${live.getBoundingClientRect().width}px`, margin: "0" });
      if (live.matches("[data-row]")) {
        const list = document.createElement("div");
        list.className = "card nt-list";
        // The list's own width (its padding included), so the row clone keeps the live row's width and right edge.
        Object.assign(list.style, { flex: "none", width: `${live.closest(".nt-list").getBoundingClientRect().width}px` });
        list.append(part);
        stage.append(list);
      } else stage.append(part);
    }
    for (const el of document.querySelectorAll("#app, .scrim")) el.style.visibility = "hidden";
    document.body.append(stage);
  });
}

async function reachTelegram(hook) {
  const { page, built, variant } = hook;
  const card = "#content .nt-card[data-card=telegram]";
  const list = () => page.waitForSelector("#content .sbody .nt-list", { timeout: 15_000 });
  // Opened again with the token, as the shot opened it (the page drops the token from its address).
  const reopen = async () => {
    await page.goto(`${hook.base}/#token=${hook.token}&view=${encodeURIComponent(hook.route.replace(/^#\/?/, ""))}`, { waitUntil: "load" });
    await list();
  };
  const openCard = async () => {
    await page.click("#content [data-row=telegram] [data-k=telegram-open]");
    await page.waitForSelector(card);
  };
  const typeToken = async (value) => {
    await page.click("#content [data-row=telegram] [data-k=telegram-set-up]");
    await page.fill(`${card} [data-k=f-token]`, value);
    await page.click(`${card} [data-k=tg-connect]`);
  };
  const beat = (agoMs, extra = {}) => ({ at: new Date(SHOT_NOW - agoMs).toISOString(), state: "ok", ...extra });
  const paired = { connected: beat(0), disconnect: beat(0), "another-reader": beat(0, { conflict_at: new Date(SHOT_NOW).toISOString() }), "listener-off": beat(60 * 60_000) };
  if (variant in paired) {
    await pairedChat(hook, paired[variant]);
    await reopen();
    await openCard();
    if (variant === "disconnect") {
      await page.click(`${card} [data-k=telegram-disconnect]`);
      await page.waitForSelector(".dlg input[type=checkbox]");
    }
    return;
  }
  await list();
  if (variant === "token") {
    await page.click("#content [data-row=telegram] [data-k=telegram-set-up]");
    await page.waitForSelector(`${card} [data-k=f-token]`);
  } else if (variant === "token-refused") {
    await typeToken("100000001:AAwrongTokenForTheShotsOnly00000000");
    await page.waitForSelector(`${card} [aria-invalid=true]`, { timeout: 15_000 });
  } else if (variant === "pairing" || variant === "pairing-expired") {
    await typeToken(FAKE_TG_TOKEN);
    await page.waitForSelector(`${card} [data-k=tg-code]`, { timeout: 15_000 });
    if (variant === "pairing") return;
    // The variant's server runs a 5 s pairing deadline (test double only): the server's own end, its 10-minute sentence.
    const ended = await waitFor(async () => {
      const a = await (await fetch(`${hook.base}/api/view/channels`, { headers: { authorization: `Bearer ${hook.token}` } })).json();
      return a.channels.find((c) => c.kind === "telegram")?.state !== "pairing";
    }, 15_000, 250);
    if (!ended) throw new Error("telegram: pairing did not end");
    await reopen();
    await openCard();
    await page.waitForSelector(`${card} .call`);
  }
}

const DAY = 86_400_000;
const at = (agoMs) => new Date(SHOT_NOW - agoMs).toISOString();

/**
 * The mockup's three tokens in the tidegap home's client registry: Chrome
 * (used 5 min ago), the Mac app (in use now) and a revoked Firefox. The Mac
 * app's token is made here, kept only in memory for the Mac-window picture,
 * and never printed; the registry holds its hash only.
 */
function seedClients({ db }) {
  const dir = dirname(db);
  mkdirSync(dir, { recursive: true });
  const macToken = `tgc_${randomBytes(24).toString("base64url")}`;
  const hash = (t) => createHash("sha256").update(t).digest("hex");
  const clients = [
    { id: "a1c0ffee0001", name: "Chrome on this Mac", kind: "extension", token_sha256: hash(randomBytes(24).toString("hex")), created_at: at(2 * DAY) },
    { id: "a1c0ffee0002", name: "Tidegap for Mac", kind: "macos", token_sha256: hash(macToken), created_at: at(23 * DAY) },
  ];
  const uses = {
    a1c0ffee0001: { last_used_at: at(5 * 60_000) },
    a1c0ffee0002: { last_used_at: at(0) },
    a1c0ffee0003: { revoked_at: at(6 * DAY), name: "Firefox on the old laptop", kind: "extension", created_at: at(40 * DAY) },
  };
  writeFileSync(join(dir, "ui-clients.json"), JSON.stringify({ version: 1, clients }), { mode: 0o600 });
  writeFileSync(join(dir, "ui-clients-use.json"), JSON.stringify({ version: 1, clients: uses }), { mode: 0o600 });
  return { macToken };
}

/**
 * Each Browser extension picture, reached as a person reaches it: the list
 * as seeded; no token (the registry emptied, the page opened again); one
 * token (the registry cut to Chrome, the page opened again); a name typed and
 * Create pressed, held or answered; Create pressed with no name (the server's
 * refusal at the field); Revoke pressed; the page opened with the Mac app's
 * token (the server names that caller). At 1440 the section's column,
 * the new token's card and the question go on a stage of the mockup block's width.
 */
async function appsSteps(hook) {
  const { page, built, variant } = hook;
  const ready = () => page.waitForSelector("#content .tk .tk-cn", { timeout: 15_000 });
  const open = async (token) => {
    await page.goto(`${hook.base}/#token=${token}&view=${encodeURIComponent(hook.route.replace(/^#\/?/, ""))}`, { waitUntil: "load" });
    await ready();
  };
  await ready();
  if (variant === "none") {
    for (const f of ["ui-clients.json", "ui-clients-use.json"]) rmSync(join(dirname(hook.db), f), { force: true });
    await open(hook.token);
    await page.waitForSelector("#content .tk-empty");
  } else if (variant === "one") {
    const dir = dirname(hook.db);
    const reg = JSON.parse(readFileSync(join(dir, "ui-clients.json"), "utf8"));
    reg.clients = reg.clients.filter((c) => c.id === "a1c0ffee0001");
    writeFileSync(join(dir, "ui-clients.json"), JSON.stringify(reg), { mode: 0o600 });
    rmSync(join(dir, "ui-clients-use.json"), { force: true });
    await open(hook.token);
    await page.waitForFunction(() => document.querySelectorAll("#content .tk .chrow").length === 1);
  } else if (variant === "create" || variant === "new-token") {
    await page.fill("#content [data-k=tk-name]", "Edge on this Mac");
    await page.click("#content [data-k=tk-create]");
    if (variant === "create") await page.waitForSelector("#content [data-k=tk-create][aria-busy=true]");
    else await page.waitForSelector("#content .tk-new [data-k=tk-token]", { timeout: 15_000 });
  } else if (variant === "create-refused") {
    await page.click("#content [data-k=tk-create]");
    await page.waitForSelector("#content .tk-cn .err");
  } else if (variant === "revoke") {
    await page.click("#content [data-k=rv-a1c0ffee0001]");
    await page.waitForSelector(".dlg");
  } else if (variant === "mac") {
    await open(built.macToken);
    await page.waitForSelector("#content [data-k=tk-create][aria-disabled=true]");
  }
  if (hook.size.width !== 1440) return;
  await page.evaluate(() => {
    const stage = document.createElement("div");
    stage.id = "shot-stage";
    stage.className = "sbody nt tk";
    Object.assign(stage.style, { position: "fixed", inset: "0 auto auto 0", width: "1376px", display: "flex", gap: "28px", alignItems: "flex-start", padding: "8px 0 24px", zIndex: "99", background: "var(--bg)" });
    const parts = [document.querySelector("#content .nt-main"), document.querySelector("#content .tk-new"), document.querySelector(".dlg")];
    for (const live of parts.filter(Boolean)) {
      const part = live.cloneNode(true);
      Object.assign(part.style, { position: "static", flex: "none", width: `${live.getBoundingClientRect().width}px`, margin: "0" });
      stage.append(part);
    }
    // The clone of the new token's box gets the live value (a clone copies no value).
    const box = document.querySelector("#content .tk-new [data-k=tk-token]");
    if (box) stage.querySelector("[data-k=tk-token]").value = box.value;
    for (const el of document.querySelectorAll("#app, .scrim")) el.style.visibility = "hidden";
    document.body.append(stage);
  });
}

export default [
  {
    id: "settings-channels",
    surface: "page",
    scenario: "channels",
    route: "#/settings/notifications",
    viewport: ["window", "desk", "mac", "narrow"],
    window: 0,
    chrome: "browser bar",
    note: "Notifications: the webhook failing and the email card open (the mockup); no channel; several, one open; quiet hours on; a problem; the daily summary set; a refused value; connecting. Seed data: the scenario has no Telegram or Slack channel.",
    steps: channelsSteps,
    variants: [
      {},
      { name: "none" },
      { name: "several" },
      { name: "quiet-on" },
      { name: "problem" },
      { name: "digest-set" },
      { name: "refused" },
      { name: "connecting", stubs: [{ path: "/api/integrations/channels/connect", kind: "hold" }] },
    ],
    ready: true,
  },
  {
    id: "telegram",
    surface: "page",
    scenario: "telegram",
    route: "#/settings/notifications",
    viewport: ["block", "wide", "desk", "narrow"],
    // The mockup draws the four states as cards, no window: each render's row, card and question pair with that block.
    block: "#shot-stage",
    note: "Telegram: not set up; the token step; a refused token; pairing; pairing ended; another reader; connected; the listener off; the Disconnect question. Seed data: the pairing code is the server's own (random); pairing-expired runs a 5 s deadline through the loopback test double only (TIDEGAP_TELEGRAM_PAIR_TIMEOUT_MS), so it shows the real expiry sentence; the bot is the fake API's.",
    steps: telegramSteps,
    variants: [
      { name: "not-set-up" },
      { name: "token" },
      { name: "token-refused" },
      { name: "pairing" },
      { name: "pairing-expired", env: { TIDEGAP_TELEGRAM_PAIR_TIMEOUT_MS: "5000" } },
      { name: "another-reader" },
      { name: "connected" },
      { name: "listener-off" },
      { name: "disconnect" },
    ],
    ready: true,
  },
  {
    id: "apps",
    surface: "page",
    scenario: "day",
    route: "#/settings/extension",
    viewport: ["block", "wide", "narrow"],
    // The mockup draws cards, no window: each render's section column, token card and question pair with that block.
    block: "#shot-stage",
    note: "Browser extension: several tokens with last use and a revoked one; no token; one token; Create pressed and waiting; a refused name at its field; a new token shown once; the Revoke question (mockup: confirmations); the Mac window with Create and Revoke grey under one reason above the list. Seed data: the new token is the server's own (random).",
    prepare: seedClients,
    steps: appsSteps,
    variants: [
      { name: "several" },
      { name: "none" },
      { name: "one" },
      { name: "create", stubs: [{ path: "/api/clients", kind: "hold" }] },
      { name: "create-refused" },
      { name: "new-token" },
      { name: "revoke" },
      { name: "mac" },
    ],
    ready: true,
  },
];
