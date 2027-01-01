/** The slot rules, the order of the free slots and the setting: pure. */

import { afterEach, describe, expect, it, vi } from "vitest";

import { isLongRun, maxRunsSetting, parseMaxRuns, planSlots, slotLimits, slotWait } from "../src/index.js";
import type { DueRun, ResolvedRunLimits, SlotRun } from "../src/index.js";

const MIN = 60_000;
const START = "2026-11-05T10:00:00.000Z";

let n = 0;
const run = (project?: string, long = false, extra: Partial<SlotRun> = {}): SlotRun => ({
  taskId: `live-${++n}`,
  long,
  ...(project !== undefined ? { project } : {}),
  ...extra,
});
const due = (taskId: string, extra: Partial<DueRun> = {}): DueRun => ({ taskId, long: false, scheduledFor: START, ...extra });

describe("slotLimits", () => {
  it.each([
    [1, 1, 1, 1],
    [2, 1, 1, 1],
    [3, 2, 2, 1],
    [6, 2, 4, 1],
    [12, 4, 8, 3],
    [16, 5, 11, 4],
  ])("%i slots: %i per project, %i long, %i long per project", (total, perProject, long, longPerProject) => {
    expect(slotLimits(total)).toEqual({ total, perProject, long, longPerProject });
  });
});

describe("planSlots", () => {
  it("covers AE2: a project at its share waits and another project starts", () => {
    const plan = planSlots(6, [run("/a"), run("/a")], [due("a3", { project: "/a" }), due("b1", { project: "/b" })]);
    expect(plan.start).toEqual(["b1"]);
    expect([...plan.waiting]).toEqual([["a3", { reason: "project", text: "waits for a run slot: this project uses 2 of 2" }]]);
  });

  it("covers AE3: with the long slots full a short run starts and a long one waits", () => {
    const live = ["/a", "/b", "/c", "/d"].map((p) => run(p, true));
    const plan = planSlots(6, live, [due("long", { project: "/e", long: true }), due("short", { project: "/e" })]);
    expect(plan.start).toEqual(["short"]);
    expect(plan.waiting.get("long")).toEqual({ reason: "long", text: "waits for a run slot: 4 of 4 long runs in use" });
  });

  it("counts the rows it starts, in all and per project", () => {
    const plan = planSlots(3, [], ["/a", "/a", "/a", "/b", "/c"].map((project, i) => due(`t${i}`, { project })));
    expect(plan.start).toEqual(["t0", "t1", "t3"]);
    expect(plan.waiting.get("t2")!.reason).toBe("project");
    expect(plan.waiting.get("t4")).toEqual({ reason: "total", text: "waits for a run slot: 3 of 3 in use" });
  });

  it("starts one run per job", () => {
    const plan = planSlots(6, [], [due("j1", { jobId: "job" }), due("j2", { jobId: "job" })]);
    expect(plan.start).toEqual(["j1"]);
    expect(plan.waiting.get("j2")).toEqual({ reason: "earlier_run", text: "waits for the earlier run of this job to stop" });
  });

  it("orders by planned start, then deadline (none last), then id", () => {
    const rows = [
      due("none"),
      due("late", { deadline: "2026-11-06T10:00:00.000Z" }),
      due("b", { deadline: "2026-11-05T12:00:00.000Z" }),
      due("a", { deadline: "2026-11-05T12:00:00.000Z" }),
      due("first", { scheduledFor: "2026-11-05T09:00:00.000Z" }),
    ].map((r) => ({ ...r, project: `/${r.taskId}` }));
    expect(planSlots(16, [], rows).start).toEqual(["first", "a", "b", "late", "none"]);
  });
});

describe("slotWait", () => {
  const limits = slotLimits(6);

  it("counts the runs without a project as one pool", () => {
    expect(slotWait(limits, [run(), run()], run())).toEqual({ reason: "project", text: "waits for a run slot: runs without a project use 2 of 2" });
    expect(slotWait(limits, [run(), run()], run("/a"))).toBeUndefined();
  });

  it("limits the long runs of one project", () => {
    expect(slotWait(limits, [run("/a", true)], run("/a", true))).toEqual({
      reason: "long",
      text: "waits for a run slot: this project uses 1 of 1 for long runs",
    });
    expect(slotWait(limits, [run("/a", true)], run("/a"))).toBeUndefined();
  });

  it("names the earlier run of the task before a full slot", () => {
    const live = Array.from({ length: 6 }, (_, i) => run(`/${i}`));
    expect(slotWait(limits, live, { ...run("/z"), taskId: live[0]!.taskId })).toEqual({
      reason: "earlier_run",
      text: "waits for the earlier run of this task to stop",
    });
  });
});

describe("isLongRun", () => {
  const limits = (command: number | "none" | undefined, llm: number | "none" | undefined): ResolvedRunLimits => ({
    ...(command !== undefined ? { command_timeout: { value: command, source: "task" } } : {}),
    ...(llm !== undefined ? { llm_timeout: { value: llm, source: "task" } } : {}),
  });

  it("is over 1 hour in all, or `none`", () => {
    expect(isLongRun("command", limits(60 * MIN, undefined))).toBe(false);
    expect(isLongRun("command", limits(61 * MIN, undefined))).toBe(true);
    expect(isLongRun("command", limits("none", undefined))).toBe(true);
    expect(isLongRun("claude-code", limits(undefined, "none"))).toBe(true);
  });

  it("adds the summary of a command, and counts a model call once per possible send", () => {
    expect(isLongRun("command", limits(30 * MIN, 30 * MIN))).toBe(false);
    expect(isLongRun("command", limits(31 * MIN, 30 * MIN))).toBe(true);
    expect(isLongRun("claude-code", limits(undefined, 60 * MIN))).toBe(false);
    expect(isLongRun("anthropic", limits(undefined, 15 * MIN))).toBe(false);
    expect(isLongRun("anthropic", limits(undefined, 16 * MIN))).toBe(true);
  });
});

describe("the TIDEGAP_MAX_RUNS setting", () => {
  afterEach(() => vi.restoreAllMocks());

  it("is 1 to 16, 6 when unset or empty", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(maxRunsSetting({})).toBe(6);
    expect(maxRunsSetting({ TIDEGAP_MAX_RUNS: "" })).toBe(6);
    expect(maxRunsSetting({ TIDEGAP_MAX_RUNS: "1" })).toBe(1);
    expect(maxRunsSetting({ TIDEGAP_MAX_RUNS: " 16 " })).toBe(16);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each(["0", "17", "abc"])("gives the default for %s, with one warning", (value) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(() => parseMaxRuns(value)).toThrow("must be a whole number from 1 to 16");
    expect(maxRunsSetting({ TIDEGAP_MAX_RUNS: value })).toBe(6);
    expect(maxRunsSetting({ TIDEGAP_MAX_RUNS: value })).toBe(6);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toContain("TIDEGAP_MAX_RUNS ignored");
  });
});
