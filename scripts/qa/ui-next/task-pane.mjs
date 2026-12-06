// The task pane in a real browser: a row opens it with the server's head and
// its place in the list, the heading takes the focus; j walks the list and
// the pane follows with one read per stop; Next goes to the server's next
// task and Escape gives the focus back to its row; a change of the open task
// reads it once and keeps the open folds; the reply keeps its draft across
// tasks and ⌘↵ opens the new task; a task that is not here says so; under
// 720 px the pane is the whole view with its back bar first; an answer for
// a task the person already left is never drawn; every seeded task's pane
// answers; beside an open pane the list keeps one readable line per row and the
// navigation keeps Settings and the status.

export default async function taskPane({ step, newPage, link, base, token, pageErrors, expect, waitFor }) {
  const api = (path, init = {}) => fetch(`${base}${path}`, { ...init, headers: { authorization: `Bearer ${token}`, ...init.headers } });
  const drawn = (p) => p.waitForSelector("#content .grp", { timeout: 10_000 });
  const paneDrawn = (p) => p.waitForSelector("#pane .pnb h2", { timeout: 10_000 });
  /** The waiting rows of the days, in order. */
  const dayRows = (p) => p.$$eval("#content .row[data-list^='day:'][data-kind=task]", (els) => els.map((e) => e.getAttribute("data-id")));
  /** Counts the pane's reads (GET /api/view/task/…) from now on. */
  const countReads = (p) => {
    const reads = [];
    p.on("request", (r) => {
      const url = new URL(r.url());
      if (url.pathname.startsWith("/api/view/task/") && !url.searchParams.has("menu") && !url.searchParams.has("full")) reads.push(url.pathname.slice("/api/view/task/".length));
    });
    return reads;
  };
  /** The first of `ids`: every pane answers (N4.9), so no id needs skipping. */
  const answered = async (ids) => ids[0] ?? null;
  const hashId = (p) => p.evaluate(() => decodeURIComponent(/\/task\/([^?]+)/.exec(location.hash)?.[1] ?? ""));

  await step("N4.1", "a row opens the pane with the server's head and place in the list; the heading has the focus; no page error", async () => {
    const before = pageErrors.length;
    const p = await newPage(link);
    await drawn(p);
    const id = (await dayRows(p))[0];
    expect(Boolean(id), "no waiting row in the days");
    await p.click(`#content .row[data-id="${id}"] .tt`);
    await paneDrawn(p);
    const group = await p.evaluate(() => new URLSearchParams(location.hash.split("?")[1] ?? "").get("group"));
    const answer = await (await api(`/api/view/task/${encodeURIComponent(id)}?group=${encodeURIComponent(group)}`)).json();
    expect((await p.textContent("#pane .pnb h2")) === answer.head.title, "the heading is not the server's title");
    expect((await p.textContent("#pane .ppos")) === (answer.head.position?.text ?? ""), `place ${await p.textContent("#pane .ppos")} vs ${answer.head.position?.text}`);
    const focused = await waitFor(() => p.evaluate(() => document.activeElement?.matches("#pane .pnb h2")), 5_000, 50);
    expect(focused, "the pane's heading does not have the focus");
    expect(pageErrors.length === before, `page errors: ${pageErrors.slice(before).join("; ")}`);
    await p.close();
  });

  await step("N4.2", "j walks the list with the pane open: the pane follows, one read per stop, never the task before", async () => {
    const p = await newPage(link);
    await drawn(p);
    // Earlier flows cancel and read seeded tasks: any three task rows will do.
    const rows = await p.$$eval("#content .row[tabindex][data-kind=task]", (els) => els.map((e) => e.getAttribute("data-id")));
    expect(rows.length >= 3, `only ${rows.length} task rows`);
    await p.focus(`#content .row[data-id="${rows[0]}"]`);
    await p.keyboard.press("Enter");
    await paneDrawn(p);
    const reads = countReads(p);
    await p.focus(`#content .row[data-id="${rows[0]}"]`);
    await p.keyboard.press("j");
    await p.keyboard.press("j");
    const target = await p.evaluate(() => document.activeElement?.getAttribute("data-id"));
    const shown = await waitFor(async () => ((await hashId(p)) === target && (await p.$("#pane .pnb h2")) ? true : null), 5_000, 50);
    expect(shown, `the pane did not follow to ${target}`);
    await p.waitForTimeout(500);
    const title = await (await api(`/api/view/task/${encodeURIComponent(target)}`)).json();
    expect((await p.textContent("#pane .pnb h2")) === title.head.title, "the pane shows another task than the selected row");
    // One read per task stop (a bucket row is no task), the last one the selected task's.
    expect(reads.length >= 1 && reads.length <= 2 && reads.at(-1) === encodeURIComponent(target), `reads ${JSON.stringify(reads)}`);
    expect(await p.evaluate((x) => document.activeElement?.getAttribute("data-id") === x, target), "j took the focus out of the list");
    await p.close();
  });

  await step("N4.3", "Next goes to the server's next task and the row follows; Escape closes and the focus is back on that row", async () => {
    const p = await newPage(link);
    await drawn(p);
    const id = (await dayRows(p))[0];
    await p.click(`#content .row[data-id="${id}"] .tt`);
    await paneDrawn(p);
    const group = await p.evaluate(() => new URLSearchParams(location.hash.split("?")[1] ?? "").get("group"));
    const answer = await (await api(`/api/view/task/${encodeURIComponent(id)}?group=${encodeURIComponent(group)}`)).json();
    const next = answer.head.position?.next;
    if (!next) return void (await p.close());
    await p.waitForSelector("#pane .pnv:not([hidden]) button:nth-of-type(2):not([aria-disabled])");
    await p.click("#pane .pnv button:nth-of-type(2)");
    await waitFor(async () => ((await hashId(p)) === next ? true : null), 5_000, 50);
    await paneDrawn(p);
    // The next task's row, when the list draws it (a folded day draws none): selected once the route has followed (hashchange comes after the address), and the focus comes back to it.
    const drawnRow = await p.evaluate((x) => Boolean(document.querySelector(`#content .row[tabindex][data-id="${x}"]`)), next);
    const want = drawnRow ? next : id;
    if (drawnRow) {
      const selected = await waitFor(async () => {
        const at = await p.evaluate(() => document.querySelector("#content .row.sel")?.getAttribute("data-id"));
        return at === next ? at : null;
      }, 3_000, 50);
      expect(selected === next, `the selected row is ${selected}, not ${next}`);
    }
    await p.keyboard.press("Escape");
    const back = await waitFor(() => p.evaluate(() => document.activeElement?.getAttribute("data-id")), 5_000, 50);
    expect(back === want, `focus came back to ${back}, not ${want}`);
    await p.close();
  });

  await step("N4.4", "a change of the open task reads it once; an open fold stays open", async () => {
    const list = await (await api("/api/tasks?status=completed&limit=20")).json();
    const id = await answered(list.tasks.filter((t) => t.provider !== "command").map((t) => t.task_id));
    expect(Boolean(id), "the seed has no completed task");
    const p = await newPage(link);
    await drawn(p);
    await p.evaluate((x) => (location.hash = `#/journal/task/${encodeURIComponent(x)}`), id);
    await paneDrawn(p);
    await p.waitForTimeout(1_000);
    await p.evaluate(() => {
      const d = document.querySelector('#pane [data-section="details"]');
      if (d && !d.open) d.querySelector("summary").click();
    });
    const reads = countReads(p);
    expect((await api(`/api/tasks/${encodeURIComponent(id)}/unread`, { method: "POST" })).ok, "unread failed");
    await waitFor(() => (reads.length > 0 ? true : null), 5_000, 50);
    await p.waitForTimeout(1_500);
    expect(reads.length === 1, `a change read the pane ${reads.length} times`);
    expect(await p.evaluate(() => document.querySelector('#pane [data-section="details"]')?.open === true), "the open fold closed");
    await api(`/api/tasks/${encodeURIComponent(id)}/read`, { method: "POST" });
    await p.close();
  });

  await step("N4.5", "the reply keeps its draft across tasks; ⌘↵ sends it and the new task opens", async () => {
    const p = await newPage(link);
    await drawn(p);
    const list = await (await api("/api/tasks?status=completed&limit=20")).json();
    const able = list.tasks.filter((t) => t.actions?.reply).map((t) => t.task_id);
    const id = await answered(able);
    const all = await (await api("/api/tasks?limit=50")).json();
    const other = await answered(all.tasks.map((t) => t.task_id).filter((x) => x !== id));
    expect(Boolean(id && other), `no task to reply to among ${able}`);
    await p.evaluate((x) => (location.hash = `#/journal/task/${encodeURIComponent(x)}`), id);
    await paneDrawn(p);
    // Closed until Reply (mockup `task-completed`); R opens it with the focus in it (mockup `task-reply`).
    expect(!(await p.$("#pane .reply textarea")), "the reply box is drawn before Reply");
    await p.keyboard.press("Shift+R");
    await waitFor(() => p.evaluate(() => document.activeElement?.matches("#pane .reply textarea")), 3_000, 50);
    await p.keyboard.type("A draft that waits.");
    await p.evaluate((x) => (location.hash = `#/journal/task/${encodeURIComponent(x)}`), other);
    await waitFor(async () => ((await hashId(p)) === other && (await p.$("#pane .pnb h2")) ? true : null), 5_000, 50);
    await p.evaluate((x) => (location.hash = `#/journal/task/${encodeURIComponent(x)}`), id);
    await waitFor(async () => ((await hashId(p)) === id && (await p.$("#pane .reply textarea")) ? true : null), 5_000, 50);
    expect((await p.inputValue("#pane .reply textarea")) === "A draft that waits.", "the draft was lost");
    // The server's toast for a taken reply (its words depend on whether tasks can run now).
    const sent = (await (await api(`/api/view/task/${encodeURIComponent(id)}`)).json()).sections.find((x) => x.id === "conversation")?.reply?.sent;
    expect(Boolean(sent), "the server sent no toast words for the reply");
    await p.focus("#pane .reply textarea");
    await p.keyboard.press("ControlOrMeta+Enter");
    const child = await waitFor(async () => {
      const at = await hashId(p);
      return at && at !== id ? at : null;
    }, 10_000, 100);
    expect(Boolean(child), "the new task did not open");
    await paneDrawn(p);
    const toast = await waitFor(() => p.evaluate((t) => [...document.querySelectorAll(".toast")].some((x) => x.textContent === t), sent), 3_000, 50);
    expect(toast, `no toast for the queued reply; toasts: ${JSON.stringify(await p.evaluate(() => [...document.querySelectorAll(".toast")].map((t) => t.textContent)))}`);
    const task = await (await api(`/api/tasks/${encodeURIComponent(child)}`)).json();
    expect(task.parent_task_id === id, `the opened task is no reply: ${task.parent_task_id}`);
    await p.close();
  });

  await step("N4.6", "a task that is not here says so with the server's words and its way back", async () => {
    const p = await newPage(link);
    await drawn(p);
    await p.evaluate(() => (location.hash = "#/agenda/task/no-such-task"));
    await paneDrawn(p);
    expect((await p.textContent("#pane .pnb h2")) === "This task is not here.", "not the server's sentence");
    await p.click("#pane .pmis .acts button");
    await waitFor(() => p.evaluate(() => !location.hash.includes("/task/")), 5_000, 50);
    await p.close();
  });

  await step("N4.7", "under 720 px the pane is the whole view, its back bar first in the tab order", async () => {
    const p = await newPage();
    await p.setViewportSize({ width: 420, height: 860 });
    await p.goto(link);
    await drawn(p);
    const id = (await dayRows(p))[0];
    await p.evaluate((x) => document.querySelector(`#content .row[data-id="${x}"] .tt`).click(), id);
    await paneDrawn(p);
    const look = await p.evaluate(() => {
      const main = getComputedStyle(document.querySelector(".app > .main")).display;
      const first = [...document.querySelectorAll("#pane button, #pane a, #pane [tabindex='0']")].find((el) => el.offsetParent !== null);
      return { main, first: first?.classList.contains("pbk") ?? false, width: document.querySelector("#pane").getBoundingClientRect().width };
    });
    expect(look.main === "none" && look.first && look.width >= 400, `narrow pane ${JSON.stringify(look)}`);
    await p.click("#pane .pbk");
    await waitFor(() => p.evaluate(() => !location.hash.includes("/task/")), 5_000, 50);
    await p.close();
  });

  await step("N4.8", "j twice with a slow first answer: the pane shows the task the person stopped on, never the one they left", async () => {
    const p = await newPage(link);
    await drawn(p);
    const rows = await p.$$eval("#content .row[tabindex][data-kind=task]", (els) => els.map((e) => e.getAttribute("data-id")));
    expect(rows.length >= 3, `only ${rows.length} task rows`);
    await p.focus(`#content .row[data-id="${rows[0]}"]`);
    await p.keyboard.press("Enter");
    await paneDrawn(p);
    // From now on the first pane read answers 1.5 s late, every later one at once.
    let n = 0;
    await p.route("**/api/view/task/**", async (route) => {
      const url = new URL(route.request().url());
      if (url.searchParams.has("menu") || url.searchParams.has("full")) return route.continue();
      if (n++ === 0) await new Promise((r) => setTimeout(r, 1_500));
      try {
        await route.continue();
      } catch {
        // Aborted by the page meanwhile: nothing to answer.
      }
    });
    const drawnTitles = [];
    await p.exposeFunction("seenTitle", (t) => drawnTitles.push(t));
    await p.evaluate(() => {
      new MutationObserver(() => {
        const t = document.querySelector("#pane .pnb h2")?.textContent;
        if (t) window.seenTitle(t);
      }).observe(document.querySelector("#pane"), { subtree: true, childList: true, characterData: true });
    });
    await p.focus(`#content .row[data-id="${rows[0]}"]`);
    await p.keyboard.press("j");
    await p.keyboard.press("j");
    const target = await p.evaluate(() => document.activeElement?.getAttribute("data-id"));
    await p.waitForTimeout(2_500);
    expect((await hashId(p)) === target, `the pane is on ${await hashId(p)}, not ${target}`);
    const want = (await (await api(`/api/view/task/${encodeURIComponent(target)}`)).json()).head.title;
    expect((await p.textContent("#pane .pnb h2")) === want, "the pane shows another task than the one the person stopped on");
    const left = (await (await api(`/api/view/task/${encodeURIComponent(rows[1])}`)).json()).head.title;
    expect(rows[1] === target || left === want || !drawnTitles.includes(left), `the slow answer for the task left behind was drawn: ${JSON.stringify(drawnTitles)}`);
    await p.close();
  });

  await step("N4.9", "every seeded task's pane answers, with its sections; none is an error", async () => {
    const all = await (await api("/api/tasks?limit=200")).json();
    const bad = [];
    for (const t of all.tasks) {
      const res = await api(`/api/view/task/${encodeURIComponent(t.task_id)}`);
      const body = res.ok ? await res.json() : null;
      if (!res.ok || !Array.isArray(body?.sections) || body.sections.some((x) => x.id === "unreadable")) bad.push(`${t.task_id}: ${res.status}`);
    }
    expect(all.tasks.length > 5 && bad.length === 0, `panes that do not answer: ${bad.join(", ")}`);
  });

  await step("N4.10", "the list beside an open pane: one-line rows, time and title apart, titles readable, no sideways scroll; Settings and the status stay in the navigation", async () => {
    const bad = [];
    for (const width of [900, 1100, 1280, 1440, 1920]) {
      const p = await newPage();
      await p.setViewportSize({ width, height: 900 });
      await p.goto(link);
      await drawn(p);
      const id = (await dayRows(p))[0];
      await p.evaluate((x) => document.querySelector(`#content .row[data-id="${x}"] .tt`).click(), id);
      await paneDrawn(p);
      const found = await p.evaluate(() => {
        const out = [];
        const shown = (el) => Boolean(el) && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden";
        const meet = (a, b) => a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5;
        const line = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--row-h")) + 1;
        for (const row of document.querySelectorAll("#content .row")) {
          if (!shown(row)) continue;
          const name = row.getAttribute("data-id") ?? row.textContent.slice(0, 30);
          const r = row.getBoundingClientRect();
          if (r.height > line) out.push(`${name}: ${Math.round(r.height)} px high`);
          const tt = row.querySelector(".tt");
          if (!tt) continue;
          const t = tt.getBoundingClientRect();
          const x = tt.querySelector(".x");
          if (t.width < 96) out.push(`${name}: title box ${Math.round(t.width)} px`);
          if (x && x.clientWidth < Math.min(96, x.scrollWidth)) out.push(`${name}: title cut to ${x.clientWidth} px`);
          const tm = row.querySelector(":scope > .tm");
          if (!shown(tm) || !tm.textContent) continue;
          const m = tm.getBoundingClientRect();
          if (meet(m, t)) out.push(`${name}: time over the title`);
          // The row's end (its meta, acts or "Undo in 4 s"), where it shows.
          if ([...row.children].slice(3).some((el) => shown(el) && meet(m, el.getBoundingClientRect()))) out.push(`${name}: time over the row's end`);
        }
        const content = document.querySelector("#content");
        if (content.scrollWidth > content.clientWidth + 1) out.push(`the list scrolls sideways (${content.scrollWidth} > ${content.clientWidth})`);
        const nav = [...document.querySelectorAll(".app > .rail, .app > .sb")].find(shown);
        if (!nav) out.push("no navigation shown");
        else {
          if (![...nav.querySelectorAll("a[href='#/settings']")].some(shown)) out.push(`no Settings in the ${nav.className}`);
          if (![...nav.querySelectorAll(".sdot, .stat")].some(shown)) out.push(`no status in the ${nav.className}`);
        }
        return out;
      });
      bad.push(...found.map((f) => `${width}: ${f}`));
      await p.close();
    }
    expect(bad.length === 0, bad.slice(0, 12).join("; "));
  });
}
