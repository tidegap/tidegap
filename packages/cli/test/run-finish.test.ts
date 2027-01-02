/**
 * The setup and the finish step of a tick: each ended run is reported by
 * itself, once, in the order the runs end, and nothing that starts work
 * waits for a report.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createJob, DIGEST_AT_META_KEY, DIGEST_LAST_META_KEY, mockGridFeed, Scheduler, TaskStore, type CarbonAlert, type CarbonReceipt, type ChannelEvent } from "@tidegap/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CHANNEL_LAST_META_PREFIX, type ChannelSender } from "../src/channels/emit.js";
import { runTickOnce, type TickCommandOptions } from "../src/commands/tick.js";
import { CHANNEL_SEND_MS, FinishQueue } from "../src/run/finish.js";
import { setUpPass } from "../src/run/setup.js";

const KEYS = ["OLLAMA_HOST", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY", "TIDEGAP_CLAUDE_CODE", "TIDEGAP_TELEGRAM_BOT_TOKEN", "TELEGRAM_BOT_TOKEN", "TIDEGAP_NO_NOTIFY"];
const saved = new Map<string, string | undefined>();

let dir: string;
let dbPath: string;
/** What reached the channel: `<event kind> <task id>`, in order. */
let sent: string[];

const record: ChannelSender = async (_channel, _message, event) => void sent.push(label(event));
const label = (event: ChannelEvent) => `${event.kind} ${"task" in event ? event.task.taskId : ""}`.trim();

beforeEach(() => {
  for (const k of KEYS) {
    saved.set(k, process.env[k]);
    delete process.env[k];
  }
  process.env.TIDEGAP_CLAUDE_CODE = "0";
  process.env.OLLAMA_HOST = "http://ollama.test";
  dir = realpathSync(mkdtempSync(join(tmpdir(), "tidegap-run-finish-")));
  dbPath = join(dir, "queue.db");
  sent = [];
  ledger((s) => s.insertChannel({ id: "w", kind: "webhook", enabled: true, events: ["task_done", "task_failed"], config: {}, createdAt: new Date().toISOString() }));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const [k, v] of saved) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(dir, { recursive: true, force: true });
});

function ledger<T>(fn: (store: TaskStore) => T): T {
  const store = new TaskStore({ dbPath });
  try {
    return fn(store);
  } finally {
    store.close();
  }
}

const options = (extra: Partial<TickCommandOptions> = {}): TickCommandOptions => ({
  db: dbPath,
  region: "FR",
  envFile: join(dir, "no-env"),
  budgetConfig: join(dir, "no-config"),
  jobSecretsFile: join(dir, "no-secrets"),
  notify: false,
  sleepNow: null,
  channelSend: record,
  ...extra,
});

describe("the finish queue", () => {
  let scheduler: Scheduler;
  let alerts: CarbonAlert[];

  const open = (thresholdG: number) => {
    alerts = [];
    scheduler = new Scheduler({ dbPath, feed: mockGridFeed(), signing: false, carbonBudget: { windowKind: "daily", thresholdG }, onCarbonAlert: (a) => void alerts.push(a) });
  };
  afterEach(() => scheduler.shutdown());

  let lines: string[];
  async function queue(extra: Partial<TickCommandOptions> = {}): Promise<FinishQueue> {
    const setup = await setUpPass(options(), dbPath, "manual");
    lines = [];
    return new FinishQueue(options(extra), dbPath, () => setup, (line) => void lines.push(line), scheduler);
  }

  /** A run that completed just now, with 3 g on its receipt and a result file to write. */
  function completed(taskId: string): { taskId: string; status: "completed" } {
    const now = new Date().toISOString();
    mkdirSync(join(dir, "work"), { recursive: true });
    ledger((s) =>
      s.upsert({
        taskId,
        status: "completed",
        enqueuedAt: now,
        completedAt: now,
        region: "FR",
        title: `title ${taskId}`,
        originSessionId: "sess-finish-1",
        originCwd: join(dir, "work"),
        result: { text: `answer of ${taskId}` },
        receipt: { taskId, region: "FR", model: "m", provider: "ollama", ranAt: now, totalTokens: 8, estimatedCarbonGCo2: 3, actualCarbonGCo2: 3 } as unknown as CarbonReceipt,
        bodyJson: JSON.stringify({ type: "provider_call", provider: "ollama", model: "m", prompt: "p", handoff: { resultPath: join(dir, "work", `${taskId}.md`) } }),
      }),
    );
    return { taskId, status: "completed" };
  }

  it("two runs end together: two result files and two channel events, in the order the runs ended, before the tick ends", async () => {
    open(1000);
    const finish = await queue();
    for (const entry of [completed("b"), completed("a")]) finish.add(entry);
    await finish.settled();
    expect(sent).toEqual(["task_done b", "task_done a"]);
    for (const id of ["a", "b"]) {
      expect(readFileSync(join(dir, "work", `${id}.md`), "utf8")).toBe(`answer of ${id}`);
      const files = ledger((s) => s.listTaskEvents(id)).filter((e) => e.kind === "result_file");
      expect(files.map((e) => e.details)).toMatchObject([{ written: true }]);
    }
    await finish.endTick();
    expect(sent).toHaveLength(2);
    expect(lines).toEqual([]);
    expect(finish.busy).toBe(false);
  });

  it("a run held for a due daily summary sends its own message when another process sent that summary", async () => {
    open(1000);
    ledger((s) => {
      s.insertChannel({ id: "d", kind: "webhook", enabled: true, events: ["digest"], config: {}, createdAt: new Date().toISOString() });
      s.setMeta(DIGEST_AT_META_KEY, "00:00");
      s.setMeta(DIGEST_LAST_META_KEY, new Date(Date.now() - 30 * 3_600_000).toISOString());
    });
    const finish = await queue();
    finish.add(completed("a"));
    await finish.settled();
    expect(sent).toEqual([]);
    expect(finish.lost()).toEqual(["the message of a"]);
    ledger((s) => s.setMeta(DIGEST_LAST_META_KEY, new Date().toISOString()));
    await finish.endTick();
    expect(sent).toEqual(["task_done a"]);
  });

  describe("with a channel that is slow", () => {
    let started: string[];
    let end: Map<string, (err?: Error) => void>;
    const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
    const last = () => ledger((s) => JSON.parse(s.getMeta(`${CHANNEL_LAST_META_PREFIX}slow`) ?? "null") as unknown);

    /** Each send to `slow` ends when the test says so. */
    async function slowQueue(): Promise<FinishQueue> {
      open(1000);
      ledger((s) => s.insertChannel({ id: "slow", kind: "webhook", enabled: true, events: ["task_done"], config: {}, createdAt: "2026-01-01T00:00:00.000Z" }));
      started = [];
      end = new Map();
      return queue({
        channelSend: async (channel, _message, event) => {
          const what = `${channel.id} ${label(event)}`;
          started.push(what);
          if (channel.id === "slow") await new Promise<void>((resolve, reject) => end.set(what, (err) => (err ? reject(err) : resolve())));
        },
      });
    }

    it("sends to it one after the other in finish order, and to the other channel at once", async () => {
      const finish = await slowQueue();
      for (const entry of [completed("b"), completed("a")]) finish.add(entry);
      await turn();
      expect([...started].sort()).toEqual(["slow task_done b", "w task_done a", "w task_done b"]);
      expect(started.filter((s) => s.startsWith("w"))).toEqual(["w task_done b", "w task_done a"]);
      expect(finish.busy).toBe(true);
      expect(finish.lost()).toEqual(["the message of b", "the message of a"]);
      // The failure is recorded before the next send starts, so the success after it ends the backoff.
      end.get("slow task_done b")!(new Error("down"));
      await turn();
      expect(started.at(-1)).toBe("slow task_done a");
      expect(last()).toMatchObject({ ok: false, fails: 1 });
      end.get("slow task_done a")!();
      await finish.settled();
      expect(last()).toMatchObject({ ok: true });
      expect(last()).not.toHaveProperty("retry_at");
      expect(finish.lost()).toEqual([]);
    });

    it("gives a message up after 60 s: the next one goes out beside it, and both are counted until they end", async () => {
      const finish = await slowQueue();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      for (const entry of [completed("a"), completed("b")]) finish.add(entry);
      await turn();
      await vi.advanceTimersByTimeAsync(CHANNEL_SEND_MS - 1);
      expect(started).not.toContain("slow task_done b");
      await vi.advanceTimersByTimeAsync(1);
      expect(started).toContain("slow task_done b");
      expect(lines).toEqual(["tidegap: slow: task_done took more than 60 s; the next message to it does not wait for it"]);
      end.get("slow task_done b")!();
      await turn();
      expect(finish.lost()).toEqual(["the message of a"]);
      end.get("slow task_done a")!();
      await finish.settled();
      expect(finish.lost()).toEqual([]);
      expect(started).toHaveLength(4);
    });
  });

  it("sends nothing for a run whose outcome was dropped, also when a later run of the task completed", async () => {
    open(1000);
    const finish = await queue();
    finish.add({ ...completed("a"), status: "failed", error: "dropped", dropped: true });
    await finish.endTick();
    expect(sent).toEqual([]);
    finish.add(completed("a"));
    await finish.endTick();
    expect(sent).toEqual(["task_done a"]);
  });

  it("the carbon alert names the run that crossed the budget, not the first one reported", async () => {
    open(5);
    const finish = await queue();
    for (const entry of [completed("first"), completed("second"), completed("third")]) finish.add(entry);
    await finish.endTick();
    expect(alerts.map((a) => a.taskIdThatCrossed)).toEqual(["second"]);
  });

  it("a step that throws is one warning; the steps and runs after it still go", async () => {
    open(1000);
    const finish = await queue();
    scheduler.checkCarbonBudget = async () => Promise.reject(new Error("no budget"));
    for (const entry of [completed("a"), completed("b")]) finish.add(entry);
    await finish.endTick();
    expect(sent).toEqual(["task_done a", "task_done b"]);
    expect(lines).toEqual(["a", "b"].map((id) => `tidegap: the carbon budget check of ${id} failed: no budget`));
  });
});

describe("a tick and its finish queue", () => {
  function answers(): void {
    vi.stubGlobal("fetch", async () => Response.json({ model: "llama3.2:1b", message: { role: "assistant", content: "42" }, done: true, prompt_eval_count: 5, eval_count: 3 }));
  }
  const due = (taskId: string, agoMs: number) =>
    ledger((s) =>
      s.upsert({
        taskId,
        status: "scheduled",
        enqueuedAt: new Date(Date.now() - 60_000).toISOString(),
        scheduledFor: new Date(Date.now() - agoMs).toISOString(),
        region: "FR",
        title: `title ${taskId}`,
        bodyJson: JSON.stringify({ type: "provider_call", provider: "ollama", model: "llama3.2:1b", prompt: "hi" }),
      }),
    );

  it("a channel that hangs: the next run starts and its outcome is written first; after 60 s the other reports go on, and the tick keeps its lock until the step has ended", async () => {
    answers();
    due("a", 2_000);
    due("b", 1_000);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let release!: () => void;
    const hang = new Promise<void>((resolve) => (release = resolve));
    const started: string[] = [];
    const tick = runTickOnce(
      options({
        channelSend: async (channel, message, event) => {
          started.push(label(event));
          if (label(event) === "task_done a") await hang;
          await record(channel, message, event);
        },
      }),
    );
    let over = false;
    void tick.then(() => (over = true));
    const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
    for (let i = 0; i < 2_000 && !(started.length > 0 && ledger((s) => s.get("b"))!.status === "completed"); i++) await turn();
    expect(ledger((s) => s.get("b"))!.status).toBe("completed");
    expect(started).toEqual(["task_done a"]);

    await vi.advanceTimersByTimeAsync(CHANNEL_SEND_MS - 1);
    expect(started).toEqual(["task_done a"]);
    await vi.advanceTimersByTimeAsync(1);
    for (let i = 0; i < 2_000 && !sent.includes("task_done b"); i++) await turn();
    expect(sent).toEqual(["task_done b"]);
    expect(over).toBe(false);
    expect(existsSync(`${dbPath}.tick.lock`)).toBe(true);
    // No later tick sends its message again.
    release();
    const result = await tick;
    expect(existsSync(`${dbPath}.tick.lock`)).toBe(false);
    expect(result.message).toContain("tick: 2 inspected, 2 dispatched, 0 failed");
    expect(result.message).toContain("w: task_done took more than 60 s; the next message to it does not wait for it");
    await runTickOnce(options());
    expect(sent).toEqual(["task_done b", "task_done a"]);
  });

  /** A job whose due run fails for the third time in a row, bound to a session that hears of failures. */
  async function thirdFailure(): Promise<string> {
    const s = new Scheduler({ dbPath, feed: mockGridFeed(), signing: false });
    const job = await createJob(
      s,
      {
        title: "Disk monitor",
        cadence: { kind: "daily" },
        timeZone: "UTC",
        template: { runner: "command", command: "exit 3", cwd: dir, secrets: [] },
        wake: { on: "failures", sessionId: "77aa0b1c-3333-4444-8555-a66677778888", agent: "claude-code" },
      },
      { actor: "cli" },
    );
    const current = s.ledger()!.getJob(job.jobId)!;
    expect(s.ledger()!.updateJobIf({ ...current, consecutiveFailures: 2, retryUsed: 1 }, current.revision)).toBe(true);
    s.runNow(current.pendingTaskId!);
    s.shutdown();
    return job.jobId;
  }

  it("a job paused by its third failure sends one message, the pause notice", async () => {
    const jobId = await thirdFailure();
    const events: ChannelEvent[] = [];
    const opts = options({ channelSend: async (_c, _m, event) => void events.push(event) });
    expect((await runTickOnce(opts)).exitCode).toBe(1);
    await runTickOnce(opts);
    expect(ledger((l) => l.getJob(jobId))).toMatchObject({ status: "paused", consecutiveFailures: 3 });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: "task_failed", jobPaused: { jobId } });
  });

  it.each([
    { refused: 2, status: "paused", pauseLines: 1 },
    { refused: 3, status: "active", pauseLines: 0 },
  ])("a job sweep refused $refused time(s) at the third failure: the run waits for the sweep at the end of the tick and sends one message", async ({ refused, status, pauseLines }) => {
    const jobId = await thirdFailure();
    const notice = vi.spyOn(TaskStore.prototype, "recordSessionNotice");
    for (let i = 0; i < refused; i++) {
      notice.mockImplementationOnce(() => {
        throw new Error("disk I/O error");
      });
    }
    const events: ChannelEvent[] = [];
    const { message } = await runTickOnce(options({ channelSend: async (_c, _m, event) => void events.push(event) }));
    expect(message.split("\n").filter((l) => l.includes("disk I/O error"))).toHaveLength(refused);
    expect(ledger((l) => l.getJob(jobId))!.status).toBe(status);
    expect(events.map((e) => [e.kind, "jobPaused" in e && e.jobPaused !== undefined])).toEqual([["task_failed", status === "paused"]]);
    expect(message.split("\n").filter((l) => l.startsWith(`paused job ${jobId}`))).toHaveLength(pauseLines);
  });

  it.each([false, true])("prints the carbon alert once, when the run that crossed the budget ends (the next pass throws: %s)", async (throws) => {
    answers();
    due("a", 1_000);
    // The budget is used up before the tick, so the first run to end crosses it at any intensity of the mock grid.
    const now = new Date().toISOString();
    ledger((s) =>
      s.upsert({
        taskId: "before",
        status: "completed",
        enqueuedAt: now,
        completedAt: now,
        region: "FR",
        receipt: { taskId: "before", region: "FR", model: "m", provider: "ollama", ranAt: now, totalTokens: 8, estimatedCarbonGCo2: 3, actualCarbonGCo2: 3 } as unknown as CarbonReceipt,
      }),
    );
    writeFileSync(join(dir, "budget"), "TIDEGAP_CARBON_BUDGET_G=2\n");
    const out: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: string) => void out.push(line));
    if (throws) {
      const pass = Scheduler.prototype.pass;
      let passes = 0;
      vi.spyOn(Scheduler.prototype, "pass").mockImplementation(async function (this: Scheduler, ...args) {
        if (passes++ > 0) throw new Error("the pass broke");
        return pass.apply(this, args);
      });
    }
    const { message } = await runTickOnce(options({ budgetConfig: join(dir, "budget") }));
    expect(message).toContain("1 dispatched");
    expect(message.includes("a pass failed: the pass broke; the next one tries again")).toBe(throws);
    expect(out.join("\n").match(/CARBON BUDGET ALERT: daily .* \(crossed by task a\)/g)).toHaveLength(1);
  });
});

describe("the setup of a pass", () => {
  it("keeps the adapters of the last pass while the settings are the same, and builds new ones after a change", async () => {
    const first = await setUpPass(options(), dbPath, "manual");
    const same = await setUpPass(options(), dbPath, "manual", { before: first });
    expect(same.runners.adapters).toBe(first.runners.adapters);
    expect(same.feed).toBe(first.feed);
    process.env.OLLAMA_HOST = "http://other.test";
    const changed = await setUpPass(options(), dbPath, "manual", { before: same });
    expect(changed.runners.adapters).not.toBe(first.runners.adapters);
  });
});
