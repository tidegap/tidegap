/**
 * The `tidegap` program: every command, built by {@link buildProgram}. The
 * executable `index.ts` imports this module for any argv other than a bare
 * `--version` or `-V`.
 *
 *   tidegap tick           drain due tasks (one-shot or --daemon)
 *   tidegap install        write and load the tick daemon (launchd / systemd), or print the schtasks template
 *   tidegap status         will queued tasks run? daemon, last tick, runners, pending tasks
 *   tidegap queue list     print queued/scheduled/running/completed tasks
 *   tidegap queue cancel | reschedule | later | run-now | retry | reply   change a task (the
 *                      next tick runs it; these commands never dispatch)
 *   tidegap receipts list  print carbon receipts for completed tasks
 *   tidegap stats          local-only personal-impact summary
 *   tidegap register-wake  schedule a macOS wake event 30s before a task
 *   tidegap ui             local task page (timeline, inbox, detail, actions) on 127.0.0.1
 *   tidegap clients        add, list or revoke the tokens of the extension and Mac app
 *   tidegap usage          Claude subscription limits and their resets (`usage hook`: the statusLine recorder;
 *                      `usage install-hook`: register it, wrapping your own statusLine)
 *   tidegap plan           preview the window a task would get; queues nothing
 *   tidegap grid           the hourly carbon forecast of a region
 *   tidegap region         the grid region: show, set <zone> (or auto), detect, list
 *   tidegap limits         run time limits: show, set <setting> <value>, reset <setting>
 *   tidegap language       the language job summaries are written in: show, set <code>, reset
 *   tidegap channels       notification channels: add <kind>, connect, test, disconnect, set, remove, list, kinds, and the Telegram listener (`serve`)
 *   tidegap jobs           recurring jobs: list, show, add, edit, pause, resume, run, remove, history, their secrets, and the agent snippet
 */

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { AGENT_HOSTS, stripControlChars } from "@tidegap/core";
import { Command, Help, Option } from "commander";
import {
  EXIT,
  kindFieldOptions,
  runChannelsAction,
  runChannelsDigest,
  runChannelsAdd,
  runChannelsAddKind,
  runChannelsKinds,
  runChannelsList,
  runChannelsRemove,
} from "./commands/channels.js";
import { runClientsAdd, runClientsList, runClientsRevoke } from "./commands/clients.js";
import { GRID_MAX_HOURS, runGrid, runPlan } from "./commands/forecast.js";
import { InstallBusyError, runInstall, type InstallArtifacts, type InstallMode } from "./commands/install.js";
import {
  JobsCommandError,
  SECRET_VALUE_AS_ARGUMENT,
  runJobsAction,
  runJobsAdd,
  runJobsEdit,
  runJobsHistory,
  runJobsList,
  runJobsSecretsList,
  runJobsSecretsRemove,
  runJobsSecretsSet,
  runJobsShow,
  type JobFlags,
} from "./commands/jobs.js";
import { runJobsSnippet } from "./commands/jobs-snippet.js";
import {
  runQueueCancel,
  runQueueCancelAll,
  runQueueClearRuns,
  runQueueLater,
  runQueueList,
  runQueueReply,
  runQueueReschedule,
  runQueueRetry,
  runQueueRunNow,
  runQueueShow,
  runQueueUnread,
} from "./commands/queue.js";
import { runQueueAdd } from "./commands/queue-add.js";
import { runQueueEvents, runQueueNotices, runQueueWait } from "./commands/queue-watch.js";
import { runReceiptsList } from "./commands/receipts.js";
import { runRegionDetect, runRegionList, runRegionSet, runRegionShow, type RegionCommandResult } from "./commands/region.js";
import { runLimitsReset, runLimitsSet, runLimitsShow } from "./commands/limits.js";
import { limitDefaultsText } from "./limits.js";
import { runLanguageReset, runLanguageSet, runLanguageShow } from "./language.js";
import { runRegisterWake } from "./commands/register-wake.js";
import { runStats } from "./commands/stats.js";
import { runStatus } from "./commands/status.js";
import { runDeliveryOff, runDeliveryOn, runDeliveryReport, type DeliveryCommandResult } from "./commands/delivery.js";
import { runTick } from "./commands/tick.js";
import { runUsage, runUsageHook, runUsageInstallHook } from "./commands/usage.js";
import { hookLauncher, offerStatuslineInteractive } from "./commands/statusline-setup.js";
import { runVerify } from "./commands/verify.js";
import type { ChannelsServeOptions } from "./entries/channels-serve.js";
import type { UpdateCommandOptions } from "./entries/update.js";
import type { UiServerOptions } from "./entries/ui-server.js";
import { UsageError } from "./handoff/session.js";
import { runWakeWaiter } from "./handoff/waiter.js";

/** The hook JSON is a few hundred bytes; anything longer is cut. */
const HOOK_INPUT_MAX_CHARS = 1_000_000;

/**
 * The `--hook-input` value: stdin for `-` (never a terminal), else the named
 * file. Undefined when absent or unreadable: the hook then prints its plain
 * unread line.
 */
function readHookInput(source: unknown): string | undefined {
  if (typeof source !== "string") return undefined;
  if (source === "-" && process.stdin.isTTY) return undefined;
  try {
    return readFileSync(source === "-" ? 0 : source, "utf8").slice(0, HOOK_INPUT_MAX_CHARS);
  } catch {
    return undefined;
  }
}

/** The install code, for the page server's "Start it with the Mac": it loads this file on the first click instead of carrying a copy. */
export { InstallBusyError, launcherProblem, runInstall } from "./commands/install.js";
/** The ledger and tick code `tidegap update` needs: its bundle loads this file at run time instead of carrying a copy. */
export { updateHost } from "./update/host.js";

/**
 * CLI version — read from this package's own `package.json` so there is
 * a single source of truth and `tidegap --version` never drifts from the
 * published version. `createRequire` resolves relative to this module,
 * so it works from both `src` (tests) and `dist` (published bin).
 */
export function readCliVersion(): string {
  try {
    const require = createRequire(import.meta.url);
    const pkg = require("../package.json") as { version?: string };
    return pkg.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

const CLI_VERSION = readCliVersion();

export function buildProgram(): Command {
  const program = new Command();
  program
    .name("tidegap")
    .description("CLI for Tidegap — carbon-aware scheduler tick + install")
    .version(CLI_VERSION);

  program
    .command("tick")
    .description("Drain due provider-call tasks")
    .option("--db <path>", "SQLite queue path", undefined)
    .option("--once", "Run a single drain pass (default)")
    .option("--daemon", "Loop forever, draining every --interval seconds")
    .option("--interval <sec>", "Daemon interval seconds", (v) => parseInt(v, 10), 60)
    .option("--region <code>", "Default region for hydrated tasks", undefined)
    .option("--no-notify", "Do not post an OS notification per finished task")
    .action(async (opts) => {
      const code = await runTick({
        notify: opts.notify !== false,
        db: opts.db,
        once: opts.once === true,
        daemon: opts.daemon === true,
        interval: opts.interval,
        region: opts.region,
      });
      process.exit(code);
    });

  program
    .command("install")
    .description("Write and load the tick daemon (launchd on macOS, systemd on Linux), then print `tidegap status`")
    .option("--laptop", "Laptop mode: the daemon plus the pmset wake registration helper (default on a Mac with a battery)")
    .option("--server", "Server mode: the daemon only, no wake events (default elsewhere)")
    .option("--no-load", "Write the files only; load nothing")
    .action(async (opts: { laptop?: boolean; server?: boolean; load?: boolean }) => {
      let mode: InstallMode | undefined;
      if (opts.laptop) mode = "laptop";
      if (opts.server) mode = "server";
      let result: InstallArtifacts;
      try {
        result = await runInstall({ mode, load: opts.load !== false });
      } catch (err) {
        if (!(err instanceof InstallBusyError)) throw err;
        // eslint-disable-next-line no-console
        console.error(err.message);
        process.exitCode = 1;
        return;
      }
      // eslint-disable-next-line no-console
      console.log(result.nextSteps);
      await offerStatuslineInteractive(hookLauncher(result.launcher));
      process.exitCode = result.exitCode;
    });

  program
    .command("status")
    .description("Will queued tasks run? Daemon, last tick, runners and pending tasks; exit 1 when not")
    .option("--db <path>", "SQLite queue path", undefined)
    .option("--json", "Print the readiness object as JSON")
    .action(async (opts: { db?: string; json?: boolean }) => {
      const res = await runStatus({ db: opts.db, json: opts.json === true });
      // eslint-disable-next-line no-console
      console.log(res.rendered);
      process.exit(res.exitCode);
    });

  const printDelivery = (res: DeliveryCommandResult) => {
    // eslint-disable-next-line no-console
    if (res.out) console.log(res.out);
    // eslint-disable-next-line no-console
    if (res.err) console.error(res.err);
    process.exitCode = res.exitCode;
  };
  const delivery = program
    .command("delivery")
    .description(
      "Task notices and wakes without the full plugin: on adds four hooks to your Claude Code settings, off removes them; alone, says whether delivery works and why not",
    )
    // Declared on the group only: commander reads a group option after a subcommand too.
    .option("--json", "Print one JSON object")
    .action((opts: { json?: boolean }, cmd: Command) => {
      if (cmd.args.length > 0) {
        printDelivery({ exitCode: 2, err: `delivery: unknown command ${JSON.stringify(cmd.args[0])}; see tidegap delivery --help` });
        return;
      }
      printDelivery(runDeliveryReport({ json: opts.json === true }));
    });
  delivery
    .command("on")
    .description("Copy the delivery scripts to ~/.tidegap/hooks and add their four hooks to your Claude Code user settings")
    .option("--dry-run", "Print what would change; write nothing")
    .action((opts: { dryRun?: boolean }, cmd: Command) =>
      printDelivery(runDeliveryOn({ dryRun: opts.dryRun === true, json: cmd.optsWithGlobals().json === true })),
    );
  delivery
    .command("off")
    .description("Remove the Tidegap delivery hooks from your Claude Code user settings and the script copies")
    .option("--dry-run", "Print what would change; write nothing")
    .action((opts: { dryRun?: boolean }, cmd: Command) =>
      printDelivery(runDeliveryOff({ dryRun: opts.dryRun === true, json: cmd.optsWithGlobals().json === true })),
    );

  const queue = program
    .command("queue")
    .description("Inspect and change the queue");
  queue
    .command("list")
    .description("List queued / scheduled / running / completed tasks")
    .option("--db <path>", "SQLite queue path", undefined)
    .option("--status <status>", "Filter by status", undefined)
    .option("--kind <kind>", "Filter by deadline kind: absolute | quota_reset", undefined)
    .option("--unread", "Only completed or failed tasks nobody has viewed yet")
    .option("--json", "Emit JSON instead of the table")
    .option("--hook", "Claude Code SessionStart mode: one unread-count line or nothing; always exits 0")
    .option("--hook-input <file>", "With --hook: the SessionStart hook JSON ('-' reads stdin), so this session's finished tasks are named")
    .option("--series <id>", "Only the occurrences of this repeating series, oldest first")
    .option("--session <id|current>", "Only the tasks queued from this Claude Code session; the JSON names session_id")
    .option("--all", "List every task; without it the table shows open tasks and the 20 newest finished ones")
    .action(async (opts) => {
      if (opts.hook === true) {
        const res = await runQueueList({ db: opts.db, hook: true, hookInput: readHookInput(opts.hookInput) });
        // eslint-disable-next-line no-console
        if (res.rendered) console.log(res.rendered);
        return;
      }
      try {
        const res = await runQueueList({
          db: opts.db,
          status: opts.status,
          kind: opts.kind,
          unread: opts.unread === true,
          json: opts.json === true,
          series: opts.series,
          session: opts.session,
          all: opts.all === true,
        });
        // eslint-disable-next-line no-console
        console.log(res.rendered);
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error(stripControlChars((err as Error).message));
        process.exit(err instanceof UsageError ? err.exitCode : 1);
      }
    });
  queue
    .command("show <task-id>")
    .description("Show one task: prompt, result, receipt; marks a finished task read")
    .option("--db <path>", "SQLite queue path", undefined)
    .option("--raw", "Include the raw vendor payload")
    .option("--json", "Emit JSON (the record plus its message history)")
    .option("--no-mark-read", "Do not mark the task read (for scripts)")
    .action(async (taskId: string, opts: {
      db?: string;
      raw?: boolean;
      json?: boolean;
      markRead?: boolean;
    }) => {
      try {
        const res = await runQueueShow(taskId, {
          db: opts.db,
          raw: opts.raw === true,
          json: opts.json === true,
          markRead: opts.markRead !== false,
        });
        // eslint-disable-next-line no-console
        console.log(res.rendered);
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error((err as Error).message);
        process.exit(1);
      }
    });
  queue
    .command("unread <task-id>")
    .description("Mark a task unread again, so it shows in the inbox")
    .option("--db <path>", "SQLite queue path", undefined)
    .action(async (taskId: string, opts: { db?: string }) => {
      try {
        // eslint-disable-next-line no-console
        console.log(await runQueueUnread(taskId, { db: opts.db }));
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error((err as Error).message);
        process.exit(1);
      }
    });

  queue
    .command("events <task-id>")
    .description("Print a task's events, oldest first, each with its id (the --after cursor)")
    .option("--db <path>", "SQLite queue path", undefined)
    .option("--json", "Emit one JSON object: the task's status and timing plus its events")
    .option("--after <event-id>", "Only events after this event id")
    .action(async (taskId: string, opts: { db?: string; json?: boolean; after?: string }) => {
      try {
        const out = await runQueueEvents(taskId, { db: opts.db, json: opts.json === true, after: opts.after });
        // eslint-disable-next-line no-console
        if (out) console.log(out);
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error(stripControlChars((err as Error).message));
        process.exit(err instanceof UsageError ? err.exitCode : 1);
      }
    });
  queue
    .command("wait <task-id>")
    .description(
      "Block until a task is completed, failed or cancelled (and its result file is written, when it asked for one); print its result. Exit 0 completed, 1 failed, cancelled or result file not written, 2 usage, unknown id, unreadable ledger or outcome not written to stdout, 3 timeout",
    )
    .option("--db <path>", "SQLite queue path", undefined)
    .option("--timeout <when>", "Give up after this duration (9m, 2h) or at this ISO-8601 time; exit 3")
    .option("--json", "Emit one JSON object: status, result, error, result_path, result_file")
    .option("--events", "Print each new event to stderr while waiting")
    .option("--no-mark-read", "Do not mark the task read or record the notice")
    .action(async (taskId: string, opts: { db?: string; timeout?: string; json?: boolean; events?: boolean; markRead?: boolean }) => {
      let code: number;
      try {
        const res = await runQueueWait(taskId, {
          db: opts.db,
          timeout: opts.timeout,
          json: opts.json === true,
          events: opts.events === true,
          markRead: opts.markRead !== false,
        });
        code = res.exitCode;
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error(stripControlChars((err as Error).message));
        // Exit 1 says the task failed; a ledger that cannot be read says nothing about the task.
        code = err instanceof UsageError ? err.exitCode : 2;
      }
      // Not process.exit: on a pipe (a Bash tool) stdout is written asynchronously,
      // and exiting at once would cut a long result at 64 KiB.
      process.exitCode = code;
    });

  queue
    .command("notices")
    .description("Print the notice of this session's finished tasks, then record that the session saw them")
    .option("--db <path>", "SQLite queue path", undefined)
    .option("--session <id|current>", "The session (default current); another session's notice needs --peek")
    .option("--hook", "Claude Code UserPromptSubmit mode: the notice or nothing; always exits 0; trusts the session_id of the hook input")
    .option("--hook-input <file>", "With --hook or --wait --rewake: the hook JSON ('-' reads stdin), which names the session")
    .option("--peek", "Print only: record nothing and mark nothing read")
    .option("--wait", "With --rewake: the Claude Code Stop hook's waiter (session from --hook-input)")
    .option(
      "--rewake",
      "With --wait: wait until a task this session queued with --wake finishes, print the notice to stderr, record it and exit 2 (wakes the idle session); exit 0 without output on every other way out",
    )
    .action(async (opts: { db?: string; session?: string; hook?: boolean; hookInput?: string; peek?: boolean; wait?: boolean; rewake?: boolean }) => {
      if (opts.wait === true || opts.rewake === true) {
        // Exit 2 means "wake the session", so no other way out may use it.
        if (opts.wait !== true || opts.rewake !== true) {
          // eslint-disable-next-line no-console
          console.error("queue notices: --wait and --rewake go together (the Stop hook's waiter)");
          process.exitCode = 1;
          return;
        }
        const stop = new AbortController();
        const onSignal = () => stop.abort();
        const signals = ["SIGTERM", "SIGINT", "SIGHUP"] as const;
        for (const sig of signals) process.on(sig, onSignal);
        try {
          const res = await runWakeWaiter({ db: opts.db, hookInput: readHookInput(opts.hookInput), hookPid: process.env.TIDEGAP_HOOK_PID, signal: stop.signal });
          // A wake: the notice reached stderr before the claim committed; exit now, with no drain after the commit.
          if (res.outcome === "woke") process.exit(res.exitCode);
          process.exitCode = res.exitCode;
        } catch {
          process.exitCode = 0;
        } finally {
          for (const sig of signals) process.removeListener(sig, onSignal);
        }
        return;
      }
      if (opts.hook === true) {
        try {
          const res = await runQueueNotices({
            db: opts.db,
            hook: true,
            hookInput: readHookInput(opts.hookInput),
            peek: opts.peek === true,
            // The hook's deadline counts from the process start: Node's own start-up is part of it.
            startedAt: performance.timeOrigin,
          });
          // Delivered: the notice reached stdout before the claim committed; exit now, with no drain after the commit.
          if (res.claimed.length > 0) process.exit(0);
        } catch {
          // A prompt hook never fails.
        }
        return;
      }
      try {
        const res = await runQueueNotices({ db: opts.db, session: opts.session, peek: opts.peek === true });
        if (res.claimed.length > 0) process.exit(0);
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error(stripControlChars((err as Error).message));
        process.exit(err instanceof UsageError ? err.exitCode : 1);
      }
    });

  queue
    .command("add <text>")
    .description(
      "Queue one task: a prompt for an LLM runner, or a shell command with --runner command; <text> - reads stdin. Prints the task id on the first line. Exit 2 on a usage error or a refused folder or path",
    )
    .option("--db <path>", "SQLite queue path", undefined)
    .option("--runner <name>", "claude-code | anthropic | openai | gemini | ollama | command (default: claude-code inside a Claude Code session, else anthropic)")
    .option("--by <when>", "Required. The deadline: a duration (30m, 2h, 3d, 1w), an ISO-8601 time, or quota-reset")
    .option("--quota-provider <label>", "With --by quota-reset: which configured quota reset (needed when more than one is set)")
    .option("--not-before <when>", "Earliest start: a duration or an ISO-8601 time")
    .option("--after-limit-reset", "Earliest start: the Claude subscription limit reset")
    .option("--cwd <dir>", "claude-code and command: the folder the run works in (command default: this folder)")
    .option("--profile <name>", "claude-code: read (Read, Grep, Glob in the folder) | web (WebSearch, WebFetch, fresh temp folder) | none; read when --cwd is given")
    .option("--model <id>", "The model (not for command)")
    .option("--result-path <file>", "A new file Tidegap writes the result text to: inside the task's folder, the session's project folder or the temp folder")
    .option("--title <text>", "Short label for queue lists")
    .option("--region <zone>", "The grid region the task runs in: a catalog zone (any case) or a zone a configured feed key serves (default: the resolved region, see tidegap region show)")
    .option("--carbon-budget <grams>", "LLM runners: the most grams of CO2e the run may emit; when no window inside the deadline stays under it, nothing is queued (exit 1)")
    .option("--output <file>", "LLM runners: a JSON file of the result and receipt, in the folders --result-path allows; a regular file you own there is replaced")
    .option("--repeat <rule>", "LLM runners: quota-reset only, with --by quota-reset: the task comes back after each reset (other repeats: tidegap jobs add)")
    .option("--session <id|current>", "Must name the Claude Code session this runs in; the task is queued from it in any case")
    .option(
      "--command-timeout <duration>",
      `command: the run's time limit, 1s to 7d (90s, 30m, 2h, 2d) or none (default: the setting, else ${limitDefaultsText("command-timeout")})`,
    )
    .option(
      "--llm-timeout <duration>",
      `LLM runners: the run's time limit, 1s to 7d or none (default: the setting, else ${limitDefaultsText("llm-timeout")})`,
    )
    .option(
      "--retries <n>",
      `Automatic retries of a failed run, 0 to 10; 0 runs it once (default: the setting, else ${limitDefaultsText("retries")})`,
    )
    .option(
      "--retry-delay <duration>",
      `Wait before the first retry, 1s to 7d; each later retry waits twice as long (default: the setting, else ${limitDefaultsText("retry-delay")})`,
    )
    .option("--wake", "Wake this Claude Code session when the task finishes, if it is idle, while the session runs (up to 23 days after its last turn); otherwise the notice comes with the next prompt; needs Tidegap's hooks in this Claude Code session: the plugin's, or tidegap delivery on without the plugin")
    .option("--json", "Emit one JSON object: task_id, status, runner, scheduled_for, deadline, origin_session_id, result_path, wake, wake_armed, notes, region, estimated_carbon_g_co2, grid_source")
    .action(async (text: string, opts: {
      db?: string;
      runner?: string;
      by?: string;
      quotaProvider?: string;
      notBefore?: string;
      afterLimitReset?: boolean;
      cwd?: string;
      profile?: string;
      model?: string;
      resultPath?: string;
      title?: string;
      region?: string;
      carbonBudget?: string;
      output?: string;
      repeat?: string;
      session?: string;
      commandTimeout?: string;
      llmTimeout?: string;
      retries?: string;
      retryDelay?: string;
      wake?: boolean;
      json?: boolean;
    }) => {
      try {
        const res = await runQueueAdd(text, { ...opts, afterLimitReset: opts.afterLimitReset === true, wake: opts.wake === true, json: opts.json === true });
        // eslint-disable-next-line no-console
        console.log(res.rendered);
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error(stripControlChars((err as Error).message));
        process.exit(err instanceof UsageError ? err.exitCode : 1);
      }
    });

  /** Run one write command: print its result, or the refusal and exit 1 (2 on a usage error). */
  const write = async (fn: () => Promise<string>): Promise<void> => {
    try {
      // eslint-disable-next-line no-console
      console.log(await fn());
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error(stripControlChars((err as Error).message));
      process.exit(err instanceof UsageError ? err.exitCode : 1);
    }
  };
  queue
    .command("cancel [task-id]")
    .description("Cancel a pending task (a repeating task skips this occurrence), or with --all every queued and scheduled task")
    .option("--db <path>", "SQLite queue path", undefined)
    .option("--series", "Also end the task's repeating series; on a run of a job, end the job")
    .option("--release", "Also free the run slot, the task and its job when `tidegap status` cannot prove that an earlier run ended; only after you saw that its process ended. Without a task id: clear the list of running tasks that `tidegap status` cannot read")
    .option("--all", "Cancel every queued and scheduled task; prints how many, and one line per task it could not cancel (exit 1)")
    .option("--status <status>", "With --all: only queued or only scheduled tasks")
    .action((taskId: string | undefined, opts: { db?: string; series?: boolean; release?: boolean; all?: boolean; status?: string }) => {
      const usage = (message: string) => write(() => Promise.reject(new UsageError(`queue cancel: ${message}`)));
      if (taskId === undefined && opts.release && !opts.all && !opts.series && opts.status === undefined) return write(async () => runQueueClearRuns({ db: opts.db }));
      if ((taskId === undefined) === (opts.all !== true)) return usage(`pass a task id or --all${taskId !== undefined ? ", not both" : ""}`);
      if (opts.status !== undefined && !opts.all) return usage("--status goes with --all");
      if (opts.all) {
        if (opts.series || opts.release) return usage(`${opts.series ? "--series" : "--release"} goes with a task id`);
        return write(async () => {
          const res = await runQueueCancelAll({ db: opts.db, status: opts.status });
          for (const line of [...res.alreadyCancelled, ...res.refusals]) {
            // eslint-disable-next-line no-console
            console.error(line);
          }
          if (res.refusals.length > 0) process.exitCode = 1;
          return res.rendered;
        });
      }
      return write(() => runQueueCancel(taskId!, { db: opts.db, series: opts.series === true, release: opts.release === true }));
    });
  queue
    .command("reschedule <task-id>")
    .description("Move a queued or scheduled task: a new deadline, an exact time, a local day, or after the Claude limit reset")
    .option("--db <path>", "SQLite queue path", undefined)
    .option("--by <when>", "Alias of `queue later --until +<dur>` (a duration or an ISO-8601 time); never moves the task earlier")
    .option("--at <when>", "Run at exactly this time (duration or ISO-8601)")
    .option("--day <yyyy-mm-dd>", "Run on this local day, at its cleanest forecast hour")
    .option("--deadline <when>", "A new deadline, earlier or later (a duration or an ISO-8601 time); the task is planned again inside it")
    .option("--after-limit-reset", "Run after the Claude subscription limit resets, at the cleanest hour after it")
    .action(
      (taskId: string, opts: { db?: string; by?: string; at?: string; day?: string; deadline?: string; afterLimitReset?: boolean }) =>
        write(() => runQueueReschedule(taskId, opts)),
    );
  queue
    .command("later <task-id>")
    .description("Push a queued or scheduled task later; it never runs earlier than its planned start")
    .option("--db <path>", "SQLite queue path", undefined)
    .option("--until <when>", "+<dur> (+2h), tonight, tomorrow, tomorrow HH:MM, HH:MM, ISO-8601, or after-limit-reset")
    .option("--preset <id>", "1h | tonight | tomorrow_morning | after_limit_reset")
    .option("--delay <minutes>", "Minutes after the planned start")
    .option("--reset-at <when>", "Limit reset time for after-limit-reset (HH:MM or ISO-8601)")
    .action(
      (taskId: string, opts: { db?: string; until?: string; preset?: string; delay?: string; resetAt?: string }) =>
        write(() => runQueueLater(taskId, opts)),
    );
  queue
    .command("run-now <task-id>")
    .description("Mark a queued or scheduled task due now; the next tick runs it")
    .option("--db <path>", "SQLite queue path", undefined)
    .action((taskId: string, opts: { db?: string }) =>
      write(() => runQueueRunNow(taskId, { db: opts.db })),
    );
  queue
    .command("retry <task-id>")
    .description("Retry a failed task, a command task included: due now, the next tick runs it")
    .option("--db <path>", "SQLite queue path", undefined)
    .action((taskId: string, opts: { db?: string }) =>
      write(() => runQueueRetry(taskId, { db: opts.db })),
    );
  queue
    .command("reply <task-id> <text>")
    .description("Continue a completed task: queue a new task with its conversation plus this text; <text> - reads stdin")
    .option("--db <path>", "SQLite queue path", undefined)
    .option("--by <when>", "Deadline for the reply (default 1h)")
    .action((taskId: string, text: string, opts: { db?: string; by?: string }) =>
      write(() => runQueueReply(taskId, text, { db: opts.db, by: opts.by })),
    );

  const receipts = program
    .command("receipts")
    .description("Inspect carbon receipts");
  receipts
    .command("list")
    .description("List receipts for completed tasks")
    .option("--db <path>", "SQLite queue path", undefined)
    .option("--since <iso>", "Only receipts at or after this ISO-8601 time")
    .action(async (opts) => {
      try {
        const res = await runReceiptsList({ db: opts.db, since: opts.since });
        // eslint-disable-next-line no-console
        console.log(res.rendered);
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error((err as Error).message);
        process.exit(1);
      }
    });

  program
    .command("stats")
    .description("Show local-only personal-impact stats from the queue ledger")
    .option("--db <path>", "SQLite queue path", undefined)
    .option("--json", "Emit JSON instead of the human-readable table")
    .action(async (opts) => {
      try {
        const res = await runStats({ db: opts.db, json: opts.json === true });
        // eslint-disable-next-line no-console
        console.log(res.rendered);
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error((err as Error).message);
        process.exit(1);
      }
    });

  program
    .command("verify [task-id]")
    .description(
      "Verify the Ed25519 signature on a carbon receipt — from the ledger by task_id, or from a JSON file via --file",
    )
    .option("--db <path>", "SQLite queue path", undefined)
    .option("--file <path>", "Path to a receipt JSON file (alternative to task_id)", undefined)
    .option(
      "--trusted-public-key <b64>",
      "Pin the expected signer's public key (base64); fail if the receipt was signed by anyone else",
      undefined,
    )
    .option("--json", "Emit JSON instead of the human-readable summary")
    .action(async (taskId: string | undefined, opts: {
      db?: string;
      file?: string;
      trustedPublicKey?: string;
      json?: boolean;
    }) => {
      try {
        const res = await runVerify({
          taskId,
          db: opts.db,
          file: opts.file,
          trustedPublicKey: opts.trustedPublicKey,
          json: opts.json === true,
        });
        // eslint-disable-next-line no-console
        console.log(res.rendered);
        process.exit(res.exitCode);
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error((err as Error).message);
        process.exit(4);
      }
    });

  const usage = program
    .command("usage")
    .description("Claude subscription limits: 5-hour and weekly percent used and their resets; Codex limits; --spend")
    .option("--json", "Print the usage/v1 document")
    .option("--spend", "Add the current 5-hour window's tokens and cost estimate (scans the local Claude Code logs)")
    .action(async (opts: { json?: boolean; spend?: boolean }) => {
      // eslint-disable-next-line no-console
      console.log(await runUsage({ json: opts.json === true, spend: opts.spend === true }));
    });
  usage
    .command("hook [command...]")
    .description(
      "Claude Code statusLine command: records rate_limits to ~/.tidegap/usage.json; after --, runs your statusline command",
    )
    .action(async (command: string[] | undefined) => {
      process.exitCode = await runUsageHook(command ?? []);
    });
  usage
    .command("install-hook")
    .description(
      "Register the Tidegap usage hook as the Claude Code statusLine in ~/.claude/settings.json; your own statusLine is wrapped and keeps working",
    )
    .option("--dry-run", "Print the statusLine state and the command it would store; write nothing")
    .option("--remove", "Remove the hook and restore your own statusLine command")
    .action((opts: { dryRun?: boolean; remove?: boolean }) => {
      if (opts.dryRun && opts.remove) {
        // eslint-disable-next-line no-console
        console.error("Use --dry-run or --remove, not both.");
        process.exitCode = 2;
        return;
      }
      const res = runUsageInstallHook({ dryRun: opts.dryRun === true, remove: opts.remove === true });
      // eslint-disable-next-line no-console
      (res.exitCode === 0 ? console.log : console.error)(res.out);
      process.exitCode = res.exitCode;
    });

  /** Print a forecast command's text, or its refusal: exit 2 on a usage error, else 1. */
  const forecastOut = async (fn: () => Promise<string>): Promise<void> => {
    try {
      // eslint-disable-next-line no-console
      console.log(await fn());
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error(stripControlChars((err as Error).message));
      process.exitCode = err instanceof UsageError ? err.exitCode : 1;
    }
  };
  program
    .command("plan")
    .description("Preview the window the scheduler would pick for a task, the recommend_window text; queues nothing")
    .option("--by <when>", "Required. The deadline: a duration (30m, 2h, 3d, 1w) or an ISO-8601 time")
    .option("--region <zone>", "The grid region: a catalog zone (any case) or a zone a configured feed key serves (default: the resolved region)")
    .option("--carbon-budget <grams>", "Only windows whose estimated run stays under this many grams of CO2e; exit 1 with the cheapest one when none does")
    .option("--model <id>", "The model the estimate and the Batch API note are for")
    .option("--json", "Print one JSON object: region, region_source and the plan")
    .action((opts: { by?: string; region?: string; carbonBudget?: string; model?: string; json?: boolean }) =>
      forecastOut(() => runPlan({ ...opts, json: opts.json === true })),
    );
  program
    .command("grid [zone]")
    .description("Print the hourly carbon intensity forecast of a region (default: the resolved region), the get_grid_forecast text")
    .option("--hours <n>", `Hours to show, 1 to ${GRID_MAX_HOURS} (default 24)`)
    .option("--json", "Print the forecast as one JSON object, with region_source")
    .action((zone: string | undefined, opts: { hours?: string; json?: boolean }) =>
      forecastOut(() => runGrid({ ...(zone !== undefined ? { region: zone } : {}), hours: opts.hours, json: opts.json === true })),
    );

  const report = (res: RegionCommandResult) => {
    // eslint-disable-next-line no-console
    if (res.out) console.log(res.out);
    // eslint-disable-next-line no-console
    if (res.err) console.error(res.err);
    process.exitCode = res.exitCode;
  };
  const region = program
    .command("region")
    .description("The grid region every Tidegap surface uses: show, set <zone> (or auto), detect, list");
  region
    .command("show")
    .description("Print the region, where it came from and its data source")
    .option("--json", "Print one JSON object")
    .action((opts: { json?: boolean }) => report(runRegionShow({ json: opts.json === true })));
  region
    .command("set <zone>")
    .description("Store a catalog zone in ~/.tidegap/config (any case); `auto` clears it")
    .option("--json", "Print the new resolution as JSON")
    .action((zone: string, opts: { json?: boolean }) => report(runRegionSet(zone, { json: opts.json === true })));
  region
    .command("detect")
    .description("Print the time-zone guess; stores nothing")
    .option("--json", "Print one JSON object")
    .action((opts: { json?: boolean }) => report(runRegionDetect({ json: opts.json === true })));
  region
    .command("list")
    .description("Print the supported zones with country, grid operator and data source")
    .option("--json", "Print a JSON array")
    .action((opts: { json?: boolean }) => report(runRegionList({ json: opts.json === true })));

  const limits = program
    .command("limits")
    .description("Run time limits and retries in ~/.tidegap/config: show (default), set <setting> <value>, reset <setting>")
    // No options here: commander would take a subcommand's --json for the group.
    .action((_opts: object, cmd: Command) => {
      if (cmd.args.length > 0) {
        report({ exitCode: 2, err: `limits: unknown command ${JSON.stringify(cmd.args[0])}; see tidegap limits --help` });
        return;
      }
      report(runLimitsShow());
    });
  limits
    .command("show")
    .description("Print each setting per runner with its value and source, and the ignored lines")
    .option("--json", "Print one JSON object")
    .action((opts: { json?: boolean }) => report(runLimitsShow({ json: opts.json === true })));
  limits
    .command("set <setting> <value>")
    .description(
      `Store command-timeout (default ${limitDefaultsText("command-timeout")}) or llm-timeout (default ${limitDefaultsText("llm-timeout")}): ` +
        "a duration from 1s to 7d (90s, 30m, 1.5h, 2d) or none for no time limit; " +
        `retries (default ${limitDefaultsText("retries")}): 0 to 10, 0 for no automatic retry; ` +
        `retry-delay (default ${limitDefaultsText("retry-delay")}): a duration from 1s to 7d, doubling for each later retry`,
    )
    .option(
      "--runner <runner>",
      "llm-timeout: claude-code, anthropic, openai, gemini or ollama; retries and retry-delay: those or command (default: all runners)",
    )
    .option("--json", "Print the limits as JSON")
    .action((name: string, value: string, opts: { runner?: string; json?: boolean }) =>
      report(runLimitsSet(name, value, { runner: opts.runner, json: opts.json === true })),
    );
  limits
    .command("reset <setting>")
    .description("Remove a stored setting, so the next layer applies (the all-runners setting, then the default)")
    .option("--runner <runner>", "llm-timeout, retries or retry-delay: remove the setting of this runner")
    .option("--json", "Print the limits as JSON")
    .action((name: string, opts: { runner?: string; json?: boolean }) =>
      report(runLimitsReset(name, { runner: opts.runner, json: opts.json === true })),
    );

  const language = program
    .command("language")
    .description("The language job summaries are written in, in ~/.tidegap/config: show (default), set <code>, reset")
    // No options here: commander would take a subcommand's --json for the group.
    .action((_opts: object, cmd: Command) => {
      if (cmd.args.length > 0) {
        report({ exitCode: 2, err: `language: unknown command ${JSON.stringify(cmd.args[0])}; see tidegap language --help` });
        return;
      }
      report(runLanguageShow());
    });
  language
    .command("show")
    .description("Print the language, its English name and its source, and an ignored line")
    .option("--json", "Print one JSON object")
    .action((opts: { json?: boolean }) => report(runLanguageShow({ json: opts.json === true })));
  language
    .command("set <code>")
    .description(
      "Store a BCP 47 language code (ru, de, pt-BR, zh-Hant): every job's summarize step writes in it, unless the job's own prompt names another language",
    )
    .option("--json", "Print the setting as JSON")
    .action((code: string, opts: { json?: boolean }) => report(runLanguageSet(code, { json: opts.json === true })));
  language
    .command("reset")
    .description("Remove the stored language: summaries follow the language of the job title")
    .option("--json", "Print the setting as JSON")
    .action((opts: { json?: boolean }) => report(runLanguageReset({ json: opts.json === true })));

  program
    .command("register-wake <task-id>")
    .description("Schedule a macOS wake event 30s before a task's window")
    .option("--db <path>", "SQLite queue path", undefined)
    .option("--dry-run", "Print the pmset command without running it")
    .action(async (taskId: string, opts: { db?: string; dryRun?: boolean }) => {
      try {
        const res = await runRegisterWake({
          taskId,
          db: opts.db,
          dryRun: opts.dryRun === true,
        });
        // eslint-disable-next-line no-console
        console.log(res.message);
        process.exit(res.ok ? 0 : 1);
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error((err as Error).message);
        process.exit(1);
      }
    });

  program
    .command("ui")
    .description("Open the local task page: timeline, inbox, task detail, actions (127.0.0.1 only; never dispatches)")
    .option("--db <path>", "SQLite queue path", undefined)
    .option("--port <port>", "Port on 127.0.0.1 (default: 47821, or a free port when it is taken; 0: any free port)", (v) => parseInt(v, 10))
    .option("--region <code>", "Region for the forecast curve", undefined)
    .option("--no-open", "Print the URL without opening a browser")
    // The page server's code, node:http with it, lives in its own entry and loads only for this command.
    .action(async (opts: UiServerOptions) => (await import("./entries/ui-server.js")).uiAction(opts, CLI_VERSION));

  program
    .command("update")
    .description("Update the copy the services run (npm or pnpm global, or the runtime folder), or print the step for any other install; --app and --extension update the Mac app and the extension files")
    .option("--check", "Ask the registry now and print whether a newer version exists; installs nothing")
    .option("--rollback", "Swap the runtime folder's earlier version (cli.prev) back in")
    .option("--repair", "Finish or undo an interrupted update of the runtime folder; installs nothing")
    .option("--app", "Replace the Mac app with the release archive of this version (macOS); the app quits and opens again")
    .option("--extension", "Replace the unpacked browser extension files in ~/.tidegap/extension with the release archive of this version")
    // The page's Update button starts the update detached with this flag; it records the end in update-run.json.
    .addOption(new Option("--worker").hideHelp())
    // The update code lives in its own entry and loads only for this command.
    .action(async (opts: UpdateCommandOptions) => (await import("./entries/update.js")).updateAction(opts, CLI_VERSION));

  /** Run one clients command: print its output, or the error and exit 1. */
  const clientsCommand = (run: () => string) => {
    try {
      // eslint-disable-next-line no-console
      console.log(run());
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error((err as Error).message);
      process.exit(1);
    }
  };
  const clients = program
    .command("clients")
    .description("Manage the long-lived tokens of the browser extension and the Mac app (tidegap ui)");
  clients
    .command("add")
    .description("Mint a client token; it is printed once")
    .requiredOption("--name <name>", "A name to recognise the client by")
    .requiredOption("--kind <kind>", "extension | macos")
    .option("--json", "Print {client_id, token} as JSON")
    .action((opts: { name: string; kind: string; json?: boolean }) =>
      clientsCommand(() => runClientsAdd({ name: opts.name, kind: opts.kind, json: opts.json === true })),
    );
  clients
    .command("list")
    .description("List client ids, kinds, names and creation times (never tokens)")
    .option("--json", "Emit JSON")
    .action((opts: { json?: boolean }) => clientsCommand(() => runClientsList({ json: opts.json === true })));
  clients
    .command("revoke <id>")
    .description("Remove a client; its token stops working at once")
    .action((id: string) => clientsCommand(() => runClientsRevoke(id)));

  const channels = program
    .command("channels")
    .description("Notification channels: add (Telegram, webhook, Slack, Discord, ntfy, Pushover, email, Shortcuts, command), test, connect, disconnect, set, remove, list, digest");
  const add = channels
    .command("add <kind>")
    .description(
      "Set up a channel in one step: validate, send a test message, then save. Telegram prints a pairing code instead. " +
        "Secrets come from --secrets-stdin (one JSON object) or a hidden prompt, never from flags. `tidegap channels kinds` lists each kind's flags",
    )
    .option("--db <path>", "SQLite queue path", undefined)
    .option("--no-load", "Telegram: pair only; do not install or load the listener unit")
    .option("--secrets-stdin", "Read the secret fields as one JSON object on stdin, e.g. {\"url\": \"https://…\"}")
    .option("--events <list>", "Comma-separated: task_done,task_failed,clean_window,not_ready,digest (default: the kind's)")
    .option("--quiet <mode>", "night (no messages 22:00–09:00 but the daily summary) or off")
    .option("--clear <fields>", "Comma-separated optional secrets to remove (an empty secret otherwise keeps the stored one)")
    .option("--preset <id>", "Email: gmail, icloud, fastmail or m365 fills the server, port and security")
    .allowUnknownOption()
    .allowExcessArguments();
  const collect = (v: string, prev: string[] = []) => [...prev, v];
  for (const o of kindFieldOptions()) {
    const help = `${o.help} (${o.kinds.join(", ")})${o.repeat ? "; repeat for each line" : ""}`;
    if (o.repeat) add.option(`${o.flag} <value>`, help, collect);
    else add.option(`${o.flag} <value>`, help);
  }
  add.action(async (kind: string, opts: Record<string, unknown> & { db?: string; load?: boolean }, cmd: { args: string[] }) => {
    if (kind === "telegram") {
      process.exitCode = await runChannelsAdd(kind, { noLoad: opts.load === false }, { db: opts.db });
      return;
    }
    process.exitCode = await runChannelsAddKind(kind, { flags: opts, unknown: cmd.args.slice(1) }, { db: opts.db });
  });
  channels
    .command("kinds")
    .description("List the kinds `channels add` takes here, with their flags, secrets and presets")
    .option("--json", "Emit JSON")
    .action((opts: { json?: boolean }) => {
      // eslint-disable-next-line no-console
      console.log(runChannelsKinds({ json: opts.json === true }));
    });
  for (const [action, help] of [
    ["connect", "Connect a disconnected channel with its stored settings: one test message, then it sends again"],
    ["test", "Send a test message to a connected channel; the result is its last delivery"],
    ["disconnect", "Stop sending; settings and secrets stay for `channels connect`"],
  ] as const) {
    channels
      .command(`${action} <id>`)
      .description(help)
      .option("--db <path>", "SQLite queue path", undefined)
      .action(async (id: string, opts: { db?: string }) => {
        process.exitCode = await runChannelsAction(action, id, {}, { db: opts.db });
      });
  }
  channels
    .command("set <id>")
    .description("Change a channel's events and quiet hours (no test message); Telegram chats too")
    .option("--db <path>", "SQLite queue path", undefined)
    .option("--events <list>", "Comma-separated: task_done,task_failed,clean_window,not_ready,digest; an empty string sends nothing")
    .option("--quiet <mode>", "night or off")
    .action(async (id: string, opts: { db?: string; events?: string; quiet?: string }) => {
      process.exitCode = await runChannelsAction("set", id, { events: opts.events, quiet: opts.quiet }, { db: opts.db });
    });
  channels
    .command("list")
    .description("List the channels with their state, events, last delivery and target (secrets as hints only)")
    .option("--db <path>", "SQLite queue path", undefined)
    .option("--json", "Emit JSON")
    .action((opts: { db?: string; json?: boolean }) => {
      // eslint-disable-next-line no-console
      console.log(runChannelsList({ json: opts.json === true }, { db: opts.db }));
    });
  channels
    .command("remove <id>")
    .description("Remove a channel and its secrets; removing the last telegram channel unloads the listener")
    .option("--db <path>", "SQLite queue path", undefined)
    .action(async (id: string, opts: { db?: string }) => {
      try {
        // eslint-disable-next-line no-console
        console.log(await runChannelsRemove(id, { db: opts.db }));
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error((err as Error).message);
        process.exitCode = EXIT.failed;
      }
    });
  channels
    .command("digest")
    .description("Show or set the daily summary's local send time (default 09:00, the end of quiet hours); channels get it with the digest event")
    .option("--db <path>", "SQLite queue path", undefined)
    .option("--at <HH:MM>", "Local send time, 00:00 to 23:59")
    .action((opts: { db?: string; at?: string }) => {
      process.exitCode = runChannelsDigest({ at: opts.at }, { db: opts.db });
    });
  channels
    .command("serve")
    .description("Run the Telegram listener (the listener unit runs this); --once polls one cycle")
    .option("--db <path>", "SQLite queue path", undefined)
    .option("--once", "Poll one cycle, then exit")
    .action(async (opts: ChannelsServeOptions) => (await import("./entries/channels-serve.js")).channelsServeAction(opts));

  registerJobs(program, collect);

  return program;
}

/** Print a jobs command's output, or its refusal on stderr with exit 1 (refused) or 2 (usage). */
async function jobsOut(fn: () => Promise<string> | string): Promise<void> {
  try {
    // eslint-disable-next-line no-console
    console.log(await fn());
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(stripControlChars((err as Error).message.split("\n")[0]!));
    process.exitCode = err instanceof JobsCommandError ? err.exitCode : EXIT.failed;
  }
}

/** The refusal of `jobs edit` with no job id: says when `--summarize` took the id as its prompt. */
function missingEditId(opts: JobFlags): string {
  const taken = opts.summarize;
  if (typeof taken === "string" && /^job-[0-9a-f]{8}$/.test(taken)) {
    return `--summarize took ${taken} as its prompt and no job id is left: put the job id first (tidegap jobs edit ${taken} --summarize) or write the prompt as --summarize=<prompt>`;
  }
  return "missing the job id: tidegap jobs edit <job-id> [flags]";
}

/** The `add` and `edit` flags (the plan's usage text, jobs U7). */
function jobFlags(cmd: Command, collect: (v: string, prev?: string[]) => string[]): Command {
  return cmd
    .option("--db <path>", "SQLite queue path", undefined)
    .option("--json", "Emit the job as JSON")
    .option("--title <text>", "Title (add: required for a command job; a prompt job takes the prompt's first line)")
    .option("--daily", "Cadence: every day")
    .option("--weekdays", "Cadence: Monday to Friday")
    .option("--weekly <days>", "Cadence: these days, e.g. mon,thu")
    .option("--every <N>h", "Cadence: at least every N hours (2 to 168), counted from the last run")
    .option("--window <HH:MM-HH:MM>", "Only between these local times (daily, weekdays, weekly); edit: none removes it")
    .option("--tz <zone>", "IANA time zone (default: this machine's)")
    .option("--prompt <text>", "Prompt job: the prompt; - reads it from stdin")
    .option(
      "--tools <tools>",
      "Prompt job tools: none, files (Read, Grep, Glob) or web (WebSearch, WebFetch) (add default: a claude-code job gets files when it runs in the project folder of the Claude Code session it is added in, else web; other providers none)",
    )
    .option("--command <shell>", "Command job: run with /bin/sh -c by the daemon")
    .option("--summarize [prompt]", "Command job: an LLM step over the output, with no tools, that writes the notice's summary (default prompt: OK or ATTENTION and a verdict, then 2 to 4 short lines)")
    .option("--no-summarize", "Command job (edit): remove the LLM step")
    .option("--secret <NAME>", "Command job: pass this job secret as an env var (repeatable)", collect)
    .option("--provider <name>", "LLM step provider (default claude-code)")
    .option("--model <id>", "LLM step model (default: the provider's)")
    .option("--cwd <dir>", "Working directory (add default: a prompt job queued in a Claude Code session runs in its project folder; else ~)")
    .option("--notify <level>", "every (default), failures or summary")
    .option("--command-timeout <dur>", `Command time limit, 1s to 7d or none (default: the setting, else ${limitDefaultsText("command-timeout")})`)
    .option("--llm-timeout <dur>", `LLM time limit, 1s to 7d or none (default: the setting, else ${limitDefaultsText("llm-timeout")})`)
    .option("--retries <n>", `Retries of a failed run per slot, 0 to 10 (default: the setting, else ${limitDefaultsText("retries")})`)
    .option(
      "--retry-delay <dur>",
      `Wait before the first retry of a slot, 1s to 7d, doubling after (default: the setting, else ${limitDefaultsText("retry-delay")})`,
    )
    .option("--budget <usd>", "LLM budget per run in USD (default 1.00)")
    .option("--until <day|instant>", "End the job: last local day a run may start (YYYY-MM-DD), or an ISO instant runs must start before; edit: none clears it")
    .option("--count <N>", "End the job after N more runs (1 to 1000); a retry is part of its run; edit: none clears it")
    .option(
      "--wake <rule>",
      "Wake this Claude Code session: failures (a run that failed after its retries) or match=<regex> (a run whose output matches, flag m); never unbinds. The notice names the run, never its output. Needs Tidegap's hooks in this Claude Code session: the plugin's, or tidegap delivery on without the plugin",
    )
    .option("--file <job.json>", "Read the job from JSON (the client API's JobInput); flags override its fields");
}

function registerJobs(program: Command, collect: (v: string, prev?: string[]) => string[]): void {
  const jobs = program
    .command("jobs")
    .description(
      "Recurring jobs: run a prompt or a command at the cleanest hour, on a cadence. With no command: list jobs. " +
        "The tick runs every occurrence; these commands never dispatch",
    )
    // No options here: commander would take a subcommand's --db and --json for the group.
    .action((_opts: object, cmd: Command) =>
      jobsOut(() => {
        // Commander 12 accepts stray operands: `jobs lsit` must not run the list.
        if (cmd.args.length > 0) throw new JobsCommandError(`unknown command ${JSON.stringify(cmd.args[0])}; see tidegap jobs --help`, EXIT.usage);
        return runJobsList({ hint: true });
      }),
    );
  jobs
    .command("list")
    .description("List active and paused jobs (--all adds removed and ended ones)")
    .option("--db <path>", "SQLite queue path", undefined)
    .option("--all", "Include removed and ended jobs")
    .option("--json", "Emit JSON")
    .action((opts: { db?: string; all?: boolean; json?: boolean }) => jobsOut(() => runJobsList(opts)));
  jobs
    .command("show <job-id>")
    .description("Show one job: its guarantee, next and last run, and secret names that are not set")
    .option("--db <path>", "SQLite queue path", undefined)
    .option("--json", "Emit JSON (the client API's Job plus recent runs)")
    .action((id: string, opts: { db?: string; json?: boolean }) => jobsOut(() => runJobsShow(id, opts)));
  jobFlags(jobs.command("add").description("Create a job; its first run is planned at once"), collect).action((opts: JobFlags) =>
    jobsOut(() => runJobsAdd(opts)),
  );
  // The id is optional to commander so a missing one gets our own usage error: `--summarize [prompt]` can swallow it.
  // The help still writes it as required, as the other job commands do.
  jobs.configureHelp({ subcommandTerm: (sub) => (sub.name() === "edit" ? "edit [options] <job-id>" : new Help().subcommandTerm(sub)) });
  jobFlags(jobs.command("edit [job-id]").usage("[options] <job-id>").description("Change a job: only the fields the flags give"), collect).action(
    (id: string | undefined, opts: JobFlags) =>
      jobsOut(() => {
        if (id === undefined) throw new JobsCommandError(missingEditId(opts), EXIT.usage);
        return runJobsEdit(id, opts);
      }),
  );
  for (const [action, name, help] of [
    ["pause", "pause", "Stop running; cancels the pending run"],
    ["resume", "resume", "Start again from now; no backlog"],
    ["run", "run", "Add one extra run now (the next tick runs it); the planned run keeps its time"],
    ["remove", "remove", "Remove the job; its history stays"],
  ] as const) {
    jobs
      .command(`${name} <job-id>`)
      .description(help)
      .option("--db <path>", "SQLite queue path", undefined)
      .option("--json", "Emit JSON")
      .action((id: string, opts: { db?: string; json?: boolean }) => jobsOut(() => runJobsAction(action, id, opts)));
  }
  jobs
    .command("snippet")
    .description(`Print the block that makes a coding agent schedule through Tidegap, not cron (--host: ${AGENT_HOSTS.join(", ")})`)
    .option("--host <name>", "Agent host (default generic)")
    .option("--cli", "For an agent that runs shell commands: the block uses the tidegap CLI, and no MCP server entry is printed")
    .action((opts: { host?: string; cli?: boolean }) => jobsOut(() => runJobsSnippet(opts)));
  jobs
    .command("history <job-id>")
    .description("Past runs, newest first, with receipt ids (tidegap verify <id>)")
    .option("--db <path>", "SQLite queue path", undefined)
    .option("--limit <N>", "Runs to show (default 20)")
    .option("--json", "Emit JSON")
    .action((id: string, opts: { db?: string; limit?: string; json?: boolean }) => jobsOut(() => runJobsHistory(id, opts)));
  const secrets = jobs.command("secrets").description("Secret names for command jobs; values are never printed");
  secrets
    .command("list")
    .description("List the secret names")
    .option("--json", "Emit JSON")
    .action((opts: { json?: boolean }) => jobsOut(() => runJobsSecretsList(opts)));
  secrets
    .command("set <NAME>")
    .description("Set a secret: the value is one line from stdin (a hidden prompt in a terminal), never an argument")
    .action((name: string, _opts: object, cmd: Command) =>
      jobsOut(() => {
        // Commander 12 accepts excess operands; a value typed here is already in argv and shell history.
        if (cmd.args.length > 1) throw new JobsCommandError(SECRET_VALUE_AS_ARGUMENT, EXIT.usage);
        return runJobsSecretsSet(name);
      }),
    );
  secrets
    .command("remove <NAME>")
    .description("Remove a secret")
    .action((name: string) => jobsOut(() => runJobsSecretsRemove(name)));
}

/** Parses `argv` and runs the command; an error that escapes a command prints and exits 1. */
export function runCli(argv: string[]): void {
  buildProgram().parseAsync(argv).catch((err) => {
    // eslint-disable-next-line no-console
    console.error(err);
    process.exit(1);
  });
}
