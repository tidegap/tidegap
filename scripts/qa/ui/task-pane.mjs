// The task pane in a real browser: a row opens it with the server's head and
// its place in the list, the heading takes the focus; j walks the list and
// the pane follows with one read per stop; Next goes to the server's next
// task and Escape gives the focus back to its row; a change of the open task
// reads it once and keeps the open folds; the reply keeps its draft across
// tasks and ⌘↵ opens the new task; a task that is not here says so; under
// 720 px the pane is the whole view with its back bar first; an answer for
// a task the person already left is never drawn; every seeded task's pane
// answers; beside an open pane the list keeps one readable line per row and the
// navigation keeps Settings and the status. Ported from the old page's flows:
// Retry of a failed command shows the command and sends only after the
// confirm; the Mac app's token replies from the pane; a title with markup
// is text everywhere.

import { pathToFileURL } from "node:url";

import { CORE } from "../env.mjs";
import { ROW_FORMS, rowProblems } from "../ui-rows.mjs";

export default async function taskPane({ step, newPage, link, base, token, pageErrors, expect, waitFor, cli, seed, home, shot }) {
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
    // Counting starts after the server's first catch-up event (5 s after the frame draws): a new stream within
    // 30 s of an earlier flow's commit is told to reload everything once, and that reload reads the pane too.
    await p.waitForTimeout(5_500);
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

  await step("N4.10", "the list beside an open pane: full rows from a 560 px list column (1,280 and wider), one line under it, time and title apart, titles readable, no sideways scroll; Settings and the status stay in the navigation", async () => {
    const bad = [];
    for (const width of [900, 1100, 1280, 1440, 1920]) {
      const p = await newPage();
      await p.setViewportSize({ width, height: 900 });
      await p.goto(link);
      await drawn(p);
      const id = (await dayRows(p))[0];
      await p.evaluate((x) => document.querySelector(`#content .row[data-id="${x}"] .tt`).click(), id);
      await paneDrawn(p);
      const found = await p.evaluate(rowProblems, { selector: "#content .row", form: ROW_FORMS[width] });
      found.push(...(await p.evaluate(() => {
        const out = [];
        const shown = (el) => Boolean(el) && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden";
        const nav = [...document.querySelectorAll(".app > .rail, .app > .sb")].find(shown);
        if (!nav) out.push("no navigation shown");
        else {
          if (![...nav.querySelectorAll("a[href='#/settings']")].some(shown)) out.push(`no Settings in the ${nav.className}`);
          if (![...nav.querySelectorAll(".sdot, .stat")].some(shown)) out.push(`no status in the ${nav.className}`);
        }
        return out;
      })));
      bad.push(...found.map((f) => `${width}: ${f}`));
      await p.close();
    }
    expect(bad.length === 0, bad.slice(0, 12).join("; "));
  });

  await step("N4.11", "a command task: Move from the row menu moves it, Run now from it makes it due; a finished one has Reply grey with the reason in its pane and menu", async () => {
    /** Queues the harmless command `true` on the page's ledger; its id. */
    const addCommand = (title) => {
      const add = cli(["queue", "add", "--runner", "command", "--cwd", home, "--by", "6h", "--title", title, "--db", seed, "true"]);
      const id = add.stdout.trim().split("\n")[0];
      expect(add.code === 0 && Boolean(id), `queue add exit ${add.code}`);
      return id;
    };
    const id = addCommand("qa command task");
    const doneId = addCommand("qa finished command task");
    // Through the core's store, as the seed writes it, on this run's ledger (in the QA home): a tick a moment
    // ago, so the service counts as on and Run now is not grey for that reason (no tick runs here); the second
    // task as a tick leaves a finished command, which never runs either. The step puts the seed's tick time back.
    const withSeed = async (fn) => {
      const core = await import(pathToFileURL(CORE).href);
      const store = new core.TaskStore({ dbPath: seed });
      try {
        return fn(store, core);
      } finally {
        store.close();
      }
    };
    expect(seed.startsWith(home), "the ledger is not in the QA home");
    const seedTick = await withSeed((store, { LAST_TICK_META_KEY }) => {
      const was = store.getMeta(LAST_TICK_META_KEY);
      store.setMeta(LAST_TICK_META_KEY, new Date().toISOString());
      const done = store.get(doneId);
      store.upsert({ ...done, status: "completed", completedAt: new Date().toISOString(), result: { text: "done\n" } });
      return was;
    });
    try {
      const task = async () => (await api(`/api/tasks/${encodeURIComponent(id)}`)).json();
      const rowOf = (x) => `#content .row[data-id="${x}"]`;
      let row = rowOf(id);
      /** Waits for the row, pressing a day's "Show N more" while it is not drawn (earlier flows add tasks). */
      const reveal = async (p) => {
        await drawn(p);
        for (let i = 0; i < 6 && !(await p.$(row)); i++) {
          const more = await p.$("#content .slot button:not([aria-disabled=true])");
          if (!more) break;
          await more.click();
          await p.waitForTimeout(300);
        }
        await p.waitForSelector(row, { timeout: 10_000 });
      };
      /** Opens the row's menu and returns its items as [label, grey]. */
      const openMenu = async (p) => {
        await p.focus(row);
        await p.keyboard.press(".");
        await p.waitForSelector("body > .pop [role=menu] .mi");
        return p.$$eval("body > .pop .mi", (els) => els.map((e) => [e.textContent, e.getAttribute("aria-disabled") === "true"]));
      };
      const clickItem = (p, label) => p.evaluate((l) => [...document.querySelectorAll("body > .pop .mi")].find((b) => b.textContent.startsWith(l)).click(), label);
      const shoot = async (p, name) => {
        for (const scheme of ["light", "dark"]) {
          await p.emulateMedia({ colorScheme: scheme });
          await p.waitForTimeout(150);
          await p.screenshot({ path: shot(`${name}-${scheme}`) });
        }
        await p.emulateMedia({ colorScheme: null });
      };

      const p = await newPage(link);
      await reveal(p);
      const waitingItems = await openMenu(p);
      for (const label of ["Run now", "Move…"]) expect(waitingItems.some(([t, grey]) => t.startsWith(label) && !grey), `${label} is not an allowed item: ${JSON.stringify(waitingItems)}`);
      await shoot(p, "command-task-row");
      // Move: the first allowed preset, held 5 seconds, then sent.
      const before = (await task()).scheduled_for;
      await clickItem(p, "Move…");
      await p.waitForSelector("body > .pop.mv [role=menu] .mi");
      await p.evaluate(() => [...document.querySelectorAll("body > .pop.mv .mi")].find((b) => b.getAttribute("aria-disabled") !== "true").click());
      const moved = await waitFor(async () => ((await task()).scheduled_for !== before ? (await task()).scheduled_for : null), 12_000, 250);
      expect(Boolean(moved), `Move did not change the planned time ${before}`);
      // Run now: due at once.
      await reveal(p);
      await p.keyboard.press("Escape");
      await openMenu(p);
      await clickItem(p, "Run now");
      const due = await waitFor(async () => Date.parse((await task()).scheduled_for) <= Date.now() + 60_000, 10_000, 250);
      expect(due, `Run now left it at ${(await task()).scheduled_for}`);
      await p.close();

      const reason = "A command has no conversation to answer.";
      row = rowOf(doneId);
      // Beside an open pane (the waiting command's: opening the finished task's own pane marks it read and the
      // Agenda's results drop it) the hovered finished row draws its grey Reply's reason on one line, cut with an
      // ellipsis, over no other control and not under the pane; or, in a one-line list, no acts at all.
      const r = await newPage(link);
      await r.evaluate((x) => (location.hash = `#/agenda/task/${x}`), id);
      await paneDrawn(r);
      const bad = [];
      for (const width of [900, 1100, 1280, 1440, 1920]) {
        await r.setViewportSize({ width, height: 900 });
        await reveal(r);
        await r.evaluate((sel) => document.querySelector(sel).scrollIntoView({ block: "center" }), row);
        await r.hover(`${row} .tt`);
        await r.waitForTimeout(150);
        const fit = await r.evaluate(
          ({ sel, reason }) => {
            const box = (el) => el.getBoundingClientRect();
            const row = document.querySelector(sel);
            const why = row.querySelector(".ac > .dw > .why");
            if (!why || box(why).width === 0) return { drawn: false };
            const w = box(why);
            const cs = getComputedStyle(why);
            const hits = (el) => {
              const b = box(el);
              return b.width > 0 && b.left < w.right - 1 && b.right > w.left + 1 && b.top < w.bottom - 1 && b.bottom > w.top + 1;
            };
            const over = [...row.querySelectorAll("button, a, .tt, .tag, .sr")].filter((el) => !el.contains(why) && hits(el)).map((el) => el.textContent.trim().slice(0, 24));
            return {
              drawn: true,
              text: why.textContent,
              lines: Math.round(w.height / parseFloat(cs.lineHeight)),
              cut: why.scrollWidth > why.clientWidth + 1,
              ellipsis: cs.textOverflow === "ellipsis" && cs.whiteSpace === "nowrap",
              over,
              underPane: w.right > box(document.querySelector("#pane")).left + 1,
            };
          },
          { sel: row, reason },
        );
        const problems = [];
        if (fit.drawn) {
          if (fit.text !== reason) problems.push(`it reads ${JSON.stringify(fit.text)}`);
          if (fit.lines !== 1) problems.push(`${fit.lines} lines`);
          if (fit.cut && !fit.ellipsis) problems.push("cut without an ellipsis");
          if (fit.over.length) problems.push(`over ${fit.over.join(", ")}`);
          if (fit.underPane) problems.push("under the pane");
        }
        if (problems.length) bad.push(`${width}: ${problems.join("; ")}`);
        console.log(`N4.11 at ${width}: ${fit.drawn ? `one line ${fit.lines === 1}, cut ${fit.cut}` : "no acts on a one-line row"}`);
        if (width === 1280) await shoot(r, "command-task-row-pane-open");
      }
      expect(bad.length === 0, `the grey Reply's reason in the row beside the pane: ${bad.join(" | ")}`);
      await r.close();

      // The finished task: Reply grey with the whole reason in its pane, and in the row menu.
      const q = await newPage(link);
      await reveal(q);
      // Opening it marks it read; the server's first catch-up event (5 s after the frame draws) would then read the
      // Agenda again without its row, so the row is opened after that event.
      await q.waitForTimeout(5_500);
      await reveal(q);
      await q.evaluate((s) => document.querySelector(`${s} .tt`).click(), row);
      await paneDrawn(q);
      const paneReply = await q.evaluate(() => {
        const b = [...document.querySelectorAll("#pane button")].find((x) => x.textContent.trim() === "Reply");
        const why = b?.closest(".dw")?.querySelector(".why");
        return b ? [b.getAttribute("aria-disabled"), why?.textContent ?? null, why ? why.scrollWidth <= why.clientWidth + 1 : false] : null;
      });
      expect(paneReply?.[0] === "true" && paneReply[1] === reason && paneReply[2], `the pane's Reply: ${JSON.stringify(paneReply)}`);
      await shoot(q, "command-task-pane");
      const doneItems = await openMenu(q);
      const menuReply = doneItems.find(([t]) => t.startsWith("Reply"));
      expect(menuReply?.[1] === true && menuReply[0].includes(reason), `the menu's Reply: ${JSON.stringify(menuReply)}`);
      await q.close();
    } finally {
      if (seedTick) await withSeed((store, { LAST_TICK_META_KEY }) => store.setMeta(LAST_TICK_META_KEY, seedTick));
    }
  });

  /** Writes `fn(store)` on this run's ledger through the core's store (the ledger is in the QA home). */
  const onLedger = async (fn) => {
    expect(seed.startsWith(home), "the ledger is not in the QA home");
    const core = await import(pathToFileURL(CORE).href);
    const store = new core.TaskStore({ dbPath: seed });
    try {
      return fn(store);
    } finally {
      store.close();
    }
  };
  /** The task as `queue show --json` gives it, without marking it read. */
  const show = (id) => JSON.parse(cli(["queue", "show", id, "--json", "--no-mark-read", "--db", seed]).stdout);

  await step("N4.12", "Retry a failed command: the confirm shows the command, nothing is sent before it, then the task is planned again", async () => {
    const id = "qa-cmd-failed";
    await onLedger((store) => {
      store.upsert({
        taskId: id,
        status: "failed",
        title: "qa failed command",
        enqueuedAt: new Date().toISOString(),
        deadline: new Date(Date.now() + 3 * 3_600_000).toISOString(),
        completedAt: new Date().toISOString(),
        region: "FR",
        error: "command exited with code 1",
        bodyJson: JSON.stringify({ type: "provider_call", provider: "command", model: "none", prompt: "", command: { run: "./qa-check.sh", cwd: "~", secrets: [], origin: "cli" } }),
      });
      store.markRead(id);
    });
    const p = await newPage(link);
    try {
      await drawn(p);
      await p.evaluate((x) => (location.hash = `#/journal/task/${encodeURIComponent(x)}`), id);
      await paneDrawn(p);
      await p.click("#pane button >> text=/^(Retry|Run again…?)$/");
      await p.waitForSelector(".scrim .dlg", { timeout: 5_000 });
      expect(((await p.textContent(".scrim .dlg")) ?? "").includes("./qa-check.sh"), "the confirm does not show the command");
      expect(show(id).status === "failed", "sent before the confirm");
      await p.click(".scrim .dlg button >> text=/^Run again$/");
      const planned = await waitFor(() => show(id).status === "scheduled", 10_000, 250);
      expect(planned === true, `status ${show(id).status}`);
      expect((show(id).events ?? []).some((e) => e.kind === "rescheduled" && e.details?.reason === "retry"), "no retry event");
    } finally {
      await p.close();
      // The retried task is due now: cancel it, so no later step or tick meets it.
      if (show(id).status === "scheduled") cli(["queue", "cancel", id, "--db", seed]);
    }
  });

  await step("N4.13", "the Mac app's token: Settings in the nav; Journal → a finished task → Reply → ⌘↵ queues the reply, never a forbidden refusal", async () => {
    const added = await api("/api/clients", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "qa mac reply", kind: "macos" }) });
    expect(added.status === 201, `client add ${added.status}`);
    const { client, token: mac } = await added.json();
    try {
      const list = await (await api("/api/tasks?status=completed&limit=20")).json();
      const id = list.tasks.find((t) => t.actions?.reply)?.task_id;
      expect(Boolean(id), "no finished task to reply to");
      const p = await newPage(`${base}/#token=${mac}&view=journal`);
      await p.waitForSelector("#content", { timeout: 10_000 });
      const nav = await p.$$eval(".sb .nav .nl", (els) => els.map((e) => e.textContent));
      expect(nav.includes("Settings"), `the Mac app's nav: ${nav}`);
      await p.evaluate((x) => (location.hash = `#/journal/task/${encodeURIComponent(x)}`), id);
      await paneDrawn(p);
      await p.keyboard.press("Shift+R");
      await waitFor(() => p.evaluate(() => document.activeElement?.matches("#pane .reply textarea")), 3_000, 50);
      await p.keyboard.type("qa reply from the Mac app");
      const answer = p.waitForResponse((r) => r.url().includes("/reply") && r.request().method() === "POST");
      await p.keyboard.press("ControlOrMeta+Enter");
      const res = await answer;
      expect(res.status() < 400, `the reply answered ${res.status()}`);
      const toasts = await p.evaluate(() => [...document.querySelectorAll(".toast")].map((t) => t.textContent).join(" | "));
      expect(!/forbidden/i.test(toasts), `toasts: ${toasts}`);
      await p.close();
    } finally {
      await api(`/api/clients/${encodeURIComponent(client.id)}/revoke`, { method: "POST" });
    }
  });

  await step("N4.14", "a title with markup is text in the Agenda, the Journal, the Timeline and its pane; no markup runs", async () => {
    const title = `<img src=x onerror="window.__qaXss=1">qa markup`;
    const add = cli(["queue", "add", "--runner", "command", "--cwd", home, "--by", "6h", "--title", title, "--db", seed, "true"]);
    const id = add.stdout.trim().split("\n")[0];
    expect(add.code === 0 && Boolean(id), `queue add exit ${add.code}`);
    const p = await newPage(link);
    try {
      await drawn(p);
      for (const view of ["agenda", "journal", "timeline"]) {
        await p.evaluate((v) => (location.hash = `#/${v}`), view);
        await p.waitForTimeout(600);
      }
      await p.evaluate((x) => (location.hash = `#/agenda/task/${encodeURIComponent(x)}`), id);
      await paneDrawn(p);
      expect((await p.textContent("#pane .pnb h2")).includes("<img"), "the pane's title is not the text");
      expect(!(await p.evaluate(() => window.__qaXss)), "the markup ran");
      expect((await p.$$("#content img, #pane img, .toasts img")).length === 0, "an <img> was drawn from data");
    } finally {
      await p.close();
      cli(["queue", "cancel", id, "--db", seed]);
    }
  });
}
