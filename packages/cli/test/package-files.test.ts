/** The tarball carries the entry, the bundle, its third-party notices and every file the subpath exports reach. Needs `pnpm build` first. */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(cliRoot, "dist");

/** Files reachable from `entries` through relative imports (`.d.ts` files through their type imports). */
function closure(entries: string[]): Set<string> {
  const seen = new Set<string>();
  const stack = entries.map((e) => join(dist, e));
  while (stack.length > 0) {
    const file = stack.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    // The bundle's own imports are checked below.
    if (file === join(dist, "program.js")) continue;
    for (const m of readFileSync(file, "utf8").matchAll(/(?:from\s+|import\s*\(\s*|import\s+)["'](\.[^"']+)["']/g)) {
      const target = resolve(dirname(file), m[1]!);
      stack.push(file.endsWith(".d.ts") ? target.replace(/\.js$/, ".d.ts") : target);
    }
  }
  return new Set([...seen].map((f) => `dist/${relative(dist, f)}`));
}

describe("published files", () => {
  it("carry everything the entry, the bundle and the subpath exports reach", () => {
    if (!existsSync(join(dist, "program.js"))) throw new Error("build the CLI first");
    // pnpm packs the release (release.yml); its `files` matching differs from npm's.
    const out = mkdtempSync(join(tmpdir(), "tidegap-pack-"));
    let packed: Set<string>;
    try {
      const r = spawnSync("pnpm", ["pack", "--pack-destination", out], { cwd: cliRoot, encoding: "utf8" });
      expect(r.status, r.stderr).toBe(0);
      const tgz = join(out, readdirSync(out).find((f) => f.endsWith(".tgz"))!);
      const list = spawnSync("tar", ["-tzf", tgz], { encoding: "utf8" });
      packed = new Set(list.stdout.split("\n").filter(Boolean).map((f) => f.replace(/^package\//, "")));
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
    const pkg = JSON.parse(readFileSync(join(cliRoot, "package.json"), "utf8")) as { exports: Record<string, string | { types?: string; import?: string; default?: string }> };
    const entries = Object.values(pkg.exports)
      .flatMap((e) => (typeof e === "string" ? [] : [e.types, e.import ?? e.default]))
      .filter((p): p is string => typeof p === "string")
      .map((p) => p.replace(/^\.\/dist\//, ""));
    const needed = [...closure(entries), "dist/program.js"];
    expect(needed.filter((f) => !packed.has(f))).toEqual([]);
    expect([...packed].filter((f) => f.startsWith("ui/")).length).toBeGreaterThan(0);
    expect([...packed].filter((f) => f.endsWith(".map"))).toEqual([]);
    expect(packed.has("dist/THIRD-PARTY-NOTICES.txt")).toBe(true);
  });

  it("the bundle reads no tsc file of the program at run time", () => {
    // Its only relative import is the core's own providers file, by URL (see scripts/bundle.mjs).
    const bundle = readFileSync(join(dist, "program.js"), "utf8");
    expect(bundle.match(/(?:from|import)\s*\(?\s*["']\.\.?\/[^"']+["']/g) ?? []).toEqual([]);
  });
});
