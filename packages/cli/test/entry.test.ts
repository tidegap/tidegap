/**
 * The thin executable (`dist/index.js`): a bare `--version` or `-V` is
 * answered without loading the program, with the bytes and exit code
 * commander prints from `buildProgram()`; every other argv but the resident
 * shapes (`resident-entry.test.ts`) reaches the program. Runs the built
 * entry (`pnpm build` first).
 */
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import * as nodeModule from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const entry = join(cliRoot, "dist", "index.js");
const program = pathToFileURL(join(cliRoot, "dist", "program.js")).href;

let home: string;
beforeAll(() => {
  if (!existsSync(entry)) throw new Error(`build the CLI first: ${entry} is missing`);
  home = mkdtempSync(join(tmpdir(), "tidegap-entry-"));
});
afterAll(() => rmSync(home, { recursive: true, force: true }));

function run(argv: string[]) {
  const env = { ...process.env, HOME: home, TIDEGAP_HOME: join(home, ".tidegap"), NO_COLOR: "1" };
  const r = spawnSync(process.execPath, argv, { encoding: "utf8", env, cwd: home });
  return { stdout: r.stdout, stderr: r.stderr, status: r.status };
}

/** The same argv parsed by commander through `buildProgram()`, the 0.29.1 path. */
const viaProgram = (args: string[]) =>
  run(["--input-type=module", "-e", `const { runCli } = await import(${JSON.stringify(program)}); runCli(["node", "tidegap", ...${JSON.stringify(args)}]);`]);

describe("thin entry", () => {
  for (const flag of ["--version", "-V"]) {
    it(`${flag} prints commander's bytes and exit code`, () => {
      const thin = run([entry, flag]);
      expect(thin).toEqual(viaProgram([flag]));
      expect(thin.stdout).toMatch(/^\d+\.\d+\.\d+\S*\n$/);
      expect(thin.status).toBe(0);
    });
  }

  // Updates plan U6: `--version` stays one bare line (scripts parse it), even when the release check has a sentence to say.
  it("--version is unchanged byte for byte with a newer release in the cache", () => {
    const before = run([entry, "--version"]);
    mkdirSync(join(home, ".tidegap"), { recursive: true });
    const cache = join(home, ".tidegap", "update-check.json");
    writeFileSync(cache, JSON.stringify({ checked_at: new Date().toISOString(), latest: "99.0.0", error_at: null, error: null }));
    try {
      const version = (JSON.parse(readFileSync(join(cliRoot, "package.json"), "utf8")) as { version: string }).version;
      expect(before).toEqual({ stdout: `${version}\n`, stderr: "", status: 0 });
      expect(run([entry, "--version"])).toEqual(before);
      expect(viaProgram(["--version"])).toEqual(before);
    } finally {
      rmSync(cache);
    }
  });

  // The resident commands' help and parse errors stay the program's (test/resident-entry.test.ts has the routed shapes).
  for (const args of [["--version", "--json"], ["-V", "extra"], [], ["--help"], ["no-such-command"], ["ui", "--help"], ["ui", "--port", "x", "--bogus"], ["channels", "serve", "--help"], ["channels", "serve", "--bogus"]]) {
    it(`argv ${JSON.stringify(args)} goes to commander`, () => {
      expect(run([entry, ...args])).toEqual(viaProgram(args));
    });
  }

  it("answers through a symlink, the way npm links a global bin", () => {
    const dir = mkdtempSync(join(tmpdir(), "tidegap-entry-link-"));
    try {
      symlinkSync(entry, join(dir, "tidegap"));
      expect(run([join(dir, "tidegap"), "--version"])).toEqual(run([entry, "--version"]));
      expect(run([join(dir, "tidegap"), "region", "show"])).toEqual(run([entry, "region", "show"]));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("imported as a module (not the script node runs), it runs nothing", () => {
    const r = run(["--input-type=module", "-e", `await import(${JSON.stringify(pathToFileURL(entry).href)}); console.log("imported");`]);
    expect(r).toEqual({ stdout: "imported\n", stderr: "", status: 0 });
  });

  describe("compile cache", () => {
    const hasCache = typeof (nodeModule as { enableCompileCache?: unknown }).enableCompileCache === "function";
    const runIn = (h: string, argv: string[], extra: Record<string, string> = {}) => {
      const env: Record<string, string | undefined> = { ...process.env, HOME: h, TIDEGAP_HOME: join(h, ".tidegap"), NO_COLOR: "1", ...extra };
      delete env.NODE_COMPILE_CACHE;
      if (!("NODE_DISABLE_COMPILE_CACHE" in extra)) delete env.NODE_DISABLE_COMPILE_CACHE;
      const r = spawnSync(process.execPath, argv, { encoding: "utf8", env, cwd: h });
      return { stdout: r.stdout, stderr: r.stderr, status: r.status };
    };
    const cacheDir = (h: string) => join(h, ".tidegap", "cache", "node-compile-cache");

    it("lives in ~/.tidegap, and a home without ~/.tidegap gets no folder", () => {
      const h = mkdtempSync(join(tmpdir(), "tidegap-entry-cache-"));
      try {
        expect(runIn(h, [entry, "region", "show"]).stderr).toBe("");
        expect(existsSync(join(h, ".tidegap"))).toBe(false);
        mkdirSync(join(h, ".tidegap"));
        const first = runIn(h, [entry, "region", "show"]);
        expect(first.stderr).toBe("");
        expect(existsSync(cacheDir(h))).toBe(hasCache);
        expect(runIn(h, [entry, "region", "show"])).toEqual(first);
        rmSync(cacheDir(h), { recursive: true, force: true });
        expect(runIn(h, [entry, "region", "show"], { NODE_DISABLE_COMPILE_CACHE: "1" })).toEqual(first);
        expect(existsSync(cacheDir(h))).toBe(false);
      } finally {
        rmSync(h, { recursive: true, force: true });
      }
    });

    it("a folder it cannot write changes no output", () => {
      const h = mkdtempSync(join(tmpdir(), "tidegap-entry-cache-ro-"));
      try {
        mkdirSync(join(h, ".tidegap", "cache"), { recursive: true });
        const want = runIn(h, [entry, "region", "show"], { NODE_DISABLE_COMPILE_CACHE: "1" });
        chmodSync(join(h, ".tidegap", "cache"), 0o555);
        expect(runIn(h, [entry, "region", "show"])).toEqual(want);
      } finally {
        chmodSync(join(h, ".tidegap", "cache"), 0o755);
        rmSync(h, { recursive: true, force: true });
      }
    });
  });

  it("a program that fails to load raises its error and runs no command", () => {
    const dir = mkdtempSync(join(tmpdir(), "tidegap-entry-broken-"));
    try {
      mkdirSync(join(dir, "cli", "dist"), { recursive: true });
      writeFileSync(join(dir, "cli", "package.json"), JSON.stringify({ version: "9.9.9", type: "module" }));
      copyFileSync(entry, join(dir, "cli", "dist", "index.js"));
      writeFileSync(join(dir, "cli", "dist", "program.js"), 'throw new Error("program failed to load");\n');
      const broken = run([join(dir, "cli", "dist", "index.js"), "status"]);
      expect(broken.status).toBe(1);
      expect(broken.stdout).toBe("");
      expect(broken.stderr).toContain("Error: program failed to load");
      rmSync(join(dir, "cli", "dist", "program.js"));
      const missing = run([join(dir, "cli", "dist", "index.js"), "status"]);
      expect(missing.status).toBe(1);
      expect(missing.stderr).toContain("ERR_MODULE_NOT_FOUND");
      // --version never loads the program.
      expect(run([join(dir, "cli", "dist", "index.js"), "--version"])).toEqual({ stdout: "9.9.9\n", stderr: "", status: 0 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
