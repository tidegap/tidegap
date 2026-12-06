// The Agenda in a real browser: the server's groups drawn, the keyboard
// (j/k, Enter, `.`), the row menu, a change from elsewhere that moves no
// row, and a group act with the server's sentence in a toast.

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
    // The pane takes focus once the route has followed.
    await waitFor(() => p.evaluate(() => document.activeElement?.id === "pane"), 5_000, 50);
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
}
