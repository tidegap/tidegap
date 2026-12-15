// The job form in a real browser: it opens from New job with its heading
// focused, switching Runs keeps what was typed, the check answers into the
// footer, Save creates a prompt or a command job and opens its pane, a
// template and an edit fill the same form from the server's values, a
// refused Save shows each error under its field, a job changed elsewhere
// offers Reload and keeps the typed fields, a removed job is read only,
// leaving a changed form asks Discard, and the narrow header shows the
// form's title and its way back.

export default async function jobForm({ step, newPage, link, base, token, pageErrors, expect, waitFor }) {
  const auth = { authorization: `Bearer ${token}` };
  const api = async (path, body) => {
    // No body: a GET; null: a POST that takes no body (remove); else a JSON POST.
    const init = body === undefined ? { headers: auth } : body === null ? { method: "POST", headers: auth } : { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(body) };
    const res = await fetch(`${base}${path}`, init);
    return res.json();
  };
  const formDrawn = (p) => p.waitForSelector("#content .jfo .fs h4", { timeout: 10_000 });
  const answered = (p) => p.waitForSelector("#content .jfo .ftr .prev:not([aria-busy]):not(:empty)", { timeout: 10_000 });
  const control = (k) => `#content [data-k="${k}"]`;
  const press = (p, k, label) => p.click(`${control(k)} button >> text="${label}"`);
  const open = async (p, hash) => {
    await p.goto(link);
    await p.waitForSelector("#content");
    await p.evaluate((x) => (location.hash = x), hash);
  };

  await step("N6.1", "New job opens the form; its heading is the server's title and takes focus; no page error", async () => {
    const before = pageErrors.length;
    const p = await newPage();
    await open(p, "#/jobs");
    // The list header holds New job; an empty list holds it in its block.
    await p.locator("#content button", { hasText: "New job" }).first().click();
    await formDrawn(p);
    const answer = await api("/api/view/job-form");
    expect((await p.textContent("#view-title")) === answer.title, `heading ${await p.textContent("#view-title")}`);
    expect(await p.evaluate(() => document.activeElement?.id === "view-title"), "the heading does not have focus");
    await answered(p);
    expect(pageErrors.length === before, `page errors: ${pageErrors.slice(before).join("; ")}`);
    await p.close();
  });

  await step("N6.2", "switching Runs keeps the typed prompt and command; the check answers the footer", async () => {
    const p = await newPage();
    await open(p, "#/jobs/new");
    await formDrawn(p);
    await p.fill(control("prompt"), "QA prompt text");
    await press(p, "runner", "A command, then a summary");
    await p.fill(control("command"), "echo qa");
    await press(p, "runner", "A prompt");
    expect((await p.inputValue(control("prompt"))) === "QA prompt text", "the prompt was lost");
    await press(p, "runner", "A command, then a summary");
    expect((await p.inputValue(control("command"))) === "echo qa", "the command was lost");
    await answered(p);
    expect(((await p.textContent("#content .ftr .prev")) ?? "").trim().length > 0, "the footer has no first run");
    await p.close();
  });

  await step("N6.3", "Save creates the job and opens its pane", async () => {
    const p = await newPage();
    await open(p, "#/jobs/new");
    await formDrawn(p);
    await p.fill(control("title"), "QA form job");
    await p.fill(control("prompt"), "Say hello.");
    await answered(p);
    await p.click("#content .ftr .btn >> text=Save job");
    const hash = await waitFor(async () => {
      const h = await p.evaluate(() => location.hash);
      return h.startsWith("#/jobs/job/") ? h : null;
    }, 10_000, 100);
    expect(Boolean(hash), "Save did not open the job");
    const id = decodeURIComponent(hash.split("/").pop());
    const list = await api("/api/view/jobs");
    const titles = JSON.stringify(list);
    expect(titles.includes("QA form job"), `the new job ${id} is not in the list`);
    await p.close();
  });

  await step("N6.4", "a template and an edit fill the same form from the server's values", async () => {
    const p = await newPage();
    await open(p, "#/jobs/new?template=inbox-summary");
    await formDrawn(p);
    const tpl = await api("/api/view/job-form?template=inbox-summary");
    expect((await p.inputValue(control("title"))) === tpl.values.title, "the template title is not filled");
    const job = await api("/api/jobs", { ...tpl.values, title: "QA edit me" });
    const id = job.job_id ?? job.id;
    await p.evaluate((x) => (location.hash = `#/jobs/edit/${encodeURIComponent(x)}`), id);
    await formDrawn(p);
    const edit = await api(`/api/view/job-form?job=${encodeURIComponent(id)}`);
    expect((await p.textContent("#view-title")) === edit.title, `edit heading ${await p.textContent("#view-title")}`);
    expect((await p.inputValue(control("title"))) === "QA edit me", "the edit title is not filled");
    await p.close();
  });

  /** Waits until the page's hash starts with `prefix`; resolves the hash or null. */
  const hashStarting = (p, prefix) =>
    waitFor(async () => {
      const h = await p.evaluate(() => location.hash);
      return h.startsWith(prefix) ? h : null;
    }, 10_000, 100);

  await step("N6.5", "Save creates a command job with its secrets and opens its pane", async () => {
    const p = await newPage();
    await open(p, "#/jobs/new");
    await formDrawn(p);
    await p.fill(control("title"), "QA command job");
    await press(p, "runner", "A command, then a summary");
    await p.fill(control("command"), "echo qa");
    await p.fill(control("secret-new"), "QA_SECRET");
    await p.press(control("secret-new"), "Enter");
    await p.waitForSelector("#content .jfo-secret .jfo-sst .sdot", { timeout: 10_000 });
    expect((await p.textContent("#content .jfo-secret .mono")) === "QA_SECRET", "the secret row is not drawn");
    await answered(p);
    await p.click("#content .ftr .btn >> text=Save job");
    const hash = await hashStarting(p, "#/jobs/job/");
    expect(Boolean(hash), "Save did not open the job");
    const list = JSON.stringify(await api("/api/view/jobs"));
    expect(list.includes("QA command job"), "the command job is not in the list");
    await p.close();
  });

  await step("N6.6", "a refused Save: each error under its field, the field marked, the focus on the first wrong field, the reason beside Save", async () => {
    const p = await newPage();
    await open(p, "#/jobs/new");
    await formDrawn(p);
    await answered(p);
    // Save is marked aria-disabled while the form is not ready, yet still answers a click: that is how the errors show.
    await p.click("#content .ftr .btn >> text=Save job", { force: true });
    await p.waitForSelector("#content .jfo .err", { timeout: 10_000 });
    const errors = await p.$$eval("#content .jfo .err", (els) => els.map((e) => e.textContent));
    expect(errors.includes("Give the job a title."), `errors: ${errors.join(" | ")}`);
    expect((await p.getAttribute(control("title"), "aria-invalid")) === "true", "the title is not marked invalid");
    const described = (await p.getAttribute(control("title"), "aria-describedby")) ?? "";
    expect(described.includes("jfo-err-title"), `the title is described by ${described}`);
    expect(await p.evaluate(() => document.activeElement?.getAttribute("data-k") === "title"), "the focus is not on the title");
    const reason = ((await p.textContent("#content .ftr .prev")) ?? "").trim();
    expect(/to save/.test(reason), `the reason beside Save: ${reason}`);
    expect((await p.evaluate(() => location.hash)) === "#/jobs/new", "a refused Save left the form");
    await p.close();
  });

  await step("N6.7", "a job changed elsewhere: the conflict and Reload; Save is off; Reload keeps the typed title", async () => {
    const created = await api("/api/jobs", { title: "QA conflict", runner: "prompt", prompt: "Say hello.", cadence: { kind: "daily" }, notify: "every_run" });
    const id = created.job_id ?? created.id;
    const p = await newPage();
    await open(p, `#/jobs/edit/${encodeURIComponent(id)}`);
    await formDrawn(p);
    await answered(p);
    // The server's own notice write on a new job adds one to its revision, and it may land between the read and the
    // update: a refused update is read and sent again, so the step tests the page, not that race.
    const updated = await waitFor(async () => {
      const before = await api(`/api/view/job-form?job=${encodeURIComponent(id)}`);
      const answer = await api(`/api/jobs/${encodeURIComponent(id)}/update`, { prompt: "Say hello twice.", revision: before.revision });
      return answer.job_id ? answer : undefined;
    }, 5_000, 100);
    expect(updated?.prompt === "Say hello twice.", "the update elsewhere was refused");
    await p.fill(control("title"), "QA conflict typed");
    await p.waitForSelector("#content .jfo [data-k=reload]", { timeout: 10_000 });
    expect((await p.getAttribute("#content .ftr [data-k=save]", "aria-disabled")) === "true", "Save is not off");
    await p.click("#content .jfo [data-k=reload]");
    await waitFor(async () => !(await p.$("#content .jfo [data-k=reload]")), 10_000, 100);
    expect((await p.inputValue(control("title"))) === "QA conflict typed", "Reload lost the typed title");
    expect((await p.inputValue(control("prompt"))) === "Say hello twice.", "Reload did not take the new prompt");
    await answered(p);
    expect((await p.getAttribute("#content .ftr [data-k=save]", "aria-disabled")) !== "true", "Save is still off after Reload");
    await p.close();
  });

  await step("N6.8", "a removed job: rows and the server's reason in place of the fields, Close leaves", async () => {
    const created = await api("/api/jobs", { title: "QA read only", runner: "prompt", prompt: "Say hello.", cadence: { kind: "daily" }, notify: "every_run" });
    const id = created.job_id ?? created.id;
    const removed = await api(`/api/jobs/${encodeURIComponent(id)}/remove`, null);
    const answer = await api(`/api/view/job-form?job=${encodeURIComponent(id)}`);
    expect(Boolean(answer.read_only), `remove: ${JSON.stringify(removed)}; read_only: ${JSON.stringify(answer.read_only)}; title ${answer.title}`);
    const p = await newPage();
    await open(p, `#/jobs/edit/${encodeURIComponent(id)}`);
    await p.waitForSelector("#content .jfo-ro", { timeout: 10_000 });
    expect((await p.$$("#content .jfo input, #content .jfo textarea, #content .jfo select")).length === 0, "a read-only job draws inputs");
    const text = (await p.textContent("#content .jfo")) ?? "";
    expect(Boolean(answer.read_only) && text.includes(answer.read_only.line), "the reason is not drawn");
    for (const r of answer.read_only?.rows ?? []) expect(text.includes(r.label), `row ${r.label} missing`);
    await p.click("#content .ftr [data-k=close]");
    expect(Boolean(await hashStarting(p, "#/jobs/job/")), "Close did not leave the form");
    await p.close();
  });

  await step("N6.9", "leaving a changed form asks Discard: Keep stays, Escape asks, Discard leaves; an unchanged form leaves at once", async () => {
    const p = await newPage();
    await open(p, "#/jobs/new");
    await formDrawn(p);
    await answered(p);
    await p.click("#content .ftr [data-k=cancel]");
    expect((await hashStarting(p, "#/jobs")) === "#/jobs", "an unchanged form did not leave at once");
    await open(p, "#/jobs/new");
    await formDrawn(p);
    await p.fill(control("title"), "QA discard me");
    await p.click("#content .ftr [data-k=cancel]");
    await p.waitForSelector(".scrim", { timeout: 10_000 });
    await p.click(".scrim .btn >> text=Keep editing");
    expect((await p.evaluate(() => location.hash)) === "#/jobs/new", "Keep left the form");
    expect((await p.inputValue(control("title"))) === "QA discard me", "Keep lost the title");
    await p.focus(control("title"));
    await p.keyboard.press("Escape");
    await p.waitForSelector(".scrim", { timeout: 10_000 });
    await p.click(".scrim .btn >> text=Discard");
    expect((await hashStarting(p, "#/jobs")) === "#/jobs", "Discard did not leave");
    await p.close();
  });

  await step("N6.10", "narrow: the top bar shows the form's title and the way back shows; the way back leaves", async () => {
    const p = await newPage();
    await p.setViewportSize({ width: 390, height: 844 });
    await open(p, "#/jobs/new");
    await formDrawn(p);
    const answer = await api("/api/view/job-form");
    expect(((await p.textContent(".ntop .tt")) ?? "") === answer.title, `top bar: ${await p.textContent(".ntop .tt")}`);
    expect(await p.isVisible(".vh .vbk"), "the way back is not visible");
    await p.click(".vh .vbk");
    expect((await hashStarting(p, "#/jobs")) === "#/jobs", "the way back did not leave");
    await p.close();
  });

  await step("N6.11", "every way out of a changed form asks once: a view key, a nav link, browser Back; closing the tab is held only while changed", async () => {
    const p = await newPage();
    // The entry before the form is a view of the same page (the first entry may be the address with the token).
    await open(p, "#/agenda");
    await p.evaluate(() => (location.hash = "#/journal"));
    await p.waitForSelector("#content");
    await p.evaluate(() => (location.hash = "#/jobs/new"));
    await formDrawn(p);
    await answered(p);
    const held = () => p.evaluate(() => { const e = new Event("beforeunload", { cancelable: true }); window.dispatchEvent(e); return e.defaultPrevented; });
    expect(!(await held()), "an unchanged form holds the tab");
    await p.fill(control("title"), "QA every way out");
    expect(await held(), "a changed form does not hold the tab");
    const keepAfter = async (how, label) => {
      const asked = await p.waitForSelector(".scrim", { timeout: 10_000 }).catch(() => null);
      expect(Boolean(asked), `${how}: no question; hash ${await p.evaluate(() => location.hash)}, focus ${await p.evaluate(() => document.activeElement?.tagName)}`);
      expect((await p.$$(".scrim")).length === 1, `${how}: more than one question`);
      await p.click(`.scrim .btn >> text=${label}`);
      await waitFor(async () => !(await p.$(".scrim")), 10_000, 100);
    };
    await p.locator("body").click({ position: { x: 1, y: 1 } });
    await p.keyboard.press("2");
    await keepAfter("view key", "Keep editing");
    expect((await p.evaluate(() => location.hash)) === "#/jobs/new", "the view key left on Keep");
    await p.click('.sb a[href="#/timeline"]');
    await keepAfter("nav link", "Keep editing");
    expect((await p.evaluate(() => location.hash)) === "#/jobs/new", "the nav link left on Keep");
    await p.goBack();
    await keepAfter("browser Back", "Keep editing");
    expect((await p.evaluate(() => location.hash)) === "#/jobs/new", "browser Back left on Keep");
    expect((await p.inputValue(control("title"))) === "QA every way out", "Keep lost the title");
    await p.goBack();
    await keepAfter("browser Back", "Discard");
    expect((await hashStarting(p, "#/journal")) === "#/journal", "Discard after Back did not go back");
    // The address changes before its hashchange mounts the next view: wait for the view itself.
    await p.waitForSelector('[data-view="journal"]', { timeout: 10_000 });
    expect(!(await held()), "the tab is still held after Discard");
    await p.close();
  });

  await step("N6.12", "a job's own unavailable Runs on stays chosen with the server's warning and saves; switching to it is off", async () => {
    const created = await api("/api/jobs", { title: "QA gemini job", runner: "prompt", prompt: "Say hello.", provider: "gemini", cadence: { kind: "daily" }, notify: "every_run" });
    const id = created.job_id ?? created.id;
    expect(Boolean(id), `create: ${JSON.stringify(created)}`);
    const answer = await api(`/api/view/job-form?job=${encodeURIComponent(id)}`);
    const mine = (answer.choices?.runs_on ?? []).find((o) => o.provider === "gemini" && !o.model);
    expect(Boolean(mine?.warning) && !mine.disabled, `gemini choice: ${JSON.stringify(mine)}`);
    const p = await newPage();
    await open(p, `#/jobs/edit/${encodeURIComponent(id)}`);
    await formDrawn(p);
    await answered(p);
    expect((await p.inputValue(control("provider"))).startsWith("gemini|"), "the own choice is not selected");
    expect(((await p.textContent("#jfo-runs-on-warn")) ?? "") === mine.warning, `warning: ${await p.textContent("#jfo-runs-on-warn")}`);
    expect(((await p.getAttribute(control("provider"), "aria-describedby")) ?? "").includes("jfo-runs-on-warn"), "the warning does not describe the select");
    await p.fill(control("title"), "QA gemini job saved");
    await answered(p);
    await p.click("#content .ftr [data-k=save]");
    expect(Boolean(await hashStarting(p, "#/jobs/job/")), "Save on the own unavailable choice did not save");
    const after = await api(`/api/view/job-form?job=${encodeURIComponent(id)}`);
    expect(after.values.title === "QA gemini job saved" && after.values.provider === "gemini", `saved: ${after.values.title} / ${after.values.provider}`);
    const fresh = await api("/api/view/job-form");
    const other = (fresh.choices?.runs_on ?? []).find((o) => o.provider === "gemini");
    expect(Boolean(other?.disabled) && other.option !== other.label, `a new job's gemini choice: ${JSON.stringify(other)}`);
    await p.close();
  });
  await step("N6.13", "the end of a job: a date, then a number of runs, then no end; each Save reaches the API and the reopened form", async () => {
    const created = await api("/api/jobs", { title: "QA job end", runner: "prompt", prompt: "Say hello.", cadence: { kind: "daily" }, notify: "every_run" });
    const id = created.job_id ?? created.id;
    expect(Boolean(id), `create: ${JSON.stringify(created)}`);
    const ends = async () => (await api("/api/jobs")).jobs?.find((j) => j.job_id === id)?.ends;
    // A day this far out never passes and never comes before the first run, so the step does not depend on the clock.
    for (const [label, k, value, want] of [
      ["A date", "until", "2099-12-31", (e) => e?.until === "2099-12-31" && e.runs_left === null],
      ["A number of runs", "count", "5", (e) => e?.runs_left === 5 && e.until === null],
      ["No end", null, null, (e) => e === null],
    ]) {
      const p = await newPage();
      await open(p, `#/jobs/edit/${encodeURIComponent(id)}`);
      await formDrawn(p);
      await press(p, "until-kind", label);
      if (k) await p.fill(control(k), value);
      await answered(p);
      await p.click("#content .ftr [data-k=save]");
      expect(Boolean(await hashStarting(p, "#/jobs/job/")), `${label}: Save did not open the job`);
      const got = await ends();
      expect(want(got), `${label}: ends ${JSON.stringify(got)}`);
      await p.evaluate((x) => (location.hash = `#/jobs/edit/${encodeURIComponent(x)}`), id);
      await formDrawn(p);
      const chosen = await p.textContent(`${control("until-kind")} button[aria-pressed="true"], ${control("until-kind")} button[aria-checked="true"]`);
      expect(chosen?.trim() === label, `${label}: the reopened form shows ${chosen}`);
      if (k) expect((await p.inputValue(control(k))) === value, `${label}: the reopened ${k} is ${await p.inputValue(control(k))}`);
      await p.close();
    }
  });
}
