/**
 * `tidegap delivery [on | off]`: the delivery only mode (KTD1, KTD3, KTD8).
 * `on` copies the delivery scripts into `~/.tidegap/hooks/` and adds four
 * hooks to the user's Claude Code settings that run them; `off` removes
 * exactly those hooks and the copies; `tidegap delivery` reports whether
 * delivery works and, when not, the first reason.
 *
 * A Tidegap hook is a command hook that runs one of the delivery scripts
 * from the current hooks folder or from a folder `hooks` inside a folder
 * whose name holds "tidegap" (an older home, a hand edit). Every other key
 * and hook of the file keeps its value and its place. The file is written
 * only through `commitClaudeSettings`; a file it refuses is reported and
 * never forced.
 */

import { accessSync, constants, existsSync, readdirSync, readFileSync, rmdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

import { claudeSettingsPath, commitClaudeSettings, readClaudeSettings, shownSettingsPath, type ClaudeSettingsRead } from "../claude-settings.js";
import {
  DELIVERY_HANDLERS,
  DELIVERY_SCRIPTS,
  deliveryCliVersion,
  deliveryHookCommand,
  deliveryScriptsState,
  installDeliveryScripts,
  readScriptsManifest,
  SCRIPTS_MANIFEST,
  shippedScriptsDir,
  type DeliveryEvent,
  type DeliveryHandler,
  type DeliveryScriptsState,
} from "../delivery/scripts.js";

export interface DeliveryOptions {
  /** The home the defaults hang off; default the user's home. */
  home?: string;
  /** For `CLAUDE_CONFIG_DIR`, `PATH` and `TIDEGAP_RUNTIME_DIR`; default `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Default `claudeSettingsPath(home, env)`. */
  settingsPath?: string;
  /** Default `<home>/.tidegap/hooks`. */
  hooksDir?: string;
  /** The scripts to copy; default the shipped ones. */
  from?: string;
  /** The CLI version the copies should name; default this package's. */
  version?: string;
  /** Claude Code's managed settings file; null: none. Default the file of this OS. */
  managedSettingsPath?: string | null;
  /** Default: `tidegap` on PATH, else the runtime CLI with a node (the lookup of `find-cli.sh`). */
  cliFound?: () => boolean;
  json?: boolean;
  dryRun?: boolean;
}

export interface DeliveryCommandResult {
  exitCode: number;
  out?: string;
  err?: string;
}

type Hook = Record<string, unknown>;
type Group = Record<string, unknown> & { hooks?: unknown };

/** The settings entry of `handler`, in the plugin's field order. */
function entryOf(handler: DeliveryHandler, dir: string): Hook {
  const command = deliveryHookCommand(handler, dir);
  return handler.asyncRewake
    ? { type: "command", command, asyncRewake: true, timeout: handler.timeout }
    : { type: "command", command, timeout: handler.timeout };
}

const SCRIPT_NAMES = DELIVERY_SCRIPTS.filter((s) => s !== "find-cli.sh");
const OLD_FOLDER = new RegExp(`[/\\\\][^/\\\\'"\\s]*tidegap[^/\\\\'"\\s]*[/\\\\]hooks[/\\\\](${SCRIPT_NAMES.map((s) => s.replace(".", "\\.")).join("|")})(?![\\w.-])`, "i");

/** The delivery script a Tidegap hook runs; undefined for any other hook. */
export function tidegapScript(hook: unknown, dir: string): string | undefined {
  if (!hook || typeof hook !== "object" || Array.isArray(hook)) return undefined;
  const { type, command } = hook as Hook;
  if (type !== "command" || typeof command !== "string") return undefined;
  for (const name of SCRIPT_NAMES) if (command.includes(join(dir, name))) return name;
  return OLD_FOLDER.exec(command)?.[1];
}

/** A group whose handlers run for every event of its kind (no matcher, or one that matches all). */
function matchesAll(group: Group): boolean {
  return group.matcher === undefined || group.matcher === "" || group.matcher === "*";
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

interface Plan {
  /** The settings to write; undefined when nothing changes. */
  next?: Record<string, unknown>;
  added: DeliveryEvent[];
  replaced: DeliveryEvent[];
  /** Tidegap hooks dropped: every one on `off`; extra or misplaced ones on `on`. */
  removed: number;
  /** Tidegap hooks that are exactly what `on` writes. */
  exact: number;
}

/** Why the `hooks` value cannot be edited safely; undefined when it can. */
function hooksProblem(settings: Record<string, unknown>): string | undefined {
  const hooks = settings.hooks;
  if (hooks === undefined) return undefined;
  if (!hooks || typeof hooks !== "object" || Array.isArray(hooks)) return 'has a "hooks" value that is not an object';
  for (const h of DELIVERY_HANDLERS) {
    const list = (hooks as Record<string, unknown>)[h.event];
    if (list !== undefined && !Array.isArray(list)) return `has a "hooks.${h.event}" value that is not a list`;
  }
  return undefined;
}

/**
 * Walk every hook of `settings`. `on`: the first Tidegap hook of each
 * delivery event that runs that event's script, in a group that matches
 * all, is replaced in place by the current entry; every other Tidegap hook
 * is dropped; a missing event gets a new group at its end. `off`: every
 * Tidegap hook is dropped. A group, an event list or the `hooks` object
 * that the drop empties goes too; one that was empty before stays.
 */
function planHooks(settings: Record<string, unknown>, dir: string, mode: "on" | "off"): Plan {
  const plan: Plan = { added: [], replaced: [], removed: 0, exact: 0 };
  const before = settings.hooks as Record<string, unknown> | undefined;
  const hooks: Record<string, unknown> = {};
  const placed = new Set<DeliveryEvent>();
  const handlerOf = new Map(DELIVERY_HANDLERS.map((h) => [h.event as string, h]));
  for (const [event, list] of Object.entries(before ?? {})) {
    if (!Array.isArray(list)) {
      hooks[event] = list;
      continue;
    }
    const groups: unknown[] = [];
    for (const group of list as unknown[]) {
      const g = group as Group;
      if (!g || typeof g !== "object" || Array.isArray(g) || !Array.isArray(g.hooks)) {
        groups.push(group);
        continue;
      }
      const kept: unknown[] = [];
      for (const hook of g.hooks as unknown[]) {
        const script = tidegapScript(hook, dir);
        if (!script) {
          kept.push(hook);
          continue;
        }
        const own = handlerOf.get(event);
        if (mode === "on" && own && own.script === script && !placed.has(own.event) && matchesAll(g)) {
          placed.add(own.event);
          const entry = entryOf(own, dir);
          if (same(hook, entry)) plan.exact++;
          else plan.replaced.push(own.event);
          kept.push(entry);
        } else {
          plan.removed++;
        }
      }
      if (kept.length > 0 || (g.hooks as unknown[]).length === 0) groups.push(kept.length === (g.hooks as unknown[]).length && same(kept, g.hooks) ? group : { ...g, hooks: kept });
    }
    if (groups.length > 0 || list.length === 0) hooks[event] = groups;
  }
  if (mode === "on") {
    for (const h of DELIVERY_HANDLERS) {
      if (placed.has(h.event)) continue;
      hooks[h.event] = [...((hooks[h.event] as unknown[] | undefined) ?? []), { hooks: [entryOf(h, dir)] }];
      plan.added.push(h.event);
    }
  }
  if (plan.added.length === 0 && plan.replaced.length === 0 && plan.removed === 0) return plan;
  const { hooks: _old, ...rest } = settings;
  const emptied = Object.keys(hooks).length === 0 && before !== undefined && Object.keys(before).length > 0;
  plan.next = emptied ? rest : before === undefined ? { ...settings, hooks } : Object.fromEntries(Object.entries(settings).map(([k, v]) => [k, k === "hooks" ? hooks : v]));
  return plan;
}

// --- the state report (KTD8) ---

export type DeliveryState = "on" | "off" | "partial";

export type DeliveryReason =
  | "settings_unreadable"
  | "no_entries"
  | "entries_incomplete"
  | "hooks_disabled"
  | "managed_hooks_only"
  | "scripts_missing"
  | "scripts_stale"
  | "no_cli";

export interface DeliveryReport {
  state: DeliveryState;
  /** The first reason delivery does not fully work; null when it does. */
  reason: DeliveryReason | null;
  /** That reason in words; null when none. */
  reason_text: string | null;
  /** What the user can do about it; null when nothing is needed. */
  fix: string | null;
  settings: { file: string; shown: string; readable: boolean; tidegap_hooks: number; of: number };
  scripts: { dir: string; shown: string; state: DeliveryScriptsState; version: string | null; cli_version: string };
  cli_found: boolean;
  /** The full Tidegap plugin is on in the user settings: both carriers run, each result still comes once. */
  plugin_on: boolean;
  /** The hooks `on` writes. */
  hooks: Array<{ event: DeliveryEvent } & Hook>;
}

interface Resolved {
  home: string;
  env: NodeJS.ProcessEnv;
  settingsPath: string;
  hooksDir: string;
  version: string;
}

function resolve(opts: DeliveryOptions): Resolved {
  const home = opts.home ?? homedir();
  const env = opts.env ?? process.env;
  return {
    home,
    env,
    settingsPath: opts.settingsPath ?? claudeSettingsPath(home, env),
    hooksDir: opts.hooksDir ?? join(home, ".tidegap", "hooks"),
    version: opts.version ?? deliveryCliVersion(),
  };
}

/** Claude Code's managed settings file on this OS. */
export function managedSettingsPath(platform: NodeJS.Platform = process.platform): string | null {
  if (platform === "darwin") return "/Library/Application Support/ClaudeCode/managed-settings.json";
  if (platform === "linux") return "/etc/claude-code/managed-settings.json";
  if (platform === "win32") return "C:\\Program Files\\ClaudeCode\\managed-settings.json";
  return null;
}

function readJsonObject(path: string | null): Record<string, unknown> | undefined {
  if (!path) return undefined;
  try {
    const v = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, "")) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function executable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** The lookup of `find-cli.sh`: `tidegap` on PATH, else the runtime CLI with a node (on PATH or pinned by the tick's LaunchAgent). */
export function hooksFindCli(home: string, env: NodeJS.ProcessEnv): boolean {
  const dirs = (env.PATH ?? "").split(delimiter).filter(Boolean);
  if (dirs.some((d) => executable(join(d, "tidegap")))) return true;
  const main = join(env.TIDEGAP_RUNTIME_DIR || join(home, ".tidegap", "runtime"), "cli", "dist", "index.js");
  if (!existsSync(main)) return false;
  return dirs.some((d) => executable(join(d, "node"))) || existsSync(join(home, "Library", "LaunchAgents", "com.tidegap.tick.plist"));
}

function pluginOn(settings: Record<string, unknown> | undefined): boolean {
  const enabled = settings?.enabledPlugins;
  if (!enabled || typeof enabled !== "object") return false;
  return Object.entries(enabled).some(([k, v]) => k.split("@")[0] === "tidegap" && v === true);
}

const ON_FIX = "run: tidegap delivery on";

/** Whether delivery works for new sessions, and the first reason it does not. Reads only. */
export function deliveryReport(opts: DeliveryOptions = {}): DeliveryReport {
  const r = resolve(opts);
  const read = readClaudeSettings(r.settingsPath);
  const shown = shownSettingsPath(r.settingsPath, r.home);
  const hooksShown = shownSettingsPath(r.hooksDir, r.home);
  const scriptsState = deliveryScriptsState(r.hooksDir, r.version);
  const cliFound = (opts.cliFound ?? (() => hooksFindCli(r.home, r.env)))();
  const problem = read.settings ? hooksProblem(read.settings) : read.reason;
  const counted = read.settings && !problem ? planHooks(read.settings, r.hooksDir, "on") : undefined;
  const tidegapHooks = counted ? counted.exact + counted.replaced.length + counted.removed : 0;
  const managed = readJsonObject(opts.managedSettingsPath === undefined ? managedSettingsPath() : opts.managedSettingsPath);
  const base = {
    settings: { file: r.settingsPath, shown, readable: read.settings !== undefined, tidegap_hooks: tidegapHooks, of: DELIVERY_HANDLERS.length },
    scripts: { dir: r.hooksDir, shown: hooksShown, state: scriptsState, version: readScriptsManifest(r.hooksDir) ?? null, cli_version: r.version },
    cli_found: cliFound,
    plugin_on: pluginOn(read.settings),
    hooks: DELIVERY_HANDLERS.map((h) => ({ event: h.event, ...entryOf(h, r.hooksDir) })),
  };
  const result = (state: DeliveryState, reason: DeliveryReason | null, text: string | null, fix: string | null): DeliveryReport => ({
    state,
    reason,
    reason_text: text,
    fix,
    ...base,
  });
  if (!read.settings || problem) return result("off", "settings_unreadable", `${shown} ${problem}`, adviceFor(problem ?? ""));
  if (tidegapHooks === 0) return result("off", "no_entries", `no Tidegap hooks in ${shown}`, ON_FIX);
  if (counted!.exact !== DELIVERY_HANDLERS.length || counted!.removed > 0) {
    return result("partial", "entries_incomplete", `${shown} holds ${counted!.exact} of the ${DELIVERY_HANDLERS.length} Tidegap hooks as Tidegap writes them`, ON_FIX);
  }
  if (read.settings.disableAllHooks === true) {
    return result("partial", "hooks_disabled", `disableAllHooks is true in ${shown}, so Claude Code runs no hooks`, `remove disableAllHooks from ${shown}`);
  }
  if (managed?.allowManagedHooksOnly === true || managed?.disableAllHooks === true) {
    return result("partial", "managed_hooks_only", "the managed settings of this computer allow no user hooks", "ask the administrator of this computer");
  }
  if (scriptsState !== "current") {
    return scriptsState === "stale"
      ? result("partial", "scripts_stale", `the script copies in ${hooksShown} are of another Tidegap version`, ON_FIX)
      : result("partial", "scripts_missing", `the script copies in ${hooksShown} are missing`, ON_FIX);
  }
  if (!cliFound) {
    return result(
      "partial",
      "no_cli",
      "the hooks would find no tidegap CLI (not on PATH, and no runtime under ~/.tidegap/runtime with a node)",
      "install it (npm install -g @tidegap/cli) or add the folders of tidegap and node to the PATH that starts claude",
    );
  }
  return result("on", null, null, null);
}

const PLUGIN_LINE = "Plugin:   the full Tidegap plugin is on too; each notice and wake still comes once";

/** The lines of `tidegap delivery`. */
export function renderReport(rep: DeliveryReport): string {
  const lines: string[] = [];
  if (rep.state === "on") {
    lines.push("Delivery: on (task notices and wakes come without the plugin)");
    lines.push(`Settings: ${rep.settings.shown}, ${rep.settings.of} Tidegap hooks`);
    lines.push(`Scripts:  ${rep.scripts.shown}, version ${rep.scripts.version}`);
  } else {
    lines.push(rep.state === "off" ? `Delivery: off: ${rep.reason_text}` : `Delivery: on, but not working: ${rep.reason_text}`);
    if (rep.fix) lines.push(`To fix it, ${rep.fix}`);
  }
  if (rep.plugin_on) lines.push(PLUGIN_LINE);
  return lines.join("\n");
}

/** The `Delivery:` line of `tidegap status`. */
export function statusDeliveryLine(rep: DeliveryReport): string {
  if (rep.state === "on") return "Delivery:   on (notices and wakes without the plugin)";
  if (rep.state === "off" && rep.reason === "no_entries") return "Delivery:   off (tidegap delivery on gives notices and wakes where the plugin is off)";
  return `Delivery:   ${rep.state === "off" ? "off" : "on, but not working"}: ${rep.reason_text} (see tidegap delivery)`;
}

export function runDeliveryReport(opts: DeliveryOptions = {}): DeliveryCommandResult {
  const rep = deliveryReport(opts);
  return { exitCode: 0, out: opts.json ? JSON.stringify(rep, null, 2) : renderReport(rep) };
}

// --- on and off ---

/** What the user can do about a settings file `readClaudeSettings` refused with `reason`. */
function adviceFor(reason: string): string {
  if (reason.startsWith("is not valid JSON") || reason.startsWith("is not a JSON object")) return "make it one plain JSON object (Claude Code reads no comments), then run the command again";
  if (reason.startsWith("has a value a rewrite would change")) return "write each key once and each number plainly (1000, not 1e3), then run the command again; or add the hooks by hand (tidegap delivery --json lists them)";
  if (reason.startsWith("is a link to a missing file")) return "create the file the link points to, or remove the link, then run the command again";
  if (reason.startsWith("is not UTF-8 text")) return "save it as UTF-8 text, then run the command again";
  if (reason.startsWith("is not a full path")) return "set CLAUDE_CONFIG_DIR to a full path, or unset it, then run the command again";
  if (reason.startsWith("has a \"hooks")) return "fix that value by hand (Claude Code expects an object of event lists), then run the command again";
  return "check that you can read and write it, then run the command again";
}

interface Refusal {
  code: "settings_unreadable" | "settings_changed" | "settings_read_only" | "settings_not_written" | "scripts_not_copied";
  text: string;
  fix: string;
}

function refuse(opts: DeliveryOptions, refusal: Refusal): DeliveryCommandResult {
  if (opts.json) return { exitCode: 1, out: JSON.stringify({ ok: false, error: refusal }, null, 2) };
  return { exitCode: 1, err: `${refusal.text}. Nothing was written.\nTo fix it, ${refusal.fix}.` };
}

function unreadable(read: ClaudeSettingsRead, reason: string, home: string, what: string): Refusal {
  return { code: "settings_unreadable", text: `Tidegap cannot ${what}: ${shownSettingsPath(read.path, home)} ${reason}`, fix: adviceFor(reason) };
}

/** A refusal for an error `commitClaudeSettings` threw. */
function writeFailed(read: ClaudeSettingsRead, err: unknown, home: string): Refusal {
  const code = (err as NodeJS.ErrnoException).code ?? "error";
  const shown = shownSettingsPath(read.path, home);
  if ((code === "EACCES" || code === "EPERM") && read.raw !== undefined) {
    return { code: "settings_read_only", text: `${shown} is read-only, or its folder is`, fix: `make it writable (chmod u+w ${read.path}), then run the command again` };
  }
  return { code: "settings_not_written", text: `${shown} could not be written (${code})`, fix: "check the file and its folder, then run the command again" };
}

function changed(read: ClaudeSettingsRead, home: string): Refusal {
  return { code: "settings_changed", text: `${shownSettingsPath(read.path, home)} changed while Tidegap was updating it`, fix: "run the command again" };
}

/** True when every copy in `dir` equals the shipped script and the manifest names `version`. */
function copiesCurrent(dir: string, from: string, version: string): boolean {
  if (readScriptsManifest(dir) !== version) return false;
  try {
    return DELIVERY_SCRIPTS.every((name) => readFileSync(join(dir, name), "utf8") === readFileSync(join(from, name), "utf8"));
  } catch {
    return false;
  }
}

/** Remove the copies and the manifest, then the folder when nothing else is in it. True when something was removed. */
function removeCopies(dir: string): boolean {
  if (!existsSync(dir)) return false;
  for (const name of [...DELIVERY_SCRIPTS, SCRIPTS_MANIFEST]) rmSync(join(dir, name), { force: true });
  try {
    if (readdirSync(dir).length === 0) rmdirSync(dir);
  } catch {
    // Left in place; the report names the folder.
  }
  return true;
}

const OPEN_SESSIONS = "A Claude Code session that is already open gets this change after /clear or a restart.";

function settingsChange(plan: Plan, verb: { add: string; replace: string; remove: string }): string {
  const parts: string[] = [];
  if (plan.added.length) parts.push(`${verb.add} ${plan.added.join(", ")}`);
  if (plan.replaced.length) parts.push(`${verb.replace} ${plan.replaced.join(", ")}`);
  if (plan.removed) parts.push(`${verb.remove} ${plan.removed} ${plan.removed === 1 ? "Tidegap hook" : "Tidegap hooks"}`);
  return parts.join("; ");
}

/** The settings `on` or `off` may edit, or the refusal to print. */
function readEditable(opts: DeliveryOptions, r: Resolved, what: string): { read: ClaudeSettingsRead; settings: Record<string, unknown> } | DeliveryCommandResult {
  const read = readClaudeSettings(r.settingsPath);
  const problem = read.settings ? hooksProblem(read.settings) : (read.reason ?? "cannot be read");
  if (!read.settings || problem) return refuse(opts, unreadable(read, problem ?? "cannot be read", r.home, what));
  return { read, settings: read.settings };
}

/** Writes `next`; the backup path, or the refusal to print. */
function writeSettings(opts: DeliveryOptions, r: Resolved, read: ClaudeSettingsRead, next: Record<string, unknown>): { backup?: string } | DeliveryCommandResult {
  try {
    return commitClaudeSettings(read, next) ?? refuse(opts, changed(read, r.home));
  } catch (err) {
    return refuse(opts, writeFailed(read, err, r.home));
  }
}

const refused = (v: object): v is DeliveryCommandResult => "exitCode" in v;

export function runDeliveryOn(opts: DeliveryOptions = {}): DeliveryCommandResult {
  const r = resolve(opts);
  const edit = readEditable(opts, r, "switch delivery on");
  if (refused(edit)) return edit;
  const { read } = edit;
  const plan = planHooks(edit.settings, r.hooksDir, "on");
  const from = opts.from ?? shippedScriptsDir();
  const copy = !copiesCurrent(r.hooksDir, from, r.version);
  const shown = shownSettingsPath(r.settingsPath, r.home);
  const hooksShown = shownSettingsPath(r.hooksDir, r.home);
  const dry = opts.dryRun === true;
  let backup: string | undefined;
  if (!dry) {
    const madeDir = !existsSync(r.hooksDir);
    if (copy) {
      try {
        installDeliveryScripts(r.hooksDir, { from, version: r.version });
      } catch (err) {
        if (madeDir) removeCopies(r.hooksDir);
        const code = (err as NodeJS.ErrnoException).code ?? "error";
        return refuse(opts, {
          code: "scripts_not_copied",
          text: `Tidegap could not copy its hook scripts to ${hooksShown} (${code}); ${shown} was not changed`,
          fix: "check that folder (and reinstall the CLI if its scripts are missing), then run the command again",
        });
      }
    }
    if (plan.next) {
      const written = writeSettings(opts, r, read, plan.next);
      if (refused(written)) {
        if (madeDir) removeCopies(r.hooksDir);
        return written;
      }
      backup = written.backup;
    }
  }
  const after = dry ? undefined : deliveryReport({ ...opts, ...r, cliFound: opts.cliFound });
  if (opts.json) {
    return {
      exitCode: 0,
      out: JSON.stringify(
        {
          ok: true,
          action: "on",
          dry_run: dry,
          changed: plan.next !== undefined || copy,
          settings: { file: r.settingsPath, shown, added: plan.added, replaced: plan.replaced, removed: plan.removed, backup: backup ?? null },
          scripts: { dir: r.hooksDir, copied: copy, version: r.version },
          report: after ?? null,
        },
        null,
        2,
      ),
    };
  }
  const lines: string[] = [];
  const changes = settingsChange(plan, dry ? { add: "would add", replace: "would replace", remove: "would remove" } : { add: "added", replace: "replaced", remove: "removed" });
  lines.push(dry ? "Delivery on, dry run: nothing was written." : plan.next || copy ? "Delivery: on" : "Delivery: on (nothing changed)");
  lines.push(`Settings: ${shown}: ${changes || `the ${DELIVERY_HANDLERS.length} Tidegap hooks are already there`}`);
  if (backup) lines.push(`Backup:   ${shownSettingsPath(backup, r.home)}`);
  lines.push(`Scripts:  ${hooksShown}: ${copy ? `${dry ? "would copy" : "copied"} (version ${r.version})` : `current (version ${r.version})`}`);
  if (after && after.state !== "on") lines.push(`Note:     ${after.reason_text}; to fix it, ${after.fix}`);
  if (after?.plugin_on) lines.push(PLUGIN_LINE);
  if (!dry && plan.next) lines.push(OPEN_SESSIONS);
  return { exitCode: 0, out: lines.join("\n") };
}

export function runDeliveryOff(opts: DeliveryOptions = {}): DeliveryCommandResult {
  const r = resolve(opts);
  const edit = readEditable(opts, r, "switch delivery off");
  if (refused(edit)) return edit;
  const plan = planHooks(edit.settings, r.hooksDir, "off");
  const shown = shownSettingsPath(r.settingsPath, r.home);
  const hooksShown = shownSettingsPath(r.hooksDir, r.home);
  const dry = opts.dryRun === true;
  const copies = existsSync(r.hooksDir);
  let backup: string | undefined;
  if (!dry) {
    if (plan.next) {
      const written = writeSettings(opts, r, edit.read, plan.next);
      if (refused(written)) return written;
      backup = written.backup;
    }
    removeCopies(r.hooksDir);
  }
  if (opts.json) {
    return {
      exitCode: 0,
      out: JSON.stringify(
        {
          ok: true,
          action: "off",
          dry_run: dry,
          changed: plan.next !== undefined || copies,
          settings: { file: r.settingsPath, shown, removed: plan.removed, backup: backup ?? null },
          scripts: { dir: r.hooksDir, removed: copies },
        },
        null,
        2,
      ),
    };
  }
  const lines: string[] = [];
  lines.push(dry ? "Delivery off, dry run: nothing was written." : plan.next || copies ? "Delivery: off" : "Delivery: off (nothing changed)");
  lines.push(`Settings: ${shown}: ${plan.removed ? settingsChange(plan, { add: "", replace: "", remove: dry ? "would remove" : "removed" }) : "no Tidegap hooks"}`);
  if (backup) lines.push(`Backup:   ${shownSettingsPath(backup, r.home)}`);
  lines.push(`Scripts:  ${hooksShown}: ${copies ? (dry ? "would remove" : "removed") : "none"}`);
  if (!dry && plan.next) lines.push(OPEN_SESSIONS);
  return { exitCode: 0, out: lines.join("\n") };
}
