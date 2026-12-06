/**
 * The bundles hold no character above U+00FF (`scripts/bundle.mjs`), yet the CLI prints the same text: these outputs,
 * with characters such as `—`, `…`, `–` and emoji, are byte for byte what the 0.32.0 build printed in an empty HOME.
 * Needs `pnpm build` first.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const golden = JSON.parse(readFileSync(join(cliRoot, "test/fixtures/latin1-output.golden.json"), "utf8")) as Record<string, { status: number; stdout: string; stderr: string }>;

describe("CLI output with characters above U+00FF", () => {
  for (const [command, expected] of Object.entries(golden)) {
    it(`tidegap ${command} prints what the 0.32.0 build printed`, () => {
      expect(/[^\0-\xff]/.test(expected.stdout)).toBe(true);
      const home = mkdtempSync(join(process.env.TIDEGAP_TEST_TMP_ROOT || tmpdir(), "tidegap-latin1-"));
      try {
        // Node 22 warns on stderr when the ledger opens with node:sqlite: a runtime note, not the CLI's output.
        const env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home, TZ: "UTC", TIDEGAP_USAGE: "off", NO_COLOR: "1", NODE_NO_WARNINGS: "1" };
        const r = spawnSync(process.execPath, [join(cliRoot, "dist/index.js"), ...command.split(" ")], { env, encoding: "utf8", cwd: home });
        expect({ status: r.status, stdout: r.stdout, stderr: r.stderr }).toEqual(expected);
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    });
  }
});
