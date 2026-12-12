/**
 * The page server's readiness checks: the loaded probe (`launchctl print`,
 * `systemctl --user is-active`) and the sleep counter (`sysctl`) run in the
 * background, never inside a status read. A read takes the last answer at
 * once, with its age; when that answer is older than
 * {@link CHECK_REUSE_MS} (or the read is fresh) it starts one new check, and
 * the check's end is announced so the server reads again. A first read with
 * no answer yet says "checking". A check past {@link CHECK_TIMEOUT_MS} keeps
 * the last answer and says the service manager did not answer; the next
 * check waits the same 30 s. `tidegap status` keeps its blocking probe.
 */

import type { SleepReading } from "@tidegap/core";

import { underTest } from "../env.js";
import { daemonStatus, runCommand } from "../platform/index.js";
import { parseDarwinSleep, readSleep } from "../platform/sleep.js";
import { daemonProbeCommand, parseLastExit, type DaemonProbe, type LiveChecks, type ServiceCheck } from "../readiness.js";
import { machine } from "./views/words.js";

/** How long a check may run before it counts as not answered. */
export const CHECK_TIMEOUT_MS = 5_000;
/** How long one answer is used before a read starts a new check. */
export const CHECK_REUSE_MS = 30_000;

/** Runs a check command without blocking; `status` null = it did not run or did not answer. */
export type CheckExec = (cmd: string, args: string[]) => Promise<{ status: number | null; stdout?: string }>;

/** The real exec. Under a test runner it never spawns. */
const defaultCheckExec: CheckExec = (cmd, args) => (underTest() ? Promise.resolve({ status: null }) : runCommand(cmd, args, CHECK_TIMEOUT_MS));

/** One command's answers: the last one, and the check that runs now. */
class Answers<T> {
  private last: { value: T; at: number } | undefined;
  /** When the last check that did not answer started. */
  private missedAt: number | undefined;
  private running = false;
  private readonly waiting = new Set<() => void>();

  constructor(
    private readonly run: () => Promise<T | undefined>,
    private readonly timeoutMs: number,
    private readonly reuseMs: number,
  ) {}

  /** The answer in use, at once; starts a check when it is due. `missed`: the last check did not answer. */
  read(nowMs: number, fresh: boolean, onDone: (() => void) | undefined): { last: { value: T; at: number } | undefined; missed: boolean } {
    if (fresh) {
      this.last = undefined;
      this.missedAt = undefined;
    }
    const since = Math.max(this.last?.at ?? -Infinity, this.missedAt ?? -Infinity);
    // A clock set back counts as due.
    const due = !(nowMs >= since && nowMs - since < this.reuseMs);
    if (due && !this.running) this.start(nowMs);
    if (this.running && onDone) this.waiting.add(onDone);
    return { last: this.last, missed: this.missedAt !== undefined };
  }

  private start(nowMs: number): void {
    this.running = true;
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), this.timeoutMs);
      timer.unref?.();
    });
    Promise.race([this.run().catch(() => undefined), late])
      .then((value) => {
        if (value === undefined) this.missedAt = nowMs;
        else {
          this.last = { value, at: nowMs };
          this.missedAt = undefined;
        }
      })
      .finally(() => {
        clearTimeout(timer);
        this.running = false;
        const waiting = [...this.waiting];
        this.waiting.clear();
        for (const done of waiting) done();
      });
  }
}

export interface ServiceCheckOptions {
  /** Default: the real commands, through {@link runCommand}. */
  exec?: CheckExec;
  /** Default {@link CHECK_TIMEOUT_MS}. */
  timeoutMs?: number;
  /** Default {@link CHECK_REUSE_MS}. */
  reuseMs?: number;
}

function ago(seconds: number): string {
  return seconds < 120 ? `${seconds} s` : `${Math.round(seconds / 60)} min`;
}

/** The checks of one page server. */
export function serviceChecks(opts: ServiceCheckOptions = {}): LiveChecks {
  const exec = opts.exec ?? defaultCheckExec;
  const timeoutMs = opts.timeoutMs ?? CHECK_TIMEOUT_MS;
  const reuseMs = opts.reuseMs ?? CHECK_REUSE_MS;
  const probes = new Map<string, Answers<DaemonProbe>>();
  let sleep: Answers<SleepReading | null> | undefined;

  const checks: LiveChecks = {
    daemon(platform, home, at) {
      const onDisk = daemonStatus({ platform, home });
      if (onDisk !== "installed") return { fact: onDisk, lastExit: null };
      const { cmd, args } = daemonProbeCommand(platform, home, at.uid);
      const key = [platform, home, cmd, ...args].join("\u0000");
      let answers = probes.get(key);
      if (!answers) {
        const run = async (): Promise<DaemonProbe | undefined> => {
          const { status, stdout } = await exec(cmd, args);
          if (status === null) return undefined;
          const fact = status === 0 ? "loaded" : "installed_not_loaded";
          return { fact, lastExit: fact === "loaded" && platform === "darwin" ? parseLastExit(stdout) : null };
        };
        probes.set(key, (answers = new Answers(run, timeoutMs, reuseMs)));
      }
      const { last, missed } = answers.read(at.nowMs, at.fresh === true, at.onDone);
      const age = last ? Math.max(0, Math.floor((at.nowMs - last.at) / 1000)) : null;
      const where = machine();
      let check: ServiceCheck;
      if (missed) {
        check = {
          state: "no_answer",
          age_s: age,
          line: last
            ? `The ${where}'s service manager did not answer, so this is what it said ${ago(age!)} ago.`
            : `The ${where}'s service manager did not answer, so Tidegap cannot tell whether the background service is running.`,
        };
      } else if (last) check = { state: "answered", age_s: age, line: null };
      else check = { state: "checking", age_s: null, line: "Checking whether the background service is running…" };
      // Without an answer the unit counts as on disk, as a probe that could not run does.
      return { ...(last?.value ?? { fact: "installed", lastExit: null }), check };
    },

    sleep(platform, at) {
      // Only macOS spawns for it; Linux reads two clocks.
      if (platform !== "darwin") return { reading: readSleep(platform) };
      sleep ??= new Answers(
        async () => {
          const out = await exec("sysctl", ["-n", "kern.boottime", "kern.waketime", "kern.wake_abs_time", "hw.tbfrequency"]);
          return out.status === 0 && out.stdout ? parseDarwinSleep(out.stdout) : null;
        },
        timeoutMs,
        reuseMs,
      );
      const { last, missed } = sleep.read(at.nowMs, false, at.onDone);
      // Before the first reading a gap may be sleep: the read says checking instead of late. A check that did not answer reads as no reading.
      if (!last && !missed) return { reading: null, check: { state: "checking", age_s: null, line: `Checking whether the ${machine()} slept since the last check…` } };
      return { reading: last?.value ?? null };
    },

    start(platform, home, at) {
      checks.daemon(platform, home, at);
      checks.sleep(platform, at);
    },
  };
  return checks;
}
