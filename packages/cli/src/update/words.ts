/**
 * Every sentence `tidegap update` prints. One file, so the wording stays
 * the same across the kinds and a test can match a sentence by its function.
 */

import type { InstallKind } from "./install-kind.js";

const CLI = "@tidegap/cli";

export const words = {
  // `tidegap update --check`
  checkOff: "The update check is off (TIDEGAP_UPDATE_CHECK=off or DO_NOT_TRACK=1). Run tidegap update to ask npm for the newest version.",
  checkBusy: "Another update check is running. Try again in a few seconds.",
  checkFailed: (error: string) => `The registry did not answer (${error}). Try again later.`,
  newer: (latest: string, installed: string, step: string) => `Tidegap ${latest} is out; this copy is ${installed}. ${step}`,
  current: (installed: string) => `Tidegap ${installed} is the newest version.`,

  // The copies
  copies: (running: string, service: string) => `This command runs ${running}; the services run ${service}. The update targets the services' copy.`,
  copyLine: (kind: InstallKind, path: string) => `${kindName(kind)} at ${path}`,
  serviceRefused: (service: string, step: string) => `The services run ${service}, which tidegap update cannot update. ${step}`,

  // The kinds that only print
  npx: `npx fetches the newest version on the next npx -y ${CLI}@latest run; nothing to install. For a stable copy, install it once: npm install -g ${CLI}.`,
  source: (path: string) => `This copy is a source checkout at ${path}. Update it with: git pull && pnpm build.`,
  unknown: (path: string) => `This copy is at ${path}. Tidegap cannot tell how it was installed, so it installs nothing. Update it with the tool that installed it.`,
  runtime: (path: string) =>
    `The services run the runtime folder at ${path}. tidegap update does not update the runtime folder in this version: reinstall it with the Mac app's installer or the install script.`,
  hints: [
    "Claude Code plugin: claude plugin update tidegap.",
    "OpenClaw plugin: openclaw plugins update.",
    "Python package: pip install -U tidegap.",
  ],

  // The installing kinds
  noNpm: (node: string) => `No npm next to ${node}. Run tidegap install from the copy you want the services to run, then tidegap update.`,
  noPnpm: "pnpm is not on PATH. Install pnpm, or update with pnpm add -g @tidegap/cli.",
  noTarget: (error: string) => `npm could not tell the newest version (${error}). Check the network and npm's registry setting, then try again.`,
  notNewer: (installed: string, latest: string) => `Tidegap ${installed} is installed; the newest version is ${latest}. Nothing to install.`,
  notVisible: (version: string) => `npm cannot see ${CLI}@${version} with your npm settings (registry or mirror). Nothing was installed.`,
  updateBusy: "Another Tidegap update is running (in a terminal or the page). Wait for it to end, then try again.",
  taskRunning: "A task is running. Run tidegap update again after it ends.",
  packFailed: (version: string, error: string) => `Could not keep a backup of ${version} (npm pack: ${error}). Nothing was installed.`,
  stageFailed: (error: string) => `The new version did not install in a staging folder (${error}). Nothing was installed.`,
  auditFailed: (error: string) => `npm audit signatures failed for the new version (${error}). Nothing was installed.`,
  installFailed: (error: string) => `The install failed (${error}).`,
  selfTestFailed: (check: string, error: string) => `The new version failed its check: ${check} (${error}).`,
  rolledBack: (version: string) => `Reinstalled ${version} from the backup; tidegap --version prints ${version}.`,
  backupKept: (version: string, command: string) => `Kept a backup of ${version}. If the install stops halfway, reinstall it with: ${command}`,
  rollbackFailed: (version: string, command: string) => `The backup of ${version} did not reinstall. Reinstall it with the network on: ${command}`,
  stopped: (step: string, error: string) => `The update stopped at the ${step} step (${error}).`,
  crashed: (error: string) => `tidegap update stopped with an error (${error}). Run tidegap update --repair, then tidegap update again.`,
  installed: (version: string, packages: string) => `Installed ${packages} ${version}.`,
  servicesMoved: (old: string, now: string) =>
    `The services still start ${old}; the new copy is ${now}. Run tidegap install once to point them at the new copy.`,

  // The runtime folder (KTD7)
  noRuntime: (folder: string) => `No runtime folder at ${folder}; nothing to update or repair.`,
  notRuntime: (copy: string) => `--rollback and --repair work on the runtime folder; the services run ${copy}.`,
  sdkNoRecord: (sdk: string, version: string) =>
    `The runtime has ${sdk}, but ${CLI} ${version} records no tested version of it (tidegap.testedSdks). Nothing was changed. Keep this version until a release records it, or reinstall the runtime folder with the Mac app's installer or the install script.`,
  layoutFailed: (error: string) => `Could not lay out the new runtime folder (${error}). Nothing was changed.`,
  rebuildFailed: (error: string) => `npm rebuild reported a failure (${error}); the self-test decides whether the new version runs.`,
  sdkFailed: (sdk: string, error: string) => `The new version failed its check: import ${sdk} (${error}).`,
  runtimeKept: (version: string) => `The runtime folder keeps ${version}; tidegap --version prints ${version}.`,
  runtimeUpdated: (version: string, old: string) => `Updated the runtime folder to ${version}; ${old} stays as cli.prev (tidegap update --rollback swaps it back).`,
  postCheckFailed: (version: string, error: string) => `The swapped-in ${version} did not start (${error}).`,
  swapFailed: (error: string, version: string) => `The swap stopped (${error}); the runtime folder holds ${version}.`,
  swappedBack: (version: string) => `Swapped ${version} back into the runtime folder; tidegap --version prints ${version}.`,
  swapBackFailed: (folder: string) => `The runtime folder could not be swapped back. Run npx -y ${CLI} update --repair, or reinstall the runtime folder at ${folder}.`,
  noPrevious: "No earlier version is kept in the runtime folder (cli.prev); nothing to roll back.",
  rolledBackRuntime: (version: string, other: string) => `Rolled the runtime folder back to ${version}; ${other} stays as cli.prev (tidegap update --rollback swaps again).`,
  repaired: (version: string) => `Repaired an interrupted update: the runtime folder holds ${version}.`,
  nothingToRepair: (version: string) => `Nothing to repair: the runtime folder holds ${version}.`,
  runtimeBroken: (folder: string) => `The runtime folder at ${folder} is not whole and no kept copy can replace it. Reinstall it with the Mac app's installer or the install script.`,

  // The services (KTD9)
  tickNext: "The tick loads this version on its next run.",
  listenerRestarted: "Restarted the channels listener.",
  listenerFailed: (error: string) => `The channels listener did not restart (${error}); it runs the old version until it restarts.`,
  dispatcherStopped: (pid: number) => `Stopped the page's dispatcher (pid ${pid}); start it again on the page.`,
  dispatcherOld: (pid: number) => `The dispatcher with pid ${pid} runs the old version; stop it and start it again on the page.`,
  uiRestart: "A running tidegap ui serves the old version until it restarts; the Mac app replaces it by itself.",
  mcpRestart: "Restart each MCP host (Claude Code, Cursor, Claude Desktop) to load the new @tidegap/mcp.",
  reloadPending: "launchd still runs an older tick agent: run tidegap install after the running task ends.",
  windowsServices: "Windows has no Tidegap service unit, so nothing was restarted. A scheduled tick loads the new version on its next run; restart a running tidegap channels serve by hand.",
};

/** The kind's name in a sentence. */
function kindName(kind: InstallKind): string {
  switch (kind) {
    case "npm-global":
      return "the npm global copy";
    case "pnpm-global":
      return "the pnpm global copy";
    case "npx":
      return "the npx copy";
    case "runtime":
      return "the runtime folder";
    case "source":
      return "the source checkout";
    case "unknown":
      return "a copy of unknown origin";
  }
}

/** The one step that updates a copy of this kind. */
export function stepFor(kind: InstallKind): string {
  switch (kind) {
    case "npm-global":
    case "pnpm-global":
      return "Run tidegap update.";
    case "npx":
      return `Run npx -y ${CLI}@latest.`;
    case "runtime":
      return "Run tidegap update.";
    case "source":
      return "Run git pull && pnpm build in the checkout.";
    case "unknown":
      return "Update it with the tool that installed it.";
  }
}
