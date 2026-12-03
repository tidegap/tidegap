/**
 * `tidegap ui` reads its grid keys again when the env file changes: a key
 * written after the server started is used by the next forecast and region
 * read, without a restart.
 */

import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { GridFeedCredentials } from "@tidegap/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** The credentials of each feed the page server built; every feed is the mock, so nothing leaves the machine. */
const built = vi.hoisted(() => [] as GridFeedCredentials[]);
vi.mock("@tidegap/core", async (importOriginal) => {
  const core = await importOriginal<typeof import("@tidegap/core")>();
  return {
    ...core,
    buildDefaultGridFeed: (credentials: GridFeedCredentials = {}) => {
      built.push({ ...credentials });
      return core.mockGridFeed();
    },
  };
});

const { envFilePath, loadEnvFileIntoProcess } = await import("../src/commands/env-file.js");
const { liveGridCredentials, startUi } = await import("../src/commands/ui.js");

/** The grid key variables: a key exported in the developer's shell must not reach these tests. */
const GRID_VARS = ["TIDEGAP_ELECTRICITY_MAPS_API_KEY", "TIDEGAP_EIA_API_KEY", "TIDEGAP_ENTSOE_SECURITY_TOKEN", "WATTTIME_USERNAME", "WATTTIME_PASSWORD"];

describe("tidegap ui: grid keys added after the start", () => {
  beforeEach(() => {
    for (const k of GRID_VARS) vi.stubEnv(k, undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(envFilePath(), { force: true });
    // Drop the keys the file put into this process.
    loadEnvFileIntoProcess();
    built.length = 0;
  });

  it("the next forecast and region read use a key written to the env file after the start", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tidegap-ui-grid-"));
    const { server, link } = await startUi({ db: join(dir, "queue.db"), stateDir: dir, port: 0, region: "US-CAL-CISO", open: false });
    const auth = { authorization: `Bearer ${link.split("#token=")[1]!}` };
    const get = async (path: string) => (await fetch(`${server.url}api/${path}`, { headers: auth })).json() as Promise<Record<string, any>>;
    try {
      expect((await get("forecast?region=US-CAL-CISO&hours=24")).source).toBeDefined();
      expect((await get("settings/region")).dataSource.live).toBe(false);
      const before = built.length;
      // No change to the file: the feed is not built again.
      await get("forecast?region=US-CAL-CISO&hours=24");
      expect(built.length).toBe(before);
      expect(built.at(-1)?.eiaApiKey).toBeUndefined();

      mkdirSync(join(envFilePath(), ".."), { recursive: true });
      writeFileSync(envFilePath(), "TIDEGAP_EIA_API_KEY=eia-fixture-key\n");
      await get("forecast?region=US-CAL-CISO&hours=24");
      expect(built.at(-1)?.eiaApiKey).toBe("eia-fixture-key");
      expect((await get("settings/region")).dataSource.live).toBe(true);
    } finally {
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("follows a changed key, and drops the keys of an env file that moved into a folder macOS guards", () => {
    const home = mkdtempSync(join(tmpdir(), "tidegap-ui-grid-home-"));
    const guard = { home, platform: "darwin" as const };
    const dir = join(home, ".config", "tidegap");
    const env = join(dir, "env");
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(env, "TIDEGAP_EIA_API_KEY=eia-first\n");
      const live = liveGridCredentials(guard);
      expect(live.credentials().eiaApiKey).toBe("eia-first");

      writeFileSync(env, "TIDEGAP_EIA_API_KEY=eia-second-key\n");
      expect(live.credentials().eiaApiKey).toBe("eia-second-key");

      // The file now links into ~/Documents: it is not read, and the key it set is not used.
      mkdirSync(join(home, "Documents"));
      renameSync(env, join(home, "Documents", "env"));
      symlinkSync(join(home, "Documents", "env"), env);
      expect(live.credentials().eiaApiKey).toBeUndefined();
      expect(process.env.TIDEGAP_EIA_API_KEY).toBeUndefined();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
