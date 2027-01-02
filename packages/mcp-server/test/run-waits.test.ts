/** check_queue_status beside a live run: why a due task waits, a run that is stopping, and the schedule reply. */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { assessReadiness, mockGridFeed, noRunWaits, TaskStore, type TaskRecord } from "@tidegap/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createEbbServer, readinessReplyLine } from "../src/server.js";

const TICK = { id: "tick-a", pid: 4242 };
const at = (min: number) => new Date(Date.now() + min * 60_000).toISOString();

let dir: string;
let store: TaskStore;
let status: (args?: Record<string, unknown>) => Promise<string>;
let close: () => void;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "tidegap-mcp-waits-"));
  const dbPath = join(dir, "queue.db");
  store = new TaskStore({ dbPath });
  for (const [taskId, min] of [["run-1", -5], ["wait-1", -5], ["later-1", 120]] as const) {
    store.upsert({ taskId, status: "scheduled", enqueuedAt: at(-60), scheduledFor: at(min), deadline: at(600), region: "FR" } as TaskRecord<unknown>);
  }
  store.claimRun("run-1", { owner: TICK, now: Date.now(), describe: () => ({ long: false, event: { kind: "dispatched", actor: "tick", details: { tick: TICK } } }) });
  const built = createEbbServer({ feed: mockGridFeed(), dbPath });
  const client = new Client({ name: "waits-test", version: "0.0.0" });
  const [s, c] = InMemoryTransport.createLinkedPair();
  await Promise.all([built.server.connect(s), client.connect(c)]);
  status = async (args = {}) => ((await client.callTool({ name: "check_queue_status", arguments: args })) as { content: { text: string }[] }).content[0]!.text;
  close = () => built.scheduler.shutdown();
});
afterEach(() => {
  close();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const line = (text: string, id: string) => text.split("\n").find((l) => l.includes(id))!;

describe("check_queue_status beside a live run", () => {
  it("says what the due task waits for, in the summary and for the one task", async () => {
    const text = await status();
    expect(line(text, "wait-1")).toContain("| waits for a run slot: 1 of 1 in use");
    expect(line(text, "later-1")).not.toContain("waits");
    expect(line(text, "run-1")).not.toContain("waits");
    expect(await status({ task_id: "wait-1" })).toContain("\nwaits: for a run slot: 1 of 1 in use\n");
  });

  it("says stopping for a cancelled task whose run has not ended", async () => {
    store.upsert({ ...store.get("run-1")!, status: "cancelled", completedAt: at(0) });
    expect(line(await status(), "run-1")).toContain("| stopping");
    expect(await status({ task_id: "run-1" })).toContain("status: cancelled (stopping: its run has not ended yet)");
  });
});

describe("the closing line of a schedule reply", () => {
  const reply = (live: string[]) => {
    const now = new Date();
    const readiness = assessReadiness({ daemon: "loaded", lastTickAt: now, runners: null, pendingByProvider: {}, now, waits: { ...noRunWaits(), live } });
    return readinessReplyLine(readiness, { taskId: "t", status: "scheduled", enqueuedAt: at(0), scheduledFor: at(-1), region: "FR" } as TaskRecord<unknown>, now);
  };
  it("promises the next tick only while a run slot is free", () => {
    expect(reply([])).toBe("Runs on the next tick.");
    expect(reply(["run-1"])).toBe("Runs at a tick after a run slot is free (1 of 1 in use).");
  });
});
