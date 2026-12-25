/**
 * Fakes for the release archive tests (`update-app`, `update-extension`):
 * a stored zip with only the entry names the central directory needs, a
 * fetch that answers from a table and records each request, and a temp
 * world under the run's temp root. Nothing here reaches the network or runs
 * a program.
 */

import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { AssetFetch } from "../src/update/archive.js";
import type { UpdateHost } from "../src/update/host.js";

/** A zip whose entries are empty and stored: enough for its central directory to list `names`. */
export function storedZip(names: string[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const name of names) {
    const n = Buffer.from(name, "utf8");
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(n.length, 26);
    locals.push(local, n);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(n.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, n);
    offset += 30 + n.length;
  }
  const dir = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(names.length, 8);
  end.writeUInt16LE(names.length, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, dir, end]);
}

export const sha256 = (b: Buffer): string => createHash("sha256").update(b).digest("hex");

export interface Reply {
  status: number;
  body?: Buffer;
  headers?: Record<string, string>;
}

/** A fetch that answers each URL from `table` (404 for any other) and records every request. */
export function fakeFetch(table: Record<string, Reply>): { fetch: AssetFetch; urls: string[]; inits: unknown[] } {
  const urls: string[] = [];
  const inits: unknown[] = [];
  const fetch: AssetFetch = async (url, init) => {
    urls.push(url);
    inits.push(init);
    const r = table[url] ?? { status: 404 };
    const headers = Object.fromEntries(Object.entries(r.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    const body = r.body ?? Buffer.alloc(0);
    return {
      status: r.status,
      headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          if (body.length) controller.enqueue(new Uint8Array(body));
          controller.close();
        },
      }),
    };
  };
  return { fetch, urls, inits };
}

/** A temp root, a home in it, and the CLI manifest that records `assets` (name → bytes). */
export function tempWorld(prefix: string, assets: Record<string, Buffer>): { root: string; home: string; tidegapHome: string; manifest: string } {
  const root = mkdtempSync(join(process.env.TIDEGAP_TEST_TMP_ROOT || tmpdir(), prefix));
  const home = join(root, "home");
  const tidegapHome = join(home, ".tidegap");
  mkdirSync(tidegapHome, { recursive: true });
  const manifest = join(root, "package.json");
  writeFileSync(manifest, JSON.stringify({ name: "@tidegap/cli", tidegap: { assets: Object.fromEntries(Object.entries(assets).map(([k, b]) => [k, { sha256: sha256(b) }])) } }));
  return { root, home, tidegapHome, manifest };
}

/** An update host with no task, no tick and the given process table. */
export function quietHost(tidegapHome: string, procs: Map<number, { startedAt: string; args: string }>): UpdateHost {
  return {
    taskRunning: () => false,
    tickRunning: () => false,
    tickLockStaleMs: 60_000,
    defaultDbPath: () => join(tidegapHome, "tasks.db"),
    reloadPendingFile: join(tidegapHome, "reload-pending"),
    dispatcher: () => undefined,
    startedAt: (pid) => procs.get(pid)?.startedAt,
    args: (pid) => procs.get(pid)?.args,
  };
}

/** `kill` over the same table: signal 0 answers, any other signal is recorded and refused. */
export function probeKill(procs: Map<number, unknown>, signals: [number, string][]): (pid: number, signal: NodeJS.Signals | 0) => void {
  return (pid, signal) => {
    if (signal !== 0) {
      signals.push([pid, String(signal)]);
      throw Object.assign(new Error("no signal in a test"), { code: "EPERM" });
    }
    if (!procs.has(pid)) throw Object.assign(new Error("no such process"), { code: "ESRCH" });
  };
}
