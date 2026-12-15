// Settings in a real browser: the sections and their routes (reload and Back
// restore the section), the keyboard path through the section list, the theme
// (one request per press, repaints at once, survives a reload, follows a
// change made elsewhere, a refusal at its field), the five widths, a caller
// that may not open Settings, the Grid region (search and pick, Use
// automatic, locked by start) and the Run limits (save a cell, a refused
// value, No limit and Use default). Each step sets the theme, region or
// limits it needs.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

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

  await step("N9.4", "a theme changed elsewhere (another page, the config file): the open page follows the server's answer", async () => {
    expect((await setTheme("system")).ok, "theme reset failed");
    const p = await newPage(at("settings/general"));
    await p.waitForSelector("#content .seg");
    expect((await setTheme("light")).ok, "theme write failed");
    await waitFor(async () => (await checked(p)) === "light", 10_000, 50);
    // The CLI or a hand edit writes the config file: the open page follows too, without a reload.
    await p.evaluate(() => (window.__noReload = true));
    const config = join(home, ".tidegap", "config");
    const lines = existsSync(config) ? readFileSync(config, "utf8").split("\n").filter((l) => l && !l.startsWith("TIDEGAP_UI_THEME=")) : [];
    writeFileSync(config, [...lines, "TIDEGAP_UI_THEME=dark", ""].join("\n"));
    await waitFor(async () => (await checked(p)) === "dark" && (await p.evaluate(() => document.documentElement.dataset.theme)) === "dark", 10_000, 50);
    expect(await p.evaluate(() => window.__noReload === true), "the page reloaded");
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
    for (const [width, route] of [900, 1100, 1280, 1440, 1920, 420].flatMap((w) => [[w, "settings/general"], [w, "settings/region"], [w, "settings/limits"]])) {
      await p.setViewportSize({ width, height: 860 });
      await p.goto(at(route));
      await p.waitForSelector({ "settings/region": "#content .rg-a", "settings/limits": "#content .lm" }[route] ?? "#content .seg");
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
        for (const el of document.querySelectorAll("#content .snav .nav, #content .snav .nav > *, #content .seg button, #content .kv dt, #content .kv dd, #content .sbody h2, #content .rg-a > *, #content .rg-acts button, #content .rg-d > *, #content .lm-t th, #content .lm .cell, #content .lm .cell > *, #content .lm-k dt, #content .lm-k b")) {
          if (!el.classList.contains("sr") && el.scrollWidth > el.clientWidth + 1) out.push(`cut ${el.className || el.tagName} "${el.textContent.trim().slice(0, 20)}"`);
        }
        // The limits: the table or the cards, whichever is shown, inside the body.
        const lm = document.querySelector("#content .lm");
        if (lm) {
          const box = lm.getBoundingClientRect();
          for (const el of lm.querySelectorAll(".lm-t, .lm-k")) {
            const r = el.getBoundingClientRect();
            if (r.width && r.right > box.right + 0.5) out.push(`limits ${el.className} past the body ${Math.round(r.right)}>${Math.round(box.right)}`);
          }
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
    const child = spawnChild(process.execPath, [CLI, "ui", "--no-open", "--db", db, "--port", String(port)], { env: { TZ: "Europe/Paris" } });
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
    // The automatic choice stays first while something is typed, then the server's matches.
    const found = (await u.view("pol")).region.search;
    const answer = [found.auto.value, ...found.items.map((i) => i.value)];
    const listed = () => p.$$eval("#content .rg-list [role=option]", (els) => els.map((e) => e.dataset.value).join());
    await waitFor(async () => (await listed()) === answer.join(), 10_000);
    expect(searches.at(-1) === "pol", `searches ${JSON.stringify(searches)}`);
    expect(searches.length <= 2, `typing sent ${searches.length} searches`);
    expect((await listed()) === answer.join(), `list ${await listed()} is not the server's ${answer}`);
    await p.keyboard.press("ArrowDown");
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

  // Run limits: each step puts the limits it touches back to the default first (Use default = null).
  const limit = (setting, runners, value) => api("/api/view/limits", { method: "POST", body: JSON.stringify({ setting, runners, value }) });
  const limitsAnswer = async () => (await (await api("/api/view/settings")).json()).limits;
  // The cell as a person sees it: the table's, or the card's in a narrow column.
  const cell = (p, ri, ci) => p.locator(`[data-k=lt-${ri}-${ci}]:visible, [data-k=lc-${ri}-${ci}]:visible`).first();
  const editor = ".pop.lm-ed";

  await step("N9.11", "Run limits: a cell opens its editor; Save sends what was typed once, even on a double press; the cell shows the new value and holds the focus", async () => {
    expect((await limit("llm_timeout", ["claude-code"], null)).ok, "limit reset failed");
    const p = await newPage(at("settings/limits"));
    await p.waitForSelector("#content .lm-t");
    let posts = 0;
    p.on("request", (r) => {
      if (r.method() === "POST" && r.url().endsWith("/api/view/limits")) posts++;
    });
    await p.route("**/api/view/limits", async (r) => {
      await new Promise((ok) => setTimeout(ok, 800));
      await r.continue();
    });
    await cell(p, 2, 1).click();
    await p.waitForSelector(`${editor} [data-k=lin]`);
    const focused = await p.evaluate(() => `${document.activeElement?.tagName} ${document.activeElement?.className} ${document.activeElement?.getAttribute("data-k")}`);
    expect(focused.endsWith(" lin"), `the field has no focus: ${focused}`);
    await p.fill(`${editor} [data-k=lin]`, "45m");
    await p.click(`${editor} [data-k=lsave]`);
    await p.click(`${editor} [data-k=lsave]`, { timeout: 2_000 }).catch(() => {});
    await p.keyboard.press("Enter");
    await p.waitForSelector(editor, { state: "detached", timeout: 10_000 });
    // A step that counts requests waits 5 s for a late one.
    await p.waitForTimeout(5_000);
    expect(posts === 1, `posts ${posts}`);
    const want = (await limitsAnswer()).rows[2].cells[1];
    expect(want.value === "45 min" && want.source === "set here", `stored ${want.value} ${want.source}`);
    expect((await cell(p, 2, 1).textContent()).includes(want.value), "the cell does not show the new value");
    expect((await p.evaluate(() => document.activeElement?.getAttribute("data-k"))) === "lt-2-1", "the focus did not go back to the cell");
    await p.close();
    expect((await limit("llm_timeout", ["claude-code"], null)).ok, "limit reset failed");
  });

  await step("N9.12", "Run limits: a refused value shows the server's sentence at its field, keeps what was typed, holds the focus there; Escape closes without a request", async () => {
    const p = await newPage(at("settings/limits"));
    await p.waitForSelector("#content .lm-t");
    await cell(p, 2, 1).click();
    await p.fill(`${editor} [data-k=lin]`, "0");
    await p.click(`${editor} [data-k=lsave]`);
    await p.waitForSelector(`${editor} .err`);
    const sentence = (await (await limit("llm_timeout", ["claude-code"], "0")).json()).error;
    expect((await p.textContent(`${editor} .err`)).trim() === sentence, "the sentence is not the server's");
    const field = await p.evaluate(() => {
      const el = document.querySelector(".pop.lm-ed [data-k=lin]");
      const err = document.querySelector(".pop.lm-ed .err");
      return { value: el.value, invalid: el.getAttribute("aria-invalid"), described: (el.getAttribute("aria-describedby") ?? "").split(" ").includes(err.id), focus: document.activeElement === el };
    });
    expect(field.value === "0" && field.invalid === "true" && field.described && field.focus, `field ${JSON.stringify(field)}`);
    let posts = 0;
    p.on("request", (r) => {
      if (r.method() === "POST" && r.url().endsWith("/api/view/limits")) posts++;
    });
    await p.keyboard.press("Escape");
    await p.waitForSelector(editor, { state: "detached" });
    expect((await p.evaluate(() => document.activeElement?.getAttribute("data-k"))) === "lt-2-1", "Escape did not give the cell the focus back");
    expect(posts === 0, `posts ${posts}`);
    await p.close();
  });

  await step("N9.13", "Run limits: No limit shows the server's warning first, Save no limit stores it; Use default puts it back; Use default at the default is disabled with the reason", async () => {
    expect((await limit("command_timeout", [], null)).ok, "limit reset failed");
    const p = await newPage(at("settings/limits"));
    await p.waitForSelector("#content .lm-t");
    await cell(p, 0, 0).click();
    const atDefault = (await limitsAnswer()).rows[0].cells[0].editor.use_default;
    expect((await p.textContent(`${editor} .dw .why`)).trim() === atDefault.state.reason, "Use default has not the server's reason");
    expect(await p.isVisible(`${editor} .dw .why`), "the reason is not on screen");
    await p.click(`${editor} button:has-text('No limit')`);
    await p.waitForSelector(`${editor} .call`);
    const nl = (await limitsAnswer()).rows[0].cells[0].editor.no_limit;
    expect((await p.textContent(`${editor} .call`)).trim() === nl.warning, "the warning is not the server's");
    expect((await limitsAnswer()).rows[0].cells[0].source === "default", "No limit stored before its own Save");
    await p.click(`${editor} [data-k=lsave]`);
    await p.waitForSelector(editor, { state: "detached", timeout: 10_000 });
    const stored = (await limitsAnswer()).rows[0].cells[0];
    expect(stored.source === "set here", `after Save no limit ${stored.value} ${stored.source}`);
    await waitFor(async () => (await cell(p, 0, 0).textContent()).includes(stored.value), 10_000, 50);
    await cell(p, 0, 0).click();
    await p.click(`${editor} button:has-text('${stored.editor.use_default.label}')`);
    await p.waitForSelector(editor, { state: "detached", timeout: 10_000 });
    expect((await limitsAnswer()).rows[0].cells[0].source === "default", "Use default did not put it back");
    await p.close();
  });

  await step("N9.14", "Run limits as the mockup: the table fills the section at 1280 and 1440; only the cell that stores a value says set here; a narrow card's values start at one left position; a low cell's editor opens at its cell inside a narrow window", async () => {
    expect((await limit("command_timeout", [], "45m")).ok, "limit set failed");
    const p = await newPage();
    try {
      for (const width of [1280, 1440]) {
        await p.setViewportSize({ width, height: 860 });
        await p.goto(at("settings/limits"));
        await p.waitForSelector("#content .lm-t");
        const fill = await p.evaluate(() => {
          const body = document.querySelector("#content .sbody");
          const cs = getComputedStyle(body);
          const inner = body.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
          return { table: document.querySelector("#content .lm-t").getBoundingClientRect().width, inner };
        });
        expect(Math.abs(fill.table - fill.inner) <= 1, `${width}px: the table is ${Math.round(fill.table)} px in a section of ${Math.round(fill.inner)} px`);
      }
      // The command time limit is stored for all runners only: the Commands row reads it from there.
      const sources = [await cell(p, 0, 0).locator("small").textContent(), await cell(p, 1, 0).locator("small").textContent()].map((t) => t.trim());
      const words = (await limitsAnswer()).rows.slice(0, 2).map((r) => r.cells[0].source);
      expect(words[0] === "set here" && words[1] === "all runners" && sources.join("|") === words.join("|"), `sources ${sources.join(" | ")}`);

      await p.setViewportSize({ width: 420, height: 860 });
      await p.goto(at("settings/limits"));
      await p.waitForSelector("#content .lm-c .lm-k");
      // Where each value's text starts, not its box: a right-aligned value starts further right in the same box.
      const lefts = await p.evaluate(() => [...document.querySelectorAll("#content .lm-k")].map((k) => [...k.querySelectorAll("dd")].map((d) => {
        const r = document.createRange();
        r.selectNodeContents(d);
        return Math.round(r.getBoundingClientRect().left);
      })));
      for (const card of lefts) expect(card.every((x) => Math.abs(x - card[0]) <= 1), `a card's values start at ${card.join(", ")}`);
      const placed = () => p.evaluate((sel) => {
        const pop = document.querySelector(sel);
        const r = pop.getBoundingClientRect();
        const a = document.querySelector(".lm-k button.cell.on").getBoundingClientRect();
        return { side: pop.getAttribute("data-side"), top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, at: a.top, ab: a.bottom, vw: innerWidth, vh: innerHeight };
      }, editor);
      const inside = (b) => b.left >= 0 && b.right <= b.vw && b.width <= b.vw && b.top >= 0 && b.bottom <= b.vh && b.at >= 0 && b.ab <= b.vh;
      // The mockup's narrow card: the Claude Code model time limit, low in the window; its editor opens under it, the cell in view.
      await cell(p, 2, 1).click();
      await p.waitForSelector(`${editor} [data-k=lin]`);
      let b = await placed();
      expect(b.side === "below" && b.top >= b.ab - 0.5 && inside(b), `the editor is not under its cell: ${JSON.stringify(b)}`);
      // The refusal makes it taller: it stays under its cell, inside the window.
      await p.fill(`${editor} [data-k=lin]`, "0");
      await p.click(`${editor} [data-k=lsave]`);
      await p.waitForSelector(`${editor} .err`);
      b = await placed();
      expect(b.side === "below" && b.top >= b.ab - 0.5 && inside(b), `after a refusal the editor is not under its cell: ${JSON.stringify(b)}`);
      await p.keyboard.press("Escape");
      await p.waitForSelector(editor, { state: "detached" });
      // The last value of the page cannot scroll up: the editor goes above it, never over it, inside the window.
      const cards = await p.locator("#content .lm-k").count();
      await p.locator("#content .lm-k").nth(cards - 1).locator("button.cell").last().click();
      await p.waitForSelector(`${editor} [data-k=lin]`);
      b = await placed();
      expect((b.top >= b.ab - 0.5 || b.bottom <= b.at + 0.5) && inside(b), `the editor hides its cell: ${JSON.stringify(b)}`);
      await p.keyboard.press("Escape");
    } finally {
      await p.close();
      expect((await limit("command_timeout", [], null)).ok, "limit reset failed");
    }
  });

  await step("N9.15", "Grid region from the time zone Europe/Kyiv: Poland with the server's Ukraine note; Germany picked here reaches the summary and the Timeline's line; Use automatic returns to Poland", async () => {
    const port = args.portBase + 13;
    const db = `${home}/seed-kyiv.db`;
    seedLedger(db);
    const child = spawnChild(process.execPath, [CLI, "ui", "--no-open", "--db", db, "--port", String(port)], { env: { TZ: "Europe/Kyiv" } });
    try {
      const url = await waitFor(() => /(http:\/\/127\.0\.0\.1:\d+\/\S*#token=\S+)/.exec(child.output)?.[1], 20_000);
      expect(Boolean(url), "the page server in Europe/Kyiv did not start");
      const tok = /#token=([\w-]+)/.exec(url)[1];
      const b2 = `http://127.0.0.1:${port}`;
      const call = (path, init = {}) => fetch(`${b2}${path}`, { ...init, headers: { authorization: `Bearer ${tok}`, ...(init.body ? { "content-type": "application/json" } : {}) } });
      const region = async () => (await (await call("/api/view/settings")).json()).region;
      const want = await region();
      expect(want.state === "approximate" && want.zone === "PL", `the server's region ${want.state}/${want.zone}`);
      const note = want.notes.find((n) => n.text.includes("Ukrain"))?.text;
      expect(Boolean(note), `no Ukraine note among ${JSON.stringify(want.notes.map((n) => n.text))}`);
      const p = await newPage(`${b2}/#token=${tok}&view=${encodeURIComponent("settings/region")}`);
      await p.waitForSelector("#content .rg-a b");
      expect((await p.textContent("#content .rg-a b")).includes("Poland"), `answer ${await p.textContent("#content .rg-a b")}`);
      expect((await p.textContent("#content")).includes(note), "the Ukraine note is not on the page");
      if (await p.$("#content [data-k=rchange]")) await p.click("#content [data-k=rchange]");
      await p.waitForSelector("#content .rg-q");
      await p.click("#content .rg-q");
      await p.keyboard.type("germ");
      await waitFor(() => p.$("#content .rg-list [role=option][data-value=DE]"), 10_000);
      await p.click("#content .rg-list [role=option][data-value=DE]");
      await p.waitForSelector("#content [data-k=ruse]");
      await p.click("#content [data-k=ruse]");
      await waitFor(async () => (await region()).zone === "DE", 10_000, 100);
      const sum = await (await call("/api/summary")).json();
      expect(sum.region === "DE" && sum.region_source === "setting", `summary ${sum.region}/${sum.region_source}`);
      // The page's own region text follows without a reload: the Timeline's line under its title.
      const line = (await (await call("/api/view/timeline?tz=Europe%2FKyiv")).json()).sub;
      await p.evaluate(() => (location.hash = "#/timeline"));
      const shown = await waitFor(async () => {
        const t = await p.evaluate(() => document.querySelector(".vh .sub")?.textContent ?? "");
        return /\bDE\b|Germany/.test(t) ? t : null;
      }, 10_000, 200);
      expect(Boolean(shown), `the Timeline's line did not follow: ${line}`);
      await p.evaluate(() => (location.hash = "#/settings/region"));
      await p.waitForSelector("#content [data-k=rauto]");
      await p.click("#content [data-k=rauto]");
      await waitFor(async () => (await region()).zone === "PL", 10_000, 100);
      expect((await region()).state === "approximate", `after Use automatic: ${(await region()).state}`);
      await p.close();
    } finally {
      const done = new Promise((ok) => child.once("exit", ok));
      child.kill("SIGINT");
      await done;
    }
  });
}

/** The fragment of a page address. */
function location(url) {
  return new URL(url).hash;
}
