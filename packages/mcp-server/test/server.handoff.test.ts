/**
 * `schedule_task` with the handoff parameters (`runner`, `cwd`,
 * `permission_profile`, `result_path`) through the REAL handler, the
 * refusal of a shell command, the `output_path` location rules, and
 * `check_queue_status` showing the work shape. The session is injected: a
 * capture file whose project folder is a real temp folder.
 */

import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { mockGridFeed, TaskStore, type ProviderCallSpec, type TaskRecord } from "@tidegap/core";
import { nodeSessionFs, readCapture } from "@tidegap/cli/session";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { OriginSources } from "../src/origin.js";
import { createEbbServer } from "../src/server.js";

type TextResult = { content: Array<{ type: string; text: string }>; isError?: boolean };

const TRANSCRIPTS = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "cli", "test", "fixtures", "transcripts");
const SESSION = "11111111-2222-4333-8444-555555555555";

let root: string;
let app: string;
let work: string;
let sessions: string;
let dbPath: string;
const cleanups: Array<() => void> = [];

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "tidegap-mcp-handoff-")));
  app = join(root, "app");
  work = join(root, "app", "worktree");
  sessions = join(root, "sessions");
  mkdirSync(work, { recursive: true });
  mkdirSync(sessions);
  dbPath = join(root, "queue.db");
  writeFileSync(
    join(sessions, "claude-200.json"),
    JSON.stringify({
      v: 1,
      pid: 200,
      session_id: SESSION,
      project_dir: app,
      written_at: "2026-10-31T18:00:00Z",
      hook: { session_id: SESSION, transcript_path: join(TRANSCRIPTS, "small.jsonl"), cwd: app, source: "startup" },
    }),
  );
});
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
  rmSync(root, { recursive: true, force: true });
});

/** The server inside the captured Claude Code session, or with `outside` in a host that is not one. */
async function connect(opts: { outside?: boolean; dbPath?: string; origin?: Partial<OriginSources> } = {}) {
  const built = createEbbServer({
    feed: mockGridFeed(),
    dbPath: "dbPath" in opts ? opts.dbPath : dbPath,
    // Absent unless a test writes it: no quota reset is configured then.
    quotaConfigPath: join(root, "quota.env"),
    origin: opts.outside
      ? { env: { claudeCode: false }, claudePid: () => undefined, readCapture: () => undefined, fallbackCwd: () => app }
      : {
          env: { claudeCode: true },
          claudePid: () => 200,
          readCapture: (pid) => readCapture(pid, sessions, () => undefined),
          fallbackCwd: () => app,
          ...opts.origin,
        },
    sessionFs: nodeSessionFs,
  });
  const client = new Client({ name: "handoff-test", version: "0.0.0" });
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([built.server.connect(serverTransport), client.connect(clientTransport)]);
  cleanups.push(() => {
    try {
      built.scheduler.shutdown();
    } catch {
      /* already closed */
    }
  });
  const call = async (name: string, args: Record<string, unknown>) => (await client.callTool({ name, arguments: args })) as TextResult;
  return { ...built, call };
}

const text = (r: TextResult) => r.content.map((c) => c.text).join("\n");
const deadline = () => new Date(Date.now() + 6 * 3_600_000).toISOString();

function rows(): Array<TaskRecord<unknown> & { spec: ProviderCallSpec }> {
  const store = new TaskStore({ dbPath });
  try {
    return store.list().map((r) => ({ ...r, spec: JSON.parse(r.bodyJson!) as ProviderCallSpec }));
  } finally {
    store.close();
  }
}

describe("schedule_task handoff parameters", () => {
  it("schedule_task with cwd, permission_profile read and result_path queues a claude-code task with handoff and tools", async () => {
    const { call } = await connect();
    const out = join(work, "review.md");
    const r = await call("schedule_task", {
      prompt: "review the diff",
      deadline: deadline(),
      cwd: work,
      permission_profile: "read",
      result_path: out,
    });
    expect(r.isError).toBeFalsy();
    const reply = text(r);
    expect(reply).toContain("provider: claude-code");
    expect(reply).toContain(`runs_in: a fresh session in ${work} (the task names another folder)`);
    expect(reply).toContain(`cwd: ${work}\n`);
    expect(reply).toContain("profile: read\n");
    expect(reply).toContain("tools: Read, Grep, Glob\n");
    expect(reply).toContain(`result_path: ${out}\n`);
    const [row] = rows();
    expect(row!.spec.provider).toBe("claude-code");
    expect(row!.spec.handoff).toEqual({ cwd: work, profile: "read", resultPath: out });
    expect(row!.spec.tools).toEqual(["Read", "Grep", "Glob"]);
    expect(row!.originSessionId).toBe(SESSION);
    expect(row!.spec.origin).toMatchObject({ agent: "claude-code", via: "hook" });
  });

  it("dry_run previews the handoff fields and queues nothing", async () => {
    const { call } = await connect();
    const r = await call("schedule_task", { prompt: "x", deadline: deadline(), cwd: work, dry_run: true });
    expect(r.isError).toBeFalsy();
    expect(text(r)).toContain("dry_run plan (nothing persisted)");
    expect(text(r)).toContain(`cwd: ${work}\n`);
    expect(text(r)).toContain("profile: read\n");
    const refused = await call("schedule_task", { prompt: "x", deadline: deadline(), result_path: join(homedir(), ".zshrc"), dry_run: true });
    expect(refused.isError).toBe(true);
    expect(rows()).toEqual([]);
  });

  it("schedule_task with runner claude-code queues like provider claude-code; runner and provider that differ are refused", async () => {
    const { call } = await connect();
    expect((await call("schedule_task", { prompt: "a", deadline: deadline(), runner: "claude-code" })).isError).toBeFalsy();
    expect((await call("schedule_task", { prompt: "b", deadline: deadline(), runner: "anthropic", provider: "anthropic" })).isError).toBeFalsy();
    const [a, b] = rows().sort((x, y) => x.enqueuedAt.localeCompare(y.enqueuedAt));
    expect(a!.spec.provider).toBe("claude-code");
    expect(b!.spec.provider).toBe("anthropic");
    const r = await call("schedule_task", { prompt: "c", deadline: deadline(), runner: "claude-code", provider: "anthropic" });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain('runner "claude-code" and provider "anthropic" differ');
    expect(rows()).toHaveLength(2);
  });

  it("covers AE7: schedule_task with runner command or provider command queues nothing and names tidegap queue add", async () => {
    const { call } = await connect();
    for (const args of [{ runner: "command" }, { provider: "command" }]) {
      const r = await call("schedule_task", { prompt: "echo hi", deadline: deadline(), ...args });
      expect(r.isError).toBe(true);
      expect(text(r)).toContain("tidegap queue add --runner command --cwd <dir> --by <when> '<cmd>'");
    }
    expect(rows()).toEqual([]);
  });

  it("schedule_task with permission_profile web and cwd is refused", async () => {
    const { call } = await connect();
    const r = await call("schedule_task", { prompt: "x", deadline: deadline(), cwd: work, permission_profile: "web" });
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(/profile web runs in a fresh temporary folder and cannot take a cwd/);
    const anthropic = await call("schedule_task", { prompt: "x", deadline: deadline(), provider: "anthropic", cwd: work });
    expect(anthropic.isError).toBe(true);
    expect(text(anthropic)).toMatch(/claude-code runner only/);
    const mismatch = await call("schedule_task", { prompt: "x", deadline: deadline(), permission_profile: "read", tools: ["WebSearch"] });
    expect(mismatch.isError).toBe(true);
    expect(rows()).toEqual([]);
  });

  it("covers AE8: schedule_task with result_path or output_path at ~/.zshrc, under ~/Library or inside ~/.tidegap is refused", async () => {
    const { call } = await connect();
    const home = homedir();
    mkdirSync(join(home, "Library", "LaunchAgents"), { recursive: true });
    mkdirSync(join(home, ".tidegap"), { recursive: true });
    for (const path of [join(home, ".zshrc"), join(home, "Library", "LaunchAgents", "x.plist"), join(home, ".tidegap", "queue.json")]) {
      for (const key of ["result_path", "output_path"]) {
        const r = await call("schedule_task", { prompt: "x", deadline: deadline(), [key]: path });
        expect(r.isError, `${key} ${path}`).toBe(true);
        expect(text(r), `${key} ${path}`).toContain(`allowed folders: ${app}`);
      }
    }
    expect(rows()).toEqual([]);
  });

  it("schedule_task with result_path or output_path in a folder outside every allowed folder is refused with the folders named", async () => {
    const { call } = await connect();
    // The test home sits under the temp folder, an allowed folder; the file system root is in none.
    for (const key of ["result_path", "output_path"]) {
      const path = "/tidegap-handoff-test-out.md";
      const r = await call("schedule_task", { prompt: "x", deadline: deadline(), [key]: path });
      expect(r.isError, key).toBe(true);
      expect(text(r), key).toMatch(new RegExp(`path ${path} must be inside one of these folders: ${app}(, |$)`));
    }
    expect(rows()).toEqual([]);
  });

  it("output_path inside the project folder still works and keeps its JSON", async () => {
    const { call } = await connect();
    const r = await call("schedule_task", { prompt: "x", deadline: deadline(), output_path: join(app, "digest.json") });
    expect(r.isError).toBeFalsy();
    expect(rows()[0]!.spec.outputPath).toBe(join(app, "digest.json"));
  });

  it("a job repeat refuses the handoff parameters by name", async () => {
    const { call } = await connect();
    const r = await call("schedule_task", { prompt: "nightly", repeat: "daily", cwd: work });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("cwd cannot be used with a job repeat");
  });

  it("a series repeat refuses result_path: each run would write the same new file", async () => {
    writeFileSync(join(root, "quota.env"), "TIDEGAP_QUOTA_RESET_CLAUDE=mon 10:00 UTC\n");
    const { call } = await connect();
    const r = await call("schedule_task", {
      prompt: "after each reset",
      deadline_kind: "quota_reset",
      repeat: "daily",
      result_path: join(app, "after-reset.md"),
    });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("a result path needs a one-off task");
    expect(rows()).toEqual([]);
  });

  it("check_queue_status task_id shows cwd, profile, tools and result_path", async () => {
    const { call } = await connect();
    const out = join(work, "answer.md");
    await call("schedule_task", { prompt: "x", deadline: deadline(), cwd: work, result_path: out });
    const [row] = rows();
    const r = await call("check_queue_status", { task_id: row!.taskId });
    const shown = text(r);
    expect(shown).toContain("runner: claude-code");
    expect(shown).toContain(`cwd: ${work}`);
    expect(shown).toContain("profile: read");
    expect(shown).toContain("tools: Read, Grep, Glob");
    expect(shown).toContain(`result_path: ${out}`);
    expect(shown).toContain("result_file: not written yet");
  });
});

describe("schedule_task wake_session", () => {
  const wakeMarker = () => join(homedir(), ".tidegap", "sessions", "wake", SESSION);
  // A wake needs the default ledger: the sandbox HOME's.
  beforeEach(() => {
    dbPath = join(homedir(), ".tidegap", "queue.db");
    mkdirSync(dirname(dbPath), { recursive: true });
  });
  afterEach(() => {
    rmSync(dirname(dbPath), { recursive: true, force: true });
  });

  it("wake_session from a checked session stores the wake, writes the wake marker, and check_queue_status names it", async () => {
    const { call } = await connect();
    const r = await call("schedule_task", { prompt: "run the tests", deadline: deadline(), wake_session: true });
    expect(r.isError).toBeFalsy();
    expect(text(r)).toContain("wake: on (wakes its idle session when it finishes)\n");
    expect(text(r)).not.toContain("wake_marker: not written");
    const [row] = rows();
    expect(row!.spec.handoff).toEqual({ wake: true });
    expect(row!.originSessionId).toBe(SESSION);
    expect(statSync(wakeMarker()).mode & 0o777).toBe(0o600);
    const shown = text(await call("check_queue_status", { task_id: row!.taskId }));
    expect(shown).toContain("wake: on (wakes its idle session when it finishes)");
    // With Tidegap's hooks in the session (the plugin's or delivery mode's) no line names the fix.
    expect(`${text(r)}${shown}`).not.toContain("tidegap delivery on");
    // wake_session false is the default: no wake, no line.
    await call("schedule_task", { prompt: "no wake", deadline: deadline(), wake_session: false });
    const plain = rows().find((x) => x.taskId !== row!.taskId)!;
    expect(plain.spec.handoff).toBeUndefined();
    expect(text(await call("check_queue_status", { task_id: plain.taskId }))).not.toContain("wake:");
  });

  it("wake_session without the plugin's hooks queues the task and writes the marker, but says not armed and names queue wait", async () => {
    const { call } = await connect({ origin: { env: { claudeCode: true, sessionId: SESSION }, readCapture: () => undefined } });
    const r = await call("schedule_task", { prompt: "run the tests", deadline: deadline(), wake_session: true });
    expect(r.isError).toBeFalsy();
    const [row] = rows();
    expect(text(r)).toContain(
      `wake: not armed in this session (Tidegap's hooks left no record of this Claude Code session); to get the result now, run tidegap queue wait ${row!.taskId} in the background; for notices and wakes in later sessions, run tidegap delivery on\n`,
    );
    expect(text(r)).not.toContain("wake: on");
    expect(row!.spec.handoff).toEqual({ wake: true });
    expect(existsSync(wakeMarker())).toBe(true);
    // check_queue_status says the same as the reply, not the stored rule.
    const shown = text(await call("check_queue_status", { task_id: row!.taskId }));
    expect(shown.split("\n").filter((l) => l.startsWith("wake:"))).toEqual([
      `wake: not armed in this session (Tidegap's hooks left no record of this Claude Code session); to get the result now, run tidegap queue wait ${row!.taskId} in the background; for notices and wakes in later sessions, run tidegap delivery on`,
    ]);
    // Another session cannot tell about this one: it shows the stored rule.
    const other = await connect({ origin: { env: { claudeCode: true, sessionId: "sess-other-0000" }, readCapture: () => undefined } });
    expect(text(await other.call("check_queue_status", { task_id: row!.taskId }))).toContain("wake: on (wakes its idle session when it finishes)");
  });

  it("wake_session when the server cannot tell (no claude process found, or its environment names another session) promises nothing", async () => {
    for (const origin of [
      { env: { claudeCode: true, sessionId: SESSION }, claudePid: () => undefined },
      { env: { claudeCode: true, sessionId: "sess-older-0000" } },
    ] as Partial<OriginSources>[]) {
      const { call } = await connect({ origin });
      const r = await call("schedule_task", { prompt: "run the tests", deadline: deadline(), wake_session: true });
      expect(r.isError, JSON.stringify(origin.env)).toBeFalsy();
      expect(text(r)).toMatch(/^wake: not confirmed in this session \(Tidegap could not confirm that its hooks ran in this Claude Code session\); to get the result now, run tidegap queue wait \S+ in the background; for notices and wakes in later sessions, run tidegap delivery on$/m);
      expect(text(r)).not.toContain("wake: on");
    }
  });

  it("wake_session without a session origin is refused, also with an unchecked origin_session_id; nothing is queued and no marker is written", async () => {
    // HOME is shared by the tests of this file.
    rmSync(dirname(wakeMarker()), { recursive: true, force: true });
    const { call } = await connect({ outside: true });
    for (const args of [{}, { origin_session_id: SESSION }]) {
      const r = await call("schedule_task", { prompt: "x", deadline: deadline(), wake_session: true, ...args });
      expect(r.isError, JSON.stringify(args)).toBe(true);
      expect(text(r)).toContain("a wake needs a task queued from a Claude Code session");
    }
    const dry = await call("schedule_task", { prompt: "x", deadline: deadline(), wake_session: true, dry_run: true });
    expect(dry.isError).toBe(true);
    expect(rows()).toEqual([]);
    expect(existsSync(wakeMarker())).toBe(false);
  });

  it("wake_session on another ledger, or in memory, is refused before the enqueue: nothing is queued and no marker is written", async () => {
    rmSync(dirname(wakeMarker()), { recursive: true, force: true });
    const other = join(root, "other.db");
    // undefined: the server could not create its data folder and keeps its tasks in memory.
    for (const at of [other, ":memory:", undefined]) {
      const { call } = await connect({ dbPath: at });
      for (const dry_run of [false, true]) {
        const r = await call("schedule_task", { prompt: "x", deadline: deadline(), wake_session: true, dry_run });
        expect(r.isError, `${at} ${dry_run}`).toBe(true);
        expect(text(r)).toContain("wake_session needs the default ledger (~/.tidegap/queue.db)");
        expect(text(r)).toContain(at === undefined ? "keeps its tasks in memory" : "unset TIDEGAP_DB_PATH");
      }
    }
    const store = new TaskStore({ dbPath: other });
    try {
      expect(store.list()).toEqual([]);
    } finally {
      store.close();
    }
    expect(existsSync(wakeMarker())).toBe(false);
    // The same server queues a task without the wake.
    const { call } = await connect({ dbPath: other });
    expect((await call("schedule_task", { prompt: "x", deadline: deadline() })).isError).toBeFalsy();
  });

  it("dispatch=false refuses wake_session by name", async () => {
    const { call } = await connect();
    const closure = await call("schedule_task", { prompt: "x", deadline: deadline(), wake_session: true, dispatch: false });
    expect(closure.isError).toBe(true);
    expect(text(closure)).toContain("wake_session need a persisted task");
    expect(rows()).toEqual([]);
  });
});
