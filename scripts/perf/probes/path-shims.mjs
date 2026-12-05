// PATH shims that count the programs a workload starts, for any binary.
//
// `createShims` writes one small sh script per program name found in
// `dirs` (the first one wins, as PATH lookup does). Each script appends
// "<name> <args>" and a record separator (0x1e) to $TIDEGAP_PERF_SHIM_LOG,
// then execs the real program with the same arguments, stdin and stdout.
// A workload run with PATH=<shim dir> therefore logs every program it
// starts by name. A program started by an absolute path is not seen, and
// neither is a shell builtin.

import { accessSync, constants, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const SEP = "\u001e";
const SAFE_NAME = /^[A-Za-z0-9._+-]+$/;

function executable(path) {
  try {
    const st = statSync(path);
    if (!st.isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Writes the shims into `dir` for every executable in `dirs`; returns the number written. */
export function createShims(dir, dirs) {
  mkdirSync(dir, { recursive: true });
  const seen = new Set();
  for (const d of dirs) {
    if (!existsSync(d)) continue;
    let names;
    try {
      names = readdirSync(d);
    } catch {
      continue;
    }
    for (const name of names.sort()) {
      if (seen.has(name) || !SAFE_NAME.test(name)) continue;
      const real = join(d, name);
      if (!executable(real)) continue;
      seen.add(name);
      const script = `#!/bin/sh\nprintf '%s${"\\036"}' "${name} $*" >> "$TIDEGAP_PERF_SHIM_LOG"\nexec '${real.replace(/'/g, "'\\''")}' "$@"\n`;
      writeFileSync(join(dir, name), script, { mode: 0o755 });
    }
  }
  return seen.size;
}

/** The calls in a shim log: `[{ name, args }]`, `args` as one string. */
export function readShimLog(path) {
  if (!existsSync(path)) return [];
  return parseShimLog(readFileSync(path, "utf8"));
}

export function parseShimLog(text) {
  return text
    .split(SEP)
    .filter((r) => r.length > 0)
    .map((r) => {
      const i = r.indexOf(" ");
      return i < 0 ? { name: r, args: "" } : { name: r.slice(0, i), args: r.slice(i + 1) };
    });
}

/** Program counts of a shim log: total, per name, node starts, and `ps` calls that name more than one pid. */
export function programMetrics(calls) {
  const byName = {};
  for (const c of calls) byName[c.name] = (byName[c.name] ?? 0) + 1;
  const psMultiPid = calls.filter((c) => c.name === "ps" && (c.args.match(/(^|\s)-p(\s|$)/g) ?? []).length > 1).length;
  return { programs: calls.length, nodeStarts: byName.node ?? 0, psMultiPid, byName };
}
