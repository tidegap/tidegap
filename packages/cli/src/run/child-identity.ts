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
import { readdirSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";

import { NonRetryableError, type DispatchOptions, type RunChild } from "@tidegap/core";

import { defaultExec, type ProbeExec } from "../platform/probe.js";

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

/**
 * The start time of process `pid` as ISO-8601: `ps -o lstart=` read in UTC,
 * so two ticks in different time zones read the same value. Undefined when
 * `ps` cannot tell (no such process, a failed `ps`, a test run).
 */
export function processStartedAt(pid: number, exec: ProbeExec = defaultExec): string | undefined {
  const out = exec("env", ["TZ=UTC", "LC_ALL=C", "ps", "-o", "lstart=", "-p", String(pid)]);
  return out.status === 0 ? lstartIso(out.stdout) : undefined;
}

const BOOT_ID_FILE = "/proc/sys/kernel/random/boot_id";

/** The fields of `/proc/<pid>/stat` from field 3 (state) on. The name (field 2) may hold spaces and brackets, so the count starts after its last one. */
const statFields = (stat: string) => stat.slice(stat.lastIndexOf(")") + 2).split(" ");

/** The Linux identity from the boot id and `/proc/<pid>/stat`; null when they do not hold one, or the process has ended and only waits to be reaped. */
function linuxIdentity(bootId: string, stat: string): string | null {
  const boot = bootId.trim();
  // Fields 3 (state) and 22 (start).
  const fields = statFields(stat);
  const ticks = fields[19];
  return boot && ticks && /^\d+$/.test(ticks) && fields[0] !== "Z" ? `linux:${boot}:${ticks}` : null;
}

/** {@link startIdentity} without a wait, for the check right before a signal. */
export function startIdentitySync(pid: number, exec?: ProbeExec, platform: NodeJS.Platform = process.platform): string | null {
  if (platform === "darwin") {
    const at = processStartedAt(pid, exec);
    return at === undefined ? null : `darwin:${at}`;
  }
  if (platform !== "linux") return null;
  try {
    return linuxIdentity(readFileSync(BOOT_ID_FILE, "utf8"), readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return null;
  }
}

interface ProcessRow {
  ppid: number;
  pgid: number;
  start: string;
}

/** Every process the host lists, by pid: its parent, its group and its start identity. */
export type ProcessTable = ReadonlyMap<number, ProcessRow>;

/** The processes of the host in one read; null when it fails or does not list this process, so that no gap in it proves anything. */
export function processTable(exec: ProbeExec = defaultExec, platform: NodeJS.Platform = process.platform): ProcessTable | null {
  const table = new Map<number, ProcessRow>();
  if (platform === "darwin") {
    const out = exec("env", ["TZ=UTC", "LC_ALL=C", "ps", "-A", "-o", "pid=", "-o", "ppid=", "-o", "pgid=", "-o", "lstart="]);
    if (out.status !== 0) return null;
    for (const line of (out.stdout ?? "").split("\n")) {
      const [, pid, ppid, pgid, lstart] = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/.exec(line) ?? [];
      const at = lstartIso(lstart);
      if (at !== undefined) table.set(Number(pid), { ppid: Number(ppid), pgid: Number(pgid), start: `darwin:${at}` });
    }
  } else if (platform === "linux") {
    try {
      const boot = readFileSync(BOOT_ID_FILE, "utf8");
      for (const pid of readdirSync("/proc")) {
        if (!/^\d+$/.test(pid)) continue;
        try {
          const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
          const start = linuxIdentity(boot, stat);
          const [, ppid, pgid] = statFields(stat);
          if (start !== null) table.set(Number(pid), { ppid: Number(ppid), pgid: Number(pgid), start });
        } catch {
          // it ended during the read
        }
      }
    } catch {
      return null;
    }
  }
  return table.has(process.pid) ? table : null;
}

/** The processes of group `pgid`, by pid and start identity; none when the table could not be read. */
export function membersOf(table: ProcessTable | null, pgid: number): RunChild[] {
  return [...(table ?? [])].flatMap(([pid, row]) => (row.pgid === pgid ? [{ pid, start: row.start }] : []));
}

/**
 * The proof a signal to group `pgid` needs, from a table read right before
 * it. Both must hold:
 *
 * - The group still has one of the processes in `known`, by pid and start
 *   identity. Then it was never empty, and the system gives no new process
 *   or group an id in use.
 * - It is not the group of this process nor of any ancestor: the table holds
 *   each parent up to pid 1 (or to a parent outside the pid namespace), and
 *   none of them is in the group. A missing parent proves nothing.
 */
export function provenGroup(pgid: number, known: readonly RunChild[], table: ProcessTable | null): boolean {
  if (!table) return false;
  const isKnown = ({ pid, start }: RunChild) => table.get(pid)?.pgid === pgid && table.get(pid)?.start === start;
  if (!known.some(isKnown)) return false;
  const seen = new Set<number>();
  for (let pid = process.pid; pid !== 0; ) {
    const row = table.get(pid);
    if (!row || row.pgid === pgid || seen.has(pid)) return false;
    if (pid === 1) return true;
    seen.add(pid);
    pid = row.ppid;
  }
  return true;
}

/** The start identity of process `pid`: equal for one process, different for another. Null when it cannot be read. */
export async function startIdentity(pid: number, reads: IdentityReads = hostReads): Promise<string | null> {
  try {
    if (reads.platform === "darwin") {
      const at = lstartIso(await reads.ps(pid));
      return at === undefined ? null : `darwin:${at}`;
    }
    if (reads.platform === "linux") {
      return linuxIdentity(await reads.file(BOOT_ID_FILE), await reads.file(`/proc/${pid}/stat`));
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
