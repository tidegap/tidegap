// Mockup ids of the job-form group for `pnpm ui:shot` (fields: scripts/ui-states/shot.mjs).
// An entry turns `ready` when its screen is built.
//
// The form is filled the way a person fills it (typing into the server's
// fields, pressing its choices); every value is what the create route takes.

/** The form drawn, with the check's first answer. */
async function formDrawn(page) {
  await page.waitForSelector("#content .jfo .fs h4", { timeout: 15_000 });
  await page.waitForSelector("#content .jfo .ftr .prev:not([aria-busy])", { timeout: 15_000 });
}

/** Presses the choice named `label` of the choice group `key`. */
const press = (page, key, label) => page.click(`#content [data-k="${key}"] button >> text="${label}"`);
/** The check is asked after a pause in typing: wait for its answer. */
const checked = (page) => page.waitForTimeout(1200);
/** The shot server's API, as the person's other window or an agent uses it. */
const api = async ({ base, token }, path, body) => {
  const res = await fetch(`${base}${path}`, { method: body ? "POST" : "GET", headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return res.json();
};

export default [
  {
    id: "job-new-prompt",
    surface: "page",
    scenario: "day",
    route: "#/jobs/new",
    viewport: ["window", "narrow"],
    chrome: "title bar",
    note: "the job form, prompt: fill",
    steps: async ({ page }) => {
      await formDrawn(page);
      await page.fill('#content [data-k="title"]', "Summarize inbox");
      await page.fill('#content [data-k="prompt"]', "Read my unread mail from the last 24 hours. List what needs a reply today first, then the rest by sender, one line each.");
      await page.selectOption('#content [data-k="tools"]', "files");
      await page.fill('#content [data-k="cwd"]', "~/projects/inbox-tools");
      await press(page, "cadence", "Weekdays");
      await checked(page);
      await page.evaluate(() => document.activeElement?.blur());
      // Pressing a choice scrolls it into view: the mockup draws the form from its top.
      await page.evaluate(() => document.querySelector("#content")?.scrollTo(0, 0));
    },
    ready: true,
  },
  {
    id: "job-new-command",
    surface: "page",
    scenario: "day",
    route: "#/jobs/new",
    viewport: ["window", "narrow"],
    chrome: "title bar",
    note: "the job form, Runs: command",
    steps: async ({ page }) => {
      await formDrawn(page);
      await page.fill('#content [data-k="title"]', "Nightly report");
      await press(page, "runner", "A command, then a summary");
      await page.fill('#content [data-k="command"]', "./scripts/nightly-report.sh --since yesterday");
      for (const name of ["RIVER_API_KEY", "MAIL_PASSWORD"]) {
        await page.fill('#content [data-k="secret-new"]', name);
        await page.press('#content [data-k="secret-new"]', "Enter");
      }
      await page.fill('#content [data-k="cwd"]', "~/Documents/reports");
      await page.check('#content [data-k="summarize"]');
      await page.fill('#content [data-k="prompt"]', "In three lines: sign-ups, revenue, anything unusual.");
      await checked(page);
      await page.evaluate(() => document.activeElement?.blur());
      // The mockup draws the "What it does" part: the form scrolled to it.
      await page.evaluate(() => document.querySelector("#content .fs")?.scrollIntoView({ block: "start" }));
    },
    ready: true,
  },
  {
    id: "job-cadences",
    surface: "page",
    scenario: "day",
    route: "#/jobs/new",
    viewport: ["block", "narrow"],
    block: "#shot-stage",
    note: "the job form, each Repeats value: the When part after each, side by side",
    steps: async ({ page, size }) => {
      await formDrawn(page);
      if (size.width < 720) {
        await press(page, "cadence", "Every few hours");
        await page.fill('#content [data-k="every"]', "6");
        await checked(page);
        return;
      }
      await page.evaluate(() => {
        const stage = document.createElement("div");
        stage.id = "shot-stage";
        Object.assign(stage.style, { position: "fixed", inset: "0 auto auto 0", width: "1376px", display: "flex", flexWrap: "wrap", gap: "28px", alignItems: "flex-start", padding: "8px 0 24px", zIndex: "99", background: "var(--bg)" });
        document.body.append(stage);
      });
      // A clone keeps attributes, not what an input holds: the values go in as attributes.
      const clone = (selector) =>
        page.evaluate((sel) => {
          const live = document.querySelector(sel);
          const part = live.cloneNode(true);
          const inputs = [...live.querySelectorAll("input")];
          part.querySelectorAll("input").forEach((el, i) => el.setAttribute("value", inputs[i].value));
          part.removeAttribute("data-k");
          const card = document.createElement("div");
          card.className = "card";
          Object.assign(card.style, { width: "380px", padding: "16px", flex: "none", background: "var(--surface)", border: "1px solid var(--line)", borderRadius: "10px" });
          card.append(part);
          document.getElementById("shot-stage").append(card);
        }, selector);
      const when = "#content .jfo .fs:nth-child(2)";
      for (const [label, fill] of [
        ["Every day", null],
        ["Weekdays", null],
        ["Some days", null],
        ["Every few hours", "6"],
      ]) {
        await press(page, "cadence", label);
        if (fill) await page.fill('#content [data-k="every"]', fill);
        await checked(page);
        await clone(when);
      }
      await clone("#content .jfo .ftr");
    },
    ready: true,
  },
  {
    id: "job-invalid",
    surface: "page",
    scenario: "day",
    route: "#/jobs/new",
    viewport: ["window", "wide"],
    chrome: "title bar",
    note: "three wrong fields after Save; a job changed elsewhere; the Discard question on leaving a changed form (mockup: confirmations)",
    // The mockup's second window is too short for the narrow frame's footer: Discard renders in the first window's size.
    variants: [
      { name: "fields", window: 0 },
      { name: "elsewhere", window: 1 },
      { name: "discard", window: 0 },
    ],
    open: async (hook) => {
      const { page, base, token, ids, variant } = hook;
      const route = variant === "fields" ? "jobs/new" : `jobs/edit/${encodeURIComponent(ids["job-weekly"])}`;
      await page.goto(`${base}/#token=${token}&view=${encodeURIComponent(route)}`, { waitUntil: "load" });
    },
    steps: async (hook) => {
      const { page, ids, variant } = hook;
      await formDrawn(page);
      if (variant === "fields") {
        await page.fill('#content [data-k="prompt"]', "Read my unread mail and list what needs a reply today.");
        await press(page, "cadence", "Some days");
        await page.check('#content [data-k="window-on"]');
        await page.fill('#content [data-k="window-start"]', "22:00");
        await page.fill('#content [data-k="window-end"]', "25:00");
        await checked(page);
        // Save answers a click while it is marked off: that is how the errors show.
        await page.click('#content [data-k="save"]', { force: true });
        await checked(page);
        await page.evaluate(() => document.querySelector("#content")?.scrollTo(0, 0));
        return;
      }
      const id = ids["job-weekly"];
      if (variant === "elsewhere") {
        const answer = await api(hook, `/api/view/job-form?job=${encodeURIComponent(id)}`);
        await api(hook, `/api/jobs/${encodeURIComponent(id)}/update`, { prompt: "Write the weekly report from the merged pull requests and the open issues.", revision: answer.revision });
        await page.fill('#content [data-k="title"]', "Weekly report (team)");
        await checked(page);
        await page.evaluate(() => document.activeElement?.blur());
        await page.evaluate(() => document.querySelector("#content")?.scrollTo(0, 0));
        return;
      }
      await press(page, "cadence", "Weekdays");
      await checked(page);
      await page.click('#content [data-k="cancel"]');
      await page.waitForSelector(".scrim", { timeout: 15_000 });
    },
    ready: true,
  },
  {
    id: "job-read-only",
    surface: "page",
    scenario: "day",
    route: "#/jobs/edit/{job-release}",
    viewport: ["window", "wide"],
    chrome: "title bar",
    note: "an ended job: its rows and the server's reason in place of the fields",
    steps: async ({ page }) => {
      await page.waitForSelector("#content .jfo-ro", { timeout: 15_000 });
    },
    ready: true,
  },
];
