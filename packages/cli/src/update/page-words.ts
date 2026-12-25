import type { InstallKind } from "./install-kind.js";

/**
 * The sentences the page server's Update route and row say. They live apart from
 * `words.ts` so the page server's bundle carries them and none of the
 * update's own sentences (`test/package-files.test.ts`); `words` spreads
 * them, so the update code says the same sentence.
 */
export const pageWords = {
  updateBusy: "Another Tidegap update is running (in a terminal or the page). Wait for it to end, then try again.",
  pageStarting: "Starting the update.",
  pageBusy: "Tidegap is running a task or a tick now, so nothing was updated. Try Update again after it ends.",
  pageInternal: "Tidegap could not start the update. Run tidegap update in a terminal to see why.",
  pageNotYet: "Updating the Mac app or the extension from the page is not available in this version of Tidegap.",
  pageRestartNeeded: "Tidegap was updated while this page server ran. Restart it (quit and reopen tidegap ui or the Mac app), then try again.",
} as const;

/** The one step that updates a copy of this kind. */
export function stepFor(kind: InstallKind): string {
  switch (kind) {
    case "npm-global":
    case "pnpm-global":
      return "Run tidegap update.";
    case "npx":
      return `Run npx -y @tidegap/cli@latest.`;
    case "runtime":
      return "Run tidegap update.";
    case "source":
      return "Run git pull && pnpm build in the checkout.";
    case "unknown":
      return "Update it with the tool that installed it.";
  }
}
