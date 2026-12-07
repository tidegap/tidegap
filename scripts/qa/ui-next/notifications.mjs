// Settings › Notifications in a real browser, against a fake receiver only
// (packages/cli/test/fixtures/fake-sink.ts on the flow's own port): the
// server's kinds in its order, a one-step card (Connect sends what was typed
// once, Enter submits, nothing typed stays), a refused value at its field, a
// failed test message under the form, Send test, Disconnect keeps the
// settings, Remove asks with the server's words, events and quiet hours, the
// daily summary, the keyboard path, leaving with a card open, and the widths.
// Each step removes the channels it finds first and scripts the receiver it
// needs, so no step depends on another or on the clock.

import { FAKE_SINK } from "../env.mjs";

export default async function notifications({ step, newPage, base, token, pageErrors, expect, waitFor, spawnChild, args }) {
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
    await p.click(`${row("webhook")} .evc button:has-text("${ev.label}")`);
    await waitFor(async () => (await view()).channels.find((x) => x.kind === "webhook").events.find((e) => e.kind === ev.kind).on, 10_000, 100);
    await p.waitForSelector(`${row("webhook")} .evc button[aria-pressed=true]:has-text("${ev.label}")`, { timeout: 5_000 });
    const quiet = before.quiet.on;
    await p.click(`${row("webhook")} [data-k=webhook-quiet]`);
    await waitFor(async () => (await view()).channels.find((x) => x.kind === "webhook").quiet.on !== quiet, 10_000, 100);
    await waitFor(async () => (await active(p)) === "webhook-quiet", 5_000, 50);
    await p.close();
  });

  await step("N10.7", "the daily summary: the time as typed is stored and toasted", async () => {
    await reset();
    const p = await opened();
    await p.fill("#content [data-k=digest]", "07:30");
    await p.dispatchEvent("#content [data-k=digest]", "change");
    await waitFor(async () => (await view()).digest.at === "07:30", 10_000, 100);
    await waitFor(async () => (await p.$(".toasts .toast")) !== null, 5_000, 50);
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
    await p.waitForSelector(`${row("telegram")} .nt-tg`, { timeout: 5_000 });
    await p.close();
  });

  await step("N10.9", "leaving with typed text: the route goes, the card and what was typed are gone, no request follows", async () => {
    await reset();
    const p = await opened();
    let posts = 0;
    p.on("request", (r) => {
      if (r.method() === "POST" && r.url().includes("/api/integrations/")) posts++;
    });
    await p.click(`${row("webhook")} [data-k=webhook-set-up]`);
    await p.fill("#content .nt-card [data-k=f-url]", "https://left.example/typed-secret-4q");
    // Through the router, as a link or Back does.
    await p.evaluate(() => (location.hash = "#/agenda"));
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
        if (list.left < card.right - 0.5 && card.left < list.right - 0.5 && list.top < card.bottom - 0.5 && card.top < list.bottom - 0.5) out.push("card over the list");
        for (const el of document.querySelectorAll("#content .chrow .nm, #content .chrow .btn, #content .chrow .sdot, #content .evc button, #content .nt-card label, #content .nt-card .btn, #content .nt-card .seg button, #content .nt-card .inp, #content .nt-dg > *")) {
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
}
