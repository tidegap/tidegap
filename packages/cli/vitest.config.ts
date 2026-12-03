import { configDefaults, defineConfig } from "vitest/config";

/**
 * Test files that start real processes and time their signals: they run
 * after every other test file of this package, one at a time in their own
 * fork, so this package's other files do not stretch the bounds they
 * measure. Other packages' tests (`pnpm test` at the root) may still run
 * beside them.
 */
const ALONE = ["test/handoff-wake-process.test.ts"];

export default defineConfig({
  test: {
    // Every test file runs against a temp home dir, never the real one.
    // One temp root per run, removed at teardown even if a worker crashed.
    globalSetup: ["../../scripts/test/vitest-temp-root.mjs"],
    setupFiles: ["./test/hermetic-home.ts"],
    projects: [
      { extends: true, test: { name: "cli", exclude: [...configDefaults.exclude, ...ALONE] } },
      { extends: true, test: { name: "cli-alone", include: ALONE, pool: "forks", fileParallelism: false, sequence: { groupOrder: 1 } } },
    ],
  },
});
