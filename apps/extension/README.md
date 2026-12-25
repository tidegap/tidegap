# Tidegap browser extension

Your Tidegap queue and the next clean grid window in the browser toolbar, in the look and words of the Tidegap page. One extension for Chrome, Edge, Firefox and Safari. It talks only to `tidegap ui` on this computer (`http://127.0.0.1`), with an access token you paste once.

- **Badge:** what the page server sends: the number of tasks that need you, `now` during a clean window, the time to the next one (`45m`), and a `!` in amber when tasks will not run. Without a server answer: `?` not connected, `off` Tidegap's page is not running. A server older than the badge field (0.32 and earlier) gets the extension's own rule.
- **Popup:** the clean window line (`Clean now until 17:00 · FR`), the Claude limit line, and the page's sentence when tasks will not run. **Needs you** lists the failed tasks you have not read, each with its cause and **Open in Tidegap**. **Waiting** lists the tasks with **Later** (presets with their times; one that does not apply is greyed out with the reason), **Cancel** and **Run now**; an act that is not possible now stays visible, greyed out, with the reason under it. Cancel and Run now ask once before they act; there is no undo. More than 20 tasks: "21 more in Tidegap". The popup never creates tasks: your agent does.
- **Jobs:** the popup lists recurring jobs with their status line, **Run now…** (asks first), **Pause** and **Resume**. Reply and job editing are on the Tidegap page: **Open Tidegap** opens it.
- **Titles:** a title you or your agent typed (`--title`, MCP `title`, the page) shows as it is. A title Tidegap made from the first line of a prompt or a command never reaches the extension: the server sends the runner's name instead (`Claude Code task`, `Command job`), in the popup, the tooltips, the questions and the notifications. Tasks and jobs queued before this rule show the runner's name too.
- **Version:** the popup ends with its own version (`Extension 0.34.2`). When the page server says a newer Tidegap release exists, one sentence names it, the installed version and the step that updates (`Tidegap 0.35.0 is out. You have 0.34.2. To update, run tidegap update.`). A server that has not checked yet, has the check off, or is older than the update field shows the version only. The popup never asks the network for a version: the server reads its own cache.
- **Reload:** an unpacked extension reads its `manifest.json` on disk each time the popup opens. When those files are newer than the copy the browser runs, the popup says "Newer files are ready" and shows **Reload**, which reloads the extension from disk (`runtime.reload`). When the popup cannot read the file, it compares its version with the CLI's and adds a hint to reload Tidegap on the browser's extensions page. A store copy updates by itself; the Safari extension updates with the Mac app.
- **Notifications:** a task completes or fails; a clean window starts. Both can be turned off in the options.
- **Errors:** one plain state with one button each: not connected yet (Open options), the token was not accepted (Open options), Tidegap's page is not running (`tidegap ui`, Try again).

The words, counts, reasons and questions come from the page server (`/api/view/words`, `states=1`, the summary's `lines`); against an older `tidegap ui` the extension keeps the words of 0.32.

The API contract is `docs/spec/ui-client-api.md`.

## Build

```sh
pnpm install
pnpm --filter @tidegap/extension build    # dist/chrome, dist/firefox, dist/safari and a zip each
pnpm --filter @tidegap/extension test
pnpm --filter @tidegap/extension lint     # addons-linter on dist/firefox
```

The version follows `packages/core-ts/package.json`.

## Install

**Chrome or Edge.** Open `chrome://extensions` (`edge://extensions`), turn on Developer mode, click "Load unpacked" and pick `apps/extension/dist/chrome`. Pin the Tidegap icon.

**Firefox.** Open `about:debugging#/runtime/this-firefox`, click "Load Temporary Add-on…" and pick `apps/extension/dist/firefox/manifest.json`. A temporary add-on is removed when Firefox quits.

**Safari.** The `safari` build ships inside Tidegap for Mac; see "Safari extension" in `apps/macos/README.md`. Safari has no extension notifications; the Mac app sends them.

## Pair

1. Run `tidegap ui` (0.19 or later). It listens on port 47821 unless that port is taken.
2. Get an access token on the Tidegap page (Settings › Browser extension › Connect the browser extension), or run `tidegap clients add --name browser --kind extension`.
3. Open the extension options, paste the token under **Access token**, check the **Port**, and click **Save**. Firefox and Safari ask for access to 127.0.0.1 here; allow it. If you do not, the options say "Saved, but access to 127.0.0.1 was not granted." and **Test connection** stays greyed out with the reason.
4. Click **Test connection**. It says "Connected." and the page server's line (`23 waiting tasks, 2 need you.`).

Revoke the token in the page's "Connected apps" panel or with `tidegap clients revoke <id>`. The badge then shows `?`.

## Smoke check

`node apps/extension/scripts/smoke-chrome.mjs --out <dir>` loads `dist/chrome` into the Playwright Chromium against a seeded, throwaway `tidegap ui` and prints `PASS` or the failed steps. Build the CLI (`pnpm build`) and the extension first, and install Chromium once: `node node_modules/playwright-core/cli.js install chromium`.
