---
id: install
label: Install
---

<!-- source: apps/web/public/install.md, QUICKSTART.md -->
Tidegap runs your agent's non-urgent tasks at the cleanest grid hour before a deadline. Use the CLI wherever the agent can run shell commands. Use the MCP server where it cannot: a chat client with no shell, or a shell sandbox that cannot write `~/.tidegap`. In Claude Code the plugin runs the CLI (CLI mode). [Which path to use](#which-path-to-use) has the table for each host. Pick your host, copy its commands, and restart the host.

<!-- embed:install-picker -->

Agents can read the same steps as plain text at [/install.md](/install.md).

### Run the tick daemon {#tick}

The plugin, the CLI's queue commands and the MCP server queue tasks but run no clock. The CLI's tick sends due tasks to the provider. In Claude Code, the plugin's commands run this CLI too. Install it once:

```bash
npm install -g @tidegap/cli
tidegap install --laptop   # launchd job plus wake events (macOS)
tidegap install --server   # launchd job only
```

Without the daemon, tasks wait in the queue. Run one pass by hand with `tidegap tick --once`.

The daemon writes its log to `~/.tidegap/logs/tick.log`, and the Telegram listener (`tidegap channels serve`) to `~/.tidegap/logs/channels.log`. Each line starts with its UTC time, for example `2026-12-03T13:01:00.123Z tick: 0 inspected, 0 dispatched, 0 failed`. The installed unit runs `tidegap tick --once` every 5 minutes; the tick stamps its lines when launchd or systemd started it and its output is not a terminal, so an existing install needs no `tidegap install` again. A third log, `~/.tidegap/logs/ui-tick.log`, is written only by a tick that the **Start dispatcher** button of `tidegap ui` started, and the page offers that button only when no tick ran lately. With the daemon installed the file stays old or missing; that is expected. `tidegap tick --once` and other commands you run by hand print no time, and `--json` output is never stamped. Each of the three logs is kept under 5 MiB: when one passes it, the process that writes it copies it to the same name with `.1` added (`~/.tidegap/logs/tick.log.1`, replacing an older `.1`) and starts the log again empty, so a log takes at most about 10 MiB. Only these default files rotate: output you send to a terminal or to a file of your own never does. A line that another process writes to the same log in the instant between the copy and the emptying can be lost.

### Confirm it worked {#confirm}

Run `tidegap status`. It says whether queued tasks will run: the daemon, the last tick, the runners and the pending tasks. It exits 1 when they will not.

In Claude Code, run `/tidegap:plan --by 24h`: it shows the chosen window and queues nothing. On the CLI path, ask the agent to run `tidegap plan --by 24h`: the same preview. In an MCP host, ask the agent to call `schedule_task` with `dry_run: true`. The reply shows a chosen window and an estimated carbon figure, and nothing is saved.

```json
{
  "tool": "schedule_task",
  "args": { "prompt": "ping", "deadline": "<24h from now in ISO-8601>", "dry_run": true }
}
```

### Update {#update}

Run `tidegap update`. It updates the copy the tick daemon runs and names the next step for the Mac app and the browser extension when they are installed. `tidegap update --app` (macOS) replaces the Mac app with the release archive of the same version, and `tidegap update --extension` replaces the unpacked extension files in `~/.tidegap/extension/chrome`. Both download from GitHub Releases and check the archive against the SHA-256 the CLI package records. After an app update, macOS may ask again for the app's permissions (notifications, launch at login). After an extension update, open the popup and press Reload. Until a release attaches the archives and their hashes, both commands say that this version carries no archive hashes, and replace nothing.

`tidegap update` needs a moment when no task runs. While one runs it changes nothing and names the task; `tidegap status` shows the live runs. It does not wait, so on a queue that is never idle make the moment yourself: `tidegap jobs pause <job-id>` holds a job back, and `tidegap queue later <task-id>` moves a waiting task. It also changes nothing when it cannot read the ledger. From the install until the services are restarted, no tick can start a task. `tidegap install` writes its files at any time, but on macOS it reloads the tick service only when no task runs; else it says so, and you run it again later.

What to know about a mix of versions:

- When a package manager replaced the copy while a task ran, the old tick process starts nothing more. The live task ends normally, and only then does the new version start the next one.
- A `tidegap tick --daemon` that you started by hand ends after its current run when another version is installed, and exits 1. No task runs until you start it again. One of version 0.37.2 or earlier goes on with the old code. `tidegap update` names the recorded process when it cannot prove what it is, with the command that stops it.
- A tick of an older version does not know the rule that one process works on a ledger. Do not run one beside a newer tick.

### Libraries {#libraries}

Call the scheduler from your own code instead of an agent host:

```bash
npm install @tidegap/core
pip install tidegap   # Python 3.11 or later, library only
```
