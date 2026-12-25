/**
 * The install kind, told from the real path of the running entry script.
 * Paths are plain strings: nothing is installed and no package manager runs.
 */

import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { installKindOf, npmGlobalRoot, npmRootFromBinLink, pnpmGlobalDir, runningCopy, updateCommand, type InstallKind, type InstallKindRoots } from "../src/update/install-kind.js";

const ROOTS: InstallKindRoots = {
  tidegapHome: "/home/u/.tidegap",
  npmGlobalRoot: "/usr/local/lib/node_modules",
  pnpmGlobalDir: "/home/u/.local/share/pnpm/global",
  exists: (p) => p === "/home/u/src/tidegap/pnpm-workspace.yaml" || p === "/home/u/src/tidegap/.git",
};

describe("installKindOf", () => {
  it.each([
    ["/usr/local/lib/node_modules/@tidegap/cli/dist/index.js", "npm-global"],
    ["/home/u/.local/share/pnpm/global/5/.pnpm/@tidegap+cli@1.0.0/node_modules/@tidegap/cli/dist/index.js", "pnpm-global"],
    ["/home/u/.npm/_npx/0a1b2c/node_modules/@tidegap/cli/dist/index.js", "npx"],
    ["/home/u/.tidegap/runtime/cli/node_modules/@tidegap/cli/dist/index.js", "runtime"],
    ["/home/u/src/tidegap/packages/cli/dist/index.js", "source"],
    ["/home/u/.volta/tools/image/packages/@tidegap/cli/lib/node_modules/@tidegap/cli/dist/index.js", "unknown"],
    ["/home/u/.yarn/global/node_modules/@tidegap/cli/dist/index.js", "unknown"],
    ["/home/u/.bun/install/global/node_modules/@tidegap/cli/dist/index.js", "unknown"],
    ["/home/u/.asdf/shims/tidegap", "unknown"],
    ["/usr/local/lib/node_modules/other-tool/dist/index.js", "unknown"],
    ["", "unknown"],
  ])("%s is %s", (path, kind) => {
    expect(installKindOf(path, ROOTS)).toBe(kind);
  });

  it("a folder whose name only starts like a root is not inside it", () => {
    expect(installKindOf("/home/u/.tidegap/runtime/cli-old/dist/index.js", ROOTS)).toBe("unknown");
  });

  it("an empty or relative path ends the walk up the folders and reads unknown", () => {
    const everywhere: InstallKindRoots = { ...ROOTS, exists: () => true };
    for (const path of ["", ".", "tidegap", "packages/cli/dist/index.js", "../cli/dist/index.js"]) expect(installKindOf(path, everywhere)).toBe("unknown");
  });

  it("macOS shapes: Homebrew's npm root, pnpm's Library home, the runtime folder, the npx cache", () => {
    const mac: InstallKindRoots = {
      tidegapHome: "/Users/u/.tidegap",
      npmGlobalRoot: ["/opt/homebrew/Cellar/node/26.0.0/lib/node_modules", "/opt/homebrew/lib/node_modules"],
      pnpmGlobalDir: "/Users/u/Library/pnpm/global",
      exists: () => false,
    };
    expect(installKindOf("/opt/homebrew/lib/node_modules/@tidegap/cli/dist/index.js", mac)).toBe("npm-global");
    expect(installKindOf("/Users/u/Library/pnpm/global/5/node_modules/@tidegap/cli/dist/index.js", mac)).toBe("pnpm-global");
    expect(installKindOf("/Users/u/.tidegap/runtime/cli/node_modules/@tidegap/cli/dist/entries/ui-server.js", mac)).toBe("runtime");
    expect(installKindOf("/Users/u/.npm/_npx/9f8e/node_modules/@tidegap/cli/dist/index.js", mac)).toBe("npx");
  });

  it("a relative or empty path never resolves against the working folder", () => {
    expect(installKindOf("", { ...ROOTS, pnpmGlobalDir: process.cwd() })).toBe("unknown");
    expect(installKindOf("@tidegap/cli/dist/index.js", { ...ROOTS, npmGlobalRoot: process.cwd() })).toBe("unknown");
    expect(installKindOf("runtime/cli/dist/index.js", { ...ROOTS, tidegapHome: process.cwd() })).toBe("unknown");
  });

  // The walk up the folders must end whatever the text: each step is one dirname, and it stops where dirname stops moving.
  it("every path shape ends: a root, a trailing separator, Windows drives and UNC paths, a very long path", () => {
    const everywhere: InstallKindRoots = { ...ROOTS, exists: () => true };
    const nowhere: InstallKindRoots = { ...ROOTS, exists: () => false };
    const long = `/${Array.from({ length: 4000 }, (_, i) => `d${i}`).join("/")}/index.js`;
    const kinds: InstallKind[] = ["npm-global", "pnpm-global", "npx", "runtime", "source", "unknown"];
    for (const path of ["/", "//", "/index.js", "/home/u/src/tidegap/packages/cli/dist/", long, "C:\\", "C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\@tidegap\\cli\\dist\\index.js", "\\\\server\\share\\tidegap\\index.js", "C:"]) {
      for (const roots of [everywhere, nowhere]) expect(kinds).toContain(installKindOf(path, roots));
    }
    expect(installKindOf(long, nowhere)).toBe("unknown");
    expect(installKindOf(long, everywhere)).toBe("source");
    expect(installKindOf("/", everywhere)).toBe("unknown");
    expect(installKindOf("/home/u/src/tidegap/packages/cli/dist/", ROOTS)).toBe("source");
    if (process.platform !== "win32") expect(installKindOf("C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\@tidegap\\cli\\dist\\index.js", everywhere)).toBe("unknown");
  });

  it("a workspace file without .git is no source checkout", () => {
    expect(installKindOf("/home/u/src/tidegap/packages/cli/dist/index.js", { ...ROOTS, exists: (p) => p.endsWith("pnpm-workspace.yaml") })).toBe("unknown");
  });
});

describe("the global roots", () => {
  it("npm: npm_config_prefix, else the prefix next to node", () => {
    expect(npmGlobalRoot({ npm_config_prefix: "/opt/npm" }, "/usr/bin/node", "linux")).toBe("/opt/npm/lib/node_modules");
    expect(npmGlobalRoot({}, "/usr/local/bin/node", "darwin")).toBe("/usr/local/lib/node_modules");
  });

  it("pnpm: PNPM_HOME, else the platform's default home", () => {
    expect(pnpmGlobalDir({ PNPM_HOME: "/p" }, "/home/u", "linux")).toBe("/p/global");
    expect(pnpmGlobalDir({}, "/Users/u", "darwin")).toBe("/Users/u/Library/pnpm/global");
    expect(pnpmGlobalDir({}, "/home/u", "linux")).toBe("/home/u/.local/share/pnpm/global");
  });
});

describe("npmRootFromBinLink", () => {
  it("<prefix>/bin/tidegap gives <prefix>/lib/node_modules; any other shape gives nothing", () => {
    expect(npmRootFromBinLink("/opt/homebrew/bin/tidegap")).toBe("/opt/homebrew/lib/node_modules");
    expect(npmRootFromBinLink("/bin/tidegap")).toBe("/lib/node_modules");
    for (const path of [undefined, "", "/", "tidegap", "bin/tidegap", "/home/u/.asdf/shims/tidegap", "/usr/local/lib/node_modules/@tidegap/cli/dist/index.js"]) {
      expect(npmRootFromBinLink(path)).toBeUndefined();
    }
  });
});

describe("runningCopy", () => {
  it("a bin link of an npm prefix reads npm-global whatever node's real path is (Homebrew)", () => {
    const home = mkdtempSync(join(tmpdir(), "tidegap-kind-"));
    try {
      const entry = join(home, "prefix", "lib", "node_modules", "@tidegap", "cli", "dist");
      mkdirSync(entry, { recursive: true });
      mkdirSync(join(home, "prefix", "bin"));
      writeFileSync(join(entry, "index.js"), "");
      symlinkSync(join(entry, "index.js"), join(home, "prefix", "bin", "tidegap"));
      expect(runningCopy(join(home, "prefix", "bin", "tidegap"), join(home, ".tidegap"), home).kind).toBe("npm-global");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("a link loop does not resolve: the path keeps its text and reads unknown", () => {
    const home = mkdtempSync(join(tmpdir(), "tidegap-kind-"));
    try {
      symlinkSync(join(home, "b"), join(home, "a"));
      symlinkSync(join(home, "a"), join(home, "b"));
      expect(runningCopy(join(home, "a"), join(home, ".tidegap"), home)).toEqual({ kind: "unknown", path: join(home, "a") });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("resolves links: a bin link into the runtime folder reads runtime", () => {
    const home = mkdtempSync(join(tmpdir(), "tidegap-kind-"));
    try {
      const entry = join(home, ".tidegap", "runtime", "cli", "node_modules", "@tidegap", "cli", "dist");
      mkdirSync(entry, { recursive: true });
      writeFileSync(join(entry, "index.js"), "");
      const bin = join(home, "bin-tidegap");
      symlinkSync(join(entry, "index.js"), bin);
      const copy = runningCopy(bin, join(home, ".tidegap"), home);
      expect(copy.kind).toBe("runtime");
      expect(copy.path.endsWith(join("cli", "dist", "index.js"))).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("a path that does not resolve keeps its text and reads unknown", () => {
    expect(runningCopy("/no/such/tidegap-entry.js", "/no/such/home/.tidegap", "/no/such/home")).toEqual({ kind: "unknown", path: "/no/such/tidegap-entry.js" });
  });
});

describe("updateCommand", () => {
  it("names tidegap update for the kinds it can update, null for the rest", () => {
    expect(["npm-global", "pnpm-global", "runtime"].map((k) => updateCommand(k as never))).toEqual(["tidegap update", "tidegap update", "tidegap update"]);
    expect(["npx", "source", "unknown"].map((k) => updateCommand(k as never))).toEqual([null, null, null]);
  });
});
