/** The delivery only mode's scripts: the hook table, the copy, its manifest and the tick's refresh (KTD6). */
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { defaultDbPath, runTickOnce } from "../src/commands/tick.js";
import {
  DELIVERY_HANDLERS,
  DELIVERY_SCRIPTS,
  deliveryCliVersion,
  deliveryHookCommand,
  deliveryHooksDir,
  deliveryScriptsState,
  installDeliveryScripts,
  readScriptsManifest,
  refreshDeliveryScripts,
  versionOlder,
  SCRIPTS_MANIFEST,
  shippedScriptsDir,
} from "../src/delivery/scripts.js";

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pluginHooks = resolve(cliRoot, "..", "claude-code-plugin", "hooks");
const built = existsSync(join(cliRoot, "dist", "hooks"));

interface PluginHandler {
  type: string;
  command: string;
  timeout?: number;
  asyncRewake?: boolean;
}
const pluginHooksJson = JSON.parse(readFileSync(join(pluginHooks, "hooks.json"), "utf8")) as { hooks: Record<string, { hooks: PluginHandler[] }[]> };

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tidegap-delivery-scripts-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(deliveryHooksDir(), { recursive: true, force: true });
});

const plugin = () => DELIVERY_SCRIPTS.map((name) => readFileSync(join(pluginHooks, name), "utf8"));
const copies = (at: string) => DELIVERY_SCRIPTS.map((name) => readFileSync(join(at, name), "utf8"));

describe("the hook table", () => {
  it("equals the plugin's hooks.json handler of each script: event, timeout, asyncRewake and command", () => {
    const hooksDir = join(dir, "it's a dir");
    for (const h of DELIVERY_HANDLERS) {
      const theirs = (pluginHooksJson.hooks[h.event] ?? []).flatMap((g) => g.hooks).filter((p) => p.command.includes(`/hooks/${h.script}"`));
      expect(theirs, `${h.event} ${h.script}`).toHaveLength(1);
      const p = theirs[0]!;
      expect([p.type, p.timeout, p.asyncRewake === true], `${h.event} ${h.script}`).toEqual(["command", h.timeout, h.asyncRewake === true]);
      // The plugin's command with the copy's path; the SessionStart call adds the mode's argument (KTD7).
      const quoted = `'${join(hooksDir, h.script).replaceAll("'", `'\\''`)}'`;
      let expected = p.command.replace(`"\${CLAUDE_PLUGIN_ROOT}/hooks/${h.script}"`, quoted);
      if (h.event === "SessionStart") expected = expected.replace(" start;", " start delivery;");
      expect(deliveryHookCommand(h, hooksDir)).toBe(expected);
    }
    expect(DELIVERY_HANDLERS.map((h) => h.event)).toEqual(["SessionStart", "SessionEnd", "Stop", "UserPromptSubmit"]);
  });

  // Claude Code runs a command hook with `sh -c`; bash and zsh are checked too where they exist, for a user's own shell.
  // One test for every shell, so the test count does not depend on the machine.
  it("a command runs its script from a folder with a space, quotes, $ and a backtick under sh, bash and zsh, with its arguments, and masks the exit code unless asyncRewake", () => {
    const hooksDir = join(dir, "it's a \"dir\" $HOME `id` \\x");
    mkdirSync(hooksDir);
    for (const name of DELIVERY_SCRIPTS) writeFileSync(join(hooksDir, name), `printf '%s|' ${name} "$@"; exit 2\n`);
    const shells = ["/bin/sh", "/bin/bash", "/bin/zsh"].filter((sh) => existsSync(sh));
    expect(shells).toContain("/bin/sh");
    for (const sh of shells) {
      const run = (cmd: string) => {
        try {
          return { out: execFileSync(sh, ["-c", cmd], { encoding: "utf8" }), code: 0 };
        } catch (err) {
          const e = err as { stdout: string; status: number };
          return { out: e.stdout, code: e.status };
        }
      };
      expect(DELIVERY_HANDLERS.map((h) => run(deliveryHookCommand(h, hooksDir))), sh).toEqual([
        { out: "session-capture.sh|start|delivery|", code: 0 },
        { out: "session-capture.sh|end|", code: 0 },
        { out: "session-wake.sh|", code: 2 },
        { out: "session-notice.sh|", code: 0 },
      ]);
    }
  });

  it("the default folder is ~/.tidegap/hooks of the test's own temp home", () => {
    expect(homedir().startsWith(tmpdir().replace(/\/$/, ""))).toBe(true);
    expect(deliveryHooksDir()).toBe(join(homedir(), ".tidegap", "hooks"));
  });
});

describe("the shipped scripts", () => {
  it.skipIf(!built)("dist/hooks holds exactly the four scripts, byte-identical to the plugin's", () => {
    expect(shippedScriptsDir()).toBe(join(cliRoot, "dist", "hooks") + "/");
    expect(readdirSync(shippedScriptsDir()).sort()).toEqual([...DELIVERY_SCRIPTS].sort());
    expect(copies(shippedScriptsDir())).toEqual(plugin());
  });
});

describe("installDeliveryScripts", () => {
  it("copies each script byte for byte and writes the manifest naming the CLI version", () => {
    const to = join(dir, "hooks");
    installDeliveryScripts(to, { from: pluginHooks });
    expect(copies(to)).toEqual(plugin());
    expect(readdirSync(to).sort()).toEqual([...DELIVERY_SCRIPTS, SCRIPTS_MANIFEST].sort());
    expect(readScriptsManifest(to)).toBe(deliveryCliVersion());
    expect(deliveryCliVersion()).toBe((JSON.parse(readFileSync(join(cliRoot, "package.json"), "utf8")) as { version: string }).version);
    expect(statSync(join(to, "session-notice.sh")).mode & 0o777).toBe(0o644);
    expect(deliveryScriptsState(to)).toBe("current");
  });

  it("a missing source writes nothing and throws", () => {
    const from = join(dir, "from");
    mkdirSync(from);
    for (const name of DELIVERY_SCRIPTS.slice(0, 3)) writeFileSync(join(from, name), "x\n");
    const to = join(dir, "hooks");
    expect(() => installDeliveryScripts(to, { from })).toThrow(/session-wake\.sh/);
    expect(existsSync(to)).toBe(false);
  });

  it("deliveryScriptsState: absent, missing (a script or the manifest), stale, current", () => {
    const to = join(dir, "hooks");
    expect(deliveryScriptsState(to, "1.0.0")).toBe("absent");
    installDeliveryScripts(to, { from: pluginHooks, version: "1.0.0" });
    expect(deliveryScriptsState(to, "1.0.0")).toBe("current");
    expect(deliveryScriptsState(to, "1.0.1")).toBe("stale");
    // Copies a newer CLI wrote are not stale to an older one.
    expect(deliveryScriptsState(to, "0.9.9")).toBe("current");
    rmSync(join(to, "find-cli.sh"));
    expect(deliveryScriptsState(to, "1.0.0")).toBe("missing");
    installDeliveryScripts(to, { from: pluginHooks, version: "1.0.0" });
    writeFileSync(join(to, SCRIPTS_MANIFEST), "not json");
    expect(deliveryScriptsState(to, "1.0.0")).toBe("missing");
  });
});

describe("refreshDeliveryScripts", () => {
  it("does nothing when the folder is absent", () => {
    const to = join(dir, "hooks");
    expect(refreshDeliveryScripts(to, { from: pluginHooks, version: "2.0.0" })).toBe("absent");
    expect(existsSync(to)).toBe(false);
  });

  it("replaces copies whose manifest names another version, and leaves current ones alone", () => {
    const to = join(dir, "hooks");
    installDeliveryScripts(to, { from: pluginHooks, version: "1.0.0" });
    writeFileSync(join(to, "session-notice.sh"), "# an old copy\n");
    expect(refreshDeliveryScripts(to, { from: pluginHooks, version: "1.0.0" })).toBe("current");
    expect(readFileSync(join(to, "session-notice.sh"), "utf8")).toBe("# an old copy\n");
    expect(refreshDeliveryScripts(to, { from: pluginHooks, version: "2.0.0" })).toBe("refreshed");
    expect(copies(to)).toEqual(plugin());
    expect(readScriptsManifest(to)).toBe("2.0.0");
  });

  it("never downgrades: an older CLI's tick leaves newer copies alone", () => {
    const to = join(dir, "hooks");
    installDeliveryScripts(to, { from: pluginHooks, version: "2.0.0" });
    writeFileSync(join(to, "session-notice.sh"), "# a newer copy\n");
    expect(refreshDeliveryScripts(to, { from: pluginHooks, version: "1.9.0" })).toBe("current");
    expect(refreshDeliveryScripts(to, { from: pluginHooks, version: "2.0.0-rc.1" })).toBe("current");
    expect(readFileSync(join(to, "session-notice.sh"), "utf8")).toBe("# a newer copy\n");
    expect(readScriptsManifest(to)).toBe("2.0.0");
  });

  it("a folder that holds no copy (off left another file there) gets none back", () => {
    const to = join(dir, "hooks");
    mkdirSync(to);
    writeFileSync(join(to, "mine.txt"), "x\n");
    expect(refreshDeliveryScripts(to, { from: pluginHooks, version: "2.0.0" })).toBe("absent");
    expect(readdirSync(to)).toEqual(["mine.txt"]);
  });

  it("versionOlder compares x.y.z numerically; a pre-release is older than its release", () => {
    expect(versionOlder("0.9.10", "0.10.0")).toBe(true);
    expect(versionOlder("0.10.0", "0.9.10")).toBe(false);
    expect(versionOlder("1.0.0", "1.0.0")).toBe(false);
    expect(versionOlder("1.0.0-rc.1", "1.0.0")).toBe(true);
    expect(versionOlder("1.0.0", "1.0.0-rc.1")).toBe(false);
    expect(versionOlder("junk", "1.0.0")).toBe(true);
  });

  it("a folder without a manifest (a copy cut short) is copied again", () => {
    const to = join(dir, "hooks");
    mkdirSync(to);
    writeFileSync(join(to, "find-cli.sh"), "# half\n");
    expect(refreshDeliveryScripts(to, { from: pluginHooks, version: "2.0.0" })).toBe("refreshed");
    expect(copies(to)).toEqual(plugin());
  });

  it.skipIf(process.getuid?.() === 0)("a failed copy reports failed, never throws, and keeps the old manifest", () => {
    const to = join(dir, "hooks");
    installDeliveryScripts(to, { from: pluginHooks, version: "1.0.0" });
    chmodSync(to, 0o500);
    try {
      expect(refreshDeliveryScripts(to, { from: pluginHooks, version: "2.0.0" })).toBe("failed");
      expect(readScriptsManifest(to)).toBe("1.0.0");
    } finally {
      chmodSync(to, 0o700);
    }
    expect(refreshDeliveryScripts(to, { from: join(dir, "nowhere"), version: "2.0.0" })).toBe("failed");
  });
});

describe("the tick", () => {
  async function tickOnce(): Promise<string> {
    const db = defaultDbPath();
    mkdirSync(dirname(db), { recursive: true });
    const keys = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY", "OLLAMA_HOST", "TIDEGAP_CLAUDE_BIN", "TIDEGAP_CLAUDE_CODE"];
    const saved = keys.map((k) => [k, process.env[k]] as const);
    for (const k of keys) delete process.env[k];
    try {
      const r = await runTickOnce({
        db,
        envFile: join(dir, "no-env"),
        notify: false,
        claudeLookup: { path: "", home: dir, platform: "linux", isExecutable: () => false, loginShell: async () => undefined },
      });
      return r.message;
    } finally {
      for (const [k, v] of saved) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  }

  it.skipIf(!built)("replaces the home's copies of another version with the shipped scripts, and creates no folder when there is none", async () => {
    const hooks = deliveryHooksDir();
    // The folder the tick writes is the test's own temp home, never the real one.
    expect(hooks.startsWith(`${homedir()}/`) && homedir().startsWith(tmpdir().replace(/\/$/, ""))).toBe(true);
    expect(await tickOnce()).toMatch(/no adapters configured/);
    expect(existsSync(hooks)).toBe(false);
    installDeliveryScripts(hooks, { from: pluginHooks, version: "0.0.1" });
    writeFileSync(join(hooks, "session-wake.sh"), "# an old copy\n");
    await tickOnce();
    expect(readScriptsManifest(hooks)).toBe(deliveryCliVersion());
    expect(copies(hooks)).toEqual(plugin());
  });
});
