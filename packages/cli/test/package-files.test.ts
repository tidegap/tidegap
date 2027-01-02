/** The tarball carries the entry, the bundles (the program and the resident entries), their third-party notices and every file the subpath exports reach. Needs `pnpm build` first. */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { DELIVERY_SCRIPTS } from "../src/delivery/scripts.js";

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(cliRoot, "dist");
/** The files `scripts/bundle.mjs` writes: the program and the entries of the resident processes. */
const BUNDLES = ["dist/program.js", "dist/entries/channels-serve.js", "dist/entries/ui-server.js", "dist/entries/update.js", "dist/entries/watchdog.js"];

/** The build stamp on a bundle's first line, or undefined. */
const stampOf = (text: string) => /^\/\/ @tidegap\/cli build ([0-9a-f]{16})\n/.exec(text)?.[1];

/** Files reachable from `entries` through relative imports (`.d.ts` files through their type imports). */
function closure(entries: string[]): Set<string> {
  const seen = new Set<string>();
  const stack = entries.map((e) => join(dist, e));
  while (stack.length > 0) {
    const file = stack.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    // The bundles' own imports are checked below.
    if (BUNDLES.some((b) => file === join(cliRoot, b))) continue;
    for (const m of readFileSync(file, "utf8").matchAll(/(?:from\s+|import\s*\(\s*|import\s+)["'](\.[^"']+)["']/g)) {
      const target = resolve(dirname(file), m[1]!);
      stack.push(file.endsWith(".d.ts") ? target.replace(/\.js$/, ".d.ts") : target);
    }
  }
  return new Set([...seen].map((f) => `dist/${relative(dist, f)}`));
}

describe("published files", () => {
  // The 60 s limit is a safety net, not a measure: `pnpm pack` takes about 1.5 s alone and up to 9 s on a loaded machine.
  it("carry everything the entry, the bundles and the subpath exports reach", () => {
    for (const b of BUNDLES) if (!existsSync(join(cliRoot, b))) throw new Error(`build the CLI first: ${b} is missing`);
    // pnpm packs the release (release.yml); its `files` matching differs from npm's.
    const out = mkdtempSync(join(tmpdir(), "tidegap-pack-"));
    let packed: Set<string>;
    let packedStamps: (string | undefined)[];
    let packedScripts: string[];
    try {
      const r = spawnSync("pnpm", ["pack", "--pack-destination", out], { cwd: cliRoot, encoding: "utf8" });
      expect(r.status, r.stderr).toBe(0);
      const tgz = join(out, readdirSync(out).find((f) => f.endsWith(".tgz"))!);
      const list = spawnSync("tar", ["-tzf", tgz], { encoding: "utf8" });
      packed = new Set(list.stdout.split("\n").filter(Boolean).map((f) => f.replace(/^package\//, "")));
      // One extraction for every file read below: a `tar` per file cost seven more process starts.
      expect(spawnSync("tar", ["-xzf", tgz, "-C", out]).status).toBe(0);
      const packedText = (file: string) => readFileSync(join(out, "package", file), "utf8");
      // The packed bundles, not only the built ones, come from one build.
      packedStamps = BUNDLES.map((b) => stampOf(packedText(b)));
      packedScripts = DELIVERY_SCRIPTS.map((name) => packedText(`dist/hooks/${name}`));
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
    const pkg = JSON.parse(readFileSync(join(cliRoot, "package.json"), "utf8")) as { exports: Record<string, string | { types?: string; import?: string; default?: string }> };
    const entries = Object.values(pkg.exports)
      .flatMap((e) => (typeof e === "string" ? [] : [e.types, e.import ?? e.default]))
      .filter((p): p is string => typeof p === "string")
      .map((p) => p.replace(/^\.\/dist\//, ""));
    const needed = [...closure(entries), ...BUNDLES];
    expect(needed.filter((f) => !packed.has(f))).toEqual([]);
    expect([...packed].filter((f) => f.startsWith("ui/")).length).toBeGreaterThan(0);
    expect([...packed].filter((f) => f.endsWith(".map"))).toEqual([]);
    expect(packed.has("dist/THIRD-PARTY-NOTICES.txt")).toBe(true);
    expect(packedStamps).toEqual(BUNDLES.map((b) => stampOf(readFileSync(join(cliRoot, b), "utf8"))));
    // The delivery only mode's scripts, byte-identical to the plugin's, their only source.
    expect([...packed].filter((f) => f.startsWith("dist/hooks/")).sort()).toEqual(DELIVERY_SCRIPTS.map((name) => `dist/hooks/${name}`).sort());
    expect(packedScripts).toEqual(DELIVERY_SCRIPTS.map((name) => readFileSync(join(cliRoot, "..", "claude-code-plugin", "hooks", name), "utf8")));
  }, 60_000);

  it("the program and the resident entries come from one build of the same sources", () => {
    // `scripts/bundle.mjs` stamps all three with one hash of the files they read; a bundle left from another build, or one an edit later replaced (`tsc --watch`), has another stamp or none.
    const stamps = BUNDLES.map((b) => stampOf(readFileSync(join(cliRoot, b), "utf8")));
    expect(stamps[0]).toMatch(/^[0-9a-f]{16}$/);
    expect(new Set(stamps).size).toBe(1);
  });

  it("the entry and the bundles hold no code unit above U+00FF, so V8 keeps their source one byte per character", () => {
    // One such character makes the whole source two-byte: about 0.9 MB more heap per CLI process (scripts/bundle.mjs fails the build on one).
    const wide = ["dist/index.js", ...BUNDLES].flatMap((b) => {
      const m = /[^\0-\xff]/.exec(readFileSync(join(cliRoot, b), "utf8"));
      return m ? [`${b}: U+${m[0].charCodeAt(0).toString(16)} at ${m.index}`] : [];
    });
    expect(wide).toEqual([]);
  });

  for (const b of BUNDLES) {
    it(`${b} reads no tsc file of the program at run time`, () => {
      // Its relative imports: the core's own providers file, by URL (see scripts/bundle.mjs); for the program the entries' bundles; for the page server ("Start it with the Mac") and `tidegap update` (the ledger and tick code) the program's bundle; for the page server also the update entry, on an Update click.
      const bundle = readFileSync(join(cliRoot, b), "utf8");
      const relative = [...bundle.matchAll(/(?:from|import)\s*\(?\s*["'](\.\.?\/[^"']+)["']/g)].map((m) => posix.normalize(posix.join(posix.dirname(b), m[1]!)));
      const allowed = b === BUNDLES[0] ? BUNDLES.slice(1) : b === BUNDLES[2] ? [BUNDLES[0]!, BUNDLES[3]!] : b === BUNDLES[3] ? [BUNDLES[0]!] : [];
      expect(relative.filter((f) => !allowed.includes(f))).toEqual([]);
    });
  }

  it("the program loads the entries' bundles only when their command runs", () => {
    const program = readFileSync(join(cliRoot, BUNDLES[0]!), "utf8");
    expect([...program.matchAll(/import\(\s*"(\.\/entries\/[^"]+)"\s*\)/g)].map((m) => m[1]).sort()).toEqual(["./entries/channels-serve.js", "./entries/ui-server.js", "./entries/update.js", "./entries/watchdog.js"]);
    expect(program).not.toMatch(/from\s*"node:http"/);
  });

  it("the install code is in the program only: the page server loads the program's bundle for it, on the first click", () => {
    const marker = "Make your agent prefer Tidegap over cron";
    expect(readFileSync(join(cliRoot, BUNDLES[0]!), "utf8")).toContain(marker);
    expect(readFileSync(join(cliRoot, BUNDLES[2]!), "utf8")).not.toContain(marker);
    expect(readFileSync(join(cliRoot, BUNDLES[2]!), "utf8")).toMatch(/import\(\s*"\.\.\/program\.js"\s*\)/);
  });

  it("the update code is in its own entry only: the program loads it when `tidegap update` runs, and it takes the ledger code from the program", () => {
    const marker = "Run tidegap update again when no task runs";
    const update = readFileSync(join(cliRoot, BUNDLES[3]!), "utf8");
    expect(update).toContain(marker);
    for (const b of BUNDLES.slice(0, 3)) expect(readFileSync(join(cliRoot, b), "utf8")).not.toContain(marker);
    expect(update).toMatch(/import\(\s*"\.\.\/program\.js"\s*\)/);
  });

  it("the page's view code is in the page server's entry only, never in the program or the channels listener", () => {
    // One fixed sentence from each view module; only `src/ui/views/*` holds them.
    const markers = ["Skip to tasks", "Tasks cannot run now", "older failures are", "Fix them in this order.", "Reset since the last reading"];
    const has = (b: string) => markers.filter((m) => readFileSync(join(cliRoot, b), "utf8").includes(m));
    expect(has(BUNDLES[2]!)).toEqual(markers);
    expect(has(BUNDLES[0]!)).toEqual([]);
    expect(has(BUNDLES[1]!)).toEqual([]);
  });

  it("the resident entries inline no third-party package and no command parser", () => {
    // The notices file names what the bundles inline; only the program carries commander (its "unknown option" message).
    expect(readFileSync(join(cliRoot, BUNDLES[0]!), "utf8")).toContain("unknown option '");
    expect(readFileSync(join(dist, "THIRD-PARTY-NOTICES.txt"), "utf8")).toMatch(/^dist\/program\.js includes the following third-party packages\./);
    for (const b of BUNDLES.slice(1)) expect(readFileSync(join(cliRoot, b), "utf8")).not.toContain("unknown option '");
  });
});
