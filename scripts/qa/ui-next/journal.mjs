// The Journal in a real browser: the server's days drawn, a search that
// waits for the typing to stop and sends one request, the search and a filter
// kept in the address (reload and Back), the keyboard (j, Enter, j with the
// pane open), Mark all read with the sidebar count after it, and the list
// beside an open pane at five widths.

export default async function journal({ step, newPage, link, base, token, pageErrors, expect, waitFor }) {
  const auth = { authorization: `Bearer ${token}` };
  const api = async (path, body) => {
    const res = await fetch(`${base}${path}`, body === undefined ? { headers: auth } : { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(body) });
    return res.json();
  };
  const drawn = (p) => p.waitForSelector("#content .jr-g, #content .empty", { timeout: 10_000 });
  const paneDrawn = (p) => p.waitForSelector("#pane .pnb h2", { timeout: 10_000 });
  const rowIds = (p) => p.$$eval("#content .row[data-id]", (els) => els.map((e) => e.getAttribute("data-id")));
  const open = async (p, hash = "#/journal") => {
    await p.goto(link);
    await p.waitForSelector("#content");
    await p.evaluate((h) => (location.hash = h), hash);
    await drawn(p);
  };

  await step("N7.1", "the Journal draws the server's days, rows and line under the title, with no page error", async () => {
    const before = pageErrors.length;
    const p = await newPage();
    await open(p);
    const answer = await api("/api/view/journal");
    const groups = await p.$$eval("#content .jr-g", (els) => els.map((e) => e.getAttribute("data-group")));
    expect(JSON.stringify(groups) === JSON.stringify(answer.groups.map((g) => g.id)), `groups ${groups}`);
    const ids = answer.groups.flatMap((g) => g.items.map((i) => i.task_id));
    expect(JSON.stringify(await rowIds(p)) === JSON.stringify(ids), "rows are not the server's, in its order");
    expect((await p.textContent(".vh .sub")) === answer.sub, "the line under the title is not the server's");
    expect(pageErrors.length === before, `page errors: ${pageErrors.slice(before).join("; ")}`);
    await p.close();
  });

  await step("N7.2", "typing a search sends one request after the typing stops; the address keeps it; the server's marks are drawn; a reload draws the same", async () => {
    const p = await newPage();
    await open(p);
    // A feed event (the shell refetches needs-you) re-reads the list at the top by design: reads after one are not the typing's.
    const asked = [];
    let fed = false;
    p.on("request", (r) => {
      const url = new URL(r.url());
      if (url.pathname === "/api/view/needs-you") fed = true;
      else if (url.pathname === "/api/view/journal" && !fed) asked.push(url.searchParams.get("q"));
    });
    await p.click("#content .jr-sr input");
    await p.keyboard.type("release", { delay: 40 });
    await new Promise((r) => setTimeout(r, 5_000));
    expect(asked.length === 1 && asked[0] === "release", `requests ${JSON.stringify(asked)}`);
    const hash = await p.evaluate(() => location.hash);
    expect(hash.includes("q=release"), `address ${hash}`);
    const answer = await api("/api/view/journal?q=release");
    const marks = await p.$$eval("#content .row .mark", (els) => els.length);
    const want = answer.groups.flatMap((g) => g.items).reduce((n, i) => n + (i.marks?.title?.length ?? 0) + (i.marks?.line?.length ?? 0), 0);
    expect(marks > 0 && marks <= want, `marks ${marks}, the answer has ${want}`);
    const ids = await rowIds(p);
    // The link's token is good for one load, so "a reload" is a new page opened at the same address.
    await p.close();
    const again = await newPage();
    await open(again, hash);
    expect((await again.inputValue("#content .jr-sr input")) === "release", "the search field is empty after a reload");
    expect(JSON.stringify(await rowIds(again)) === JSON.stringify(ids), "a reload drew other rows");
    await again.close();
  });

  await step("N7.3", "a Status option narrows the list and writes the address; Back draws the whole list again", async () => {
    const p = await newPage();
    await open(p);
    const all = await rowIds(p);
    await p.click('#content [data-filter="status"]');
    const failed = (await api("/api/view/journal")).filters.find((f) => f.key === "status").options.find((o) => o.value === "failed");
    await p.click(`.pop .mi >> text=${failed.label}`);
    await waitFor(() => p.evaluate(() => location.hash.includes("status=failed")), 10_000, 100);
    const want = (await api("/api/view/journal?status=failed")).groups.flatMap((g) => g.items.map((i) => i.task_id));
    const got = await waitFor(async () => {
      const ids = await rowIds(p);
      return JSON.stringify(ids) === JSON.stringify(want) ? ids : null;
    }, 10_000, 100);
    expect(got, `rows ${JSON.stringify(await rowIds(p))}`);
    expect(await p.evaluate(() => document.querySelector('#content [data-filter="status"]').classList.contains("on")), "Status is not drawn on");
    await p.goBack();
    const back = await waitFor(async () => {
      const ids = await rowIds(p);
      return JSON.stringify(ids) === JSON.stringify(all) ? ids : null;
    }, 10_000, 100);
    expect(back, "Back did not draw the whole list");
    await p.close();
  });

  await step("N7.4", "j selects a row, Enter opens its pane, j with the pane open opens the next row in the Journal's order", async () => {
    const p = await newPage();
    await open(p);
    const ids = await rowIds(p);
    await p.evaluate(() => document.activeElement?.blur());
    await p.keyboard.press("j");
    await p.keyboard.press("Enter");
    await paneDrawn(p);
    const first = await p.evaluate(() => location.hash);
    expect(first.includes(encodeURIComponent(ids[0])) || first.includes(ids[0]), `pane ${first}`);
    await p.evaluate((x) => document.querySelector(`#content .row[data-id="${x}"]`).focus(), ids[0]);
    await p.keyboard.press("j");
    const next = await waitFor(() => p.evaluate((x) => (location.hash.includes(x) ? location.hash : null), ids[1]), 10_000, 100);
    expect(next, `after j: ${await p.evaluate(() => location.hash)}`);
    expect(await p.evaluate((x) => document.querySelector("#content .row.sel")?.getAttribute("data-id") === x, ids[1]), "the selection did not follow");
    await p.close();
  });

  await step("N7.5", "Mark all read posts the answer's ids; the sidebar count follows the server after it", async () => {
    const before = await api("/api/view/journal");
    const act = before.acts.find((a) => a.key === "bulk");
    expect(act, "the answer gives no Mark all read (seeded unread results expected)");
    const p = await newPage();
    await open(p);
    await p.click(`.vh button >> text=${act.label}`);
    await waitFor(async () => ((await api("/api/view/journal")).acts.length === 0 ? true : null), 10_000, 100);
    const server = (await api("/api/view/needs-you")).new_results;
    const shown = await waitFor(async () => {
      const n = await p.evaluate(() => document.querySelector('.sb a[href="#/journal"] .n')?.firstChild?.textContent ?? "");
      return (server ? n === String(server) : n === "") ? n || "none" : null;
    }, 10_000, 100);
    expect(shown, `sidebar count after Mark all read, the server says ${server}`);
    await p.close();
    // The flows after this one read the seed's unread results again.
    for (const id of act.bulk.ids) await fetch(`${base}/api/tasks/${encodeURIComponent(id)}/unread`, { method: "POST", headers: auth });
  });

  await step("N7.6", "the Journal beside an open pane: one-line rows, time and title apart, titles readable, no sideways scroll", async () => {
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
          if ([...row.children].slice(3).some((el) => shown(el) && meet(m, el.getBoundingClientRect()))) out.push(`${name}: time over the row's end`);
        }
        const content = document.querySelector("#content");
        if (content.scrollWidth > content.clientWidth + 1) out.push(`the list scrolls sideways (${content.scrollWidth} > ${content.clientWidth})`);
        return out;
      });
      bad.push(...found.map((f) => `${width}: ${f}`));
      await p.close();
    }
    expect(bad.length === 0, bad.slice(0, 12).join("; "));
  });
}
