process.env.TZ = "UTC";
// The popup's new look (redesign U30): it draws what the server sends (the
// page's words, each action's state and reason, the job status line, the
// summary's lines and badge) and keeps the drawing of 0.32 for an older server.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { FORBIDDEN_MESSAGE, NO_TOKEN_MESSAGE, OFFLINE_MESSAGE, UNPAIRED_MESSAGE } from "../src/lib/api.js";
import { badgeFor } from "../src/lib/summary.js";
import { headerFrom, jobSection, LABELS, moreText, needsFrom, queueFrom, statusFor, TASK_LIMIT, wordsFrom } from "../src/popup/model.js";
import { installFakeDom } from "./fake-dom.js";
import { job, startFakeServer, task } from "./fake-server.js";

const NOW = Date.parse("2026-10-17T10:00:00.000Z");
const ok = (body) => ({ state: "ok", status: 200, body });
const BATCH_REASON = "Already sent to the provider";
/** The server's note on a failed task the provider may have billed (NOTES.mayHaveBilled). */
const BILLED_NOTE = "No Retry: the provider may have run this task and billed it. Check the provider's batch list before you ask for it again.";
const WORDS = {
  agenda: { needsYou: "Needs you", later: "Later" },
  states: { waiting: "Waiting", running: "Running", batch: "In a provider batch" },
  acts: { cancel: "Cancel", runNow: "Run now", pause: "Pause", resume: "Resume", keep: "Keep" },
  jobs: { title: "Jobs" },
  status: { tasksRun: "Tasks run" },
};
const SERVER_Q = { title: "Cancel this task?", body: "“batch” is in a provider batch. The provider may still bill it.", keep: "Keep", go: "Yes, cancel" };
const WAIT_Q = { title: "Cancel this task?", body: "“wait” does not run.", keep: "Keep", go: "Yes, cancel" };
/** A waiting task's states as the server sends them to an extension: questions, never undo. */
const waitingStates = (id = "wait") => ({
  later: { allowed: true },
  cancel: { allowed: true, confirm: { ...WAIT_Q, body: `“${id}” does not run.` }, send: { method: "POST", path: `/api/tasks/${id}/cancel`, body: { waiting: true } } },
  runNow: { allowed: true, confirm: { title: "Run this task within 5 minutes?", body: "", keep: "Not now", go: "Yes, run now" } },
  reschedule: { allowed: true },
});
const BATCH_LINE = "Later and Run now are off: already sent to the provider.";
const FAILURE = "OpenAI refused the request: too many requests this minute.";
const LINES = { readiness: null, window: "Clean now until 17:00 · FR", counts: "2 need you · 3 waiting", limits: "Claude 5h 72% · resets 16:30 · tasks run", queue: "3 waiting tasks, 2 need you." };
const EXT_WORDS = { preview: "Preview", openInTidegap: "Open in Tidegap", more: "{n} more in Tidegap", laterHint: "Exact times: open the task in Tidegap.", pageOnly: "Reply and job editing are on the Tidegap page.", openTidegap: "Open Tidegap", options: "Options", runJobNow: "Run now…", empty: "Nothing waiting. Ask your agent to queue a task.", otherEmpty: "Nothing else waiting.", running: "running", inBatch: "in a batch" };
const batchStates = () => ({
  later: { allowed: false, reason: BATCH_REASON },
  cancel: { allowed: true, confirm: SERVER_Q },
  runNow: { allowed: false, reason: BATCH_REASON },
});

describe("new look: the model draws the server's fields", () => {
  it("the words view's labels replace the built-in ones; no answer keeps them", () => {
    const w = wordsFrom(ok({ words: { ...WORDS, states: { ...WORDS.states, waiting: "Queued" }, acts: { ...WORDS.acts, cancel: "Stop" } } }));
    assert.equal(w.waiting, "Queued");
    assert.equal(w.cancel, "Stop");
    assert.equal(w.jobs, "Jobs");
    assert.equal(wordsFrom({ state: "error", status: 404, message: "x" }), LABELS);
  });

  it("the header takes the window line from the tooltip, after the readiness sentence when there is one", () => {
    const limits = { line: "Claude 5h 72% · resets 16:30" };
    const ready = { tooltip: ["Tidegap", "Clean now until 17:00 · FR", "2 need you"], readiness: { ready: true }, limits };
    assert.deepEqual(headerFrom(ready, LABELS), { window: "Clean now until 17:00 · FR", limits: "Claude 5h 72% · resets 16:30 · Tasks run", readiness: null });
    const notReady = { tooltip: ["Tidegap", "Tasks will not run: start it.", "Forecast unavailable", "Nothing waiting"], readiness: { ready: false, line: "Tasks will not run: start it." }, limits };
    assert.deepEqual(headerFrom(notReady, LABELS), { window: "Forecast unavailable", limits: "Claude 5h 72% · resets 16:30", readiness: "Tasks will not run: start it." });
  });

  it("the summary's named lines come first: the page banner's readiness sentence and the limit line as sent", () => {
    const banner = "3 Gemini tasks cannot start: there is no Gemini key.";
    const lines = { ...LINES, readiness: banner, limits: "Claude 5h 72% · resets 16:30" };
    const summary = { lines, tooltip: ["Tidegap", "Tasks will not run: run tidegap doctor in /Users/x.", "w"], readiness: { ready: false, line: "Tasks will not run: /Users/x" } };
    assert.deepEqual(headerFrom(summary, LABELS), { window: LINES.window, limits: "Claude 5h 72% · resets 16:30", readiness: banner });
    assert.deepEqual(headerFrom({ lines: LINES }, LABELS), { window: LINES.window, limits: LINES.limits, readiness: null });
  });

  it("a row draws the server's short time or state word and its one reason line", () => {
    const body = {
      tasks: [
        task("batch", { status: "submitted", action_states: batchStates(), when_short: "in a batch", action_line: BATCH_LINE }),
        task("w", { action_states: waitingStates("w"), when_short: "Sun 08:00", action_line: null }),
      ],
    };
    const { rows } = queueFrom(body, LABELS, NOW);
    assert.equal(rows[0].when, "in a batch");
    assert.deepEqual(rows[0].reasons, [BATCH_LINE]);
    assert.equal(rows[1].when, "Sun 08:00");
    assert.deepEqual(rows[1].reasons, []);
    // The asked question and the request after Yes, as sent; no undo is read.
    const cancel = rows[1].actions.find((a) => a.action === "cancel");
    assert.equal(cancel.question.title, "Cancel this task?");
    assert.deepEqual(cancel.send, { body: { waiting: true } });
    assert.equal("undo" in cancel, false);
  });

  it("two running tasks and one that waits for a run slot: the reason stands on the waiting row only", () => {
    const line = "Waits for a run slot: 2 of 2 in use.";
    const body = {
      tasks: [
        task("r1", { status: "running", action_states: {}, when_short: "running", action_line: null }),
        task("r2", { status: "running", action_states: {}, when_short: "running", action_line: null }),
        task("w", { action_states: waitingStates("w"), when_short: "due now", action_line: line, waits: "waits for a run slot: 2 of 2 in use" }),
      ],
    };
    const { rows } = queueFrom(body, LABELS, NOW);
    assert.deepEqual(rows.map((r) => [r.id, r.reasons]), [["r1", []], ["r2", []], ["w", [line]]]);
  });

  it("the words' extension group replaces the popup's own texts; 0.32 keeps them", () => {
    const w = wordsFrom(ok({ words: { ...WORDS, extension: { ...EXT_WORDS, more: "{n} more in the app" } } }));
    assert.equal(w.own.runJobNow, "Run now…");
    assert.equal(w.batch, "in a batch");
    assert.equal(moreText(21, w.own), "21 more in the app");
    assert.equal(moreText(21), "21 more in Tidegap");
    assert.equal(LABELS.own.runJobNow, "Run now");
  });

  it("a summary of 0.32 (no tooltip) keeps the client's window line", () => {
    const old = { region: "FR", clean_window: { start: "2026-10-17T14:00:00.000Z", end: "2026-10-17T17:00:00.000Z", now: false }, forecast_ok: true };
    assert.equal(headerFrom(old).window, "clean 14:00-17:00 FR");
  });

  it("an action the server leaves out is not drawn; a refused one is disabled with its reason, once per row", () => {
    const body = {
      tasks: [
        // As the server answers for a failed task the provider may have billed: Mark read only, which the popup does not draw.
        task("billed", { status: "failed", action_states: { markRead: { allowed: true } }, action_note: BILLED_NOTE }),
        task("batch", { status: "submitted", action_states: batchStates() }),
      ],
    };
    const { rows } = queueFrom(body, LABELS, NOW);
    const billed = rows.find((r) => r.id === "billed");
    assert.deepEqual(billed.actions, []);
    assert.equal(billed.note, BILLED_NOTE);
    const batch = rows.find((r) => r.id === "batch");
    assert.deepEqual(batch.actions.map((a) => [a.action, a.disabled, a.reason]), [["later", true, BATCH_REASON], ["cancel", false, ""], ["runNow", true, BATCH_REASON]]);
    assert.deepEqual(batch.reasons, [BATCH_REASON]);
    assert.equal(batch.when, "In a provider batch");
    assert.deepEqual(batch.actions[1].question, SERVER_Q);
  });

  it("without action_states (0.32) the booleans decide and no reason is drawn", () => {
    const { rows } = queueFrom({ tasks: [task("t", { actions: { cancel: true, runNow: false, later: true } })] }, LABELS, NOW);
    assert.deepEqual(rows[0].actions.map((a) => [a.action, a.disabled]), [["later", false], ["cancel", false], ["runNow", true]]);
    assert.deepEqual(rows[0].reasons, []);
  });

  it("past TASK_LIMIT own tasks the rest is counted for the more link; job runs are not counted", () => {
    const tasks = [...Array.from({ length: TASK_LIMIT + 5 }, (_, i) => task(`t${i}`)), task("run~1", { job_id: "j" })];
    const q = queueFrom({ tasks }, LABELS, NOW);
    assert.equal(q.rows.length, TASK_LIMIT);
    assert.equal(q.more, 5);
  });

  it("a job draws the server's status line and action states; Edit and Remove never", () => {
    const j = job("j1", {
      status_line: "running since 14:02",
      action_states: { run_now: { allowed: false, reason: "A run is running now" }, pause: { allowed: true }, edit: { allowed: true }, remove: { allowed: true } },
    });
    const s = jobSection({ jobs: { active: 1, paused: 0 } }, ok({ jobs: [j] }), LABELS, NOW);
    assert.equal(s.rows[0].line, "running since 14:02");
    assert.deepEqual(s.rows[0].actions.map((a) => [a.action, a.disabled]), [["runJobNow", true], ["pause", false]]);
    assert.deepEqual(s.rows[0].reasons, ["A run is running now"]);
  });

  it("Needs you shows the server's count and the failed unread rows; hidden without needs_you or at 0", () => {
    const failed = ok({ tasks: [task("f1", { status: "failed", completed_at: "2026-10-17T07:36:00.000Z" })] });
    assert.deepEqual(needsFrom({ needs_you: { count: 2, failed: 1, late: 1, new_results: 0 } }, failed, NOW), { count: 2, rows: [{ id: "f1", title: "f1", when: "07:36", failure: "" }] });
    const said = ok({ tasks: [task("f2", { status: "failed", when_short: "13:36", failure_line: FAILURE })] });
    assert.deepEqual(needsFrom({ needs_you: { count: 1 } }, said, NOW).rows, [{ id: "f2", title: "f2", when: "13:36", failure: FAILURE }]);
    assert.equal(needsFrom({}, failed, NOW), null);
    assert.equal(needsFrom({ needs_you: { count: 0 } }, failed, NOW), null);
  });

  it("the badge and its tooltip are the server's when it sends them; 0.32 keeps the client rule", () => {
    const body = { active: 3, badge: { text: "! 4", tone: "warn" }, tooltip: ["Tidegap", "Clean now until 15:00 · FR", "4 need you"] };
    assert.deepEqual(badgeFor(ok(body), NOW), { text: "! 4", color: "#b45309", title: "Tidegap\nClean now until 15:00 · FR\n4 need you" });
    assert.equal(badgeFor(ok({ ...body, badge: { text: "2", tone: "attention" } }), NOW).text, "2");
    assert.equal(badgeFor(ok({ active: 3, clean_window: null, forecast_ok: true }), NOW).text, "3");
  });

  it("each failure before an answer has the design's sentence, hint and button", () => {
    assert.deepEqual(statusFor({ state: "unpaired", message: NO_TOKEN_MESSAGE }), {
      kind: "unpaired",
      title: "Not connected yet.",
      hint: "Paste an access token in the options. Get one on the Tidegap page: Settings › Browser extension.",
      button: "options",
      primary: true,
    });
    assert.equal(statusFor({ state: "unpaired", message: UNPAIRED_MESSAGE }).title, "Tidegap did not accept this token.");
    const off = statusFor({ state: "offline", message: OFFLINE_MESSAGE });
    assert.deepEqual([off.title, off.command, off.button], ["Tidegap's page is not running.", "tidegap ui", "retry"]);
    assert.equal(statusFor({ state: "error", status: 403, message: "x" }).title, FORBIDDEN_MESSAGE);
  });
});

const els = installFakeDom(new URL("../src/popup/popup.html", import.meta.url));
const tick = () => new Promise((done) => setTimeout(done, 25));
const settle = async () => {
  for (let i = 0; i < 20; i++) await tick();
};
const row = (id) => els.rows.find((e) => e.attrs["data-task"] === id)[0];
const btn = (r, action) => r.find((e) => e.tag === "button" && e.attrs["data-action"] === action)[0];
const LONG = "Summarize every open pull request of the tidegap repository and list the ones that wait on a review";
const byClass = (r, cls) => r.find((e) => String(e.attrs.class ?? "").split(" ").includes(cls));

describe("new look: popup.js against a server newer than 0.32", () => {
  let fake;
  before(async () => {
    fake = await startFakeServer({
      tasks: [
        task("wait", { action_states: waitingStates("wait"), title: LONG, display_title: LONG, when_short: "16:00", action_line: null }),
        task("wait2", { action_states: waitingStates("wait2"), scheduled_for: "2026-10-17T15:00:00.000Z" }),
        task("batch", { status: "submitted", action_states: batchStates(), when_short: "in a batch", action_line: BATCH_LINE }),
      ],
      jobs: [job("j1", { status_line: "running since 14:02", action_states: { run_now: { allowed: false, reason: "A run is running now" }, pause: { allowed: true } } })],
      limits: { line: "Claude 5h 72% · resets 16:30", status: "ok" },
      next: {
        needs_you: { count: 2, failed: 1, late: 1, new_results: 0 },
        badge: { text: "! 2", tone: "warn" },
        tooltip: ["Tidegap", "Clean now until 17:00 · FR", "2 need you · 3 waiting"],
        lines: LINES,
        words: { ...WORDS, states: { ...WORDS.states, waiting: "Queued" }, extension: EXT_WORDS },
        failed: [task("f1", { status: "failed", display_title: "Summarize the review", completed_at: "2026-10-17T07:36:00.000Z", when_short: "07:36", failure_line: FAILURE })],
      },
    });
    globalThis.chrome = {
      storage: { local: { get: async () => fake.settings, set: async () => {} } },
      runtime: { sendMessage: async () => ({}), openOptionsPage() {} },
      tabs: { create() {} },
    };
    await import("../src/popup/popup.js");
    await settle();
  });
  after(() => fake.close());
  const posts = () => fake.state.requests.filter((r) => r.method === "POST");

  it("the header and the limit line are the server's lines", () => {
    assert.equal(els.window.text, "Clean now until 17:00 · FR");
    assert.equal(els.limits.text, "Claude 5h 72% · resets 16:30 · tasks run");
    assert.equal(els.limits.hidden, false);
    assert.equal(els.loading.hidden, true);
  });

  it("the sections use the server's words and counts", () => {
    assert.equal(els["needs-h"].text, "Needs you · 2");
    assert.ok(els["needs-rows"].textContent.includes("Summarize the review"));
    assert.ok(els["needs-rows"].textContent.includes("Open in Tidegap"));
    // The cause comes before the link, in the server's words.
    const ac = byClass(els["needs-rows"], "ac")[0];
    assert.deepEqual(ac.children.map((c) => c.textContent), [FAILURE, "Open in Tidegap"]);
    assert.equal(els["job-rows"].find((e) => e.attrs["data-action"] === "runJobNow")[0].textContent, "Run now…");
    assert.equal(els["queue-h"].text, "Queued · 3");
    assert.equal(els["jobs-h"].text, "Jobs · 1");
    assert.ok(els["job-rows"].textContent.includes("running since 14:02"));
  });

  it("a refused act is drawn disabled with its reason as visible text beside it", () => {
    const r = row("batch");
    assert.equal(btn(r, "later").disabled, true);
    assert.equal(btn(r, "runNow").disabled, true);
    assert.equal(btn(r, "cancel").disabled, false);
    const why = byClass(r, "why");
    assert.equal(why.length, 1);
    assert.equal(why[0].textContent, BATCH_LINE);
    assert.doesNotMatch(why[0].textContent, /Move/);
    assert.equal(byClass(r, "row-meta")[0].textContent, "in a batch");
    assert.equal(btn(r, "runNow").attrs["aria-describedby"], why[0].attrs.id);
    const job = els["job-rows"].find((e) => e.attrs["data-job"] === "j1")[0];
    assert.equal(btn(job, "runJobNow").disabled, true);
    assert.equal(byClass(job, "why")[0].textContent, "A run is running now");
  });

  it("Cancel on a batch row asks the server's question; Keep closes it without a request", async () => {
    const n = posts().length;
    btn(row("batch"), "cancel").click();
    await settle();
    const box = row("batch").find((e) => e.attrs["data-confirm"] === "cancel")[0];
    assert.ok(box.textContent.includes(SERVER_Q.body));
    byClass(box, "no")[0].click();
    await settle();
    assert.equal(row("batch").find((e) => e.attrs["data-confirm"]).length, 0);
    assert.equal(posts().length, n);
  });

  it("a long title is one line: the full title stays its title attribute and its text (the accessible name); the time stays whole", () => {
    const title = byClass(row("wait"), "row-title")[0];
    assert.equal(title.attrs.title, LONG);
    assert.equal(title.textContent, LONG);
    assert.equal(byClass(row("wait"), "row-meta")[0].textContent, "16:00");
    assert.match(btn(row("wait"), "later").attrs["aria-label"], new RegExp(`${LONG}$`));
  });

  it("Later opens on its first enabled item, focused and highlighted; arrows move, Escape returns to Later", async () => {
    btn(row("wait"), "later").click();
    await settle();
    const menu = row("wait").find((e) => e.tag === "ul")[0];
    const items = menu.find((e) => e.tag === "button");
    const hl = () => items.filter((b) => String(b.attrs.class).split(" ").includes("hl")).map((b) => b.attrs["data-preset"]);
    // Live elements: the row redraws, so read them again after each key.
    const live = () => row("wait").find((e) => e.tag === "ul")[0];
    assert.deepEqual(hl(), ["1h"]);
    assert.equal(document.activeElement, items[0]);
    menu.key("ArrowDown");
    assert.deepEqual(hl(), ["tonight"]);
    assert.equal(document.activeElement.attrs["data-preset"], "tonight");
    menu.key("End");
    assert.equal(document.activeElement.attrs["data-preset"], "tomorrow_morning");
    menu.key("ArrowDown");
    assert.equal(document.activeElement.attrs["data-preset"], "1h", "wraps past the disabled last item");
    menu.key("ArrowUp");
    assert.equal(document.activeElement.attrs["data-preset"], "tomorrow_morning");
    live().key("Escape");
    await settle();
    assert.equal(row("wait").find((e) => e.tag === "ul").length, 0);
    assert.equal(document.activeElement, btn(row("wait"), "later"));
  });

  it("Enter in the Later menu picks the highlighted item", async () => {
    btn(row("wait2"), "later").click();
    await settle();
    const menu = row("wait2").find((e) => e.tag === "ul")[0];
    menu.key("ArrowDown");
    menu.key("Enter");
    await settle();
    const last = posts().at(-1);
    assert.equal(last.path, "/api/tasks/wait2/postpone");
    assert.deepEqual(JSON.parse(last.body), { preset: "tonight" });
  });

  it("Cancel on a waiting task asks the server's question and posts the body it names", async () => {
    btn(row("wait"), "cancel").click();
    await settle();
    const box = row("wait").find((e) => e.attrs["data-confirm"] === "cancel")[0];
    assert.ok(box.textContent.startsWith("Cancel this task?"));
    assert.ok(box.textContent.includes(`“wait” does not run.`));
    byClass(box, "yes")[0].click();
    await settle();
    const last = posts().at(-1);
    assert.equal(last.path, "/api/tasks/wait/cancel");
    assert.deepEqual(JSON.parse(last.body), { waiting: true });
    assert.equal(els["action-msg"].text, "Cancelled.");
    assert.equal(row("wait"), undefined);
  });

  it("an act the server refuses shows the server's sentence and redraws the row", async () => {
    btn(row("wait2"), "cancel").click();
    await settle();
    // The task starts behind the popup's back.
    Object.assign(fake.state.tasks.get("wait2"), { status: "running" });
    byClass(row("wait2").find((e) => e.attrs["data-confirm"] === "cancel")[0], "yes")[0].click();
    await settle();
    assert.equal(els["action-msg"].text, "It started before you confirmed, so it was not cancelled. Cancel it again to stop its run.");
    assert.doesNotMatch(els["action-msg"].text, /undo/i);
    assert.equal(row("wait2").find((e) => e.attrs["data-confirm"]).length, 0);
    assert.equal(els["action-msg"].className, "msg bad");
  });

  it("asks for states and the words view only: no Settings route, no other view", () => {
    const paths = fake.state.requests.map((r) => r.path);
    assert.ok(paths.includes("/api/view/words"));
    assert.equal(paths.filter((p) => p.startsWith("/api/settings")).length, 0);
    assert.deepEqual([...new Set(paths.filter((p) => p.startsWith("/api/view/")))], ["/api/view/words"]);
    const tasksGet = fake.state.requests.find((r) => r.path === "/api/tasks" && r.search.includes("status=queued"));
    assert.match(tasksGet.search, /states=1/);
  });

  it("no text the popup drew offers undo or says Move", () => {
    const all = [...Object.values(els).filter((e) => e && typeof e === "object" && "textContent" in e).map((e) => e.textContent), JSON.stringify(fake.state.requests.map((r) => r.body))].join("\n");
    assert.doesNotMatch(all, /undo/i);
    assert.doesNotMatch(all, /\bMove/);
  });

  it("the token appears in no text the popup drew", () => {
    const all = Object.values(els)
      .filter((e) => e && typeof e === "object" && "textContent" in e)
      .map((e) => e.textContent)
      .join("\n");
    assert.ok(!all.includes(fake.settings.token));
  });
});
