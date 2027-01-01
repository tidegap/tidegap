/**
 * Who a child process is: its pid and a start identity that no later
 * process with the same pid has. A run registers it before the child may
 * act, so a later tick can tell a live child from a reused pid.
 *
 * - macOS: the start time `ps` prints, read in UTC and the C locale.
 * - Linux: the boot id and the start in clock ticks since that boot. A
 *   changed wall clock moves neither.
 * - Elsewhere, or when the read fails or takes too long: null, not proved.
 */

import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";

import { NonRetryableError, type DispatchOptions } from "@tidegap/core";

/** The longest the read may hold a child back. `claude` waits 3 s for its prompt, then goes on without one. */
const READ_TIMEOUT_MS = 2_000;

/** The reads of the host; tests replace them. */
export interface IdentityReads {
  platform: NodeJS.Platform;
  /** `ps -o lstart=` of the pid, in UTC and the C locale. */
  ps: (pid: number) => Promise<string>;
  file: (path: string) => Promise<string>;
}

const hostReads: IdentityReads = {
  platform: process.platform,
  ps: (pid) =>
    new Promise((resolve, reject) => {
      execFile(
        "/bin/ps",
        ["-o", "lstart=", "-p", String(pid)],
        { env: { TZ: "UTC", LC_ALL: "C" }, timeout: READ_TIMEOUT_MS, killSignal: "SIGKILL" },
        (err, stdout) => (err ? reject(err) : resolve(stdout)),
      );
    }),
  file: (path) => readFile(path, "utf8"),
};

/** The ISO time of a `ps -o lstart=` line that was printed in UTC and the C locale, or undefined. */
export function lstartIso(stdout: string | undefined): string | undefined {
  const line = stdout?.trim().replace(/\s+/g, " ");
  const at = line ? Date.parse(`${line} UTC`) : NaN;
  return Number.isFinite(at) ? new Date(at).toISOString() : undefined;
}

/** The start identity of process `pid`: equal for one process, different for another. Null when it cannot be read. */
export async function startIdentity(pid: number, reads: IdentityReads = hostReads): Promise<string | null> {
  try {
    if (reads.platform === "darwin") {
      const at = lstartIso(await reads.ps(pid));
      return at === undefined ? null : `darwin:${at}`;
    }
    if (reads.platform === "linux") {
      const boot = (await reads.file("/proc/sys/kernel/random/boot_id")).trim();
      const stat = await reads.file(`/proc/${pid}/stat`);
      // Field 22. The name (field 2) may hold spaces and brackets, so the count starts after its last one.
      const ticks = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
      return boot && ticks && /^\d+$/.test(ticks) ? `linux:${boot}:${ticks}` : null;
    }
  } catch {
    // no such process, no /proc, or a slow ps: not proved
  }
  return null;
}

/**
 * Registers a started child and resolves when it may act. Rejects when the
 * task left this run or the register could not be written: the caller then
 * ends the child, which has done nothing. `held` says that the child has not
 * been reaped. Asked right after the read: a child that ended meanwhile gave
 * its pid back, so the start read may be another process's and is not recorded.
 */
export async function registerChild(
  recordStep: NonNullable<DispatchOptions["recordStep"]>,
  pid: number,
  held: () => boolean,
  reads?: IdentityReads,
): Promise<void> {
  const read = await startIdentity(pid, reads);
  const start = held() ? read : null;
  if (!(await recordStep({ child: { pid, start } }))) throw new NonRetryableError("not started: the task left this run");
}
