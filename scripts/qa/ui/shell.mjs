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

  const api = (path, init = {}) => fetch(`${base}${path}`, { ...init, headers: { authorization: `Bearer ${token}`, ...init.headers } });
  const pause = (ms) => new Promise((ok) => setTimeout(ok, ms));
  const visibility = (p, hidden) =>
    p.evaluate((h) => {
      Object.defineProperty(document, "hidden", { configurable: true, get: () => h });
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (h ? "hidden" : "visible") });
      document.dispatchEvent(new Event("visibilitychange"));
    }, hidden);

  /**
   * A loaded page that counts what it asks (view names, other API paths),
   * how often it opens the event stream, and the events the stream brings
   * (a copy of the stream; keep-alives are not events). It waits out the
   * load first: the server tells a new stream to reload everything on its
   * first poll (2 s) when a recent read may predate a commit, as the writes
   * of an earlier flow do, and that catch-up is part of the load.
   * `tally()` returns what came since the last call.
   */
  const watched = async () => {
    const p = await newPage();
    const asked = [];
    let streams = 0;
    p.on("request", (r) => {
      const path = new URL(r.url()).pathname;
      if (path === "/api/events") streams += 1;
      else if (path.startsWith("/api/")) asked.push(path.replace(/^\/api\/view\//, ""));
    });
    await p.addInitScript(() => {
      window.__events = [];
      const fetch0 = window.fetch;
      window.fetch = async (...args) => {
        const res = await fetch0(...args);
        if (!String(args[0]).startsWith("/api/events") || !res.body) return res;
        const [own, copy] = res.body.tee();
        const reader = copy.getReader();
        const decoder = new TextDecoder();
        let buf = "";
        void (async () => {
          for (;;) {
            const { value, done } = await reader.read();
            if (done) return;
            buf += decoder.decode(value, { stream: true });
            for (let at; (at = buf.indexOf("\n\n")) >= 0; buf = buf.slice(at + 2)) {
              const name = /^event: (.+)$/m.exec(buf.slice(0, at))?.[1];
              if (name) window.__events.push(name);
            }
          }
        })().catch(() => {});
        return new Response(own, { status: res.status, statusText: res.statusText, headers: res.headers });
      };
    });
    await p.goto(link);
    await framed(p);
    const tally = async () => {
      const events = (await p.evaluate(() => window.__events.splice(0))).join(",");
      const out = { asked: asked.splice(0).sort().join(","), events, streams };
      streams = 0;
      return out;
    };
    await pause(5_000);
    await tally();
    return { p, tally };
  };

  // Real time (about 110 s): the page's timers and the server's keep-alives must run together.
  await step("N2.6", "the feed: idle 60 s asks status and usage once; a task change refetches needs-you and status, the Agenda only on Show; hidden 30 s asks nothing, shown catches up once", async () => {
    const list = await (await api("/api/tasks?status=completed&limit=1")).json();
    const id = list.tasks?.[0]?.task_id;
    expect(Boolean(id), "the seed has no completed task");
    const change = async () => {
      for (const act of ["unread", "read"]) expect((await api(`/api/tasks/${encodeURIComponent(id)}/${act}`, { method: "POST" })).ok, `${act} failed`);
    };
    const { p, tally } = await watched();
    await pause(61_000);
    const idle = await tally();
    expect(idle.events === "" && idle.streams === 0, `idle 60 s brought events [${idle.events}] and ${idle.streams} new streams`);
    expect(idle.asked === "status,usage", `idle 60 s asked: ${idle.asked}`);
    await change();
    await pause(2_000);
    const changed = await tally();
    expect(changed.asked === "needs-you,needs-you,status,status" || changed.asked === "needs-you,status", `a task change asked: ${changed.asked}`);
    await p.waitForSelector(".pillw .livep button", { timeout: 5_000 });
    await p.click(".pillw .livep button");
    await p.waitForSelector(".pillw .livep", { state: "detached" });
    await pause(1_000);
    const show = await tally();
    expect(show.asked === "agenda", `Show asked: ${show.asked}`);
    await visibility(p, true);
    await change();
    await pause(30_000);
    const hidden = await tally();
    expect(hidden.asked === "", `a hidden page asked: ${hidden.asked}`);
    await visibility(p, false);
    await pause(2_000);
    // A hidden page refreshes once when shown: the frame's views it missed and the open view.
    const shown = await tally();
    expect(shown.asked === "agenda,needs-you,status", `shown again, the page asked: ${shown.asked}`);
    await p.close();
  });

  // Real time (about 190 s).
  await step("N2.7", "idle 180 s with no event: the stream stays open and the page asks status and usage three times each, nothing else", async () => {
    const { p, tally } = await watched();
    await pause(181_000);
    const idle = await tally();
    expect(idle.events === "" && idle.streams === 0, `idle 180 s brought events [${idle.events}] and ${idle.streams} new streams`);
    expect(idle.asked === "status,status,status,usage,usage,usage", `idle 180 s asked: ${idle.asked}`);
    await p.close();
  });
}
