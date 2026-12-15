// The page's start: a link opens it with no page error and the token leaves
// the address; a page without a token, or reloaded once the token left, says
// the link expired; the Mac window is told once instead; an expired tab given
// a new link opens it; on an empty ledger every view says it is empty; a
// server restart leaves an open tab one expired state, with no toast loop.

import { CLI } from "../env.mjs";

export default async function boot({ step, newPage, link, base, pageErrors, expect, waitFor, spawnChild, seedLedger, home, args }) {
  const state = (p) => p.evaluate(() => document.getElementById("app")?.dataset.state);
  const drawnView = (p) => waitFor(() => p.evaluate(() => document.getElementById("app")?.dataset.state === "view" && document.getElementById("app").dataset.view).catch(() => null), 10_000, 100);

  await step("N1.1", "a link opens the new page: a view draws, the token leaves the address, no page error", async () => {
    const before = pageErrors.length;
    const p = await newPage(`${link}&view=jobs`);
    const state = await waitFor(() => p.evaluate(() => document.getElementById("app")?.dataset.state === "view" && document.getElementById("app").dataset.view), 10_000, 100);
    expect(state === "jobs", `the jobs view did not draw: ${state}`);
    expect(!(await p.evaluate(() => location.href)).includes("token="), "the token stayed in the address");
    expect(pageErrors.length === before, `page errors: ${pageErrors.slice(before).join("; ")}`);
    await p.close();
  });

  await step("N1.2", "without a token the page says the link expired", async () => {
    const p = await newPage(`${base}/#/agenda`);
    const state = await waitFor(() => p.evaluate(() => document.getElementById("app")?.dataset.state), 10_000, 100);
    expect(state === "link-expired", `state ${state}`);
    await p.close();
  });

  await step("N1.3", "a reload once the token left the address shows the expired page", async () => {
    const p = await newPage(link);
    expect(Boolean(await drawnView(p)), "no view drew");
    await p.reload();
    expect((await waitFor(async () => (await state(p)) === "link-expired", 10_000, 100)) === true, `state after the reload: ${await state(p)}`);
    await p.close();
  });

  await step("N1.4", "the page in the Mac window without a token posts expired once, shows Reconnecting and Reload, never the browser's expired text", async () => {
    const p = await newPage();
    // WKWebView's script message handler, as the app registers it; the page sees only postMessage.
    await p.addInitScript(() => {
      window.__posted = [];
      window.webkit = { messageHandlers: { tidegap: { postMessage: (body) => window.__posted.push(body) } } };
    });
    await p.goto(`${base}/#/journal`);
    expect((await waitFor(async () => (await state(p)) === "reconnecting", 10_000, 100)) === true, `state ${await state(p)}`);
    await p.waitForTimeout(1_000);
    const posted = await p.evaluate(() => window.__posted);
    expect(JSON.stringify(posted) === JSON.stringify(["expired"]), `posted: ${JSON.stringify(posted)}`);
    const text = await p.evaluate(() => document.body.textContent);
    expect(text.includes("Reconnecting to Tidegap"), "no Reconnecting line");
    expect(!/tidegap ui|link has expired/.test(text), "the Mac window shows the browser's expired text");
    expect((await p.locator("#app button", { hasText: "Reload" }).count()) === 1, "no one Reload button");
    await p.close();
  });

  await step("N1.5", "an expired tab given a new #token= link opens the Agenda and the token leaves the address", async () => {
    const p = await newPage(`${base}/#/journal`);
    expect((await waitFor(async () => (await state(p)) === "link-expired", 10_000, 100)) === true, `state ${await state(p)}`);
    // The new token boots the page again: a reload, so wait for it before reading.
    await Promise.all([p.waitForEvent("load", { timeout: 10_000 }).catch(() => {}), p.evaluate((hash) => (location.hash = hash), new URL(link).hash).catch(() => {})]);
    expect((await drawnView(p)) === "agenda", `view ${await p.evaluate(() => document.getElementById("app")?.dataset.view)}`);
    const hash = await p.evaluate(() => location.hash);
    expect(hash.startsWith("#/agenda"), `address: ${hash}`);
    expect(!p.url().includes("token="), "the token stayed in the address");
    await p.close();
  });

  // A server of this flow's own on an empty ledger: the empty views, then a restart under an open tab.
  const port = args.portBase + 12;
  const db = `${home}/empty.db`;
  seedLedger(db, ["--empty"]);
  const startEmpty = async () => {
    const child = spawnChild(process.execPath, [CLI, "ui", "--no-open", "--db", db, "--port", String(port), "--region", "FR"]);
    const url = await waitFor(() => /(http:\/\/127\.0\.0\.1:\d+\/\S*#token=\S+)/.exec(child.output)?.[1], 20_000);
    expect(Boolean(url), "the empty ledger's server did not start");
    return { child, url: url.trim() };
  };
  const stop = async (child) => {
    const done = new Promise((ok) => child.once("exit", ok));
    child.kill("SIGINT");
    await done;
  };
  let empty = await startEmpty();
  let tab = null;

  await step("N1.6", "an empty ledger: the Agenda, Journal, Timeline and Jobs each show the server's empty message, with no page error", async () => {
    const before = pageErrors.length;
    const auth = { authorization: `Bearer ${/#token=([\w-]+)/.exec(empty.url)[1]}` };
    const views = { agenda: (a) => a.empty?.title, journal: (a) => a.empty?.title, timeline: (a) => a.list?.empty, jobs: (a) => a.empty?.title };
    tab = await newPage(empty.url);
    expect(Boolean(await drawnView(tab)), "no view drew");
    for (const [view, title] of Object.entries(views)) {
      const answer = await (await fetch(`http://127.0.0.1:${port}/api/view/${view}?tz=UTC`, { headers: auth })).json();
      const want = title(answer);
      expect(Boolean(want), `the server's ${view} answer has no empty message`);
      await tab.evaluate((v) => (location.hash = `#/${v}`), view);
      const shown = await waitFor(() => tab.evaluate(() => document.querySelector("#content .empty h2")?.textContent?.trim() ?? ""), 10_000, 100);
      expect(shown === want, `${view}: ${JSON.stringify(shown)} is not ${JSON.stringify(want)}`);
    }
    expect(pageErrors.length === before, `page errors: ${pageErrors.slice(before).join("; ")}`);
  });

  await step("N1.7", "a server restart: the open tab shows one expired state and no toast loop", async () => {
    expect(tab !== null, "no open tab from N1.6");
    await tab.evaluate(() => (location.hash = "#/agenda"));
    await stop(empty.child);
    empty = await startEmpty();
    // The tab's next read (the feed reconnects) meets a token the new server does not know.
    const expired = await waitFor(async () => ["link-expired", "expired"].includes(await state(tab)), 30_000, 200);
    expect(expired === true, `state after the restart: ${await state(tab)}`);
    await tab.waitForTimeout(3_000);
    expect(["link-expired", "expired"].includes(await state(tab)), `the expired state did not hold: ${await state(tab)}`);
    const toasts = await tab.$$eval(".toasts .toast", (els) => els.length);
    expect(toasts === 0, `${toasts} toasts under the expired page`);
    expect((await tab.$$("#app h1")).length === 1, "not one expired heading");
  });
  await tab?.close().catch(() => {});
  await stop(empty.child);
}
