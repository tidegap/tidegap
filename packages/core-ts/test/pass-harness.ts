/** Shared setup of the pass tests: a temp ledger, a scheduler with the tick lock, fake time and a counting adapter. */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { vi } from "vitest";

import { mockGridFeed, Scheduler, TaskStore } from "../src/index.js";
import type { GridFeed, GridForecast, ProviderAdapter, SchedulerOptions, TaskRecord, TickDetails } from "../src/index.js";

export const MIN = 60_000;
export const H = 60 * MIN;
/** A Thursday. */
export const NOW = Date.parse("2026-11-05T12:00:00.000Z");
export const A: TickDetails = { id: "tick-a", pid: 4343, started_at: "2026-11-05T09:00:00.000Z" };
export const B: TickDetails = { id: "tick-b", pid: 4242, started_at: "2026-11-05T10:00:00.000Z" };
export const iso = (ms: number) => new Date(ms).toISOString();
/** Let the work that waits for no timer go on. */
export const settle = () => vi.advanceTimersByTimeAsync(0);
export const never = () => new Promise<never>(() => undefined);

export interface PassHarness {
  s: Scheduler;
  store: TaskStore;
  dbPath: string;
  /** Forecasts hang while true. */
  feed: { hangs: boolean; asked: number };
  put(taskId: string, extra?: Partial<TaskRecord<unknown>>): void;
  status(taskId: string): string | undefined;
  done(): void;
}

/** A scheduler that holds the tick lock as A; every other tick's process is gone. */
export function passHarness(opts: Partial<SchedulerOptions> = {}): PassHarness {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "performance"] });
  vi.setSystemTime(NOW);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const dir = mkdtempSync(join(tmpdir(), "tidegap-pass-"));
  const dbPath = join(dir, "queue.sqlite");
  const mock = mockGridFeed();
  const feed = { hangs: false, asked: 0 };
  const grid: GridFeed = {
    source: mock.source,
    fetchForecast(region, hours): Promise<GridForecast> {
      feed.asked++;
      return feed.hangs ? never() : mock.fetchForecast(region, hours);
    },
  };
  const s = new Scheduler({ dbPath, feed: grid, signing: false, defaultRegion: "DE", lockedTick: { tick: A, isRunning: () => false }, ...opts });
  const store = s.ledger()!;
  return {
    s,
    store,
    dbPath,
    feed,
    put(taskId, extra = {}) {
      store.upsert({
        taskId,
        status: "scheduled",
        enqueuedAt: iso(NOW - H),
        scheduledFor: iso(NOW - MIN),
        deadline: iso(NOW + 6 * H),
        region: "DE",
        bodyJson: body(),
        ...extra,
      } as TaskRecord<unknown>);
    },
    status: (id) => store.get(id)?.status,
    done() {
      s.shutdown();
      vi.restoreAllMocks();
      vi.useRealTimers();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export function body(extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ type: "provider_call", provider: "anthropic", model: "m", prompt: "p", ...extra });
}

export interface Counting {
  adapter: ProviderAdapter;
  /** The prompts of the direct calls, in order. */
  direct: string[];
  submits: string[];
  polls: string[];
}

/** An adapter that counts each call; a part without a function completes, and `batch: false` has no Batch API. */
export function counting(
  on: {
    direct?: (prompt: string) => void | Promise<void>;
    submit?: () => void | Promise<void>;
    poll?: ProviderAdapter["retrieveBatch"];
    batch?: boolean;
    provider?: ProviderAdapter["provider"];
  } = {},
): Counting {
  const provider = on.provider ?? "anthropic";
  const c: Counting = {
    direct: [],
    submits: [],
    polls: [],
    adapter: {
      provider,
      ready: true,
      async dispatch(model, prompt) {
        c.direct.push(prompt);
        await on.direct?.(prompt);
        return { text: "ok", model, provider, raw: null };
      },
      ...(on.batch === false
        ? {}
        : {
            async dispatchBatch(_model: string, prompts: string[]) {
              c.submits.push(prompts[0]!);
              await on.submit?.();
              return { batchId: `batch-${prompts[0]}`, provider: "anthropic" as const, size: 1 };
            },
            async retrieveBatch(id: string, options?: Parameters<NonNullable<ProviderAdapter["retrieveBatch"]>>[1]) {
              c.polls.push(id);
              return on.poll ? on.poll(id, options) : { status: "in_progress" as const };
            },
          }),
    },
  };
  return c;
}
