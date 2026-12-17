/**
 * The Claude Code settings module: the path, the read, the shape-keeping
 * write and its guards. Only temp settings files are touched; each test
 * proves its target is inside its own temp folder first.
 */

import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { claudeSettingsPath, commitClaudeSettings, formatClaudeSettings, readClaudeSettings, shownSettingsPath } from "../src/claude-settings.js";
import { inspectStatusline, registerHook, removeHook } from "../src/commands/statusline-setup.js";

const BOM = "\uFEFF";

describe("Claude settings module", () => {
  let dir: string;
  let path: string;

  /** The file at `p` is inside this test's temp folder, so a write cannot reach a real settings file. */
  const inside = (p: string) => expect(resolve(p).startsWith(`${dir}${sep}`)).toBe(true);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-claude-settings-"));
    mkdirSync(join(dir, ".claude"));
    path = join(dir, ".claude", "settings.json");
    inside(path);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** Change one key through the module and return the file's text. */
  const change = (key: string, value: unknown) => {
    const read = readClaudeSettings(path);
    expect(commitClaudeSettings(read, { ...read.settings, [key]: value })).toBeDefined();
    return readFileSync(path, "utf8");
  };

  describe("path", () => {
    it("~/.claude/settings.json under the home; CLAUDE_CONFIG_DIR moves it", () => {
      expect(claudeSettingsPath("/h", {})).toBe(join("/h", ".claude", "settings.json"));
      expect(claudeSettingsPath("/h", { CLAUDE_CONFIG_DIR: "" })).toBe(join("/h", ".claude", "settings.json"));
      expect(claudeSettingsPath("/h", { CLAUDE_CONFIG_DIR: "/alt/claude" })).toBe(join("/alt/claude", "settings.json"));
      expect(claudeSettingsPath("/h", { CLAUDE_CONFIG_DIR: "/alt/claude/" })).toBe(join("/alt/claude", "settings.json"));
    });

    it("a CLAUDE_CONFIG_DIR that is not a full path is refused, not resolved against the working folder", () => {
      for (const value of ["rel/claude", "~/.claude-alt"]) {
        const target = claudeSettingsPath("/h", { CLAUDE_CONFIG_DIR: value });
        expect(target).toBe(join(value, "settings.json"));
        const read = readClaudeSettings(target);
        expect(read).toEqual({ path: target, reason: "is not a full path (CLAUDE_CONFIG_DIR must name a full path)" });
        expect(registerHook({ launcher: ["/x/node", "/x/index.js"], settingsPath: target })).toMatchObject({ ok: false, result: "unreadable" });
        expect(() => commitClaudeSettings({ path: target, settings: {} }, { a: 1 })).toThrow();
        expect(existsSync(value.split("/")[0]!)).toBe(false);
      }
    });

    it("messages name the file as written: under the home as ~/..., else as it is", () => {
      expect(shownSettingsPath(join("/h", ".claude", "settings.json"), "/h")).toBe("~/.claude/settings.json");
      expect(shownSettingsPath(join("/h", "alt", "settings.json"), "/h")).toBe("~/alt/settings.json");
      expect(shownSettingsPath(join("/hx", "settings.json"), "/h")).toBe(join("/hx", "settings.json"));
      expect(shownSettingsPath(join("/alt", "settings.json"), "/h")).toBe(join("/alt", "settings.json"));
    });

    it("CLAUDE_CONFIG_DIR set: the statusline hook reads and writes settings.json under it", () => {
      const config = join(dir, "alt-config");
      const target = claudeSettingsPath(join(dir, "home"), { CLAUDE_CONFIG_DIR: config });
      expect(target).toBe(join(config, "settings.json"));
      inside(target);
      mkdirSync(join(dir, "bin"));
      const launcher = [join(dir, "bin", "node"), join(dir, "bin", "index.js")];
      for (const p of launcher) writeFileSync(p, "");
      expect(registerHook({ launcher, settingsPath: target })).toMatchObject({ ok: true, result: "registered" });
      expect(inspectStatusline(target).state).toBe("connected");
      expect(readdirSync(dir).sort()).toEqual([".claude", "alt-config", "bin"]);
      expect(readdirSync(join(dir, ".claude"))).toEqual([]);
    });

    it("the default path follows CLAUDE_CONFIG_DIR in the process environment", () => {
      const config = join(dir, "env-config");
      process.env.CLAUDE_CONFIG_DIR = config;
      try {
        expect(claudeSettingsPath()).toBe(join(config, "settings.json"));
        inside(claudeSettingsPath());
      } finally {
        delete process.env.CLAUDE_CONFIG_DIR;
      }
    });
  });

  describe("shape", () => {
    it("a BOM, CRLF, no final newline and a four-space indent survive a change of one key (AE4, in part)", () => {
      const before = `${BOM}{\r\n    "model": "opus",\r\n    "env": {\r\n        "A": "1"\r\n    }\r\n}`;
      writeFileSync(path, before);
      const after = change("model", "fable");
      expect(after).toBe(`${BOM}{\r\n    "model": "fable",\r\n    "env": {\r\n        "A": "1"\r\n    }\r\n}`);
      writeFileSync(path, before);
      expect(change("model", "opus")).toBe(before);
    });

    it("a plain LF file with a final newline and a two-space indent comes back in the same shape", () => {
      const before = `{\n  "model": "opus",\n  "hooks": {\n    "Stop": []\n  }\n}\n`;
      writeFileSync(path, before);
      expect(change("model", "opus")).toBe(before);
      expect(change("model", "fable")).toBe(before.replace("opus", "fable"));
    });

    it("a tab indent stays; a file with no indented line takes two spaces", () => {
      expect(formatClaudeSettings({ a: { b: 1 } }, `{\n\t"a": 1\n}\n`)).toBe(`{\n\t"a": {\n\t\t"b": 1\n\t}\n}\n`);
      expect(formatClaudeSettings({ a: 1 }, `{"a":0}`)).toBe(`{\n  "a": 1\n}`);
    });

    it("a new file: LF, two spaces, a final newline", () => {
      expect(formatClaudeSettings({ a: 1 })).toBe(`{\n  "a": 1\n}\n`);
      rmSync(path, { force: true });
      expect(change("a", 1)).toBe(`{\n  "a": 1\n}\n`);
    });

    it("a line break inside a value stays escaped under CRLF", () => {
      writeFileSync(path, `{\r\n  "a": 1\r\n}\r\n`);
      const after = change("cmd", "one\ntwo");
      expect(after).toBe(`{\r\n  "a": 1,\r\n  "cmd": "one\\ntwo"\r\n}\r\n`);
      expect(readClaudeSettings(path).settings).toEqual({ a: 1, cmd: "one\ntwo" });
    });
  });

  describe("refusals", () => {
    it("comments, a JSON array and broken JSON are refused with a reason; the file and its folder stay", () => {
      for (const [raw, reason] of [
        ['{\n  // mine\n  "a": 1\n}\n', "is not valid JSON"],
        ["[1, 2]", "is not a JSON object"],
        ['{"a": ', "is not valid JSON"],
      ] as const) {
        writeFileSync(path, raw);
        const read = readClaudeSettings(path);
        expect(read).toEqual({ path, raw, reason });
        expect(registerHook({ launcher: ["/x/node", "/x/index.js"], settingsPath: path })).toMatchObject({ ok: false, result: "unreadable" });
        expect(removeHook({ settingsPath: path })).toMatchObject({ ok: false, result: "unreadable" });
        expect(readFileSync(path, "utf8")).toBe(raw);
        expect(readdirSync(join(dir, ".claude"))).toEqual(["settings.json"]);
      }
    });

    it("a value a rewrite would change is refused: a duplicate key, 1e3, 1.0, a big integer, a key that is a number", () => {
      for (const raw of ['{"a": 1, "a": 2}', '{"n": 1e3}', '{"n": 1.0}', '{"n": 12345678901234567890}', '{"b": 1, "1": 2}']) {
        writeFileSync(path, raw);
        expect(readClaudeSettings(path)).toEqual({ path, raw, reason: "has a value a rewrite would change (a duplicate key, a number such as 1e3 or 1.0, or a key that is a number)" });
        expect(registerHook({ launcher: ["/x/node", "/x/index.js"], settingsPath: path })).toMatchObject({ ok: false, result: "unreadable" });
        expect(readFileSync(path, "utf8")).toBe(raw);
        expect(readdirSync(join(dir, ".claude"))).toEqual(["settings.json"]);
      }
    });

    it("named losses that keep every value: a \\u escape, an inline array, mixed line ends", () => {
      writeFileSync(path, `{\r\n  "a": "\\u00e9",\n  "b": [1, 2]\n}\n`);
      expect(readClaudeSettings(path).reason).toBeUndefined();
      expect(change("c", true)).toBe(`{\r\n  "a": "\u00e9",\r\n  "b": [\r\n    1,\r\n    2\r\n  ],\r\n  "c": true\r\n}\r\n`);
    });

    it("an empty file and one of spaces are not valid JSON; {} is an empty object", () => {
      for (const raw of ["", "  \n"]) {
        writeFileSync(path, raw);
        expect(readClaudeSettings(path)).toEqual({ path, raw, reason: "is not valid JSON" });
      }
      writeFileSync(path, "{}");
      expect(change("a", 1)).toBe(`{\n  "a": 1\n}`);
    });

    it("a file that is not UTF-8 is refused, not rewritten with replacement characters", () => {
      const bytes = Buffer.from([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d]);
      writeFileSync(path, bytes);
      expect(readClaudeSettings(path)).toEqual({ path, reason: "is not UTF-8 text" });
      expect(registerHook({ launcher: ["/x/node", "/x/index.js"], settingsPath: path })).toMatchObject({ ok: false, result: "unreadable" });
      expect(readFileSync(path).equals(bytes)).toBe(true);
    });

    it("a link to a missing file is refused: the link stays a link, its target is not made", () => {
      const gone = join(dir, "dotfiles", "settings.json");
      inside(gone);
      symlinkSync(gone, path);
      expect(readClaudeSettings(path)).toEqual({ path, reason: "is a link to a missing file" });
      expect(registerHook({ launcher: ["/x/node", "/x/index.js"], settingsPath: path })).toMatchObject({ ok: false, result: "unreadable" });
      expect(lstatSync(path).isSymbolicLink()).toBe(true);
      expect(existsSync(join(dir, "dotfiles"))).toBe(false);
    });

    it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a read-only file is refused with EACCES; nothing is written beside it", () => {
      writeFileSync(path, `{"a": 1}`);
      chmodSync(path, 0o444);
      const read = readClaudeSettings(path);
      expect(() => commitClaudeSettings(read, { a: 2 })).toThrow(expect.objectContaining({ code: "EACCES" }));
      expect(readFileSync(path, "utf8")).toBe(`{"a": 1}`);
      expect(readdirSync(join(dir, ".claude"))).toEqual(["settings.json"]);
    });

    it("a BOM is not a parse error", () => {
      writeFileSync(path, `${BOM}{"a": 1}`);
      expect(readClaudeSettings(path).settings).toEqual({ a: 1 });
    });

    it("a file changed between the read and the commit is refused, and keeps the change", () => {
      writeFileSync(path, `{"a": 1}`);
      const read = readClaudeSettings(path);
      writeFileSync(path, `{"a": 2}`);
      expect(commitClaudeSettings(read, { a: 3 })).toBeUndefined();
      expect(readFileSync(path, "utf8")).toBe(`{"a": 2}`);
      const absent = readClaudeSettings(join(dir, ".claude", "none.json"));
      writeFileSync(join(dir, ".claude", "none.json"), "{}");
      expect(commitClaudeSettings(absent, { a: 3 })).toBeUndefined();
    });
  });

  describe("write guards", () => {
    it("a symlinked settings file: the target changes, the link stays, the backup sits beside the target", () => {
      const real = join(dir, "dotfiles", "settings.json");
      mkdirSync(join(dir, "dotfiles"));
      inside(real);
      writeFileSync(real, `{\n    "a": 1\n}`);
      symlinkSync(real, path);
      const read = readClaudeSettings(path);
      expect(commitClaudeSettings(read, { a: 2 })).toEqual({ backup: `${realpathSync(real)}.tidegap.bak` });
      expect(lstatSync(path).isSymbolicLink()).toBe(true);
      expect(readFileSync(real, "utf8")).toBe(`{\n    "a": 2\n}`);
      expect(readFileSync(`${real}.tidegap.bak`, "utf8")).toBe(`{\n    "a": 1\n}`);
    });

    it("a rewrite keeps the file's mode and leaves no lock or temp file", () => {
      writeFileSync(path, `{"a": 1}`);
      chmodSync(path, 0o600);
      expect(change("a", 2)).toBe(`{\n  "a": 2\n}`);
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(readdirSync(join(dir, ".claude")).sort()).toEqual(["settings.json", "settings.json.tidegap.bak"]);
    });

    it("a missing file is created with no backup", () => {
      const read = readClaudeSettings(path);
      expect(read).toEqual({ path, settings: {} });
      expect(commitClaudeSettings(read, { a: 1 })).toEqual({});
      expect(readdirSync(join(dir, ".claude"))).toEqual(["settings.json"]);
    });
  });
});
