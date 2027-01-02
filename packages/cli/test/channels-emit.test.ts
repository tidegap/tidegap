/** Channel events from the tick and readiness (coherence U14, KTD12). */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  assessReadiness,
  createJob,
  DEFAULT_JOB_CAPS,
  JOB_FINAL_FAILURES_META_KEY,
  mockGridFeed,
  osChannel,
  pauseJob,
  removeJob,
  Scheduler,
  sweepJobs,
  TaskStore,
  TelegramClient,
  updateJob,
  type JobRecord,
  type ProviderAdapter,
  type Readiness,
  type TaskRecord,
} from "@tidegap/core";

import {
  capPayload,
  CHANNEL_LAST_META_PREFIX,
  channelSender,
  sendTelegramFiles,
  emitEvents,
  jobDigestLines,
  MAX_PAYLOAD_TEXT,
  MAX_PAYLOAD_TITLE,
  newEmitRound,
  NOT_READY_META_KEY,
  notReadyEvent,
  RUNNER_CODES,
  sendJobs,
  tickResultEvents,
  TICKER_CODES,
  writeLast,
} from "../src/channels/emit.js";
import { startFakeTelegram, type FakeTelegram } from "../../core-ts/test/fixtures/fake-telegram.js";
import { startFakeSink, type FakeSink } from "./fixtures/fake-sink.js";

const TOKEN = "888:emit-token";
const PAIRED = 77;

function notReady(providers: string[]): Readiness {
  return assessReadiness({
    daemon: "loaded",
    lastTickAt: new Date(),
    runners: { providers: [], unknown: [], source: "probe" },
    pendingByProvider: Object.fromEntries(providers.map((p) => [p, 1])),
  });
}

describe("emitEvents", () => {
  let dir: string;
  let store: TaskStore;
  let tg: FakeTelegram;
  let send: ReturnType<typeof channelSender>;
  let logs: string[];

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-emit-"));
    store = new TaskStore({ dbPath: join(dir, "q.db") });
    store.insertChannel({ id: "telegram-77", kind: "telegram", enabled: true, events: ["task_done", "task_failed", "clean_window", "not_ready"], config: { chat_id: PAIRED }, createdAt: new Date().toISOString() });
    tg = await startFakeTelegram({ token: TOKEN });
    send = channelSender({ telegram: new TelegramClient({ token: TOKEN, baseUrl: tg.baseUrl }) });
    logs = [];
  });
  afterEach(async () => {
    await tg.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const emit = (over: Partial<Parameters<typeof emitEvents>[0]> = {}) => emitEvents({ store, send, log: (l) => logs.push(l), ...over });

  it("the same not-ready set twice sends one message; a changed set sends a second", async () => {
    await emit({ readiness: notReady(["openai"]) });
    await emit({ readiness: notReady(["openai"]) });
    expect(tg.sent(PAIRED)).toHaveLength(1);
    expect(tg.sent(PAIRED)[0]).toContain("1 openai task has no runner");
    await emit({ readiness: notReady(["openai", "gemini"]) });
    expect(tg.sent(PAIRED)).toHaveLength(2);
  });

  it("not ready, ready, the same not ready: two messages", async () => {
    await emit({ readiness: notReady(["openai"]) });
    await emit({ readiness: notReady([]) });
    await emit({ readiness: notReady(["openai"]) });
    expect(tg.sent(PAIRED)).toHaveLength(2);
  });

  it("the tick and the listener keep their own codes under one key", async () => {
    const stale = assessReadiness({ daemon: "loaded", lastTickAt: new Date(Date.now() - 3_600_000), runners: null, pendingByProvider: {} });
    await emit({ readiness: stale, readinessScope: TICKER_CODES });
    await emit({ readiness: notReady(["openai"]) });
    await emit({ readiness: stale, readinessScope: TICKER_CODES });
    await emit({ readiness: notReady(["openai"]) });
    expect(tg.sent(PAIRED)).toHaveLength(2);
  });

  it("a clean window starting sends one message per window start", async () => {
    const now = new Date();
    const window = { start: new Date(now.getTime() - 60_000).toISOString(), end: new Date(now.getTime() + 3_600_000).toISOString(), g: 80 };
    await emit({ cleanWindow: window, now });
    await emit({ cleanWindow: window, now });
    expect(tg.sent(PAIRED)).toHaveLength(1);
    expect(tg.sent(PAIRED)[0]).toMatch(/^Clean window starting: .*80 gCO2e\/kWh/);
    await emit({ cleanWindow: { ...window, start: new Date(now.getTime() + 60_000).toISOString() }, now });
    expect(tg.sent(PAIRED)).toHaveLength(1);
  });

  it("a finished task sends the done message with its preview and a Result button", async () => {
    store.upsert({ taskId: "t-9", status: "completed", enqueuedAt: now(), completedAt: now(), region: "DE", title: "Digest", result: { text: "all good" } });
    await emit({ results: [{ taskId: "t-9", status: "completed" }, { taskId: "t-x", status: "submitted" }], extraChannels: [osChannel(false)] });
    const [call] = tg.calls("sendMessage");
    expect(String(call!.body.text)).toContain("Done: Digest");
    expect(String(call!.body.text)).toContain("all good");
    expect(call!.body.reply_markup).toEqual({ inline_keyboard: [[{ text: "Result", callback_data: "r:t-9" }]] });
    expect(tg.calls("sendMessage")).toHaveLength(1);
  });

  it("covers AE1: a failed attempt queued for a retry sends nothing; the final failure after 2 attempts sends one notice", async () => {
    store.upsert({ taskId: "t-r", status: "scheduled", enqueuedAt: now(), region: "DE", title: "Deploy check", notBefore: now() });
    await emit({ results: [{ taskId: "t-r", status: "retrying", retryAt: now(), error: "command exited with code 1" }] });
    expect(tg.calls("sendMessage")).toHaveLength(0);
    store.upsert({ taskId: "t-r", status: "failed", enqueuedAt: now(), completedAt: now(), region: "DE", title: "Deploy check", error: "command exited with code 1 (after 2 attempts)" });
    await emit({ results: [{ taskId: "t-r", status: "failed", error: "command exited with code 1 (after 2 attempts)" }] });
    const sent = tg.calls("sendMessage");
    expect(sent).toHaveLength(1);
    expect(String(sent[0]!.body.text)).toContain("(after 2 attempts)");
  });

  it("a job that ended and was removed before the next emit still sends its end notice, once", async () => {
    store.upsert({ taskId: "job-9~3", status: "completed", enqueuedAt: now(), completedAt: now(), region: "DE", jobId: "job-9", result: { text: "3 rows" } });
    store.insertJob({
      jobId: "job-9",
      title: "Weekly export",
      status: "removed",
      cadence: { kind: "daily" },
      timeZone: "UTC",
      template: { runner: "command", command: "/bin/true" },
      caps: { ...DEFAULT_JOB_CAPS },
      notify: "every_run",
      createdAt: now(),
      updatedAt: now(),
      revision: 3,
      nextSeq: 4,
      consecutiveFailures: 0,
      retryUsed: 0,
      runsLeft: 0,
      endedAt: now(),
      endReason: "count",
      lastTaskId: "job-9~3",
      lastOutcome: "ok",
    } as JobRecord);
    // Removed with no end: nothing to send.
    store.insertJob({ ...store.getJob("job-9")!, jobId: "job-8", endedAt: undefined, endReason: undefined, lastTaskId: undefined, lastOutcome: undefined });
    await emit();
    await emit();
    const texts = tg.sent(PAIRED);
    expect(texts).toHaveLength(1);
    expect(texts[0]).toMatch(/^🏁 Job ended: "Weekly export"/);
    expect(store.getJob("job-9")!.endNotifiedAt).toBeDefined();
    expect(store.getJob("job-8")!.endNotifiedAt).toBeUndefined();
  });

  describe("a failed job run whose planned retry is cancelled", () => {
    let sch: Scheduler;
    beforeEach(() => {
      sch = new Scheduler({ dbPath: join(dir, "q.db"), feed: mockGridFeed(), signing: false, defaultRegion: "DE" });
    });
    afterEach(() => sch.shutdown());

    /** A job whose first run failed with its retry planned, after the tick's emit (which sends nothing for it). */
    async function failedWithRetry(notify: JobRecord["notify"] = "every_run"): Promise<{ jobId: string; failed: string }> {
      const job = await createJob(
        sch,
        { title: "Nightly export", cadence: { kind: "daily" }, timeZone: "UTC", template: { runner: "prompt", prompt: "export", provider: "anthropic", tools: "none" }, notify },
        { actor: "cli" },
      );
      const failed = job.pendingTaskId!;
      sch.runNow(failed);
      await sch.tick({ anthropic: { provider: "anthropic", ready: true, dispatch: async () => Promise.reject(new Error("boom")) } });
      await sweepJobs(sch);
      await emit({ results: [{ taskId: failed, status: "failed", error: "boom" }] });
      expect(tg.sent(PAIRED)).toHaveLength(0);
      return { jobId: job.jobId, failed };
    }

    for (const [name, act] of [
      ["paused", (id: string) => pauseJob(sch, id)],
      ["edited", (id: string) => updateJob(sch, id, { title: "Nightly export 2" })],
      ["removed", (id: string) => removeJob(sch, id)],
    ] as const) {
      it(`${name}: the next emit sends the run's failure once`, async () => {
        const { jobId, failed } = await failedWithRetry();
        await act(jobId);
        await emit();
        await emit();
        const texts = tg.sent(PAIRED);
        expect(texts).toHaveLength(1);
        expect(texts[0]).toContain("boom");
        expect(texts[0]).toContain(failed);
      });
    }

    it("a job that then ends with that run as its last: one message, the end notice, and the queue is cleared", async () => {
      const { jobId, failed } = await failedWithRetry();
      await pauseJob(sch, jobId);
      expect(JSON.parse(store.getMeta(JOB_FINAL_FAILURES_META_KEY) ?? "[]")).toEqual([failed]);
      const paused = store.getJob(jobId)!;
      const at = new Date().toISOString();
      expect(store.updateJobIf({ ...paused, status: "ended", endReason: "until", endedAt: at, updatedAt: at, lastTaskId: failed, revision: paused.revision + 1 }, paused.revision)).toBe(true);
      await emit();
      await emit();
      const texts = tg.sent(PAIRED);
      expect(texts).toHaveLength(1);
      expect(texts[0]).toContain("Nightly export");
      expect(store.getMeta(JOB_FINAL_FAILURES_META_KEY)).toBeUndefined();
    });

    it("notify summary: the failure stays in the daily summary only; the queue is cleared", async () => {
      const { jobId } = await failedWithRetry("summary");
      await pauseJob(sch, jobId);
      await emit();
      expect(tg.sent(PAIRED)).toHaveLength(0);
      expect(store.getMeta(JOB_FINAL_FAILURES_META_KEY)).toBeUndefined();
    });

    it("a send that reaches no channel puts the failure back for the next emit", async () => {
      const { jobId } = await failedWithRetry();
      await pauseJob(sch, jobId);
      await emitEvents({ store, send: async () => Promise.reject(new Error("down")), log: (l) => logs.push(l) });
      expect(tg.sent(PAIRED)).toHaveLength(0);
      expect(logs).toEqual(["tidegap: telegram-77: task_failed not sent: down"]);
      expect(JSON.parse(store.getMeta(JOB_FINAL_FAILURES_META_KEY) ?? "[]")).toHaveLength(1);
      // The channel backs off after the failure: the failure waits on the list.
      await emit();
      expect(tg.sent(PAIRED)).toHaveLength(0);
      expect(JSON.parse(store.getMeta(JOB_FINAL_FAILURES_META_KEY) ?? "[]")).toHaveLength(1);
      await emit({ now: new Date(Date.now() + 86_400_000) });
      expect(tg.sent(PAIRED)).toHaveLength(1);
      expect(store.getMeta(JOB_FINAL_FAILURES_META_KEY)).toBeUndefined();
    });
  });

  it("a job that paused itself and was removed before the next emit still sends its pause notice, once", async () => {
    store.upsert({ taskId: "job-7~5", status: "failed", enqueuedAt: now(), completedAt: now(), region: "DE", jobId: "job-7", error: "exit 1" });
    store.insertJob({
      jobId: "job-7",
      title: "Disk monitor",
      status: "removed",
      cadence: { kind: "daily" },
      timeZone: "UTC",
      template: { runner: "command", command: "/bin/false" },
      caps: { ...DEFAULT_JOB_CAPS },
      notify: "every_run",
      createdAt: now(),
      updatedAt: now(),
      revision: 3,
      nextSeq: 6,
      consecutiveFailures: 3,
      retryUsed: 0,
      pauseReason: "auto: exit 1",
      pausedAt: now(),
      lastTaskId: "job-7~5",
      lastOutcome: "failed",
    } as JobRecord);
    await emit();
    await emit();
    const texts = tg.sent(PAIRED);
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain("Disk monitor");
    expect(store.getJob("job-7")!.pauseNotifiedAt).toBeDefined();
  });

  it("a pause notice that waits for a channel in backoff holds the plain failure of the run it names, on the OS toast too", async () => {
    const at = now();
    store.upsert({ taskId: "job-5~3", status: "failed", enqueuedAt: at, completedAt: at, region: "DE", jobId: "job-5", error: "exit 1" });
    store.insertJob({
      jobId: "job-5",
      title: "Disk monitor",
      status: "paused",
      cadence: { kind: "daily" },
      timeZone: "UTC",
      template: { runner: "command", command: "/bin/false", cwd: dir, secrets: [] },
      caps: { ...DEFAULT_JOB_CAPS },
      notify: "every_run",
      createdAt: at,
      updatedAt: at,
      revision: 3,
      nextSeq: 4,
      consecutiveFailures: 3,
      retryUsed: 0,
      pauseReason: "auto: exit 1",
      pausedAt: at,
      lastTaskId: "job-5~3",
      lastOutcome: "failed",
    } as JobRecord);
    store.setMeta(`${CHANNEL_LAST_META_PREFIX}telegram-77`, JSON.stringify({ at, ok: false, code: "network", fails: 1, retry_at: new Date(Date.now() + 600_000).toISOString() }));
    const got: string[] = [];
    const round = (when: Date) =>
      emitEvents({
        store,
        send: async (channel, _message, event) => void got.push(`${channel.kind} ${"jobPaused" in event && event.jobPaused ? "paused" : "plain"}`),
        results: [{ taskId: "job-5~3", status: "failed", error: "exit 1" }],
        extraChannels: [osChannel(true)],
        now: when,
      });
    await round(new Date());
    expect(got).toEqual([]);
    await round(new Date(Date.now() + 86_400_000));
    await round(new Date(Date.now() + 86_400_000));
    expect(got.sort()).toEqual(["os paused", "telegram paused"]);
  });

  it("a removed job is read only within a week of its last write: an older one sends nothing", async () => {
    const old = new Date(Date.now() - 8 * 86_400_000).toISOString();
    store.upsert({ taskId: "job-6~3", status: "completed", enqueuedAt: old, completedAt: old, region: "DE", jobId: "job-6", result: { text: "3 rows" } });
    store.insertJob({
      jobId: "job-6",
      title: "Old export",
      status: "removed",
      cadence: { kind: "daily" },
      timeZone: "UTC",
      template: { runner: "command", command: "/bin/true" },
      caps: { ...DEFAULT_JOB_CAPS },
      notify: "every_run",
      createdAt: old,
      updatedAt: old,
      revision: 3,
      nextSeq: 4,
      consecutiveFailures: 0,
      retryUsed: 0,
      runsLeft: 0,
      endedAt: old,
      endReason: "count",
      lastTaskId: "job-6~3",
      lastOutcome: "ok",
    } as JobRecord);
    await emit();
    expect(tg.sent(PAIRED)).toHaveLength(0);
    expect(store.getJob("job-6")!.endNotifiedAt).toBeUndefined();
  });

  it("a registry kind without secrets and driver context fails its job with a log line and does not count as sent", async () => {
    store.insertChannel({ id: "webhook", kind: "webhook", enabled: true, events: ["not_ready"], config: {}, createdAt: new Date().toISOString() });
    store.removeChannel("telegram-77");
    const res = await emit({ readiness: notReady(["openai"]) });
    expect(res).toEqual({ sent: 0, failed: 1 });
    expect(logs).toEqual(["tidegap: webhook: not_ready not sent: delivery failed: not_configured"]);
  });

  it("a Telegram failure is one log line and does not throw", async () => {
    tg.fail("sendMessage", 500);
    const res = await emit({ readiness: notReady(["openai"]) });
    expect(res).toEqual({ sent: 0, failed: 1 });
    expect(logs).toEqual(["tidegap: telegram-77: not_ready not sent: Telegram sendMessage: HTTP 500: fake 500"]);
  });

  it("a not-ready message that failed to send is sent on the first run after the channel's backoff", async () => {
    tg.fail("sendMessage", 500);
    const t0 = Date.now();
    const at = (ms: number) => ({ readiness: notReady(["openai"]), now: new Date(t0 + ms) });
    expect(await emit(at(0))).toEqual({ sent: 0, failed: 1 });
    expect(await emit(at(30_000))).toEqual({ sent: 0, failed: 0 });
    expect(await emit(at(61_000))).toEqual({ sent: 1, failed: 0 });
    expect(await emit(at(120_000))).toEqual({ sent: 0, failed: 0 });
  });
});

describe("attachments of a run on Telegram", () => {
  let dir: string;
  let store: TaskStore;
  let tg: FakeTelegram;
  let logs: string[];
  const FILES = [
    { name: "funnel.png", type: "image/png", bytes: 16, file: "1.png" },
    { name: "weekly.csv", type: "text/csv", bytes: 4, file: "2.csv" },
  ];

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-emit-att-"));
    store = new TaskStore({ dbPath: join(dir, "q.db") });
    store.insertChannel({ id: "telegram-77", kind: "telegram", enabled: true, events: ["task_done"], config: { chat_id: PAIRED }, createdAt: new Date().toISOString() });
    tg = await startFakeTelegram({ token: TOKEN });
    logs = [];
    mkdirSync(join(dir, "attachments", "t-att"), { recursive: true });
    writeFileSync(join(dir, "attachments", "t-att", "1.png"), Buffer.alloc(16));
    writeFileSync(join(dir, "attachments", "t-att", "2.csv"), "a,b\n");
  });
  afterEach(async () => {
    await tg.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const finish = (spec: Record<string, unknown> = {}) => {
    store.upsert({
      taskId: "t-att",
      status: "completed",
      enqueuedAt: now(),
      completedAt: now(),
      region: "DE",
      title: "Funnel",
      bodyJson: JSON.stringify({ provider: "command", model: "none", prompt: "", ...spec }),
      result: { text: "report", attachments: FILES },
    });
  };
  const send = () =>
    channelSender({ telegram: new TelegramClient({ token: TOKEN, baseUrl: tg.baseUrl }), attachmentsRoot: join(dir, "attachments"), log: (l) => logs.push(l) });
  const emit = () => emitEvents({ store, send: send(), results: [{ taskId: "t-att", status: "completed" }], log: (l) => logs.push(l) });

  it("sends the text first, then a photo, then a document", async () => {
    finish();
    expect(await emit()).toEqual({ sent: 1, failed: 0 });
    expect(tg.calls().map((c) => c.method)).toEqual(["sendMessage", "sendPhoto", "sendDocument"]);
    expect(String(tg.calls("sendMessage")[0]!.body.text)).toContain("📎 funnel.png (16 B), weekly.csv (4 B)");
    expect(tg.calls("sendPhoto")[0]!.body).toMatchObject({ chat_id: String(PAIRED), caption: "funnel.png", photo: { filename: "funnel.png", type: "image/png", size: 16 } });
    expect(tg.calls("sendDocument")[0]!.body).toMatchObject({ caption: "weekly.csv", document: { filename: "weekly.csv", type: "text/csv", size: 4 } });
    expect(logs).toEqual([]);
  });

  it("a photo refused with 400 is resent as a document and logs nothing; a second failure logs one line and the next file still goes", async () => {
    finish();
    tg.fail("sendPhoto", 400);
    await emit();
    expect(tg.calls().map((c) => c.method)).toEqual(["sendMessage", "sendPhoto", "sendDocument", "sendDocument"]);
    expect(logs).toEqual([]);
    tg.clearCalls();
    tg.fail("sendPhoto", 400);
    tg.fail("sendDocument", 400);
    await sendTelegramFiles(new TelegramClient({ token: TOKEN, baseUrl: tg.baseUrl }), PAIRED, { taskId: "t-att", attachments: FILES.map((f, i) => ({ ...f, type: f.type as "image/png", index: i + 1 })) }, {
      root: join(dir, "attachments"),
      channelId: "telegram-77",
      log: (l) => logs.push(l),
    });
    expect(tg.calls().map((c) => c.method)).toEqual(["sendPhoto", "sendDocument", "sendDocument"]);
    expect(logs).toEqual(["tidegap: telegram-77: attachment 1 not sent: sendDocument 400"]);
  });

  it("a failed document upload logs one line; the event still counts as delivered", async () => {
    finish();
    tg.fail("sendDocument", 500);
    expect(await emit()).toEqual({ sent: 1, failed: 0 });
    expect(logs).toEqual(["tidegap: telegram-77: attachment 2 not sent: sendDocument 500"]);
  });

  it("a redacted run sends no file, and its text names none", async () => {
    finish({ redactInReceipt: ["secret"] });
    await emit();
    expect(tg.calls().map((c) => c.method)).toEqual(["sendMessage"]);
    expect(String(tg.calls("sendMessage")[0]!.body.text)).toContain("📎 2 files, not sent: this task redacts its receipt");
  });

  it("a file that is gone is not sent and is logged as expired", async () => {
    finish();
    rmSync(join(dir, "attachments", "t-att", "1.png"));
    await emit();
    expect(tg.calls().map((c) => c.method)).toEqual(["sendMessage", "sendDocument"]);
    expect(logs).toEqual(["tidegap: telegram-77: attachment 1 not sent: expired"]);
  });
});

describe("registry kinds through the drivers (integrations plan U2)", () => {
  /** The secret path part of the fixture URL: must never reach a log line. */
  const SECRET_PATH = "/services/T0001/B0001/hooksSecretXyZ";
  let dir: string;
  let store: TaskStore;
  let sink: FakeSink;
  let logs: string[];
  let secrets: Record<string, Record<string, string>>;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-emit-reg-"));
    store = new TaskStore({ dbPath: join(dir, "q.db") });
    sink = await startFakeSink();
    secrets = { webhook: { url: `${sink.baseUrl}${SECRET_PATH}` } };
    logs = [];
  });
  afterEach(async () => {
    for (const l of logs) expect(l).not.toContain(SECRET_PATH);
    await sink.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const webhookRow = (config: Record<string, unknown> = {}) =>
    store.insertChannel({ id: "webhook", kind: "webhook", enabled: true, events: ["task_done", "not_ready"], config, createdAt: new Date().toISOString() });
  const sender = () =>
    channelSender({ secrets: (id) => secrets[id], driver: { http: { uiPorts: [47821], sleep: async () => {} } } });
  const emit = (over: Partial<Parameters<typeof emitEvents>[0]> = {}) => emitEvents({ store, send: sender(), log: (l) => logs.push(l), ...over });
  const last = (id = "webhook") => JSON.parse(store.getMeta(`${CHANNEL_LAST_META_PREFIX}${id}`) ?? "null");

  it("a webhook channel gets the Tidegap JSON body and channel_last records ok", async () => {
    webhookRow();
    expect(await emit({ readiness: notReady(["openai"]) })).toEqual({ sent: 1, failed: 0 });
    const [req] = sink.requests(SECRET_PATH);
    const body = JSON.parse(req!.body);
    expect(body).toMatchObject({ version: 1, event: "not_ready", level: "warning" });
    expect(body.text).toContain("openai");
    expect(last()).toMatchObject({ ok: true });
    expect(last().code).toBeUndefined();
  });

  it("a webhook gets the 📎 line in its text and no file", async () => {
    webhookRow();
    const files = [{ name: "funnel.png", type: "image/png", bytes: 49152, file: "1.png" }];
    store.upsert({ taskId: "t-w", status: "completed", enqueuedAt: now(), completedAt: now(), region: "DE", title: "Funnel", result: { text: "report", attachments: files } });
    expect(await emit({ results: [{ taskId: "t-w", status: "completed" }] })).toEqual({ sent: 1, failed: 0 });
    const reqs = sink.requests(SECRET_PATH);
    expect(reqs).toHaveLength(1);
    const body = JSON.parse(reqs[0]!.body);
    expect(body.text.split("\n")).toContain("📎 funnel.png (48 KB)");
    expect(Object.keys(body)).not.toContain("attachments");
  });

  it("a quiet channel at 23:10 gets no job; its channel_last is unchanged", async () => {
    webhookRow({ quiet: "night" });
    const d = new Date();
    const late = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 10);
    expect(await emit({ readiness: notReady(["openai"]), now: late })).toEqual({ sent: 0, failed: 0 });
    expect(sink.requests()).toHaveLength(0);
    expect(store.getMeta(`${CHANNEL_LAST_META_PREFIX}webhook`)).toBeUndefined();
    // Held, not sent: the same problem goes out once the quiet hours end.
    const morning = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 9, 5);
    expect(await emit({ readiness: notReady(["openai"]), now: morning })).toEqual({ sent: 1, failed: 0 });
    expect(await emit({ readiness: notReady(["openai"]), now: morning })).toEqual({ sent: 0, failed: 0 });
  });

  it("a quiet and an awake channel on the same event at 23:10: the awake one sends, the quiet one does not, and the event is not replayed in the morning", async () => {
    webhookRow({ quiet: "night" });
    store.insertChannel({ id: "webhook-awake", kind: "webhook", enabled: true, events: ["task_done", "not_ready"], config: {}, createdAt: new Date().toISOString() });
    const awakePath = "/hook/awake-0123456789";
    secrets["webhook-awake"] = { url: `${sink.baseUrl}${awakePath}` };
    const d = new Date();
    const late = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 10);
    expect(await emit({ readiness: notReady(["openai"]), now: late })).toEqual({ sent: 1, failed: 0 });
    expect(sink.requests(awakePath)).toHaveLength(1);
    expect(sink.requests(SECRET_PATH)).toHaveLength(0);
    expect(store.getMeta(`${CHANNEL_LAST_META_PREFIX}webhook`)).toBeUndefined();
    expect(last("webhook-awake")).toMatchObject({ ok: true });
    // Another channel got it, so it is not held for the quiet one.
    const morning = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 9, 5);
    expect(await emit({ readiness: notReady(["openai"]), now: morning })).toEqual({ sent: 0, failed: 0 });
    expect(sink.requests(SECRET_PATH)).toHaveLength(0);
  });

  it("a title over 256 characters is cut to 256 with an ellipsis, never inside an emoji; a 256-character title is sent whole", async () => {
    expect(MAX_PAYLOAD_TITLE).toBe(256);
    expect(capPayload({ event: "digest", level: "info", title: "t".repeat(256), text: "x", at: "" }).title).toBe("t".repeat(256));
    const cut = capPayload({ event: "digest", level: "info", title: "t".repeat(257), text: "x", at: "" }).title;
    expect([cut.length, cut.endsWith("…")]).toEqual([256, true]);
    expect(capPayload({ event: "digest", level: "info", title: "😀".repeat(200), text: "x", at: "" }).title).toBe(`${"😀".repeat(127)}…`);
    store.insertChannel({ id: "webhook", kind: "webhook", enabled: true, events: ["digest"], config: {}, createdAt: new Date().toISOString() });
    const channel = store.listChannels()[0]!;
    await sendJobs([{ channel, event: { kind: "digest", title: "T".repeat(300), text: "body" } }], sender(), (l) => logs.push(l));
    const body = JSON.parse(sink.requests(SECRET_PATH)[0]!.body);
    expect(body.title).toBe(`${"T".repeat(255)}…`);
  });

  it("a failing driver is one log line with the id and the code, no URL path, and channel_last records the code", async () => {
    webhookRow();
    sink.script(SECRET_PATH, [{ status: 404, body: `unknown ${SECRET_PATH}` }]);
    expect(await emit({ readiness: notReady(["openai"]) })).toEqual({ sent: 0, failed: 1 });
    expect(logs).toEqual(["tidegap: webhook: not_ready not sent: delivery failed: http_404"]);
    expect(last()).toMatchObject({ ok: false, code: "http_404" });
  });

  it("a send that started earlier and ends later does not replace the newer channel_last", () => {
    const t0 = Date.now() - 10_000;
    const write = (ms: number, ok: boolean) => writeLast(store, "webhook", new Date(t0 + ms), ok ? { ok } : { ok, code: "timeout" });
    write(1_000, false);
    const backoff = last();
    write(0, true);
    expect(last()).toEqual(backoff);
    write(2_000, true);
    const healthy = last();
    write(0, false);
    expect(last()).toEqual(healthy);
    // The same instant is not older.
    write(2_000, false);
    expect(last()).toMatchObject({ ok: false, fails: 1 });
  });

  it("a failed send whose record is dropped does not hide the next failure of the tick from the backoff", async () => {
    webhookRow();
    sink.script(SECRET_PATH, [{ status: 404 }, { status: 404 }]);
    const round = newEmitRound();
    writeLast(store, "webhook", new Date(Date.now() - 1_000), { ok: true });
    await emit({ readiness: notReady(["openai"]), now: new Date(Date.now() - 5_000), round });
    expect([last().ok, round.failed.size]).toEqual([true, 0]);
    await emit({ results: [{ taskId: "t-drop", status: "failed", error: "x" }], readiness: notReady(["anthropic"]), round });
    expect(last()).toMatchObject({ ok: false, fails: 1, retry_at: expect.any(String) });
  });

  it.each([[true], [false]])("a channel_last from the future, left by a clock that was set back, gives way to the next send (ok: %s)", (ok) => {
    const now = Date.now();
    store.setMeta(`${CHANNEL_LAST_META_PREFIX}webhook`, JSON.stringify({ at: new Date(now + 3_600_000).toISOString(), ok: !ok, code: "x" }));
    expect(writeLast(store, "webhook", new Date(now), ok ? { ok } : { ok, code: "timeout" })).toBe(true);
    expect(last()).toMatchObject({ ok, at: new Date(now).toISOString() });
  });

  it("a missing secret fails invalid_config: a Pushover row with no keys, a webhook with no URL", async () => {
    store.insertChannel({ id: "pushover", kind: "pushover", enabled: true, events: ["not_ready"], config: {}, createdAt: new Date().toISOString() });
    webhookRow();
    delete secrets.webhook;
    await emit({ readiness: notReady(["openai"]) });
    expect(last("pushover")).toMatchObject({ ok: false, code: "invalid_config" });
    expect(last()).toMatchObject({ ok: false, code: "invalid_config" });
  });

  it("stored headers that break KTD13 fail invalid_config and nothing is sent", async () => {
    webhookRow();
    secrets.webhook = { ...secrets.webhook!, headers: "Host: evil" };
    await emit({ readiness: notReady(["openai"]) });
    expect(last()).toMatchObject({ ok: false, code: "invalid_config" });
    expect(sink.requests(SECRET_PATH)).toEqual([]);
  });

  it("a blocked URL fails with its policy code and nothing is sent", async () => {
    webhookRow();
    secrets.webhook = { url: "http://169.254.169.254/latest/meta-data" };
    await emit({ readiness: notReady(["openai"]) });
    expect(last()).toMatchObject({ ok: false, code: "blocked_address" });
  });

  it("a long digest text is capped at the transport boundary", async () => {
    store.insertChannel({ id: "webhook", kind: "webhook", enabled: true, events: ["digest"], config: {}, createdAt: new Date().toISOString() });
    const channel = store.listChannels()[0]!;
    const res = await sendJobs([{ channel, event: { kind: "digest", title: "Daily summary", text: "y".repeat(20_000) } }], sender(), (l) => logs.push(l));
    expect(res.sent).toBe(1);
    const body = JSON.parse(sink.requests(SECRET_PATH)[0]!.body);
    expect(body.text.length).toBe(MAX_PAYLOAD_TEXT);
    expect(body.text.endsWith("…")).toBe(true);
  });
});

function now(): string {
  return new Date().toISOString();
}

describe("notReadyEvent from two processes", () => {
  let dir: string;
  let one: TaskStore;
  let two: TaskStore;
  const SENT = JSON.stringify(["daemon_stale"]);
  const scope = [...RUNNER_CODES, ...TICKER_CODES];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-not-ready-"));
    one = new TaskStore({ dbPath: join(dir, "q.db") });
    two = new TaskStore({ dbPath: join(dir, "q.db") });
  });
  afterEach(() => {
    one.close();
    two.close();
    rmSync(dir, { recursive: true, force: true });
  });

  /** The problem keys of a not-ready mark, without the write stamps. */
  const problemKeys = (raw: string | undefined) => (JSON.parse(raw ?? "[]") as string[]).filter((k) => !k.startsWith("@"));

  /** `store` as a process that read the not-ready mark before the other wrote it. */
  function readEarlier(store: TaskStore): Pick<TaskStore, "getMeta" | "setMetaIf"> {
    const seen = store.getMeta(NOT_READY_META_KEY);
    return {
      getMeta: (key) => (key === NOT_READY_META_KEY ? seen : store.getMeta(key)),
      setMetaIf: (key, expected, next) => store.setMetaIf(key, expected, next),
    };
  }

  it("the tick and the listener that read the same sent ticker mark give one 'running again'", () => {
    one.setMeta(NOT_READY_META_KEY, SENT);
    const listener = readEarlier(two);
    const tick = notReadyEvent(one, notReady([]), scope);
    const late = notReadyEvent(listener, notReady([]), TICKER_CODES);
    expect(tick?.event).toEqual({ kind: "not_ready", problems: [], recovered: true });
    expect(late).toBeNull();
    expect(two.getMeta(NOT_READY_META_KEY)).toBeUndefined();
  });

  it("a send that reached no channel puts the mark back, so the next check sends again", () => {
    one.setMeta(NOT_READY_META_KEY, SENT);
    notReadyEvent(one, notReady([]), scope)!.undo();
    expect(one.getMeta(NOT_READY_META_KEY)).toBe(SENT);
    expect(notReadyEvent(two, notReady([]), TICKER_CODES)?.event).toMatchObject({ recovered: true });
  });

  it("the undo leaves a mark another process wrote since", () => {
    one.setMeta(NOT_READY_META_KEY, SENT);
    const nr = notReadyEvent(one, notReady([]), scope)!;
    // The other process sends a new problem before this send failed.
    expect(notReadyEvent(two, notReady(["openai"]), scope)?.event.kind).toBe("not_ready");
    const theirs = two.getMeta(NOT_READY_META_KEY);
    nr.undo();
    expect(one.getMeta(NOT_READY_META_KEY)).toBe(theirs);
  });

  it("the undo leaves an equal mark the other process wrote after it, so a delivered alert is not sent twice", () => {
    const nr = notReadyEvent(one, notReady(["openai"]), RUNNER_CODES)!;
    // The other process sees the problem clear, then return, and sends it itself; this send is still failing.
    expect(notReadyEvent(two, notReady([]), RUNNER_CODES)).toBeNull();
    expect(notReadyEvent(two, notReady(["openai"]), RUNNER_CODES)?.event.kind).toBe("not_ready");
    const theirs = two.getMeta(NOT_READY_META_KEY);
    nr.undo();
    expect(one.getMeta(NOT_READY_META_KEY)).toBe(theirs);
    expect(notReadyEvent(one, notReady(["openai"]), RUNNER_CODES)).toBeNull();
  });

  /** The tick daemon is installed but not loaded: a ticker problem. */
  const tickerDown = (): Readiness =>
    assessReadiness({ daemon: "installed_not_loaded", lastTickAt: null, runners: { providers: [], unknown: [], source: "probe" }, pendingByProvider: {} });

  it("a check that lost the write to a change in the other scope reads again and still sends its own", () => {
    // The listener read an empty mark; the tick then sent a runner problem.
    const seen = two.getMeta(NOT_READY_META_KEY);
    let reads = 0;
    const listener: Pick<TaskStore, "getMeta" | "setMetaIf"> = {
      getMeta: (key) => (key === NOT_READY_META_KEY && reads++ === 0 ? seen : two.getMeta(key)),
      setMetaIf: (key, expected, next) => two.setMetaIf(key, expected, next),
    };
    expect(notReadyEvent(one, notReady(["openai"]), RUNNER_CODES)?.event.kind).toBe("not_ready");
    const runner = one.getMeta(NOT_READY_META_KEY);
    const nr = notReadyEvent(listener, tickerDown(), TICKER_CODES);
    expect(nr?.event).toMatchObject({ kind: "not_ready", problems: [{ code: "daemon_not_loaded" }] });
    expect(problemKeys(one.getMeta(NOT_READY_META_KEY))).toEqual([...problemKeys(runner), "daemon_not_loaded"]);
  });

  it("the undo puts back only its own scope and keeps what the other process wrote since", () => {
    const nr = notReadyEvent(two, tickerDown(), TICKER_CODES)!;
    // The tick sends a runner problem while the listener's send is still failing.
    expect(notReadyEvent(one, notReady(["openai"]), RUNNER_CODES)?.event.kind).toBe("not_ready");
    nr.undo();
    const left = problemKeys(one.getMeta(NOT_READY_META_KEY));
    expect(left).not.toContain("daemon_not_loaded");
    expect(left.length).toBe(1);
    // So the next check sends the ticker alert again.
    expect(notReadyEvent(two, tickerDown(), TICKER_CODES)?.event.kind).toBe("not_ready");
  });

  it("a new problem set after a sent one is sent once, by one process", () => {
    one.setMeta(NOT_READY_META_KEY, SENT);
    const late = readEarlier(two);
    const first = notReadyEvent(one, notReady(["openai"]), scope);
    expect(first?.event.kind).toBe("not_ready");
    expect(notReadyEvent(late, notReady(["openai"]), scope)).toBeNull();
    expect(notReadyEvent(two, notReady(["openai"]), scope)).toBeNull();
  });
});

describe("tickResultEvents: a job's done event carries its next run", () => {
  const now = new Date("2026-11-14T10:06:00Z");
  const done = { taskId: "job-1~1", status: "completed", enqueuedAt: now.toISOString(), completedAt: now.toISOString(), region: "DE", jobId: "job-1", result: { text: "ok" } } as TaskRecord<unknown>;
  const next = { taskId: "job-1~2", status: "scheduled", enqueuedAt: now.toISOString(), scheduledFor: "2026-11-15T10:05:00Z", region: "DE", jobId: "job-1" } as TaskRecord<unknown>;
  const job = (over: Partial<JobRecord> = {}) => ({ jobId: "job-1", title: "Signup funnel monitor", status: "active", timeZone: "Europe/Berlin", notify: "every", pendingTaskId: "job-1~2", ...over }) as JobRecord;
  const store = (j: JobRecord, rows: TaskRecord<unknown>[] = [done, next]) => ({ get: (id: string) => rows.find((r) => r.taskId === id), getJob: () => j });

  it("the next occurrence the sweep made, labeled in the job's zone", () => {
    const [event] = tickResultEvents(store(job()), [{ taskId: "job-1~1", status: "completed" }], now);
    expect(event).toMatchObject({ kind: "task_done", jobTitle: "Signup funnel monitor", jobNext: "Sun 11:05" });
  });

  it("no next part without a pending occurrence, or while it runs", () => {
    const [none] = tickResultEvents(store(job({ pendingTaskId: undefined })), [{ taskId: "job-1~1", status: "completed" }], now);
    expect(none).not.toHaveProperty("jobNext");
    const [running] = tickResultEvents(store(job(), [done, { ...next, status: "running" }]), [{ taskId: "job-1~1", status: "completed" }], now);
    expect(running).toMatchObject({ jobNext: "running now" });
  });

  it("notify failures and summary still drop the done event", () => {
    for (const notify of ["failures", "summary"] as const) {
      expect(tickResultEvents(store(job({ notify })), [{ taskId: "job-1~1", status: "completed" }], now)).toEqual([]);
    }
  });
});

describe("tickResultEvents: a failed job run notifies only when no retry follows", () => {
  const now = new Date("2026-11-14T10:06:00Z");
  const row = (taskId: string, status: "completed" | "failed" | "scheduled") =>
    ({ taskId, status, enqueuedAt: now.toISOString(), completedAt: now.toISOString(), region: "DE", jobId: "job-1", ...(status === "failed" ? { error: "exit 1" } : {}) }) as TaskRecord<unknown>;
  const kinds = (notify: JobRecord["notify"], finished: TaskRecord<unknown>, tracked: Partial<JobRecord>) => {
    const job = { jobId: "job-1", title: "Nightly export", status: "active", timeZone: "UTC", notify, ...tracked } as JobRecord;
    const rows = [finished, ...[tracked.pendingTaskId, tracked.extraTaskId].filter((id): id is string => !!id).map((id) => row(id, "scheduled"))];
    const store = { get: (id: string) => rows.find((r) => r.taskId === id), getJob: () => job };
    return tickResultEvents(store, [{ taskId: finished.taskId, status: finished.status as "completed" | "failed" }], now).map((e) => e.kind);
  };

  it.each(["every_run", "failures"] as const)("notify %s: a run whose retry is planned sends nothing; the retry's final outcome sends one notice", (notify) => {
    expect(kinds(notify, row("job-1~1", "failed"), { pendingTaskId: "job-1~1r" })).toEqual([]);
    expect(kinds(notify, row("job-1~1r", "failed"), { pendingTaskId: "job-1~1r2" })).toEqual([]);
    expect(kinds(notify, row("job-1~1r2", "failed"), { pendingTaskId: "job-1~2" })).toEqual(["task_failed"]);
    expect(kinds(notify, row("job-1~1r", "completed"), { pendingTaskId: "job-1~2" })).toEqual(notify === "every_run" ? ["task_done"] : []);
  });

  it("an extra run whose retry is planned sends nothing; with no retry it sends its failure", () => {
    expect(kinds("every_run", row("job-1~4x", "failed"), { pendingTaskId: "job-1~2", extraTaskId: "job-1~4xr" })).toEqual([]);
    expect(kinds("every_run", row("job-1~4xr", "failed"), { pendingTaskId: "job-1~2" })).toEqual(["task_failed"]);
  });

  it("with a real job sweep: the first failure plans a retry and sends nothing; the failed retry sends one failure", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tidegap-emit-retry-"));
    const sch = new Scheduler({ dbPath: join(dir, "q.db"), feed: mockGridFeed(), signing: false, defaultRegion: "DE" });
    try {
      const failing: ProviderAdapter = { provider: "anthropic", ready: true, dispatch: async () => Promise.reject(new Error("boom")) };
      const job = await createJob(
        sch,
        { title: "Nightly export", cadence: { kind: "daily" }, timeZone: "UTC", template: { runner: "prompt", prompt: "export", provider: "anthropic", tools: "none" }, caps: { retries: 1 } },
        { actor: "cli" },
      );
      const store = sch.ledger()!;
      const runOnce = async () => {
        const id = store.getJob(job.jobId)!.pendingTaskId!;
        sch.runNow(id);
        await sch.tick({ anthropic: failing });
        await sweepJobs(sch);
        return tickResultEvents(store, [{ taskId: id, status: "failed" }], new Date()).map((e) => e.kind);
      };
      expect(await runOnce()).toEqual([]);
      expect(store.getJob(job.jobId)!.pendingTaskId).toMatch(/r$/);
      expect(await runOnce()).toEqual(["task_failed"]);
    } finally {
      sch.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a failed run whose job has another slot pending, or no pending run, sends its failure", () => {
    expect(kinds("every_run", row("job-1~1", "failed"), { pendingTaskId: "job-1~2" })).toEqual(["task_failed"]);
    expect(kinds("every_run", row("job-1~1", "failed"), {})).toEqual(["task_failed"]);
    expect(kinds("every_run", row("job-1~1", "failed"), { pendingTaskId: "job-1~12r" })).toEqual(["task_failed"]);
  });
});

describe("jobDigestLines: the digest's run preview is the core's rule (KTD6)", () => {
  const now = new Date("2026-10-20T12:00:00Z");
  const job = { jobId: "job-00000001", title: "Mail triage", status: "paused", timeZone: "UTC" } as JobRecord;
  const store = { get: () => undefined, getJob: () => job };
  const line = (over: Partial<TaskRecord<unknown>>) =>
    jobDigestLines(store, [{ taskId: "job-00000001~1", status: "completed", enqueuedAt: now.toISOString(), completedAt: now.toISOString(), region: "DE", jobId: job.jobId, ...over } as TaskRecord<unknown>], now)[0]!.last;

  it("the verdict: a 400-character line gives 120 code points, the last one an ellipsis; whitespace runs are joined", () => {
    const preview = line({ result: { text: "€".repeat(400) } }).preview!;
    expect(Array.from(preview)).toHaveLength(120);
    expect(preview).toBe(`${"€".repeat(119)}…`);
    expect(line({ result: { text: "  3 messages\t  need a reply\nmore" } }).preview).toBe("3 messages need a reply");
  });

  it("a run with a summary quotes the summary's first line", () => {
    expect(line({ result: { text: "visits|OK", summary: "Referral share dropped; the rest is normal.\n\nMore." } }).preview).toBe(
      "Referral share dropped; the rest is normal.",
    );
  });

  it("the status of the newest run; the verdict without the status word", () => {
    const lines = (over: Partial<TaskRecord<unknown>>) =>
      jobDigestLines(store, [{ taskId: "job-00000001~1", status: "completed", enqueuedAt: now.toISOString(), completedAt: now.toISOString(), region: "DE", jobId: job.jobId, ...over } as TaskRecord<unknown>], now)[0]!;
    const attention = lines({ result: { text: "visits|OK", summary: "ATTENTION: Referral share dropped; the rest is normal.\n- Check the widget." } });
    expect([attention.status, attention.last.preview]).toEqual(["attention", "Referral share dropped; the rest is normal."]);
    expect(lines({ result: { text: "visits|OK" } }).status).toBe("done");
    expect(lines({ status: "failed", error: "boom" }).status).toBe("failed");
  });

  it("a failed run shows its first error line with visible text; a cancelled run has no preview", () => {
    expect(line({ status: "failed", error: "\n\u0007\nssh: connect timed out\nmore" }).preview).toBe("ssh: connect timed out");
    expect(line({ status: "cancelled", result: { text: "partial" } }).preview).toBeUndefined();
  });
});
