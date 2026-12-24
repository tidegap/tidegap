/**
 * The location rules of a task's result file (`output_path`), as shared
 * cases the Python package reads too (`fixtures/output-path-rules.json`,
 * `packages/core-py/tests/test_output_path_parity.py`): the rule's sentence,
 * and what a tick does with a due row whose body carries the path. Real
 * links and files in a temp folder; nothing is written outside it.
 */

import { createRequire } from "node:module";
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { mockGridFeed, outputPathError, Scheduler } from "../src/index.js";
import type { ProviderAdapter } from "../src/index.js";

interface SetupStep {
  dir?: string;
  file?: string;
  text?: string;
  symlink?: string;
  hardlink?: string;
  to?: string;
}

interface Case {
  name: string;
  setup?: SetupStep[];
  path?: string;
  value?: unknown;
  name_chars?: number;
  check: string | null;
  write: "written" | "refused" | "skipped";
  skip?: string;
  needs?: "case-insensitive";
}

const CASES = (JSON.parse(readFileSync(new URL("./fixtures/output-path-rules.json", import.meta.url), "utf8")) as { cases: Case[] }).cases;

/** True when the temp folder's disk ignores letter case (macOS). */
const CASE_INSENSITIVE = existsSync(realpathSync(tmpdir()).toUpperCase());

/** A case the disk cannot run. Skipped at run time, so `vitest list` counts it on every platform. */
function unmet(c: Case): boolean {
  return c.needs === "case-insensitive" && !CASE_INSENSITIVE;
}

interface RawDb {
  prepare(sql: string): { get(...a: unknown[]): Record<string, unknown> | undefined; run(...a: unknown[]): unknown };
  close(): void;
}

function openRawDb(path: string): RawDb {
  const req = createRequire(import.meta.url);
  try {
    const { DatabaseSync } = req("node:sqlite") as { DatabaseSync: new (p: string) => RawDb };
    return new DatabaseSync(path);
  } catch {
    const Database = req("better-sqlite3") as new (p: string) => RawDb;
    return new Database(path);
  }
}

const adapter: ProviderAdapter = {
  provider: "anthropic",
  ready: true,
  async dispatch(model) {
    return { text: "the answer", model, provider: "anthropic", raw: null };
  },
};

/** Make the case's files under `tmp` and return its path value. */
function make(tmp: string, c: Case): unknown {
  mkdirSync(join(tmp, "root"));
  mkdirSync(join(tmp, "home"));
  for (const step of c.setup ?? []) {
    if (step.dir) mkdirSync(join(tmp, step.dir));
    else if (step.file) writeFileSync(join(tmp, step.file), step.text ?? "");
    else if (step.symlink) symlinkSync(join(tmp, step.to!), join(tmp, step.symlink));
    else linkSync(join(tmp, step.to!), join(tmp, step.hardlink!));
  }
  if ("value" in c) return c.value;
  return c.path!.replaceAll("<tmp>", tmp) + "a".repeat(c.name_chars ?? 0);
}

function snapshot(dir: string, out: Map<string, string> = new Map()): Map<string, string> {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = lstatSync(p);
    if (st.isSymbolicLink()) out.set(p, `link:${readlinkSync(p)}`);
    else if (st.isDirectory()) {
      out.set(p, "dir");
      snapshot(p, out);
    } else out.set(p, `file:${readFileSync(p, "utf8")}`);
  }
  return out;
}

describe.skipIf(process.platform === "win32")("output_path rules shared with the Python package", () => {
  let dir: string;
  let tmp: string;
  let home: string | undefined;
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "tidegap-output-path-rules-")));
    tmp = join(dir, "t");
    mkdirSync(tmp);
    home = process.env.HOME;
  });
  afterEach(() => {
    process.env.HOME = home;
    rmSync(dir, { recursive: true, force: true });
  });

  for (const c of CASES) {
    it.skipIf(c.skip !== undefined)(`the rule: ${c.name}`, (ctx) => {
      if (unmet(c)) ctx.skip();
      const path = make(tmp, c);
      const got = outputPathError(path, { home: join(tmp, "home"), tmpDirs: [join(tmp, "root")] });
      expect(got).toBe(c.check === null ? undefined : c.check.replaceAll("<tmp>", tmp));
    });

    it.skipIf(c.skip !== undefined)(`the tick: ${c.name}`, async (ctx) => {
      if (unmet(c)) ctx.skip();
      process.env.HOME = join(tmp, "home");
      const path = make(tmp, c);
      const db = join(dir, "queue.db");
      const s = new Scheduler({ dbPath: db, feed: mockGridFeed(), signing: false, rng: () => 0, defaultRegion: "DE" });
      try {
        const rec = await s.enqueueProviderCall(
          { type: "provider_call", provider: "anthropic", model: "m", prompt: "hi" },
          { deadline: new Date(Date.now() + 3_600_000) },
        );
        s.runNow(rec.taskId);
        // A body another program wrote reaches only the write.
        const raw = openRawDb(db);
        const row = raw.prepare("SELECT body_json FROM tasks WHERE task_id = ?").get(rec.taskId)!;
        const body = { ...(JSON.parse(row.body_json as string) as object), output_path: path };
        raw.prepare("UPDATE tasks SET body_json = ? WHERE task_id = ?").run(JSON.stringify(body), rec.taskId);
        raw.close();
        const before = snapshot(tmp);
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        await s.tick({ anthropic: adapter });
        const warned = warn.mock.calls.map((a) => a.join(" ")).filter((m) => m.includes("failed to write output_path="));
        warn.mockRestore();
        expect(s.ledger()!.get(rec.taskId)!.status).toBe("completed");
        const after = snapshot(tmp);
        if (c.write === "written") {
          const p = path as string;
          const target = join(realpathSync.native(dirname(p)), basename(p));
          expect(JSON.parse(readFileSync(target, "utf8")).taskId).toBe(rec.taskId);
          before.delete(target);
          after.delete(target);
          expect(warned).toEqual([]);
        } else {
          expect(warned.length).toBe(c.write === "refused" ? 1 : 0);
          if (typeof path === "string" && c.setup === undefined) expect(existsSync(path)).toBe(false);
        }
        expect(after).toEqual(before);
      } finally {
        s.shutdown();
      }
    });
  }
});
