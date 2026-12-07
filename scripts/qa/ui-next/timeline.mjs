// The Timeline in a real browser: the server's chart and list drawn, a marker
// as a control (click and Enter: one task opens its pane, several light their
// rows), one read per task event, and the list beside an open pane at five
// widths with the chart shrinking, never scrolling sideways.

export default async function timeline({ step, newPage, link, base, token, pageErrors, expect, waitFor }) {
  const auth = { authorization: `Bearer ${token}` };
  const api = async (path, body) => {
    const res = await fetch(`${base}${path}`, body === undefined ? { headers: auth } : { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(body) });
    return res.json();
  };
  const drawn = (p) => p.waitForSelector("#content .tl-l .row, #content .tl-l .empty", { timeout: 10_000 });
  const paneDrawn = (p) => p.waitForSelector("#pane .pnb h2", { timeout: 10_000 });
  const rowIds = (p) => p.$$eval("#content .tl-l .row[data-id]", (els) => els.map((e) => e.getAttribute("data-id")));
  const open = async (p, hash = "#/timeline") => {
    await p.goto(link);
    await p.waitForSelector("#content");
    await p.evaluate((h) => (location.hash = h), hash);
    await drawn(p);
  };

  await step("N8.1", "the Timeline draws the server's chart, markers, legend and rows in its order, with no page error", async () => {
    const before = pageErrors.length;
    const p = await newPage();
    await open(p);
    const answer = await api("/api/view/timeline");
    expect((await p.textContent(".vh .sub")) === answer.sub, "the line under the title is not the server's");
    if (answer.chart) {
      expect((await p.getAttribute("#content .tl-ch svg", "aria-label")) === answer.chart.aria, "the chart's text alternative is not the server's");
      const markers = await p.$$eval("#content .tl-ch .mk", (els) => els.map((e) => e.getAttribute("data-marker")));
      expect(JSON.stringify(markers) === JSON.stringify(answer.chart.markers.map((m) => m.id)), `markers ${markers}`);
      const bands = await p.$$eval("#content .tl-lg .chip", (els) => els.map((e) => e.textContent));
      expect(JSON.stringify(bands) === JSON.stringify(answer.legend.bands.map((b) => b.word)), `legend ${bands}`);
    } else expect((await p.textContent("#content .tl-top")).includes(answer.chart_line), "no chart and not the server's line");
    const ids = answer.list.items.filter((i) => i.task_id).map((i) => i.task_id);
    expect(JSON.stringify(await rowIds(p)) === JSON.stringify(ids), "rows are not the server's, in its order");
    expect(pageErrors.length === before, `page errors: ${pageErrors.slice(before).join("; ")}`);
    await p.close();
  });

  await step("N8.2", "a marker is a control: a click on a one-task marker opens its pane, Enter on a focused one does too; several light their rows", async () => {
    const answer = await api("/api/view/timeline");
    const markers = answer.chart?.markers ?? [];
    const one = markers.filter((m) => m.count === 1 && !m.hollow);
    expect(one.length > 0, "the seed gives no one-task marker");
    const taskOf = (m) => answer.list.items.find((i) => i.task_id && i.marker === m.id)?.task_id;
    const p = await newPage();
    await open(p);
    await p.click(`#content .tl-ch .mk[data-marker="${one[0].id}"]`);
    await paneDrawn(p);
    const hash = await p.evaluate(() => location.hash);
    expect(hash.includes(encodeURIComponent(taskOf(one[0]))), `click opened ${hash}`);
    const second = one[1] ?? one[0];
    await p.evaluate(() => (location.hash = "#/timeline"));
    await p.waitForSelector("#pane .pnb", { state: "detached", timeout: 10_000 }).catch(() => {});
    await p.focus(`#content .tl-ch .mk[data-marker="${second.id}"]`);
    await p.keyboard.press("Enter");
    const opened = await waitFor(() => p.evaluate((x) => (location.hash.includes(x) ? location.hash : null), encodeURIComponent(taskOf(second))), 10_000, 100);
    expect(opened, `Enter: ${await p.evaluate(() => location.hash)}`);
    const many = markers.find((m) => m.count > 1);
    if (many) {
      await p.evaluate(() => (location.hash = "#/timeline"));
      await p.click(`#content .tl-ch .mk[data-marker="${many.id}"]`);
      const lit = await waitFor(async () => {
        const n = await p.$$eval("#content .tl-l .row.lit", (els) => els.length);
        return n === many.count ? n : null;
      }, 10_000, 100);
      expect(lit, `lit rows ${await p.$$eval("#content .tl-l .row.lit", (els) => els.length)}, the marker counts ${many.count}`);
      expect((await p.textContent("#content .tl-l .gh .m")) === many.selected, "the list head does not say which marker");
    }
    await p.close();
  });

  await step("N8.3", "a task event reads the Timeline once; nothing flashes", async () => {
    // An unread result marked read is one `tasks` event; it is marked unread again after.
    const id = (await api("/api/view/journal")).acts.find((a) => a.key === "bulk")?.bulk.ids[0];
    expect(id, "the seed gives no unread result to mark read");
    const p = await newPage();
    await open(p);
    await new Promise((r) => setTimeout(r, 1_000));
    const svg = await p.evaluateHandle(() => document.querySelector("#content .tl-ch svg"));
    let reads = 0;
    p.on("request", (r) => {
      if (new URL(r.url()).pathname === "/api/view/timeline") reads++;
    });
    await api(`/api/tasks/${encodeURIComponent(id)}/read`, {});
    await new Promise((r) => setTimeout(r, 5_000));
    expect(reads === 1, `reads after one event: ${reads}`);
    expect(await p.evaluate((el) => el === document.querySelector("#content .tl-ch svg") && el.isConnected, svg), "the chart was drawn as a new element");
    await p.close();
    await api(`/api/tasks/${encodeURIComponent(id)}/unread`, {});
  });

  await step("N8.4", "the Timeline beside an open pane: rows one line, time and title apart, the chart inside the column, no sideways scroll", async () => {
    const bad = [];
    for (const width of [900, 1100, 1280, 1440, 1920]) {
      const p = await newPage();
      await p.setViewportSize({ width, height: 900 });
      await open(p);
      const id = (await rowIds(p))[0];
      await p.evaluate((x) => document.querySelector(`#content .row[data-id="${x}"] .tt`).click(), id);
      await paneDrawn(p);
      const found = await p.evaluate(() => {
        const out = [];
        const shown = (el) => Boolean(el) && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden";
        const meet = (a, b) => a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5;
        const line = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--row-h")) + 1;
        for (const row of document.querySelectorAll("#content .tl-l .row")) {
          if (!shown(row)) continue;
          const name = row.getAttribute("data-id") ?? row.textContent.slice(0, 30);
          const r = row.getBoundingClientRect();
          if (r.height > line && !row.classList.contains("sel")) out.push(`${name}: ${Math.round(r.height)} px high`);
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
          if ([...row.children].slice(3).some((el) => shown(el) && meet(m, el.getBoundingClientRect()))) out.push(`${name}: time over the row's end`);
        }
        const content = document.querySelector("#content");
        const c = content.getBoundingClientRect();
        const svg = document.querySelector("#content .tl-ch svg");
        if (shown(svg) && svg.getBoundingClientRect().right > c.right + 0.5) out.push("the chart reaches past the column");
        if (content.scrollWidth > content.clientWidth + 1) out.push(`the list scrolls sideways (${content.scrollWidth} > ${content.clientWidth})`);
        return out;
      });
      bad.push(...found.map((f) => `${width}: ${f}`));
      await p.close();
    }
    expect(bad.length === 0, bad.slice(0, 12).join("; "));
  });
}
