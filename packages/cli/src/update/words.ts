/**
 * Every sentence `tidegap update` prints. One file, so the wording stays
 * the same across the kinds and a test can match a sentence by its function.
 */

import type { InstallKind } from "./install-kind.js";
import { liveRunsLine, type LiveWork } from "../run/live-work.js";
import { pageWords } from "./page-words.js";

export { stepFor } from "./page-words.js";

const CLI = "@tidegap/cli";

export const words = {
  ...pageWords,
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
  liveWork: (work: LiveWork | undefined) => {
    if (work?.why === "runs") return `${liveRunsLine(work.ids)} Nothing changed. Run tidegap update again when no task runs; tidegap status shows the live runs, and tidegap jobs pause holds a job back.`;
    if (work?.why === "ledger") return `Tidegap cannot read its ledger (${work.error}), so it cannot tell whether a task runs. Nothing changed. Run tidegap update again when tidegap status reads it.`;
    return "A tick is at work now. Nothing changed. Run tidegap update again in a minute.";
  },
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
  rebuildFailed: (error: string) => `npm rebuild failed before the check (${error}).`,
  rebuildPackage: (pkg: string) => `npm rebuild could not build ${pkg} before the check.`,
  sqliteBuiltIn: "An optional native module was not built for this Node; Tidegap uses the built-in SQLite.",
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
  dispatcherOld: (pid: number) =>
    `Process ${pid} is recorded as the page's dispatcher, but Tidegap cannot prove that it is, so it did not stop it. Look at it with ps -p ${pid}. If it is tidegap tick --daemon, it may run the old version: stop it with kill ${pid}, then start it again on the page.`,
  uiRestart: "A running tidegap ui serves the old version until it restarts; the Mac app replaces it by itself.",
  mcpRestart: "Restart each MCP host (Claude Code, Cursor, Claude Desktop) to load the new @tidegap/mcp.",
  reloadPending: "launchd still runs an older tick agent: run tidegap install after the running task ends.",
  // The release archives: the Mac app and the extension (KTD10-KTD13)
  noHashes: (version: string) =>
    `Tidegap ${version} carries no SHA-256 hashes of the release archives, so it cannot check a download. Nothing was replaced. Releases that attach the archives carry the hashes: when tidegap update installs one, run this command again.`,
  archiveNoUrl: (version: string) => `Tidegap ${version} is not a release version, so it has no release archives. Nothing was replaced.`,
  notAttached: (what: string, version: string) => `The ${what} archive for ${version} is not attached to the GitHub release yet. Nothing was replaced. Try again later.`,
  downloadFailed: (what: string, detail: string) => `The download of the ${what} archive failed (${detail}). Nothing was replaced. Try again later.`,
  hashMismatch: (what: string) =>
    `The ${what} archive does not match the SHA-256 that this Tidegap package records. Nothing was replaced. Do not install it by hand; report it at https://github.com/tidegap/tidegap/issues.`,
  archiveBad: (what: string, reason: string) => `The ${what} archive is not safe to install (${reason}). Nothing was replaced.`,
  unpackFailed: (what: string, error: string) => `The ${what} archive did not unpack (${error}). Nothing was replaced.`,
  wrongVersion: (what: string, found: string, version: string) => `The ${what} archive holds version ${found}, not ${version}. Nothing was replaced.`,
  // The Mac app
  appMacOnly: "The Mac app updates only on macOS. Nothing changed. Run tidegap update --app on the Mac.",
  noApp: (bundle: string, backup: boolean) =>
    backup
      ? `No Mac app at ${bundle}, but an earlier update left the app at ${bundle}.prev. Nothing was replaced. Rename ${bundle}.prev to ${bundle}, then run tidegap update --app again.`
      : `No Mac app at ${bundle}. Nothing was replaced. Install the app first; after that, tidegap update --app updates it.`,
  appCurrent: (installed: string, bundle: string, cli: string, runs: string | undefined) =>
    `Mac app ${installed} is installed at ${bundle}; the CLI is ${cli}${installed === cli ? "" : ", an older version"}. Nothing to install.${runs ? ` The app that runs is still ${runs}: quit it from its menu, then open it again.` : ""}`,
  appNotYours: (bundle: string) =>
    `Tidegap can replace only an app that you own, in a folder that you can write, and ${bundle} is not one. Nothing was replaced. Move the app to ~/Applications, open it once, then run tidegap update --app again.`,
  notTheApp: (bundle: string) => `${bundle} is not the Tidegap app (its bundle id is not com.tidegap.mac). Nothing was replaced.`,
  quarantined: (path: string) =>
    `macOS marks ${path} as downloaded (the com.apple.quarantine attribute), so the app would ask before it opens. Tidegap does not remove that mark. Nothing was replaced. Install the app with the steps of the Mac app's README.`,
  appCannotTell: (bundle: string) => `Tidegap could not tell whether the app at ${bundle} runs (ps did not answer). Nothing was replaced. Quit the app, then try again.`,
  appRunningUnrecorded: (bundle: string) =>
    `The app at ${bundle} runs but did not record its process (an app older than this update). Nothing was replaced. Quit the app from its menu, then run tidegap update --app again.`,
  appDidNotQuit: (pid: number) => `The Mac app (pid ${pid}) did not quit within 10 seconds. Nothing was replaced. Quit it from its menu, then run tidegap update --app again.`,
  appCameBack: (bundle: string) => `The Mac app quit, but the app at ${bundle} was opened again before the swap. Nothing was replaced. Quit it from its menu, then run tidegap update --app again.`,
  appQuitUnknown: (bundle: string, again: string) => `Tidegap asked the Mac app to quit but could not tell whether it did (ps did not answer). Nothing was replaced: ${bundle} holds the earlier app${again}. Run tidegap update --app again later.`,
  appStageFailed: (error: string, dir: string) => `Tidegap could not move the new app into ${dir} (${error}). Nothing was replaced, and the app was not quit.`,
  // `again`: how the earlier app opened again (one of the four lines below), or "" when it did not run before.
  appSwapFailed: (error: string, bundle: string, again: string) =>
    `The swap of the Mac app stopped (${error}). Nothing was replaced: ${bundle} holds the earlier app${again}. Run tidegap update --app again later.`,
  againOpen: ", and it is open again",
  againStopped: ", but it did not stay open: open it yourself",
  againRefused: (reason: string) => `, but macOS did not open it (${reason}): open it yourself`,
  againUnknown: ", but Tidegap could not tell whether it is open: if it is not, open it yourself",
  appSwapBroken: (error: string, bundle: string, backup: string) =>
    `The swap of the Mac app stopped (${error}) and the earlier app did not go back. It is at ${backup}. Move ${bundle} to the Trash if it is there, rename ${backup} to ${bundle}, then open it.`,
  appUnproven: (version: string, bundle: string, backup: string, why: string) =>
    `The new app ${version} at ${bundle} ${why}. It runs or may still start, so Tidegap left it in place. The earlier app stays at ${backup}. If the new app does not work, quit it, move ${bundle} to the Trash, rename ${backup} to ${bundle} and open it.`,
  appSlow: (version: string) => `The new app ${version} did not report its version yet. Tidegap waits up to 90 seconds for it.`,
  // Why the new app is not proven: the middle of appUnproven and appRestored.
  appSilent: "did not report its version within 90 seconds",
  appRefused: (reason: string) => `did not start (${reason})`,
  appStopped: "does not run and did not report its version",
  appUnread: "does not show that version on disk",
  appRestored: (version: string, bundle: string, why: string, again: string) =>
    `The new app ${version} ${why}, so the earlier app is back at ${bundle}${again}. To install ${version} by hand, follow the Mac app's README.`,
  appUpdated: (version: string, bundle: string, backup: string, opened: boolean) =>
    `Updated the Mac app at ${bundle} to ${version}${opened ? " and opened it" : ""}; the earlier app stays at ${backup}. macOS may ask again for the app's permissions (notifications, launch at login), because each update is new code to macOS.`,
  // The extension
  extensionUpdated: (browser: string, version: string, dir: string) =>
    `Updated the ${browser} extension files at ${dir} to ${version}; the earlier files stay at ${dir}.prev. The browser was not touched: open the Tidegap popup, which says "Newer files are ready", and press Reload.`,
  extensionCurrent: (browser: string, installed: string, dir: string, cli: string) =>
    `${browser} extension files ${installed} are installed at ${dir}; the CLI is ${cli}${installed === cli ? "" : ", an older version"}. Nothing to install. If the Tidegap popup says "Newer files are ready", press Reload.`,
  extensionPlaced: (version: string, dir: string) =>
    `Placed the Chrome extension ${version} at ${dir}. Load it once: open chrome://extensions (or edge://extensions), turn on Developer mode, click Load unpacked and pick that folder. Later updates replace the files there, and the popup offers Reload.`,
  extensionSwapFailed: (error: string, dir: string) => `The swap of the extension files stopped (${error}). ${dir} holds the earlier files.`,
  extensionSwapBroken: (error: string, dir: string, kept: string) =>
    `The swap of the extension files stopped (${error}) and the earlier files did not go back. Run tidegap update --extension again; a copy stays in ${kept}.`,
  // After a plain `tidegap update`
  appNext: "Mac app: run tidegap update --app to update it to the same version.",
  extensionNext: "Browser extension files: run tidegap update --extension to update them to the same version.",

  // The page's Update button and its worker (`tidegap update --worker`)
  workerDone: "The update ended.",
  workerFailed: "The update failed. Run tidegap update in a terminal to see why.",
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

