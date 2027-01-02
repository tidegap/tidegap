/**
 * The batch lane of a pass: one Batch API call at a time, beside the run
 * slots. Submits and polls take turns, so a long queue of one kind never
 * holds back the other. What it remembers lives in the process: after a
 * restart each submitted row is asked for once more at most.
 */

import { NonRetryableError, type BatchRetrieveOptions, type BatchRetrieveResult } from "./providers/base.js";
import type { BatchPhase } from "./run-register.js";
import type { TaskRecord } from "./types.js";

/** A submitted row is asked for at most once in this time. */
export const BATCH_POLL_INTERVAL_MS = 5 * 60_000;
/** The limit of a status read, and of the download of a finished batch. */
export const BATCH_STATUS_LIMIT_MS = 60_000;
export const BATCH_DOWNLOAD_LIMIT_MS = 5 * 60_000;
/**
 * The download limit of a row past its deadline. Each download starts from
 * zero, so a result that needs more than the limit above would never arrive,
 * and it is paid for. The serial tick can wait this long for it; before it had
 * a limit it could wait for as long as the download took.
 */
export const BATCH_LATE_DOWNLOAD_LIMIT_MS = 30 * 60_000;

export interface BatchCall {
  phase: BatchPhase;
  row: TaskRecord<unknown>;
}

export class BatchLane {
  private last: BatchPhase | undefined;
  /** The monotonic time of each submitted row's last call, by task id. */
  private readonly calledAt = new Map<string, number>();

  /**
   * The calls to try, best first; the caller makes the first one it can
   * claim. The kind that did not go last comes first. Polls: the row asked
   * longest ago first, and none within {@link BATCH_POLL_INTERVAL_MS}.
   */
  order(submits: readonly TaskRecord<unknown>[], submitted: readonly TaskRecord<unknown>[], now = performance.now()): BatchCall[] {
    const waiting = new Set(submitted.map((row) => row.taskId));
    const age = (id: string) => now - (this.calledAt.get(id) ?? Number.NEGATIVE_INFINITY);
    for (const id of this.calledAt.keys()) if (!waiting.has(id) && age(id) >= BATCH_POLL_INTERVAL_MS) this.calledAt.delete(id);
    const polls = submitted
      .filter((row) => age(row.taskId) >= BATCH_POLL_INTERVAL_MS)
      .sort((a, b) => (this.calledAt.get(a.taskId) ?? 0) - (this.calledAt.get(b.taskId) ?? 0))
      .map((row): BatchCall => ({ phase: "batch_poll", row }));
    const sends = submits.map((row): BatchCall => ({ phase: "batch_submit", row }));
    return this.last === "batch_submit" ? [...polls, ...sends] : [...sends, ...polls];
  }

  /** A call starts. A submit counts as the row's first poll: its batch has only begun. */
  started(call: BatchCall, now = performance.now()): void {
    this.last = call.phase;
    this.calledAt.set(call.row.taskId, now);
  }
}

/** Our own limit ended a batch read: it says nothing of the batch, so the row stays submitted however late it is. */
export class BatchTimeLimitError extends NonRetryableError {
  constructor(what: string, limitMs: number) {
    super(`${what} took longer than ${limitMs / 1000} s`);
    this.name = "BatchTimeLimitError";
  }
}

/**
 * Ask for a batch within the limits above: the status read, then, from the
 * moment the adapter says that it downloads, the results, within
 * `downloadLimitMs`. Rejects with {@link BatchTimeLimitError} at the limit,
 * even when the client ignores the abort.
 */
export async function retrieveWithinLimits(
  batchId: string,
  retrieve: (batchId: string, options: BatchRetrieveOptions) => Promise<BatchRetrieveResult>,
  downloadLimitMs: number,
): Promise<BatchRetrieveResult> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let downloading = false;
  let reject!: (err: BatchTimeLimitError) => void;
  const limited = new Promise<never>((_, rej) => (reject = rej));
  const limit = (what: string, ms: number): void => {
    if (controller.signal.aborted) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      // Before the abort, so a client that rejects on abort at once cannot win the race.
      reject(new BatchTimeLimitError(what, ms));
      controller.abort();
    }, ms);
  };
  limit("the status read of the batch", BATCH_STATUS_LIMIT_MS);
  try {
    return await Promise.race([
      retrieve(batchId, {
        signal: controller.signal,
        // Once: a download that starts over has no new time.
        onDownload: () => {
          if (!downloading) limit("the download of the batch results", downloadLimitMs);
          downloading = true;
        },
      }),
      limited,
    ]);
  } finally {
    clearTimeout(timer);
  }
}
