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
    viewport: "wide",
    chrome: "title bar",
    note: "blur empty fields; change the job through the API",
    ready: false,
  },
  {
    id: "job-read-only",
    surface: "page",
    scenario: "day",
    route: "#/jobs/job/{job-release}",
    viewport: "wide",
    chrome: "title bar",
    note: "an ended job; a removed job; the extension-token view",
    ready: false,
  },
];
