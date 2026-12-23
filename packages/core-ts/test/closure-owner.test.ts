/**
 * A closure row records its owner: the `created` event of a row with no body
 * holds `owner: {pid, started_at}` of the process that queued it, in the
 * shape `test/fixtures/closure-owner.json` pins for both cores. No reader
 * acts on it yet: an older reader lists, shows and runs such a row as before.
 */

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { formatTaskEvent, mockGridFeed, ownProcess, ownStartedAt, Scheduler, TaskStore } from "../src/index.js";
import type { TaskEvent } from "../src/index.js";

interface Decision {
  case: string;
  platform?: string;
  owner: { pid: number; started_at: string } | null;
  process: { own?: boolean; own_started_at?: string; exists: boolean; same_user: boolean; ps_started_at: string | null } | null;
  outcome: "keep" | "fail";
}

interface Fixture {
  fact: { event: string; key: string; fields: string[]; started_at_pattern: string; example: { pid: number; started_at: string } };
  start_time_tolerance_ms: number;
  stored_start_time_platforms: string[];
  rules: string[];
  decisions: Decision[];
}

const FIXTURE = JSON.parse(readFileSync(new URL("./fixtures/closure-owner.json", import.meta.url), "utf8")) as Fixture;
const STARTED_AT = new RegExp(FIXTURE.fact.started_at_pattern);
const H = 3_600_000;

/**
 * The fixture's `rules`, in order, as a reader applies them: the reference
 * the readers' own tests check against the same table.
 */
function decide(d: Decision, platform: string): "keep" | "fail" {
  const tolerance = FIXTURE.start_time_tolerance_ms;
  const recorded = d.owner ? Date.parse(d.owner.started_at) : NaN;
  if (!d.owner || !d.process || !Number.isInteger(d.owner.pid) || d.owner.pid < 1 || !Number.isFinite(recorded)) return "keep";
  if (d.process.own) return recorded < Date.parse(d.process.own_started_at!) - tolerance ? "fail" : "keep";
  if (!d.process.exists) return "fail";
  if (d.process.ps_started_at === null) return "keep";
  if (Date.parse(d.process.ps_started_at) <= recorded + tolerance) return "keep";
  return FIXTURE.stored_start_time_platforms.includes(platform) ? "fail" : "keep";
}

/** This process's start time from `ps`, read as the readers read it (UTC, C locale); undefined when `ps` cannot, also within 10 s. */
function psStartedAt(pid: number): number | undefined {
  const out = spawnSync("env", ["TZ=UTC", "LC_ALL=C", "ps", "-o", "lstart=", "-p", String(pid)], { encoding: "utf8", timeout: 10_000 });
  const line = out.status === 0 ? out.stdout.trim().replace(/\s+/g, " ") : "";
  const at = line ? Date.parse(`${line} UTC`) : NaN;
  return Number.isFinite(at) ? at : undefined;
}

describe("the closure-owner fixture", () => {
  it("names each case a reader must decide, with a keep or a fail", () => {
    const cases = FIXTURE.decisions.map((d) => d.case);
    for (const c of ["fact_absent", "alive", "gone", "pid_reused", "start_time_unknown"]) expect(cases).toContain(c);
    for (const d of FIXTURE.decisions) {
      expect(["keep", "fail"]).toContain(d.outcome);
      if (d.owner) {
        expect(Object.keys(d.owner).sort()).toEqual(FIXTURE.fact.fields);
        expect(d.owner.started_at).toMatch(STARTED_AT);
      }
      // An absent fact or a start time nobody can read never fails a row (R2, R3).
      if (d.owner === null || (d.process?.exists && !d.process.own && d.process.ps_started_at === null)) expect(d.outcome).toBe("keep");
    }
  });

  it("each case's outcome follows from the rules, on its platform or on any", () => {
    for (const d of FIXTURE.decisions) {
      for (const platform of d.platform ? [d.platform] : ["darwin", "linux", "win32"]) {
        expect(decide(d, platform), `${d.case} on ${platform}`).toBe(d.outcome);
      }
    }
  });

  it("only a ps start time later than the record fails a live pid, and only where ps reads a stored one", () => {
    // A live owner never reads as started later on macOS, and a later read is
    // the only proof of a reused pid; on Linux the boot time ps adds the
    // process age to moves with the wall clock (R2 over R1).
    const later = FIXTURE.decisions.filter((d) => d.outcome === "fail" && d.process?.exists && !d.process.own);
    expect(later.map((d) => d.platform)).toEqual(later.map(() => "darwin"));
    expect(FIXTURE.decisions.find((d) => d.case === "started_later_clock_moves")?.outcome).toBe("keep");
  });

  it("pins the shape the Node writer produces", () => {
    expect(Object.keys(ownProcess()).sort()).toEqual(FIXTURE.fact.fields);
    expect(ownStartedAt(Date.parse("2026-12-23T10:00:00.999Z"))).toBe(FIXTURE.fact.example.started_at);
  });

  it("the Node start time does not follow a wall-clock step after the start (a sleep, NTP, a manual change)", () => {
    const before = ownStartedAt();
    const now = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      for (const step of [3 * H, -3 * H]) {
        vi.setSystemTime(now + step);
        expect(ownProcess()).toEqual({ pid: process.pid, started_at: before });
      }
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a closure row records its owner", () => {
  let dir: string;
  let dbPath: string;
  const open: Array<{ shutdown?: () => void; close?: () => void }> = [];

  function sched(): Scheduler {
    const s = new Scheduler({ dbPath, feed: mockGridFeed(), signing: false, rng: () => 0 });
    open.push(s);
    return s;
  }
  function events(taskId: string): TaskEvent[] {
    const st = new TaskStore({ dbPath });
    try {
      return st.listTaskEvents(taskId);
    } finally {
      st.close();
    }
  }
  function created(taskId: string): Record<string, unknown> {
    const e = events(taskId).find((x) => x.kind === FIXTURE.fact.event);
    expect(e).toBeDefined();
    return e!.details;
  }
  function expectOwnFact(details: Record<string, unknown>): void {
    const owner = details[FIXTURE.fact.key] as { pid: number; started_at: string };
    expect(Object.keys(owner).sort()).toEqual(FIXTURE.fact.fields);
    expect(owner.pid).toBe(process.pid);
    expect(owner.started_at).toMatch(STARTED_AT);
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-owner-"));
    dbPath = join(dir, "queue.db");
  });
  afterEach(() => {
    for (const o of open.splice(0)) {
      o.shutdown?.();
      o.close?.();
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it("enqueue writes the pid and a start time within the readers' tolerance of ps", (ctx) => {
    const rec = sched().enqueue(async () => "x", { deadline: new Date(Date.now() + 6 * H), region: "DE" });
    const details = created(rec.taskId);
    expectOwnFact(details);
    const fromPs = psStartedAt(process.pid);
    if (fromPs === undefined) ctx.skip();
    const owner = details.owner as { started_at: string };
    expect(Math.abs(Date.parse(owner.started_at) - fromPs!)).toBeLessThanOrEqual(FIXTURE.start_time_tolerance_ms);
  });

  it("defer writes the same fact", async () => {
    expect(await sched().defer(async () => 42, { deadline: new Date(Date.now() + 60_000) })).toBe(42);
    const st = new TaskStore({ dbPath });
    const [rec] = st.list();
    st.close();
    expectOwnFact(created(rec!.taskId));
  });

  it("a row with a body carries no owner fact", async () => {
    const rec = await sched().enqueueProviderCall(
      { type: "provider_call", provider: "anthropic", model: "claude-sonnet-4-6", prompt: "hi" },
      { deadline: new Date(Date.now() + 6 * H), region: "DE" },
    );
    expect(created(rec.taskId)).not.toHaveProperty(FIXTURE.fact.key);
  });

  it("an older reader lists, shows and runs a row with the fact as before", async () => {
    // The owning process runs it to the end.
    expect(await sched().defer(async () => "done", { deadline: new Date(Date.now() + 60_000) })).toBe("done");
    // The row reads as before: the fact lives in the event only.
    const st = new TaskStore({ dbPath });
    const rows = st.list();
    st.close();
    expect(rows.map((r) => [r.status, r.bodyJson ?? null])).toEqual([["completed", null]]);
    const evs = events(rows[0]!.taskId);
    expect(evs.map((x) => x.kind)).toEqual(["created", "dispatched", "completed"]);
    // The history line of `created` is the same with and without the fact.
    const e = evs[0]!;
    const { owner: _owner, ...without } = e.details;
    expect(formatTaskEvent(e)).toBe(formatTaskEvent({ ...e, details: without }));
  });
});
