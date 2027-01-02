import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { mockGridFeed, Scheduler, TaskStore, wakeMarkerPath } from "@tidegap/core";
import type { RunSession, TaskRecord } from "@tidegap/core";
import {
  hookSessionId,
  localDayBounds,
  parseLaterUntil,
  renderQueue,
  runQueueLater,
  runQueueCancel,
  runQueueCancelAll,
  runQueueClearRuns,
  runQueueList,
  runQueueReply,
  runQueueReschedule,
  runQueueRetry,
  runQueueRunNow,
  runQueueShow,
  runQueueUnread,
  readStdinText,
  renderHookLine,
  renderSessionHookBlock,
} from "../src/commands/queue.js";
import { takeTickLock } from "../src/run/tick-lock.js";
import { runJobsAdd } from "../src/commands/jobs.js";
import { runQueueAdd } from "../src/commands/queue-add.js";
import { defaultDbPath } from "../src/commands/tick.js";
import { UsageError, type SessionSources } from "../src/handoff/session.js";
import { buildProgram } from "../src/program.js";
import { writeUsageCache } from "../src/usage/index.js";

function rec(status: string): TaskRecord {
  return {
    taskId: `t-${status}`,
    status: status as TaskRecord["status"],
    enqueuedAt: "2026-06-01T10:00:00.000Z",
    region: "US-CAL-CISO",
  } as TaskRecord;
}

describe("renderQueue status pass-through", () => {
  it("renders the new 'submitted' status without crashing", () => {
    const out = renderQueue([rec("submitted")]);
    expect(out).toContain("submitted");
  });

  it("renders an unknown/future status gracefully", () => {
    // A concurrent agent may introduce statuses this CLI doesn't know.
    const out = renderQueue([rec("some-future-status")]);
    expect(out).toContain("some-future-statu"); // truncated to column width
  });
});

describe("queue list / show / unread (task visibility)", () => {
  let dir: string;
  let db: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-cli-queue-"));
    db = join(dir, "queue.db");
    const store = new TaskStore({ dbPath: db });
    store.upsert({
      taskId: "t-quota",
      status: "scheduled",
      enqueuedAt: "2026-10-15T10:00:00.000Z",
      scheduledFor: "2026-10-18T03:00:00.000Z",
      deadline: "2026-10-19T08:00:00.000Z",
      region: "DE",
      title: "Weekly digest",
      deadlineKind: "quota_reset",
      quotaProvider: "claude",
      bodyJson: JSON.stringify({ type: "provider_call", provider: "anthropic", model: "m", prompt: "digest" }),
    });
    store.upsert({
      taskId: "t-done",
      status: "completed",
      enqueuedAt: "2026-10-15T11:00:00.000Z",
      completedAt: "2026-10-15T12:00:00.000Z",
      deadline: "2026-10-16T00:00:00.000Z",
      region: "DE",
      title: "Summarize \u001b[31mreport",
      titleSource: "typed",
      originHost: "mcp",
      originCwd: "/work",
      bodyJson: JSON.stringify({
        type: "provider_call",
        provider: "anthropic",
        model: "m",
        prompt: "Summarize the report\nin bullets",
        messages: [{ role: "user", content: "earlier question" }, { role: "assistant", content: "earlier answer" }],
      }),
      result: { text: "three bullets\u001b]0;pwned\u0007", raw: { vendor: "payload-xyz" } },
      receipt: {
        taskId: "t-done",
        ranAt: "2026-10-15T12:00:00.000Z",
        region: "DE",
        estimatedCarbonGCo2: 0.42,
      },
    });
    store.setMeta("last_tick_at", "2026-10-15T12:05:00.000Z");
    store.close();
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const readAt = (id: string) => {
    const store = new TaskStore({ dbPath: db });
    try {
      return store.get(id)?.readAt;
    } finally {
      store.close();
    }
  };

  it("lists title, deadline and kind cells, and the last tick", async () => {
    const { rendered } = await runQueueList({ db });
    expect(rendered).toMatch(/t-quota .*Weekly digest .*2026-10-19T08:00:00.000Z .*quota:claude/);
    expect(rendered).toMatch(/t-done .*abs /);
    expect(rendered).toContain("last tick: 2026-10-15T12:05:00.000Z");
    expect(rendered).not.toContain("\u001b");
  });

  it("text lists the newest task first; --json and rows keep the oldest first", async () => {
    const store = new TaskStore({ dbPath: db });
    store.upsert({
      taskId: "t-new",
      status: "scheduled",
      enqueuedAt: "2026-10-15T13:00:00.000Z",
      deadline: "2026-10-20T00:00:00.000Z",
      region: "DE",
      bodyJson: JSON.stringify({ type: "provider_call", provider: "anthropic", model: "m", prompt: "newest" }),
    });
    store.close();
    const order = (text: string, ids: string[]) => ids.map((id) => text.indexOf(`${id} `));
    const { rows, rendered } = await runQueueList({ db });
    expect(rows.map((r) => r.taskId)).toEqual(["t-quota", "t-done", "t-new"]);
    const at = order(rendered, ["t-new", "t-done", "t-quota"]);
    expect(at.every((i) => i > 0)).toBe(true);
    expect(at).toEqual([...at].sort((a, b) => a - b));
    const json = JSON.parse((await runQueueList({ db, json: true })).rendered);
    expect(json.tasks.map((t: { task_id: string }) => t.task_id)).toEqual(["t-quota", "t-done", "t-new"]);
    const scheduled = (await runQueueList({ db, status: "scheduled" })).rendered.split("\n");
    expect(scheduled[2]).toMatch(/^t-new /);
    expect(scheduled[3]).toMatch(/^t-quota /);
  });

  it("--kind quota_reset and --unread filter", async () => {
    expect((await runQueueList({ db, kind: "quota_reset" })).rows.map((r) => r.taskId)).toEqual([
      "t-quota",
    ]);
    expect((await runQueueList({ db, unread: true })).rows.map((r) => r.taskId)).toEqual([
      "t-done",
    ]);
    await expect(runQueueList({ db, kind: "weekly" })).rejects.toThrow(/unknown kind/);
  });

  it("show prints title, prompt, history, result and receipt, hides the raw payload, and marks read", async () => {
    const { rendered } = await runQueueShow("t-done", { db, config: join(dir, "none") });
    expect(rendered).toMatch(/^title: Summarize \[31mreport$/m);
    expect(rendered).toMatch(/^origin: mcp \(\/work\)$/m);
    expect(rendered).toContain("Prompt:\nSummarize the report\nin bullets");
    expect(rendered).toContain("History:\n[user] earlier question\n[assistant] earlier answer");
    expect(rendered).toContain("Result:\nthree bullets]0;pwned");
    expect(rendered).toContain("estimated_carbon_g: 0.42");
    expect(rendered).not.toContain("payload-xyz");
    expect(rendered).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/);
    expect(readAt("t-done")).toBeDefined();
  });

  it("show lists the attachments with size and local path, an expired one, and the not attached lines; --json carries them", async () => {
    const store = new TaskStore({ dbPath: db });
    store.upsert({
      taskId: "t-att",
      status: "completed",
      enqueuedAt: "2026-10-15T11:00:00.000Z",
      completedAt: "2026-10-15T12:00:00.000Z",
      region: "DE",
      result: {
        text: "report",
        attachments: [
          { name: "funnel.png", type: "image/png", bytes: 49152, file: "1.png" },
          { name: "weekly.csv", type: "text/csv", bytes: 2048, file: "2.csv" },
        ],
        attachmentsSkipped: [{ name: "huge.png", reason: "over 10 MB" }],
      },
    });
    store.close();
    const folder = join(dirname(db), "attachments", "t-att");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "1.png"), "x");
    const { rendered } = await runQueueShow("t-att", { db, markRead: false, config: join(dir, "none") });
    expect(rendered).toContain(
      `Result:\nreport\n\nAttachments:\n  1. funnel.png (48 KB): ${join(folder, "1.png")}\n  2. weekly.csv (2 KB): expired\n  not attached: huge.png (over 10 MB)`,
    );
    const json = JSON.parse((await runQueueShow("t-att", { db, json: true, markRead: false, config: join(dir, "none") })).rendered);
    expect(json.attachments.map((a: { path: string | null }) => a.path)).toEqual([join(folder, "1.png"), null]);
    expect(json.attachments_skipped).toEqual([{ name: "huge.png", reason: "over 10 MB" }]);
  });

  it("show prints the summary before the raw result, or one line when the summary failed", async () => {
    const store = new TaskStore({ dbPath: db });
    const done = (id: string, result: Record<string, unknown>) =>
      store.upsert({ taskId: id, status: "completed", enqueuedAt: "2026-10-15T11:00:00.000Z", completedAt: "2026-10-15T12:00:00.000Z", region: "DE", result });
    done("t-sum", { text: "visits|OK\nsummary: 0 WARN", summary: "All fine.\n\nNothing \u001b[31mchanged." });
    done("t-nosum", { text: "visits|OK", summaryError: "summarize: stopped: budget 1.00 USD reached\nmore detail" });
    store.close();
    const ok = (await runQueueShow("t-sum", { db, config: join(dir, "none") })).rendered;
    expect(ok).toContain("Summary:\nAll fine.\n\nNothing [31mchanged.\n\nResult:\nvisits|OK\nsummary: 0 WARN");
    const failed = (await runQueueShow("t-nosum", { db, config: join(dir, "none") })).rendered;
    expect(failed).toContain("summary failed: summarize: stopped: budget 1.00 USD reached\n\nResult:\nvisits|OK");
    expect(failed).not.toContain("more detail");
    expect(failed).not.toContain("Summary:");
  });

  it("show prints the retry policy and one line per failed attempt that was tried again", async () => {
    const store = new TaskStore({ dbPath: db });
    try {
      store.recordEvent("t-done", {
        kind: "attempt_failed",
        actor: "tick",
        details: { attempt: 1, failure_class: "timeout", error: "stopped: command time limit 30m", retry_at: "2026-10-15T13:00:00.000Z" },
      });
    } finally {
      store.close();
    }
    const { rendered } = await runQueueShow("t-done", { db, markRead: false, config: join(dir, "none") });
    expect(rendered).toMatch(/^retries: 1 after 30m \(default\), if it ran now$/m);
    expect(rendered).toMatch(/^attempt_1: failed \S+ \(timeout\): stopped: command time limit 30m; next attempt from 2026-10-15T13:00:00.000Z$/m);
  });

  it("show --raw includes the raw payload; --no-mark-read leaves read_at null", async () => {
    const { rendered } = await runQueueShow("t-done", { db, raw: true, markRead: false });
    expect(rendered).toContain("payload-xyz");
    expect(readAt("t-done")).toBeUndefined();
  });

  it("show labels a quota deadline and does not mark an unfinished task read", async () => {
    const config = join(dir, "config");
    writeFileSync(config, "TIDEGAP_QUOTA_RESET_CLAUDE=mon 10:00 UTC\nTIDEGAP_QUOTA_MARGIN_H_CLAUDE=2\n");
    const { rendered } = await runQueueShow("t-quota", { db, config });
    expect(rendered).toContain(
      "deadline: 2026-10-19T08:00:00.000Z (quota reset (claude), reset_at 2026-10-19T10:00:00.000Z, margin_h 2)",
    );
    expect(readAt("t-quota")).toBeUndefined();
  });

  it("show prints the time limits its run recorded, or the ones a run now gets, with each source", async () => {
    const store = new TaskStore({ dbPath: db });
    store.recordEvent("t-done", { kind: "dispatched", actor: "tick", details: { limits: { llm_timeout: { value_s: 1200, source: "setting" } } } });
    store.close();
    const config = join(dir, "config");
    writeFileSync(config, "TIDEGAP_LLM_TIMEOUT_ANTHROPIC=none\n");
    const done = (await runQueueShow("t-done", { db, config, markRead: false })).rendered;
    expect(done).toMatch(/^time_limits: LLM 20m \(setting\)$/m);
    const pending = (await runQueueShow("t-quota", { db, config, markRead: false })).rendered;
    expect(pending).toMatch(/^time_limits: LLM none \(setting:anthropic\), if it ran now$/m);
    const json = JSON.parse((await runQueueShow("t-done", { db, config, json: true, markRead: false })).rendered);
    expect(json).toMatchObject({ limits: { llm_timeout: { value_s: 1200, source: "setting" } }, limits_from: "dispatch" });
  });

  it("show --json carries the history", async () => {
    const { rendered } = await runQueueShow("t-done", { db, json: true, markRead: false });
    const parsed = JSON.parse(rendered) as { history: unknown[]; result: Record<string, unknown> };
    expect(parsed.history).toHaveLength(4);
    expect(parsed.result).not.toHaveProperty("raw");
    expect(parsed).not.toHaveProperty("titleSource");
  });

  it("show prints the token-count marker in words, and no line for a fully reported receipt (batch 27)", async () => {
    const store = new TaskStore({ dbPath: db });
    store.upsert({
      taskId: "t-typical",
      status: "completed",
      enqueuedAt: "2026-10-15T11:00:00.000Z",
      completedAt: "2026-10-15T12:00:00.000Z",
      region: "DE",
      receipt: {
        taskId: "t-typical",
        ranAt: "2026-10-15T12:00:00.000Z",
        region: "DE",
        estimatedCarbonGCo2: 0.42,
        energySource: "estimated",
        tokenCounts: "typical",
      },
    });
    store.close();
    const { rendered } = await runQueueShow("t-typical", { db, markRead: false });
    expect(rendered).toContain("  token_counts: typical (no token count reported; billed as a typical call)");
    expect((await runQueueShow("t-done", { db, markRead: false })).rendered).not.toContain("token_counts");
  });

  it("show on an unknown id throws", async () => {
    await expect(runQueueShow("missing-id", { db })).rejects.toThrow(/no task/);
  });

  it("unread reverses a mark-read", async () => {
    await runQueueShow("t-done", { db });
    expect(readAt("t-done")).toBeDefined();
    expect(await runQueueUnread("t-done", { db })).toContain("marked unread");
    expect(readAt("t-done")).toBeUndefined();
    await expect(runQueueUnread("missing-id", { db })).rejects.toThrow(/no task/);
  });
});

describe("tidegap queue list --hook (Claude Code SessionStart)", () => {
  let dir: string;
  let db: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-hook-"));
    db = join(dir, "queue.db");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function seedDone(n: number): void {
    const store = new TaskStore({ dbPath: db });
    for (let i = 0; i < n; i++) {
      store.upsert({
        taskId: `done-${i}`,
        status: "completed",
        enqueuedAt: "2026-06-01T10:00:00.000Z",
        completedAt: `2026-06-01T11:0${i}:00.000Z`,
        region: "FR",
        title: `title\u001b[2J ${i}`,
      });
    }
    store.close();
  }

  it("names the unread count and drops it after a mark read (AE1)", async () => {
    seedDone(2);
    expect((await runQueueList({ db, unread: true, hook: true })).rendered).toBe(
      "2 unread Tidegap tasks, run `tidegap ui` to read them.",
    );
    const store = new TaskStore({ dbPath: db });
    store.markRead("done-0");
    store.close();
    expect((await runQueueList({ db, unread: true, hook: true })).rendered).toBe(
      "1 unread Tidegap task, run `tidegap ui` to read them.",
    );
  });

  describe("with the hook input naming a session (KTD14)", () => {
    const S = "11111111-2222-4333-8444-555555555555";
    const T = "aa11bb22-0000-4000-8000-000000000001";
    const FORK = "f1a2b3c4-5d6e-4f70-8a9b-0c1d2e3f4a5b";
    const input = (id: string) => JSON.stringify({ session_id: id, source: "resume", cwd: "/work/app" });

    function seedSessions(): void {
      const store = new TaskStore({ dbPath: db });
      const base = {
        status: "completed" as const,
        enqueuedAt: "2026-06-01T10:00:00.000Z",
        completedAt: "2026-06-01T11:00:00.000Z",
        region: "FR",
        originHost: "mcp" as const,
        originCwd: "/work/app",
        title: "MARKER-title",
        bodyJson: JSON.stringify({ type: "provider_call", provider: "claude-code", model: "default", prompt: "MARKER-prompt" }),
        result: { text: "MARKER-reply" },
      };
      const receipt = (taskId: string, session: RunSession) => ({ taskId, ranAt: base.completedAt, region: "FR", estimatedCarbonGCo2: 0.1, session });
      store.upsert({ ...base, taskId: "s-fork", originSessionId: S, receipt: receipt("s-fork", { mode: "fork", sessionId: FORK, originSessionId: S }) });
      store.upsert({
        ...base,
        taskId: "s-fresh",
        originSessionId: S,
        receipt: receipt("s-fresh", { mode: "fresh", reason: "too-large", originSessionId: S, contextTokens: 620_000 }),
      });
      store.upsert({ ...base, taskId: "t-other", originSessionId: T });
      store.close();
    }

    it("AE5: names this session's finished tasks, counts the rest, marks nothing read", async () => {
      seedSessions();
      const { rendered } = await runQueueList({ db, hook: true, hookInput: input(S) });
      const lines = rendered.split("\n");
      expect(lines[0]).toBe("2 Tidegap tasks queued from this session finished:");
      expect(rendered).toContain(`- s-fork completed, ran in fork f1a2b3c4 of 11111111; open it: cd /work/app && claude --resume ${FORK}`);
      expect(rendered).toContain("- s-fresh completed, ran in fresh (too-large, about 620k tokens)");
      expect(rendered).toContain("Read a result with: /tidegap:check <id> (or tidegap queue show <id>).");
      expect(lines.at(-1)).toBe("1 unread Tidegap task, run `tidegap ui` to read them.");
      expect(rendered).not.toContain("MARKER");
      const store = new TaskStore({ dbPath: db });
      expect(store.list({ unread: true }).map((r) => r.taskId).sort()).toEqual(["s-fork", "s-fresh", "t-other"]);
      store.close();
    });

    it("a run of a bound job is in the session block only with a session_notice event; the others stay in the count line", async () => {
      const store = new TaskStore({ dbPath: db });
      const run = (taskId: string) => ({
        taskId,
        status: "completed" as const,
        enqueuedAt: "2026-06-01T10:00:00.000Z",
        completedAt: "2026-06-01T11:00:00.000Z",
        region: "FR",
        originSessionId: S,
        jobId: "job-3f9a1c2e",
        bodyJson: JSON.stringify({ type: "provider_call", provider: "command", model: "none", prompt: "", jobWake: { on: "match", session: S } }),
        result: { text: "MARKER-output" },
      });
      store.upsert(run("job-3f9a1c2e~1"));
      store.upsert(run("job-3f9a1c2e~2"));
      store.recordSessionNotice("job-3f9a1c2e~2", { reasons: ["matched"], wake: true });
      store.close();
      const { rendered } = await runQueueList({ db, hook: true, hookInput: input(S) });
      expect(rendered.split("\n")).toEqual([
        "1 Tidegap task queued from this session finished:",
        "- job-3f9a1c2e~2 completed",
        "Read a result with: /tidegap:check <id> (or tidegap queue show <id>).",
        "1 unread Tidegap task, run `tidegap ui` to read them.",
      ]);
      expect(rendered).not.toContain("MARKER");
    });

    it("names at most 10 tasks, counts the rest and caps every line", async () => {
      const store = new TaskStore({ dbPath: db });
      for (let i = 0; i < 12; i++) {
        store.upsert({
          taskId: `s-${String(i).padStart(2, "0")}`,
          status: "completed",
          enqueuedAt: "2026-06-01T10:00:00.000Z",
          completedAt: "2026-06-01T11:00:00.000Z",
          region: "FR",
          originHost: "mcp",
          originCwd: `/work/${"x".repeat(1000)}\nINJECTED`,
          originSessionId: S,
          receipt: { taskId: `s-${i}`, ranAt: "2026-06-01T11:00:00.000Z", region: "FR", estimatedCarbonGCo2: 0.1, session: { mode: "fork", sessionId: FORK, originSessionId: S } },
        });
      }
      store.close();
      const { rendered } = await runQueueList({ db, hook: true, hookInput: input(S) });
      const lines = rendered.split("\n");
      expect(lines.filter((l) => /^- s-\d\d /.test(l))).toHaveLength(10);
      expect(rendered).toContain("- and 2 more: run `tidegap ui`.");
      expect(Math.max(...lines.map((l) => l.length))).toBeLessThanOrEqual(400);
      expect(lines.some((l) => l.startsWith("INJECTED"))).toBe(false);
    });

    describe("from counts and this session's rows: the same bytes as the full read", () => {
      /** The 0.31.0 hook: every unread row, then this session's in JS. */
      function fullRead(hookInput: string | undefined): string {
        const store = new TaskStore({ dbPath: db });
        try {
          const rows = store.list({ unread: true });
          const session = hookSessionId(hookInput);
          const mine = session ? rows.filter((r) => r.originSessionId === session && (!r.jobId || store.sessionNoticeOf(r) !== undefined)) : [];
          return [renderSessionHookBlock(mine), renderHookLine(rows.length - mine.length)].filter(Boolean).join("\n");
        } finally {
          store.close();
        }
      }
      /** Every row and event as stored, to prove the hook writes nothing. */
      function dump(): string {
        const store = new TaskStore({ dbPath: db });
        try {
          return JSON.stringify(store.list().map((r) => [r, store.listTaskEvents(r.taskId)]));
        } finally {
          store.close();
        }
      }
      const done = (taskId: string, opts: { session?: string; status?: "completed" | "failed"; enqueuedAt?: string; jobId?: string } = {}): TaskRecord<unknown> => ({
        taskId,
        status: opts.status ?? "completed",
        enqueuedAt: opts.enqueuedAt ?? "2026-06-01T10:00:00.000Z",
        completedAt: "2026-06-01T11:00:00.000Z",
        region: "FR",
        ...(opts.session ? { originSessionId: opts.session } : {}),
        ...(opts.jobId ? { jobId: opts.jobId } : {}),
        bodyJson: JSON.stringify({ type: "provider_call", provider: "anthropic", model: "m", prompt: "p" }),
        ...(opts.status === "failed" ? { error: "boom" } : { result: { text: "r" } }),
      });

      async function same(label: string): Promise<string> {
        const before = dump();
        for (const hookInput of [input(S), input(T), undefined, "not json"]) {
          const { rendered } = await runQueueList({ db, hook: true, hookInput });
          expect(rendered, `${label}: ${hookInput}`).toBe(fullRead(hookInput));
        }
        // The hook marks nothing read and writes no event, as before.
        expect(dump(), label).toBe(before);
        return (await runQueueList({ db, hook: true, hookInput: input(S) })).rendered;
      }

      it("0, 1, 20, 21 and 500 unread tasks of this session, beside other sessions' and unsessioned ones", async () => {
        expect(await same("empty")).toBe("");
        let n = 0;
        for (const target of [1, 20, 21, 500]) {
          const store = new TaskStore({ dbPath: db });
          for (; n < target; n++) {
            store.upsert(done(`s-${String(n).padStart(3, "0")}`, { session: S, status: n % 3 === 0 ? "failed" : "completed" }));
            // Other sessions, no session, and tasks already read or still open around them.
            if (n % 4 === 0) store.upsert(done(`t-${n}`, { session: T }));
            if (n % 5 === 0) store.upsert(done(`x-${n}`));
            if (n % 6 === 0) {
              store.upsert(done(`r-${n}`, { session: S }));
              store.markRead(`r-${n}`);
            }
            if (n % 7 === 0) store.upsert({ ...done(`o-${n}`, { session: S }), status: "scheduled", completedAt: undefined, result: undefined });
          }
          store.close();
          const out = await same(`${target} unread`);
          expect(out.split("\n")[0], String(target)).toBe(`${target} Tidegap ${target === 1 ? "task" : "tasks"} queued from this session finished:`);
        }
      });

      it("job runs with and without the sweep's notice, a job id that is empty, and ties on the enqueue time", async () => {
        const store = new TaskStore({ dbPath: db });
        // Ties: the ledger's order (enqueue time, then insert order) decides.
        for (const id of ["tie-c", "tie-a", "tie-b"]) store.upsert(done(id, { session: S, enqueuedAt: "2026-06-01T09:00:00.000Z" }));
        store.upsert(done("job-1~1", { session: S, jobId: "job-1" }));
        store.upsert(done("job-1~2", { session: S, jobId: "job-1" }));
        store.recordSessionNotice("job-1~2", { reasons: ["matched"], wake: true });
        store.upsert(done("job-2~1", { session: T, jobId: "job-2" }));
        store.recordSessionNotice("job-2~1", { reasons: ["failed"], wake: false });
        store.upsert(done("empty-job", { session: S }));
        store.close();
        // A writer that stores an empty job id (not one this CLI writes): the hook treats it as no job, as before.
        const req = createRequire(import.meta.url);
        type Raw = { prepare(sql: string): { run(): unknown }; close(): void };
        let h: Raw;
        try {
          h = new (req("node:sqlite") as { DatabaseSync: new (p: string) => Raw }).DatabaseSync(db);
        } catch {
          h = new (req("better-sqlite3") as new (p: string) => Raw)(db);
        }
        h.prepare(`UPDATE tasks SET job_id = '' WHERE task_id = 'empty-job'`).run();
        h.close();
        const out = await same("jobs and ties");
        expect(out).toContain("- tie-c completed\n- tie-a completed\n- tie-b completed");
        expect(out).toContain("- job-1~2 completed");
        expect(out).not.toContain("job-1~1");
      });
    });

    it("input that is not JSON, or names no session, prints today's line", async () => {
      seedSessions();
      for (const hookInput of ["not json", "{}", input("${CLAUDE_SESSION_ID}")]) {
        expect((await runQueueList({ db, hook: true, hookInput })).rendered).toBe(
          "3 unread Tidegap tasks, run `tidegap ui` to read them.",
        );
      }
    });

    it("show prints the origin, how it ran and the command that opens the fork", async () => {
      seedSessions();
      const store = new TaskStore({ dbPath: db });
      const spec = { type: "provider_call", provider: "claude-code", model: "default", prompt: "p", origin: { agent: "claude-code", via: "hook" } };
      for (const id of ["s-fork", "s-fresh"]) store.upsert({ ...store.get(id)!, bodyJson: JSON.stringify(spec) });
      store.close();
      const fork = (await runQueueShow("s-fork", { db, markRead: false })).rendered;
      expect(fork).toMatch(/^origin: claude-code session 11111111 in \/work\/app$/m);
      expect(fork).toMatch(/^ran: fork f1a2b3c4 of 11111111$/m);
      expect(fork).toContain(`open: cd /work/app && claude --resume ${FORK}`);
      const fresh = (await runQueueShow("s-fresh", { db, markRead: false })).rendered;
      expect(fresh).toMatch(/^ran: fresh \(too-large, about 620k tokens\)$/m);
      expect(fresh).not.toContain("open:");
      const none = (await runQueueShow("t-other", { db, markRead: false })).rendered;
      expect(none).not.toMatch(/^ran:/m);
      expect(none).toMatch(/^origin: mcp \(\/work\/app\)$/m);
    });
  });

  it("prints nothing when nothing is unread", async () => {
    seedDone(0);
    expect((await runQueueList({ db, hook: true })).rendered).toBe("");
  });

  it("prints nothing for a missing ledger and does not create one", async () => {
    const missing = join(dir, "nope", "queue.db");
    expect((await runQueueList({ db: missing, hook: true })).rendered).toBe("");
    expect(existsSync(missing)).toBe(false);
  });

  // Updates plan U6 (KTD14): the release check's line after the task lines, on a
  // new session only, from the cache (an injected path); never the network.
  describe("the release check's line", () => {
    const cachePath = () => join(dir, "update-check.json");
    const update = (extra: Record<string, unknown> = {}) => ({ cachePath: cachePath(), envFile: null, env: {}, kind: "npm-global" as const, installed: () => "1.0.0", ...extra });
    const hook = (source: string | undefined, extra: Record<string, unknown> = {}, ledger = db) =>
      runQueueList({ db: ledger, hook: true, hookInput: JSON.stringify({ session_id: "s-1", source }), update: update(extra) }).then((r) => r.rendered);
    const NEWER = "Tidegap 99.0.0 is out. You have 1.0.0. Run tidegap update.";
    beforeEach(() => writeFileSync(cachePath(), JSON.stringify({ checked_at: "2026-06-01T10:00:00.000Z", latest: "99.0.0", error_at: null, error: null })));

    it("a new session gets the sentence once, after the unread line; resume, clear and compact get none", async () => {
      seedDone(1);
      const fetchSpy = vi.spyOn(globalThis, "fetch");
      for (const source of ["startup", undefined]) {
        expect(await hook(source), String(source)).toBe(`1 unread Tidegap task, run \`tidegap ui\` to read them.\n${NEWER}`);
      }
      for (const source of ["resume", "clear", "compact"]) {
        expect(await hook(source), source).toBe("1 unread Tidegap task, run `tidegap ui` to read them.");
      }
      // No hook input (the older hook's form) or input that is not JSON: no line.
      expect((await runQueueList({ db, hook: true, update: update() })).rendered).not.toContain(NEWER);
      expect((await runQueueList({ db, hook: true, hookInput: "not json", update: update() })).rendered).not.toContain(NEWER);
      expect(fetchSpy).not.toHaveBeenCalled();
      fetchSpy.mockRestore();
    });

    it("with no ledger, the sentence alone; current, off and unknown print nothing", async () => {
      const missing = join(dir, "nope", "queue.db");
      expect(await hook("startup", {}, missing)).toBe(NEWER);
      expect(existsSync(missing)).toBe(false);
      expect(await hook("startup", { kind: "source" }, missing)).toBe("Tidegap 99.0.0 is out. You have 1.0.0. Update it the way you installed it.");
      expect(await hook("startup", { env: { TIDEGAP_UPDATE_CHECK: "off" } }, missing)).toBe("");
      writeFileSync(cachePath(), JSON.stringify({ checked_at: "2026-06-01T10:00:00.000Z", latest: "0.0.1", error_at: null, error: null }));
      expect(await hook("startup", {}, missing)).toBe("");
      rmSync(cachePath());
      expect(await hook("startup", {}, missing)).toBe("");
    });
  });

  describe("hooks.json command", () => {
    const hooksFile = join(__dirname, "..", "..", "claude-code-plugin", "hooks", "hooks.json");
    const command = (
      JSON.parse(readFileSync(hooksFile, "utf8")) as {
        hooks: { SessionStart: Array<{ hooks: Array<{ type: string; command: string }> }> };
      }
    ).hooks.SessionStart[0]!.hooks[0]!;

    function runHook(stub: string | null, name = "tidegap", input = ""): { status: number | null; stdout: string } {
      const bin = join(dir, "bin");
      mkdirSync(bin, { recursive: true });
      if (stub !== null) {
        writeFileSync(join(bin, name), `#!/bin/sh\n${stub}\n`);
        chmodSync(join(bin, name), 0o755);
      }
      // HOME is the test dir, so the runtime fallback of hooks/find-cli.sh finds nothing.
      const r = spawnSync("/bin/sh", ["-c", command.command], {
        env: { PATH: `${bin}:/usr/bin:/bin`, HOME: dir, CLAUDE_PLUGIN_ROOT: join(__dirname, "..", "..", "claude-code-plugin") },
        encoding: "utf8",
        input,
      });
      return { status: r.status, stdout: r.stdout };
    }

    it("is a command hook", () => {
      expect(command.type).toBe("command");
    });

    it("runs hooks/session-start.sh", () => {
      expect(command.command).toBe('sh "${CLAUDE_PLUGIN_ROOT}/hooks/session-start.sh"; exit 0');
    });

    it("says once, at startup, that no CLI was found when neither tidegap nor ebb is installed", () => {
      const line = runHook(null, "tidegap", '{"session_id":"abc12345","source":"startup"}');
      expect(line.status).toBe(0);
      expect(line.stdout).toMatch(/^Tidegap: no tidegap CLI found .* task notices and wakes are off\. Install it \(npm install -g @tidegap\/cli\)/);
      expect(runHook(null, "tidegap", '{"session_id":"abc12345","source":"resume"}')).toEqual({ status: 0, stdout: "" });
    });

    it("stays silent with exit 0 when an older ebb rejects --hook", () => {
      expect(runHook(`echo "error: unknown option '--hook'" >&2; exit 1`, "ebb")).toEqual({ status: 0, stdout: "" });
    });

    it("falls back to the 0.17 ebb command when tidegap is absent", () => {
      expect(runHook(`echo "1 unread task via $0"`, "ebb").stdout).toMatch(/via .*\/ebb\n$/);
    });

    it("hands the hook input to tidegap through --hook-input -", () => {
      const out = runHook(`echo "args: $*"; cat`, "tidegap", '{"session_id":"abc12345"}');
      expect(out.stdout).toBe('args: queue list --unread --hook --hook-input -\n{"session_id":"abc12345"}');
    });

    it("falls back to the plain hook call when an older tidegap rejects --hook-input", () => {
      const stub = `case "$*" in *hook-input*) echo "error: unknown option '--hook-input'" >&2; exit 1 ;; *) echo "1 unread Tidegap task" ;; esac`;
      expect(runHook(stub, "tidegap", "{}")).toEqual({ status: 0, stdout: "1 unread Tidegap task\n" });
    });

    it("passes the CLI line through", () => {
      expect(runHook(`echo "2 unread Tidegap tasks, run \\\`tidegap ui\\\` to read them."`).stdout).toBe(
        "2 unread Tidegap tasks, run `tidegap ui` to read them.\n",
      );
    });
  });
});

describe("readStdinText: the text of a - argument", () => {
  // Reads fd 0, so the real path runs in its own node process with a piped stdin.
  const read = (input: string, maxBytes: number) =>
    spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { readStdinText } from ${JSON.stringify(new URL("../dist/commands/queue.js", import.meta.url).href)};
        try { process.stdout.write(readStdinText("queue add", "text -", ${maxBytes})); } catch (e) { console.error(e.message); process.exit(e.exitCode ?? 1); }`,
      ],
      { encoding: "utf8", input },
    );

  it("returns the piped text up to the byte cap and refuses one byte more with exit 2", () => {
    const ok = read("héllo", 6);
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.stdout).toBe("héllo");
    const over = read("héllo!", 6);
    expect(over.status).toBe(2);
    expect(over.stderr.trim()).toBe("queue add: stdin holds more than 6 bytes");
  });

  it("refuses a terminal", () => {
    const was = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
    try {
      expect(() => readStdinText("queue reply", "text -", 10)).toThrow(new UsageError("queue reply: text - reads stdin, and stdin is a terminal"));
    } finally {
      if (was) Object.defineProperty(process.stdin, "isTTY", was);
      else delete (process.stdin as { isTTY?: boolean }).isTTY;
    }
  });

  it("an empty or blank text from stdin is refused before anything is queued", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tidegap-stdin-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const db = join(dir, "queue.db");
    for (const text of ["", "  \n"]) {
      const err = await runQueueAdd("-", { db, feed: mockGridFeed(), region: "DE", by: "1h", workDir: dir, readStdin: () => text }).then(
        () => undefined,
        (e: unknown) => e as UsageError,
      );
      expect(err).toBeInstanceOf(UsageError);
      expect(err!.message).toMatch(/the prompt is empty$/);
    }
    if (existsSync(db)) {
      const store = new TaskStore({ dbPath: db });
      try {
        expect(store.list()).toHaveLength(0);
      } finally {
        store.close();
      }
    }
  });
});

describe("actionScheduler and the EIA line", () => {
  // The line is printed once per process, so each case runs in its own node process.
  const script = (dbPath: string) => `
    import { actionScheduler } from ${JSON.stringify(new URL("../dist/commands/queue.js", import.meta.url).href)};
    const s = actionScheduler({ dbPath: ${JSON.stringify(dbPath)} });
    await s.feed.fetchForecast("US-CAL-CISO", 3);
    await s.feed.fetchForecast("US-CAL-CISO", 3);
    s.shutdown();`;
  const run = (env: Record<string, string>) => {
    const dir = mkdtempSync(join(tmpdir(), "tidegap-eia-"));
    try {
      const r = spawnSync(process.execPath, ["--input-type=module", "-e", script(join(dir, "queue.db"))], {
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir, ...env },
        encoding: "utf8",
      });
      expect(r.status, r.stderr).toBe(0);
      return r.stderr.split("\n").filter((l) => l.includes("no EIA API key")).length;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it("builds a quiet feed: no EIA line without TIDEGAP_VERBOSE, one line with TIDEGAP_VERBOSE=1", () => {
    expect(run({})).toBe(0);
    expect(run({ TIDEGAP_VERBOSE: "1" })).toBe(1);
  });
});

describe("queue write commands (ui v2)", () => {
  let dir: string;
  let db: string;
  const H = 3_600_000;
  const spec = (prompt: string) =>
    JSON.stringify({ type: "provider_call", provider: "anthropic", model: "claude-sonnet-4-6", prompt });

  async function seedPending(taskId: string, extra: Partial<TaskRecord> = {}): Promise<void> {
    const store = new TaskStore({ dbPath: db });
    store.upsert({
      taskId,
      status: "scheduled",
      enqueuedAt: new Date().toISOString(),
      scheduledFor: new Date(Date.now() + 5 * H).toISOString(),
      deadline: new Date(Date.now() + 6 * H).toISOString(),
      region: "DE",
      bodyJson: spec(`prompt of ${taskId}`),
      ...extra,
    } as TaskRecord);
    store.close();
  }
  const row = (id: string) => {
    const store = new TaskStore({ dbPath: db });
    try {
      return store.get(id);
    } finally {
      store.close();
    }
  };
  const feed = mockGridFeed();

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-cli-write-"));
    db = join(dir, "queue.db");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("cancel cancels; --series also ends the series", async () => {
    await seedPending("a");
    await seedPending("s", { seriesId: "s", repeat: "weekly" });
    expect(await runQueueCancel("a", { db, feed })).toMatch(/a: cancelled/);
    expect(row("a")?.status).toBe("cancelled");
    expect(await runQueueCancel("s", { db, feed, series: true })).toMatch(/series s ended/);
    expect(row("s")?.repeat).toBe("none");
    expect(row("s~2")).toBeUndefined();
  });

  it("run-now marks the row due and expedited and names the next tick", async () => {
    await seedPending("r");
    const out = await runQueueRunNow("r", { db, feed });
    expect(out).toMatch(/runs on the next tick \(last tick: never recorded\)/);
    expect(row("r")?.intensitySource).toBe("expedited");
    expect(Date.parse(row("r")!.scheduledFor!)).toBeLessThanOrEqual(Date.now());
  });

  it("run-now on a run of a job while another run of the job is active says it waits for that run", async () => {
    await seedPending("j~1", { jobId: "j", status: "running" });
    await seedPending("j~2", { jobId: "j" });
    const out = await runQueueRunNow("j~2", { db, feed });
    expect(out).toMatch(/\nwaits for j~1, another run of job j that is active, and runs at a tick after it ends \(last tick: never recorded\)$/);
    expect(row("j~2")).toMatchObject({ status: "scheduled", intensitySource: "expedited" });
  });

  it("covers AE5: retry of a failed command task writes scheduled due now with a retry event and names the next tick", async () => {
    const command = JSON.stringify({ type: "provider_call", provider: "command", model: "none", prompt: "", command: { run: "./check", cwd: dir, secrets: [], origin: "cli" } });
    await seedPending("c", { status: "failed", bodyJson: command, error: "command exited with code 1", completedAt: new Date().toISOString() });
    const out = await runQueueRetry("c", { db, feed });
    expect(out).toMatch(/^c: queued for a retry\nstatus: scheduled\n/);
    expect(out).toMatch(/runs on the next tick \(last tick: never recorded\)/);
    expect(row("c")).toMatchObject({ status: "scheduled", error: undefined, completedAt: undefined });
    expect(Date.parse(row("c")!.scheduledFor!)).toBeLessThanOrEqual(Date.now());
    const store = new TaskStore({ dbPath: db });
    try {
      expect(store.listTaskEvents("c").at(-1)).toMatchObject({ kind: "rescheduled", actor: "cli", details: expect.objectContaining({ reason: "retry" }) });
    } finally {
      store.close();
    }
    // A second retry finds the row scheduled: refused, nothing written.
    await expect(runQueueRetry("c", { db, feed })).rejects.toThrow(/has status scheduled; retry is only valid on failed tasks/);
  });

  it("retry refuses a task that has not failed and a run of a job", async () => {
    await seedPending("p");
    await expect(runQueueRetry("p", { db, feed })).rejects.toThrow(/retry is only valid on failed tasks/);
    await seedPending("j~1", { status: "failed", jobId: "job-1", error: "boom" });
    await expect(runQueueRetry("j~1", { db, feed })).rejects.toThrow(/which retries failed runs itself/);
  });

  it("reschedule --by, --at and --day change the row as the core specifies", async () => {
    await seedPending("x");
    await runQueueReschedule("x", { db, feed, by: "30h" });
    const by = row("x")!;
    expect(Date.parse(by.deadline!)).toBeGreaterThan(Date.now() + 29 * H);
    const at = new Date(Date.now() + 10 * H).toISOString();
    await runQueueReschedule("x", { db, feed, at });
    expect(row("x")?.scheduledFor).toBe(at);
    const t = new Date(Date.now() + 2 * 24 * H);
    const day = `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, "0")}-${String(t.getDate()).padStart(2, "0")}`;
    await runQueueReschedule("x", { db, feed, day });
    const { dayStart, dayEnd } = localDayBounds(day);
    const s = Date.parse(row("x")!.scheduledFor!);
    expect(s).toBeGreaterThanOrEqual(dayStart.getTime());
    expect(s).toBeLessThanOrEqual(dayEnd.getTime());
    await expect(runQueueReschedule("x", { db, feed })).rejects.toThrow(/exactly one/);
  });

  describe("reschedule --after-limit-reset", () => {
    const usage = () => ({ cachePath: join(dir, "usage.json"), configPath: join(dir, "config"), env: {} });
    function seedLimits(fivePct: number, fiveReset: Date): void {
      writeUsageCache(
        {
          version: 1,
          claude: {
            statusline: {
              fetched_at: new Date().toISOString(),
              data: {
                five_hour: { pct: fivePct, resets_at: fiveReset.toISOString() },
                seven_day: { pct: 40, resets_at: new Date(Date.now() + 3 * 24 * H).toISOString() },
                scoped: [],
              },
            },
          },
        },
        usage().cachePath,
      );
    }

    it("with an exhausted 5 h window stores notBefore = that reset", async () => {
      await seedPending("x");
      const reset = new Date(Math.ceil((Date.now() + 3 * H) / 60_000) * 60_000);
      seedLimits(100, reset);
      const out = await runQueueReschedule("x", { db, feed, afterLimitReset: true, usage: usage() });
      expect(out).toMatch(/rescheduled after the 5h limit reset/);
      const r = row("x")!;
      expect(r.notBefore).toBe(reset.toISOString());
      expect(Date.parse(r.scheduledFor!)).toBeGreaterThan(reset.getTime());
    });

    it("with no limit state refuses with the cause", async () => {
      await seedPending("x");
      await expect(runQueueReschedule("x", { db, feed, afterLimitReset: true, usage: usage() })).rejects.toThrow(
        /limit state unavailable/,
      );
      expect(row("x")!.notBefore).toBeUndefined();
    });

    it("cannot be combined with --at", async () => {
      await seedPending("x");
      await expect(
        runQueueReschedule("x", { db, feed, afterLimitReset: true, at: "2h", usage: usage() }),
      ).rejects.toThrow(/exactly one of --by, --at, --day, --deadline or --after-limit-reset/);
    });
  });

  describe("later (coherence U6)", () => {
    // Local wall clock 2026-10-20 15:00; only Date is faked, timers stay real.
    const NOW = new Date(2026, 9, 20, 15, 0, 0, 0);
    const M = 60_000;
    const noReset = async () => null;
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(NOW);
    });
    afterEach(() => vi.useRealTimers());

    it("--until +2h on a task planned in 30 minutes: not before 2 h 30 min from now", async () => {
      await seedPending("a", { scheduledFor: new Date(NOW.getTime() + 30 * M).toISOString() });
      const out = await runQueueLater("a", { db, feed, until: "+2h", limitReset: noReset });
      expect(row("a")!.notBefore).toBe(new Date(NOW.getTime() + 150 * M).toISOString());
      expect(out).toContain("a: moved later (not before 17:30)");
    });

    it("--until tonight on a task already planned for 23:00 is refused and names 23:00", async () => {
      await seedPending("n", { scheduledFor: new Date(2026, 9, 20, 23, 0).toISOString() });
      await expect(runQueueLater("n", { db, feed, until: "tonight", limitReset: noReset })).rejects.toThrow(
        /already planned for 23:00/,
      );
    });

    it("--until 9:00 at 10:00 means tomorrow 09:00", () => {
      const at10 = new Date(2026, 9, 20, 10, 0);
      expect(parseLaterUntil("9:00", at10)).toEqual({ until: new Date(2026, 9, 21, 9, 0) });
      expect(parseLaterUntil("tomorrow 9:00", at10)).toEqual({ until: new Date(2026, 9, 21, 9, 0) });
      expect(parseLaterUntil("11:30", at10)).toEqual({ until: new Date(2026, 9, 20, 11, 30) });
      expect(parseLaterUntil("tomorrow", at10)).toEqual({ preset: "tomorrow_morning" });
    });

    it("--until after-limit-reset with no reset time is refused with the --reset-at hint", async () => {
      await seedPending("r");
      await expect(runQueueLater("r", { db, feed, until: "after-limit-reset", limitReset: noReset })).rejects.toThrow(
        /needs the reset time; pass --reset-at/,
      );
    });

    it("--preset after_limit_reset uses the plugged-in reset source", async () => {
      await seedPending("u", { scheduledFor: new Date(NOW.getTime() + 30 * M).toISOString() });
      const reset = new Date(NOW.getTime() + 3 * 60 * M);
      await runQueueLater("u", { db, feed, preset: "after_limit_reset", limitReset: async () => ({ at: reset, source: "usage:five_hour" }) });
      expect(row("u")!.notBefore).toBe(new Date(reset.getTime() + 5 * M).toISOString());
    });

    it("--delay <minutes> counts from the planned start; --reset-at HH:MM sets the reset", async () => {
      await seedPending("d", { scheduledFor: new Date(NOW.getTime() + 60 * M).toISOString() });
      await runQueueLater("d", { db, feed, delay: "45", limitReset: noReset });
      expect(row("d")!.notBefore).toBe(new Date(NOW.getTime() + 105 * M).toISOString());
      await seedPending("e", { scheduledFor: new Date(NOW.getTime() + 30 * M).toISOString() });
      await runQueueLater("e", { db, feed, until: "after-limit-reset", resetAt: "18:00", limitReset: noReset });
      expect(row("e")!.notBefore).toBe(new Date(2026, 9, 20, 18, 5).toISOString());
    });

    it("reschedule --by 2h on a task due 23:59 never sets an earlier deadline and prints the alias notice", async () => {
      const deadline = new Date(2026, 9, 20, 23, 59).toISOString();
      await seedPending("b", { scheduledFor: new Date(NOW.getTime() + 30 * M).toISOString(), deadline });
      const notes: string[] = [];
      await runQueueReschedule("b", { db, feed, by: "2h", limitReset: noReset, notice: (l) => notes.push(l) });
      const r = row("b")!;
      expect(Date.parse(r.deadline!)).toBeGreaterThanOrEqual(Date.parse(deadline));
      expect(Date.parse(r.notBefore!)).toBeGreaterThan(NOW.getTime() + 30 * M);
      expect(notes).toEqual(["note: `queue reschedule --by` is now `queue later b --until +2h`; it never moves a task earlier."]);
    });

    it("--until garbage lists the accepted forms; two targets are refused", async () => {
      await seedPending("g");
      await expect(runQueueLater("g", { db, feed, until: "garbage", limitReset: noReset })).rejects.toThrow(
        /use one of: \+<dur>.*tonight, tomorrow, tomorrow HH:MM, HH:MM, an ISO-8601 time, after-limit-reset/,
      );
      await expect(runQueueLater("g", { db, feed, until: "+1h", delay: "5" })).rejects.toThrow(/exactly one/);
    });
  });

  it("reply on a completed task queues a child; on a cancelled one refuses", async () => {
    const store = new TaskStore({ dbPath: db });
    store.upsert({
      taskId: "done",
      status: "completed",
      enqueuedAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
      region: "DE",
      bodyJson: spec("first"),
      result: { text: "answer" },
    } as TaskRecord);
    store.close();
    const out = await runQueueReply("done", "more please", { db, feed, by: "2h" });
    const childId = /reply queued as (\S+)/.exec(out)![1]!;
    expect(row(childId)?.parentTaskId).toBe("done");
    await seedPending("c");
    await runQueueCancel("c", { db, feed });
    await expect(runQueueReply("c", "x", { db, feed })).rejects.toThrow(/is cancelled/);
  });

  it("a refused action exits 1 with the core message", async () => {
    await seedPending("gone");
    await runQueueCancel("gone", { db, feed });
    const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`exit ${code}`);
    }) as never);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(
        buildProgram().parseAsync(["node", "tidegap", "queue", "run-now", "gone", "--db", db]),
      ).rejects.toThrow("exit 1");
      expect(err.mock.calls.flat().join(" ")).toMatch(/runNow: task gone is cancelled/);
    } finally {
      exit.mockRestore();
      err.mockRestore();
    }
  });

  it("show prints the resume line only with both cwd and session, cwd shell-quoted", async () => {
    await seedPending("with", { originCwd: "/work/my dir", originSessionId: "sess-12345678" });
    await seedPending("without", { originCwd: "/work" });
    const a = await runQueueShow("with", { db, markRead: false });
    expect(a.rendered).toContain("resume: cd '/work/my dir' && claude --resume sess-12345678");
    const b = await runQueueShow("without", { db, markRead: false });
    expect(b.rendered).not.toContain("resume:");
  });

  it("show prints series, repeat, parent and children", async () => {
    await seedPending("p", { seriesId: "p", repeat: "daily" });
    await seedPending("kid", { parentTaskId: "p" });
    const out = (await runQueueShow("p", { db, markRead: false })).rendered;
    expect(out).toContain("series: p");
    expect(out).toContain("repeat: daily");
    expect(out).toContain("children: kid");
  });

  it("list --series lists occurrences oldest first", async () => {
    await seedPending("q~3", { seriesId: "q", repeat: "weekly" });
    await seedPending("q", { seriesId: "q", repeat: "weekly" });
    await seedPending("q~2", { seriesId: "q", repeat: "weekly" });
    await seedPending("other");
    const res = await runQueueList({ db, series: "q" });
    expect(res.rows.map((r) => r.taskId)).toEqual(["q", "q~2", "q~3"]);
    const lines = res.rendered.split("\n").filter((l) => /^q/.test(l));
    expect(lines.map((l) => l.split(" ")[0])).toEqual(["q", "q~2", "q~3"]);
    const json = JSON.parse((await runQueueList({ db, series: "q", json: true })).rendered);
    expect(json.tasks[0]).toMatchObject({
      display_title: "prompt of q",
      series_id: "q",
      repeat: "weekly",
      provider: "anthropic",
      model: "claude-sonnet-4-6",
    });
  });
});

describe("queue cancel --series on a job's run and --all, reschedule --deadline, reply from stdin", () => {
  const SESSION = "5e55a0b1-2222-4333-8444-955566667777";
  const H = 3_600_000;
  const feed = mockGridFeed();
  let dir: string;
  let db: string;
  const inside = (projectDir: string): SessionSources => ({
    claudePid: () => 42,
    readCapture: (pid) => (pid === 42 ? { sessionId: SESSION, pid, projectDir } : undefined),
    envSessionId: () => undefined,
  });
  const marker = () => wakeMarkerPath(SESSION)!;
  const spec = (prompt: string) => JSON.stringify({ type: "provider_call", provider: "anthropic", model: "claude-sonnet-4-6", prompt });
  function seed(taskId: string, extra: Partial<TaskRecord> = {}, path = db): void {
    const store = new TaskStore({ dbPath: path });
    store.upsert({
      taskId,
      status: "scheduled",
      enqueuedAt: new Date().toISOString(),
      scheduledFor: new Date(Date.now() + 2 * H).toISOString(),
      deadline: new Date(Date.now() + 3 * H).toISOString(),
      region: "DE",
      bodyJson: spec(`prompt of ${taskId}`),
      ...extra,
    } as TaskRecord);
    store.close();
  }
  const row = (id: string, path = db) => {
    const store = new TaskStore({ dbPath: path });
    try {
      return store.get(id);
    } finally {
      store.close();
    }
  };
  const jobOf = (jobId: string, path = db) => {
    const store = new TaskStore({ dbPath: path });
    try {
      return store.getJob(jobId);
    } finally {
      store.close();
    }
  };
  async function usageError(p: Promise<unknown>): Promise<UsageError> {
    try {
      await p;
    } catch (err) {
      expect(err).toBeInstanceOf(UsageError);
      return err as UsageError;
    }
    throw new Error("expected a usage error");
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-cli-parity-"));
    db = join(dir, "queue.db");
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(join(homedir(), ".tidegap"), { recursive: true, force: true });
  });

  it("--series on a job's pending run ends the job, cancels the run and releases the session's wake marker", async () => {
    const ledger = defaultDbPath();
    const made = await runJobsAdd({ db: ledger, feed, title: "nightly", daily: true, prompt: "check the build", wake: "failures", sessionSources: inside(dir) });
    const jobId = /created (job-[0-9a-f]{8})/.exec(made)![1]!;
    expect(existsSync(marker())).toBe(true);
    const out = await runQueueCancel(`${jobId}~1`, { db: ledger, feed, series: true });
    expect(out.split("\n")).toContain(`job ${jobId}: ended`);
    expect(jobOf(jobId, ledger)?.status).toBe("removed");
    expect(row(`${jobId}~1`, ledger)?.status).toBe("cancelled");
    expect(existsSync(marker())).toBe(false);
  });

  it("a plain cancel of a job's run skips it and keeps the job", async () => {
    const made = await runJobsAdd({ db, feed, title: "nightly", daily: true, prompt: "check the build" });
    const jobId = /created (job-[0-9a-f]{8})/.exec(made)![1]!;
    const out = await runQueueCancel(`${jobId}~1`, { db, feed });
    expect(out).not.toContain("ended");
    expect(jobOf(jobId)?.status).toBe("active");
  });

  it("--all cancels every queued and scheduled task and prints the count; --status narrows it", async () => {
    seed("q1", { status: "queued", scheduledFor: undefined });
    seed("q2", { status: "queued", scheduledFor: undefined });
    seed("s1");
    seed("done", { status: "completed", completedAt: new Date().toISOString() });
    const res = await runQueueCancelAll({ db, feed });
    expect(res.rendered.split("\n")[0]).toBe("Cancelled 3 of 3 queued or scheduled tasks.");
    expect(res.refusals).toEqual([]);
    for (const id of ["q1", "q2", "s1"]) expect(row(id)?.status).toBe("cancelled");
    expect(row("done")?.status).toBe("completed");
    seed("q3", { status: "queued", scheduledFor: undefined });
    seed("s2");
    const only = await runQueueCancelAll({ db, feed, status: "scheduled" });
    expect(only.rendered.split("\n")[0]).toBe("Cancelled 1 of 1 scheduled tasks.");
    expect(row("s2")?.status).toBe("cancelled");
    expect(row("q3")?.status).toBe("queued");
    await usageError(runQueueCancelAll({ db, feed, status: "running" }));
  });

  it("--all leaves a task a tick claimed meanwhile running, names each task it could not cancel on stderr and exits 1", async () => {
    seed("ok");
    seed("claimed");
    seed("gone");
    const original = Scheduler.prototype.cancelIfPending;
    const spy = vi.spyOn(Scheduler.prototype, "cancelIfPending").mockImplementation(function (this: Scheduler, taskId, opts) {
      if (taskId === "gone") throw new Error(`cancelTask: task "gone" not found`);
      if (taskId === "claimed") {
        // A tick claims the row between the list and the cancel.
        const store = new TaskStore({ dbPath: db });
        try {
          store.upsert({ ...store.get("claimed")!, status: "running" });
        } finally {
          store.close();
        }
      }
      return original.call(this, taskId, opts);
    });
    onTestFinished(() => spy.mockRestore());
    const res = await runQueueCancelAll({ db, feed });
    expect(res.rendered).toBe("Cancelled 1 of 3 queued or scheduled tasks.");
    expect(res.refusals.sort()).toEqual(["claimed: it is running now, not cancelled", 'gone: cancelTask: task "gone" not found']);
    expect(row("ok")?.status).toBe("cancelled");
    expect(row("claimed")?.status).toBe("running");

    seed("ok2");
    seed("claimed", { status: "scheduled" });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    onTestFinished(() => {
      log.mockRestore();
      err.mockRestore();
      process.exitCode = undefined;
    });
    await buildProgram().parseAsync(["node", "tidegap", "queue", "cancel", "--all", "--db", db]);
    expect(process.exitCode).toBe(1);
    expect(err.mock.calls.flat()).toEqual(expect.arrayContaining(["claimed: it is running now, not cancelled"]));
    expect(log.mock.calls.flat().join("\n")).toMatch(/^Cancelled 1 of 3 queued or scheduled tasks\.$/m);
  });

  it("--all does not count a task another process cancelled first", async () => {
    seed("ok");
    seed("taken");
    const original = Scheduler.prototype.cancelIfPending;
    const spy = vi.spyOn(Scheduler.prototype, "cancelIfPending").mockImplementation(function (this: Scheduler, taskId, opts) {
      if (taskId === "taken") {
        // Another process cancels the row between the list and this cancel.
        const other = new Scheduler({ store: new TaskStore({ dbPath: db }), feed });
        try {
          other.cancelTask("taken");
        } finally {
          other.shutdown();
        }
      }
      return original.call(this, taskId, opts);
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    onTestFinished(() => {
      spy.mockRestore();
      log.mockRestore();
      err.mockRestore();
      process.exitCode = undefined;
    });
    await buildProgram().parseAsync(["node", "tidegap", "queue", "cancel", "--all", "--db", db]);
    // The line goes to stderr, but a cancel by another process is no refusal.
    expect(process.exitCode).toBeUndefined();
    expect(err.mock.calls.flat()).toEqual(["taken: it is cancelled now, not by this call"]);
    expect(log.mock.calls.flat().join("\n")).toMatch(/^Cancelled 1 of 2 queued or scheduled tasks\.$/m);
  });

  it("--all removes the wake marker of a session whose only wake task it cancelled", async () => {
    const ledger = defaultDbPath();
    await runQueueAdd("summarize the log", { db: ledger, feed, region: "DE", by: "6h", wake: true, workDir: dir, sessionSources: inside(dir) });
    expect(existsSync(marker())).toBe(true);
    const res = await runQueueCancelAll({ db: ledger, feed });
    expect(res.rendered).toMatch(/^Cancelled 1 of 1 /);
    expect(existsSync(marker())).toBe(false);
  });

  it("queue cancel takes exactly one of a task id or --all; --status and --series each go with one of them", async () => {
    const run = (args: string[]) => {
      const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
        throw new Error(`exit ${code}`);
      }) as never);
      const err = vi.spyOn(console, "error").mockImplementation(() => {});
      return buildProgram()
        .parseAsync(["node", "tidegap", "queue", "cancel", ...args, "--db", db])
        .then(
          () => ({ code: 0, err: err.mock.calls.flat().join(" ") }),
          (e: Error) => ({ code: Number(/exit (\d+)/.exec(e.message)?.[1]), err: err.mock.calls.flat().join(" ") }),
        )
        .finally(() => {
          exit.mockRestore();
          err.mockRestore();
        });
    };
    seed("x");
    expect(await run(["x", "--all"])).toMatchObject({ code: 2, err: expect.stringMatching(/pass a task id or --all, not both/) });
    expect(await run([])).toMatchObject({ code: 2, err: expect.stringMatching(/pass a task id or --all/) });
    expect(await run(["x", "--status", "queued"])).toMatchObject({ code: 2, err: expect.stringMatching(/--status goes with --all/) });
    expect(await run(["--all", "--series"])).toMatchObject({ code: 2, err: expect.stringMatching(/--series goes with a task id/) });
    expect(await run(["--all", "--release"])).toMatchObject({ code: 2, err: expect.stringMatching(/--release goes with a task id/) });
    expect(row("x")?.status).toBe("scheduled");
  });

  it("reschedule --deadline moves the deadline earlier and replans; with --at or in the past it is refused", async () => {
    seed("d");
    const out = await runQueueReschedule("d", { db, feed, deadline: "1h" });
    const r = row("d")!;
    expect(Date.parse(r.deadline!)).toBeLessThanOrEqual(Date.now() + H + 1000);
    expect(Date.parse(r.deadline!)).toBeGreaterThan(Date.now() + H - 60_000);
    expect(Date.parse(r.scheduledFor!)).toBeLessThanOrEqual(Date.parse(r.deadline!));
    expect(out.split("\n")[0]).toBe(`d: deadline moved to ${r.deadline}`);
    await expect(runQueueReschedule("d", { db, feed, deadline: "2h", at: "1h" })).rejects.toThrow(/exactly one of --by, --at, --day, --deadline or --after-limit-reset/);
    await expect(runQueueReschedule("d", { db, feed, deadline: "2020-01-01T00:00:00Z" })).rejects.toThrow(/--deadline .* is not in the future/);
    await expect(runQueueReschedule("d", { db, feed, deadline: "soon" })).rejects.toThrow(/^queue reschedule: --deadline: /);
    expect(row("d")!.deadline).toBe(r.deadline);
  });

  it("reply - reads the text from stdin; an empty stdin is refused", async () => {
    seed("done", { status: "completed", completedAt: new Date().toISOString(), result: { text: "answer" } } as Partial<TaskRecord>);
    const text = "and the \"$HOME\" `part`\n";
    const out = await runQueueReply("done", "-", { db, feed, readStdin: () => text });
    const childId = /reply queued as (\S+)/.exec(out)![1]!;
    expect(row(childId)?.parentTaskId).toBe("done");
    expect(JSON.parse(row(childId)!.bodyJson!).prompt).toContain(text);
    await expect(runQueueReply("done", "-", { db, feed, readStdin: () => " \n" })).rejects.toThrow(/text must be 1 to 32000 characters/);
  });
});

describe("queue list text: open tasks and the 20 newest finished", () => {
  let dir: string;
  let db: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-cli-bounded-"));
    db = join(dir, "queue.db");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** Task `i` enqueued `i` minutes after the start; `finished` of them completed. */
  function seed(open: number, finished: number, extra: Partial<TaskRecord> = {}): void {
    const store = new TaskStore({ dbPath: db });
    const total = open + finished;
    // The open tasks are spread among the finished ones.
    const openAt = new Set(Array.from({ length: open }, (_, k) => Math.floor((k * total) / open)));
    const start = store.list().length;
    for (let i = start; i < start + total; i++) {
      const isOpen = openAt.has(i - start);
      store.upsert({
        taskId: `t-${String(i).padStart(4, "0")}`,
        status: isOpen ? "scheduled" : "completed",
        enqueuedAt: new Date(Date.UTC(2026, 10, 1, 0, i)).toISOString(),
        region: "DE",
        title: `task ${i}`,
        ...(isOpen ? {} : { completedAt: new Date(Date.UTC(2026, 10, 2, 0, i)).toISOString() }),
        ...extra,
      } as TaskRecord);
    }
    store.setMeta("last_tick_at", "2026-11-03T00:00:00.000Z");
    store.close();
  }

  /** The 0.29.1 text: every matching task, newest first. */
  function fullText(filter: Parameters<TaskStore["list"]>[0] = {}): string {
    const store = new TaskStore({ dbPath: db });
    try {
      return renderQueue([...store.list(filter)].reverse(), { lastTickAt: "2026-11-03T00:00:00.000Z" });
    } finally {
      store.close();
    }
  }

  const ids = (text: string) => text.split("\n").filter((l) => /^t-\d/.test(l)).map((l) => l.split(" ")[0]);

  it("3 open and 500 finished: the counts, the 3 open rows, the 20 newest finished rows and the last line", async () => {
    seed(3, 500);
    const { rendered } = await runQueueList({ db });
    const lines = rendered.split("\n");
    expect(lines.at(-1)).toBe(`480 older finished tasks not shown; tidegap queue list --db ${db} --all lists every task.`);
    expect(lines.at(-2)).toBe("503 tasks: 3 scheduled, 500 completed");
    expect(lines.at(-3)).toBe("last tick: 2026-11-03T00:00:00.000Z");
    const full = ids(fullText());
    const open = ids(fullText({ status: "scheduled" }));
    expect(open).toHaveLength(3);
    // The full list's order, minus the finished tasks older than the 20 newest.
    const newest = ids(fullText({ status: "completed" })).slice(0, 20);
    expect(ids(rendered)).toEqual(full.filter((id) => open.includes(id) || newest.includes(id)));
    // The table above the footer is the 0.29.1 table of those rows.
    const store = new TaskStore({ dbPath: db });
    const shown = store.list().filter((r) => ids(rendered).includes(r.taskId));
    store.close();
    expect(lines.slice(0, -2).join("\n")).toBe(renderQueue(shown.reverse(), { lastTickAt: "2026-11-03T00:00:00.000Z" }));
  });

  it("--all, --json and --hook are the 0.29.1 output", async () => {
    seed(3, 500);
    expect((await runQueueList({ db, all: true })).rendered).toBe(fullText());
    const json = JSON.parse((await runQueueList({ db, json: true })).rendered);
    expect(json.tasks).toHaveLength(503);
    expect((await runQueueList({ db, hook: true })).rendered).toBe("500 unread Tidegap tasks, run `tidegap ui` to read them.");
  });

  it("15 finished tasks: the 0.29.1 text, no footer", async () => {
    seed(2, 15);
    expect((await runQueueList({ db })).rendered).toBe(fullText());
    seed(0, 5); // 20 finished now: still nothing left out
    expect((await runQueueList({ db })).rendered).toBe(fullText());
  });

  it("a filter is bounded too, and the last line repeats it", async () => {
    seed(3, 40, { originSessionId: "session-0001" } as Partial<TaskRecord>);
    const completed = (await runQueueList({ db, status: "completed" })).rendered.split("\n");
    expect(ids(completed.join("\n"))).toEqual(ids(fullText({ status: "completed" })).slice(0, 20));
    expect(completed.at(-2)).toBe("40 tasks: 40 completed");
    expect(completed.at(-1)).toBe(
      `20 older finished tasks not shown; tidegap queue list --db ${db} --status completed --all lists every matching task.`,
    );
    const session = (await runQueueList({ db, session: "session-0001" })).rendered.split("\n");
    expect(session.at(-1)).toBe(
      `20 older finished tasks not shown; tidegap queue list --db ${db} --session session-0001 --all lists every matching task.`,
    );
    expect((await runQueueList({ db, status: "completed", all: true })).rendered).toBe(fullText({ status: "completed" }));
  });

  it("--series keeps its oldest-first order on the bounded rows", async () => {
    seed(1, 25, { seriesId: "s" } as Partial<TaskRecord>);
    const res = await runQueueList({ db, series: "s" });
    expect(res.rows).toHaveLength(21);
    expect(res.rows.map((r) => r.taskId)).toEqual([...res.rows.map((r) => r.taskId)].sort());
    expect(res.rendered.split("\n").at(-1)).toBe(
      `5 older finished tasks not shown; tidegap queue list --db ${db} --series s --all lists every matching task.`,
    );
  });

  it("the --all flag of `tidegap queue list` prints every task", async () => {
    seed(3, 30);
    const out: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((line: string) => void out.push(line));
    try {
      await buildProgram().parseAsync(["node", "tidegap", "queue", "list", "--db", db]);
      await buildProgram().parseAsync(["node", "tidegap", "queue", "list", "--all", "--db", db]);
    } finally {
      log.mockRestore();
    }
    expect(out[0]).toMatch(/\n10 older finished tasks not shown; tidegap queue list --db \S+ --all lists every task\.$/);
    expect(out[1]).toBe(fullText());
  });

  it("queue show finds a finished task the bounded list leaves out", async () => {
    seed(3, 500);
    expect(ids((await runQueueList({ db })).rendered)).not.toContain("t-0001");
    const shown = (await runQueueShow("t-0001", { db, markRead: false })).rendered;
    expect(shown).toMatch(/^task_id: t-0001$/m);
    expect(shown).toMatch(/^status: completed$/m);
  });

  it("queue show lists children in insertion order (same-millisecond children)", async () => {
    const store = new TaskStore({ dbPath: db });
    for (const id of ["p", "kid-b", "other", "kid-a", "kid-c"]) {
      store.upsert({
        taskId: id,
        status: "scheduled",
        enqueuedAt: "2026-11-01T00:00:00.000Z",
        region: "DE",
        ...(id.startsWith("kid") ? { parentTaskId: "p" } : {}),
      } as TaskRecord);
    }
    store.close();
    const out = (await runQueueShow("p", { db, markRead: false })).rendered;
    expect(out).toContain("children: kid-b, kid-a, kid-c");
  });
});

describe("queue cancel --release", () => {
  const feed = mockGridFeed();
  let dir: string;
  let db: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-cli-release-"));
    db = join(dir, "queue.db");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const NO_PID = 99_999_999;
  /** A running task that the process `pid` owns; the register entry has no child. */
  async function running(pid: number): Promise<string> {
    const s = new Scheduler({ dbPath: db, feed, signing: false });
    try {
      const { taskId } = await s.enqueueCommandTask({ run: "true", cwd: dir }, { deadline: new Date(Date.now() + 6 * 3_600_000), region: "DE" });
      s.runNow(taskId);
      const owner = { id: "tick-a", pid, started_at: new Date().toISOString() };
      const res = s.ledger()!.claimRun(taskId, { owner, now: Date.now(), describe: () => ({ long: false, event: { kind: "dispatched", details: { tick: owner } } }) });
      expect(res.claimed).toBe(true);
      return taskId;
    } finally {
      s.shutdown();
    }
  }
  const look = <T>(read: (store: TaskStore) => T): T => {
    const store = new TaskStore({ dbPath: db });
    try {
      return read(store);
    } finally {
      store.close();
    }
  };

  it("is refused while the owner lives, and changes nothing", async () => {
    const id = await running(process.ppid);
    const exec = () => ({ status: 0, stdout: "Thu Nov  5 09:00:00 2026\n" });
    await expect(runQueueCancel(id, { db, feed, release: true, exec })).rejects.toThrow("a tick still runs it");
    expect(look((s) => [s.get(id)!.status, s.runRegister().has(id)])).toEqual(["running", true]);
  });

  it("of a cancelled task is refused while its tick still stops the run, and works once the stop is over", async () => {
    const id = await running(process.ppid);
    // A child that proves nothing: that alone does not keep the run from a release.
    look((s) => s.setMeta("run_register", JSON.stringify({ [id]: { ...s.runRegister().get(id)!, child: { pid: "cut" } } })));
    const exec = () => ({ status: 0, stdout: "Thu Nov  5 09:00:00 2026\n" });
    await runQueueCancel(id, { db, feed, exec });
    await expect(runQueueCancel(id, { db, feed, release: true, exec })).rejects.toThrow("a tick still stops it, so it cannot be released yet");
    expect(look((s) => s.runRegister().has(id))).toBe(true);
    look((s) => s.annotateEvent(id, "cancelled", { stopped_run: true }));
    expect(await runQueueCancel(id, { db, feed, release: true, exec })).toContain("released");
    expect(look((s) => s.runRegister().has(id))).toBe(false);
  });

  it("of a task cancelled after its run had ended works while the tick lives", async () => {
    const id = await running(process.ppid);
    // A time limit ended the run, its child proves nothing, and the task was queued again: no tick stops anything for the cancel.
    look((s) => {
      s.setMeta("run_register", JSON.stringify({ [id]: { ...s.runRegister().get(id)!, child: { pid: "cut" } } }));
      s.upsert({ ...s.get(id)!, status: "scheduled" }, { kind: "attempt_failed", actor: "tick" });
    });
    const exec = () => ({ status: 0, stdout: "Thu Nov  5 09:00:00 2026\n" });
    await runQueueCancel(id, { db, feed, exec });
    expect(await runQueueCancel(id, { db, feed, release: true, exec })).toContain("released");
    expect(look((s) => s.runRegister().has(id))).toBe(false);
  });

  it("a cancel without it works when the list of running tasks cannot be read, with --series too", async () => {
    const s = new Scheduler({ dbPath: db, feed, signing: false });
    const due = async (repeat?: "daily") =>
      (await s.enqueueProviderCall({ type: "provider_call", provider: "anthropic", model: "m", prompt: "p" }, { deadline: new Date(Date.now() + 6 * 3_600_000), region: "DE", repeat })).taskId;
    let ids: string[];
    try {
      ids = [await due(), await due("daily")];
    } finally {
      s.shutdown();
    }
    look((store) => store.setMeta("run_register", "{ cut"));
    expect(await runQueueCancel(ids[0]!, { db, feed })).toContain("cancelled");
    expect(await runQueueCancel(ids[1]!, { db, feed, series: true })).toContain("cancelled");
    expect(look((store) => store.list({ status: "scheduled" }))).toEqual([]);
  });

  it.each(["another run", "no run"])("is refused when the task has %s after the check, and changes nothing", async (now) => {
    const id = await running(process.ppid);
    const exec = () => {
      // The check reads the start time of the owner; meanwhile a tick moves on.
      look((s) => {
        const run = s.runRegister().get(id)!;
        s.setMeta("run_register", JSON.stringify(now === "no run" ? {} : { [id]: { ...run, dispatchId: run.dispatchId + 1 } }));
      });
      return { status: 1 };
    };
    await expect(runQueueCancel(id, { db, feed, release: true, exec })).rejects.toThrow("its run changed during the check");
    expect(look((s) => [s.get(id)!.status, s.runRegister().has(id)])).toEqual(["running", now === "another run"]);
  });

  it("does not say released when the run ended by itself before its entry was removed", async () => {
    const id = await running(NO_PID);
    const endRun = vi.spyOn(TaskStore.prototype, "endRun").mockReturnValue(false);
    try {
      const out = await runQueueCancel(id, { db, feed, release: true });
      expect(out).toContain("not released: the run has already ended");
      expect(out).not.toContain("no longer holds back");
    } finally {
      endRun.mockRestore();
    }
  });

  it("run-now of a task whose earlier run has not stopped says that it waits", async () => {
    const id = await running(NO_PID);
    look((s) => s.upsert({ ...s.get(id)!, status: "scheduled" }));
    expect(await runQueueRunNow(id, { db, feed })).toContain("waits for the earlier run of this task to stop");
  });

  describe("without a task id", () => {
    it("clears a list of running tasks that cannot be read, and the task runs again", async () => {
      const id = await running(NO_PID);
      look((s) => {
        s.setMeta("run_register", "{ cut");
        s.upsert({ ...s.get(id)!, status: "scheduled" });
      });
      expect(await runQueueRunNow(id, { db, feed })).toContain("waits: the list of running tasks in the ledger cannot be read");
      expect(runQueueClearRuns({ db })).toBe("released: the list of running tasks is cleared, and due tasks start at the next tick");
      expect(look((s) => s.runRegister().size)).toBe(0);
      expect(await runQueueRunNow(id, { db, feed })).toContain("runs on the next tick");
    });

    it("is refused when the list can be read, and keeps its runs", async () => {
      const id = await running(NO_PID);
      expect(() => runQueueClearRuns({ db })).toThrow("the list of running tasks can be read, so --release needs the id of one task");
      expect(look((s) => s.runRegister().has(id))).toBe(true);
      expect(() => runQueueClearRuns({ db: join(dir, "none.db") })).toThrow("can be read");
      expect(existsSync(join(dir, "none.db"))).toBe(false);
    });

    it("is refused while a tick runs", async () => {
      await running(NO_PID);
      look((s) => s.setMeta("run_register", "{ cut"));
      const lock = takeTickLock(db, () => ({ status: 1 }));
      try {
        expect(() => runQueueClearRuns({ db })).toThrow("a tick runs now");
        expect(look((s) => s.getMeta("run_register"))).toBe("{ cut");
      } finally {
        lock!.release();
      }
    });

    it("is a command: --release alone", async () => {
      await running(NO_PID);
      look((s) => s.setMeta("run_register", "[]"));
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      try {
        await buildProgram().parseAsync(["node", "tidegap", "queue", "cancel", "--release", "--db", db]);
        expect(log.mock.calls.flat().join("\n")).toContain("the list of running tasks is cleared");
      } finally {
        log.mockRestore();
      }
    });
  });

  it("cancels the row of a dead owner and removes its entry; a second time there is nothing to release", async () => {
    const id = await running(NO_PID);
    expect(await runQueueCancel(id, { db, feed, release: true })).toMatch(/: cancelled[^]*released/);
    expect(look((s) => [s.get(id)!.status, s.runRegister().size])).toEqual(["cancelled", 0]);
    await expect(runQueueCancel(id, { db, feed, release: true })).rejects.toThrow("no run of it waits for a release");
  });
});
