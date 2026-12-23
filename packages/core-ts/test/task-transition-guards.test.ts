/**
 * The Node side of the shared compare-and-set fixture (batch 27 KTD8).
 * `test/fixtures/task-transition-guards.json` lists the statuses each task
 * write accepts; this file drives the Node writes through the public API,
 * and `packages/core-py/tests/test_task_transitions.py` drives the Python
 * twins with the same file.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { mockGridFeed, replanSweep, Scheduler, TaskStore } from "../src/index.js";
import type { CarbonReceipt, GridFeed, ProviderAdapter, RoutingDecision, TaskRecord, TaskStatus } from "../src/index.js";
import { PENDING_STATUSES, REFUSED_FAIL_RETRY_MS, STRANDED_QUEUED_GRACE_MS, UNFINISHED_STATUSES } from "../src/scheduler.js";

interface DispatchRace {
  call: "succeeds" | "fails" | "submit" | "poll" | "routed_fallback";
  other_writer: "completed" | "cancelled";
  after: TaskStatus;
}

interface TimingRace {
  write: string;
  read: TaskStatus;
  other_writer: TaskStatus;
  moves: string[];
  outcome: "refused";
  unraced: TaskStatus;
}

interface ReloadRace {
  place: "plan" | "claim" | "batch_claim";
  read: TaskStatus;
  other_writer: TaskStatus;
  moves: string[];
  to_hours?: Record<string, number>;
  after: "theirs" | TaskStatus;
}

interface BatchCandidate {
  name: string;
  intensity_source?: "scored" | "expedited";
  not_before_minutes?: number | "scheduled_for";
  deadline_hours?: number | null;
  prefer_batch?: boolean;
  body?: unknown;
  deadline?: string;
  adapter?: "submit_only";
  batch: boolean;
  source_after?: "scored" | "expedited";
  status_after?: TaskStatus;
  good_row?: boolean;
}

interface BodyKeys {
  name: string;
  deadline_hours: number;
  body: Record<string, unknown>;
  sent?: { max_tokens: number | null; system: string | null; temperature: number | null };
  receipt_prompt?: string;
  output_file?: boolean;
}

interface Fixture {
  statuses: TaskStatus[];
  pending: TaskStatus[];
  unfinished: TaskStatus[];
  actions: Record<string, { node: string; python: string; accepts: TaskStatus[] }>;
  writes: Record<string, { what: string; accepts: TaskStatus[] }>;
  dispatch_races: DispatchRace[];
  timing_races: TimingRace[];
  reload_races: ReloadRace[];
  batch_candidates: BatchCandidate[];
  body_keys: BodyKeys[];
}

const fixture = JSON.parse(
  readFileSync(new URL("./fixtures/task-transition-guards.json", import.meta.url), "utf8"),
) as Fixture;

const TASK = "tt:row";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const iso = (deltaMs = 0): string => new Date(Date.now() + deltaMs).toISOString();

/** A provider-call row in `status`, due now, with a deadline 3 h out (over 24 h makes it a Batch row). */
function row(status: TaskStatus, deadlineMs = 3 * HOUR, batchId?: string): TaskRecord<unknown> {
  const terminal = status === "completed" || status === "failed" || status === "cancelled";
  return {
    taskId: TASK,
    status,
    enqueuedAt: iso(-10 * MINUTE),
    scheduledFor: iso(-MINUTE),
    region: "DE",
    bodyJson: JSON.stringify({ type: "provider_call", provider: "anthropic", model: "m", prompt: "hi" }),
    deadline: iso(deadlineMs),
    deadlineKind: "absolute",
    ...(batchId ? { batchId } : {}),
    ...(terminal ? { completedAt: iso(-MINUTE) } : {}),
    ...(status === "failed" ? { error: "boom" } : {}),
  };
}

function recordingAdapter(): { adapter: ProviderAdapter; calls: string[] } {
  const calls: string[] = [];
  const adapter: ProviderAdapter = {
    provider: "anthropic",
    ready: true,
    async dispatch(model, prompt) {
      calls.push(prompt);
      return { text: "ours", model, provider: "anthropic", raw: null };
    },
  };
  return { adapter, calls };
}

async function act(s: Scheduler, action: string, adapter: ProviderAdapter): Promise<void> {
  if (action === "cancel") {
    s.cancelTask(TASK);
  } else if (action === "expedite") {
    await s.expediteTask(TASK, { anthropic: adapter });
  } else if (action === "update_deadline") {
    await s.updateDeadline(TASK, new Date(Date.now() + 5 * HOUR));
  } else if (action === "retry") {
    await s.retryTask(TASK, { anthropic: adapter });
  } else if (action === "retry_later") {
    s.retryLater(TASK);
  } else {
    throw new Error(`unknown action ${action}`);
  }
}

describe("compare-and-set: the statuses each user action writes (shared fixture)", () => {
  let dir: string;
  let dbPath: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-guards-"));
    dbPath = join(dir, "queue.sqlite");
    // cancelTask warns about a submitted row's live batch.
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it("names the five actions of the Node core", () => {
    expect(Object.values(fixture.actions).map((a) => a.node).sort()).toEqual(
      ["cancelTask", "expediteTask", "retryLater", "retryTask", "updateDeadline"],
    );
  });

  for (const [action, spec] of Object.entries(fixture.actions)) {
    for (const status of fixture.statuses) {
      const accepted = spec.accepts.includes(status);
      it(`${spec.node} on a ${status} row ${accepted ? "writes it" : "writes nothing"}`, async () => {
        const store = new TaskStore({ dbPath });
        // A fresh process: nothing cached, the row comes from the ledger.
        const s = new Scheduler({ dbPath, feed: mockGridFeed(), signing: false });
        try {
          store.upsert(row(status));
          const before = store.get(TASK)!;
          const { adapter, calls } = recordingAdapter();
          let raised = false;
          try {
            await act(s, action, adapter);
          } catch {
            raised = true;
          }
          const after = store.get(TASK)!;
          if (action === "cancel") {
            // A cancel of a finished row returns it unchanged.
            expect(raised).toBe(false);
            expect(after.status).toBe(accepted ? "cancelled" : status);
            return;
          }
          expect(raised).toBe(!accepted);
          if (!accepted) {
            expect(after.status).toBe(status);
            expect(after.deadline).toBe(before.deadline);
            expect(calls).toEqual([]);
          } else if (action === "update_deadline") {
            expect(after.status).toBe("scheduled");
            expect(after.deadline).not.toBe(before.deadline);
          } else if (action === "retry_later") {
            expect(after.status).toBe("scheduled");
            expect(calls).toEqual([]);
          } else {
            expect(calls).toEqual(["hi"]);
            expect(after.status).toBe("completed");
          }
        } finally {
          store.close();
          s.shutdown();
        }
      });
    }
  }
});

const FIRST_RECEIPT: CarbonReceipt = {
  taskId: TASK,
  ranAt: "2026-11-02T10:00:00.000Z",
  region: "DE",
  estimatedCarbonGCo2: 1.5,
  actualCarbonGCo2: 1.25,
  deltaPct: -16.7,
};

/**
 * A Batch-capable adapter: while the call named by `race.call` is in flight,
 * another process (its own ledger handle) moves the row from `running` to
 * `race.other_writer`.
 */
function racingAdapter(other: TaskStore, race: DispatchRace): ProviderAdapter {
  const otherProcess = (): void => {
    const current = other.get(TASK)!;
    const next: TaskRecord<unknown> =
      race.other_writer === "completed"
        ? { ...current, status: "completed", completedAt: iso(), result: "theirs", receipt: FIRST_RECEIPT }
        : { ...current, status: "cancelled", completedAt: iso() };
    expect(other.transitionIf(next, ["running"], undefined, { kind: race.other_writer })).toBe(true);
  };
  return {
    provider: "anthropic",
    ready: true,
    async dispatch(model) {
      otherProcess();
      if (race.call === "fails") throw new Error("provider refused the call");
      return { text: "ours", model, provider: "anthropic", raw: null };
    },
    async dispatchBatch(_model, prompts) {
      otherProcess();
      if (race.call === "routed_fallback") throw new Error("batch endpoint rejected the request");
      return { batchId: "batch-ours", provider: "anthropic", size: prompts.length };
    },
    async retrieveBatch() {
      otherProcess();
      return {
        status: "completed",
        results: [{ text: "ours", model: "m", usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 } }],
      };
    },
  };
}

/** A routed row with one candidate: a failed Batch submit falls back to a sync call. */
const ROUTING: RoutingDecision = {
  weights: { carbon: 1, cost: 0, latency: 0 },
  considered: [{ provider: "anthropic", model: "m", estCarbonG: 1, estCostUsd: 0, latencyClass: 1, score: 1 }],
  chosen: "anthropic:m",
  reasoning: "one candidate",
};

describe("compare-and-set: a dispatch result never overwrites another process write (shared fixture)", () => {
  let dir: string;
  let dbPath: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-guards-"));
    dbPath = join(dir, "queue.sqlite");
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  for (const race of fixture.dispatch_races) {
    it(`a ${race.call} call while another process writes ${race.other_writer} leaves the row ${race.after}`, async () => {
      const store = new TaskStore({ dbPath });
      const other = new TaskStore({ dbPath });
      const s = new Scheduler({ dbPath, feed: mockGridFeed(), signing: false });
      try {
        if (race.call === "poll") store.upsert(row("submitted", 48 * HOUR, "batch-theirs"));
        else if (race.call === "routed_fallback") store.upsert({ ...row("scheduled", 48 * HOUR), routingDecision: ROUTING });
        else store.upsert(row("scheduled", race.call === "submit" ? 48 * HOUR : 3 * HOUR));
        const result = await s.tick({ anthropic: racingAdapter(other, race) });
        const after = store.get(TASK)!;
        expect(after.status).toBe(race.after);
        const kinds = store.listTaskEvents(TASK).map((e) => e.kind);
        expect(kinds).not.toContain("failed");
        if (race.after === "completed") {
          expect(after.result).toBe("theirs");
          expect(after.receipt).toEqual(FIRST_RECEIPT);
          expect(kinds.filter((k) => k === "completed")).toHaveLength(1);
        }
        if (race.call === "submit") expect(after.batchId).toBeUndefined();
        expect(result.results.map((e) => e.status)).toEqual(["failed"]);
        if (race.call === "submit") expect(result.results[0]!.error).toContain("batch batch-ours is not stored");
        // The sync call after the failed submit is never made.
        if (race.call === "routed_fallback") expect(result.results[0]!.error).toContain("before dispatch; not sent");
      } finally {
        store.close();
        other.close();
        s.shutdown();
      }
    });
  }
});

describe("a tick reloads a row another process moved before it plans or runs it (shared fixture)", () => {
  let dir: string;
  let dbPath: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-guards-"));
    dbPath = join(dir, "queue.sqlite");
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const FIRST = "tt:first";

  /** The raced row and a row the tick takes before it, both `read`. */
  function rows(store: TaskStore, race: ReloadRace): void {
    const deadline = race.place === "batch_claim" ? 48 * HOUR : 3 * HOUR;
    for (const [taskId, minutes] of [[FIRST, -20], [TASK, -10]] as const) {
      const base = { ...row(race.read, deadline), taskId, enqueuedAt: iso(minutes * MINUTE) };
      store.upsert(race.place === "plan" ? { ...base, scheduledFor: undefined } : base);
    }
  }

  /** A Batch-capable adapter whose first call (sync or submit) runs `hook`. */
  function movingAdapter(hook?: () => void): { adapter: ProviderAdapter; calls: number[] } {
    const calls = [0, 0];
    const first = (): void => {
      const run = hook;
      hook = undefined;
      run?.();
    };
    const adapter: ProviderAdapter = {
      provider: "anthropic",
      ready: true,
      async dispatch(model) {
        calls[0]!++;
        first();
        return { text: "ours", model, provider: "anthropic", raw: null };
      },
      async dispatchBatch(_model, prompts) {
        calls[1]!++;
        first();
        return { batchId: `batch-${calls[1]}`, provider: "anthropic", size: prompts.length };
      },
      async retrieveBatch() {
        return { status: "in_progress" };
      },
    };
    return { adapter, calls };
  }

  for (const race of fixture.reload_races) {
    const moves = race.moves.join(", ") || "no column";
    it(`${race.place}: a ${race.read} row moved to ${race.other_writer} (${moves}) ends ${race.after}`, async () => {
      const store = new TaskStore({ dbPath });
      const other = new TaskStore({ dbPath });
      let theirs: TaskRecord<unknown> | undefined;
      const move = (): void => {
        const moved: TaskRecord<unknown> = { ...other.get(TASK)!, status: race.other_writer };
        for (const column of race.moves) {
          const [key, delta] = MOVED[column]!;
          const hours = race.to_hours?.[column];
          moved[key] = iso(hours === undefined ? delta : hours * HOUR);
        }
        expect(other.transitionIf(moved, [race.read])).toBe(true);
        theirs = other.get(TASK)!;
      };
      const plan = race.place === "plan";
      const { adapter, calls } = movingAdapter(plan ? undefined : move);
      const s = new Scheduler({ dbPath, feed: hookedFeed(plan ? move : undefined), signing: false });
      try {
        rows(store, race);
        if (plan) await replanSweep(s, new Date());
        else await s.tick({ anthropic: adapter });
        expect(theirs).toBeDefined();
        const after = store.get(TASK)!;
        if (race.after === "theirs") {
          expect(after).toEqual(theirs);
          expect(store.listTaskEvents(TASK)).toEqual([]);
          // A refused claim leaves the Node cache as the tick listed it, so
          // the cached status is checked only where the other writer kept it.
          if (race.other_writer === "scheduled") expect(s.getTask(TASK)?.status ?? race.other_writer).toBe(race.other_writer);
          // Only the first row ran or went to the Batch API.
          if (!plan) expect(calls).toEqual(race.place === "batch_claim" ? [0, 1] : [1, 0]);
        } else {
          expect(after.status).toBe(race.after);
          for (const column of race.moves) {
            const key = MOVED[column]![0];
            expect(after[key]).toBe(theirs![key]);
          }
          // The raced row runs through the sync call; a Batch first row was submitted.
          expect(calls).toEqual(race.place === "batch_claim" ? [1, 1] : [2, 0]);
        }
      } finally {
        store.close();
        other.close();
        s.shutdown();
      }
    });
  }
});

describe("the tick sends to the Batch API only a row isBatchCandidate takes (shared fixture)", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-batch-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  for (const c of fixture.batch_candidates) {
    it(`${c.name}: ${c.batch ? "submitted" : "not submitted"}`, async () => {
      const dbPath = join(dir, "queue.sqlite");
      const store = new TaskStore({ dbPath });
      const s = new Scheduler({ dbPath, feed: mockGridFeed(), signing: false });
      try {
        const base = row("scheduled", 48 * HOUR);
        const body = JSON.parse(base.bodyJson!) as Record<string, unknown>;
        if (c.prefer_batch !== undefined) body.preferBatch = c.prefer_batch;
        const offset = c.not_before_minutes;
        store.upsert({
          ...base,
          bodyJson: JSON.stringify("body" in c ? c.body : body),
          deadline: c.deadline ?? (c.deadline_hours === null ? undefined : iso((c.deadline_hours ?? 48) * HOUR)),
          ...(c.intensity_source ? { intensitySource: c.intensity_source } : {}),
          ...(offset === undefined ? {} : { notBefore: offset === "scheduled_for" ? base.scheduledFor : iso(offset * MINUTE) }),
        });
        if (c.good_row) store.upsert({ ...base, taskId: "tt:good", scheduledFor: iso(-MINUTE / 2) });
        let submits = 0;
        const { adapter } = recordingAdapter();
        await s.tick({
          anthropic: {
            ...adapter,
            async dispatchBatch(_model, prompts) {
              submits++;
              return { batchId: `batch-${submits}`, provider: "anthropic", size: prompts.length };
            },
            ...(c.adapter === "submit_only"
              ? {}
              : {
                  async retrieveBatch() {
                    return { status: "in_progress" as const };
                  },
                }),
          },
        });
        expect(submits).toBe((c.batch ? 1 : 0) + (c.good_row ? 1 : 0));
        if (c.source_after) expect(store.get(TASK)?.intensitySource).toBe(c.source_after);
        if (c.status_after) expect(store.get(TASK)?.status).toBe(c.status_after);
      } finally {
        store.close();
        s.shutdown();
      }
    });
  }
});

describe("the tick sends what the body's writer asked, whichever core wrote it (shared fixture)", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-body-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  for (const c of fixture.body_keys) {
    it(c.name, async () => {
      const dbPath = join(dir, "queue.sqlite");
      const out = join(dir, "result.json");
      const store = new TaskStore({ dbPath });
      const s = new Scheduler({ dbPath, feed: mockGridFeed(), signing: false });
      try {
        const body = Object.fromEntries(Object.entries(c.body).map(([k, v]) => [k, v === "$OUT" ? out : v]));
        store.upsert({ ...row("scheduled", c.deadline_hours * HOUR), bodyJson: JSON.stringify(body) });
        const sent: Array<{ maxTokens?: number; system?: string; temperature?: number }> = [];
        const { adapter } = recordingAdapter();
        await s.tick({
          anthropic: {
            ...adapter,
            async dispatch(model, prompt, opts) {
              sent.push(opts ?? {});
              return adapter.dispatch(model, prompt, opts);
            },
            async dispatchBatch(_model, prompts, opts) {
              sent.push(opts ?? {});
              return { batchId: "batch-1", provider: "anthropic", size: prompts.length };
            },
            async retrieveBatch() {
              return { status: "in_progress" as const };
            },
          },
        });
        expect(sent).toHaveLength(1);
        if (c.sent) {
          const { maxTokens, system, temperature } = sent[0]!;
          expect({ max_tokens: maxTokens ?? null, system: system ?? null, temperature: temperature ?? null }).toEqual(c.sent);
        }
        if (c.receipt_prompt !== undefined) {
          const done = store.get(TASK);
          expect(done?.receipt?.prompt).toBe(c.receipt_prompt);
          expect((JSON.parse(done!.bodyJson!) as { prompt: string }).prompt).toBe(c.receipt_prompt);
        }
        if (c.output_file) expect(JSON.parse(readFileSync(out, "utf8")).taskId).toBe(TASK);
      } finally {
        store.close();
        s.shutdown();
      }
    });
  }

  it("a result file the Python package's name asks for keeps the location rules of the Node name", async () => {
    const dbPath = join(dir, "queue.sqlite");
    mkdirSync(join(dir, "sub"));
    // A ".." segment: refused before any write, as for `outputPath`.
    const escape = `${dir}/sub/../escape.json`;
    const store = new TaskStore({ dbPath });
    const s = new Scheduler({ dbPath, feed: mockGridFeed(), signing: false });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const body = { type: "provider_call", provider: "anthropic", model: "m", prompt: "hi", output_path: escape };
      store.upsert({ ...row("scheduled"), bodyJson: JSON.stringify(body) });
      await s.tick({ anthropic: recordingAdapter().adapter });
      expect(store.get(TASK)?.status).toBe("completed");
      expect(warn.mock.calls.flat().join(" ")).toMatch(/output path .* must have no "\." or "\.\." segments/);
      expect(existsSync(join(dir, "escape.json"))).toBe(false);
    } finally {
      warn.mockRestore();
      store.close();
      s.shutdown();
    }
  });
});

describe("compare-and-set: the write sets match the shared fixture", () => {
  it("the pending and unfinished sets are the fixture's, and each write lists one of them", () => {
    expect([...PENDING_STATUSES]).toEqual(fixture.pending);
    expect([...UNFINISHED_STATUSES]).toEqual(fixture.unfinished);
    expect(Object.fromEntries(Object.entries(fixture.writes).map(([name, w]) => [name, w.accepts]))).toEqual({
      schedule: fixture.pending,
      closure_dispatch: fixture.pending,
      pre_call: ["running", "scheduled"],
      result: ["running"],
      retry: ["running"],
      fail_while_planning: fixture.pending,
      fail_stranded: ["queued"],
      fail: fixture.unfinished,
    });
  });
});

/** Where the other process moves each timing column the fixture names. */
const MOVED: Record<string, ["notBefore" | "scheduledFor" | "deadline", number]> = {
  not_before: ["notBefore", 24 * HOUR],
  scheduled_for: ["scheduledFor", 25 * HOUR],
  deadline: ["deadline", 30 * HOUR],
};

/** A feed that runs `hook` once inside its first forecast fetch. */
function hookedFeed(hook?: () => void): GridFeed {
  const inner = mockGridFeed();
  return {
    source: "mock",
    async fetchForecast(region, hours) {
      const run = hook;
      hook = undefined;
      run?.();
      return inner.fetchForecast(region, hours);
    },
  };
}

describe("compare-and-set: a budget fail keeps the timing guard (shared fixture)", () => {
  let dir: string;
  let dbPath: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-guards-"));
    dbPath = join(dir, "queue.sqlite");
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const BUDGET_ERROR = "No window inside the deadline keeps the task under";

  /** The other process's write: the row `other_writer` with the `moves` columns a day on. */
  function moveTiming(other: TaskStore, race: TimingRace): TaskRecord<unknown> {
    const moved: TaskRecord<unknown> = { ...other.get(TASK)!, status: race.other_writer };
    for (const column of race.moves) {
      const [key, delta] = MOVED[column]!;
      moved[key] = iso(delta);
    }
    expect(other.transitionIf(moved, [race.read])).toBe(true);
    return other.get(TASK)!;
  }

  for (const race of fixture.timing_races) {
    const name = `${race.write}: a stranded ${race.read} budget row`;

    it(`${name} that another process moved to ${race.other_writer} during the forecast keeps that write`, async () => {
      expect(race.outcome).toBe("refused");
      const store = new TaskStore({ dbPath });
      const other = new TaskStore({ dbPath });
      let theirs: TaskRecord<unknown> | undefined;
      const s = new Scheduler({ dbPath, feed: hookedFeed(() => (theirs = moveTiming(other, race))), signing: false });
      try {
        store.upsert({ ...row(race.read), scheduledFor: undefined, carbonBudgetG: 0.000001 });
        await replanSweep(s, new Date());
        const after = store.get(TASK)!;
        expect(after).toEqual(theirs);
        expect(after.error).toBeUndefined();
        expect(store.listTaskEvents(TASK).map((e) => e.kind)).not.toContain("failed");
        // Memory follows the ledger's answer.
        expect(s.getTask(TASK)?.status).toBe(race.other_writer);
      } finally {
        store.close();
        other.close();
        s.shutdown();
      }
    });

    it(`${name} that no one moved ends ${race.unraced} once`, async () => {
      const store = new TaskStore({ dbPath });
      const s = new Scheduler({ dbPath, feed: hookedFeed(), signing: false });
      try {
        store.upsert({ ...row(race.read), scheduledFor: undefined, carbonBudgetG: 0.000001 });
        await replanSweep(s, new Date());
        const after = store.get(TASK)!;
        expect(after.status).toBe(race.unraced);
        expect(after.error).toContain(BUDGET_ERROR);
        expect(store.listTaskEvents(TASK).filter((e) => e.kind === "failed")).toHaveLength(1);
      } finally {
        store.close();
        s.shutdown();
      }
    });
  }

  it("a reschedule whose budget fail meets another process's timing write keeps that write", async () => {
    const store = new TaskStore({ dbPath });
    const other = new TaskStore({ dbPath });
    const race = fixture.timing_races[0]!;
    let theirs: TaskRecord<unknown> | undefined;
    const s = new Scheduler({
      dbPath,
      feed: hookedFeed(() => (theirs = moveTiming(other, { ...race, read: "scheduled" }))),
      signing: false,
    });
    try {
      store.upsert({ ...row("scheduled"), carbonBudgetG: 0.000001 });
      expect(await s.rescheduleIfPending(TASK, new Date(Date.now() + 5 * HOUR))).toBe(false);
      const after = store.get(TASK)!;
      expect(after).toEqual(theirs);
      expect(store.listTaskEvents(TASK).map((e) => e.kind)).not.toContain("failed");
    } finally {
      store.close();
      other.close();
      s.shutdown();
    }
  });

  it("an enqueue whose plan throws after another process ran the row keeps that run (fail_stranded: queued only)", async () => {
    const other = new TaskStore({ dbPath });
    const s = new Scheduler({
      dbPath,
      signing: false,
      feed: {
        source: "mock",
        async fetchForecast() {
          expect(other.transitionIf({ ...other.get(TASK)!, status: "running" }, ["queued"])).toBe(true);
          throw new Error("forecast down");
        },
      },
    });
    try {
      const spec = { type: "provider_call", provider: "anthropic", model: "m", prompt: "hi" } as const;
      await expect(s.enqueueProviderCall(spec, { taskId: TASK, deadline: iso(3 * HOUR) })).rejects.toThrow("forecast down");
      expect(other.get(TASK)!.status).toBe("running");
      expect(other.listTaskEvents(TASK).map((e) => e.kind)).not.toContain("failed");
    } finally {
      other.close();
      s.shutdown();
    }
  });
});

describe("compare-and-set: a closure write that misses rejects its awaiter", () => {
  // A fixed instant at a UTC quarter hour, with the clean hour ahead: the
  // window is in the future, so the schedule write runs after the forecast.
  const NOW = Date.parse("2026-11-02T10:07:30.000Z");
  const hour = (h: number): string => new Date(Date.UTC(2026, 10, 2, h)).toISOString();
  let dir: string;
  let dbPath: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-closure-"));
    dbPath = join(dir, "queue.sqlite");
    vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  });
  afterEach(() => {
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  });

  /** A forecast with the clean hour next; `hook` runs once inside the first fetch. */
  function hookedFeed(hook: () => void): GridFeed {
    let pending: (() => void) | undefined = hook;
    return {
      source: "mock",
      async fetchForecast(region) {
        const run = pending;
        pending = undefined;
        run?.();
        const entry = (h: number, g: number) => ({ datetime: hour(h), carbonIntensityGCo2PerKwh: g, band: "average" as const });
        return { region, source: "mock", generatedAt: new Date().toISOString(), entries: [entry(10, 900), entry(11, 50), entry(12, 900)] };
      },
    };
  }

  for (const [name, budget] of [["the schedule write", undefined], ["the budget failure", 0.000001]] as const) {
    it(`${name} after another process cancelled the row rejects the awaiter`, async () => {
      const other = new TaskStore({ dbPath });
      const s = new Scheduler({
        dbPath,
        signing: false,
        feed: hookedFeed(() => {
          const current = other.get(TASK)!;
          expect(other.transitionIf({ ...current, status: "cancelled", completedAt: iso() }, ["queued"], undefined, { kind: "cancelled" })).toBe(true);
        }),
      });
      try {
        const ran: number[] = [];
        const awaiter = s.defer(() => ran.push(1), {
          taskId: TASK,
          deadline: new Date(NOW + 3 * HOUR),
          ...(budget === undefined ? {} : { carbonBudgetG: budget }),
        });
        await expect(awaiter).rejects.toThrow(`task ${TASK} cancelled`);
        expect(ran).toEqual([]);
        expect(other.get(TASK)!.status).toBe("cancelled");
        expect(other.listTaskEvents(TASK).map((e) => e.kind)).toEqual(["created", "cancelled"]);
      } finally {
        other.close();
        s.shutdown();
      }
    });
  }
});

describe("compare-and-set: enqueueProviderCall inserts once", () => {
  let dir: string;
  let dbPath: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-enqueue-"));
    dbPath = join(dir, "queue.sqlite");
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it("never overwrites a row another process inserted, and reads no row first", async () => {
    const store = new TaskStore({ dbPath });
    const s = new Scheduler({ dbPath, feed: mockGridFeed(), signing: false });
    try {
      store.upsert(row("running"));
      // The insert-once is the duplicate check: a given id costs no ledger read.
      const get = vi.spyOn(TaskStore.prototype, "get");
      await expect(
        s.enqueueProviderCall(
          { type: "provider_call", provider: "anthropic", model: "m", prompt: "again" },
          { taskId: TASK, deadline: new Date(Date.now() + 3 * HOUR) },
        ),
      ).rejects.toThrow("already in the queue");
      expect(get).not.toHaveBeenCalled();
      expect(store.get(TASK)!.status).toBe("running");
      expect(s.getTask(TASK)!.status).toBe("running");
    } finally {
      store.close();
      s.shutdown();
    }
  });
});

describe("writes on a busy ledger", () => {
  // A fixed instant with the clean hour ahead: the closure gets a timer.
  const NOW = Date.parse("2026-11-02T10:07:30.000Z");
  const hour = (h: number): string => new Date(Date.UTC(2026, 10, 2, h)).toISOString();
  const feed: GridFeed = {
    source: "mock",
    async fetchForecast(region) {
      const entry = (h: number, g: number) => ({ datetime: hour(h), carbonIntensityGCo2PerKwh: g, band: "average" as const });
      return { region, source: "mock", generatedAt: new Date().toISOString(), entries: [entry(10, 900), entry(11, 50), entry(12, 900)] };
    },
  };
  let dir: string;
  let dbPath: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-cancel-busy-"));
    dbPath = join(dir, "queue.sqlite");
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: NOW });
  });
  afterEach(() => {
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  });

  /** A second connection with TaskStore's backend order: node:sqlite, else better-sqlite3 (CI's Node 20). */
  function openRawDb(path: string): { exec(sql: string): void; close(): void } {
    const req = createRequire(import.meta.url);
    try {
      return new (req("node:sqlite").DatabaseSync)(path);
    } catch {
      return new (req("better-sqlite3"))(path);
    }
  }

  it("a cancel the ledger refused leaves the closure task's timer armed", async () => {
    const s = new Scheduler({ store: new TaskStore({ dbPath, busyTimeoutMs: 50 }), signing: false, feed });
    try {
      const ran: number[] = [];
      const rec = s.enqueue(() => ran.push(1), { deadline: new Date(NOW + 3 * HOUR) });
      await vi.advanceTimersByTimeAsync(0);
      expect(s.getTask(rec.taskId)!.status).toBe("scheduled");
      const raw = openRawDb(dbPath);
      raw.exec("BEGIN IMMEDIATE");
      try {
        expect(() => s.cancelTask(rec.taskId)).toThrow();
      } finally {
        raw.exec("ROLLBACK");
        raw.close();
      }
      // The ledger still says scheduled, so the task runs at its window.
      await vi.advanceTimersByTimeAsync(HOUR);
      expect(ran).toEqual([1]);
    } finally {
      s.shutdown();
    }
  });

  it("a cancel of a row another process cancelled ends the closure's wait", async () => {
    const s = new Scheduler({ store: new TaskStore({ dbPath }), signing: false, feed });
    try {
      const ran: number[] = [];
      let outcome = "waiting";
      void s.defer(() => ran.push(1), { deadline: new Date(NOW + 3 * HOUR) }).then(
        () => (outcome = "resolved"),
        (err: Error) => (outcome = err.message),
      );
      await vi.advanceTimersByTimeAsync(0);
      const [rec] = s.listTasks();
      const raw = openRawDb(dbPath);
      raw.exec(`UPDATE tasks SET status = 'cancelled' WHERE task_id = '${rec!.taskId}'`);
      raw.close();
      expect(s.cancelIfPending(rec!.taskId).cancelled).toBe(false);
      await vi.advanceTimersByTimeAsync(HOUR);
      expect(outcome).toBe(`task ${rec!.taskId} cancelled`);
      expect(ran).toEqual([]);
    } finally {
      s.shutdown();
    }
  });

  it("a window write and a fail the ledger refused leave no task in memory", async () => {
    let raw: ReturnType<typeof openRawDb> | undefined;
    const locking: GridFeed = {
      source: "mock",
      async fetchForecast(region, hours) {
        // Another process takes the write lock while the forecast loads.
        raw = openRawDb(dbPath);
        raw.exec("BEGIN IMMEDIATE");
        return feed.fetchForecast(region, hours);
      },
    };
    const s = new Scheduler({ store: new TaskStore({ dbPath, busyTimeoutMs: 50 }), signing: false, feed: locking });
    try {
      await expect(
        s.enqueueProviderCall(
          { type: "provider_call", provider: "anthropic", model: "m", prompt: "hi" },
          { taskId: TASK, deadline: new Date(NOW + 3 * HOUR) },
        ),
      ).rejects.toThrow();
      // Memory holds no window the ledger never got; the next read takes the row.
      expect(s.listTasks()).toEqual([]);
    } finally {
      raw?.exec("ROLLBACK");
      raw?.close();
    }
    try {
      const stored = s.loadPersistedTask(TASK)!;
      expect([stored.status, stored.scheduledFor]).toEqual(["queued", undefined]);
    } finally {
      s.shutdown();
    }
  });

  /** A provider-call row the ledger holds `queued` with no time: its window write and its fail were refused. */
  async function strandedRow(s: Scheduler, locking: { lock: boolean }): Promise<void> {
    locking.lock = true;
    await expect(
      s.enqueueProviderCall(
        { type: "provider_call", provider: "anthropic", model: "m", prompt: "hi" },
        { taskId: TASK, deadline: new Date(NOW + 3 * HOUR) },
      ),
    ).rejects.toThrow();
    locking.lock = false;
  }

  /** The sweep's clock once a stranded row is past the grace its own process may still need. */
  const afterGrace = (): Date => new Date(Date.now() + STRANDED_QUEUED_GRACE_MS);

  function lockingFeed(locking: { lock: boolean }, fetched: string[] = []): GridFeed & { release(): void } {
    let raw: ReturnType<typeof openRawDb> | undefined;
    return {
      source: "mock",
      async fetchForecast(region, hours) {
        fetched.push(region);
        if (locking.lock) {
          // Another process takes the write lock while the forecast loads.
          raw = openRawDb(dbPath);
          raw.exec("BEGIN IMMEDIATE");
        }
        return feed.fetchForecast(region, hours);
      },
      release() {
        raw?.exec("ROLLBACK");
        raw?.close();
        raw = undefined;
      },
    };
  }

  it("replanSweep plans a queued row a busy ledger left with no time, and the tick runs it", async () => {
    const locking = { lock: false };
    const lf = lockingFeed(locking);
    const s = new Scheduler({ store: new TaskStore({ dbPath, busyTimeoutMs: 50 }), signing: false, feed: lf });
    try {
      try {
        await strandedRow(s, locking);
      } finally {
        lf.release();
      }
      expect(s.loadPersistedTask(TASK)!.scheduledFor).toBeUndefined();
      await replanSweep(s, afterGrace());
      const planned = s.loadPersistedTask(TASK)!;
      expect([planned.status, planned.scheduledFor]).toEqual(["scheduled", hour(11)]);
      await vi.advanceTimersByTimeAsync(HOUR);
      const { adapter, calls } = recordingAdapter();
      await s.tick({ anthropic: adapter });
      expect(calls).toEqual(["hi"]);
      expect(s.loadPersistedTask(TASK)!.status).toBe("completed");
    } finally {
      s.shutdown();
    }
  });

  it("replanSweep fails a stranded row whose plan fails for a reason other than a busy ledger", async () => {
    const locking = { lock: false };
    const lf = lockingFeed(locking);
    let down = false;
    const flaky: GridFeed = {
      source: "mock",
      async fetchForecast(region, hours) {
        if (down) throw new Error("feed down");
        return lf.fetchForecast(region, hours);
      },
    };
    const s = new Scheduler({ store: new TaskStore({ dbPath, busyTimeoutMs: 50 }), signing: false, feed: flaky });
    try {
      try {
        await strandedRow(s, locking);
      } finally {
        lf.release();
      }
      down = true;
      const messages = await replanSweep(s, afterGrace());
      const stored = s.loadPersistedTask(TASK)!;
      expect([stored.status, stored.error]).toEqual(["failed", "feed down"]);
      expect(messages.join("\n")).toContain(TASK);
    } finally {
      s.shutdown();
    }
  });

  it("replanSweep leaves a queued row its own process may still be planning", async () => {
    const locking = { lock: false };
    const fetched: string[] = [];
    const lf = lockingFeed(locking, fetched);
    const s = new Scheduler({ store: new TaskStore({ dbPath, busyTimeoutMs: 50 }), signing: false, feed: lf });
    try {
      try {
        await strandedRow(s, locking);
      } finally {
        lf.release();
      }
      const before = s.loadPersistedTask(TASK)!;
      expect(await replanSweep(s, new Date(Date.now() + STRANDED_QUEUED_GRACE_MS - 1))).toEqual([]);
      expect(fetched).toHaveLength(1);
      expect(s.loadPersistedTask(TASK)).toEqual(before);
    } finally {
      s.shutdown();
    }
  });

  it("replanSweep does not fail a stranded row another process planned while the forecast loaded", async () => {
    const locking = { lock: false };
    const lf = lockingFeed(locking);
    let race = false;
    const racing: GridFeed = {
      source: "mock",
      async fetchForecast(region, hours) {
        if (race) {
          // The enqueuing process writes its window; this sweep's forecast then fails.
          const raw = openRawDb(dbPath);
          try {
            raw.exec(`UPDATE tasks SET status = 'scheduled', scheduled_for = '${hour(11)}' WHERE task_id = '${TASK}'`);
          } finally {
            raw.close();
          }
          throw new Error("feed down");
        }
        return lf.fetchForecast(region, hours);
      },
    };
    const s = new Scheduler({ store: new TaskStore({ dbPath, busyTimeoutMs: 50 }), signing: false, feed: racing });
    try {
      try {
        await strandedRow(s, locking);
      } finally {
        lf.release();
      }
      race = true;
      await replanSweep(s, afterGrace());
      const stored = s.loadPersistedTask(TASK)!;
      expect([stored.status, stored.scheduledFor, stored.error]).toEqual(["scheduled", hour(11), undefined]);
    } finally {
      s.shutdown();
    }
  });

  it("replanSweep does not plan a row that already has a window again", async () => {
    const fetched: string[] = [];
    const lf = lockingFeed({ lock: false }, fetched);
    const s = new Scheduler({ store: new TaskStore({ dbPath }), signing: false, feed: lf });
    try {
      await s.enqueueProviderCall(
        { type: "provider_call", provider: "anthropic", model: "m", prompt: "hi" },
        { taskId: TASK, deadline: new Date(NOW + 3 * HOUR) },
      );
      const before = s.loadPersistedTask(TASK)!;
      expect(fetched).toHaveLength(1);
      await replanSweep(s, new Date());
      expect(fetched).toHaveLength(1);
      expect(s.loadPersistedTask(TASK)).toEqual(before);
    } finally {
      s.shutdown();
    }
  });

  it("a closure whose fail a busy ledger refused raises no unhandled rejection and fails once the ledger takes the write", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    let raw: ReturnType<typeof openRawDb> | undefined;
    const failing: GridFeed = {
      source: "mock",
      async fetchForecast() {
        // Another process holds the write lock when the fail is written.
        raw = openRawDb(dbPath);
        raw.exec("BEGIN IMMEDIATE");
        throw new Error("feed down");
      },
    };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const s = new Scheduler({ store: new TaskStore({ dbPath, busyTimeoutMs: 50 }), signing: false, feed: failing });
    try {
      let outcome = "waiting";
      void s.defer(() => 1, { deadline: new Date(NOW + 3 * HOUR) }).then(
        () => (outcome = "resolved"),
        (err: Error) => (outcome = err.message),
      );
      await vi.advanceTimersByTimeAsync(0);
      // A rejection is reported after the microtask queue drains.
      await new Promise((resolve) => setImmediate(resolve));
      raw?.exec("ROLLBACK");
      raw?.close();
      expect(unhandled).toEqual([]);
      expect(outcome).toBe("waiting");
      const [rec] = s.listTasks();
      expect(rec!.status).toBe("queued");
      // No sweep runs in this process (an MCP server, a library user): the scheduler tries the fail again.
      await vi.advanceTimersByTimeAsync(REFUSED_FAIL_RETRY_MS);
      expect(s.loadPersistedTask(rec!.taskId)!.status).toBe("failed");
      expect(outcome).toBe("feed down");
    } finally {
      process.off("unhandledRejection", onUnhandled);
      warn.mockRestore();
      s.shutdown();
    }
  });
});
