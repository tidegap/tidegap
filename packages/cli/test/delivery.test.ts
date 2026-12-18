/**
 * `tidegap delivery [on | off]` (delivery only mode, U3): the hooks it adds
 * and removes, the refusals, the state report and the `status` line. Every
 * test works in its own temp folder and proves its settings target is
 * inside it before the first write; nothing reads or writes the real home.
 */

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A pass-through of the settings module; `beforeCommit` lets one test change the file between the read and the write.
const hooks = vi.hoisted(() => ({ beforeCommit: undefined as undefined | ((path: string) => void) }));
vi.mock("../src/claude-settings.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/claude-settings.js")>();
  return {
    ...real,
    commitClaudeSettings: (read: Parameters<typeof real.commitClaudeSettings>[0], settings: Record<string, unknown>) => {
      hooks.beforeCommit?.(read.path);
      return real.commitClaudeSettings(read, settings);
    },
  };
});

import { deliveryReport, hooksFindCli, runDeliveryOff, runDeliveryOn, runDeliveryReport, tidegapScript, type DeliveryOptions } from "../src/commands/delivery.js";
import { runStatus } from "../src/commands/status.js";
import { deliveryHookCommand, DELIVERY_HANDLERS, SCRIPTS_MANIFEST } from "../src/delivery/scripts.js";

const PLUGIN_HOOKS = fileURLToPath(new URL("../../claude-code-plugin/hooks/", import.meta.url));
const VERSION = "9.9.9";

let tmp: string;
let home: string;
let settingsPath: string;
let hooksDir: string;

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "tidegap-delivery-")));
  home = join(tmp, "home");
  settingsPath = join(home, ".claude", "settings.json");
  hooksDir = join(home, ".tidegap", "hooks");
  mkdirSync(join(home, ".claude"), { recursive: true });
  hooks.beforeCommit = undefined;
});
afterEach(() => {
  hooks.beforeCommit = undefined;
  rmSync(tmp, { recursive: true, force: true });
});

/** Every option points into the test's temp folder; the proof runs before any write. */
function opts(extra: DeliveryOptions = {}): DeliveryOptions {
  const o: DeliveryOptions = {
    home,
    env: { PATH: "", CLAUDE_CONFIG_DIR: join(home, ".claude") },
    settingsPath,
    hooksDir,
    from: PLUGIN_HOOKS,
    version: VERSION,
    managedSettingsPath: null,
    cliFound: () => true,
    ...extra,
  };
  for (const p of [o.settingsPath!, o.hooksDir!]) expect(p.startsWith(tmp + sep), `${p} is outside the test folder`).toBe(true);
  return o;
}

const write = (text: string | Buffer) => writeFileSync(settingsPath, text);
const bytes = () => readFileSync(settingsPath);
const parsed = () => JSON.parse(readFileSync(settingsPath, "utf8").replace(/^﻿/, "")) as { hooks?: Record<string, Array<{ hooks: Array<Record<string, unknown>> }>> } & Record<string, unknown>;
const handler = (event: string) => DELIVERY_HANDLERS.find((h) => h.event === event)!;
const command = (event: string, dir = hooksDir) => deliveryHookCommand(handler(event), dir);

/** The Tidegap hooks per event in the file. */
function tidegapHooks(): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [event, groups] of Object.entries(parsed().hooks ?? {})) {
    for (const g of groups) for (const h of g.hooks ?? []) if (tidegapScript(h, hooksDir)) out[event] = (out[event] ?? 0) + 1;
  }
  return out;
}

const USER_HOOKS = {
  model: "opus",
  hooks: {
    UserPromptSubmit: [{ hooks: [{ type: "command", command: "echo mine", timeout: 3 }] }],
    PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "guard.sh" }] }],
  },
  env: { A: "1" },
};

describe("tidegap delivery on and off", () => {
  it("AE4: on then off leaves a BOM, CRLF, no-final-newline, four-space file with other hooks byte-identical", () => {
    const text = `﻿${JSON.stringify(USER_HOOKS, null, 4).replace(/\n/g, "\r\n")}`;
    write(text);
    const before = bytes();
    const on = runDeliveryOn(opts());
    expect(on.exitCode).toBe(0);
    const after = readFileSync(settingsPath, "utf8");
    expect(after.startsWith("﻿")).toBe(true);
    expect(after.includes("\r\n") && !/[^\r]\n/.test(after) && !after.endsWith("\n")).toBe(true);
    expect(after).toContain('\r\n    "model": "opus"');
    // Every other key and hook keeps its value and place.
    const p = parsed();
    expect(Object.keys(p)).toEqual(["model", "hooks", "env"]);
    expect(p.hooks!.UserPromptSubmit?.[0]).toEqual(USER_HOOKS.hooks.UserPromptSubmit[0]);
    expect(p.hooks!.PreToolUse).toEqual(USER_HOOKS.hooks.PreToolUse);
    expect(tidegapHooks()).toEqual({ UserPromptSubmit: 1, SessionStart: 1, SessionEnd: 1, Stop: 1 });
    const off = runDeliveryOff(opts());
    expect(off.exitCode).toBe(0);
    expect(bytes().equals(before)).toBe(true);
    expect(existsSync(hooksDir)).toBe(false);
  });

  it("on adds exactly the four entries of the table and the copies; on then off without a hooks key removes the key again", () => {
    write('{\n  "model": "opus"\n}\n');
    const before = bytes();
    const on = runDeliveryOn(opts());
    expect(on.out).toContain("Settings: ~/.claude/settings.json: added SessionStart, SessionEnd, Stop, UserPromptSubmit");
    expect(on.out).toContain(`Scripts:  ~/.tidegap/hooks: copied (version ${VERSION})`);
    expect(on.out).toContain("A Claude Code session that is already open gets this change after /clear or a restart.");
    expect(on.out).toMatch(/^Backup: {3}.*settings\.json\.tidegap\.bak$/m);
    const p = parsed();
    expect(Object.keys(p)).toEqual(["model", "hooks"]);
    expect(p.hooks!.Stop).toEqual([{ hooks: [{ type: "command", command: command("Stop"), asyncRewake: true, timeout: 1_987_200 }] }]);
    expect(p.hooks!.UserPromptSubmit).toEqual([{ hooks: [{ type: "command", command: command("UserPromptSubmit"), timeout: 10 }] }]);
    expect(p.hooks!.SessionStart?.[0]?.hooks[0]?.command).toBe(`sh '${join(hooksDir, "session-capture.sh")}' start delivery; exit 0`);
    expect(readFileSync(join(hooksDir, SCRIPTS_MANIFEST), "utf8")).toBe(`{"cli":"${VERSION}"}\n`);
    for (const s of ["find-cli.sh", "session-capture.sh", "session-notice.sh", "session-wake.sh"]) {
      expect(readFileSync(join(hooksDir, s), "utf8")).toBe(readFileSync(join(PLUGIN_HOOKS, s), "utf8"));
    }
    runDeliveryOff(opts());
    expect(bytes().equals(before)).toBe(true);
  });

  it.skipIf(process.platform === "win32")("Backup: is shown in the short form of Settings: when the home is reached through a link", () => {
    write('{\n  "model": "opus"\n}\n');
    const linked = join(tmp, "linked-home");
    symlinkSync(home, linked);
    const viaLink = opts({ home: linked, settingsPath: join(linked, ".claude", "settings.json"), hooksDir: join(linked, ".tidegap", "hooks") });
    for (const run of [runDeliveryOn, runDeliveryOff]) {
      const res = run(viaLink);
      expect(res.out).toContain("Settings: ~/.claude/settings.json: ");
      expect(res.out).toMatch(/^Backup: {3}~\/\.claude\/settings\.json\.tidegap\.bak$/m);
    }
  });

  it("on twice changes nothing the second time and says so", () => {
    write(`${JSON.stringify(USER_HOOKS, null, 2)}\n`);
    runDeliveryOn(opts());
    const first = bytes();
    const mtimes = [settingsPath, join(hooksDir, "session-notice.sh"), join(hooksDir, SCRIPTS_MANIFEST)].map((p) => statSync(p).mtimeMs);
    const again = runDeliveryOn(opts());
    expect(again.exitCode).toBe(0);
    expect(again.out).toContain("Delivery: on (nothing changed)");
    expect(again.out).toContain("the 4 Tidegap hooks are already there");
    expect(again.out).not.toContain("Backup:");
    expect(again.out).not.toContain("/clear");
    expect(bytes().equals(first)).toBe(true);
    expect([settingsPath, join(hooksDir, "session-notice.sh"), join(hooksDir, SCRIPTS_MANIFEST)].map((p) => statSync(p).mtimeMs)).toEqual(mtimes);
  });

  it("on and off keep a user's own handler on the same event, also inside a group with a Tidegap hook", () => {
    const mine = { type: "command", command: "echo mine" };
    write(
      `${JSON.stringify({ hooks: { Stop: [{ hooks: [mine, { type: "command", command: `sh '${join(hooksDir, "session-wake.sh")}'`, timeout: 5 }] }] } }, null, 2)}\n`,
    );
    runDeliveryOn(opts());
    expect(parsed().hooks!.Stop).toEqual([{ hooks: [mine, { type: "command", command: command("Stop"), asyncRewake: true, timeout: 1_987_200 }] }]);
    runDeliveryOff(opts());
    expect(parsed().hooks).toEqual({ Stop: [{ hooks: [mine] }] });
  });

  it("off on a file without Tidegap hooks changes nothing and says so; off with no file creates none", () => {
    write(`${JSON.stringify(USER_HOOKS, null, 2)}\n`);
    const before = bytes();
    const mtime = statSync(settingsPath).mtimeMs;
    const off = runDeliveryOff(opts());
    expect(off.exitCode).toBe(0);
    expect(off.out).toBe("Delivery: off (nothing changed)\nSettings: ~/.claude/settings.json: no Tidegap hooks\nScripts:  ~/.tidegap/hooks: none");
    expect(bytes().equals(before)).toBe(true);
    expect(statSync(settingsPath).mtimeMs).toBe(mtime);
    expect(existsSync(`${settingsPath}.tidegap.bak`)).toBe(false);
    unlinkSync(settingsPath);
    expect(runDeliveryOff(opts()).exitCode).toBe(0);
    expect(existsSync(settingsPath)).toBe(false);
  });

  it("a hand-edited entry and one of an older home are recognised: replaced in place, never doubled, and removed by off", () => {
    const old = "/Users/someone/.tidegap/hooks";
    write(
      `${JSON.stringify(
        {
          hooks: {
            UserPromptSubmit: [{ hooks: [{ type: "command", command: `sh ${join(hooksDir, "session-notice.sh")}`, timeout: 30 }] }],
            Stop: [{ hooks: [{ type: "command", command: `sh '${old}/session-wake.sh'`, asyncRewake: true, timeout: 60 }] }],
            SessionStart: [
              { hooks: [{ type: "command", command: `sh "$HOME/.tidegap/hooks/session-capture.sh" start; exit 0`, timeout: 5 }] },
              { hooks: [{ type: "command", command: command("SessionStart") }] },
            ],
            PostToolUse: [{ hooks: [{ type: "command", command: `sh '${old}/session-notice.sh'` }] }],
          },
        },
        null,
        2,
      )}\n`,
    );
    const on = runDeliveryOn(opts());
    expect(on.out).toContain("added SessionEnd; replaced UserPromptSubmit, Stop, SessionStart; removed 2 Tidegap hooks");
    expect(tidegapHooks()).toEqual({ UserPromptSubmit: 1, Stop: 1, SessionStart: 1, SessionEnd: 1 });
    const p = parsed();
    expect(Object.keys(p.hooks!)).toEqual(["UserPromptSubmit", "Stop", "SessionStart", "SessionEnd"]);
    expect(p.hooks!.Stop?.[0]?.hooks[0]?.command).toBe(command("Stop"));
    expect(deliveryReport(opts()).state).toBe("on");
    runDeliveryOff(opts());
    expect(parsed()).toEqual({});
  });

  it("recognises only Tidegap's scripts: the plugin's own hooks and other commands are no Tidegap entries", () => {
    expect(tidegapScript({ type: "command", command: 'sh "${CLAUDE_PLUGIN_ROOT}/hooks/session-notice.sh"; exit 0' }, hooksDir)).toBeUndefined();
    expect(tidegapScript({ type: "command", command: "sh /x/plugins/cache/tidegap/tidegap/0.32.0/hooks/session-wake.sh" }, hooksDir)).toBeUndefined();
    expect(tidegapScript({ type: "command", command: "sh /x/.tidegap/hooks/session-wake.sh.bak" }, hooksDir)).toBeUndefined();
    expect(tidegapScript({ type: "prompt", command: command("Stop") }, hooksDir)).toBeUndefined();
    expect(tidegapScript({ type: "command", command: "sh ~/.tidegap/hooks/session-wake.sh" }, hooksDir)).toBe("session-wake.sh");
    expect(tidegapScript({ type: "command", command: command("SessionEnd") }, hooksDir)).toBe("session-capture.sh");
    // Another home's copies, quoted or not, with a space in the path.
    expect(tidegapScript({ type: "command", command: "sh '/Users/a b/.tidegap/hooks/session-notice.sh'; exit 0" }, hooksDir)).toBe("session-notice.sh");
    // A folder that only has "tidegap" in its name is a user's own: a checkout, a backup, a statusline.
    for (const other of [
      "sh /src/tidegap/hooks/session-wake.sh",
      "sh /Users/x/old-tidegap/hooks/session-notice.sh",
      "sh /Users/x/tidegap-dev/packages/claude-code-plugin/hooks/session-capture.sh start",
      "tidegap usage --statusline",
      "sh /x/.tidegap/hooks/session-capture.sh.orig",
      "sh /x/.tidegap/hooks2/session-capture.sh",
    ]) {
      expect(tidegapScript({ type: "command", command: other }, hooksDir), other).toBeUndefined();
    }
  });

  it("a file with hooks on SessionStart, Stop, UserPromptSubmit, PreToolUse and MessageDisplay is byte-identical after on then off", () => {
    const theirs = {
      model: "opus",
      hooks: {
        SessionStart: [{ matcher: "startup", hooks: [{ type: "command", command: "~/bin/hello.sh", timeout: 5 }] }],
        Stop: [{ hooks: [{ type: "command", command: "afplay /System/Library/Sounds/Glass.aiff" }, { type: "command", command: "~/bin/log-stop.sh", async: true }] }],
        UserPromptSubmit: [{ hooks: [{ type: "command", command: "~/bin/prompt-guard.sh", timeout: 10 }] }],
        PreToolUse: [
          { matcher: "Bash", hooks: [{ type: "command", command: "~/bin/bash-guard.sh" }] },
          { matcher: "Edit|Write", hooks: [{ type: "command", command: "~/bin/edit-guard.sh" }] },
        ],
        MessageDisplay: [{ hooks: [{ type: "command", command: "~/bin/display.sh" }] }],
      },
      statusLine: { type: "command", command: "tidegap usage --statusline" },
    };
    write(`${JSON.stringify(theirs, null, 2)}\n`);
    const before = bytes();
    const on = runDeliveryOn(opts());
    expect(on.out).toContain("added SessionStart, SessionEnd, Stop, UserPromptSubmit");
    expect(on.out).not.toContain("Layout:");
    const p = parsed();
    // Their groups stay first and unchanged; Tidegap's follow in groups of their own.
    for (const event of ["SessionStart", "Stop", "UserPromptSubmit"] as const) {
      expect(p.hooks![event]![0]).toEqual(theirs.hooks[event][0]);
      expect(p.hooks![event]).toHaveLength(2);
    }
    expect(p.hooks!.PreToolUse).toEqual(theirs.hooks.PreToolUse);
    expect(p.hooks!.MessageDisplay).toEqual(theirs.hooks.MessageDisplay);
    expect(runDeliveryOn(opts()).out).toContain("Delivery: on (nothing changed)");
    expect(runDeliveryOff(opts({ dryRun: true })).out).toContain("would remove 4 Tidegap hooks");
    runDeliveryOff(opts());
    expect(bytes().equals(before)).toBe(true);
  });

  it("a file in another layout is reprinted, and on, off and their dry runs say so; the values stay", () => {
    const text = '{ "model": "opus", "permissions": { "allow": ["Bash(ls)", "Read"] }, "note": "caf\\u00e9" }\n';
    write(text);
    expect(runDeliveryOn(opts({ dryRun: true })).out).toContain("Layout:   would be reprinted in Tidegap's layout");
    const on = runDeliveryOn(opts());
    expect(on.out).toContain("Layout:   was reprinted in Tidegap's layout (spacing, line breaks, escapes); every value stays, and the backup keeps the old file");
    expect(JSON.parse(runDeliveryOff(opts({ dryRun: true, json: true })).out!).settings.reprinted).toBe(false);
    const off = runDeliveryOff(opts());
    expect(off.out).not.toContain("Layout:");
    expect(parsed()).toEqual(JSON.parse(text));
    write(text);
    expect(JSON.parse(runDeliveryOn(opts({ json: true })).out!).settings).toMatchObject({ reprinted: true, created: false });
  });

  it.skipIf(process.getuid?.() === 0)("off with copies it cannot remove still removes the hooks, exits 0 and names the folder", () => {
    write("{}\n");
    runDeliveryOn(opts());
    chmodSync(hooksDir, 0o500);
    try {
      const off = runDeliveryOff(opts());
      expect(off.exitCode).toBe(0);
      expect(off.out).toMatch(/Scripts: {2}~\/\.tidegap\/hooks: could not be removed \(EACCES\); they run nothing now, remove them by hand/);
      expect(parsed()).toEqual({});
    } finally {
      chmodSync(hooksDir, 0o700);
    }
  });

  it("on names a file it creates, and off says the file then holds only {}", () => {
    rmSync(settingsPath, { force: true });
    expect(runDeliveryOn(opts({ dryRun: true })).out).toContain("Settings: ~/.claude/settings.json (would be created): would add");
    const on = runDeliveryOn(opts());
    expect(on.out).toContain("Settings: ~/.claude/settings.json (created): added SessionStart, SessionEnd, Stop, UserPromptSubmit");
    expect(runDeliveryOff(opts({ dryRun: true })).out).toContain("would remove 4 Tidegap hooks; the file would then hold only {}");
    const off = JSON.parse(runDeliveryOff(opts({ json: true })).out!);
    expect(off.settings).toMatchObject({ removed: 4, emptied: true });
    expect(readFileSync(settingsPath, "utf8")).toBe("{}\n");
  });

  it("a missing settings file is created by on (LF, two spaces, final newline) with only the hooks", () => {
    rmSync(join(home, ".claude"), { recursive: true });
    const on = runDeliveryOn(opts());
    expect(on.exitCode).toBe(0);
    expect(on.out).not.toContain("Backup:");
    const text = readFileSync(settingsPath, "utf8");
    expect(text.startsWith('{\n  "hooks": {\n    "SessionStart": [')).toBe(true);
    expect(text.endsWith("}\n")).toBe(true);
    expect(Object.keys(parsed())).toEqual(["hooks"]);
  });

  it("--dry-run writes nothing and names what would change", () => {
    write('{"model": "opus"}');
    const before = bytes();
    const dry = runDeliveryOn(opts({ dryRun: true }));
    expect(dry.out).toBe(
      `Delivery on, dry run: nothing was written.\nSettings: ~/.claude/settings.json: would add SessionStart, SessionEnd, Stop, UserPromptSubmit\n` +
        `Layout:   would be reprinted in Tidegap's layout (spacing, line breaks, escapes); every value stays, and the backup keeps the old file\nScripts:  ~/.tidegap/hooks: would copy (version ${VERSION})`,
    );
    expect(bytes().equals(before)).toBe(true);
    expect(existsSync(hooksDir)).toBe(false);
    runDeliveryOn(opts());
    const on = bytes();
    expect(runDeliveryOff(opts({ dryRun: true })).out).toContain("would remove 4 Tidegap hooks");
    expect(bytes().equals(on)).toBe(true);
    expect(existsSync(hooksDir)).toBe(true);
  });

  it("--json of on and off is one complete JSON object", () => {
    write("{}\n");
    const on = JSON.parse(runDeliveryOn(opts({ json: true })).out!);
    expect(on).toMatchObject({ ok: true, action: "on", dry_run: false, changed: true, settings: { added: ["SessionStart", "SessionEnd", "Stop", "UserPromptSubmit"], removed: 0 }, scripts: { copied: true, version: VERSION } });
    expect(on.report.state).toBe("on");
    const off = JSON.parse(runDeliveryOff(opts({ json: true })).out!);
    expect(off).toMatchObject({ ok: true, action: "off", changed: true, settings: { removed: 4 }, scripts: { removed: true } });
  });
});

describe("a settings file the settings module refuses is never forced", () => {
  const cases: Array<[string, () => void, RegExp]> = [
    ["broken JSON", () => write('{"model": '), /is not valid JSON/],
    ["comments (JSONC)", () => write('{\n  // mine\n  "model": "opus"\n}\n'), /is not valid JSON/],
    ["a lossy value", () => write('{"n": 1e3}\n'), /has a value a rewrite would change/],
    ["not UTF-8", () => write(Buffer.from([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d])), /is not UTF-8 text/],
    ["a link to a missing file", () => symlinkSync(join(tmp, "nowhere.json"), settingsPath), /is a link to a missing file/],
    ["a hooks value that is not an object", () => write('{"hooks": []}\n'), /has a "hooks" value that is not an object/],
    ["an event value that is not a list", () => write('{"hooks": {"Stop": {}}}\n'), /has a "hooks.Stop" value that is not a list/],
  ];
  for (const [name, setup, reason] of cases) {
    it(`${name}: on and off exit 1 with the reason and a fix, and write nothing`, () => {
      setup();
      const snapshot = () => (existsSync(settingsPath) ? readFileSync(settingsPath) : undefined);
      const before = snapshot();
      for (const run of [runDeliveryOn, runDeliveryOff]) {
        const res = run(opts());
        expect(res.exitCode).toBe(1);
        expect(res.err).toMatch(reason);
        expect(res.err).toMatch(/^Tidegap cannot switch delivery o(n|ff): ~\/\.claude\/settings\.json .*\. Nothing was written\.\nTo fix it, .+\.$/);
        expect(snapshot()?.equals(before!) ?? before === undefined).toBe(true);
        expect(existsSync(hooksDir)).toBe(false);
        expect(existsSync(`${settingsPath}.tidegap.bak`)).toBe(false);
      }
      expect(deliveryReport(opts())).toMatchObject({ state: "off", reason: "settings_unreadable" });
    });
  }

  it("a relative CLAUDE_CONFIG_DIR is refused with what to do", () => {
    // The one target outside the temp folder: a relative path, refused before any write; the hooks dir is still the test's.
    const res = runDeliveryOn({ ...opts(), settingsPath: join("relative-dir", "settings.json") });
    expect(res.exitCode).toBe(1);
    expect(res.err).toContain("is not a full path");
    expect(res.err).toContain("To fix it, set CLAUDE_CONFIG_DIR to a full path, or unset it");
    expect(existsSync(hooksDir)).toBe(false);
    expect(existsSync(join(process.cwd(), "relative-dir"))).toBe(false);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a read-only file: exit 1, says read-only and how to fix, file and folder unchanged", () => {
    write("{}\n");
    chmodSync(settingsPath, 0o444);
    const res = runDeliveryOn(opts());
    expect(res.exitCode).toBe(1);
    expect(res.err).toMatch(/^Tidegap cannot switch delivery on: ~\/\.claude\/settings\.json is read-only, or its folder is\. Nothing was written\.\n/);
    expect(res.err).toContain(`To fix it, make it writable (chmod u+w ${settingsPath})`);
    expect(readFileSync(settingsPath, "utf8")).toBe("{}\n");
    expect(existsSync(hooksDir)).toBe(false);
    // --json keeps the text without the lead-in.
    expect(JSON.parse(runDeliveryOn(opts({ json: true })).out!).error).toEqual({
      code: "settings_read_only",
      text: "~/.claude/settings.json is read-only, or its folder is",
      fix: `make it writable (chmod u+w ${settingsPath}), then run the command again`,
    });
    chmodSync(settingsPath, 0o644);
  });

  it("a file changed between the read and the write: exit 1, says so, the other writer's text stays, no copies left", () => {
    write("{}\n");
    let n = 0;
    hooks.beforeCommit = (path) => {
      expect(path.startsWith(tmp + sep)).toBe(true);
      writeFileSync(path, n++ === 0 ? '{"model": "theirs"}\n' : '{"model": "third"}\n');
    };
    const res = runDeliveryOn(opts());
    expect(res.exitCode).toBe(1);
    expect(res.err).toBe("Tidegap cannot switch delivery on: ~/.claude/settings.json changed while Tidegap was updating it. Nothing was written.\nTo fix it, run the command again.");
    expect(readFileSync(settingsPath, "utf8")).toBe('{"model": "theirs"}\n');
    expect(existsSync(hooksDir)).toBe(false);
    const json = JSON.parse(runDeliveryOn(opts({ json: true })).out!);
    expect(json).toMatchObject({ ok: false, error: { code: "settings_changed" } });
  });
});

describe("tidegap delivery: the state report", () => {
  beforeEach(() => write("{}\n"));

  it("off: no Tidegap hooks; on: all four and current copies", () => {
    expect(runDeliveryReport(opts()).out).toBe("Delivery: off: no Tidegap hooks in ~/.claude/settings.json\nTo fix it, run: tidegap delivery on");
    runDeliveryOn(opts());
    expect(runDeliveryReport(opts()).out).toBe(
      `Delivery: on (task notices and wakes come without the plugin)\nSettings: ~/.claude/settings.json, 4 Tidegap hooks\nScripts:  ~/.tidegap/hooks, version ${VERSION}`,
    );
  });

  it("--json is complete: state, reason, settings, scripts, cli, plugin and the four hooks", () => {
    runDeliveryOn(opts());
    const rep = JSON.parse(runDeliveryReport(opts({ json: true })).out!);
    expect(Object.keys(rep)).toEqual(["state", "reason", "reason_text", "fix", "settings", "scripts", "cli_found", "plugin_on", "hooks"]);
    expect(rep.settings).toEqual({ file: settingsPath, shown: "~/.claude/settings.json", readable: true, tidegap_hooks: 4, of: 4 });
    expect(rep.scripts).toEqual({ dir: hooksDir, shown: "~/.tidegap/hooks", state: "current", version: VERSION, cli_version: VERSION });
    expect(rep.hooks.map((h: { event: string }) => h.event)).toEqual(["SessionStart", "SessionEnd", "Stop", "UserPromptSubmit"]);
  });

  const partial: Array<[string, () => DeliveryOptions | void, string, RegExp]> = [
    ["disableAllHooks: true", () => write(`${JSON.stringify({ ...parsed(), disableAllHooks: true }, null, 2)}\n`), "hooks_disabled", /disableAllHooks is true in ~\/\.claude\/settings\.json/],
    ["a missing script copy", () => unlinkSync(join(hooksDir, "session-wake.sh")), "scripts_missing", /the script copies in ~\/\.tidegap\/hooks are missing/],
    ["copies of another version", () => writeFileSync(join(hooksDir, SCRIPTS_MANIFEST), '{"cli":"0.1.0"}\n'), "scripts_stale", /are of an older Tidegap version/],
    ["no CLI the hooks would find", () => ({ cliFound: () => false }), "no_cli", /the hooks would find no tidegap CLI/],
    ["managed settings that allow managed hooks only", () => {
      const managed = join(tmp, "managed-settings.json");
      writeFileSync(managed, '{"allowManagedHooksOnly": true}');
      return { managedSettingsPath: managed };
    }, "managed_hooks_only", /allow no user hooks/],
    ["a managed drop-in that turns all hooks off", () => {
      mkdirSync(join(tmp, "managed-settings.d"));
      writeFileSync(join(tmp, "managed-settings.d", "20-hooks.json"), '{"disableAllHooks": true}');
      writeFileSync(join(tmp, "managed-settings.d", ".30-hidden.json"), '{"disableAllHooks": false}');
      return { managedSettingsPath: join(tmp, "managed-settings.json") };
    }, "managed_hooks_only", /allow no user hooks/],
    ["three of the four hooks", () => write(`${JSON.stringify({ hooks: { ...parsed().hooks, Stop: undefined } }, null, 2)}\n`), "entries_incomplete", /holds 3 of the 4 Tidegap hooks/],
  ];
  for (const [name, setup, reason, text] of partial) {
    it(`${name}: partial with its reason, in tidegap delivery and in status --json and status`, async () => {
      runDeliveryOn(opts());
      const extra = setup() ?? {};
      const rep = deliveryReport(opts(extra));
      expect(rep).toMatchObject({ state: "partial", reason });
      expect(runDeliveryReport(opts(extra)).out).toMatch(new RegExp(`^Delivery: on, but not working: .*${text.source}`));
      const status = await runStatus({ ...statusOpts(), json: true, delivery: opts(extra) });
      expect(JSON.parse(status.rendered).delivery).toMatchObject({ state: "partial", reason });
      const line = (await runStatus({ ...statusOpts(), delivery: opts(extra) })).rendered.split("\n").find((l) => l.startsWith("Delivery:"));
      expect(line).toMatch(new RegExp(`^Delivery: {3}on, but not working: .*${text.source}.* \\(see tidegap delivery\\)$`));
    });
  }

  it("status: one Delivery line for on and off, the reason in --json, and no exit-code change", async () => {
    const off = await runStatus({ ...statusOpts(), delivery: opts() });
    expect(off.rendered).toContain("\nDelivery:   off (tidegap delivery on gives notices and wakes where the plugin is off)\n");
    runDeliveryOn(opts());
    const on = await runStatus({ ...statusOpts(), delivery: opts() });
    expect(on.exitCode).toBe(off.exitCode);
    expect(on.rendered).toContain("\nDelivery:   on (notices and wakes without the plugin)\n");
    expect(JSON.parse((await runStatus({ ...statusOpts(), json: true, delivery: opts() })).rendered).delivery).toMatchObject({ state: "on", reason: null });
  });

  it("with the full plugin on in the user settings, the report and on say both carriers deliver once", () => {
    write(`${JSON.stringify({ enabledPlugins: { "tidegap@tidegap": true } }, null, 2)}\n`);
    const on = runDeliveryOn(opts());
    expect(on.out).toContain("Plugin:   the full Tidegap plugin is on too; each notice and wake still comes once");
    const rep = deliveryReport(opts());
    expect(rep).toMatchObject({ state: "on", plugin_on: true });
    expect(runDeliveryReport(opts()).out).toContain("Plugin:   the full Tidegap plugin is on too; each notice and wake still comes once");
    write(`${JSON.stringify({ ...parsed(), enabledPlugins: { "tidegap@tidegap": false } }, null, 2)}\n`);
    expect(deliveryReport(opts()).plugin_on).toBe(false);
  });

  it("on prints a note when delivery still will not work", () => {
    const on = runDeliveryOn(opts({ cliFound: () => false }));
    expect(on.exitCode).toBe(0);
    expect(on.out).toContain("Note:     the hooks would find no tidegap CLI");
  });
});

function statusOpts() {
  return {
    home,
    db: join(home, ".tidegap", "queue.db"),
    now: new Date("2026-12-17T12:00:00.000Z"),
    platform: "darwin" as const,
    exec: () => ({ status: null }),
    creds: { claudeCodeDisabled: false },
    claudeLookup: { path: "", isExecutable: () => false, loginShell: async () => undefined },
  };
}

describe("hooksFindCli: find-cli.sh itself decides", () => {
  const finder = join(PLUGIN_HOOKS, "find-cli.sh");
  const exe = (path: string) => {
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, "#!/bin/sh\nexit 0\n");
    chmodSync(path, 0o755);
  };

  it.skipIf(process.platform === "win32")("tidegap on PATH; else the runtime with a node on PATH; else none", () => {
    const bin = join(tmp, "bin");
    mkdirSync(bin);
    expect(hooksFindCli(home, { PATH: bin }, finder)).toBe(false);
    const runtime = join(home, ".tidegap", "runtime", "cli", "dist", "index.js");
    mkdirSync(join(runtime, ".."), { recursive: true });
    writeFileSync(runtime, "");
    // The runtime without a node is not enough.
    expect(hooksFindCli(home, { PATH: bin }, finder)).toBe(false);
    exe(join(bin, "node"));
    expect(hooksFindCli(home, { PATH: bin }, finder)).toBe(true);
    // TIDEGAP_RUNTIME_DIR moves the runtime.
    expect(hooksFindCli(home, { PATH: bin, TIDEGAP_RUNTIME_DIR: join(tmp, "elsewhere") }, finder)).toBe(false);
    const other = join(tmp, "other-bin");
    exe(join(other, "tidegap"));
    expect(hooksFindCli(join(tmp, "empty-home"), { PATH: other }, finder)).toBe(true);
  });
});
