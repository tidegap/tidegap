process.env.TZ = "UTC";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { NO_TOKEN_MESSAGE, OFFLINE_MESSAGE, UNPAIRED_MESSAGE, api } from "../src/lib/api.js";
import { CONFIRM, LABELS, jobRunQuestion, OWN, TASK_LIMIT, emptyText, doneLine, headerLine, jobSection, limitsLine, readinessLine, rowsFrom, statusFor } from "../src/popup/model.js";
import { job, laterOptions, startFakeServer, task } from "./fake-server.js";

const NOW = Date.parse("2026-10-17T09:00:00.000Z");
const html = readFileSync(new URL("../src/popup/popup.html", import.meta.url), "utf8");
/** The 0.32 fields of a button; the new look adds reason, question and undo. */
const pick = (buttons) => buttons.map(({ action, label, disabled }) => ({ action, label, disabled }));
const NOT_READY = { ready: false, line: "Tasks will not run: no tick daemon. Run `tidegap install`.", problems: [{ code: "no_daemon" }] };

describe("popup model", () => {
  it("cuts to 20 rows after the job runs are filtered out, keeping the server's first 20", () => {
    const jobRuns = Array.from({ length: 5 }, (_, i) => ({ task_id: `j${i}`, job_id: "job-a", status: "queued", scheduled_for: "2026-10-17T10:00:00.000Z" }));
    const own = Array.from({ length: 30 }, (_, i) => ({ task_id: `t${i}`, status: "queued", scheduled_for: "2026-10-17T11:00:00.000Z" }));
    const ids = rowsFrom({ tasks: [...jobRuns, ...own] }, NOW).map((r) => r.id);
    assert.equal(TASK_LIMIT, 20);
    assert.equal(ids.length, 20);
    assert.deepEqual(ids, own.slice(0, 20).map((t) => t.task_id));
  });

  it("a list with the server's row words is drawn in the server's order; 0.32's list is sorted before the first 20 are kept", () => {
    const server = [
      { task_id: "late", status: "scheduled", scheduled_for: "2026-10-18T14:00:00.000Z", when_short: "Sun 14:00" },
      { task_id: "soon", status: "queued", scheduled_for: "2026-10-17T11:00:00.000Z", when_short: "11:00" },
    ];
    assert.deepEqual(rowsFrom({ tasks: server }, NOW).map((r) => r.id), ["late", "soon"]);
    const old = Array.from({ length: 25 }, (_, i) => ({ task_id: `t${i}`, status: "queued", scheduled_for: new Date(Date.UTC(2026, 9, 18, 0, 25 - i)).toISOString() }));
    assert.equal(rowsFrom({ tasks: old }, NOW)[0].id, "t24");
  });

  it("maps a list answer to rows in scheduled_for order, titles as text", () => {
    const body = {
      tasks: [
        { task_id: "c", display_title: "Later", status: "scheduled", scheduled_for: "2026-10-18T14:00:00.000Z" },
        { task_id: "a", display_title: "<i>Soon</i>", status: "queued", scheduled_for: "2026-10-17T11:00:00.000Z" },
        { task_id: "b", display_title: "Busy", status: "running", scheduled_for: null },
      ],
    };
    assert.deepEqual(
      rowsFrom(body, NOW).map(({ id, title, status, when }) => ({ id, title, status, when })),
      [
        { id: "a", title: "<i>Soon</i>", status: "queued", when: "11:00" },
        { id: "c", title: "Later", status: "scheduled", when: "Sun 14:00" },
        { id: "b", title: "Busy", status: "running", when: "Running" },
      ],
    );
  });

  it("a row with actions.runNow false renders Run now disabled", () => {
    const [row] = rowsFrom({ tasks: [task("t", { actions: { cancel: true, runNow: false, later: true } })] }, NOW);
    assert.deepEqual(pick(row.actions), [
      { action: "later", label: "Later", disabled: false },
      { action: "cancel", label: "Cancel", disabled: false },
      { action: "runNow", label: "Run now", disabled: true },
    ]);
  });

  it("Later lists the presets with their local times; an unavailable one carries its reason", () => {
    const [row] = rowsFrom({ tasks: [task("t")] }, NOW);
    assert.deepEqual(row.later, [
      { preset: "1h", label: "One hour later", when: "15:00", available: true, reason: "" },
      { preset: "tonight", label: "Tonight", when: "22:00", available: true, reason: "" },
      { preset: "tomorrow_morning", label: "Tomorrow morning", when: "Sun 09:00", available: true, reason: "" },
      { preset: "after_limit_reset", label: "After limit reset", when: "", available: false, reason: "needs the reset time" },
    ]);
  });

  it("a 0.19.0 item without later_options gets no Later button", () => {
    const [row] = rowsFrom({ tasks: [{ ...task("t"), later_options: undefined }] }, NOW);
    assert.equal(row.later, null);
    assert.deepEqual(row.actions.map((b) => b.action), ["cancel", "runNow"]);
  });

  it("Cancel and Run now ask for confirmation", () => {
    assert.equal(CONFIRM.cancel.title, "Cancel this task?");
    assert.equal(CONFIRM.runNow.title, "Run this task within 5 minutes?");
    assert.equal(CONFIRM.later, undefined);
  });

  it("each action reports one line", () => {
    assert.equal(doneLine("later", { scheduled_for: "2026-10-17T22:00:00.000Z" }, NOW), "Moved to 22:00.");
    assert.equal(doneLine("cancel", {}, NOW), "Cancelled.");
    assert.equal(doneLine("runNow", {}, NOW), "Runs within 5 minutes.");
  });

  it("Run now on a run that waits for another run of its job says so, with the server's run id", () => {
    assert.equal(doneLine("runNow", { task_id: "job-a~5", status: "scheduled", waits_for: "job-a~4x" }, NOW), "Waits for another run of its job (job-a~4x) and runs after that run ends.");
  });

  it("Run now while no run slot is free says what the task waits for, in the server's words", () => {
    const waits = "waits for a run slot: 1 of 1 in use";
    assert.equal(doneLine("runNow", { task_id: "t", status: "scheduled", waits }, NOW), "Waits for a run slot: 1 of 1 in use.");
    assert.equal(doneLine("runJobNow", { job_id: "job-a", next_run: { task_id: "job-a~2", waits } }, NOW), "Waits for a run slot: 1 of 1 in use.");
  });

  it("readiness not ready gives the line; ready or absent gives nothing", () => {
    assert.equal(readinessLine({ readiness: NOT_READY }), NOT_READY.line);
    assert.equal(readinessLine({ readiness: { ready: true, line: null, problems: [] } }), null);
    assert.equal(readinessLine({}), null);
  });

  it("the popup has no quick add, a readiness line and the empty text", () => {
    assert.doesNotMatch(html, /<form|<textarea|id="(add|prompt|preset|add-btn|add-msg)"|Queue a task/);
    assert.match(html, /id="readiness"[^>]*hidden/);
    assert.match(html, /id="limits"[^>]*hidden/);
    assert.match(html, /<p id="empty"[^>]*hidden/);
    assert.equal(OWN.empty, "Nothing waiting. Ask your agent to queue a task.");
    assert.equal(typeof api.addTask, "undefined");
  });

  it("the empty text says no other tasks when the badge counts hidden job runs", () => {
    assert.equal(OWN.otherEmpty, "Nothing else waiting.");
    assert.equal(emptyText(1, 0), OWN.otherEmpty);
    assert.equal(emptyText(0, 0), OWN.empty);
    assert.equal(emptyText(3, 3), OWN.empty);
    assert.equal(emptyText(undefined, 0), OWN.empty);
  });

  it("a 400 shows the server's message", () => {
    assert.deepEqual(statusFor({ state: "error", status: 400, message: "deadline must be in the future" }), { kind: "error", title: "deadline must be in the future", hint: "", button: "retry" });
  });

  it("each status maps to its message", () => {
    const refused = statusFor({ state: "unpaired", message: UNPAIRED_MESSAGE });
    assert.deepEqual([refused.kind, refused.title, refused.button], ["refused", UNPAIRED_MESSAGE, "options"]);
    assert.match(refused.hint, /revoked, or Tidegap is older than 0\.19/);
    assert.equal(statusFor({ state: "unpaired", message: NO_TOKEN_MESSAGE }).kind, "unpaired");
    const off = statusFor({ state: "offline", message: OFFLINE_MESSAGE });
    assert.deepEqual([off.kind, off.title, off.button, off.command], ["offline", OFFLINE_MESSAGE, "retry", "tidegap ui"]);
  });

  it("the header line shows the clean window", () => {
    assert.equal(headerLine({ region: "FR", clean_window: { start: "2026-10-17T14:00:00.000Z", end: "2026-10-17T17:00:00.000Z", now: false, fallback: false } }), "clean 14:00-17:00 FR");
    assert.equal(headerLine({ clean_window: null, forecast_ok: false }), "Forecast unavailable");
  });
});

describe("popup model against a fake tidegap ui", () => {
  let fake;
  before(async () => {
    fake = await startFakeServer({ tasks: [task("t1"), task("t2", { later_options: laterOptions(false) })], readiness: NOT_READY });
  });
  after(() => fake.close());

  it("a summary without limits gives no limit line", async () => {
    const r = await api.summary(fake.settings);
    assert.equal(r.body.limits, undefined);
    assert.equal(limitsLine(r.body), null);
  });

  it("the summary's readiness becomes the popup line", async () => {
    const r = await api.summary(fake.settings);
    assert.equal(readinessLine(r.body), NOT_READY.line);
  });

  it("Later on an available preset moves the row; the list shows the new time", async () => {
    const r = await api.postpone(fake.settings, "t1", { preset: "1h" });
    assert.equal(doneLine("later", r.body, NOW), "Moved to 15:00.");
    const rows = rowsFrom((await api.activeTasks(fake.settings)).body, NOW);
    assert.equal(rows.find((x) => x.id === "t1").when, "15:00");
  });

  it("an empty task list renders the empty text (no rows)", async () => {
    const empty = await startFakeServer({ tasks: [] });
    try {
      assert.deepEqual(rowsFrom((await api.activeTasks(empty.settings)).body, NOW), []);
    } finally {
      await empty.close();
    }
  });
});

describe("popup against a server with limit state", () => {
  const LIMITS = { line: "Claude 5h: 72%, resets 16:30", status: "ok", window: "five_hour", pct: 72, resets_at: "2026-10-17T16:30:00.000Z" };
  const resetOptions = () =>
    laterOptions().map((o) =>
      o.preset === "after_limit_reset" ? { preset: o.preset, label: o.label, not_before: "2026-10-17T16:35:00.000Z", available: true } : o,
    );
  let fake;
  before(async () => {
    fake = await startFakeServer({ tasks: [task("t1", { later_options: resetOptions() })], limits: LIMITS });
  });
  after(() => fake.close());

  it("the summary's limit line becomes the popup line", async () => {
    const r = await api.summary(fake.settings);
    assert.equal(limitsLine(r.body), "Claude 5h: 72%, resets 16:30");
  });

  it("After limit reset is enabled with its time when the server marks it available, and moves the row", async () => {
    const list = await api.activeTasks(fake.settings);
    const reset = rowsFrom(list.body, NOW)[0].later.find((o) => o.preset === "after_limit_reset");
    assert.deepEqual(reset, { preset: "after_limit_reset", label: "After limit reset", when: "16:35", available: true, reason: "" });
    const r = await api.postpone(fake.settings, "t1", { preset: "after_limit_reset" });
    assert.equal(r.state, "ok");
  });
});

describe("popup jobs section", () => {
  const PAUSED = { edit: true, pause: false, resume: true, run_now: false, remove: true };
  const ok = (jobs) => ({ state: "ok", status: 200, body: { jobs } });
  const COUNTS = { jobs: { active: 1, paused: 1 } };

  it("builds one row per job: title, next and last line, buttons per actions", () => {
    const section = jobSection(COUNTS, ok([job("job-a", { title: "Mail triage" }), job("job-b", { title: "Weekly audit", status: "paused", pause_reason: "auto: exit 1", consecutive_failures: 3, next_run: null, actions: PAUSED })]), LABELS, NOW);
    assert.deepEqual(
      section.rows.map(({ id, title, line }) => ({ id, title, line })),
      [
        { id: "job-a", title: "Mail triage", line: "next Sun 02:00 · last ok 03:12" },
        { id: "job-b", title: "Weekly audit", line: "paused after 3 failures" },
      ],
    );
    assert.deepEqual(pick(section.rows[0].actions), [
      { action: "runJobNow", label: "Run now", disabled: false },
      { action: "pause", label: "Pause", disabled: false },
    ]);
    assert.deepEqual(pick(section.rows[1].actions), [{ action: "resume", label: "Resume", disabled: false }]);
  });

  it("never offers Edit or Remove, even when the server allows them", () => {
    const [row] = jobSection(COUNTS, ok([job("j", { actions: { edit: true, pause: true, resume: false, run_now: true, remove: true } })]), LABELS, NOW).rows;
    assert.deepEqual(row.actions.map((b) => b.label), ["Run now", "Pause"]);
  });

  it("a running job keeps Run now, disabled; a manual pause says paused; no run yet says so", () => {
    const running = job("r", { next_run: { status: "running" }, last_run: null, actions: { pause: true, resume: false, run_now: false } });
    const manual = job("m", { status: "paused", pause_reason: "manual", next_run: null, actions: PAUSED });
    const [r, m] = jobSection(COUNTS, ok([running, manual]), LABELS, NOW).rows;
    assert.equal(r.line, "running · no run yet");
    assert.deepEqual(pick(r.actions)[0], { action: "runJobNow", label: "Run now", disabled: true });
    assert.equal(m.line, "paused");
  });

  it("is hidden for an older server (no jobs counts, or 404) and when there are no jobs", () => {
    assert.equal(jobSection({}, ok([job("j")]), LABELS, NOW), null);
    assert.equal(jobSection(COUNTS, { state: "error", status: 404, message: "tidegap ui answered 404." }, LABELS, NOW), null);
    assert.equal(jobSection({ jobs: { active: 0, paused: 0 } }, ok([]), LABELS, NOW), null);
  });

  it("another failure keeps the section with the message", () => {
    assert.deepEqual(jobSection(COUNTS, { state: "error", status: 500, message: "Tidegap answered 500." }, LABELS, NOW), { rows: [], message: "Tidegap answered 500." });
  });

  it("job runs are left out of the queue rows", () => {
    const rows = rowsFrom({ tasks: [task("t1"), task("job-a~2", { job_id: "job-a", job_title: "Mail triage" })] }, NOW);
    assert.deepEqual(rows.map((r) => r.id), ["t1"]);
  });

  it("Run now asks first; Pause and Resume do not", () => {
    assert.equal(jobRunQuestion("Mail triage").title, "Run “Mail triage” once more now?");
    assert.equal(CONFIRM.pause, undefined);
    assert.equal(CONFIRM.resume, undefined);
    assert.equal(CONFIRM.runJobNow, undefined);
  });

  it("each job action reports one line", () => {
    assert.equal(doneLine("pause"), "Paused.");
    assert.equal(doneLine("resume"), "Resumed.");
    assert.equal(doneLine("runJobNow"), "Runs within 5 minutes.");
  });

  it("the popup has a hidden jobs section, the page-only note, and no job authoring", () => {
    assert.match(html, /<section id="jobs"[^>]*hidden/);
    assert.equal(OWN.pageOnly, "Reply and job editing are on the Tidegap page.");
    assert.doesNotMatch(html, />Edit</);
    for (const name of ["addJob", "createJob", "updateJob", "removeJob"]) assert.equal(api[name], undefined);
  });
});

describe("popup jobs against a fake tidegap ui", () => {
  let fake;
  before(async () => {
    fake = await startFakeServer({ jobs: [job("job-a", { title: "Mail triage" })] });
  });
  after(() => fake.close());

  const section = async () => jobSection((await api.summary(fake.settings)).body, await api.jobs(fake.settings), LABELS, NOW);

  it("the summary's counts and /api/jobs give the section", async () => {
    assert.deepEqual((await section()).rows.map((r) => [r.title, r.line]), [["Mail triage", "next Sun 02:00 · last ok 03:12"]]);
  });

  it("Pause posts to the job route; the refreshed row is paused with Resume", async () => {
    assert.equal((await api.pauseJob(fake.settings, "job-a")).state, "ok");
    const [row] = (await section()).rows;
    assert.equal(row.line, "paused");
    assert.deepEqual(row.actions.map((b) => b.action), ["resume"]);
  });

  it("a 409 gives the server's sentence", async () => {
    const paused = await startFakeServer({ jobs: [job("job-p", { status: "paused" })] });
    try {
      const r = await api.pauseJob(paused.settings, "job-p");
      assert.equal(r.status, 409);
      assert.equal(statusFor(r).title, "job is already paused");
    } finally {
      await paused.close();
    }
  });

  it("the job routes refuse a body, like the real server", async () => {
    const res = await fetch(`http://127.0.0.1:${fake.settings.port}/api/jobs/job-a/pause`, {
      method: "POST",
      headers: { authorization: `Bearer ${fake.settings.token}`, "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(res.status, 400);
  });

  it("an older server hides the section", async () => {
    const old = await startFakeServer();
    try {
      assert.equal(jobSection((await api.summary(old.settings)).body, await api.jobs(old.settings), LABELS, NOW), null);
    } finally {
      await old.close();
    }
  });
});
