// The job form in a real browser: it opens from New job with its heading
// focused, switching Runs keeps what was typed, the check answers into the
// footer, Save creates the job and opens its pane, and a template and an
// edit fill the same form from the server's values.

export default async function jobForm({ step, newPage, link, base, token, pageErrors, expect, waitFor }) {
  const auth = { authorization: `Bearer ${token}` };
  const api = async (path, body) => {
    const res = await fetch(`${base}${path}`, body === undefined ? { headers: auth } : { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(body) });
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
}
