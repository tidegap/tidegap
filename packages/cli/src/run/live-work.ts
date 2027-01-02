/** What keeps `tidegap update` and `tidegap install` from the program and its service, and its sentence. Loads nothing. */

/**
 * These tasks run (or an earlier run of them may still have a process), a
 * tick or another holder works on the ledger, or the ledger cannot tell.
 */
export type LiveWork = { why: "runs"; ids: string[] } | { why: "tick" } | { why: "ledger"; error: string };

/** A sentence names at most this many tasks. */
const NAMED = 5;

export function liveRunsLine(ids: readonly string[]): string {
  const more = ids.length - NAMED;
  return `Still running: ${ids.slice(0, NAMED).join(", ")}${more > 0 ? ` and ${more} more` : ""}.`;
}
