/**
 * The task pane view (redesign U18): `GET /api/view/task/<id>` answers the
 * pane per runner and status, ready to draw, on the shot clock (Sat 5 Dec
 * 2026 11:40 in Paris). Also the action states this PR adds: Retry and
 * Reply while tasks cannot run, a job run's next try, Save by host.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { assessReadiness, DEFAULT_JOB_CAPS, loadOrCreateSigningKey, mockGridFeed, signReceipt, TaskStore, type CarbonReceipt, type JobRecord, type Readiness, type TaskRecord } from "@tidegap/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { handleApi, type ApiContext } from "../src/ui/api.js";
import { attachmentOpenState, attachmentSaveState } from "../src/ui/views/actions.js";
import { machine } from "../src/ui/views/words.js";

interface RawDb {
  exec(sql: string): void;
  prepare(sql: string): { run(...a: unknown[]): unknown };
  close(): void;
}

/** A raw connection for rows the store does not write (an event's time): node:sqlite, else better-sqlite3 (Node 20). */
function openRawDb(path: string): RawDb {
  try {
    const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as { DatabaseSync: new (p: string) => RawDb };
    return new DatabaseSync(path);
  } catch {
    const core = join(dirname(fileURLToPath(import.meta.url)), "../../core-ts/package.json");
    const Database = createRequire(core)("better-sqlite3") as new (p: string) => RawDb;
    return new Database(path);
  }
}

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const BANNED = [/\btick/i, /dispatcher/i, /daemon/i, /ledger/i, /\bmcp\b/i, /quota reset/i, /enqueued/i, /task id/i, /\bnull\b/, /\bundefined\b/, /NaN/];
/** Sat 5 Dec 2026, 11:40 in Paris: the shot clock. */
const T0 = Date.parse("2026-12-05T11:40:00+01:00");
const iso = (ms: number) => new Date(ms).toISOString();
const paris = (local: string) => Date.parse(`${local}+01:00`);
const SESSION = "11111111-2222-4333-8444-555555555555";

function readiness(now: number, off = false): Readiness {
  return assessReadiness({ daemon: off ? "not_installed" : "loaded", lastTickAt: off ? undefined : iso(now - MIN), runners: null, pendingByProvider: {}, now: new Date(now) });
}

const body = (provider: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ type: "provider_call", provider, model: provider === "command" ? "none" : "claude-sonnet-4-6", prompt: provider === "command" ? "" : "Summarize my notes", ...extra });

function row(id: string, extra: Partial<TaskRecord<unknown>> = {}): TaskRecord<unknown> {
  return {
    taskId: id,
    status: "scheduled",
    enqueuedAt: iso(paris("2026-12-05T09:10:00")),
    region: "FR",
    title: `Task ${id}`,
    deadline: iso(paris("2026-12-05T23:59:00")),
    scheduledFor: iso(paris("2026-12-05T15:00:00")),
    bodyJson: body("anthropic"),
    ...extra,
  };
}

/** Every string in an answer, keys excluded; copy values (commands, ids, paths) are left out. */
function strings(v: unknown, out: string[] = []): string[] {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => strings(x, out));
  else if (v && typeof v === "object") Object.entries(v).forEach(([k, x]) => (["task_id", "job_id", "value", "path", "send", "command", "folder", "full", "section"].includes(k) ? undefined : strings(x, out)));
  return out;
}

describe("GET /api/view/task/<id>", () => {
  let dir: string;
  let dbPath: string;
  let store: TaskStore;
  let now: number;
  let off: boolean;
  let ctx: ApiContext;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-view-task-"));
    dbPath = join(dir, "queue.db");
    store = new TaskStore({ dbPath });
    now = T0;
    off = false;
    ctx = {
      store,
      dbPath,
      feed: mockGridFeed(() => new Date(now)),
      defaultRegion: "FR",
      quota: () => ({}),
      daemonStatus: () => "unknown",
      now: () => new Date(now),
      readiness: async () => readiness(now, off),
      caller: "page",
    };
  });
  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const get = (id: string, query = "") => handleApi(ctx, "GET", `/api/view/task/${encodeURIComponent(id)}`, new URLSearchParams(`tz=Europe/Paris${query}`));
  const view = async (id: string, query = "") => (await get(id, query)).body as Record<string, any>;
  const section = (b: Record<string, any>, id: string) => (b.sections as any[]).find((s) => s.id === id);
  const ids = (b: Record<string, any>) => (b.sections as any[]).map((s) => s.id);
  const acts = (b: Record<string, any>) => (b.acts as any[]).map((a) => (a.state.allowed ? a.label : `${a.label} (${a.state.reason})`));
  const event = (taskId: string, atMs: number, kind: string, actor: string, details: Record<string, unknown> = {}) => {
    const db = openRawDb(dbPath);
    try {
      db.prepare("INSERT INTO task_events (task_id, at, kind, actor, details) VALUES (?, ?, ?, ?, ?)").run(taskId, iso(atMs), kind, actor, JSON.stringify(details));
    } finally {
      db.close();
    }
  };
  const clean = (b: unknown) => {
    for (const s of strings(b)) for (const re of BANNED) expect(s, s).not.toMatch(re);
  };

  it("waiting model task: Why its hour, Schedule, Prompt, Run now, Move and Cancel with its undo", async () => {
    store.upsert(row("wait", { estimatedCarbonGCo2: 0.4 }));
    event("wait", paris("2026-12-05T09:10:00"), "created", "agent:claude-code");
    const b = await view("wait");
    expect([b.status, b.runner, b.job_run, b.head.state, b.head.title]).toEqual(["scheduled", "model", false, "Waiting", "Task wait"]);
    expect(b.head.line).toBe("runs today 15:00 · must finish by today 23:59");
    expect(section(b, "why").text).toMatch(/^Why 15:00: it is the cleanest hour from now before the deadline, \d+ g\/kWh(, \d+% less than now)?\. Estimated 0\.4 g CO₂e\.$/);
    expect(section(b, "schedule").rows.map((r: any) => `${r.label}: ${r.value}`)).toEqual([
      "Runs: today 15:00",
      "Must finish by: today 23:59",
      "Grid: France (FR)",
      "Runs on: Anthropic · claude-sonnet-4-6",
    ]);
    expect(section(b, "prompt").text).toBe("Summarize my notes");
    // The prompt is copied at its section (mockup `task-scheduled`), not by a fourth act.
    expect(acts(b)).toEqual(["Run now", "Move…", "Cancel task"]);
    expect(section(b, "prompt").copy).toEqual({ key: "copy", label: "Copy", state: { allowed: true }, section: "prompt" });
    // The head in parts: when, the band of the hour, the deadline.
    expect(b.head.parts.map((p: any) => p.text ?? (p.band ? "band" : "mark"))).toEqual(["runs today 15:00", ...(b.head.band ? ["band"] : []), "must finish by today 23:59"]);
    // Cancel's undo is its action state's, the same object the row carries; the pane adds none of its own.
    const cancel = b.acts.find((a: any) => a.key === "cancel");
    expect(cancel).toEqual({ key: "cancel", label: "Cancel task", state: { allowed: true, undo: { line: "Cancelled “Task wait”.", kept: "Kept “Task wait”." } } });
    expect(cancel.state).toEqual(b.action_states.cancel);
    // No result, no conversation, no receipt for a task that has not run.
    expect(ids(b)).toEqual(["why", "prompt", "schedule", "from", "history", "details"]);
    expect(section(b, "history").lines).toEqual(["today 09:10 · Queued by an agent"]);
    expect(section(b, "details").folded).toBe(true);
    expect(section(b, "details").rows[0]).toEqual({ label: "Task", value: "wait", copy: true });
    clean(b);
  });

  it("a due task starts within 5 minutes; an exact pin says it was picked; position in its list", async () => {
    store.upsert(row("due", { scheduledFor: iso(T0 - MIN) }));
    store.upsert(row("pin", { scheduledFor: iso(paris("2026-12-05T16:30:00")), notBefore: iso(paris("2026-12-05T16:30:00")) }));
    expect((await view("due")).head.line).toBe("starts within 5 minutes · Anthropic · claude-sonnet-4-6");
    store.upsert(row("eve", { scheduledFor: iso(paris("2026-12-05T18:00:00")) }));
    store.upsert(row("tmw", { scheduledFor: iso(paris("2026-12-06T10:00:00")) }));
    // The place comes from the group the Agenda gave the row; the server counts and orders, the page sends no number.
    const pin = await view("pin", "&group=day:2026-12-05");
    expect(section(pin, "why").text).toBe("Why 16:30: you picked this exact time.");
    expect(pin.head.position).toEqual({ text: "2 of 3 today", previous: "due", next: "eve" });
    expect((await view("tmw", "&group=day:2026-12-06")).head.position).toEqual({ text: "1 of 1 tomorrow", previous: null, next: null });
    expect((await view("eve", "&group=hour:2026-12-05T18")).head.position).toEqual({ text: "1 of 1", previous: null, next: null });
    // Not in that group, an unknown group, or none named: no place.
    expect((await view("pin", "&group=day:2026-12-06")).head.position).toBeNull();
    expect((await view("pin", "&group=results")).head.position).toBeNull();
    expect((await view("pin", "&group=nowhere")).head.position).toBeNull();
    expect((await view("pin")).head.position).toBeNull();
    // A Needs you section: newest failure first, counted with all unread failures.
    store.upsert(row("f1", { status: "failed", error: "boom", completedAt: iso(T0 - MIN) }));
    store.upsert(row("f2", { status: "failed", error: "bang", completedAt: iso(T0 - HOUR) }));
    expect((await view("f2", "&group=failed")).head.position).toEqual({ text: "2 of 2 failed", previous: "f1", next: null });
  });

  it("a late task says late and why, as its row does; never 'starts within 5 minutes' (#343)", async () => {
    store.upsert(row("late", { scheduledFor: iso(T0 - 3 * HOUR) }));
    const b = await view("late");
    expect(b.head.line).toBe("late 3 h · Anthropic · claude-sonnet-4-6");
    expect(section(b, "why").text).toBe("Not started at its time.");
    off = true;
    const o = await view("late");
    expect(o.head.line).toBe("late 3 h · Anthropic · claude-sonnet-4-6");
    expect(section(o, "why").text).toBe("Tasks cannot run now: the background service is off.");
  });

  it("running Claude Code: the prompt hidden, no conversation, Cancel alone with the one line about Run now and Move", async () => {
    store.upsert(row("run", { status: "running", bodyJson: body("claude-code"), originCwd: "/Users/someone/river-studio", originSessionId: SESSION }));
    event("run", paris("2026-12-05T10:05:00"), "dispatched", "tick");
    const b = await view("run");
    expect([b.runner, b.head.state, b.head.line]).toEqual(["claude_code", "Running", "since 10:05 · 95 min · must finish by today 23:59"]);
    expect(section(b, "hidden").text).toBe("The prompt is hidden while the task runs. It shows here when the run ends.");
    expect(section(b, "conversation")).toBeUndefined();
    // Not three grey twins with one reason: Cancel, and the reason once as its line (mockup `task-running`).
    expect(acts(b)).toEqual(["Cancel task"]);
    expect(b.acts[0].state.note).toBe("Run now and Move are off while a task runs.");
    expect(b.acts[0].state.confirm.title).toBe("Cancel this task?");
    // The states themselves stay as the row menu reads them.
    expect(b.action_states.runNow).toEqual({ allowed: false, reason: "Run now and Move are off while a task runs." });
    expect(ids(b)).toEqual(["hidden", "from", "history", "details"].filter((x) => x !== "history" || section(b, "history")));
    const from = section(b, "from");
    expect(from.line).toBe("Queued today 09:10 in river-studio");
    expect(from.copy).toEqual({ text: `claude --resume ${SESSION}`, value: `cd /Users/someone/river-studio && claude --resume ${SESSION}` });
    expect(from.hint).toBe("Back to the session that queued this task: run this in a terminal.");
    clean(b);
  });

  it("running command: its last progress lines, and how many came after the last look", async () => {
    store.upsert(row("cmd", { status: "running", bodyJson: body("command", { command: { run: "make report", cwd: "/work/site", secrets: [], origin: "cli" } }) }));
    for (let i = 1; i <= 5; i++) event("cmd", T0 - (10 - i) * MIN, "progress", "tick", { line: `step ${i}`, seq: i });
    const b = await view("cmd", "&since=2");
    const p = section(b, "progress");
    expect(p.lines).toEqual(["step 1", "step 2", "step 3", "step 4", "step 5"]);
    expect([p.new_lines, p.seq]).toEqual(["3 new lines", 5]);
    expect(section(b, "command")).toEqual({ id: "command", title: "Command", command: "make report", more: null, folder: "/work/site" });
    expect(section(b, "hidden")).toBeUndefined();
  });

  it("in a provider batch: the batch sentence", async () => {
    store.upsert(row("batch", { status: "submitted", deadline: iso(paris("2026-12-07T09:00:00")) }));
    event("batch", paris("2026-12-05T09:10:00"), "dispatched", "tick");
    const b = await view("batch");
    expect([b.head.state, b.head.line]).toEqual(["In a provider batch", "sent 09:10 · answer by Mon 09:00"]);
    // Cancel first, then Run now and Move grey with their reason (mockup `task-batch`); Schedule before the Prompt.
    expect(acts(b)).toEqual(["Cancel task", "Run now (Already sent to the provider)", "Move… (Already sent to the provider)"]);
    expect(ids(b).indexOf("schedule")).toBeLessThan(ids(b).indexOf("prompt"));
    expect(section(b, "batch").text).toBe(
      "Anthropic runs this in its Batch service: about half the price, an answer within 24 hours. Tidegap checks for the answer every 5 minutes; nothing waits on you.",
    );
  });

  it("completed model task: the result first, the receipt in one sentence, the conversation with its reply box", async () => {
    // A key made for this test only, in the test's own folder.
    const key = loadOrCreateSigningKey({ privateKeyPath: join(dir, "signing-key") });
    store.upsert(
      row("done", {
        status: "completed",
        completedAt: iso(paris("2026-12-05T13:43:00")),
        originCwd: "/Users/someone/river-studio",
        originSessionId: SESSION,
        bodyJson: body("anthropic", { origin: { agent: "claude-code" } }),
        result: { text: "line one\nline two" },
        receipt: {
          taskId: "done",
          ranAt: iso(paris("2026-12-05T13:02:00")),
          region: "FR",
          estimatedCarbonGCo2: 2.3,
          actualCarbonGCo2: 2.1,
          deltaPct: -8.7,
          intensityGCo2PerKwh: 31,
          durationMs: 41 * MIN,
          totalTokens: 1234,
          gridSource: "entsoe",
        } as CarbonReceipt,
      }),
    );
    // Signed as the scheduler signs it: the mark is the verifier's outcome.
    store.upsert({ ...store.get("done")!, receipt: signReceipt(store.get("done")!.receipt!, key) });
    const b = await view("done");
    // The mockup's order: Result, then the conversation and its reply box, the receipt, From.
    expect(ids(b)).toEqual(["result", "conversation", "receipt", "from", "details"]);
    // The head: when and how long, the grams, the band of the hour, the verifier's mark.
    expect(b.head.line).toBe("ran today 13:02 · 41 min · 2.1 g CO₂e · signed ✓");
    expect(b.head.parts).toEqual([
      { text: "ran today 13:02 · 41 min" },
      { text: "2.1 g CO₂e" },
      { band: b.head.band },
      { mark: { text: "signed ✓", tone: "ok" } },
    ]);
    expect(b.head.band.word).toBe("very clean");
    expect(section(b, "result")).toMatchObject({ title: "Result", text: "line one\nline two", more: null });
    const receipt = section(b, "receipt");
    expect(receipt.text).toBe("Ran 13:02 in France (FR) at 31 g/kWh · 2.1 g CO₂e, 9% under the estimate");
    expect(receipt.mark).toEqual({ text: "signed ✓", tone: "ok" });
    expect(receipt.numbers.at(-1)).toEqual({ label: "Check it", value: "tidegap verify done", copy: true });
    // A signature field alone is no signature; a changed signed receipt says so.
    const signed = store.get("done")!.receipt!;
    store.upsert({ ...store.get("done")!, receipt: { ...signed, signerPublicKey: undefined } as CarbonReceipt });
    expect(section(await view("done"), "receipt").mark).toEqual({ text: "unsigned", tone: "muted" });
    store.upsert({ ...store.get("done")!, receipt: { ...signed, actualCarbonGCo2: 0.1 } });
    expect(section(await view("done"), "receipt").mark).toEqual({ text: "changed after it was signed", tone: "warn" });
    // A signer key the verifier cannot read: "not verified" in words, never an error for the whole pane.
    store.upsert({ ...store.get("done")!, receipt: { ...signed, signerPublicKey: "not-a-key" } as CarbonReceipt });
    const bad = await get("done");
    expect(bad.status).toBe(200);
    expect(section(bad.body as any, "receipt").mark).toEqual({ text: "not verified: its signature cannot be read", tone: "warn" });
    expect((bad.body as any).head.parts.at(-1)).toEqual({ mark: { text: "not verified: its signature cannot be read", tone: "warn" } });
    expect(receipt.numbers.find((n: any) => n.label === "Tokens").value).toBe("1,234");
    const conv = section(b, "conversation");
    expect(conv.title).toBe("Conversation · 1 turn");
    // The last answer is the Result above, not repeated.
    expect(conv.turns).toEqual([{ who: "You", role: "user", text: "Summarize my notes", more: null }]);
    expect(conv.reply).toMatchObject({ placeholder: "Reply to continue…", send: "Send", key: "⌘↵", state: { allowed: true }, sent: "Reply queued · starts within 5 minutes." });
    expect(section(b, "from").line).toBe("A Claude Code session in river-studio, today 09:10");
    expect(acts(b)).toEqual(["Reply", "Copy result", "Mark read"]);
    clean(b);
  });

  it("completed command task: output, no conversation, no token count", async () => {
    store.upsert(
      row("cmdok", {
        status: "completed",
        completedAt: iso(T0 - HOUR),
        bodyJson: body("command", { command: { run: "make report", cwd: "/work/site", secrets: [], origin: "cli" } }),
        result: { text: "built 3 pages" },
        receipt: { taskId: "cmdok", ranAt: iso(T0 - 2 * HOUR), region: "FR", estimatedCarbonGCo2: 0.1, intensityGCo2PerKwh: 40 } as never,
      }),
    );
    const b = await view("cmdok");
    expect(b.runner).toBe("command");
    expect(section(b, "output").text).toBe("built 3 pages");
    expect(section(b, "conversation")).toBeUndefined();
    expect(section(b, "result")).toBeUndefined();
    expect(section(b, "receipt").numbers.map((n: any) => n.label)).not.toContain("Tokens");
    expect(section(b, "receipt").mark).toEqual({ text: "unsigned", tone: "muted" });
    expect(acts(b)).toEqual(["Reply (A command has no conversation to answer.)", "Copy output", "Mark read"]);
    // A receipt without a measured value still has the forecast's estimate; with neither, no number.
    expect(b.head.line).toBe("ran today 09:40 · 0.1 g CO₂e · unsigned");
  });

  it("a long result shows 40 lines with the exact rest; full=result answers all of it", async () => {
    const text = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`).join("\n");
    store.upsert(row("long", { status: "completed", completedAt: iso(T0 - HOUR), result: { text: `${text}\u001b[31m` } }));
    const r = section(await view("long"), "result");
    expect(r.text.split("\n")).toHaveLength(40);
    expect(r.more).toEqual({ label: "Show all 100 lines", hidden: 60, full: "result" });
    const full = await view("long", "&full=result");
    expect(full.text.split("\n")).toHaveLength(100);
    expect(full.text).not.toContain("\u001b");
    expect(full.more).toBeNull();
    expect((await get("long", "&full=nothing")).status).toBe(404);
    // Copy of a cut section fetches the whole text first.
    expect((await view("long")).acts.find((a: any) => a.section === "result")).toMatchObject({ key: "copy", full: true });
  });

  it("line counts: a final newline starts no line; bidirectional overrides and line separators leave the text", async () => {
    const forty = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join("\n");
    store.upsert(row("fits", { status: "completed", completedAt: iso(T0 - HOUR), result: { text: `${forty}\n` } }));
    expect(section(await view("fits"), "result").more).toBeNull();
    store.upsert(row("one-over", { status: "completed", completedAt: iso(T0 - HOUR), result: { text: `${forty}\nline 41\n` } }));
    expect(section(await view("one-over"), "result").more).toEqual({ label: "Show all 41 lines", hidden: 1, full: "result" });
    store.upsert(row("bidi", { status: "completed", completedAt: iso(T0 - HOUR), result: { text: "abc\u202Edef\u2028ghi" } }));
    expect(section(await view("bidi"), "result").text).toBe("abcdef\nghi");
  });

  it("a long conversation turn is cut with its rest; full=turn:<n> answers it; a running prompt stays hidden", async () => {
    const long = Array.from({ length: 50 }, (_, i) => `ask ${i + 1}`).join("\n");
    store.upsert(row("talk", { status: "completed", completedAt: iso(T0 - HOUR), bodyJson: body("anthropic", { prompt: long }), result: { text: "answer" } }));
    const turn = section(await view("talk"), "conversation").turns[0];
    expect(turn.more).toEqual({ label: "Show all 50 lines", hidden: 10, full: "turn:0" });
    expect((await view("talk", "&full=turn:0")).text.split("\n")).toHaveLength(50);
    expect((await get("talk", "&full=turn:9")).status).toBe(404);
    store.upsert(row("busy", { status: "running" }));
    expect((await get("busy", "&full=prompt")).status).toBe(404);
  });

  it("failed model task: the plain sentence, tried twice, attempts, the provider's message folded", async () => {
    store.upsert(row("fail", { status: "failed", bodyJson: body("openai"), error: "429 Too Many Requests (after 2 attempts)", completedAt: iso(paris("2026-12-05T07:36:00")) }));
    event("fail", paris("2026-12-05T06:00:00"), "created", "cli");
    event("fail", paris("2026-12-05T07:06:00"), "attempt_failed", "tick", { attempt: 1, failure_class: "transient", error: "429 Too Many Requests" });
    event("fail", paris("2026-12-05T07:36:00"), "failed", "tick", { attempts: 2, failure_class: "transient" });
    const b = await view("fail");
    expect(ids(b).slice(0, 3)).toEqual(["failure", "attempts", "error"]);
    expect(section(b, "failure")).toMatchObject({
      sentence: "OpenAI refused the request: too many requests this minute.",
      help: "This limit clears in a minute or two. Retry runs the task within 5 minutes.",
      tried: "Tidegap tried twice, 30 minutes apart.",
    });
    expect(section(b, "attempts").lines).toEqual(["Attempt 1 · 07:06 · too many requests (temporary)", "Attempt 2 · 07:36 · too many requests (temporary)"]);
    expect(section(b, "error")).toMatchObject({ title: "The provider's message", folded: true, text: "429 Too Many Requests (after 2 attempts)" });
    // The head: when, after how many tries, who runs it (mockup `task-failed`); one Copy, of the error.
    expect(b.head.line).toBe("today 07:36 after 2 tries · OpenAI · claude-sonnet-4-6");
    expect(acts(b)).toEqual(["Retry", "Copy error", "Mark read"]);
    clean(b);
  });

  it("Retry and Reply while tasks cannot run: allowed, with what they do", async () => {
    off = true;
    store.upsert(row("fail", { status: "failed", error: "429 Too Many Requests", completedAt: iso(T0 - HOUR) }));
    store.upsert(row("done", { status: "completed", completedAt: iso(T0 - HOUR), result: { text: "ok" } }));
    expect((await view("fail")).action_states.retry).toEqual({
      allowed: true,
      note: "Tasks cannot run now: Retry queues it, and it starts once the background service runs.",
    });
    expect((await view("done")).action_states.reply).toEqual({ allowed: true, note: "Tasks cannot run now: the reply waits until the background service runs." });
  });

  it("failed command: Run again asks with the command and folder; its last line", async () => {
    store.upsert(
      row("cmdfail", {
        status: "failed",
        bodyJson: body("command", { command: { run: "make report", cwd: "/work/site", secrets: [], origin: "cli" } }),
        error: "command exited with code 2; stderr: make: *** [report] Error 2",
        completedAt: iso(T0 - HOUR),
      }),
    );
    const b = await view("cmdfail");
    expect(section(b, "failure")).toMatchObject({ sentence: "The command stopped with exit code 2.", help: "Its last line: “make: *** [report] Error 2”" });
    const retry = b.acts.find((a: any) => a.key === "retry");
    expect(retry.label).toBe("Run again…");
    expect(retry.state.confirm).toMatchObject({ title: "Run the command again?", go: "Run again", command: "make report", folder: "/work/site" });
    expect(section(b, "conversation")).toBeUndefined();
  });

  it("failed job run: no Retry; one line says the next try and the failure count; Open job and Run the job now", async () => {
    const job: JobRecord = {
      jobId: "job1",
      title: "Nightly report",
      status: "active",
      cadence: { kind: "daily" },
      timeZone: "Europe/Paris",
      template: { runner: "prompt", prompt: "p", provider: "claude-code", tools: "files" },
      caps: { ...DEFAULT_JOB_CAPS },
      notify: "every_run",
      originHost: "cli",
      createdAt: iso(T0 - DAY),
      updatedAt: iso(T0 - DAY),
      revision: 1,
      nextSeq: 2,
      consecutiveFailures: 1,
      retryUsed: 0,
      lastTaskId: "jobrun",
      pendingTaskId: "next",
    };
    store.insertJob(job);
    store.upsert(row("jobrun", { status: "failed", jobId: "job1", error: "fetch failed", completedAt: iso(paris("2026-12-05T02:10:00")) }));
    store.upsert(row("next", { jobId: "job1", scheduledFor: iso(paris("2026-12-06T05:42:00")), deadline: iso(paris("2026-12-06T08:00:00")) }));
    const b = await view("jobrun");
    expect(b.job_run).toBe(true);
    expect(b.action_states.retry).toEqual({ allowed: false, reason: "The job retries its runs. Next try tomorrow 05:42." });
    {
      expect(b.action_note).toBe(
        "No Retry on a job's run: the job retries by itself. Next try tomorrow 05:42, before 08:00. This is failure 1 of 3; after 3 in a row the job pauses itself.",
      );
      // A job's run has no Retry (never applicable): Open job and Run the job now in its place (mockup `task-job-run`).
      expect(acts(b)).toEqual(["Open job", "Run the job now", "Copy error", "Mark read"]);
      // The help never offers a Retry the run does not have.
      expect(section(b, "failure").help).toBe("This is not your task's fault; it often clears within minutes.");
      expect(b.acts.find((a: any) => a.key === "run_job_now")).toMatchObject({ label: "Run the job now", state: { allowed: true } });
      expect(section(b, "from").line).toBe("A run of the job “Nightly report”, today 09:10");
    }
    // A job's run takes its time limit from the job: the help says where to raise it.
    store.upsert(row("jobrun", { status: "failed", jobId: "job1", error: "claude-code: timed out after 600s", completedAt: iso(paris("2026-12-05T02:10:00")) }));
    expect(section(await view("jobrun"), "failure").help).toBe("Raise the time limit in the job's form, or ask for less in one run.");
    store.upsert(row("jobrun", { status: "failed", jobId: "job1", error: "fetch failed", completedAt: iso(paris("2026-12-05T02:10:00")) }));
    // The row menu, read when it opens: the same states, and the same Run the job now as the pane.
    const menu = (await view("jobrun", "&menu=1")).menu as any[];
    expect(menu.map((m) => [m.key, m.label, m.shortcut, m.state.allowed ? (m.hint ?? null) : m.state.reason])).toEqual([
      ["open", "Open", "↵", null],
      ["retry", "Retry", null, "The job retries its runs. Next try tomorrow 05:42."],
      ["run_job_now", "Run the job now", null, null],
      ["open_job", "Open job “Nightly report”", null, null],
      ["copyTitle", "Copy title", null, null],
      ["markRead", "Mark read", "u", null],
      ["dismiss", "Dismiss", "⌫", null],
    ]);
    // A run that starts within 5 minutes: the job's Run now is grey with its reason, in the pane and the menu alike.
    store.upsert(row("next", { jobId: "job1", scheduledFor: iso(T0 + 2 * MIN), deadline: iso(paris("2026-12-06T08:00:00")) }));
    const grey = { allowed: false, reason: "A run already starts at 11:42, within 5 minutes." };
    expect((await view("jobrun")).acts.find((a: any) => a.key === "run_job_now").state).toEqual(grey);
    expect(((await view("jobrun", "&menu=1")).menu as any[]).find((m) => m.key === "run_job_now").state).toEqual(grey);
  });

  it("the row menu on request: a series' run with its hint, a command task with the command to copy", async () => {
    store.upsert(row("ser", { repeat: "daily", seriesId: "s" }));
    const menu = (await view("ser", "&menu=1")).menu as any[];
    expect(menu.map((m) => [m.key, m.label, m.shortcut, m.hint ?? null])).toEqual([
      ["open", "Open", "↵", null],
      ["runNow", "Run now", "n", null],
      ["later", "Move…", "m", null],
      ["copyTitle", "Copy title", null, null],
      ["cancel", "Cancel this run", "c", null],
      ["stopSeries", "Stop series…", "⇧C", "Asks first. Ends the daily repeat."],
    ]);
    expect(menu.find((m) => m.key === "copyTitle").copy).toBe("Task ser");
    // The pane labels the same Cancel the same way.
    expect((await view("ser")).acts.find((a: any) => a.key === "cancel").label).toBe("Cancel this run");
  });

  it("cancelled: by whom and when, nothing ran", async () => {
    store.upsert(row("gone", { status: "cancelled", completedAt: iso(paris("2026-12-05T11:06:00")) }));
    event("gone", paris("2026-12-05T11:06:00"), "cancelled", "page");
    const b = await view("gone");
    expect(b.head.line).toBe("by you on this page, today 11:06 · nothing ran, no carbon");
    expect(b.action_note).toMatch(/^Run now, Move, Retry and Reply are gone/);
    expect(acts(b)).toEqual(["Copy prompt"]);
  });

  it("attachments: previewable, expired, not attached; Save by host", async () => {
    store.upsert(
      row("files", {
        status: "completed",
        completedAt: iso(T0 - HOUR),
        result: {
          text: "see files",
          attachments: [
            { name: "chart.png", type: "image/png", bytes: 2048, file: "1.png" },
            { name: "old.csv", type: "text/csv", bytes: 10, file: "2.csv" },
          ],
          attachmentsSkipped: [{ name: "movie.mov", reason: "this file type is not kept" }],
        },
      }),
    );
    mkdirSync(join(dir, "attachments", "files"), { recursive: true });
    writeFileSync(join(dir, "attachments", "files", "1.png"), "png");
    const items = section(await view("files"), "attachments").items;
    const files = section(await view("files"), "attachments");
    expect(files.title).toBe("Attachments · 3");
    // Kind and size (mockup `task-completed`: "PNG · 84 KB").
    expect(items.map((i: any) => [i.name, i.size, i.image, i.path, i.line])).toEqual([
      ["chart.png", "PNG · 2 KB", true, "/api/tasks/files/attachments/1", null],
      ["old.csv", "CSV · 10 B", false, null, "Expired: files are kept 30 days"],
      ["movie.mov", "", false, null, "Not attached: this file type is not kept"],
    ]);
    expect(items[0].acts.map((a: any) => a.key)).toEqual(["open_file", "save_file"]);
    expect(items[0].save_name).toBe("chart.png");
    ctx.caller = "macos";
    ctx.userAgent = "Mozilla/5.0 AppleWebKit/605.1.15 TidegapMac/0.32.0";
    const mac = section(await view("files"), "attachments").items[0];
    // One Open: the design names no other target for "Open in browser" than the one Open opens.
    expect(mac.acts.map((a: any) => [a.key, a.state])).toEqual([
      ["open_file", { allowed: true }],
      ["save_file", { allowed: false, reason: "Saving works in the browser" }],
    ]);
    ctx.userAgent = "Mozilla/5.0 AppleWebKit/605.1.15 TidegapMac/0.33.0 (downloads)";
    // The Mac window that saves opens no new tab: Open is grey with its reason, Save does the work.
    expect(section(await view("files"), "attachments").items[0].acts.map((a: any) => [a.key, a.state])).toEqual([
      ["open_file", { allowed: false, reason: "Open works in a browser. Here, use Save." }],
      ["save_file", { allowed: true }],
    ]);
    expect(attachmentOpenState(undefined)).toEqual({ allowed: true });
    expect(attachmentOpenState("Mozilla/5.0 AppleWebKit/605.1.15 TidegapMac/0.32.0")).toEqual({ allowed: true });
    expect(attachmentSaveState("page", undefined)).toEqual({ allowed: true });
    expect(attachmentSaveState("page", "TidegapMac/0.32.0")).toEqual({ allowed: false, reason: "Saving works in the browser" });
  });

  it("open=1 marks an unread result read once; the stream hears of it once", async () => {
    store.upsert(row("new", { status: "completed", completedAt: iso(T0 - HOUR), result: { text: "ok" } }));
    const first = await get("new", "&open=1");
    expect((first.body as any).marked_read).toBe(true);
    expect((first.body as any).head.unread).toBe(false);
    expect(first.changedIds).toEqual(["new"]);
    const second = await get("new", "&open=1");
    expect((second.body as any).marked_read).toBe(false);
    expect(second.changedIds).toBeUndefined();
    // Without open=1 nothing is marked.
    store.upsert(row("other", { status: "failed", error: "x", completedAt: iso(T0 - HOUR) }));
    expect((await view("other")).head.unread).toBe(true);
  });

  it("open=1 from a list: the place is read before the task is marked read, so a new result knows its neighbours", async () => {
    store.upsert(row("r1", { status: "completed", completedAt: iso(T0 - MIN), result: { text: "one" } }));
    store.upsert(row("r2", { status: "completed", completedAt: iso(T0 - 2 * MIN), result: { text: "two" } }));
    store.upsert(row("r3", { status: "completed", completedAt: iso(T0 - 3 * MIN), result: { text: "three" } }));
    const opened = await view("r2", "&open=1&group=results");
    expect(opened.marked_read).toBe(true);
    expect(opened.head.position).toEqual({ text: "2 of 3 new results", previous: "r1", next: "r3" });
    // Read now, it has left "New results": Next opens the next one still unread, which counts the rest.
    expect((await view("r3", "&open=1&group=results")).head.position).toEqual({ text: "2 of 2 new results", previous: "r1", next: null });
  });

  it("the head's title in full, cleaned: rows keep the cut one", async () => {
    const long = `Summarize ${"the very long thread about release planning ".repeat(5)}`.trim();
    store.upsert(row("long-title", { title: undefined, bodyJson: body("anthropic", { prompt: `${long}\nsecond line` }) }));
    const b = await view("long-title");
    expect(b.head.title).toBe(long);
    expect(b.head.title.length).toBeGreaterThan(80);
    store.upsert(row("bidi-title", { title: "Pay \u202Eexe.fdp\u0007 invoice" }));
    expect((await view("bidi-title")).head.title).toBe("Pay exe.fdp invoice");
    // A redaction list that is not all strings is not given: the default patterns apply, as on the receipt.
    const key = `sk-${"a".repeat(24)}`;
    store.upsert(row("redact-title", { title: undefined, bodyJson: body("anthropic", { prompt: `key ${key} and 7`, redact_in_receipt: [7] }) }));
    expect((await view("redact-title")).head.title).toBe("key [REDACTED] and 7");
    // A title is bounded: 300 characters at most.
    store.upsert(row("huge-title", { title: "x".repeat(5000) }));
    expect((await view("huge-title")).head.title).toHaveLength(300);
  });

  it("a reply: its why line while it waits, due or not; the toast when it is taken", async () => {
    store.upsert(row("parent", { status: "completed", completedAt: iso(T0 - HOUR), result: { text: "Which first?" } }));
    store.upsert(row("child", { parentTaskId: "parent", scheduledFor: iso(T0 - MIN) }));
    const b = await view("child");
    expect(section(b, "why").text).toBe("A reply runs at the next check, not at a clean hour: you are waiting for it.");
    expect(b.head.line).toBe("starts within 5 minutes · Anthropic · claude-sonnet-4-6");
    off = true;
    expect(section(await view("parent"), "conversation").reply.sent).toBe("Reply queued · it starts once the background service runs.");
  });

  it("attachment names from the run stay text: no folder parts in the saved name, control and bidi characters out, the design's skip words", async () => {
    store.upsert(
      row("odd", {
        status: "completed",
        completedAt: iso(T0 - HOUR),
        result: {
          text: "files",
          attachments: [{ name: "../../x\u202E\u0007.png", type: "image/png", bytes: 3, file: "1.png" }],
          attachmentsSkipped: [{ name: "clip.mov", reason: "unknown type" }],
        },
      }),
    );
    mkdirSync(join(dir, "attachments", "odd"), { recursive: true });
    writeFileSync(join(dir, "attachments", "odd", "1.png"), "png");
    const items = section(await view("odd"), "attachments").items;
    expect(items[0].name).not.toMatch(/[\u0000-\u001f\u202E]/);
    expect(items[0].save_name).toBe("_.._x.png");
    expect(items[0].save_name).not.toMatch(/[\\/]/);
    expect(items[1].line).toBe("Not attached: this file type is not kept");
  });

  it("an unknown id: 404 with the words of the missing pane", async () => {
    const res = await get("nope");
    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ title: "This task is not here.", line: "It may have been removed, or the link comes from another Tidegap setup." });
    expect((res.body as any).acts[0].label).toBe("Back to the Agenda");
  });

  it("answers the page and the Mac app, never an extension; untrusted text stays text", async () => {
    store.upsert(row("x", { status: "completed", completedAt: iso(T0 - HOUR), result: { text: "<img src=x onerror=alert(1)>" } }));
    expect(section(await view("x"), "result").text).toBe("<img src=x onerror=alert(1)>");
    ctx.caller = "extension";
    expect((await get("x")).status).toBe(403);
    expect(machine()).toMatch(/Mac|computer/);
  });
});
