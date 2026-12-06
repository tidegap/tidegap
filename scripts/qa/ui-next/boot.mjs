// The new page's start: under the switch, a link opens it with no page error
// and the token leaves the address; a page without a token says the link expired.

export default async function boot({ step, newPage, link, base, pageErrors, expect, waitFor }) {
  await step("N1.1", "a link opens the new page: a view draws, the token leaves the address, no page error", async () => {
    const before = pageErrors.length;
    const p = await newPage(`${link}&view=jobs`);
    const state = await waitFor(() => p.evaluate(() => document.getElementById("app")?.dataset.state === "view" && document.getElementById("app").dataset.view), 10_000, 100);
    expect(state === "jobs", `the jobs view did not draw: ${state}`);
    expect(!(await p.evaluate(() => location.href)).includes("token="), "the token stayed in the address");
    expect(pageErrors.length === before, `page errors: ${pageErrors.slice(before).join("; ")}`);
    await p.close();
  });

  await step("N1.2", "without a token the page says the link expired", async () => {
    const p = await newPage(`${base}/#/agenda`);
    const state = await waitFor(() => p.evaluate(() => document.getElementById("app")?.dataset.state), 10_000, 100);
    expect(state === "link-expired", `state ${state}`);
    await p.close();
  });
}
