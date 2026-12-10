process.env.TZ = "UTC";
// popup.js against the fake tidegap ui, with a minimal DOM (no jsdom in the
// workspace): covers act() and the job wiring that model.js tests cannot.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { installFakeDom } from "./fake-dom.js";
import { job, startFakeServer, task } from "./fake-server.js";

const els = installFakeDom(new URL("../src/popup/popup.html", import.meta.url));

const tick = () => new Promise((ok) => setTimeout(ok, 25));
const settle = async () => {
  for (let i = 0; i < 20; i++) await tick();
};
const jobRow = (id) => els["job-rows"].find((e) => e.attrs["data-job"] === id)[0];
const btn = (row, action) => row.find((e) => e.tag === "button" && e.attrs["data-action"] === action)[0];

describe("popup.js job wiring", () => {
  let fake;
  const tabs = [];
  before(async () => {
    // One queued job run and no other task: the badge counts 1, the list shows 0 rows.
    fake = await startFakeServer({ tasks: [task("job-a~2", { job_id: "job-a" })], jobs: [job("job-a"), job("job-b")] });
    globalThis.chrome = {
      storage: { local: { get: async () => fake.settings, set: async () => {} } },
      runtime: { sendMessage: async () => ({}), openOptionsPage() {} },
      tabs: { create: (o) => tabs.push(o.url) },
    };
    await import("../src/popup/popup.js");
    await settle();
  });
  after(() => fake.close());
  const posts = () => fake.state.requests.filter((r) => r.method === "POST").map((r) => r.path);

  it("shows the job rows", () => {
    assert.equal(els.jobs.hidden, false);
    assert.ok(jobRow("job-a") && jobRow("job-b"));
  });

  it("a queued job run alone shows the no-other-tasks text, not the empty-queue text", () => {
    assert.equal(els.rows.children.length, 0);
    assert.equal(els.empty.hidden, false);
    assert.equal(els.empty.textContent, "Nothing else waiting.");
  });

  it("Pause acts at once, with no confirm, and the row flips to Resume", async () => {
    btn(jobRow("job-a"), "pause").click();
    await settle();
    assert.deepEqual(posts(), ["/api/jobs/job-a/pause"]);
    assert.equal(els["jobs-msg"].text, "Paused.");
    assert.ok(btn(jobRow("job-a"), "resume"));
    assert.equal(jobRow("job-a").find((e) => e.attrs["data-confirm"]).length, 0);
  });

  it("a double press sends one request", async () => {
    const before = posts().length;
    btn(jobRow("job-a"), "resume").click();
    btn(jobRow("job-a"), "resume").click();
    await settle();
    assert.deepEqual(posts().slice(before), ["/api/jobs/job-a/resume"]);
    btn(jobRow("job-a"), "pause").click();
    await settle();
    assert.deepEqual(posts().slice(before), ["/api/jobs/job-a/resume", "/api/jobs/job-a/pause"]);
  });

  it("Run now opens the confirm first, then posts with no body", async () => {
    const before = posts().length;
    btn(jobRow("job-b"), "runJobNow").click();
    await settle();
    assert.equal(posts().length, before);
    const yes = jobRow("job-b").find((e) => e.attrs["data-confirm"] === "runJobNow")[0].find((e) => String(e.attrs.class).split(" ").includes("yes"))[0];
    yes.click();
    await settle();
    assert.equal(posts().at(-1), "/api/jobs/job-b/run-now");
    assert.equal(fake.state.requests.filter((r) => r.path === "/api/jobs/job-b/run-now").at(-1).body, "");
    assert.equal(els["jobs-msg"].text, "Runs within 5 minutes.");
  });

  it("a 409 shows the server's sentence and refreshes the stale row", async () => {
    // Another client pauses job-b behind the popup's back.
    fake.state.jobs.get("job-b").status = "paused"; // the popup still offers Pause on job-b
    fake.state.jobs.get("job-b").actions = { edit: false, pause: false, resume: true, run_now: false, remove: false };
    btn(jobRow("job-b"), "pause").click();
    await settle();
    assert.equal(els["jobs-msg"].text, "job is already paused");
    assert.ok(btn(jobRow("job-b"), "resume"), "row was not refreshed");
    assert.equal(btn(jobRow("job-b"), "pause"), undefined);
  });

  it("an offline error shows its message and does not refresh", async () => {
    const gets = () => fake.state.requests.filter((r) => r.method === "GET").length;
    await fake.close();
    const n = gets();
    btn(jobRow("job-a"), "resume").click();
    await settle();
    assert.match(els["jobs-msg"].text, /not running/);
    assert.equal(gets(), n);
    fake.close = async () => {};
  });

  it("Open Tidegap opens the page with the token in the fragment", () => {
    els.open.click();
    assert.match(tabs.at(-1), /^http:\/\/127\.0\.0\.1:\d+\/#token=tgc_fake$/);
  });
});
