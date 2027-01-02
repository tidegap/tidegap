/**
 * The usage limits the process has met, by provider and model: rows that
 * wait for the same limit are deferred to its reset and start no run.
 */

/** After this time one run may ask the provider again: a reset time can be wrong, or the limit raised. */
export const USAGE_HOLD_MS = 5 * 60_000;

/** What a dispatch needs of the holds; the serial tick passes a plain `Map` that lives for one tick. */
export interface UsageDeferrals {
  get(key: string): Date | undefined;
  set(key: string, retryAt: Date): unknown;
  /** A run starts past a known limit. */
  asked?(key: string): void;
  /** A run that started at `startedAt` (monotonic) completed. */
  completed?(key: string, startedAt: number): void;
}

export class UsageHolds implements UsageDeferrals {
  private readonly holds = new Map<string, { retryAt: Date; metAt: number; asksAt: number }>();

  /** The reset to wait for; undefined when none is known, it has passed, or it is time to ask again. */
  get(key: string): Date | undefined {
    const hold = this.holds.get(key);
    return hold && hold.retryAt.getTime() > Date.now() && performance.now() < hold.asksAt ? hold.retryAt : undefined;
  }

  set(key: string, retryAt: Date): void {
    const now = performance.now();
    this.holds.set(key, { retryAt, metAt: now, asksAt: now + USAGE_HOLD_MS });
  }

  /** The limit is over, unless it was met while the run was under way. */
  completed(key: string, startedAt: number): void {
    const hold = this.holds.get(key);
    if (hold && hold.metAt <= startedAt) this.holds.delete(key);
  }

  /** A run starts past the hold: it alone asks, and the others wait for its answer. */
  asked(key: string): void {
    const hold = this.holds.get(key);
    if (hold) hold.asksAt = performance.now() + USAGE_HOLD_MS;
  }
}
