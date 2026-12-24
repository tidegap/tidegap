/**
 * Title source (R1, KTD1, KTD3): every TS task writer stores whether its
 * title was typed or derived, once, at insert, beside a title that is the
 * same text as before. `test/fixtures/title-source.json` holds the cases;
 * the Python core runs the ones marked `py`.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { listFinishedPage, listUnreadFailures, mockGridFeed, Scheduler, TaskStore } from "../src/index.js";
import type { DeferOptions, ProviderAdapter, TaskRecord } from "../src/index.js";

interface WriteCase {
  case: string;
  path: "provider_call" | "command" | "closure" | "reply" | "series";
  title?: string;
  input?: string;
  parent?: { title?: string; input: string; stored_source?: null };
  expect: { title: string | null; title_source: string | null };
  twins: string[];
}
interface ReadCase {
  stored: string | null;
  record: string | null;
  reader: "typed" | "derived";
}

const FIXTURE = JSON.parse(readFileSync(new URL("./fixtures/title-source.json", import.meta.url), "utf8")) as {
  writes: WriteCase[];
  reads: ReadCase[];
};

const H = 3_600_000;

function adapter(): ProviderAdapter {
  return {
    provider: "anthropic",
    ready: true,
    async dispatch(model, prompt) {
      return { text: `reply to ${prompt}`, model, provider: "anthropic", raw: null };
    },
  };
}

function spec(prompt: string) {
  return { type: "provider_call" as const, provider: "anthropic" as const, model: "claude-sonnet-4-6", prompt };
}

describe("title source", () => {
  let dir: string;
  let dbPath: string;
  let work: string;
  const open: Array<{ shutdown?: () => void; close?: () => void }> = [];

  function sched(): Scheduler {
    const s = new Scheduler({ dbPath, feed: mockGridFeed(), signing: false, rng: () => 0 });
    open.push(s);
    return s;
  }
  function store(): TaskStore {
    const st = new TaskStore({ dbPath });
    open.push(st);
    return st;
  }
  /** The stored columns, as SQL reads them. */
  function stored(taskId: string): { title: string | null; title_source: string | null } {
    return TaskStore.handleOf(store())
      .prepare(`SELECT title, title_source FROM tasks WHERE task_id = ?`)
      .get(taskId) as { title: string | null; title_source: string | null };
  }
  const opts = (title: string | undefined, extra: DeferOptions = {}): DeferOptions => ({
    deadline: new Date(Date.now() + 6 * H),
    region: "DE",
    ...(title !== undefined ? { title } : {}),
    ...extra,
  });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-title-source-"));
    dbPath = join(dir, "queue.db");
    work = join(dir, "work");
    mkdirSync(work);
  });
  afterEach(() => {
    for (const o of open.splice(0)) {
      o.shutdown?.();
      o.close?.();
    }
    rmSync(dir, { recursive: true, force: true });
  });

  /** Write one fixture case; returns the id of the row the case is about. */
  async function write(c: WriteCase): Promise<string> {
    const s = sched();
    switch (c.path) {
      case "provider_call":
        return (await s.enqueueProviderCall(spec(c.input!), opts(c.title))).taskId;
      case "command":
        return (await s.enqueueCommandTask({ run: c.input!, cwd: work }, opts(c.title))).taskId;
      case "closure": {
        const rec = s.enqueue(async () => "done", opts(c.title));
        return rec.taskId;
      }
      case "reply": {
        const parent = await s.enqueueProviderCall(spec(c.parent!.input), opts(c.parent!.title));
        s.runNow(parent.taskId);
        await s.tick({ anthropic: adapter() });
        if (c.parent!.stored_source === null) {
          TaskStore.handleOf(store()).prepare(`UPDATE tasks SET title_source = NULL WHERE task_id = ?`).run(parent.taskId);
        }
        const child = await sched().replyToTask(parent.taskId, c.input!, c.title !== undefined ? { title: c.title } : {});
        return child.taskId;
      }
      case "series": {
        const occ = await s.enqueueProviderCall(spec(c.input!), opts(c.title, { repeat: "weekly" }));
        s.runNow(occ.taskId);
        await s.tick({ anthropic: adapter() });
        return `${occ.taskId}~2`;
      }
    }
  }

  describe("writes", () => {
    for (const c of FIXTURE.writes.filter((w) => w.twins.includes("ts"))) {
      it(c.case, async () => {
        const taskId = await write(c);
        // The title is the text main stores (R4); the source sits beside it.
        expect(stored(taskId)).toEqual(c.expect);
        expect(store().get(taskId)?.titleSource ?? null).toBe(c.expect.title_source);
      });
    }
  });

  describe("reads", () => {
    for (const c of FIXTURE.reads) {
      it(`a stored ${JSON.stringify(c.stored)} reads as ${JSON.stringify(c.record)}`, () => {
        const st = store();
        st.upsert({ taskId: "t", status: "queued", enqueuedAt: "2026-12-01T00:00:00.000Z", region: "DE", title: "x" });
        TaskStore.handleOf(st).prepare(`UPDATE tasks SET title_source = ? WHERE task_id = 't'`).run(c.stored);
        const source = st.get("t")?.titleSource ?? null;
        expect(source).toBe(c.record);
        // A reader that must not show prompt text fails closed.
        expect(source === "typed" ? "typed" : "derived").toBe(c.reader);
      });
    }
  });

  it("a status upsert, a transition and a stale record never change the stored source", async () => {
    const s = sched();
    const rec = await s.enqueueProviderCall(spec("Summarize my inbox"), opts("Mail triage"));
    const st = store();
    const row = st.get(rec.taskId)!;
    st.upsert({ ...row, status: "scheduled", titleSource: "derived" });
    st.upsert({ ...row, status: "scheduled", titleSource: undefined });
    expect(st.transitionIf({ ...row, status: "cancelled", titleSource: "derived" } as TaskRecord<unknown>, ["scheduled"])).toBe(true);
    expect(stored(rec.taskId)).toEqual({ title: "Mail triage", title_source: "typed" });
  });

  it("the unread-failures read and the Journal read return the source", async () => {
    const st = store();
    const base = { enqueuedAt: "2026-12-01T00:00:00.000Z", completedAt: "2026-12-01T01:00:00.000Z", region: "DE" };
    st.upsert({ ...base, taskId: "typed", status: "failed", title: "Mail triage", titleSource: "typed", error: "x" });
    st.upsert({ ...base, taskId: "derived", status: "failed", title: "Summarize", titleSource: "derived", error: "x" });
    st.upsert({ ...base, taskId: "older", status: "failed", title: "Old", error: "x" });
    const sources = (rows: TaskRecord<unknown>[]) => Object.fromEntries(rows.map((r) => [r.taskId, r.titleSource ?? null]));
    const expected = { typed: "typed", derived: "derived", older: null };
    expect(sources(listUnreadFailures(st))).toEqual(expected);
    expect(sources(listFinishedPage(st, {}, { limit: 10 }))).toEqual(expected);
  });
});
