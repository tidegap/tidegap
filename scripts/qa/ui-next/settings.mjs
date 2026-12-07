// Settings in a real browser: the sections and their routes (reload and Back
// restore the section), the keyboard path through the section list, the theme
// (one request per press, repaints at once, survives a reload, follows a
// change made elsewhere, a refusal at its field), the five widths, a caller
// that may not open Settings, and the Grid region (search and pick, Use
// automatic, locked by start). Each step sets the theme or region it needs.

import { CLI } from "../env.mjs";

export default async function settings({ step, newPage, base, token, pageErrors, expect, waitFor, spawnChild, seedLedger, home, args }) {
  const at = (route) => `${base}/#token=${token}&view=${encodeURIComponent(route)}`;
  const drawn = (p) => p.waitForSelector("#content .snav a[aria-current=page]", { timeout: 10_000 });
  const api = (path, init = {}, bearer = token) => fetch(`${base}${path}`, { ...init, headers: { authorization: `Bearer ${bearer}`, ...(init.body ? { "content-type": "application/json" } : {}), ...init.headers } });
  const setTheme = (theme) => api("/api/settings/appearance", { method: "POST", body: JSON.stringify({ theme }) });
  const current = (p) => p.getAttribute("#content .snav a[aria-current=page]", "data-id");
  const checked = (p) => p.getAttribute("#content .seg [aria-checked=true]", "data-value");

  await step("N9.1", "the server's sections in its order; each route marks its section; reload and Back restore it", async () => {
    const before = pageErrors.length;
    expect((await setTheme("system")).ok, "theme reset failed");
    const p = await newPage(at("settings/general"));
    await drawn(p);
    const labels = await p.$$eval("#content .snav a .nl", (els) => els.map((e) => e.textContent));
    const answer = await (await api("/api/view/settings")).json();
    expect(JSON.stringify(labels) === JSON.stringify(answer.nav.map((n) => n.label)), `nav ${labels}`);
    expect((await current(p)) === "general", "general is not current");
    for (const id of ["region", "limits", "notifications", "extension"]) {
      await p.click(`#content .snav a[data-id=${id}]`);
      await waitFor(async () => (await current(p)) === id, 5_000, 50);
      expect(location(await p.url()) === `#/settings/${id}`, `route ${await p.url()}`);
      const label = answer.nav.find((n) => n.id === id).label;
      expect((await p.textContent("#content .sbody h2")) === label, `${id}: heading`);
    }
    // Back: the section before.
    await p.goBack();
    await waitFor(async () => (await current(p)) === "notifications", 5_000, 50);
    await p.close();
    // A reload: the token lives in memory only, so the page opens again from a link that names the route.
    const q = await newPage(at("settings/limits"));
    await drawn(q);
    expect((await current(q)) === "limits", `reopened at ${await current(q)}`);
    await q.close();
    expect(pageErrors.length === before, `page errors: ${pageErrors.slice(before).join("; ")}`);
  });

  await step("N9.2", "keyboard: Tab reaches the section list after the sidebar, Enter opens a section, the current one is named", async () => {
    const p = await newPage(at("settings/general"));
    await drawn(p);
    await p.focus("#content .snav a[data-id=general]");
    await p.keyboard.press("Tab");
    expect((await p.evaluate(() => document.activeElement?.getAttribute("data-id"))) === "region", "Tab did not move to the next section");
    await p.keyboard.press("Enter");
    await waitFor(async () => (await current(p)) === "region", 5_000, 50);
    const name = await p.evaluate(() => {
      const a = document.querySelector("#content .snav a[aria-current=page]");
      return a ? a.textContent : "";
    });
    expect(/Grid region/.test(name), `current section ${name}`);
    await p.close();
  });

  await step("N9.3", "the theme: a press repaints at once, a double press sends one request, the choice survives a reload", async () => {
    expect((await setTheme("system")).ok, "theme reset failed");
    const p = await newPage(at("settings/general"));
    await p.waitForSelector("#content .seg");
    let posts = 0;
    p.on("request", (r) => {
      if (r.method() === "POST" && r.url().endsWith("/api/settings/appearance")) posts++;
    });
    // The answer is held back a moment, so the second press lands while the first is in flight.
    await p.route("**/api/settings/appearance", async (r) => {
      await new Promise((ok) => setTimeout(ok, 800));
      await r.continue();
    });
    await p.click("#content .seg [data-value=dark]");
    await p.click("#content .seg [data-value=light]");
    expect((await p.evaluate(() => document.documentElement.dataset.theme)) === "dark", "no repaint at once");
    // A step that counts requests waits 5 s for a late one.
    await p.waitForTimeout(5_000);
    expect(posts === 1, `posts ${posts}`);
    expect((await checked(p)) === "dark", `after the presses ${await checked(p)}`);
    await p.close();
    // Opened again (a reload needs a new link): the stored choice, painted from the first frame.
    const q = await newPage(at("settings/general"));
    expect((await q.evaluate(() => document.documentElement.dataset.theme)) === "dark", "reopen lost the theme");
    await q.waitForSelector("#content .seg");
    expect((await checked(q)) === "dark", `after reopen ${await checked(q)}`);
    expect((await setTheme("system")).ok, "theme reset failed");
    await q.close();
  });

  await step("N9.4", "a theme changed elsewhere: the open page follows the server's answer", async () => {
    expect((await setTheme("system")).ok, "theme reset failed");
    const p = await newPage(at("settings/general"));
    await p.waitForSelector("#content .seg");
    expect((await setTheme("light")).ok, "theme write failed");
    await waitFor(async () => (await checked(p)) === "light", 10_000, 50);
    expect((await setTheme("system")).ok, "theme reset failed");
    await waitFor(async () => (await checked(p)) === "system", 10_000, 50);
    await p.close();
  });

  await step("N9.5", "a refused save shows the server's sentence at the field and puts the theme back", async () => {
    expect((await setTheme("system")).ok, "theme reset failed");
    const p = await newPage(at("settings/general"));
    await p.waitForSelector("#content .seg");
    const sentence = "Too many theme changes; try again in a minute.";
    await p.route("**/api/settings/appearance", (r) => r.fulfill({ status: 429, contentType: "application/json", body: JSON.stringify({ error: sentence }) }));
    await p.click("#content .seg [data-value=light]");
    await p.waitForSelector("#content .fld .err");
    expect((await p.textContent("#content .fld .err")).trim() === sentence, "the sentence is not at the field");
    expect((await checked(p)) === "system", `checked ${await checked(p)}`);
    expect((await p.evaluate(() => document.documentElement.dataset.theme)) === "system", "the theme stayed changed");
    await p.close();
  });

  await step("N9.6", "900, 1100, 1280, 1440, 1920 and 420 px: no overlap, no sideways scroll, nothing cut", async () => {
    expect((await setTheme("system")).ok, "theme reset failed");
    const p = await newPage();
    for (const [width, route] of [900, 1100, 1280, 1440, 1920, 420].flatMap((w) => [[w, "settings/general"], [w, "settings/region"]])) {
      await p.setViewportSize({ width, height: 860 });
      await p.goto(at(route));
      await p.waitForSelector(route.endsWith("region") ? "#content .rg-a" : "#content .seg");
      const bad = await p.evaluate(() => {
        const out = [];
        const se = document.scrollingElement;
        if (se.scrollWidth > se.clientWidth) out.push(`page ${se.scrollWidth}>${se.clientWidth}`);
        const content = document.getElementById("content");
        if (content.scrollWidth > content.clientWidth) out.push(`content ${content.scrollWidth}>${content.clientWidth}`);
        const nav = document.querySelector("#content .snav").getBoundingClientRect();
        const body = document.querySelector("#content .sbody").getBoundingClientRect();
        const overlap = !(nav.right <= body.left + 0.5 || nav.bottom <= body.top + 0.5);
        if (overlap) out.push("nav over body");
        for (const el of document.querySelectorAll("#content .snav .nav, #content .snav .nav > *, #content .seg button, #content .kv dt, #content .kv dd, #content .sbody h2, #content .rg-a > *, #content .rg-acts button, #content .rg-d > *")) {
          if (!el.classList.contains("sr") && el.scrollWidth > el.clientWidth + 1) out.push(`cut ${el.className || el.tagName} "${el.textContent.trim().slice(0, 20)}"`);
        }
        const links = [...document.querySelectorAll("#content .snav .nav")].map((a) => a.getBoundingClientRect());
        links.forEach((a, i) => links.slice(i + 1).forEach((b) => {
          if (a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5) out.push("nav items overlap");
        }));
        return out;
      });
      expect(bad.length === 0, `${width}px ${route}: ${bad.join("; ")}`);
    }
    await p.close();
  });

  await step("N9.7", "a caller that may not open Settings (an extension token) gets no Settings answer and no secret", async () => {
    const added = await api("/api/clients", { method: "POST", body: JSON.stringify({ name: "qa settings", kind: "extension" }) });
    expect(added.status === 201, `client add ${added.status}`);
    const { client, token: ext } = await added.json();
    try {
      const res = await api("/api/view/settings", {}, ext);
      const text = await res.text();
      expect(res.status === 403, `settings for an extension: ${res.status}`);
      expect(!text.includes(token) && !text.includes(ext) && !/bot_token|secret/i.test(text), "a secret in the refusal");
      const write = await api("/api/settings/appearance", { method: "POST", body: JSON.stringify({ theme: "dark" }) }, ext);
      expect(write.status === 403 || write.status === 401, `theme write by an extension: ${write.status}`);
      const after = await (await api("/api/view/settings")).json();
      expect(after.general.appearance.theme !== "dark", "an extension changed the theme");
    } finally {
      await api(`/api/clients/${encodeURIComponent(client.id)}/revoke`, { method: "POST" });
      await setTheme("system");
    }
  });

  // The flow's page server is started with --region FR (locked); search and pick need one started without it.
  let open = null;
  const unlocked = async () => {
    if (open) return open;
    const port = args.portBase + 9;
    const db = `${home}/seed-region.db`;
    seedLedger(db);
    const child = spawnChild(process.execPath, [CLI, "ui", "--no-open", "--db", db, "--port", String(port)], { env: { TIDEGAP_UI_NEXT: "1", TZ: "Europe/Paris" } });
    const link = await waitFor(() => /(http:\/\/127\.0\.0\.1:\d+\/\S*#token=\S+)/.exec(child.output)?.[1], 20_000);
    expect(Boolean(link), "the page server without --region did not start");
    const tok = /#token=([\w-]+)/.exec(link)[1];
    const b2 = `http://127.0.0.1:${port}`;
    const call = (path, init = {}) => fetch(`${b2}${path}`, { ...init, headers: { authorization: `Bearer ${tok}`, ...(init.body ? { "content-type": "application/json" } : {}) } });
    open = { child, at: (route) => `${b2}/#token=${tok}&view=${encodeURIComponent(route)}`, setRegion: (zone) => call("/api/settings/region", { method: "POST", body: JSON.stringify({ zone }) }), view: async (q) => (await call(`/api/view/settings${q ? `?q=${encodeURIComponent(q)}` : ""}`)).json() };
    return open;
  };
  const navHint = (p) => p.textContent("#content .snav a[data-id=region] small").then((t) => t?.trim());

  await step("N9.8", "Grid region: search and pick; a double click on Use sends one request; the nav hint follows", async () => {
    const u = await unlocked();
    expect((await u.setRegion("auto")).ok, "region reset failed");
    const p = await newPage(u.at("settings/region"));
    await p.waitForSelector("#content .rg-q");
    const searches = [];
    const saves = [];
    p.on("request", (r) => {
      if (r.url().includes("/api/view/settings?")) searches.push(new URL(r.url()).searchParams.get("q"));
      if (r.url().endsWith("/api/settings/region") && r.method() === "POST") saves.push(r.postData());
    });
    await p.click("#content .rg-q");
    await p.keyboard.type("pol");
    const answer = (await u.view("pol")).region.search.items.map((i) => i.value);
    const listed = () => p.$$eval("#content .rg-list [role=option]", (els) => els.map((e) => e.dataset.value).join());
    await waitFor(async () => (await listed()) === answer.join(), 10_000);
    expect(searches.at(-1) === "pol", `searches ${JSON.stringify(searches)}`);
    expect(searches.length <= 2, `typing sent ${searches.length} searches`);
    expect((await listed()) === answer.join(), `list ${await listed()} is not the server's ${answer}`);
    await p.keyboard.press("ArrowDown");
    await p.keyboard.press("Enter");
    await p.waitForSelector("#content [data-k=ruse]");
    await p.dblclick("#content [data-k=ruse]");
    await waitFor(async () => (await navHint(p)) === "PL", 10_000);
    expect((await navHint(p)) === "PL", `nav hint ${await navHint(p)}`);
    expect(saves.length === 1, `${saves.length} saves for a double click`);
    expect((await p.textContent("#content .rg-a b")).trim() === "Poland (PL)", "the answer did not follow");
    // A new open of the link, not a reload: the token lives only in memory (as in the other flows).
    const again = await newPage(u.at("settings/region"));
    await again.waitForSelector("#content [data-k=rchange]");
    expect((await again.textContent("#content .rg-a b")).trim() === "Poland (PL)", "the choice did not survive a new open");
    await again.close();
    expect(pageErrors.length === 0, pageErrors.join("; "));
    await p.close();
  });

  await step("N9.9", "Grid region: Change… opens the search, Escape gives it the focus back; Use automatic", async () => {
    const u = await unlocked();
    expect((await u.setRegion("PL")).ok, "storing PL failed");
    const p = await newPage(u.at("settings/region"));
    await p.waitForSelector("#content [data-k=rchange]");
    await p.click("#content [data-k=rchange]");
    await p.waitForSelector("#content .rg-q");
    expect(await p.evaluate(() => document.activeElement?.classList.contains("rg-q")), "the search has no focus");
    await p.keyboard.press("Escape");
    await p.waitForSelector("#content .rg-q", { state: "detached" });
    expect((await p.evaluate(() => document.activeElement?.dataset.k)) === "rchange", "Escape did not give Change… the focus");
    const label = (await u.view()).region.use_auto.label;
    expect((await p.textContent("#content [data-k=rauto]")).trim() === label, "Use automatic is not the server's label");
    await p.click("#content [data-k=rauto]");
    await waitFor(async () => (await navHint(p)) === "FR", 10_000);
    expect((await navHint(p)) === "FR", `nav hint ${await navHint(p)}`);
    expect((await u.view()).region.state === "automatic", "the server is not automatic");
    await p.close();
  });

  await step("N9.10", "Grid region locked by start: Change… visible, disabled, the server's reason beside it, Details", async () => {
    const want = (await (await api("/api/view/settings")).json()).region;
    const p = await newPage(at("settings/region"));
    await p.waitForSelector("#content .rg-acts .why");
    expect((await p.getAttribute("#content [data-k=rchange]", "aria-disabled")) === "true", "Change… is not disabled");
    expect(await p.isVisible("#content [data-k=rchange]"), "Change… is hidden");
    expect((await p.textContent("#content .rg-acts .why")).trim() === want.change.state.reason, "the reason is not the server's");
    expect(await p.isVisible("#content .rg-acts .why"), "the reason is not on screen");
    expect((await p.textContent("#content .rg-d code")).trim() === want.details.value, "Details is not the server's");
    await p.click("#content [data-k=rchange]", { force: true });
    expect((await p.$("#content .rg-q")) === null, "a locked Change… opened the search");
    await p.close();
  });
}

/** The fragment of a page address. */
function location(url) {
  return new URL(url).hash;
}
