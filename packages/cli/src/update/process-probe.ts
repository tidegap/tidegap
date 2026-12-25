/**
 * Vetting a pid before believing or signalling it: what the vetting reads and
 * the start-time rule. Kept apart from `services.ts` so the light run reader
 * (`run-file.ts`, in the program's bundle) loads no update words.
 */

/** What the vetting reads about a pid; every reader is injected in tests. */
export interface ProcessProbe {
  alive: (pid: number) => boolean;
  /** The process's start time (ISO), or undefined. */
  startedAt: (pid: number) => string | undefined;
  /** The process's command line, or undefined. */
  args: (pid: number) => string | undefined;
}

/**
 * The page writes `started_at` right after the spawn, and `ps` reads the
 * start to the second: a start up to this long before the record (or within
 * the second after) is the same process.
 */
export const DISPATCHER_START_SLACK_MS = 5_000;

/** True when `pid` is above 1, alive, and started when `recordedAt` (ISO) says, by the slack above. */
export function startedAsRecorded(pid: number, recordedAt: string, probe: ProcessProbe): boolean {
  if (!Number.isInteger(pid) || pid <= 1 || !probe.alive(pid)) return false;
  const recorded = Date.parse(recordedAt);
  const started = Date.parse(probe.startedAt(pid) ?? "");
  if (!Number.isFinite(recorded) || !Number.isFinite(started)) return false;
  return started <= recorded + 1_000 && recorded - started <= DISPATCHER_START_SLACK_MS;
}
