/**
 * Task visibility (v0.17) through the REAL MCP handlers: titles, origin,
 * quota_reset deadlines, mark-read on single-task status, last_tick_at.
 */

import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  assessReadiness,
  loadQuotaResetConfig,
  mockGridFeed,
  noRunWaits,
  pendingProvidersFromStore,
  type Readiness,
  readTickRunners,
  resolveQuotaDeadline,
  runnersFromSnapshot,
  runWaits,
  Scheduler,
  snapshotIsFresh,
  TaskStore,
  type TaskStatus,
  TICK_RUNNERS_META_KEY,
} from "@tidegap/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createEbbServer, formatQueueSummary, ledgerReadiness, readinessReplyLine } from "../src/server.js";

// A safety net, not a measure: tests seed up to 700 rows, 0.4 s alone and over 5 s on a loaded machine.
vi.setConfig({ testTimeout: 30_000 });

type TextResult = { content: Array<{ type: string; text: string }>; isError?: boolean };

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

function tmp(): { dbPath: string; configPath: string } {
  const dir = mkdtempSync(join(tmpdir(), "tidegap-mcp-visibility-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return { dbPath: join(dir, "queue.db"), configPath: join(dir, "config") };
}

async function connect(dbPath: string | undefined, quotaConfigPath: string) {
  const built = createEbbServer({ feed: mockGridFeed(), dbPath, quotaConfigPath });
  const client = new Client({ name: "visibility-test", version: "0.0.0" });
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([built.server.connect(serverTransport), client.connect(clientTransport)]);
  cleanups.push(() => {
    try {
      built.scheduler.shutdown();
    } catch {
      /* already closed */
    }
  });
  const call = async (name: string, args: Record<string, unknown>) =>
    (await client.callTool({ name, arguments: args })) as TextResult;
  return { ...built, client, call };
}

const text = (r: TextResult) => r.content.map((c) => c.text).join("\n");
const inSixHours = () => new Date(Date.now() + 6 * 3_600_000).toISOString();

describe("schedule_task with deadline_kind quota_reset", () => {
  it("resolves the deadline from the one configured label and stores kind, label, title, origin", async () => {
    const { dbPath, configPath } = tmp();
    writeFileSync(configPath, "TIDEGAP_QUOTA_RESET_CLAUDE=mon 10:00 UTC\nTIDEGAP_QUOTA_MARGIN_H_CLAUDE=3\n");
    const { call } = await connect(dbPath, configPath);
    const expected = resolveQuotaDeadline(
      loadQuotaResetConfig({ path: configPath }).claude!,
      new Date(),
    ).deadline.toISOString();
    const result = await call("schedule_task", {
      prompt: "Weekly digest\nof everything",
      deadline_kind: "quota_reset",
      region: "US-CAL-CISO",
    });
    expect(result.isError).toBeFalsy();
    expect(text(result)).toMatch(/deadline_kind: quota reset \(claude\), reset_at .*, margin_h 3/);
    const store = new TaskStore({ dbPath });
    const [row] = store.list();
    expect(row!.deadline).toBe(expected);
    expect(row!.deadlineKind).toBe("quota_reset");
    expect(row!.quotaProvider).toBe("claude");
    expect(row!.title).toBe("Weekly digest");
    expect(row!.originHost).toBe("mcp");
    store.close();
  });

  it("with two labels and no quota_provider returns an error naming both and persists nothing", async () => {
    const { dbPath, configPath } = tmp();
    writeFileSync(
      configPath,
      "TIDEGAP_QUOTA_RESET_CLAUDE=mon 10:00 UTC\nTIDEGAP_QUOTA_RESET_CODEX=fri 09:00 UTC\n",
    );
    const { call } = await connect(dbPath, configPath);
    const result = await call("schedule_task", { prompt: "p", deadline_kind: "quota_reset" });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/claude, codex/);
    const store = new TaskStore({ dbPath });
    expect(store.list()).toHaveLength(0);
    store.close();
  });

  it("without deadline and without quota_reset fails", async () => {
    const { dbPath, configPath } = tmp();
    const { call } = await connect(dbPath, configPath);
    const result = await call("schedule_task", { prompt: "p" });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/deadline is required/);
  });

  it("update_deadline turns a quota_reset task into an absolute one", async () => {
    const { dbPath, configPath } = tmp();
    writeFileSync(configPath, "TIDEGAP_QUOTA_RESET_CLAUDE=mon 10:00 UTC\n");
    const { call } = await connect(dbPath, configPath);
    await call("schedule_task", { prompt: "p", deadline_kind: "quota_reset" });
    const store = new TaskStore({ dbPath });
    const taskId = store.list()[0]!.taskId;
    const result = await call("update_deadline", { task_id: taskId, deadline: inSixHours() });
    expect(result.isError).toBeFalsy();
    expect(store.get(taskId)!.deadlineKind).toBe("absolute");
    expect(store.get(taskId)!.quotaProvider).toBeUndefined();
    store.close();
  });
});

describe("check_queue_status and read state", () => {
  function seedCompleted(dbPath: string): void {
    const store = new TaskStore({ dbPath });
    store.upsert({
      taskId: "done-1",
      status: "completed",
      enqueuedAt: "2026-10-10T00:00:00.000Z",
      completedAt: "2026-10-10T01:00:00.000Z",
      region: "DE",
      title: "Summarize the report",
      originHost: "mcp",
      originCwd: "/work/project",
      bodyJson: JSON.stringify({
        type: "provider_call",
        provider: "anthropic",
        model: "claude-sonnet-4-5",
        prompt: "Summarize the report\nin three bullets",
      }),
      result: { text: "three bullets" },
    });
    store.setMeta("last_tick_at", "2026-10-10T01:00:00.000Z");
    store.close();
  }

  it("single-task mode prints title, origin and prompt, and marks the task read", async () => {
    const { dbPath, configPath } = tmp();
    seedCompleted(dbPath);
    const { call } = await connect(dbPath, configPath);
    const store = new TaskStore({ dbPath });

    const list = await call("check_queue_status", {});
    expect(text(list)).toMatch(/last_tick_at: 2026-10-10T01:00:00.000Z/);
    expect(text(list)).toMatch(/done-1 .*\| Summarize the report/);
    expect(store.get("done-1")!.readAt).toBeUndefined();

    const one = text(await call("check_queue_status", { task_id: "done-1" }));
    expect(one).toMatch(/^title: Summarize the report$/m);
    expect(one).toMatch(/^origin: mcp \(\/work\/project\)$/m);
    expect(one).toMatch(/^deadline_kind: absolute$/m);
    expect(one).toMatch(/^prompt: Summarize the report\nin three bullets$/m);
    expect(one).toMatch(/^read_at: /m);
    expect(store.get("done-1")!.readAt).toBeDefined();
    store.close();
  });

  it("marks read a task this session scheduled and another process completed", async () => {
    const { dbPath, configPath } = tmp();
    const { call } = await connect(dbPath, configPath);
    const scheduled = text(
      await call("schedule_task", {
        prompt: "Nightly digest",
        deadline: inSixHours(),
        region: "US-CAL-CISO",
      }),
    );
    const taskId = /task_id: (\S+)/.exec(scheduled)![1]!;
    // `tidegap tick` finishes the row in its own process; this server still
    // holds the scheduled record in memory.
    const other = new TaskStore({ dbPath });
    const row = other.get(taskId)!;
    other.upsert({
      ...row,
      status: "completed",
      completedAt: new Date().toISOString(),
      result: { text: "done" },
    });

    const one = text(await call("check_queue_status", { task_id: taskId }));
    expect(one).toMatch(/^status: completed$/m);
    expect(one).toMatch(/^read_at: /m);
    expect(other.get(taskId)!.readAt).toBeDefined();
    other.close();
  });
});

describe("ui v2: reply_task, cancel series, repeat and session id", () => {
  async function completedTask(dbPath: string, configPath: string) {
    const built = await connect(dbPath, configPath);
    const r = await built.call("schedule_task", {
      prompt: "Summarize the PRs",
      deadline: inSixHours(),
      region: "DE",
    });
    const id = /task_id: (\S+)/.exec(text(r))![1]!;
    built.scheduler.runNow(id);
    await built.scheduler.tick({
      anthropic: {
        provider: "anthropic",
        ready: true,
        async dispatch(model: string) {
          return { text: "three PRs", model, provider: "anthropic", raw: null };
        },
      },
    });
    return { ...built, id };
  }

  it("reply_task on a completed task returns a child id with the parent link", async () => {
    const { dbPath, configPath } = tmp();
    const { call, id } = await completedTask(dbPath, configPath);
    const r = await call("reply_task", { task_id: id, text: "and the issues?" });
    expect(r.isError).toBeFalsy();
    const childId = /task_id: (\S+)/.exec(text(r))![1]!;
    expect(text(r)).toContain(`parent_task_id: ${id}`);
    const store = new TaskStore({ dbPath });
    const child = store.get(childId)!;
    expect(child.parentTaskId).toBe(id);
    expect(JSON.parse(child.bodyJson!).messages).toHaveLength(2);
    store.close();
    const detail = await call("check_queue_status", { task_id: id });
    expect(text(detail)).toContain(`children: ${childId}`);
  });

  it("reply_task on a failed task returns an error naming the rule", async () => {
    const { dbPath, configPath } = tmp();
    const { call, scheduler } = await connect(dbPath, configPath);
    const r = await call("schedule_task", { prompt: "x", deadline: inSixHours(), region: "DE" });
    const id = /task_id: (\S+)/.exec(text(r))![1]!;
    scheduler.runNow(id);
    await scheduler.tick({});
    const reply = await call("reply_task", { task_id: id, text: "again" });
    expect(reply.isError).toBe(true);
    expect(text(reply)).toMatch(/is failed; only completed provider-call tasks accept a reply/);
  });

  it("stores a real session id and drops an unsubstituted placeholder", async () => {
    const { dbPath, configPath } = tmp();
    const { call } = await connect(dbPath, configPath);
    const ok = await call("schedule_task", {
      prompt: "a",
      deadline: inSixHours(),
      region: "DE",
      origin_session_id: "3f2a0c1e-1234-4abc-9def-0123456789ab",
    });
    expect(text(ok)).toMatch(/resume: cd .* && claude --resume 3f2a0c1e-1234-4abc-9def-0123456789ab/);
    await call("schedule_task", {
      prompt: "b",
      deadline: inSixHours(),
      region: "DE",
      origin_session_id: "${CLAUDE_SESSION_ID}",
    });
    const store = new TaskStore({ dbPath });
    const rows = store.list();
    expect(rows.find((r) => r.title === "a")?.originSessionId).toBe(
      "3f2a0c1e-1234-4abc-9def-0123456789ab",
    );
    expect(rows.find((r) => r.title === "b")?.originSessionId).toBeUndefined();
    store.close();
  });

  it("a quota_reset task is a one-off by default; repeat weekly opts in; cancel series ends it", async () => {
    const { dbPath, configPath } = tmp();
    writeFileSync(configPath, "TIDEGAP_QUOTA_RESET_CLAUDE=mon 10:00 UTC\n");
    const { call } = await connect(dbPath, configPath);
    await call("schedule_task", { prompt: "one-off", deadline_kind: "quota_reset", region: "DE" });
    const weekly = await call("schedule_task", {
      prompt: "limits",
      deadline_kind: "quota_reset",
      repeat: "weekly",
      region: "DE",
    });
    expect(text(weekly)).toMatch(/repeat: weekly \(series /);
    const id = /task_id: (\S+)/.exec(text(weekly))![1]!;
    const store = new TaskStore({ dbPath });
    expect(store.list().find((r) => r.title === "one-off")?.repeat ?? "none").toBe("none");
    const cancelled = await call("cancel_task", { task_id: id, series: true });
    expect(text(cancelled)).toContain("ended");
    expect(store.get(id)?.repeat).toBe("none");
    expect(store.get(`${id}~2`)).toBeUndefined();
    store.close();
  });
});

describe("check_queue_status summary: open tasks and the 20 newest finished", () => {
  /** `open` scheduled tasks spread among `finished` completed ones, one minute apart. */
  function seed(dbPath: string, open: number, finished: number): void {
    const store = new TaskStore({ dbPath });
    const total = open + finished;
    const openAt = new Set(Array.from({ length: open }, (_, k) => Math.floor((k * total) / open)));
    for (let i = 0; i < total; i++) {
      const isOpen = openAt.has(i);
      store.upsert({
        taskId: `t-${String(i).padStart(4, "0")}`,
        status: isOpen ? "scheduled" : "completed",
        enqueuedAt: new Date(Date.UTC(2026, 10, 1, 0, i)).toISOString(),
        region: "DE",
        ...(isOpen ? {} : { completedAt: new Date(Date.UTC(2026, 10, 2, 0, i)).toISOString() }),
        ...(i === 1 ? { parentTaskId: "t-0000" } : {}),
      });
    }
    store.setMeta("last_tick_at", "2026-11-03T00:00:00.000Z");
    store.close();
  }

  /** The 0.29.1 summary: every task. */
  function fullSummary(dbPath: string): string {
    const store = new TaskStore({ dbPath });
    try {
      return formatQueueSummary(store.list(), { lastTickAt: "2026-11-03T00:00:00.000Z", jobs: [] });
    } finally {
      store.close();
    }
  }

  const ids = (reply: string) => [...reply.matchAll(/^ {2}(t-\d{4}) \|/gm)].map((m) => m[1]!);

  it("3 open and 500 finished: the counts, the open tasks, the 20 newest finished and the line naming all: true", async () => {
    const { dbPath, configPath } = tmp();
    seed(dbPath, 3, 500);
    const { call } = await connect(dbPath, configPath);
    const reply = text(await call("check_queue_status", {}));
    expect(reply).toContain("Total tasks: 503\n  scheduled: 3\n  completed: 500\nlast_tick_at: 2026-11-03T00:00:00.000Z");
    expect(reply.split("\n").at(-1)).toBe(
      "  480 older finished tasks not shown; call check_queue_status with all: true to list every task.",
    );
    const full = ids(fullSummary(dbPath));
    const store = new TaskStore({ dbPath });
    const open = store.list({ status: "scheduled" }).map((t) => t.taskId);
    const newest = store.list({ status: "completed", newestFirst: true, limit: 20 }).map((t) => t.taskId);
    store.close();
    expect(open).toHaveLength(3);
    expect(ids(reply)).toEqual(full.filter((id) => open.includes(id) || newest.includes(id)));
  });

  it("all: true is the 0.29.1 reply", async () => {
    const { dbPath, configPath } = tmp();
    seed(dbPath, 3, 500);
    const { call } = await connect(dbPath, configPath);
    expect(text(await call("check_queue_status", { all: true }))).toBe(fullSummary(dbPath));
  });

  it("20 finished tasks or fewer: the 0.29.1 reply, no last line", async () => {
    const { dbPath, configPath } = tmp();
    seed(dbPath, 2, 20);
    const { call } = await connect(dbPath, configPath);
    expect(text(await call("check_queue_status", {}))).toBe(fullSummary(dbPath));
  });

  it("a task id reply still names its children", async () => {
    const { dbPath, configPath } = tmp();
    seed(dbPath, 3, 30);
    const { call } = await connect(dbPath, configPath);
    expect(text(await call("check_queue_status", { task_id: "t-0000" }))).toMatch(/children: t-0001/);
  });

  it("a task id finds a finished task the summary leaves out", async () => {
    const { dbPath, configPath } = tmp();
    seed(dbPath, 3, 500);
    const { call } = await connect(dbPath, configPath);
    expect(ids(text(await call("check_queue_status", {})))).not.toContain("t-0001");
    const reply = text(await call("check_queue_status", { task_id: "t-0001" }));
    expect(reply).toContain("t-0001");
    expect(reply).toMatch(/completed/);
  });
});

describe("readiness line and cancel_all read only pending rows, answers unchanged", () => {
  /** The 0.31.0 readiness: every known task read, then filtered per pending status. The run slots are newer. */
  function readinessBefore(scheduler: Scheduler, store: Pick<TaskStore, "getMeta"> | undefined, now: Date): Readiness {
    const snapshot = store ? readTickRunners(store) : null;
    const persisted = scheduler.listPersistedTasks();
    const ids = new Set(persisted.map((t) => t.taskId));
    const tasks = [...persisted, ...scheduler.listTasks().filter((t) => !ids.has(t.taskId))];
    return assessReadiness({
      daemon: "unknown",
      lastTickAt: scheduler.lastTickAt() ?? null,
      tickIntervalS: 300,
      runners: snapshot && snapshotIsFresh(snapshot, now, 300) ? runnersFromSnapshot(snapshot) : null,
      pendingByProvider: pendingProvidersFromStore({ list: ({ status }) => tasks.filter((t) => t.status === status) }),
      waits: scheduler.ledger() ? runWaits(scheduler.ledger()!, { now }) : noRunWaits(),
      now,
    });
  }

  /** The 0.31.0 `cancel_all` handler: every known task read, then filtered. */
  function cancelAllBefore(scheduler: Scheduler, status?: "queued" | "scheduled"): string {
    const persisted = scheduler.listPersistedTasks();
    const ids = new Set(persisted.map((t) => t.taskId));
    const all = [...persisted, ...scheduler.listTasks().filter((t) => !ids.has(t.taskId))];
    const targets = all.filter((t) => (t.status === "queued" || t.status === "scheduled") && (!status || t.status === status));
    let cancelled = 0;
    const errors: string[] = [];
    for (const t of targets) {
      try {
        const rec = scheduler.cancelTask(t.taskId, { expectedStatus: ["queued", "scheduled"] });
        if (rec.status !== "cancelled") {
          errors.push(`${t.taskId}: it is ${rec.status} now, not cancelled`);
          continue;
        }
        cancelled++;
      } catch (err) {
        errors.push(`${t.taskId}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const lines = [`Cancelled ${cancelled} of ${targets.length} ${status ?? "queued or scheduled"} tasks.`];
    if (errors.length > 0) lines.push("", "Errors:", ...errors.map((e) => `  ${e}`));
    return lines.join("\n");
  }

  const STATUSES: TaskStatus[] = ["queued", "scheduled", "submitted", "running", "completed", "failed", "cancelled"];
  const BODIES: Array<string | undefined> = [
    JSON.stringify({ provider: "anthropic" }),
    JSON.stringify({ provider: "command", summarize: { provider: "openai" } }),
    JSON.stringify({ provider: "command" }),
    JSON.stringify({ provider: "claude-code" }),
    JSON.stringify({ provider: 42 }),
    "not json",
    JSON.stringify({ provider: "gemini" }),
    undefined,
    JSON.stringify({ provider: "ollama", summarize: { provider: "anthropic" } }),
    JSON.stringify({ provider: "openai" }),
    JSON.stringify({ provider: "command", summarize: { provider: 7 } }),
  ];

  /** `n` tasks over every status and body shape; pairs share an enqueue time, so rowid breaks the tie. */
  function seedMixed(dbPath: string, n: number): void {
    const store = new TaskStore({ dbPath });
    for (let i = 0; i < n; i++) {
      const status = STATUSES[i % STATUSES.length]!;
      const bodyJson = BODIES[i % BODIES.length];
      store.upsert({
        taskId: `m-${String(i).padStart(4, "0")}`,
        status,
        enqueuedAt: new Date(Date.UTC(2026, 10, 1, 0, Math.floor(i / 2))).toISOString(),
        region: "DE",
        deadline: new Date(Date.UTC(2030, 0, 1)).toISOString(),
        ...(bodyJson !== undefined ? { bodyJson } : {}),
        ...(status === "completed" || status === "failed" ? { completedAt: new Date(Date.UTC(2026, 10, 2, 0, i)).toISOString() } : {}),
      });
    }
    store.close();
  }

  function setTick(dbPath: string, tickAt: Date | undefined, providers?: string[], lookup: "done" | "skipped" = "done"): void {
    const store = new TaskStore({ dbPath });
    if (tickAt) store.setMeta("last_tick_at", tickAt.toISOString());
    else store.deleteMeta("last_tick_at");
    if (providers) store.setMeta(TICK_RUNNERS_META_KEY, JSON.stringify({ at: (tickAt ?? new Date()).toISOString(), providers, claude_lookup: lookup }));
    else store.deleteMeta(TICK_RUNNERS_META_KEY);
    store.close();
  }

  it("the readiness is the 0.31.0 one in every state, and still warns where it warned", async () => {
    const { dbPath, configPath } = tmp();
    seedMixed(dbPath, 140);
    const { scheduler } = await connect(dbPath, configPath);
    const now = new Date();
    const states: Array<{ name: string; tick?: Date; providers?: string[]; lookup?: "done" | "skipped"; warns: boolean }> = [
      { name: "no tick daemon", warns: true },
      { name: "stale tick", tick: new Date(now.getTime() - 3 * 3_600_000), providers: ["anthropic", "openai", "command", "claude-code", "gemini", "ollama"], warns: true },
      { name: "ready", tick: new Date(now.getTime() - 60_000), providers: ["anthropic", "openai", "command", "claude-code", "gemini", "ollama"], warns: false },
      { name: "no runner for openai", tick: new Date(now.getTime() - 60_000), providers: ["anthropic", "command", "claude-code", "gemini", "ollama"], warns: true },
      { name: "no runner, claude lookup skipped", tick: new Date(now.getTime() - 60_000), providers: ["openai", "command", "gemini"], lookup: "skipped", warns: true },
      { name: "fresh tick, no snapshot", tick: new Date(now.getTime() - 60_000), warns: false },
    ];
    const store = new TaskStore({ dbPath });
    try {
      for (const s of states) {
        setTick(dbPath, s.tick, s.providers, s.lookup);
        const after = ledgerReadiness(scheduler, store, now);
        expect(after, s.name).toEqual(readinessBefore(scheduler, store, now));
        expect(!after.ready, s.name).toBe(s.warns);
        if (s.warns) expect(after.line, s.name).toMatch(/^Tasks (will|may) not run/);
        const record = scheduler.loadPersistedTask("m-0001")!;
        expect(readinessReplyLine(after, record, now)).toBe(readinessReplyLine(readinessBefore(scheduler, store, now), record, now));
      }
    } finally {
      store.close();
    }
  });

  it("without a ledger the in-memory tasks count for the readiness exactly as before", async () => {
    const { configPath } = tmp();
    const { call, scheduler } = await connect(undefined, configPath);
    for (const provider of ["anthropic", "openai", "anthropic"]) {
      expect((await call("schedule_task", { prompt: "memory", deadline: inSixHours(), region: "DE", provider })).isError).toBeFalsy();
    }
    expect(scheduler.ledger()).toBeUndefined();
    const now = new Date();
    const after = ledgerReadiness(scheduler, undefined, now);
    expect(after).toEqual(readinessBefore(scheduler, undefined, now));
    expect(after.line).toBe("Tasks will not run: no tick daemon. Run `tidegap install`.");
    // With a runner snapshot from a separate meta store, the in-memory tasks name the provider without a runner.
    const meta = { getMeta: (key: string) => (key === TICK_RUNNERS_META_KEY ? JSON.stringify({ at: now.toISOString(), providers: ["anthropic"], claude_lookup: "done" }) : undefined) };
    const withRunners = ledgerReadiness(scheduler, meta, now);
    expect(withRunners).toEqual(readinessBefore(scheduler, meta, now));
    expect(withRunners.problems.map((p) => p.code)).toEqual(["no_daemon", "no_runner"]);
  });

  it("in-memory tasks count by core's pending statuses, every status included", async () => {
    const { configPath } = tmp();
    const { call, scheduler } = await connect(undefined, configPath);
    const providers = ["anthropic", "openai", "gemini", "ollama", "anthropic", "openai", "gemini"];
    for (const provider of providers) {
      expect((await call("schedule_task", { prompt: "memory", deadline: inSixHours(), region: "DE", provider })).isError).toBeFalsy();
    }
    const now = new Date();
    const meta = { getMeta: (key: string) => (key === TICK_RUNNERS_META_KEY ? JSON.stringify({ at: now.toISOString(), providers: [], claude_lookup: "done" }) : undefined) };
    // One in-memory task per status, so a status the server counted apart from core's list changes a count.
    scheduler.listTasks().forEach((t, i) => {
      (t as { status: TaskStatus }).status = STATUSES[i % STATUSES.length]!;
    });
    const after = ledgerReadiness(scheduler, meta, now);
    expect(after).toEqual(readinessBefore(scheduler, meta, now));
    expect(after.problems.filter((p) => p.code === "no_runner").map((p) => [p.provider, p.tasks])).toEqual([
      ["anthropic", 1],
      ["gemini", 1],
      ["openai", 1],
    ]);
  });

  it("schedule_task (one-off and repeat) closes with the 0.31.0 readiness line", async () => {
    const { dbPath, configPath } = tmp();
    seedMixed(dbPath, 70);
    setTick(dbPath, new Date(Date.now() - 60_000), ["anthropic", "command"]);
    const { call, scheduler } = await connect(dbPath, configPath);
    const store = new TaskStore({ dbPath });
    try {
      const args = [
        { prompt: "Digest", deadline: inSixHours(), region: "DE" },
        { prompt: "Digest", repeat: "weekly" },
        { prompt: "Poll", repeat: "every_n_hours", every_hours: 6 },
      ];
      for (const arg of args) {
        const reply = text(await call("schedule_task", arg));
        const id = /^(?:first_)?task_id: (\S+)/m.exec(reply)?.[1];
        expect(id, reply).toBeDefined();
        const record = scheduler.loadPersistedTask(id!)!;
        // The line warns: openai and the rest have no runner in this snapshot.
        expect(reply.split("\n").at(-1)).toBe(readinessReplyLine(readinessBefore(scheduler, store, new Date()), record));
        expect(reply.split("\n").at(-1)).toMatch(/^Tasks will not run: \d+ \S+ tasks? ha(s|ve) no runner\. Fix: /);
      }
    } finally {
      store.close();
    }
  });

  const anyId = (v: string) => v.replace(/t-[0-9a-f-]{36}/g, "t-<id>");

  for (const ledger of [true, false]) {
    for (const status of [undefined, "queued", "scheduled"] as const) {
      it(`cancel_all${status ? ` status ${status}` : ""}${ledger ? "" : " without a ledger"} cancels the same set with the same reply as 0.31.0`, async () => {
        const a = tmp();
        const b = tmp();
        if (ledger) {
          seedMixed(a.dbPath, 210);
          copyFileSync(a.dbPath, b.dbPath);
        }
        const before = await connect(ledger ? a.dbPath : undefined, a.configPath);
        const after = await connect(ledger ? b.dbPath : undefined, b.configPath);
        for (const side of [before, after]) {
          for (let i = 0; i < 3; i++) await side.call("schedule_task", { prompt: `new ${i}`, deadline: inSixHours(), region: "DE" });
          if (!ledger) side.scheduler.cancelTask(side.scheduler.listTasks()[1]!.taskId);
        }
        const expected = cancelAllBefore(before.scheduler, status);
        const reply = text(await after.call("cancel_all", status ? { status } : {}));
        expect(anyId(reply)).toBe(anyId(expected));
        expect(reply).toMatch(/^Cancelled \d+ of \d+ /);
        const statuses = (side: { scheduler: Scheduler }) =>
          [...side.scheduler.listPersistedTasks(), ...side.scheduler.listTasks()].map((t) => anyId(`${t.taskId}:${t.status}`));
        expect(statuses(after)).toEqual(statuses(before));
        if (ledger) expect(after.scheduler.listPersistedTasks({ status: status ?? ["queued", "scheduled"] })).toEqual([]);
        else expect(after.scheduler.listTasks().filter((t) => (status ? [status] : ["queued", "scheduled"]).includes(t.status))).toEqual([]);
      });
    }
  }

  const races: Array<{ name: string; moves: Record<string, TaskStatus>; lines: string[] }> = [
    { name: "claims", moves: { "m-0001": "running", "m-0007": "running" }, lines: ["  m-0001: it is running now, not cancelled", "  m-0007: it is running now, not cancelled"] },
    // A row another process finished or cancelled first is reported, never counted as cancelled by this call.
    {
      name: "completes or cancels",
      moves: { "m-0001": "completed", "m-0007": "cancelled" },
      lines: ["  m-0001: it is completed now, not cancelled", "  m-0007: it is cancelled now, not by this call"],
    },
  ];
  for (const race of races) {
    it(`cancel_all: a task another process ${race.name} after the read is reported, never cancelled a second time`, async () => {
      const a = tmp();
      const b = tmp();
      seedMixed(a.dbPath, 70);
      copyFileSync(a.dbPath, b.dbPath);
      const before = await connect(a.dbPath, a.configPath);
      const after = await connect(b.dbPath, b.configPath);
      // An older writer moves m-0001 (scheduled) and m-0007 (queued) between the read and the first cancel.
      const hook = (scheduler: Scheduler, method: "cancelTask" | "cancelIfPending", dbPath: string) => {
        const original = scheduler[method].bind(scheduler) as (...args: unknown[]) => unknown;
        let moved = false;
        (scheduler as unknown as Record<string, unknown>)[method] = (...args: unknown[]) => {
          if (!moved) {
            moved = true;
            const other = new TaskStore({ dbPath });
            for (const [taskId, status] of Object.entries(race.moves)) other.upsert({ ...other.get(taskId)!, status });
            other.close();
          }
          return original(...args);
        };
      };
      hook(before.scheduler, "cancelTask", a.dbPath);
      hook(after.scheduler, "cancelIfPending", b.dbPath);
      const expected = cancelAllBefore(before.scheduler);
      const reply = text(await after.call("cancel_all", {}));
      // The 0.31.0 count less the rows another process cancelled first: 0.31.0 counted them as its own.
      const cancelledFirst = Object.values(race.moves).filter((st) => st === "cancelled").length;
      const count = Number(/^Cancelled (\d+)/.exec(expected)![1]) - cancelledFirst;
      expect(reply.split("\n")[0]).toBe(expected.split("\n")[0]!.replace(/^Cancelled \d+/, `Cancelled ${count}`));
      expect(reply.split("\n").filter((l) => l.startsWith("  ")).sort()).toEqual([...race.lines].sort());
      const store = new TaskStore({ dbPath: b.dbPath });
      try {
        for (const [taskId, status] of Object.entries(race.moves)) {
          expect(store.get(taskId)!.status).toBe(status);
          expect(store.listTaskEvents(taskId).filter((e) => e.kind === "cancelled")).toHaveLength(0);
        }
        expect(store.list({ status: ["queued", "scheduled"] })).toEqual([]);
        expect(store.listTaskEvents("m-0000").filter((e) => e.kind === "cancelled")).toHaveLength(1);
      } finally {
        store.close();
      }
    });
  }

  it("the readiness line reads counts and only the due rows; cancel_all reads only the pending rows", async () => {
    const { dbPath, configPath } = tmp();
    seedMixed(dbPath, 700);
    const { call, scheduler } = await connect(dbPath, configPath);
    const store = scheduler.ledger()!;
    const list = vi.spyOn(store, "list");
    const get = vi.spyOn(store, "get");
    const now = new Date();
    ledgerReadiness(scheduler, store, now);
    // Each due row may wait for a run slot.
    expect(list.mock.calls).toEqual([[{ status: "scheduled", scheduledBy: now.toISOString() }]]);
    expect(get).not.toHaveBeenCalled();
    // The last tick, its runners and the live runs come in one statement; the register is read nowhere else.
    const meta = vi.spyOn(store, "getMeta");
    const metas = vi.spyOn(store, "changeCountAndMeta");
    ledgerReadiness(scheduler, store, now);
    expect(metas).toHaveBeenCalledTimes(1);
    expect(meta).not.toHaveBeenCalled();
    list.mockClear();
    const pending = store.countByStatus({ status: ["queued", "scheduled"] });
    await call("cancel_all", {});
    expect(list.mock.calls).toEqual([[{ status: ["queued", "scheduled"] }]]);
    expect(list.mock.results[0]!.value).toHaveLength((pending.queued ?? 0) + (pending.scheduled ?? 0));
  });
});

describe("check_queue_status shows every title as it is, whatever its stored source (title-source R4)", () => {
  const CANARY = "canary-7f3a";
  const prompt = (provider: string) => JSON.stringify({ type: "provider_call", provider, model: "m", prompt: `${CANARY} summarise the inbox\nsecond line` });

  it("typed, derived or NULL in every row: the list and each task's answer stay byte-equal", async () => {
    const { dbPath, configPath } = tmp();
    const store = new TaskStore({ dbPath });
    const base = { status: "scheduled" as const, enqueuedAt: "2026-12-05T03:08:00.000Z", scheduledFor: "2026-12-05T15:00:00.000Z", region: "FR", bodyJson: prompt("claude-code") };
    store.upsert({ ...base, taskId: "derived", title: `${CANARY} summarise the inbox`, titleSource: "derived" });
    store.upsert({ ...base, taskId: "typed", title: "Mail triage", titleSource: "typed", originHost: "mcp" });
    store.upsert({ ...base, taskId: "no-title" });
    store.upsert({ ...base, taskId: "cmd", title: `echo ${CANARY}`, titleSource: "derived", bodyJson: JSON.stringify({ type: "provider_call", provider: "command", model: "none", prompt: "", command: { run: `echo ${CANARY}`, cwd: "/w" } }) });
    store.upsert({ ...base, taskId: "done", status: "completed", scheduledFor: undefined, completedAt: "2026-12-05T12:00:00.000Z", title: `${CANARY} summarise the inbox`, titleSource: "derived", result: { text: "done" } });
    store.setMeta("last_tick_at", "2026-12-05T12:00:00.000Z");
    store.close();
    const { call } = await connect(dbPath, configPath);
    const ids = ["derived", "typed", "no-title", "cmd", "done"];
    const read = async () => [text(await call("check_queue_status", {})), text(await call("check_queue_status", { all: true })), ...(await Promise.all(ids.map(async (id) => text(await call("check_queue_status", { task_id: id })))))];
    // The first read marks the finished task read; the rest compare against the second.
    await read();
    const seeded = await read();
    expect(seeded[0]).toContain(`${CANARY} summarise the inbox`);
    expect(seeded[2]).toMatch(new RegExp(`^title: ${CANARY} summarise the inbox$`, "m"));
    for (const value of ["typed", "derived", null]) {
      const raw = new TaskStore({ dbPath });
      TaskStore.handleOf(raw).prepare("UPDATE tasks SET title_source = ?").run(value);
      raw.close();
      expect([value, await read()]).toEqual([value, seeded]);
    }
  });
});
