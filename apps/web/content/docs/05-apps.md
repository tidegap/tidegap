---
id: apps
label: UI & apps
---

<!-- source: packages/cli/src/program.ts (ui, clients), packages/cli/src/ui/views (settings.ts, tokens.ts), docs/spec/ui-client-api.md, apps/extension/README.md, apps/macos/README.md -->
`tidegap ui` is a local page for your queue. The sidebar has five views: **Agenda** (what needs you, what runs and what waits, by day), **Journal** (every finished task, newest first), **Jobs**, **Timeline** (the queue on the grid's carbon curve) and **Settings**. On a narrow screen they move to a bar at the bottom. The browser extension and the Mac app are clients of the same local server.

### tidegap ui {#ui}

```bash
npx -y @tidegap/cli ui            # opens http://127.0.0.1:47821/
npx -y @tidegap/cli ui --no-open  # prints the link only
```

- It listens on 127.0.0.1 only, on port 47821 unless that port is taken. `--port <n>` sets the port.
- It never sends tasks to a provider. The tick does that.
- While it runs, `~/.tidegap/ui.json` holds its port and pid, and no token.

### Settings → Grid region {#region-card}

**Settings → Grid region** shows the zone in use and where it came from, for example "From your time zone, Europe/Paris · live data from …". A pill names the source: Automatic, Approximate, Set here, Set at start or Set in the key file. A zone without live data shows the pill **Sample curve**.

- Press **Change region** and type in **Search a country, a zone code or a grid operator** ("pol" finds Poland, "pjm" finds `US-MIDA-PJM`). Pick a zone. The page uses it at once; the tick, the queue and the MCP server use it on their next tick or call. Waiting tasks keep their hour; new hours use the new region.
- **Use automatic** removes the stored zone, so the time-zone guess applies again.
- When `tidegap ui --region`, `TIDEGAP_DEFAULT_REGION` or that line in Tidegap's key file sets the region, the section says so and the choice is locked. The stored zone applies again when that setting is removed.
- When the guess is approximate (a Ukrainian time zone gives `PL`: "No Ukrainian grid data yet") or falls back to `GB`, the section shows a note and **Not listed? Request your region**.
- A zone whose live data needs a key shows **How to add the key**.

The section is in the page and in the Mac app's Settings. The browser extension cannot change the region. The same setting from the terminal: [tidegap region](#cli-region).

### Settings → Run limits {#limits-card}

**Settings → Run limits** shows the four [run limits](#limits) in a table: **Command time limit**, **Model time limit**, **Retries** and **Wait before a retry**. One row is for **All runners**, the others for each runner. Model runners with the same values share one row. Each cell shows the value a run gets now and where it comes from. A task's or a job's own value wins over these.

- Click a value, type a duration (`90s`, `30m`, `1.5h`, `2d`) or a retry count, and press **Save**. A time limit also takes **No limit** (then **Save no limit**), which stores `none`; such a run holds every other due task while it runs. **Use default** removes the line, so the next layer applies.
- A refused value shows the server's sentence under the field. `0` is never a time limit: use **No limit**.
- Lines of `~/.tidegap/config` that are not used show under the table as "Ignored line in the settings file", with the reason.

The section is in the page and in the Mac app's Settings; the browser extension cannot change it. A change applies to runs that start from now. The same settings from the terminal: `tidegap limits`.

### Retry a failed task {#ui-retry}

A failed task that is no run of a job shows **Retry** on its row in the Agenda and in its detail. The retry runs within 5 minutes, as attempt 1 of a new count, and ignores the deadline. A `command` task runs its command again, so the page asks "Run the command again?" and shows the command and its folder first. The detail lists each failed attempt of the current count, the next attempt time while a retry waits, and the task's time limits and retries with their sources. A job retries its own runs, so a job's run has no Retry: use **Run now** on the job instead.

### Connect an app {#clients}

The browser extension uses an access token. The Mac app pairs itself and needs none.

In the page, open **Settings → Browser extension**. Under **Connect the browser extension**, type a name (for example "Chrome on this Mac") and press **Create access token**. The token is shown only once: copy it and paste it into the extension's options, under **Access token**, then press **Save** and **Test connection**. The section lists the tokens with their last use; **Revoke…** stops one. The Mac app's window cannot create a token; use the page in a browser.

The same from the command line:

```bash
tidegap clients add --name browser --kind extension
```

The token is printed once. `tidegap clients revoke <id>` stops it at once.

### Jobs view {#apps-jobs}

The **Jobs** view of `tidegap ui` lists recurring jobs with their guarantee, the next and the last run. Open a job for its runs and history, or create one with **New job**. A preview shows the guarantee and the first planned hour before you save. Links: `#/jobs`, `#/jobs/new`, `#/jobs/job/<id>` (a job) and `#/jobs/edit/<id>` (its form). More: [Jobs](#jobs).

### Browser extension {#extension}

Preview. One extension for Chrome, Edge, Firefox and Safari, in the look and words of the Tidegap page: the clean window, the Claude limit and what needs you in the toolbar. It never creates tasks. The badge shows the number of tasks that need you, `now` during a clean window, or a `!` when tasks will not run. The popup lists the failed tasks you have not read (**Needs you**, each with its cause and **Open in Tidegap**), the waiting tasks with **Later**, **Cancel** and **Run now**, and the jobs with **Run now…**, **Pause** and **Resume**. An act that is not possible now stays greyed out with the reason; Cancel and Run now ask first. Reply and job editing are on the Tidegap page. The extension never gets text from your prompts or commands: a task or job whose title Tidegap made from the first line of its prompt or command shows the runner's name instead, for example `Claude Code task` or `Command job`. A title you or your agent pass (`--title`, MCP `title`, the page) shows as it is. Build it from source, then paste an access token in its options and press **Test connection**. Steps: [apps/extension/README.md](https://github.com/tidegap/tidegap/blob/main/apps/extension/README.md).

### Tidegap for Mac {#mac}

Preview. A menu bar app for macOS 14 or later, with the Safari extension inside. It runs the `tidegap` CLI, starts `tidegap ui` and pairs itself on first launch, so there is no token to copy. Its right-click menu shows what needs you (failed and late tasks, each with its acts), new results, the next run and a Jobs submenu with Run Now, Pause and Resume; an act that is not allowed shows grey with the reason. **New Job on Page…** and **Edit on Page…** open the Jobs page. On first launch the app offers once to start at login; the right-click menu and App Settings > App turn it on or off. When the page cannot show, the window says why in a native view with the fix (Retry, Reconnect or App Settings…) and returns to the page by itself once the cause ends. Save on a file in the window opens the Mac's save panel; a name that exists gets a number, so no file is replaced. A "Task failed" notification for a task that can be retried has a **Retry** action, which queues the task for the next tick; a command task is retried from the window, which shows the command first. Install the CLI globally first. Steps: [apps/macos/README.md](https://github.com/tidegap/tidegap/blob/main/apps/macos/README.md).

### Client API {#client-api}

Both apps use the API in [docs/spec/ui-client-api.md](https://github.com/tidegap/tidegap/blob/main/docs/spec/ui-client-api.md). Every `/api/*` request sends `Authorization: Bearer <token>`.
