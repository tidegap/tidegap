/** What the readers say of the run slots: the live runs, and why a due task waits. */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { assessReadiness, oldestTickRun, RUN_REGISTER_META_KEY, runWaitFields, runWaitLines, runWaits, TaskStore, type RunLimitSettings, type TaskRecord } from "../src/index.js";

const NOW = new Date("2026-11-05T12:00:00.000Z");
const min = (n: number) => new Date(NOW.getTime() + n * 60_000).toISOString();
const SETTINGS: RunLimitSettings = { values: {}, ignored: [] };
const OWNER = { id: "tick-a", pid: 4242 };

let dir: string;
let store: TaskStore;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tidegap-waits-"));
  store = new TaskStore({ dbPath: join(dir, "q.db") });
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const COMMAND = { type: "provider_call", provider: "command", model: "none", prompt: "" };

function due(taskId: string, over: Partial<TaskRecord<unknown>> = {}): void {
  store.upsert({ taskId, status: "scheduled", enqueuedAt: min(-60), scheduledFor: min(-5), region: "GB", bodyJson: JSON.stringify(COMMAND), ...over });
}

/** A run of this version: claimed, so it has its entry in the register. */
function live(taskId: string, over: Partial<TaskRecord<unknown>> & { long?: boolean } = {}): void {
  const { long = false, ...row } = over;
  due(taskId, row);
  const claim = store.claimRun(taskId, {
    owner: OWNER,
    now: NOW.getTime(),
    describe: () => ({ ...(row.originCwd ? { project: row.originCwd } : {}), long, event: { kind: "dispatched", actor: "tick", details: { tick: OWNER } } }),
  });
  expect(claim.claimed).toBe(true);
}

const waits = (total: number) => runWaits(store, { now: NOW, total, limits: () => SETTINGS });
const text = (total: number, id: string) => waits(total).waiting.get(id)?.text;

describe("runWaits", () => {
  it("says for each due task which slot is missing, with the reasons of the claim", () => {
    live("a", { originCwd: "/p" });
    due("t", { originCwd: "/p" });
    due("later", { scheduledFor: min(5) });
    expect(text(1, "t")).toBe("waits for a run slot: 1 of 1 in use");
    expect(text(1, "later")).toBeUndefined();
    live("b", { originCwd: "/p" });
    expect(text(6, "t")).toBe("waits for a run slot: this project uses 2 of 2");
    due("other", { originCwd: "/q" });
    expect(text(6, "other")).toBeUndefined();
  });

  it("counts long runs by the limits the task would get now", () => {
    for (const p of ["/a", "/b", "/c", "/d"]) live(`run${p}`, { originCwd: p, long: true });
    due("long", { originCwd: "/e", bodyJson: JSON.stringify({ ...COMMAND, caps: { commandTimeoutMs: "none", capsVersion: 2 } }) });
    due("short", { originCwd: "/e" });
    expect(text(6, "long")).toBe("waits for a run slot: 4 of 4 long runs in use");
    expect(text(6, "short")).toBeUndefined();
  });

  it("a cancelled task whose run has not stopped still uses its slot, and is named as stopping", () => {
    live("a");
    due("t");
    expect(waits(1).stopping.size).toBe(0);
    store.upsert({ ...store.get("a")!, status: "cancelled" });
    expect([...waits(1).stopping]).toEqual(["a"]);
    expect(text(1, "t")).toBe("waits for a run slot: 1 of 1 in use");
  });

  it("names the deadline problem only past the deadline, with the runs in the way, oldest first", () => {
    live("old");
    live("new");
    due("t", { deadline: min(1) });
    expect(waits(2).overdue).toEqual({ tasks: [], runs: [] });
    due("t", { deadline: min(-1) });
    due("window", { deadline: min(-1), deadlineKind: "quota_reset", quotaProvider: "claude" });
    expect(waits(2).overdue).toEqual({ tasks: ["t"], runs: ["old", "new"] });
  });

  it("only a run whose end frees a slot for the task is in the way", () => {
    live("elsewhere", { originCwd: "/q" });
    live("one", { originCwd: "/p" });
    live("two", { originCwd: "/p" });
    due("t", { originCwd: "/p", deadline: min(-1) });
    expect(waits(6).overdue.runs).toEqual(["one", "two"]);
  });

  it("with `rows`: the waits of these rows only, and no list of the ledger", () => {
    live("a");
    for (const id of ["t", "u"]) due(id);
    const list = store.list.bind(store);
    store.list = () => {
      throw new Error("listed the ledger");
    };
    const some = runWaits(store, { now: NOW, total: 1, limits: () => SETTINGS, rows: [store.get("t")!, store.get("a")!] });
    store.list = list;
    expect([...some.waiting.keys()]).toEqual(["t"]);
    expect(runWaitFields(some, "t")).toEqual({ waits: "waits for a run slot: 1 of 1 in use" });
    expect(runWaitFields(some, "a")).toEqual({});
  });

  it("no live run: nothing waits; a register that cannot be read gives no reason", () => {
    due("t");
    expect(waits(1).waiting.size).toBe(0);
    store.setMeta(RUN_REGISTER_META_KEY, "not json");
    expect(waits(1)).toMatchObject({ total: 1, live: [], overdue: { tasks: [] } });
    expect(waits(1).waiting.size).toBe(0);
  });

  it("says the waits of the queue in one line per reason", () => {
    live("a", { originCwd: "/p" });
    due("t", { originCwd: "/p" });
    expect(runWaitLines(waits(1))).toEqual(["1 due task waits for a run slot: 1 of 1 in use"]);
    due("u", { originCwd: "/p" });
    expect(runWaitLines(waits(1))).toEqual(["2 due tasks wait for a run slot: 1 of 1 in use"]);
    live("b", { originCwd: "/p" });
    expect(runWaitLines(waits(6))).toEqual(["2 due tasks wait for a run slot: their project uses 2 of 2"]);
  });
});

describe("readiness beside live runs", () => {
  const assess = (now: Date, total = 1) =>
    assessReadiness({ daemon: "loaded", lastTickAt: now, runners: null, pendingByProvider: {}, now, oldestRun: oldestTickRun(store), waits: runWaits(store, { now, total, limits: () => SETTINGS }) });
  const hours = new Date(NOW.getTime() + 3 * 3_600_000);

  it("a long live run of this version beside a due task is no long_run; the wait is a note", () => {
    live("a");
    due("t");
    const r = assess(hours);
    expect(r.problems).toEqual([]);
    expect(r.ready).toBe(true);
    expect(r.notes).toEqual(["1 due task waits for a run slot: 1 of 1 in use"]);
    expect(r.slots).toEqual({ total: 1, in_use: 1, waiting: 1 });
  });

  it("a run that the tick of an older version holds (no register entry) is long_run", () => {
    due("a", { status: "running" });
    store.recordEvent("a", { kind: "dispatched", actor: "tick", details: { tick: OWNER } });
    due("t");
    expect(assess(new Date(Date.now() + 3_600_000)).problems.map((p) => p.code)).toEqual(["long_run"]);
  });

  it("slots_full past the deadline and not before: the runs in the way and the cancel command, no waiting time", () => {
    live("old");
    due("t", { deadline: min(30) });
    expect(assess(NOW).problems).toEqual([]);
    const r = assess(hours);
    expect(r.problems).toEqual([
      { code: "slots_full", message: "Task t is past its deadline, and no run slot is free: old runs now.", fix: "tidegap queue cancel old", tasks: 1, task_id: "old" },
    ]);
    expect(r.line).toBe("Task t is past its deadline, and no run slot is free: old runs now. Run `tidegap queue cancel old`.");
  });

  it("slots_full counts the tasks, names at most 5 runs, and comes before no_runner", () => {
    for (let i = 1; i <= 7; i++) live(`r${i}`);
    due("t", { deadline: min(-1) });
    due("u", { deadline: min(-1) });
    const r = assessReadiness({
      daemon: "loaded",
      lastTickAt: NOW,
      runners: { providers: [], unknown: [], source: "snapshot" },
      pendingByProvider: { openai: 1 },
      now: NOW,
      waits: waits(7),
    });
    expect(r.problems.map((p) => p.code)).toEqual(["slots_full", "no_runner"]);
    expect(r.problems[0]!.message).toBe("2 tasks are past their deadline, and no run slot is free: r1, r2, r3, r4, r5 and 2 more run now.");
  });

  it("a host that did not read the slots says nothing of them", () => {
    expect(assessReadiness({ daemon: "loaded", lastTickAt: NOW, runners: null, pendingByProvider: {}, now: NOW })).not.toHaveProperty("slots");
  });
});
