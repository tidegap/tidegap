/**
 * The task pane view degrades by section (redesign U18): a section whose
 * builder throws (a stored value the code cannot read) answers its title
 * and one ready sentence, and the rest of the pane still answers 200. Each
 * builder is made to throw in turn through the function it reads with.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assessReadiness, mockGridFeed, TaskStore, type CarbonReceipt, type TaskRecord } from "@tidegap/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const boom = vi.hoisted(() => ({ name: "" }));

/** Wraps `names` of a module so each throws while `boom.name` names it. */
function throwing<T extends Record<string, unknown>>(mod: T, names: string[]): T {
  const out: Record<string, unknown> = { ...mod };
  for (const name of names) {
    const fn = mod[name] as (...a: unknown[]) => unknown;
    out[name] = (...a: unknown[]) => {
      if (boom.name === name) throw new Error(`cannot read (${name})`);
      return fn(...a);
    };
  }
  return out as T;
}

vi.mock("@tidegap/core", async (load) =>
  throwing(await load<Record<string, unknown>>(), ["taskSummaryText", "taskResultText", "taskPrompt", "taskHistory", "taskAttachments", "resumeCommand", "runLimitsText"]),
);
vi.mock("../src/ui/views/failures.js", async (load) => throwing(await load<Record<string, unknown>>(), ["classifyFailure"]));
vi.mock("../src/ui/views/words.js", async (load) => throwing(await load<Record<string, unknown>>(), ["gramsText"]));

const { handleApi } = await import("../src/ui/api.js");
const { UNREADABLE } = await import("../src/ui/views/task.js");

const MIN = 60_000;
const HOUR = 60 * MIN;
const T0 = Date.parse("2026-12-05T11:40:00+01:00");
const iso = (ms: number) => new Date(ms).toISOString();

function row(id: string, extra: Partial<TaskRecord<unknown>> = {}): TaskRecord<unknown> {
  return {
    taskId: id,
    status: "completed",
    enqueuedAt: iso(T0 - 3 * HOUR),
    completedAt: iso(T0 - HOUR),
    region: "FR",
    title: `Task ${id}`,
    originCwd: "/work/site",
    originSessionId: "11111111-2222-4333-8444-555555555555",
    bodyJson: JSON.stringify({ type: "provider_call", provider: "anthropic", model: "claude-sonnet-4-6", prompt: "Summarize my notes", origin: { agent: "claude-code" } }),
    result: { text: "the answer", attachments: [{ name: "chart.png", type: "image/png", bytes: 3, file: "1.png" }] },
    receipt: { taskId: id, ranAt: iso(T0 - HOUR), region: "FR", estimatedCarbonGCo2: 0.2, actualCarbonGCo2: 0.2, intensityGCo2PerKwh: 40 } as CarbonReceipt,
    ...extra,
  };
}

describe("GET /api/view/task/<id>: a section that cannot be read", () => {
  let dir: string;
  let store: TaskStore;
  let ctx: Parameters<typeof handleApi>[0];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-view-task-sections-"));
    const dbPath = join(dir, "queue.db");
    store = new TaskStore({ dbPath });
    ctx = {
      store,
      dbPath,
      feed: mockGridFeed(() => new Date(T0)),
      defaultRegion: "FR",
      quota: () => ({}),
      daemonStatus: () => "unknown",
      now: () => new Date(T0),
      readiness: async () => assessReadiness({ daemon: "loaded", lastTickAt: iso(T0 - MIN), runners: null, pendingByProvider: {}, now: new Date(T0) }),
      caller: "page",
    };
    store.upsert(row("done"));
    store.upsert(row("fail", { status: "failed", error: "429 Too Many Requests", result: undefined, receipt: undefined }));
    store.upsert(row("wait", { status: "scheduled", completedAt: undefined, scheduledFor: iso(T0 + HOUR), deadline: iso(T0 + 5 * HOUR), result: undefined, receipt: undefined }));
    mkdirSync(join(dir, "attachments", "done"), { recursive: true });
    writeFileSync(join(dir, "attachments", "done", "1.png"), "png");
  });
  afterEach(() => {
    boom.name = "";
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const view = async (id: string) => {
    const res = await handleApi(ctx, "GET", `/api/view/task/${id}`, new URLSearchParams("tz=Europe/Paris"));
    expect(res.status).toBe(200);
    return res.body as { sections: { id: string; title: string | null; text?: string }[]; acts: unknown[]; head: { title: string } };
  };

  it("without a failing builder, no section is unreadable", async () => {
    for (const id of ["done", "fail", "wait"]) expect((await view(id)).sections.map((s) => s.id)).not.toContain("unreadable");
  });

  it.each([
    ["classifyFailure", "fail", null, "failure"],
    ["taskResultText", "done", "Result", "result"],
    ["taskPrompt", "wait", "Prompt", "prompt"],
    ["taskHistory", "done", "Conversation", "conversation"],
    ["taskAttachments", "done", "Attachments", "attachments"],
    ["gramsText", "done", "Carbon receipt", "receipt"],
    ["resumeCommand", "done", "From", "from"],
    ["runLimitsText", "done", "Details", "details"],
  ])("%s throws: the %s pane answers, with its own sentence in place of the section", async (name, id, title, section) => {
    const before = (await view(id)).sections.map((s) => s.id);
    expect(before).toContain(section);
    boom.name = name;
    const b = await view(id);
    const ids = b.sections.map((s) => s.id);
    expect(ids).not.toContain(section);
    expect(b.sections[before.indexOf(section)]).toEqual({ id: "unreadable", title, text: UNREADABLE });
    // Every other section is still there, in its place.
    expect(ids.filter((s) => s !== "unreadable")).toEqual(before.filter((s) => s !== section));
    expect(b.head.title).toBe(`Task ${id}`);
  });
});
