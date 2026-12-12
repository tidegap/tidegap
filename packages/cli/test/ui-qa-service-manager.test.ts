import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { loadEnvFileIntoProcess } from "../src/commands/env-file.js";
import { QA_SERVICE_MANAGER_ENV, qaServiceManager } from "../src/ui/qa-service-manager.js";

const REAL = userInfo().homedir;

describe("qaServiceManager: the QA seam's guard", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  const isolated = () => {
    const d = mkdtempSync(join(tmpdir(), "tidegap-qa-sm-"));
    dirs.push(d);
    return d;
  };

  it("is off without the variable, whatever the HOME", () => {
    expect(qaServiceManager({}, REAL, REAL)).toBeNull();
    expect(qaServiceManager({}, isolated(), REAL)).toBeNull();
  });

  it("a production start (HOME = the real home, or a folder that holds it) cannot switch it on: the start refuses", () => {
    const env = { [QA_SERVICE_MANAGER_ENV]: "0" };
    expect(() => qaServiceManager(env, REAL, REAL)).toThrow(/works only with an isolated HOME/);
    expect(() => qaServiceManager(env, `${REAL}/`, REAL)).toThrow(/isolated HOME/);
    expect(() => qaServiceManager(env, join(REAL, "a", ".."), REAL)).toThrow(/isolated HOME/);
    expect(() => qaServiceManager(env, join(REAL, ".."), REAL)).toThrow(/isolated HOME/);
    expect(() => qaServiceManager(env, "/", REAL)).toThrow(/isolated HOME/);
  });

  it("the settings file cannot switch it on: a value loaded from ~/.config/tidegap/env is ignored, real HOME or not", () => {
    const home = isolated();
    const envFile = join(home, "env");
    writeFileSync(envFile, `${QA_SERVICE_MANAGER_ENV}=0\n`);
    const env: NodeJS.ProcessEnv = {};
    const saved = { ...process.env };
    try {
      delete process.env[QA_SERVICE_MANAGER_ENV];
      loadEnvFileIntoProcess(envFile);
      expect(process.env[QA_SERVICE_MANAGER_ENV]).toBe("0");
      Object.assign(env, process.env);
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
    }
    expect(qaServiceManager(env, home, REAL)).toBeNull();
    // Before the fix this threw, and `tidegap ui` would not start.
    expect(qaServiceManager(env, REAL, REAL)).toBeNull();
  });

  it("a QA home under the real home (the perf harness's run folder) is isolated", () => {
    expect(qaServiceManager({ [QA_SERVICE_MANAGER_ENV]: "0" }, join(REAL, "qa-run", "home"), REAL)).not.toBeNull();
  });

  it("in an isolated HOME it answers like a service manager: not loaded, then loaded after bootstrap, with its delay", async () => {
    const qa = qaServiceManager({ [QA_SERVICE_MANAGER_ENV]: "20" }, isolated(), REAL)!;
    expect(qa).not.toBeNull();
    expect((await qa.check("launchctl", ["print", "gui/501/com.tidegap.tick"])).status).toBe(113);
    const started = Date.now();
    expect((await qa.exec("launchctl", ["bootstrap", "gui/501", "/x.plist"])).status).toBe(0);
    expect(Date.now() - started).toBeGreaterThanOrEqual(15);
    expect(qa.loaded).toBe(true);
    const print = await qa.check("launchctl", ["print", "gui/501/com.tidegap.tick"]);
    expect(print.status).toBe(0);
    expect(print.stdout).toContain("last exit code = 0");
    expect((await qa.check("systemctl", ["--user", "is-active", "tidegap-tick.timer"])).status).toBe(0);
    await qa.exec("launchctl", ["bootout", "gui/501/com.tidegap.tick"]);
    expect(qa.loaded).toBe(false);
  });

  it("a path that only starts with the real home's name is not inside it", () => {
    expect(qaServiceManager({ [QA_SERVICE_MANAGER_ENV]: "0" }, `${REAL}-qa`, REAL)).not.toBeNull();
  });
});
