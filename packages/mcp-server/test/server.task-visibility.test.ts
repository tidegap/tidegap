/**
 * Task visibility (v0.17) through the REAL MCP handlers: titles, origin,
 * quota_reset deadlines, mark-read on single-task status, last_tick_at.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  loadQuotaResetConfig,
  mockGridFeed,
  resolveQuotaDeadline,
  TaskStore,
} from "@tidegap/core";
import { afterEach, describe, expect, it } from "vitest";
import { createEbbServer, formatQueueSummary } from "../src/server.js";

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

async function connect(dbPath: string, quotaConfigPath: string) {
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
