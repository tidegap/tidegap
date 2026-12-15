// The Jobs list and the job pane in a real browser: the server's groups
// drawn, Pause and Resume moving a row once the server answered, Run now's
// toast and its grey state after, the keyboard (j, Enter, Escape), a run
// opened from the pane and Back to it, Remove… asking first, a change from
// elsewhere read once, and the list beside an open pane at five widths.
// The negative paths: an extension token reads jobs only (no New job, no
// Edit, the authoring routes 403), a Run now the server refuses shows its
// sentence, and the Mac app's link to a job opens its pane with Edit.

import { pathToFileURL } from "node:url";

import { CORE } from "../env.mjs";
import { JOB_ROW_FORMS } from "../ui-rows.mjs";

export default async function jobs({ step, newPage, link, base, token, pageErrors, expect, waitFor, seed }) {
  const auth = { authorization: `Bearer ${token}` };
  const api = async (path, body) => {
    const res = await fetch(`${base}${path}`, body === undefined ? { headers: auth } : { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(body) });
    return res.json();
  };
  /** A write that takes no body (pause, resume). */
  const write = async (path) => (await fetch(`${base}${path}`, { method: "POST", headers: auth })).json();
  const drawn = (p) => p.waitForSelector("#content .jr[data-id]", { timeout: 10_000 });
  const paneDrawn = (p) => p.waitForSelector("#pane .pnb h2", { timeout: 10_000 });
  const groupOf = (p, id) => p.evaluate((x) => document.querySelector(`#content .jr[data-id="${x}"]`)?.closest(".jg")?.getAttribute("data-group") ?? null, id);
  const open = async (p) => {
    await p.goto(link);
    await p.waitForSelector("#content");
    await p.evaluate(() => (location.hash = "#/jobs"));
    await drawn(p);
  };

  // Two jobs from the server's own templates: the form's values are what the create route takes.
  // Their windows are set from the clock, so the run states do not depend on the hour of the run:
  // the first job's run starts within 5 minutes (Run now is grey with its reason beside Pause),
  // the second job's run is hours away (Run now is allowed).
  const utc = new Date();
  const hour = (h) => `${String(h % 24).padStart(2, "0")}:00`;
  const soon = utc.getUTCHours() + (utc.getUTCMinutes() >= 55 ? 1 : 0);
  const made = [];
  for (const [template, title, start] of [
    ["inbox-summary", "QA inbox summary", soon],
    ["inbox-summary", "QA weekly notes", soon + 3],
  ]) {
    const form = await api(`/api/view/job-form?template=${template}`);
    const job = await api("/api/jobs", { ...form.values, title, cadence: { kind: "daily" }, window: { start: hour(start), end: hour(start + 1) }, time_zone: "UTC" });
    made.push(job.job_id ?? job.id);
  }
  const [first, second] = made;
  const rowOf = async (id) => (await api("/api/view/jobs")).groups.flatMap((g) => g.rows).find((r) => r.job_id === id);

  await step("N5.1", "the Jobs list draws the server's groups and its line under the title, with no page error", async () => {
    const before = pageErrors.length;
    const p = await newPage();
    await open(p);
    const answer = await api("/api/view/jobs");
    const groups = await p.$$eval("#content .jg", (els) => els.map((e) => e.getAttribute("data-group")));
    expect(JSON.stringify(groups) === JSON.stringify(answer.groups.map((g) => g.id)), `groups ${groups}`);
    expect((await p.textContent(".vh .sub")) === answer.sub, "the line under the title is not the server's");
    expect(pageErrors.length === before, `page errors: ${pageErrors.slice(before).join("; ")}`);
    await p.close();
  });

  await step("N5.2", "Pause moves the row to its group once the server answered, also beside a grey Run now and its reason; Resume moves it back", async () => {
    const p = await newPage();
    await open(p);
    expect((await rowOf(first)).action_states.run_now.allowed === false, "the first job's Run now is not grey: its run is not within 5 minutes");
    const was = await groupOf(p, first);
    await p.click(`#content .jr[data-id="${first}"] .jpl .btn >> text=Pause`);
    const now = await waitFor(async () => ((await groupOf(p, first)) !== was ? groupOf(p, first) : null), 10_000, 100);
    expect(now === "paused_and_ended" || now === "paused", `paused row in ${now}`);
    await p.click(`#content .jr[data-id="${first}"] .jpl .btn >> text=Resume`);
    const back = await waitFor(async () => ((await groupOf(p, first)) === was ? was : null), 10_000, 100);
    expect(back === was, `resumed row in ${await groupOf(p, first)}`);
    await p.close();
  });

  await step("N5.3", "Run now shows the server's toast; then Run now is grey with the server's reason under it", async () => {
    const p = await newPage();
    await open(p);
    const row = await rowOf(second);
    expect(row.action_states.run_now.allowed === true, `Run now is grey: ${row.action_states.run_now.reason}`);
    await p.click(`#content .jr[data-id="${second}"] .jpl .btn >> text=Run now`);
    const toast = await waitFor(() => p.evaluate(() => document.querySelector(".toasts .toast")?.textContent), 10_000, 100);
    expect(toast?.startsWith(row.run_now_toast.text), `toast ${toast}`);
    // With the service off (this QA home) the toast carries the status's fix as its action.
    const action = await p.evaluate(() => document.querySelector(".toasts .toast button")?.textContent ?? null);
    if (row.run_now_toast.fix) expect(action === row.run_now_toast.fix.label, `action ${action}`);
    const why = await waitFor(() => p.evaluate((x) => document.querySelector(`#content .jr[data-id="${x}"] .jpl .why`)?.textContent ?? null, second), 10_000, 100);
    const after = await rowOf(second);
    expect(why === after.action_states.run_now.reason, `reason ${why}`);
    await p.close();
  });

  await step("N5.4", "j selects a row, Enter opens its pane with the heading focused, Escape closes it and focus comes back to the row", async () => {
    const p = await newPage();
    await open(p);
    await p.keyboard.press("j");
    const id = await p.evaluate(() => document.activeElement?.getAttribute("data-id"));
    expect(Boolean(id), "j selected no row");
    await p.keyboard.press("Enter");
    await waitFor(() => p.evaluate(() => location.hash.includes("/job/")), 5_000, 50);
    await waitFor(() => p.evaluate(() => document.activeElement?.matches("#pane .pnb h2")), 5_000, 50);
    await p.keyboard.press("Escape");
    await waitFor(() => p.evaluate(() => !location.hash.includes("/job/")), 5_000, 50);
    const back = await waitFor(() => p.evaluate(() => document.activeElement?.getAttribute("data-id")), 5_000, 50);
    expect(back === id, `focus came back to ${back}`);
    await p.close();
  });

  await step("N5.5", "a run in the job pane opens the task pane; its Close returns to the job pane", async () => {
    const p = await newPage();
    await open(p);
    await p.evaluate((x) => (location.hash = `#/jobs/job/${x}`), second);
    await paneDrawn(p);
    await p.waitForSelector("#pane .jrr");
    await p.click("#pane .jrr");
    await waitFor(() => p.evaluate(() => location.hash.includes("/task/")), 5_000, 50);
    await paneDrawn(p);
    await p.click("#pane .pcl");
    const hash = await waitFor(() => p.evaluate(() => (location.hash.includes("/job/") ? location.hash : null)), 5_000, 50);
    expect(hash?.endsWith(`/job/${second}`), `back to ${hash}`);
    await p.close();
  });

  await step("N5.6", "the list beside an open job pane: the full table from a 640 px list column (1,440 and wider), one line under it, titles readable, no overlap, no sideways scroll", async () => {
    const bad = [];
    for (const width of [900, 1100, 1280, 1440, 1920]) {
      const p = await newPage();
      await p.setViewportSize({ width, height: 900 });
      await open(p);
      await p.evaluate((x) => (location.hash = `#/jobs/job/${x}`), first);
      await paneDrawn(p);
      const found = await p.evaluate((form) => {
        const out = [];
        const shown = (el) => Boolean(el) && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden";
        const meet = (a, b) => a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5;
        const line = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--row-h")) + 1;
        for (const row of document.querySelectorAll("#content .jr[data-id]")) {
          if (!shown(row)) continue;
          const name = row.getAttribute("data-id");
          const r = row.getBoundingClientRect();
          if (form === "one" && r.height > line) out.push(`${name}: ${Math.round(r.height)} px high, one line expected`);
          if (form === "full" && ![...row.querySelectorAll(".jac, .t2")].some(shown)) out.push(`${name}: its acts and second line hidden, the full row expected`);
          const tt = row.querySelector(".tt");
          const t = tt.getBoundingClientRect();
          if (t.width < 96) out.push(`${name}: title box ${Math.round(t.width)} px`);
          const cells = [...row.children].filter((c) => c !== tt.parentElement && shown(c) && c.textContent);
          for (const c of cells) if (meet(c.getBoundingClientRect(), t)) out.push(`${name}: a cell over the title`);
        }
        const main = document.querySelector(".main");
        if (main.scrollWidth > main.clientWidth + 1) out.push(`sideways scroll ${main.scrollWidth} > ${main.clientWidth}`);
        return out;
      }, JOB_ROW_FORMS[width]);
      for (const f of found) bad.push(`${width}: ${f}`);
      await p.close();
    }
    expect(bad.length === 0, bad.join("; "));
  });

  await step("N5.7", "a change from elsewhere (Pause through the API) reads the list once per event (the server sends the write's event, then its poll may report it once more); the row moves", async () => {
    const p = await newPage();
    await open(p);
    // Settle: the page's own reads are done before counting.
    await p.waitForTimeout(5_000);
    let reads = 0;
    p.on("request", (r) => {
      if (new URL(r.url()).pathname === "/api/view/jobs") reads++;
    });
    await write(`/api/jobs/${encodeURIComponent(second)}/pause`);
    const moved = await waitFor(async () => ((await groupOf(p, second))?.startsWith("paused") ? true : null), 10_000, 100);
    await p.waitForTimeout(5_000);
    expect(reads >= 1 && reads <= 2 && moved, `${reads} reads of the list; the row is in ${await groupOf(p, second)}`);
    await write(`/api/jobs/${encodeURIComponent(second)}/resume`);
    await p.close();
  });

  await step("N5.8", "Remove… asks in the server's words; Keep removes nothing; Remove job removes the row", async () => {
    const p = await newPage();
    await open(p);
    await p.evaluate((x) => (location.hash = `#/jobs/job/${x}`), first);
    await paneDrawn(p);
    const ask = (await api(`/api/view/job/${encodeURIComponent(first)}`)).action_states.remove.confirm;
    await p.click("#pane .jpa .more");
    await p.click(".pop .mi >> text=Remove…");
    await p.waitForSelector(".scrim .dlg");
    expect((await p.textContent(".scrim .dlg h3")) === ask.title, "the question is not the server's");
    await p.click(".scrim .dlg .btn >> text=Keep");
    await p.waitForSelector(".scrim", { state: "detached" });
    expect(Boolean(await p.$(`#content .jr[data-id="${first}"]`)), "Keep removed the row");
    await p.click("#pane .jpa .more");
    await p.click(".pop .mi >> text=Remove…");
    await p.click(`.scrim .dlg .btn >> text=${ask.go}`);
    await waitFor(() => p.evaluate((x) => !document.querySelector(`#content .jr[data-id="${x}"]`) && !location.hash.includes("/job/"), first), 10_000, 100);
    const toast = await p.evaluate(() => [...document.querySelectorAll(".toasts .toast")].map((t) => t.textContent).join(" | "));
    expect(toast.length > 0, "the pane closed without the server's sentence");
    await p.close();
  });

  /** A new caller of `kind`; its id and token. */
  const addClient = async (kind) => {
    const res = await fetch(`${base}/api/clients`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ name: `qa ${kind}`, kind }) });
    expect(res.status === 201, `client add ${res.status}`);
    const { client, token: t } = await res.json();
    return { id: client.id, token: t };
  };
  const revoke = (id) => fetch(`${base}/api/clients/${encodeURIComponent(id)}/revoke`, { method: "POST", headers: auth });

  await step("N5.9", "an extension token reads jobs only: its job actions have no Edit or Remove, no New job, and create, preview and secrets answer 403", async () => {
    const ext = await addClient("extension");
    try {
      const as = (path, init = {}) => fetch(`${base}${path}`, { ...init, headers: { authorization: `Bearer ${ext.token}`, ...(init.body ? { "content-type": "application/json" } : {}) } });
      const listed = await (await as("/api/jobs")).json();
      const job = (listed.jobs ?? []).find((j) => j.job_id === second);
      expect(job && job.actions.edit === false && job.actions.remove === false && job.actions.pause === true, `actions ${JSON.stringify(job?.actions)}`);
      const create = await as("/api/jobs", { method: "POST", body: JSON.stringify({ title: "x", cadence: { kind: "daily" }, runner: "prompt", prompt: "x" }) });
      expect(create.status === 403, `create ${create.status}`);
      expect((await as("/api/jobs/preview", { method: "POST", body: JSON.stringify({ cadence: { kind: "daily" } }) })).status === 403, "preview is not 403");
      expect((await as("/api/jobs/secrets")).status === 403, "secrets is not 403");
      const view = await as("/api/view/jobs?tz=UTC");
      if (view.status === 200) {
        const answer = await view.json();
        expect(answer.new_job === null, `New job for an extension: ${JSON.stringify(answer.new_job)}`);
        expect(!answer.groups.flatMap((g) => g.rows).some((r) => r.action_states?.edit), "a row offers Edit to an extension");
      } else expect(view.status === 403, `the jobs view for an extension: ${view.status}`);
      expect(!(await api("/api/jobs")).jobs.some((j) => j.title === "x"), "an extension created a job");
    } finally {
      await revoke(ext.id);
    }
  });

  /** Changes a job's run on this flow's ledger, as a tick would (through the core's store, in the QA home). */
  const onLedger = async (taskId, fn) => {
    const core = await import(pathToFileURL(CORE).href);
    const store = new core.TaskStore({ dbPath: seed });
    try {
      fn(store, store.get(taskId));
    } finally {
      store.close();
    }
  };

  await step("N5.10", "a Run now the server refuses (the run started meanwhile): the toast is the server's sentence; with the change stream back the row has no Run now", async () => {
    const form = await api("/api/view/job-form?template=inbox-summary");
    const start = utc.getUTCHours() + 4;
    const made = await api("/api/jobs", { ...form.values, title: "QA refused run", cadence: { kind: "daily" }, window: { start: hour(start), end: hour(start + 1) }, time_zone: "UTC" });
    const id = made.job_id ?? made.id;
    const taskId = (await api("/api/jobs")).jobs.find((j) => j.job_id === id)?.next_run?.task_id;
    expect(Boolean(taskId), "the new job has no planned run");
    const p = await newPage();
    // Hold the change stream: the row keeps its Run now after the run starts on the ledger.
    await p.route("**/api/events*", () => {});
    try {
      await open(p);
      const btn = `#content .jr[data-id="${id}"] .jpl .btn >> text=Run now`;
      await p.waitForSelector(btn, { timeout: 10_000 });
      await onLedger(taskId, (store, row) => {
        store.upsert({ ...row, status: "running" });
        store.recordEvent(taskId, { kind: "dispatched", actor: "tick" });
      });
      const answer = p.waitForResponse((r) => r.url().includes(`/api/jobs/${id}/`) && r.request().method() === "POST");
      await p.click(btn);
      const res = await answer;
      const body = await res.json().catch(() => ({}));
      expect(res.status() >= 400 && Boolean(body.error), `Run now answered ${res.status()} ${JSON.stringify(body)}`);
      const toast = await waitFor(() => p.evaluate(() => document.querySelector(".toasts .toast")?.textContent ?? null), 10_000, 100);
      expect(Boolean(toast?.includes(body.error)), `toast ${toast} lacks the server's ${body.error}`);
      // A refused act changes nothing and reads nothing again; the change stream brings the running run. Let it through.
      await p.unroute("**/api/events*");
      await open(p);
      const gone = await waitFor(() => p.evaluate((x) => ![...document.querySelectorAll(`#content .jr[data-id="${x}"] .jpl .btn`)].some((b) => b.textContent.trim() === "Run now" && b.getAttribute("aria-disabled") !== "true"), id), 10_000, 100);
      expect(gone === true, "an allowed Run now still shows on a running job");
    } finally {
      await p.close();
      // Put the run back so Remove can cancel it (a running run is left to its tick).
      await onLedger(taskId, (store, row) => row?.status === "running" && store.upsert({ ...row, status: "scheduled" }));
      await fetch(`${base}/api/jobs/${encodeURIComponent(id)}/remove`, { method: "POST", headers: auth });
    }
  });

  await step("N5.11", "the Mac app's link #token=<macos>&view=jobs/<id> opens the job's pane; Edit is one click away and opens the form, editable", async () => {
    const mac = await addClient("macos");
    try {
      const p = await newPage(`${base}/#token=${mac.token}&view=jobs/${second}`);
      await paneDrawn(p);
      const hash = await p.evaluate(() => location.hash);
      expect(hash.endsWith(`/job/${second}`), `address: ${hash}`);
      await p.click("#pane .btn >> text=Edit");
      await p.waitForSelector("#content .jfo .fs h4", { timeout: 10_000 });
      const title = p.locator('#content [data-k="title"]');
      expect((await title.inputValue()) === "QA weekly notes", `title: ${await title.inputValue()}`);
      expect(await title.isEditable(), "the Mac app got a read-only form");
      await p.close();
    } finally {
      await revoke(mac.id);
    }
  });
  await step("N5.12", "a job's run in the Agenda: its row says Job run; its pane's Open job opens the job's pane", async () => {
    const form = await api("/api/view/job-form?template=inbox-summary");
    const later = utc.getUTCHours() + 2;
    const job = await api("/api/jobs", { ...form.values, title: "QA agenda job", cadence: { kind: "daily" }, window: { start: hour(later), end: hour(later + 1) }, time_zone: "UTC" });
    const id = job.job_id ?? job.id;
    const run = await waitFor(async () => (await api("/api/jobs")).jobs?.find((j) => j.job_id === id)?.next_run?.task_id, 10_000, 200);
    expect(Boolean(run), `the job has no next run: ${JSON.stringify(job.next_run ?? null)}`);
    const p = await newPage();
    await p.goto(link);
    await p.waitForSelector("#content");
    const row = p.locator(`#content .row[data-id="${run}"]`);
    await row.waitFor({ timeout: 10_000 });
    expect(((await row.textContent()) ?? "").includes("Job run"), `the run's row: ${await row.textContent()}`);
    await row.locator(".tt").click();
    const openJob = p.locator('#pane [data-section="from"] button', { hasText: "Open job" });
    await openJob.waitFor({ timeout: 10_000 });
    await openJob.click();
    const want = `#/jobs/job/${encodeURIComponent(id)}`;
    expect(Boolean(await waitFor(async () => (await p.evaluate(() => location.hash)) === want, 10_000, 100)), `Open job went to ${await p.evaluate(() => location.hash)}`);
    await paneDrawn(p);
    await p.close();
  });
}
