// Settings › Notifications in a real browser, against a fake receiver only
// (packages/cli/test/fixtures/fake-sink.ts on the flow's own port): the
// server's kinds in its order, a one-step card (Connect sends what was typed
// once, Enter submits, nothing typed stays), a refused value at its field, a
// failed test message under the form, Send test, Disconnect keeps the
// settings, Remove asks with the server's words, events and quiet hours, the
// daily summary, the keyboard path, leaving with a card open, and the widths.
// Each step removes the channels it finds first and scripts the receiver it
// needs, so no step depends on another or on the clock. Telegram's steps run
// against the fake Telegram API (packages/core-ts/test/fixtures/fake-telegram.ts
// on the stream's Telegram port), with a fake token; each one clears Telegram
// first and writes the chat or the listener's heartbeat it needs.

import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CORE, FAKE_SINK, FAKE_TELEGRAM, FAKE_TG_TOKEN, startFakeSink, writeEnvFile } from "../env.mjs";

export default async function notifications({ step, newPage, base, token, pageErrors, expect, waitFor, spawnChild, args, qa, home, seed }) {
  const at = (route) => `${base}/#token=${token}&view=${encodeURIComponent(route)}`;
  const api = (path, init = {}) => fetch(`${base}${path}`, { ...init, headers: { authorization: `Bearer ${token}`, ...(init.body ? { "content-type": "application/json" } : {}) } });
  const view = async () => (await api("/api/view/channels")).json();
  const row = (kind) => `#content [data-row=${kind}]`;
  const active = (p) => p.evaluate(() => document.activeElement?.getAttribute("data-k") ?? document.activeElement?.tagName);
  const toast = (p) => p.textContent(".toasts .toast >> nth=0");

  const sinkPort = args.portBase + 10;
  const sinkChild = spawnChild(process.execPath, [FAKE_SINK, String(sinkPort)]);
  const sink = await waitFor(() => /(http:\/\/127\.0\.0\.1:\d+)/.exec(sinkChild.output)?.[1], 15_000);
  expect(Boolean(sink), "the fake receiver did not start");
  const script = (path, steps) => fetch(`${sink}/_script`, { method: "POST", body: JSON.stringify({ path, steps }) });
  const received = async (path) => (await (await fetch(`${sink}/_requests`)).json()).filter((r) => r.path.startsWith(path)).length;

  /** No channel set up, the receiver answering 200, the summary at 09:00. */
  const reset = async () => {
    for (const c of (await view()).channels) {
      const remove = c.acts?.remove;
      if (c.kind !== "telegram" && remove) expect((await api(remove.path, { method: remove.method ?? "POST" })).ok, `removing ${c.kind}`);
    }
    await script("/qa-hook", [{ status: 200 }]);
    await api("/api/integrations/digest", { method: "POST", body: JSON.stringify({ at: "09:00" }) });
  };
  const connectWebhook = async () => {
    const res = await api("/api/integrations/channels/connect", { method: "POST", body: JSON.stringify({ kind: "webhook", fields: { url: `${sink}/qa-hook` } }) });
    expect(res.ok, `webhook connect ${res.status}`);
  };
  const opened = async (route = "settings/notifications") => {
    const p = await newPage(at(route));
    await p.waitForSelector("#content .nt-list", { timeout: 15_000 });
    return p;
  };

  await step("N10.1", "the server's kinds in its order, each with its state and Set up; the daily summary and where desktop notifications live", async () => {
    const before = pageErrors.length;
    await reset();
    const p = await opened();
    const a = await view();
    const kinds = await p.$$eval("#content .chrow", (els) => els.map((e) => e.getAttribute("data-row")));
    expect(JSON.stringify(kinds) === JSON.stringify(a.channels.map((c) => c.kind)), `kinds ${kinds}`);
    expect((await p.textContent("#content .nt-dg label")) === a.digest.label, "digest label");
    expect((await p.inputValue("#content [data-k=digest]")) === a.digest.at, "digest time");
    expect((await p.textContent("#content .nt-desk")) === a.desktop, "desktop line");
    for (const c of a.channels.filter((x) => x.kind !== "telegram")) expect((await p.textContent(`${row(c.kind)} .ac .btn`)).trim() === c.acts.set_up.label, `${c.kind}: Set up`);
    await p.close();
    expect(pageErrors.length === before, `page errors: ${pageErrors.slice(before).join("; ")}`);
  });

  await step("N10.2", "a card is one step: Enter submits once even when pressed twice, the server's toast, the card closes, focus back on the row, nothing typed left", async () => {
    await reset();
    const p = await opened();
    let posts = 0;
    p.on("request", (r) => {
      if (r.method() === "POST" && r.url().endsWith("/api/integrations/channels/connect")) posts++;
    });
    const sent = await received("/qa-hook");
    await p.click(`${row("webhook")} [data-k=webhook-set-up]`);
    await p.waitForSelector("#content .nt-card [data-k=f-url]");
    expect((await p.evaluate(() => document.activeElement?.closest(".nt-card") !== null)), "focus did not move into the card");
    expect((await p.getAttribute("#content .nt-card form", "autocomplete")) === "off", "the form autofills");
    const url = `${sink}/qa-hook?k=typed-secret-9z`;
    await p.fill("#content .nt-card [data-k=f-url]", url);
    await p.focus("#content .nt-card [data-k=f-url]");
    await p.keyboard.press("Enter");
    await p.keyboard.press("Enter");
    await p.waitForSelector("#content .nt-card", { state: "detached", timeout: 15_000 });
    const done = (await view()).channels.find((c) => c.kind === "webhook");
    expect(done.state === "connected", `webhook ${done.state}`);
    await waitFor(async () => (await p.$(".toasts .toast")) !== null, 5_000, 50);
    const form = (await (await api("/api/view/channels")).json()).channels.find((c) => c.kind === "webhook").form;
    expect((await toast(p)).includes(form.connect.done), `toast ${await toast(p)}`);
    await waitFor(async () => (await active(p)) === "webhook-open", 5_000, 50);
    const html = await p.content();
    expect(!html.includes("typed-secret-9z"), "the typed URL is left in the page");
    // A step that counts requests waits a moment for a late one.
    await new Promise((ok) => setTimeout(ok, 1_500));
    expect(posts === 1, `${posts} connect requests`);
    expect((await received("/qa-hook")) === sent + 1, "the receiver got no test message");
    await p.close();
  });

  await step("N10.3", "a refused value: the server's sentence at its field, marked, described, focused; what was typed stays to be fixed", async () => {
    await reset();
    const p = await opened();
    await p.click(`${row("webhook")} [data-k=webhook-set-up]`);
    await p.fill("#content .nt-card [data-k=f-url]", "not a url");
    const answer = p.waitForResponse((r) => r.url().endsWith("/api/integrations/channels/connect"));
    await p.click("#content .nt-card [data-k=card-connect]");
    const res = await answer;
    expect(res.status() === 400, `connect answered ${res.status()}`);
    const { error } = await res.json();
    await p.waitForSelector("#content .nt-card [data-k=f-url][aria-invalid=true]", { timeout: 5_000 });
    const ok = await p.evaluate((sentence) => {
      const f = document.querySelector("#content .nt-card [data-k=f-url]");
      const ids = (f.getAttribute("aria-describedby") ?? "").split(" ");
      const err = ids.map((id) => document.getElementById(id)).find((e) => e?.classList.contains("err"));
      return [Boolean(err) && err.textContent.includes(sentence), document.activeElement === f, f.value];
    }, typeof error === "string" ? error : error?.message ?? "");
    expect(ok[0], "the sentence is not at the field");
    expect(ok[1], "the focus is not on the field");
    expect(ok[2] === "not a url", "what was typed is gone");
    await p.close();
  });

  await step("N10.4", "a test message that did not arrive: the server's sentence under the form, focus on Connect, nothing stored", async () => {
    await reset();
    await script("/qa-hook", [{ status: 404 }]);
    const p = await opened();
    await p.click(`${row("webhook")} [data-k=webhook-set-up]`);
    await p.fill("#content .nt-card [data-k=f-url]", `${sink}/qa-hook`);
    const answer = p.waitForResponse((r) => r.url().endsWith("/api/integrations/channels/connect"));
    await p.click("#content .nt-card [data-k=card-connect]");
    const res = await answer;
    const body = await res.json();
    expect(res.status() === 409, `connect answered ${res.status()} ${body.code ?? ""}`);
    // The sentence goes to the field the server names, else under the form.
    const where = body.field ? `#content .nt-card [data-k=f-${body.field}]` : "#content .nt-card [data-k=card-connect]";
    const errAt = body.field ? `#content .nt-card .fld:has([data-k=f-${body.field}]) .err:not([hidden])` : "#content .nt-card .nt-ft .err:not([hidden])";
    await p.waitForSelector(errAt, { timeout: 15_000 });
    expect((await p.textContent(errAt)).trim().length > 0, "no sentence");
    expect(await p.evaluate((sel) => document.activeElement === document.querySelector(sel), where), `focus on ${await active(p)}`);
    expect((await view()).channels.find((c) => c.kind === "webhook").state === "not_set_up", "a failed connect stored the channel");
    await p.close();
  });

  await step("N10.5", "Send test toasts the server's words; Disconnect keeps the settings; Remove asks with the server's words, Keep sends nothing", async () => {
    await reset();
    await connectWebhook();
    const p = await opened();
    await p.click(`${row("webhook")} [data-k=webhook-open]`);
    const c = (await view()).channels.find((x) => x.kind === "webhook");
    await p.click(`${row("webhook")} [data-k=webhook-test]`);
    await waitFor(async () => (await p.$(".toasts .toast")) !== null, 10_000, 50);
    expect((await toast(p)).includes(c.acts.test.done), `test toast ${await toast(p)}`);
    const events = c.events.filter((e) => e.on).map((e) => e.kind).join();
    await p.click(`${row("webhook")} [data-k=webhook-disconnect]`);
    await waitFor(async () => (await view()).channels.find((x) => x.kind === "webhook").state === "off", 10_000, 100);
    const off = (await view()).channels.find((x) => x.kind === "webhook");
    expect(off.events.filter((e) => e.on).map((e) => e.kind).join() === events, "Disconnect changed the events");
    await p.waitForSelector(`${row("webhook")} .sdot`, { timeout: 5_000 });
    if (!(await p.$(`${row("webhook")} [data-k=webhook-remove]`))) await p.click(`${row("webhook")} [data-k=webhook-open]`);
    await p.click(`${row("webhook")} [data-k=webhook-remove]`);
    await p.waitForSelector(".dlg");
    const confirm = off.acts.remove.state.confirm;
    const words = await p.textContent(".dlg");
    expect(words.includes(confirm.title) && words.includes(confirm.body), `dialog ${words}`);
    await p.keyboard.press("Escape");
    await p.waitForSelector(".dlg", { state: "detached" });
    expect((await view()).channels.find((x) => x.kind === "webhook").state === "off", "Keep removed it");
    await p.click(`${row("webhook")} [data-k=webhook-remove]`);
    await p.click(".dlg button >> nth=-1");
    await waitFor(async () => (await view()).channels.find((x) => x.kind === "webhook").state === "not_set_up", 10_000, 100);
    await p.waitForSelector(`${row("webhook")} [data-k=webhook-set-up]`, { timeout: 5_000 });
    await p.close();
  });

  await step("N10.6", "an event chip and the quiet switch each send one change and keep the focus; the server's answer follows", async () => {
    await reset();
    await connectWebhook();
    const p = await opened();
    await p.click(`${row("webhook")} [data-k=webhook-open]`);
    const before = (await view()).channels.find((x) => x.kind === "webhook");
    const ev = before.events.find((e) => !e.on);
    // A chip is a native checkbox drawn as a chip: its label toggles it.
    await p.click(`${row("webhook")} .evc label:has-text("${ev.label}")`);
    await waitFor(async () => (await view()).channels.find((x) => x.kind === "webhook").events.find((e) => e.kind === ev.kind).on, 10_000, 100);
    await p.waitForSelector(`${row("webhook")} .evc label.on:has-text("${ev.label}") input:checked`, { state: "attached", timeout: 5_000 });
    const quiet = before.quiet.on;
    await p.click(`${row("webhook")} [data-k=webhook-quiet]`);
    await waitFor(async () => (await view()).channels.find((x) => x.kind === "webhook").quiet.on !== quiet, 10_000, 100);
    await waitFor(async () => (await active(p)) === "webhook-quiet", 5_000, 50);
    await p.close();
  });

  await step("N10.7", "the daily summary: a native select of the server's times; the chosen one is stored and toasted", async () => {
    await reset();
    const p = await opened();
    const opts = await p.$$eval("#content select[data-k=digest] option", (os) => os.map((o) => o.textContent));
    expect(JSON.stringify(opts) === JSON.stringify((await view()).digest.options.map((o) => o.label)), `times: ${opts.length}`);
    await p.selectOption("#content [data-k=digest]", "07:00");
    await waitFor(async () => (await view()).digest.at === "07:00", 10_000, 100);
    await waitFor(async () => (await p.$(".toasts .toast")) !== null, 5_000, 50);
    // A value outside the server's form is refused at its field.
    const bad = await api("/api/integrations/digest", { method: "POST", body: JSON.stringify({ at: "7:30" }) });
    const why = await bad.json();
    expect(bad.status === 400 && why.field === "at", `a bad time: ${bad.status} ${JSON.stringify(why)}`);
    await p.close();
    await reset();
  });

  await step("N10.8", "keyboard: Enter on Set up opens the card in the focus, Escape closes it and gives the focus back; Telegram's row opens its place", async () => {
    await reset();
    const p = await opened();
    await p.focus(`${row("webhook")} [data-k=webhook-set-up]`);
    await p.keyboard.press("Enter");
    await p.waitForSelector("#content .nt-card");
    expect(await p.evaluate(() => document.activeElement?.closest(".nt-card") !== null), "focus not in the card");
    await p.keyboard.press("Escape");
    await p.waitForSelector("#content .nt-card", { state: "detached" });
    expect((await active(p)) === "webhook-set-up", `focus on ${await active(p)}`);
    await p.click(`${row("telegram")} .ac .btn`);
    await p.waitForSelector("#content .nt-card[data-card=telegram]", { timeout: 5_000 });
    await p.close();
  });

  await step("N10.9", "leaving with typed text asks the server's question once: Keep editing stays with the text; Discard lets the route go, the card and what was typed are gone, no request follows", async () => {
    await reset();
    const p = await opened();
    let posts = 0;
    p.on("request", (r) => {
      if (r.method() === "POST" && r.url().includes("/api/integrations/")) posts++;
    });
    await p.click(`${row("webhook")} [data-k=webhook-set-up]`);
    await p.fill("#content .nt-card [data-k=f-url]", "https://left.example/typed-secret-4q");
    const q = (await view()).channels.find((c) => c.kind === "webhook").form.discard;
    // Through the router, as a link or Back does: the server's question first.
    await p.evaluate(() => (location.hash = "#/agenda"));
    await p.waitForSelector(`.dlg :text("${q.title}")`, { timeout: 5_000 });
    await p.click(`.dlg button:has-text("${q.keep}")`);
    await p.waitForSelector(".dlg", { state: "detached", timeout: 5_000 });
    expect((await p.inputValue("#content .nt-card [data-k=f-url]")) === "https://left.example/typed-secret-4q", "Keep editing lost the text");
    await p.evaluate(() => (location.hash = "#/agenda"));
    await p.waitForSelector(`.dlg :text("${q.title}")`, { timeout: 5_000 });
    expect((await p.$$(".dlg")).length === 1, "asked twice");
    await p.click(`.dlg button:has-text("${q.discard}")`);
    await p.waitForSelector("#content .nt-list", { state: "detached", timeout: 5_000 });
    expect(!(await p.content()).includes("typed-secret-4q"), "the typed text is left in the page");
    await p.goBack();
    await p.waitForSelector("#content .nt-list", { timeout: 10_000 });
    expect((await p.$("#content .nt-card")) === null, "the card came back");
    expect(posts === 0, `${posts} requests after leaving`);
    await p.close();
  });

  await step("N10.10", "900, 1100, 1280, 1440, 1920 and 420 px with channels and a card open: no overlap, no sideways scroll, nothing cut", async () => {
    await reset();
    await connectWebhook();
    const p = await newPage();
    for (const width of [900, 1100, 1280, 1440, 1920, 420]) {
      await p.setViewportSize({ width, height: 860 });
      await p.goto(at("settings/notifications"));
      await p.waitForSelector("#content .nt-list", { timeout: 15_000 });
      await p.click(`${row("webhook")} [data-k=webhook-open]`);
      await p.click(`${row("email")} [data-k=email-set-up]`);
      await p.waitForSelector("#content .nt-card");
      const bad = await p.evaluate(() => {
        const out = [];
        const se = document.scrollingElement;
        if (se.scrollWidth > se.clientWidth) out.push(`page ${se.scrollWidth}>${se.clientWidth}`);
        const content = document.getElementById("content");
        if (content.scrollWidth > content.clientWidth) out.push(`content ${content.scrollWidth}>${content.clientWidth}`);
        const body = document.querySelector("#content .sbody").getBoundingClientRect();
        const list = document.querySelector("#content .nt-main").getBoundingClientRect();
        const card = document.querySelector("#content .nt-card").getBoundingClientRect();
        if (card.right > body.right + 0.5) out.push("card past the body");
        // Under 800 px the card sits in the list right under its row; wider, beside the list and clear of it.
        const cardEl = document.querySelector("#content .nt-card");
        if (cardEl.parentElement.classList.contains("nt-list")) {
          const prev = cardEl.previousElementSibling;
          if (prev?.getAttribute("data-row") !== cardEl.getAttribute("data-card")) out.push("card not under its row");
        } else if (list.left < card.right - 0.5 && card.left < list.right - 0.5 && list.top < card.bottom - 0.5 && card.top < list.bottom - 0.5) out.push("card over the list");
        for (const el of document.querySelectorAll("#content .chrow .nm, #content .chrow .btn, #content .chrow .sdot, #content .evc .chipb, #content .nt-card label, #content .nt-card .btn, #content .nt-card .seg button, #content .nt-card .inp, #content .nt-dg > *")) {
          if (el.scrollWidth > el.clientWidth + 1) out.push(`cut ${el.className || el.tagName} "${el.textContent.trim().slice(0, 20)}"`);
        }
        // One right edge: every field of the card as wide as the first.
        const fields = [...document.querySelectorAll("#content .nt-card .fld .inp")].map((e) => e.getBoundingClientRect()).filter((r) => r.width);
        if (fields.some((r) => Math.abs(r.right - fields[0].right) > 0.5)) out.push("the card's fields have more than one right edge");
        return out;
      });
      expect(bad.length === 0, `${width}px: ${bad.join("; ")}`);
    }
    await p.close();
    await reset();
  });

  // ── Telegram ────────────────────────────────────────────────────────────
  const tgChild = spawnChild(process.execPath, [FAKE_TELEGRAM, String(qa.ports.tg), FAKE_TG_TOKEN]);
  const tgBase = await waitFor(() => /(http:\/\/127\.0\.0\.1:\d+)/.exec(tgChild.output)?.[1], 15_000);
  expect(Boolean(tgBase), "the fake Telegram API did not start");
  const tgCard = "#content .nt-card[data-card=telegram]";
  const telegram = async () => (await view()).channels.find((c) => c.kind === "telegram");
  const CHAT = 5_550_002;
  /** No pairing, no chat, no token, no heartbeat. */
  const tgReset = async () => {
    await api("/api/integrations/telegram/pair/cancel", { method: "POST", body: "{}" });
    await api("/api/integrations/telegram/disconnect", { method: "POST", body: JSON.stringify({ forget_token: true }) });
    writeEnvFile(home, []);
    expect((await telegram()).state === "not_set_up", `telegram after reset: ${(await telegram()).state}`);
  };
  /** A paired chat with the fake token and the listener's heartbeat `beat`. */
  const paired = async (beat) => {
    writeEnvFile(home, [`TIDEGAP_TELEGRAM_BOT_TOKEN=${FAKE_TG_TOKEN}`]);
    const { TaskStore } = await import(pathToFileURL(CORE).href);
    const store = new TaskStore({ dbPath: seed });
    try {
      store.insertChannel({ id: `telegram-${CHAT}`, kind: "telegram", enabled: true, events: ["task_done", "task_failed", "not_ready"], config: { chat_id: CHAT, label: "@qa_reader" }, createdAt: new Date().toISOString() });
      store.setMeta("telegram_listener", JSON.stringify(beat));
    } finally {
      store.close();
    }
  };
  const openTelegram = async (p) => {
    await p.click(`${row("telegram")} [data-k=telegram-open]`);
    await p.waitForSelector(tgCard);
  };
  const reads = (p) => {
    const box = { n: 0, posts: 0 };
    p.on("request", (r) => {
      if (r.url().includes("/api/view/channels")) box.n++;
      if (r.method() === "POST" && r.url().includes("/api/integrations/")) box.posts++;
    });
    return box;
  };

  await step("N10.11", "Telegram: a refused token shows the server's sentence at the field, marked and focused; what was typed stays; nothing is paired", async () => {
    await tgReset();
    const p = await opened();
    await p.click(`${row("telegram")} [data-k=telegram-set-up]`);
    await p.fill(`${tgCard} [data-k=f-token]`, "100000002:AAwrongTokenForTheQaFlowOnly0000000");
    await p.click(`${tgCard} [data-k=tg-connect]`);
    await p.waitForSelector(`${tgCard} [data-k=f-token][aria-invalid=true]`, { timeout: 15_000 });
    const err = (await p.textContent(`${tgCard} .err`))?.trim() ?? "";
    expect(err.length > 0 && !err.includes("AAwrong"), `refusal "${err}"`);
    expect((await active(p)) === "f-token", `focus on ${await active(p)}`);
    expect((await p.inputValue(`${tgCard} [data-k=f-token]`)).startsWith("100000002:"), "what was typed is gone");
    expect((await telegram()).state === "not_set_up", "a refused token was saved");
    await p.close();
  });

  await step("N10.12", "Telegram: pairing with the code and link; the page reads by the server's read_every_s, not by its own zero; the server's end shows its sentence with Connect", async () => {
    await tgReset();
    const p = await newPage();
    // The page's clock only: the countdown reaches zero without waiting ten minutes; the server keeps its own.
    await p.clock.install();
    await p.goto(at("settings/notifications"));
    await p.waitForSelector("#content .nt-list", { timeout: 15_000 });
    const seen = reads(p);
    await p.click(`${row("telegram")} [data-k=telegram-set-up]`);
    await p.fill(`${tgCard} [data-k=f-token]`, FAKE_TG_TOKEN);
    await p.click(`${tgCard} [data-k=tg-connect]`);
    await p.waitForSelector(`${tgCard} [data-k=tg-code]`, { timeout: 15_000 });
    const a = (await telegram()).pairing;
    expect((await p.textContent(`${tgCard} [data-k=tg-code]`)) === a.code.text, "code");
    expect(await p.$(`${tgCard} .qr svg`), "no QR code");
    expect((await p.getAttribute(`${tgCard} [data-k=tg-open]`, "href")) === a.open.href, "Open in Telegram");
    expect((await p.getAttribute(`${tgCard} [role=timer]`, "aria-live")) === null, "the countdown is read out");
    expect(!(await p.content()).includes(FAKE_TG_TOKEN), "the token is left in the page");
    const before = seen.n;
    await p.clock.fastForward(a.countdown.seconds_left * 1000 + 1_000);
    await waitFor(() => seen.n > before, 10_000);
    expect(seen.n > before, "no read by read_every_s");
    // The server still waits (its own deadline): the page draws that, not an end of its own.
    expect((await p.textContent(`${tgCard} .sdot`)).includes(a.countdown.line.replace("{t}", "0:00")), "countdown at zero");
    // The server's end: five wrong codes from a chat; the page's next read shows it.
    for (let i = 0; i < 5; i++) await fetch(`${tgBase}/_control/message`, { method: "POST", body: JSON.stringify({ chat_id: CHAT, text: "/pair 000000" }) });
    await waitFor(async () => (await telegram()).state !== "pairing", 15_000, 200);
    const ended = await telegram();
    await p.clock.fastForward(3_500);
    await p.waitForSelector(`${tgCard} .call`, { timeout: 10_000 });
    expect((await p.textContent(`${tgCard} .call b`)) === ended.problems[0].text, "the server's sentence");
    expect((await p.textContent(`${tgCard} [data-k=telegram-pair]`)).trim() === ended.acts.pair.label, "Connect");
    expect((await p.$(`${tgCard} [role=timer]`)) === null, "a countdown is left");
    await p.close();
    await tgReset();
  });

  await step("N10.13", "Telegram: another reader of the bot shows the server's problem in the row and the card; Check again reads again and sends nothing", async () => {
    await tgReset();
    await paired({ at: new Date().toISOString(), state: "ok", conflict_at: new Date().toISOString() });
    const p = await opened();
    const t = await telegram();
    expect(t.problems?.[0]?.acts?.check_again, `no Check again: ${JSON.stringify(t.problems)}`);
    expect((await p.textContent(row("telegram"))).includes(t.problems[0].text), "the row shows the problem");
    await openTelegram(p);
    const seen = reads(p);
    await p.click(`${tgCard} [data-k=telegram-p0-check_again]`);
    await waitFor(() => seen.n > 0, 10_000);
    expect(seen.n === 1 && seen.posts === 0, `${seen.n} reads, ${seen.posts} requests`);
    await p.close();
    await tgReset();
  });

  await step("N10.14", "Telegram: the listener off shows the server's sentence; Start listener sends one request and toasts the server's words", { allowLaunchctl: true }, async () => {
    await tgReset();
    await paired({ at: new Date(Date.now() - 60 * 60_000).toISOString(), state: "ok" });
    const p = await opened();
    const t = await telegram();
    const start = t.problems?.[0]?.acts?.start_listener;
    expect(start, `no Start listener: ${JSON.stringify(t.problems)}`);
    await openTelegram(p);
    expect((await p.textContent(`${tgCard} .call b`)) === t.problems[0].text, "the server's sentence");
    const seen = reads(p);
    await p.click(`${tgCard} [data-k=telegram-p0-start_listener]`);
    await p.waitForSelector(".toasts .toast", { timeout: 10_000 });
    expect((await toast(p)) === start.done, `toast "${await toast(p)}"`);
    expect(seen.posts === 1, `${seen.posts} requests`);
    await p.close();
    await tgReset();
  });

  await step("N10.15", "Telegram's pairing and paired cards at 900, 1100, 1280, 1440, 1920 and 420 px: no overlap, no sideways scroll, nothing cut", async () => {
    const check = async (p, what) => {
      for (const width of [900, 1100, 1280, 1440, 1920, 420]) {
        await p.setViewportSize({ width, height: 860 });
        await p.waitForSelector(tgCard);
        const bad = await p.evaluate(() => {
          const out = [];
          const se = document.scrollingElement;
          if (se.scrollWidth > se.clientWidth) out.push(`page ${se.scrollWidth}>${se.clientWidth}`);
          const body = document.querySelector("#content .sbody").getBoundingClientRect();
          const list = document.querySelector("#content .nt-main").getBoundingClientRect();
          const card = document.querySelector("#content .nt-card[data-card=telegram]").getBoundingClientRect();
          if (card.right > body.right + 0.5) out.push("card past the body");
          // Under 800 px the card sits in the list right under its row; wider, beside the list and clear of it.
          const cardEl = document.querySelector("#content .nt-card[data-card=telegram]");
          if (cardEl.parentElement.classList.contains("nt-list")) {
            if (cardEl.previousElementSibling?.getAttribute("data-row") !== "telegram") out.push("card not under its row");
          } else if (list.left < card.right - 0.5 && card.left < list.right - 0.5 && list.top < card.bottom - 0.5 && card.top < list.bottom - 0.5) out.push("card over the list");
          for (const el of document.querySelectorAll("#content .nt-tgc .btn, #content .nt-tgc .cpy, #content .nt-tgc .nt-code, #content .nt-tgc .sdot, #content .nt-tgc .kv > *, #content .nt-tgc .evc .chipb")) {
            if (el.scrollWidth > el.clientWidth + 1) out.push(`cut ${el.className || el.tagName} "${el.textContent.trim().slice(0, 20)}"`);
          }
          return out;
        });
        expect(bad.length === 0, `${what} ${width}px: ${bad.join("; ")}`);
      }
    };
    await tgReset();
    let p = await opened();
    await p.click(`${row("telegram")} [data-k=telegram-set-up]`);
    await p.fill(`${tgCard} [data-k=f-token]`, FAKE_TG_TOKEN);
    await p.click(`${tgCard} [data-k=tg-connect]`);
    await p.waitForSelector(`${tgCard} [data-k=tg-code]`, { timeout: 15_000 });
    await check(p, "pairing");
    await p.close();
    await tgReset();
    await paired({ at: new Date().toISOString(), state: "ok" });
    p = await opened();
    await openTelegram(p);
    await check(p, "paired");
    await p.close();
    await tgReset();
  });

  // Settings › Browser extension (tokens-section.js). Each step revokes every
  // live token first and makes the ones it needs through the API; a token
  // seen here stays in memory only and is never printed.
  const tkReset = async () => {
    for (const c of (await (await api("/api/clients")).json()).clients ?? []) expect((await api(`/api/clients/${encodeURIComponent(c.id)}/revoke`, { method: "POST" })).ok, `revoking ${c.name}`);
  };
  const tkAdd = async (name) => {
    const res = await api("/api/clients", { method: "POST", body: JSON.stringify({ name, kind: "extension" }) });
    expect(res.status === 201, `client add ${res.status}`);
    return (await res.json()).client;
  };
  const tkOpened = async () => {
    const p = await newPage(at("settings/extension"));
    await p.waitForSelector("#content .tk .tk-cn", { timeout: 15_000 });
    return p;
  };

  await step("N10.16", "Browser extension: Create sends one request per press; the new token is shown once, focused and named; Copy says the server's word; after Done it is gone from the page", async () => {
    await tkReset();
    const p = await tkOpened();
    await p.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: base });
    let posts = 0;
    let made = null;
    p.on("request", (r) => {
      if (r.method() === "POST" && r.url().endsWith("/api/clients")) posts++;
    });
    p.on("response", async (r) => {
      if (r.request().method() === "POST" && r.url().endsWith("/api/clients") && r.status() === 201) made = (await r.json()).token;
    });
    await p.fill("#content [data-k=tk-name]", "Edge for QA");
    // Both Enters go where the focus is, as a person's would: p.press() would move the focus back to the
    // (by then empty) name field and, under load after the first answer, make a second, refused request.
    await p.focus("#content [data-k=tk-name]");
    await p.keyboard.press("Enter");
    await p.keyboard.press("Enter");
    await p.waitForSelector("#content .tk-new [data-k=tk-token]", { timeout: 15_000 });
    await waitFor(() => made, 5_000);
    // A late second request would come within this settle.
    await p.waitForTimeout(5_000);
    expect(posts === 1, `${posts} create requests`);
    expect(typeof made === "string" && made.length > 10, "no token in the answer");
    const shown = await p.evaluate(() => {
      const box = document.activeElement;
      const name = box?.getAttribute("aria-labelledby") && document.getElementById(box.getAttribute("aria-labelledby"))?.textContent;
      return { k: box?.getAttribute("data-k"), value: box?.value, name, text: document.body.innerText };
    });
    expect(shown.k === "tk-token", `focus on ${shown.k}`);
    expect(shown.value === made, "the box does not hold the new token");
    expect(shown.name === "Access token for “Edge for QA”", `box named "${shown.name}"`);
    expect(!(await p.locator("#content .tk .chrow").allTextContents()).join(" ").includes(made), "the list shows the token");
    await p.click("#content [data-k=tk-copy]");
    await p.waitForSelector("#content .tk-new [role=status]:has-text('Copied.')", { timeout: 5_000 });
    expect((await p.evaluate(() => navigator.clipboard.readText())) === made, "the clipboard does not hold the token");
    await p.click("#content [data-k=tk-done]");
    await p.waitForSelector("#content .tk-new", { state: "detached", timeout: 5_000 });
    expect(!(await p.content()).includes(made), "the token is left in the page");
    expect(!p.url().includes(made), "the token is in the address");
    expect((await active(p)) === "tk-name", `focus after Done on ${await active(p)}`);
    made = null;
    await p.close();
    await tkReset();
  });

  await step("N10.17", "Browser extension: a route that leaves drops the shown token; Revoke asks with the server's words, Keep sends nothing, Revoke removes the row and moves the focus", async () => {
    await tkReset();
    const p = await tkOpened();
    await p.fill("#content [data-k=tk-name]", "Left behind");
    await p.click("#content [data-k=tk-create]");
    await p.waitForSelector("#content .tk-new [data-k=tk-token]", { timeout: 15_000 });
    const tail = (await p.inputValue("#content [data-k=tk-token]")).slice(-12);
    await p.evaluate(() => (location.hash = "#/agenda"));
    await p.waitForSelector("#content .tk", { state: "detached", timeout: 5_000 });
    expect(!(await p.content()).includes(tail), "the token is left in the page after the route");
    await p.goBack();
    await p.waitForSelector("#content .tk .tk-cn", { timeout: 10_000 });
    expect((await p.$("#content .tk-new")) === null, "the token's card came back");
    // A typed name: the server's question before the route leaves; Keep stays with the text.
    await p.fill("#content [data-k=tk-name]", "Typed, not made");
    await p.evaluate(() => (location.hash = "#/agenda"));
    await p.waitForSelector(".dlg", { timeout: 5_000 });
    const discard = (await (await api("/api/view/tokens")).json()).connect.discard;
    expect((await p.textContent(".dlg h3")) === discard.title, `question "${await p.textContent(".dlg h3")}"`);
    await p.click(".dlg .dft button >> nth=0");
    await p.waitForSelector(".dlg", { state: "detached" });
    expect((await p.inputValue("#content [data-k=tk-name]")) === "Typed, not made", "Keep lost the typed name");
    await p.close();
    await tkReset();
    const a = await tkAdd("QA Chrome");
    const b = await tkAdd("QA Edge");
    const q = await tkOpened();
    let posts = 0;
    q.on("request", (r) => {
      if (r.method() === "POST" && r.url().includes("/revoke")) posts++;
    });
    await q.click(`#content [data-k=rv-${a.id}]`);
    await q.waitForSelector(".dlg");
    expect((await q.textContent(".dlg h3")) === "Revoke “QA Chrome”?", `question "${await q.textContent(".dlg h3")}"`);
    expect(JSON.stringify(await q.locator(".dlg .dft button").allTextContents()) === JSON.stringify(["Keep", "Revoke"]), "the question's buttons");
    await q.click(".dlg .dft button >> nth=0");
    await q.waitForSelector(".dlg", { state: "detached" });
    expect(posts === 0, `${posts} requests after Keep`);
    await q.click(`#content [data-k=rv-${a.id}]`);
    await q.click(".dlg .dft button >> nth=-1");
    await q.waitForSelector(`#content [data-k=rv-${a.id}]`, { state: "detached", timeout: 10_000 });
    expect(posts === 1, `${posts} revoke requests`);
    expect((await toast(q)).includes("Revoked “QA Chrome”."), "the server's toast");
    expect((await active(q)) === `rv-${b.id}`, `focus after Revoke on ${await active(q)}`);
    expect((await q.textContent(`#content [data-row="${a.id}"]`)).includes("Revoked"), "the revoked row is not listed grey");
    await q.close();
    await tkReset();
  });

  await step("N10.18", "Browser extension with tokens and the new token at 900, 1100, 1280, 1440, 1920 and 420 px: no overlap, no sideways scroll, no token or id cut", async () => {
    await tkReset();
    for (const n of ["Chrome on the work laptop with a long name to wrap", "Firefox"]) await tkAdd(n);
    const p = await tkOpened();
    await p.fill("#content [data-k=tk-name]", "Edge");
    await p.click("#content [data-k=tk-create]");
    await p.waitForSelector("#content .tk-new [data-k=tk-token]", { timeout: 15_000 });
    for (const width of [900, 1100, 1280, 1440, 1920, 420]) {
      await p.setViewportSize({ width, height: 860 });
      const bad = await p.evaluate(() => {
        const out = [];
        const se = document.scrollingElement;
        if (se.scrollWidth > se.clientWidth) out.push(`page ${se.scrollWidth}>${se.clientWidth}`);
        const body = document.querySelector("#content .sbody").getBoundingClientRect();
        const list = document.querySelector("#content .nt-main").getBoundingClientRect();
        const card = document.querySelector("#content .tk-new").getBoundingClientRect();
        if (card.right > body.right + 0.5) out.push("card past the body");
        if (list.left < card.right - 0.5 && card.left < list.right - 0.5 && list.top < card.bottom - 0.5 && card.top < list.bottom - 0.5) out.push("card over the list");
        const box = document.querySelector("#content [data-k=tk-token]");
        if (box.scrollWidth > box.clientWidth + 1 || box.scrollHeight > box.clientHeight + 1) out.push("token cut");
        for (const el of document.querySelectorAll("#content .tk .btn, #content .tk .chrow .nm, #content .tk .chrow .hint")) {
          if (el.scrollWidth > el.clientWidth + 1) out.push(`cut ${el.className || el.tagName} "${el.textContent.trim().slice(0, 20)}"`);
        }
        return out;
      });
      expect(bad.length === 0, `${width}px: ${bad.join("; ")}`);
    }
    await p.close();
    await tkReset();
  });

  await step("N10.19", "a toast in Settings at 900, 1100, 1280, 1440 and 420 px covers no control of the section list and not the sidebar's status block", async () => {
    await tkReset();
    for (const width of [900, 1100, 1280, 1440, 420]) {
      const t = await tkAdd(`Toast at ${width}`);
      const p = await tkOpened();
      await p.setViewportSize({ width, height: 760 });
      await p.click(`#content [data-k=rv-${t.id}]`);
      await p.click(".dlg .dft button >> nth=-1");
      await p.waitForSelector(".toasts .toast", { timeout: 10_000 });
      const bad = await p.evaluate(() => {
        const hit = (a, b) => a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5;
        const shown = (el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden";
        };
        const out = [];
        for (const toast of document.querySelectorAll(".toasts .toast")) {
          const r = toast.getBoundingClientRect();
          for (const el of document.querySelectorAll(".sbf, .snav a, .snav button")) {
            if (shown(el) && hit(r, el.getBoundingClientRect())) out.push(`${el.className || el.tagName} "${el.textContent.trim().slice(0, 24)}"`);
          }
        }
        return out;
      });
      expect(bad.length === 0, `${width}px: the toast covers ${bad.join("; ")}`);
      await p.close();
    }
    await tkReset();
  });

  await step("N10.20", "each kind with a QA fixture (scripts/qa/channels/<kind>.mjs `ui.fields`) connects from its card with the fixture's values", async () => {
    await reset();
    // The fixtures reach the stream's fake services: the sink (Pushover's API) and the SMTP server.
    const stream = { qa, spawnChild };
    const fake = await startFakeSink(stream, qa.ports.sink);
    const shown = (await view()).channels.map((c) => c.kind);
    const dir = join(dirname(fileURLToPath(import.meta.url)), "..", "channels");
    let tried = 0;
    try {
      for (const f of readdirSync(dir).filter((x) => x.endsWith(".mjs")).sort()) {
        const mod = await import(pathToFileURL(join(dir, f)).href);
        if (!mod.ui?.fields || !shown.includes(mod.kind)) continue;
        tried++;
        const p = await opened();
        await p.click(`${row(mod.kind)} [data-k=${mod.kind}-set-up]`);
        await p.waitForSelector("#content .nt-card [data-k=card-connect]");
        for (const [name, value] of Object.entries(await mod.ui.fields(fake, stream))) {
          if (name === "preset") {
            await p.click(`#content .nt-card [data-k=card-preset] [data-value=${value || "other"}]`);
            continue;
          }
          // The page writes a field's key as ui/notifications.js `key` does: other than a-z, 0-9 and "-" becomes "-".
          const sel = `#content .nt-card [data-k=f-${name.replace(/[^a-z0-9-]/gi, "-")}]`;
          if ((await p.$eval(sel, (e) => e.tagName)) === "SELECT") await p.selectOption(sel, String(value));
          else await p.fill(sel, String(value));
        }
        await p.click("#content .nt-card [data-k=card-connect]");
        const state = await waitFor(async () => {
          const c = (await view()).channels.find((x) => x.kind === mod.kind);
          return c.state === "connected" ? c.state : null;
        }, 15_000, 200);
        expect(state === "connected", `${mod.kind} did not connect from its fixture: ${await p.textContent("#content .nt-card").catch(() => "")}`);
        await p.close();
      }
      expect(tried > 0, "no channel fixture matched a kind the server offers");
    } finally {
      await reset();
      const done = new Promise((ok) => fake.child.once("exit", ok));
      fake.child.kill("SIGINT");
      await done;
    }
  });
}
