// The new page's frame in a real browser: the sidebar with its counts and
// status, the routes, the keys and the shortcuts dialog, the readiness
// dialog, the narrow layout, and the theme (stored by the server, painted
// from the first frame, switched on every open page by its event).

export default async function shell({ step, newPage, link, base, token, pageErrors, expect, waitFor }) {
  const framed = (p) => p.waitForSelector(".app .sbf .stat", { state: "attached", timeout: 10_000 });

  await step("N2.1", "the frame draws: views with counts, the status, Settings; a nav click follows the route", async () => {
    const before = pageErrors.length;
    const p = await newPage(link);
    await framed(p);
    const nav = await p.$$eval(".sb .nav .nl", (els) => els.map((e) => e.textContent));
    expect(JSON.stringify(nav) === JSON.stringify(["Agenda", "Journal", "Jobs", "Timeline", "Settings", "Shortcuts"]), `nav ${nav}`);
    expect((await p.textContent(".sbf .stat .stb")).trim().length > 0, "no status title");
    await p.click(".sb a[href='#/journal']");
    await waitFor(() => p.evaluate(() => document.getElementById("app").dataset.view === "journal"), 5_000, 50);
    expect((await p.textContent("#view-title")) === "Journal", "the view title did not follow");
    expect(pageErrors.length === before, `page errors: ${pageErrors.slice(before).join("; ")}`);
    await p.close();
  });

  await step("N2.2", "keys: 3 opens Jobs, ? toggles the shortcuts dialog, Escape closes it and focus comes back", async () => {
    const p = await newPage(link);
    await framed(p);
    await p.keyboard.press("3");
    await waitFor(() => p.evaluate(() => document.getElementById("app").dataset.view === "jobs"), 5_000, 50);
    await p.keyboard.press("?");
    await p.waitForSelector(".dlg .kcols");
    expect((await p.getAttribute(".dlg", "role")) === "dialog", "no dialog role");
    await p.keyboard.press("?");
    await p.waitForSelector(".dlg", { state: "detached" });
    await p.click(".sbf button[aria-keyshortcuts='?']");
    await p.waitForSelector(".dlg .kcols");
    await p.keyboard.press("Escape");
    await p.waitForSelector(".dlg", { state: "detached" });
    const focused = await p.evaluate(() => document.activeElement?.getAttribute("aria-keyshortcuts"));
    expect(focused === "?", `focus went to ${focused}`);
    await p.close();
  });

  await step("N2.3", "the status opens the readiness dialog with the server's words and Details", async () => {
    const p = await newPage(link);
    await framed(p);
    await p.click(".sbf .stat .stb");
    await p.waitForSelector(".dlg details.disc");
    const title = await p.textContent(".dlg h3");
    expect(/^Will tasks run\?/.test(title), `title ${title}`);
    await p.click(".dlg .dft button");
    await p.waitForSelector(".dlg", { state: "detached" });
    await p.close();
  });

  await step("N2.4", "at 420 px: the top bar, the bottom bar with five tabs, no sidebar", async () => {
    const p = await newPage();
    await p.setViewportSize({ width: 420, height: 860 });
    await p.goto(link);
    await p.waitForSelector(".tabbar a[aria-current=page]");
    expect(!(await p.isVisible(".sb")), "the sidebar shows at 420 px");
    expect(await p.isVisible(".ntop"), "no top bar at 420 px");
    const tabs = await p.$$eval(".tabbar a:not([hidden])", (els) => els.length);
    expect(tabs === 5, `tabs ${tabs}`);
    await p.close();
  });

  await step("N2.5", "the theme: the stored choice is in the first byte stream, and a change reaches an open page without a reload", async () => {
    const p = await newPage(link);
    await framed(p);
    await p.evaluate(() => (window.__noReload = true));
    const set = (theme) => fetch(`${base}/api/settings/appearance`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ theme }) });
    expect((await set("dark")).ok, "the theme write failed");
    await waitFor(() => p.evaluate(() => document.documentElement.dataset.theme === "dark"), 10_000, 50);
    expect(await p.evaluate(() => window.__noReload === true), "the page reloaded");
    const html = await (await fetch(`${base}/`)).text();
    expect(/<html[^>]*data-theme="dark"/.test(html), "index.html is not served dark");
    expect((await set("system")).ok, "the theme reset failed");
    await p.close();
  });

  // Real time (about 100 s): the page's timers and the server's keep-alives must run together.
  await step("N2.6", "the feed: idle 60 s asks status and usage once; a task change refetches needs-you and status once; hidden 30 s asks nothing, shown catches up once", async () => {
    const api = (path, init = {}) => fetch(`${base}${path}`, { ...init, headers: { authorization: `Bearer ${token}`, ...init.headers } });
    const list = await (await api("/api/tasks?status=completed&limit=1")).json();
    const id = list.tasks?.[0]?.task_id;
    expect(Boolean(id), "the seed has no completed task");
    const change = async () => {
      for (const act of ["unread", "read"]) expect((await api(`/api/tasks/${encodeURIComponent(id)}/${act}`, { method: "POST" })).ok, `${act} failed`);
    };
    const p = await newPage();
    const asked = [];
    p.on("request", (r) => {
      const path = new URL(r.url()).pathname;
      if (path.startsWith("/api/") && path !== "/api/events") asked.push(path.replace(/^\/api\/view\//, ""));
    });
    await p.goto(link);
    await framed(p);
    const pause = (ms) => new Promise((ok) => setTimeout(ok, ms));
    const tally = () => asked.splice(0).sort().join(",");
    await pause(1_500);
    tally();
    await pause(61_000);
    const idle = tally();
    expect(idle === "status,usage", `idle 60 s asked: ${idle}`);
    await change();
    await pause(2_000);
    const changed = tally();
    expect(changed === "needs-you,needs-you,status,status" || changed === "needs-you,status", `a task change asked: ${changed}`);
    await p.evaluate(() => {
      Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await change();
    await pause(30_000);
    const hidden = tally();
    expect(hidden === "", `a hidden page asked: ${hidden}`);
    await p.evaluate(() => {
      Object.defineProperty(document, "hidden", { configurable: true, get: () => false });
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await pause(2_000);
    const shown = tally();
    expect(shown === "needs-you,status", `shown again, the page asked: ${shown}`);
    await p.close();
  });
}
