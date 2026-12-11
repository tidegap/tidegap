/**
 * The row presenter (redesign U15): one task row for every list, worded on
 * the server. Each status and runner, a reply and a Run now task, a series
 * that repeats after each limit reset, long titles and results, a session
 * origin without a title, and the words R29 bans.
 */

import type { JobRecord, TaskRecord, TaskStatus } from "@tidegap/core";
import { describe, expect, it } from "vitest";

import type { ActionState } from "../src/ui/views/actions.js";
import { lastLines, presentRow, projectedNext, taskMenu, type MenuItem, type RowContext, type RowPlace } from "../src/ui/views/rows.js";
import { Formatter } from "../src/ui/views/words.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
/** Sat 5 Dec 2026, 11:40 in Paris. */
const T0 = Date.parse("2026-12-05T11:40:00+01:00");
const iso = (ms: number) => new Date(ms).toISOString();
const BANNED = [/\btick/i, /dispatcher/i, /daemon/i, /ledger/i, /\bmcp\b/i, /quota reset/i, /enqueued/i, /task id/i];

const body = (provider: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify(provider === "command" ? { type: "provider_call", provider, model: "none", prompt: "", command: { run: "make", cwd: "/w" }, ...extra } : { type: "provider_call", provider, model: "m", prompt: "p", ...extra });

function task(status: TaskStatus, provider = "anthropic", extra: Partial<TaskRecord<unknown>> = {}): TaskRecord<unknown> {
  const finished = status === "completed" || status === "failed" || status === "cancelled";
  return {
    taskId: `${status}-${provider}`,
    status,
    enqueuedAt: iso(T0 - 5 * HOUR),
    region: "FR",
    title: `A ${status} ${provider} task`,
    scheduledFor: iso(T0 + 3 * HOUR),
    deadline: iso(T0 + 12 * HOUR),
    bodyJson: body(provider),
    ...(finished ? { completedAt: iso(T0 - HOUR) } : {}),
    ...(status === "failed" ? { error: "429 Too Many Requests\nstack" } : {}),
    ...(status === "completed" ? { result: { text: "line one\nline two" } } : {}),
    ...extra,
  };
}

function ctx(extra: Partial<RowContext> = {}): RowContext {
  return {
    fmt: new Formatter("Europe/Paris", new Date(T0)),
    now: new Date(T0),
    canReply: true,
    serviceOff: false,
    jobs: new Map(),
    bandAt: () => ({ band: "very_clean", word: "very clean" }),
    holding: null,
    runningSince: new Map(),
    ...extra,
  };
}

const PLACE: Record<TaskStatus, RowPlace> = { queued: "waiting", scheduled: "waiting", running: "running", submitted: "running", completed: "result", failed: "failed", cancelled: "result" };

describe("presentRow", () => {
  it("gives each status and runner its words", () => {
    const out: string[] = [];
    for (const status of ["scheduled", "running", "submitted", "completed", "failed"] as TaskStatus[]) {
      for (const provider of ["anthropic", "claude-code", "command"]) {
        const r = presentRow(task(status, provider), PLACE[status], ctx());
        out.push(`${status}/${provider}: ${r.state} | ${r.time} | ${r.line ?? "-"} | ${r.meta ?? "-"} | ${r.acts.map((a) => a.label).join(",")}`);
      }
    }
    expect(out).toEqual([
      "scheduled/anthropic: Waiting | 14:40 | cleanest hour before today 23:40 | by 23:40 · Anthropic | Run now,Move…",
      "scheduled/claude-code: Waiting | 14:40 | cleanest hour before today 23:40 | by 23:40 · Claude Code | Run now,Move…",
      "scheduled/command: Waiting | 14:40 | cleanest hour before today 23:40 | by 23:40 · Command | Run now,Move…",
      "running/anthropic: Running |  | - | Anthropic | Cancel",
      "running/claude-code: Running |  | - | Claude Code | Cancel",
      "running/command: Running |  | - | Command | Cancel",
      "submitted/anthropic: In a provider batch | Batch | - | In a provider batch · answer by 23:40 | ",
      "submitted/claude-code: In a provider batch | Batch | - | In a provider batch · answer by 23:40 | ",
      "submitted/command: In a provider batch | Batch | - | In a provider batch · answer by 23:40 | ",
      "completed/anthropic: Completed | 10:40 | line one  line two | - | Reply,Mark read",
      "completed/claude-code: Completed | 10:40 | line one  line two | - | Reply,Mark read",
      // Reply is grey on a command: it has no conversation to answer.
      "completed/command: Completed | 10:40 | line one  line two | - | Reply,Mark read",
      // The failure line is the plain sentence of the error, named for the task's runner.
      "failed/anthropic: Failed | 10:40 | Anthropic refused the request: too many requests this minute. | - | Retry,Dismiss",
      "failed/claude-code: Failed | 10:40 | Claude Code refused the request: too many requests this minute. | - | Retry,Dismiss",
      "failed/command: Failed | 10:40 | 429 Too Many Requests | - | Retry,Dismiss",
    ]);
  });

  it("a reply and a Run now task start within 5 minutes; never 'now' with a contradicting word", () => {
    const reply = presentRow(task("scheduled", "anthropic", { scheduledFor: iso(T0 - MIN), parentTaskId: "p" }), "waiting", ctx());
    expect([reply.time, reply.line]).toEqual(["now", "a reply starts within 5 minutes, not at a clean hour"]);
    const runNow = presentRow(task("queued", "anthropic", { scheduledFor: iso(T0) }), "waiting", ctx());
    expect([runNow.time, runNow.line]).toEqual(["now", "starts within 5 minutes"]);
    for (const r of [reply, runNow]) expect(`${r.time} ${r.line} ${r.meta}`).not.toMatch(/next tick|due now|overdue|running/i);
  });

  it("a waiting task without a planned time is 'not planned yet', never 'now' or 'starts within 5 minutes'", () => {
    const unplanned = task("queued", "anthropic");
    delete unplanned.scheduledFor;
    for (const place of ["waiting", "later"] as RowPlace[]) {
      const r = presentRow(unplanned, place, ctx());
      expect([r.time, r.line]).toEqual(["", "not planned yet"]);
    }
  });

  it("a running row shows how long it has run, and no time without its start (never 'now' beside Running)", () => {
    const run = task("running");
    expect(presentRow(run, "running", ctx({ runningSince: new Map([[run.taskId, iso(T0 - 95 * MIN)]]) })).time).toBe("95 min");
    expect(presentRow(run, "running", ctx()).time).toBe("");
  });

  it("a failed job run offers its job, not Retry", () => {
    const job = { jobId: "j", title: "Nightly report", status: "active", consecutiveFailures: 1 } as unknown as JobRecord;
    const r = presentRow(task("failed", "anthropic", { jobId: "j" }), "failed", ctx({ jobs: new Map([["j", job]]) }));
    expect(r.acts.map((a) => [a.key, a.label, a.job_id])).toEqual([
      ["open_job", "Open job", "j"],
      ["dismiss", "Dismiss", undefined],
    ]);
    expect(presentRow(task("failed"), "failed", ctx()).acts.map((a) => a.key)).toEqual(["retry", "dismiss"]);
  });

  it("Run now is grey with its reason while the background service is off (AE3)", () => {
    const r = presentRow(task("scheduled"), "waiting", ctx({ serviceOff: true }));
    expect(r.acts.find((a) => a.key === "runNow")!.state).toEqual({ allowed: false, reason: "Tasks cannot run now: the background service is off." });
    const cmd = presentRow(task("scheduled", "command"), "waiting", ctx({ serviceOff: true }));
    expect(cmd.acts.map((a) => [a.key, a.state])).toEqual([
      ["runNow", { allowed: false, reason: "Tasks cannot run now: the background service is off." }],
      ["later", { allowed: true }],
    ]);
    expect(cmd.action_note).toBeNull();
  });

  it("the row menu (read when it opens): every act with its key; a grey act keeps its reason (mockup row-menu)", () => {
    const menuOf = (r: TaskRecord<unknown>, c: RowContext, runJobNow?: ActionState) => {
      const row = presentRow(r, PLACE[r.status], c);
      return taskMenu(r, row.action_states, row.title, r.jobId ? c.jobs.get(r.jobId) : undefined, runJobNow);
    };
    const menu = (items: MenuItem[]) => items.map((m) => [m.label, m.shortcut, m.state.allowed ? (m.hint ?? null) : m.state.reason]);
    const seriesTask = task("scheduled", "anthropic", { repeat: "daily", seriesId: "s" });
    const series = menuOf(seriesTask, ctx({ serviceOff: true }));
    expect(menu(series)).toEqual([
      ["Open", "↵", null],
      ["Run now", "n", "Tasks cannot run now: the background service is off."],
      ["Move…", "m", null],
      ["Copy title", null, null],
      ["Cancel this run", "c", null],
      ["Stop series…", "⇧C", "Asks first. Ends the daily repeat."],
    ]);
    expect(series.find((m) => m.key === "copyTitle")!.copy).toBe("A scheduled anthropic task");
    // The row carries no menu: the menu is the same states, read on request.
    expect(Object.keys(presentRow(seriesTask, "waiting", ctx()))).not.toContain("menu");
    const job = { jobId: "j", title: "Nightly report", status: "active", consecutiveFailures: 1 } as unknown as JobRecord;
    const run = menuOf(
      task("failed", "anthropic", { jobId: "j" }),
      ctx({ jobs: new Map([["j", job]]), jobNext: new Map([["j", iso(Date.parse("2026-12-06T05:42:00+01:00"))]]) }),
      { allowed: false, reason: "A run is running now" },
    );
    expect(menu(run)).toEqual([
      ["Open", "↵", null],
      ["Retry", null, "The job retries its runs. Next try tomorrow 05:42."],
      ["Run the job now", null, "A run is running now"],
      ["Open job “Nightly report”", null, null],
      ["Copy title", null, null],
      ["Mark read", "u", null],
      ["Dismiss", "⌫", null],
    ]);
    const cmdTask = task("scheduled", "command");
    const cmd = menuOf(cmdTask, ctx());
    expect(menu(cmd)).toEqual([
      ["Open", "↵", null],
      ["Run now", "n", null],
      ["Move…", "m", null],
      ["Copy command", null, null],
      ["Cancel", "c", null],
    ]);
    // A finished command: Reply grey with the reason beside it.
    expect(menu(menuOf(task("completed", "command"), ctx()))).toEqual([
      ["Open", "↵", null],
      ["Reply", "R", "A command has no conversation to answer."],
      ["Copy command", null, null],
      ["Mark read", "u", null],
    ]);
    expect(cmd.find((m) => m.key === "copyCommand")!.copy).toBe("make");
    // A command task is planned at the cleanest hour as a prompt task is: the same line.
    expect(presentRow(cmdTask, "waiting", ctx()).line).toBe(presentRow(task("scheduled", "anthropic"), "waiting", ctx()).line);
  });

  it("a command task's acts in every place follow a prompt task's; only Reply is grey with its reason", () => {
    const places: Array<[TaskStatus, RowPlace, Partial<TaskRecord<unknown>>]> = [
      ["scheduled", "waiting", {}],
      ["scheduled", "later", { scheduledFor: iso(T0 + 30 * HOUR) }],
      ["scheduled", "late", { scheduledFor: iso(T0 - 3 * HOUR) }],
      ["running", "running", {}],
      ["completed", "result", {}],
      ["failed", "failed", {}],
    ];
    const acts = (r: ReturnType<typeof presentRow>) => r.acts.map((a) => [a.key, a.state.allowed ? "ok" : a.state.reason]);
    const out = places.map(([status, place, extra]) => [place, acts(presentRow(task(status, "command", extra), place, ctx())), acts(presentRow(task(status, "anthropic", extra), place, ctx()))]);
    expect(out).toEqual([
      ["waiting", [["runNow", "ok"], ["later", "ok"]], [["runNow", "ok"], ["later", "ok"]]],
      ["later", [["runNow", "ok"], ["later", "ok"]], [["runNow", "ok"], ["later", "ok"]]],
      ["late", [["runNow", "ok"], ["later", "ok"]], [["runNow", "ok"], ["later", "ok"]]],
      ["running", [["cancel", "ok"]], [["cancel", "ok"]]],
      ["result", [["reply", "A command has no conversation to answer."], ["markRead", "ok"]], [["reply", "ok"], ["markRead", "ok"]]],
      ["failed", [["retry", "ok"], ["dismiss", "ok"]], [["retry", "ok"], ["dismiss", "ok"]]],
    ]);
    for (const [status, place, extra] of places) expect([place, presentRow(task(status, "command", extra), place, ctx()).action_note]).toEqual([place, null]);
  });

  it("a late row says why and since when; waiting for a running task links to it", () => {
    const due = task("scheduled", "anthropic", { scheduledFor: iso(T0 - 3 * HOUR) });
    const late = presentRow(due, "late", ctx({ holding: { task_id: "big", title: "Refactor the date helpers", since: iso(T0 - 95 * MIN), row: task("running", "anthropic", { taskId: "big" }) } }), "waits_for");
    expect([late.time, late.tags.map((t) => t.text), late.line, late.acts.map((a) => [a.label, a.task_id])]).toEqual([
      "08:40",
      ["Late 3 h"],
      "Waits for “Refactor the date helpers”, which has run for 95 min. Due tasks start when it ends.",
      [["Open running task", "big"]],
    ]);
    expect(presentRow(due, "late", ctx({ serviceOff: true }), "cannot_run").line).toBe("Tasks cannot run now: the background service is off.");
  });

  it("a series after each limit reset, a job run, a daily series and its next run", () => {
    const quota = presentRow(task("scheduled", "anthropic", { deadlineKind: "quota_reset", quotaProvider: "claude", repeat: "quota_reset", seriesId: "s" }), "waiting", ctx());
    expect([quota.meta, quota.tags.map((t) => t.text)]).toEqual(["before the Claude limit resets · Anthropic", ["Repeats after each limit reset"]]);
    const job = { jobId: "j", title: "Nightly report", status: "active", consecutiveFailures: 0 } as unknown as JobRecord;
    const run = presentRow(task("scheduled", "anthropic", { jobId: "j" }), "waiting", ctx({ jobs: new Map([["j", job]]) }));
    expect(run.tags.map((t) => t.text)).toEqual(["Job run"]);
    const daily = task("scheduled", "anthropic", { repeat: "daily", seriesId: "d" });
    const next = projectedNext(daily, ctx());
    expect(next!.row).toMatchObject({ kind: "projected", time: "~14:40", meta: "repeats daily", tags: [{ text: "Next in series · not queued yet" }] });
    expect(next!.at).toBe(T0 + 3 * HOUR + 24 * HOUR);
    expect(projectedNext(task("scheduled", "anthropic", { repeat: "quota_reset" }), ctx())).toBeNull();
  });

  it("keeps a 120-character title whole and a session task without a title gets one from its prompt", () => {
    const long = "x".repeat(120);
    expect(presentRow(task("scheduled", "anthropic", { title: long }), "waiting", ctx()).title).toBe(long);
    const untitled = task("completed", "anthropic", { originSessionId: "11111111-2222-4333-8444-555555555555", bodyJson: body("anthropic", { prompt: "Summarize my notes" }) });
    delete untitled.title;
    expect(presentRow(untitled, "result", ctx()).title).toBe("Summarize my notes");
  });

  it("a result of 3,000 JSON lines shows its last lines, cut, as text", () => {
    const text = Array.from({ length: 3000 }, (_, i) => JSON.stringify({ i, html: "<b>x</b>" })).join("\n");
    const r = presentRow(task("completed", "anthropic", { result: { text } }), "result", ctx());
    expect(r.line!.startsWith("…")).toBe(true);
    expect(r.line!.length).toBeLessThanOrEqual(200);
    expect(r.line).toContain('{"i":2999,"html":"<b>x</b>"}');
    expect(lastLines("a\n\n b ")).toBe("a  b");
    expect(lastLines("")).toBeNull();
  });

  it("names no internal part in any row", () => {
    for (const status of ["queued", "scheduled", "running", "submitted", "completed", "failed", "cancelled"] as TaskStatus[]) {
      for (const provider of ["anthropic", "claude-code", "command", "openai"]) {
        const r = presentRow(task(status, provider), PLACE[status], ctx());
        for (const s of [r.state, r.time, r.line, r.meta, ...r.tags.map((t) => t.text), ...r.acts.map((a) => a.label), r.action_note]) {
          for (const re of BANNED) expect([s, re.test(s ?? "")]).toEqual([s, false]);
        }
      }
    }
  });
});
