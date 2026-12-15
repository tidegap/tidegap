// The Agenda in a real browser: the server's groups drawn, the keyboard
// (j/k, Enter, `.`), the row menu, a change from elsewhere that moves no
// row, a group act with the server's sentence in a toast, the held acts:
// Move with a preset and Undo, Cancel left to run out, Cancel and ⌘Z with
// the held row's words; and what a refetch costs (long tasks, heap, DOM).

export default async function agenda({ step, newPage, link, base, token, pageErrors, expect, waitFor }) {
  const drawn = (p) => p.waitForSelector("#content .grp", { timeout: 10_000 });
  const ids = (p) => p.$$eval("#content .row[tabindex]", (els) => els.map((e) => e.getAttribute("data-id")));

  await step("N3.1", "the Agenda draws the server's groups and its line under the title, with no page error", async () => {
    const before = pageErrors.length;
    const p = await newPage(link);
    await drawn(p);
    const answer = await (await fetch(`${base}/api/view/agenda`, { headers: { authorization: `Bearer ${token}` } })).json();
    const groups = await p.$$eval("#content .grp", (els) => els.map((e) => e.getAttribute("data-group")));
    expect(JSON.stringify(groups) === JSON.stringify(answer.groups.map((g) => g.id)), `groups ${groups}`);
    expect((await p.textContent(".vh .sub")) === answer.sub, "the line under the title is not the server's");
    expect(pageErrors.length === before, `page errors: ${pageErrors.slice(before).join("; ")}`);
    await p.close();
  });

  await step("N3.2", "j selects the first row, Enter opens it in the pane, Escape closes the pane and focus comes back to the row", async () => {
    const p = await newPage(link);
    await drawn(p);
    await p.keyboard.press("j");
    const first = (await ids(p))[0];
    const focused = await p.evaluate(() => document.activeElement?.getAttribute("data-id"));
    expect(focused === first, `focus on ${focused}, not ${first}`);
    await p.keyboard.press("Enter");
    await waitFor(() => p.evaluate(() => location.hash.includes("/task/")), 5_000, 50);
    // The pane takes focus once the route has followed: its heading, once the task is drawn (U27).
    await waitFor(() => p.evaluate(() => document.activeElement?.matches("#pane .pnb h2")), 5_000, 50);
    await p.keyboard.press("Escape");
    await waitFor(() => p.evaluate(() => !location.hash.includes("/task/")), 5_000, 50);
    const back = await waitFor(() => p.evaluate(() => document.activeElement?.getAttribute("data-id")), 5_000, 50);
    expect(back === first, `focus came back to ${back}`);
    await p.close();
  });

  await step("N3.3", "`.` opens the selected row's menu; Escape closes it and focus is on the row's ⋯", async () => {
    const p = await newPage(link);
    await drawn(p);
    await p.keyboard.press("j");
    await p.keyboard.press(".");
    await p.waitForSelector("body > .pop [role=menu] .mi");
    const items = await p.$$eval("body > .pop .mi", (els) => els.length);
    expect(items >= 2, `menu items ${items}`);
    await p.keyboard.press("Escape");
    await p.waitForSelector("body > .pop", { state: "detached" });
    const more = await p.evaluate(() => document.activeElement?.classList.contains("more"));
    expect(more, "focus did not come back to the ⋯ button");
    await p.close();
  });

  await step("N3.4", "a change from elsewhere moves no row; Show (once the pill's words are served) refetches", async () => {
    const p = await newPage(link);
    await drawn(p);
    await p.waitForTimeout(1_000);
    const before = await ids(p);
    const unread = before.find((id) => id) ?? "";
    for (const act of ["read", "unread"]) await fetch(`${base}/api/tasks/${encodeURIComponent(unread)}/${act}`, { method: "POST", headers: { authorization: `Bearer ${token}` } });
    await p.waitForTimeout(1_500);
    expect(JSON.stringify(await ids(p)) === JSON.stringify(before), "rows moved under the reader");
    const pill = await p.$(".pillw .livep button");
    if (pill) {
      await pill.click();
      await p.waitForSelector(".pillw .livep", { state: "detached" });
    }
    await p.close();
  });

  await step("N3.5", "a group act posts once, shows the server's sentence in a toast and refetches", async () => {
    const p = await newPage(link);
    await drawn(p);
    const act = await p.$(".need .gh .m button");
    if (!act) return void (await p.close());
    await act.click();
    const toast = await waitFor(() => p.evaluate(() => document.querySelector(".toasts .toast")?.textContent), 10_000, 100);
    expect(/\.$/.test(toast ?? ""), `toast ${toast}`);
    await p.close();
  });

  /** The task as the server has it now. */
  const task = async (id) => (await fetch(`${base}/api/tasks/${encodeURIComponent(id)}`, { headers: { authorization: `Bearer ${token}` } })).json();
  /** The waiting rows of the days, in order. */
  const waitingIds = (p) => p.$$eval("#content .row[data-list^='day:'][data-kind=task]", (els) => els.map((e) => e.getAttribute("data-id")));
  const toastText = (p) => p.evaluate(() => document.querySelector(".toasts .toast")?.firstChild?.textContent ?? null);

  await step("N3.6", "Move with a preset is held: Undo sends nothing and the task keeps its time", async () => {
    const p = await newPage(link);
    await drawn(p);
    const id = (await waitingIds(p))[0];
    const before = await task(id);
    await p.focus(`.row[data-id="${id}"]`);
    await p.keyboard.press("m");
    await p.waitForSelector("body > .pop.mv [role=menu] .mi");
    await p.evaluate(() => [...document.querySelectorAll("body > .pop.mv .mi")].find((b) => b.getAttribute("aria-disabled") !== "true").click());
    await p.waitForSelector(".toasts .toast .ta button");
    const held = await p.evaluate((x) => document.querySelector(`.row[data-id="${x}"]`)?.classList.contains("dim"), id);
    expect(held, "the row is not drawn as moved while the act is held");
    await p.click(".toasts .toast .ta button");
    await p.waitForTimeout(6_000);
    const after = await task(id);
    expect(after.scheduled_for === before.scheduled_for && after.status === before.status, `the task changed: ${before.scheduled_for} → ${after.scheduled_for}`);
    await p.close();
  });

  await step("N3.7", "Cancel on a waiting task is sent only when the bar runs out", async () => {
    const p = await newPage(link);
    await drawn(p);
    const id = (await waitingIds(p))[0];
    await p.focus(`.row[data-id="${id}"]`);
    await p.keyboard.press("c");
    await p.waitForSelector(".toasts .toast .ta button");
    expect((await task(id)).status !== "cancelled", "Cancel was sent before the bar ran out");
    const cancelled = await waitFor(async () => (await task(id)).status === "cancelled", 10_000, 250);
    expect(cancelled, `the task was not cancelled: ${(await task(id)).status}`);
    await p.close();
  });

  await step("N3.8", "Cancel and ⌘Z: nothing is sent and the server's kept line shows", async () => {
    const p = await newPage(link);
    await drawn(p);
    const id = (await waitingIds(p))[0];
    await p.focus(`.row[data-id="${id}"]`);
    await p.keyboard.press("c");
    await p.waitForSelector(".toasts .toast .ta button");
    // The held row says what is held and its count; a second act on it holds nothing more.
    const look = await p.evaluate((x) => {
      const row = document.querySelector(`.row[data-id="${x}"]`);
      return [row?.querySelector(".tt .hld")?.textContent, row?.querySelector(".hc")?.textContent];
    }, id);
    expect(look[0] === "Cancelling…" && /^Undo in \d s$/.test(look[1] ?? ""), `held row ${look}`);
    await p.keyboard.press("c");
    const undos = await p.$$eval(".toasts .toast .ta button", (els) => els.length);
    expect(undos === 1, `${undos} held toasts after a second c`);
    await p.keyboard.press("ControlOrMeta+z");
    const kept = await waitFor(() => toastText(p).then((t) => (t && t.startsWith("Kept") ? t : null)), 3_000, 100);
    expect(Boolean(kept), "no kept line after ⌘Z");
    await p.waitForTimeout(6_000);
    expect((await task(id)).status !== "cancelled", "⌘Z did not keep the task");
    await p.close();
  });

  await step("N3.9", "a feed-driven refetch has no long task, keeps unchanged rows, and 50 refetches leave the heap and the DOM steady", async () => {
    const p = await newPage(link);
    await drawn(p);
    await p.evaluate(() => {
      window.__long = [];
      new PerformanceObserver((list) => window.__long.push(...list.getEntries().map((e) => Math.round(e.duration)))).observe({ type: "longtask" });
    });
    const cdp = await p.context().newCDPSession(p);
    await cdp.send("Performance.enable");
    const metrics = async () => {
      await cdp.send("HeapProfiler.collectGarbage");
      const { metrics: m } = await cdp.send("Performance.getMetrics");
      const get = (n) => m.find((x) => x.name === n)?.value ?? 0;
      return { heap: get("JSHeapUsedSize"), nodes: get("Nodes"), listeners: get("JSEventListeners") };
    };
    // A finished task: read and unread change it (a waiting one ignores both); earlier flows may have read the first rows.
    const done = await (await fetch(`${base}/api/tasks?status=completed&limit=1`, { headers: { authorization: `Bearer ${token}` } })).json();
    const someId = done.tasks[0]?.task_id;
    /** One change from elsewhere (two events), then Show: one refetch, as the person sees it. */
    const refetch = async () => {
      for (const act of ["read", "unread"]) await fetch(`${base}/api/tasks/${encodeURIComponent(someId)}/${act}`, { method: "POST", headers: { authorization: `Bearer ${token}` } });
      // By selector, not an element handle: a handle keeps its node alive and would read as a leak.
      const shown = await waitFor(() => p.evaluate(() => Boolean(document.querySelector(".pillw .livep button"))), 5_000, 25);
      if (!shown) return false;
      // An unnamed change reloads the view by itself and takes the pill away unclicked: that reload is this
      // refetch. The server sends one about 2 s after this page opens, as earlier steps wrote within 30 s.
      const clicked = await p.click(".pillw .livep button", { timeout: 5_000 }).then(() => true, () => false);
      if (!clicked && (await p.evaluate(() => Boolean(document.querySelector(".pillw .livep"))))) throw new Error("the pill stayed but its Show could not be clicked");
      await p.waitForSelector(".pillw .livep", { state: "detached" });
      await p.waitForTimeout(50);
      return true;
    };
    const kept = await p.$$eval("#content .row[data-kind=task]", (els) => (window.__rows = els, els.length));
    expect(await refetch(), "no pill after a change from elsewhere");
    const same = await p.evaluate(() => window.__rows.filter((el) => el.isConnected).length);
    expect(same >= kept - 1, `a refetch made ${kept - same} of ${kept} unchanged rows again`);
    for (let i = 0; i < 9; i++) await refetch();
    const at10 = await metrics();
    for (let i = 0; i < 40; i++) await refetch();
    const at50 = await metrics();
    const long = await p.evaluate(() => window.__long);
    console.log(`N3.9 measured: long tasks ${JSON.stringify(long)}; heap ${(at10.heap / 1e6).toFixed(2)} → ${(at50.heap / 1e6).toFixed(2)} MB, nodes ${at10.nodes} → ${at50.nodes}, listeners ${at10.listeners} → ${at50.listeners} (10 → 50 refetches)`);
    expect(long.length === 0, `long tasks over 50 ms: ${long}`);
    expect(at50.heap - at10.heap < 1e6, `heap grew ${((at50.heap - at10.heap) / 1e6).toFixed(2)} MB over 40 refetches`);
    expect(at50.nodes - at10.nodes < 200, `DOM nodes grew ${at50.nodes - at10.nodes} over 40 refetches`);
    await cdp.detach();
    await p.close();
  });

  await step("N3.10", "Move → Pick a time that has passed: the server's sentence at the time, Move grey with its reason, nothing sent", async () => {
    const p = await newPage(link);
    await drawn(p);
    const id = (await waitingIds(p))[0];
    const before = await task(id);
    await p.focus(`.row[data-id="${id}"]`);
    await p.keyboard.press("m");
    await p.waitForSelector("body > .pop.mv [role=menu] .mi");
    // Pick a time… is the menu's last item.
    await p.evaluate(() => [...document.querySelectorAll("body > .pop.mv .mi")].at(-1).click());
    await p.waitForSelector("body > .pop.mv .mvf select");
    // Today at the first time of the day (00:00) has passed at any hour the step runs.
    await p.evaluate(() => {
      const [day, time] = document.querySelectorAll("body > .pop.mv .mvf select");
      day.value = day.options[0].value;
      time.value = time.options[0].value;
      day.dispatchEvent(new Event("change"));
      time.dispatchEvent(new Event("change"));
    });
    const said = await waitFor(() => p.evaluate(() => document.querySelector("body > .pop.mv .mvf .err")?.textContent ?? ""), 5_000, 100);
    expect(/^That time has passed\. Pick a time after \d{2}:\d{2}\.$/.test(said.trim()), `the time field says: ${said || "nothing"}`);
    const go = await p.evaluate(() => {
      const b = [...document.querySelectorAll("body > .pop.mv .mvb button")].at(-1);
      return { off: b?.getAttribute("aria-disabled"), why: document.querySelector("body > .pop.mv .mvb .why")?.textContent };
    });
    expect(go.off === "true" && go.why === "Move needs a later time", `Move: ${JSON.stringify(go)}`);
    await p.evaluate(() => [...document.querySelectorAll("body > .pop.mv .mvb button")].at(-1).click());
    await p.waitForTimeout(1_000);
    const after = await task(id);
    expect(after.scheduled_for === before.scheduled_for && after.deadline === before.deadline, `the task moved: ${before.scheduled_for} → ${after.scheduled_for}`);
    await p.close();
  });
}
