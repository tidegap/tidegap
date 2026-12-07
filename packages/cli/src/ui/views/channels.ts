/**
 * `GET /api/view/channels` (redesign U40): Settings › Notifications, worded
 * on the server. The daily summary on top; one list of channels, set-up ones
 * first (connected, then failing or with a problem, then off), each with its
 * state word, its last message, its failure sentence and the acts it has
 * now; kinds not set up as one line each with Set up and the one-step form
 * from the kind's descriptor; Telegram's token, pairing, paired and problem
 * states. Every act names the request the page sends as it is.
 *
 * Secrets never leave the server: a secret field shows as its hint only
 * (`…4f2a`), Telegram's token as "token ends in 4f2a" (as the design draws
 * it), and the paired chat by its label, never its id. Telegram's events and
 * quiet hours change through `POST /api/view/telegram-events`, which finds
 * the paired chat on the server, so the page never needs the chat id.
 */

import { EVENT_KINDS, type EventKind, type KindDescriptorData } from "@tidegap/core";

import type { ChannelStatus, DigestStatus } from "../../channels/channel-setup.js";
import { SETUP_TEXT, type StatusLookup, type TelegramStatus } from "../../channels/telegram-setup.js";
import type { ApiContext, ApiResponse } from "../api.js";
import type { ActionState, Confirm } from "./actions.js";
import { formatterFor, machine, type Formatter } from "./words.js";

const DOCS = "https://www.tidegap.com/docs#";

export const EVENT_LABELS: Readonly<Record<EventKind, string>> = {
  task_done: "Task finished",
  task_failed: "Task failed",
  clean_window: "Clean window starts",
  not_ready: "Tasks cannot run",
  digest: "Daily summary",
};

const QUIET_LABEL = "Quiet at night, 22:00–09:00";
const QUIET_SHORT = "quiet 22:00–09:00";
const TEST_SENT = "Test message sent.";
const TELEGRAM_REFUSED = "Telegram refused this token.";
const LOOKUP_FAILED = "Telegram did not answer just now, so the bot's name is missing. Open this section again to retry.";
/** The longest wait for Telegram's answer about the bot while this section opens. */
export const BOT_LOOKUP_TIMEOUT_MS = 5_000;

/** The mark drawn before each channel's name. */
const MARK: Readonly<Record<string, string>> = {
  telegram: "T",
  email: "@",
  slack: "S",
  discord: "D",
  ntfy: "n",
  pushover: "P",
  webhook: "W",
  shortcuts: "⌘",
  command: ">_",
};

/** The list's states and their words; `rank` orders set-up channels (connected first). */
type ChannelState = "connected" | "failing" | "problem" | "pairing" | "not_paired" | "off" | "not_set_up";
const STATE: Readonly<Record<ChannelState, { label: string; tone: "ok" | "danger" | "warn" | "muted"; rank: number }>> = {
  connected: { label: "Connected", tone: "ok", rank: 0 },
  failing: { label: "Failing", tone: "danger", rank: 1 },
  problem: { label: "Problem", tone: "danger", rank: 1 },
  pairing: { label: "Waiting for Telegram", tone: "warn", rank: 1 },
  not_paired: { label: "Not paired", tone: "warn", rank: 1 },
  off: { label: "Off", tone: "muted", rank: 2 },
  not_set_up: { label: "Not set up", tone: "muted", rank: 3 },
};

/** Kinds named by a common noun, lower case inside a sentence ("Set up email"). */
const COMMON_NOUN: ReadonlySet<string> = new Set(["email", "webhook", "command"]);

/** A request the page sends as it is: `path` with `body` (none when absent). */
interface Act {
  label: string;
  state: ActionState;
  method?: "POST";
  path?: string;
  body?: Record<string, unknown>;
  /** The toast once it worked. */
  done?: string;
  /** Telegram's Disconnect: a box under the question that adds `{[key]: true}` to the body when ticked; `checked` is how it starts. */
  option?: { label: string; hint: string; key: string; checked: boolean };
  /** The act only reads the view again (Check again). */
  refetch?: true;
  /** The act opens the form below (Set up, Edit, Change token…). */
  opens?: "form" | "token";
}

const ALLOWED: ActionState = { allowed: true };

function act(label: string, path: string | undefined, extra: Partial<Act> = {}, confirm?: Confirm): Act {
  return { label, state: confirm ? { allowed: true, confirm } : ALLOWED, ...(path ? { method: "POST", path } : {}), ...extra };
}

/** "today 14:02", "14:02" for today. */
function lastLine(last: ChannelStatus["last"] | undefined, fmt: Formatter): string | null {
  if (!last?.at) return null;
  return last.ok ? `last message ${fmt.when(last.at)} ✓` : `last message ${fmt.when(last.at)} failed`;
}

/** The events a channel sends, as switches. */
function eventSwitches(selected: readonly EventKind[]): { kind: EventKind; label: string; on: boolean }[] {
  return EVENT_KINDS.map((kind) => ({ kind, label: EVENT_LABELS[kind], on: selected.includes(kind) }));
}

/** "Task finished, Task failed · quiet 22:00–09:00 · last message 14:02 ✓". */
function summaryLine(events: readonly EventKind[], quiet: string, last: string | null): string {
  const parts = [events.length ? EVENT_KINDS.filter((k) => events.includes(k)).map((k) => EVENT_LABELS[k]).join(", ") : "No events"];
  if (quiet === "night") parts.push(QUIET_SHORT);
  if (last) parts.push(last);
  return parts.join(" · ");
}

/** The question before typed text is dropped (design "Confirmations", as the job form). */
const DISCARD = { title: "Discard what you typed?", body: "Nothing in this form is saved yet.", keep: "Keep editing", discard: "Discard" };

/**
 * The email card of the new page (mockup `settings-channels`, design.md "Email
 * form"): its own short words over the descriptor's, which the released
 * routes and the old page keep. The per-service steps go behind "Where to get
 * one"; the server and port behind a disclosure that names them.
 */
const EMAIL = {
  intro: "Tidegap sends through your own mail account. Use an app password, not your main password.",
  steps_label: "Where to get one",
  presets_label: "Mail service",
  presets: [
    { id: "gmail", label: "Gmail" },
    { id: "icloud", label: "iCloud" },
    { id: "fastmail", label: "Fastmail" },
  ],
  other: { id: "other", label: "Other", values: { host: "" }, opens_advanced: true },
  advanced: "Server and port",
  fields: {
    user: { label: "Your address", placeholder: "Your mail address" },
    password: { label: "App password" },
    to: { label: "Send to", placeholder: "Same as your address", advanced: false },
    from: { placeholder: "Same as your address" },
  } as Record<string, { label?: string; placeholder?: string; advanced?: boolean }>,
};

/** "Server and port · smtp.gmail.com:465", or the bare words with no server. */
function serverLabel(values: Record<string, unknown> | undefined): string {
  const host = values?.host ? String(values.host) : "";
  return host ? `${EMAIL.advanced} · ${host}:${String(values?.port ?? 465)}` : EMAIL.advanced;
}

type Preset = { id: string; label: string; values: Record<string, unknown>; note: string | null; advanced_label?: string; opens_advanced?: boolean };

/** The service choice: the descriptor's presets, or the email card's own four; `value` is the one chosen when the card opens. */
function presetsOf(d: KindDescriptorData, status: ChannelStatus | undefined): { label: string; value: string | null; options: Preset[] } | null {
  if (!d.presets?.length) return null;
  if (d.kind !== "email") {
    const options = d.presets.map((p) => ({ id: p.id, label: p.label, values: p.values, note: p.note ?? null }));
    return { label: "Service", value: status ? null : (options[0]?.id ?? null), options };
  }
  const byId = new Map(d.presets.map((p) => [p.id, p]));
  const options: Preset[] = EMAIL.presets
    .filter((p) => byId.has(p.id))
    .map((p) => {
      const values = byId.get(p.id)!.values as Record<string, unknown>;
      return { id: p.id, label: p.label, values, note: null, advanced_label: serverLabel(values) };
    });
  options.push({ ...EMAIL.other, note: null, advanced_label: EMAIL.advanced });
  const host = status?.fields.host;
  const value = !status ? (options[0]?.id ?? null) : (options.find((o) => o.values.host && o.values.host === host)?.id ?? EMAIL.other.id);
  return { label: EMAIL.presets_label, value, options };
}

/** The one-step form of a kind, from its descriptor; a set-up channel's stored values fill it, its secrets as hints only. */
function formOf(d: KindDescriptorData, status: ChannelStatus | undefined): Record<string, unknown> {
  const email = d.kind === "email";
  const fields = d.fields.map((f) => {
    const own = email ? EMAIL.fields[f.name] : undefined;
    return {
      name: f.name,
      label: own?.label ?? f.label,
      input: f.input,
      required: f.required === true,
      secret: f.secret === true,
      placeholder: own?.placeholder ?? f.placeholder ?? null,
      // The email card is short: no hint under its fields.
      help: email ? null : (f.help ?? null),
      advanced: own?.advanced ?? f.advanced === true,
      options: f.options ?? null,
      min: f.min ?? null,
      max: f.max ?? null,
      max_length: f.maxLength ?? null,
      value: !f.secret && status && status.fields[f.name] !== undefined ? status.fields[f.name] : (f.default ?? null),
      // The design draws no part of a stored secret in the form: only that it is kept.
      stored: f.secret && status?.secrets[f.name] ? "Stored. Leave empty to keep it." : null,
      show: f.input === "password" ? "Show" : null,
      hide: f.input === "password" ? "Hide" : null,
    };
  });
  const presets = presetsOf(d, status);
  const chosen = presets?.options.find((o) => o.id === presets.value);
  return {
    title: status ? `Edit ${d.label}` : `Set up ${COMMON_NOUN.has(d.kind) ? d.label.toLowerCase() : d.label}`,
    intro: email ? EMAIL.intro : d.description,
    steps: d.steps.slice(0, 4),
    // Steps with a name are drawn folded under it, not above the fields.
    steps_label: email ? EMAIL.steps_label : null,
    works_with: d.worksWith ?? null,
    presets,
    fields,
    advanced_label: email ? (status ? serverLabel(status.fields) : (chosen?.advanced_label ?? EMAIL.advanced)) : "More settings",
    note: "Connect sends a test message, then saves.",
    cancel: "Cancel",
    connect: act("Connect", "/api/integrations/channels/connect", { body: { kind: d.kind }, done: `${d.label} connected.` }),
    busy: "Connecting…",
    discard: DISCARD,
    // The email card's steps say it all (design.md "Email form"): no docs link under its intro.
    docs: email ? null : { label: "How to set it up", href: `${DOCS}${d.docsAnchor}` },
  };
}

/**
 * What the row itself draws at its right edge: the state dot or not (of the
 * kinds not set up only the first), the acts drawn there (the rest go under
 * the name once it opens), the one drawn as primary, and Open for a set-up
 * row that opens to more.
 */
interface Row {
  dot: boolean;
  acts: string[];
  primary: string | null;
  open: string | null;
}

const OPEN = "Open";
/** The words after an events or quiet-hours change. */
const SETTINGS_DONE = "Saved. The next message follows it.";

/** One kind that is not Telegram: set up or not. */
function channelEntry(d: KindDescriptorData, status: ChannelStatus | undefined, fmt: Formatter, nowMs: number): Record<string, unknown> {
  const base = { kind: d.kind, label: d.label, mark: MARK[d.kind] ?? d.label.charAt(0), docs: `${DOCS}${d.docsAnchor}` };
  if (!status) {
    return {
      ...base,
      line: d.description,
      state: "not_set_up",
      state_label: STATE.not_set_up.label,
      tone: STATE.not_set_up.tone,
      summary: null,
      problem: null,
      warning: null,
      events: null,
      quiet: null,
      acts: { set_up: act("Set up", undefined, { opens: "form" }) },
      row: { dot: false, acts: ["set_up"], primary: null, open: null } satisfies Row,
      form: formOf(d, undefined),
    };
  }
  const id = encodeURIComponent(status.id);
  const state: ChannelState = status.state === "disconnected" ? "off" : status.state === "error" ? "failing" : "connected";
  const last = lastLine(status.last, fmt);
  let problem: { text: string; hint: string | null } | null = null;
  if (state === "failing") {
    const retryAt = status.last?.retry_at ? Date.parse(status.last.retry_at) : NaN;
    const wait = Number.isFinite(retryAt) ? Math.ceil((retryAt - nowMs) / 60_000) : 0;
    problem = {
      text: `The last message did not arrive. ${status.error ?? "The receiver did not take it."}${wait > 0 ? ` Retrying in ${wait} min.` : ""}`,
      hint: "Press Send test to check, or Edit to fix the address.",
    };
  } else if (state === "off") {
    problem = { text: "Disconnected; its settings are kept.", hint: null };
  }
  const remove = act("Remove…", `/api/integrations/channels/${id}/remove`, { done: `Removed ${d.label}.` }, {
    title: `Remove ${d.label}?`,
    body: "Tidegap stops sending to it and deletes its settings and secrets. To use it again, set it up again.",
    keep: "Keep",
    go: "Remove",
  });
  const acts: Record<string, Act> =
    state === "off"
      ? {
          connect: act("Connect", "/api/integrations/channels/connect", { body: { kind: d.kind }, done: `${d.label} connected.` }),
          edit: act("Edit", undefined, { opens: "form" }),
          remove,
        }
      : {
          test: act("Send test", `/api/integrations/channels/${id}/test`, { done: TEST_SENT }),
          edit: act("Edit", undefined, { opens: "form" }),
          disconnect: act("Disconnect", `/api/integrations/channels/${id}/disconnect`, { done: "Disconnected; its settings are kept." }),
          remove,
        };
  return {
    ...base,
    line: status.target,
    state,
    state_label: STATE[state].label,
    tone: STATE[state].tone,
    summary: summaryLine(status.events, status.quiet, last),
    last,
    problem,
    warning: status.warning === "cleartext" ? "Messages to this address travel unencrypted (plain http)." : null,
    events: eventSwitches(status.events),
    quiet: { label: QUIET_LABEL, on: status.quiet === "night" },
    settings: { method: "POST", path: `/api/integrations/channels/${id}/settings`, done: SETTINGS_DONE },
    acts,
    row: (state === "off"
      ? { dot: true, acts: ["connect", "edit"], primary: null, open: null }
      : { dot: true, acts: [], primary: null, open: state === "failing" ? null : OPEN }) satisfies Row,
    form: formOf(d, status),
  };
}

/** The token step: three short steps and one field. */
function tokenForm(): Record<string, unknown> {
  return {
    steps: [
      { text: "Open @BotFather in Telegram.", copy: "@BotFather" },
      { text: "Send /newbot and pick a name. Use a new bot for Tidegap only.", copy: null },
      { text: "Paste the token it sends you here.", copy: null },
    ],
    field: { name: "token", label: "Bot token", placeholder: "123456789:AA…", hint: "Connect checks it with Telegram and saves it. It is never shown again." },
    // Connect saves the token, then starts pairing.
    connect: act("Connect", "/api/integrations/telegram/token", { done: "Token saved." }),
    then: { method: "POST", path: "/api/integrations/telegram/pair" },
    cancel: "Cancel",
    busy: "Connecting…",
    discard: DISCARD,
  };
}

/** A sentence about the token or the bot, in the one wording the design asks for. */
function telegramError(text: string | undefined): { text: string; hint: string | null; tone: ProblemTone } {
  if (!text || text === SETUP_TEXT.refused || text === SETUP_TEXT.listener_unauthorized) return { text: TELEGRAM_REFUSED, hint: "Paste a new token from @BotFather.", tone: "danger" };
  return { text, hint: null, tone: "danger" };
}

/** A problem's tone: `danger` when nothing arrives or the bot is not Tidegap's alone, `warn` when messages still arrive. */
type ProblemTone = "danger" | "warn";

/** How often the page reads the answer again while pairing runs, and how long past the deadline it keeps reading. */
export const PAIR_READ_EVERY_S = 3;
const PAIR_READ_GRACE_MS = 60_000;

/** Telegram's entry: the token step, pairing, paired, or a problem. */
function telegramEntry(t: TelegramStatus, row: ChannelStatus | undefined, fmt: Formatter, nowMs: number): Record<string, unknown> {
  const bot = t.bot_username ? `@${t.bot_username}` : "the bot";
  const base = {
    kind: "telegram",
    label: "Telegram",
    mark: MARK.telegram,
    docs: `${DOCS}telegram-setup`,
    intro: "Get a message when a task finishes, and send /queue, /later or /cancel from the chat.",
    copy: "Copy",
    copied: "Copied.",
  };
  const changeToken = (confirm: boolean) =>
    act("Change token…", undefined, { opens: "token" }, confirm
      ? { title: "Change the bot token?", body: "A token of another bot ends the pairing with this chat; you then pair again.", keep: "Keep", go: "Change token" }
      : undefined);
  const removeToken = act("Remove token…", "/api/integrations/telegram/disconnect", { body: { forget_token: true }, done: "Token removed." }, {
    title: "Remove the bot token?",
    body: "Tidegap deletes the saved token. You will need a token from @BotFather to connect again.",
    keep: "Keep",
    go: "Remove token",
  });
  const bot_line = t.token_hint ? `${bot} · token ends in ${t.token_hint}` : null;
  const empty = {
    bot: bot_line,
    paired_with: null,
    commands: null,
    last: null,
    problems: [],
    pairing: null,
    events: null,
    quiet: null,
    settings: null,
    avatar: null,
    manual: null,
    profile_error: t.profile_error ?? null,
    lookup_error: t.bot_lookup_failed ? LOOKUP_FAILED : null,
    row: { dot: true, acts: [], primary: null, open: OPEN } as Row,
  };

  if (t.state === "not_configured") {
    return { ...base, ...empty, line: "Not set up", state: "not_set_up", state_label: STATE.not_set_up.label, tone: STATE.not_set_up.tone, acts: { set_up: act("Set up", undefined, { opens: "token" }) }, row: { dot: false, acts: ["set_up"], primary: null, open: null }, token: tokenForm() };
  }
  if (t.state === "pairing" && t.pairing) {
    const p = t.pairing;
    const expires = Date.parse(p.expires_at);
    return {
      ...base,
      ...empty,
      line: bot_line,
      state: "pairing",
      state_label: STATE.pairing.label,
      tone: STATE.pairing.tone,
      pairing: {
        intro: `Scan the code with your phone, or open the link, then press Start in Telegram. Or send the command to @${p.bot_username}.`,
        code: { label: "Code", value: p.code, text: p.code.length === 6 ? `${p.code.slice(0, 3)} ${p.code.slice(3)}` : p.code },
        command: { label: "Command", value: `/pair ${p.code}` },
        link: { label: "Link", value: p.link, text: p.link.replace(/^https:\/\//, "") },
        open: { label: "Open in Telegram", href: p.link },
        copy: "Copy",
        qr: { label: "QR code that opens the pairing link" },
        // The page counts the time down and puts it in for `{t}`.
        countdown: { expires_at: p.expires_at, seconds_left: Number.isFinite(expires) ? Math.max(0, Math.round((expires - nowMs) / 1000)) : 0, line: "{t} left" },
        // Pairing ends on the server (a chat paired, the deadline, wrong codes): the page reads the answer this often to see it,
        // until a while past the deadline; then `null`, and the page reads no more.
        read_every_s: !Number.isFinite(expires) || nowMs < expires + PAIR_READ_GRACE_MS ? PAIR_READ_EVERY_S : null,
      },
      acts: { cancel: act("Cancel", "/api/integrations/telegram/pair/cancel") },
      token: null,
    };
  }
  if (t.state === "paired") {
    const listener = t.listener?.state ?? "not_running";
    const problems: { text: string; hint: string | null; tone: ProblemTone; acts: Record<string, Act> }[] = [];
    if (listener === "conflict") {
      problems.push({
        text: "Another program reads this bot's messages.",
        hint: "Telegram gives each message to one reader only. Stop the other program, or make a new bot for Tidegap.",
        tone: "danger",
        acts: { check_again: act("Check again", undefined, { refetch: true }), change_token: changeToken(true) },
      });
    } else if (listener === "unauthorized") {
      problems.push({ ...telegramError(undefined), acts: { change_token: changeToken(true) } });
    } else if (listener === "not_running") {
      const network = t.listener?.message === SETUP_TEXT.listener_network;
      problems.push({
        text: network ? "Commands do not work: the listener cannot reach Telegram." : "Commands do not work: the listener is not running.",
        hint: network ? "Messages still arrive once the internet connection is back; check it." : "Messages still arrive; /queue and /cancel are not read.",
        tone: "warn",
        acts: network ? { check_again: act("Check again", undefined, { refetch: true }) } : { start_listener: act("Start listener", "/api/integrations/telegram/listener/start", { done: "Listener started." }) },
      });
    }
    const state: ChannelState = problems.length ? "problem" : "connected";
    const label = t.chat?.label ? t.chat.label : "a chat";
    const last = lastLine(row?.last, fmt);
    return {
      ...base,
      ...empty,
      line: `${bot} · paired with ${label}`,
      state,
      state_label: STATE[state].label,
      tone: STATE[state].tone,
      // The row says the commands are read before what it sends (mockup: "Listening for commands · …").
      summary: row ? `${listener === "running" ? "Listening for commands · " : ""}${summaryLine(row.events, row.quiet, last)}` : null,
      paired_with: { label: "Paired with", value: label },
      commands:
        listener === "running"
          ? { label: "Commands", value: "Listening ✓ · /queue, /later, /cancel work" }
          : listener === "manual"
            ? { label: "Commands", value: "Read while tidegap channels serve runs" }
            : { label: "Commands", value: "Not read now" },
      last: { label: "Last message", value: row?.last?.at ? `${fmt.dayTime(row.last.at)} ${row.last.ok ? "✓" : "failed"}` : "None yet" },
      bot: bot_line ? { label: "Bot", value: bot_line } : null,
      problems,
      manual:
        listener === "manual"
          ? { title: `On a ${machine()} without a listener service`, lead: "Keep this running in a terminal:", value: "tidegap channels serve", copy: "Copy" }
          : null,
      events: row ? eventSwitches(row.events) : null,
      quiet: row ? { label: QUIET_LABEL, on: row.quiet === "night" } : null,
      settings: { method: "POST", path: "/api/view/telegram-events", done: SETTINGS_DONE },
      avatar: { before: "Give the bot Tidegap's picture:", link: "Download avatar", href: "/tidegap-avatar.png", after: ", then in @BotFather send /setuserpic." },
      acts: {
        test: act("Send test message", "/api/integrations/telegram/test", { done: TEST_SENT }),
        change_token: changeToken(true),
        disconnect: {
          ...act("Disconnect…", "/api/integrations/telegram/disconnect", { body: {}, done: "Telegram disconnected." }, {
            title: "Disconnect Telegram?",
            body: `Tidegap stops sending to ${bot} and stops reading its commands.`,
            keep: "Keep",
            go: "Disconnect",
          }),
          option: { label: "Also delete the bot token", hint: "You will need a token from @BotFather to connect again.", key: "forget_token", checked: false },
        },
      },
      token: tokenForm(),
    };
  }
  // A saved token without a chat: refused, a failed pairing, or not paired yet.
  const problem = t.state === "error" ? telegramError(t.error) : null;
  const state: ChannelState = problem ? "problem" : "not_paired";
  return {
    ...base,
    ...empty,
    line: bot_line ?? "Token saved",
    state,
    state_label: STATE[state].label,
    tone: STATE[state].tone,
    problems: problem ? [{ ...problem, acts: {} }] : [],
    acts: {
      ...(problem?.text === TELEGRAM_REFUSED ? {} : { pair: act("Connect", "/api/integrations/telegram/pair") }),
      change_token: changeToken(false),
      remove_token: removeToken,
    },
    token: tokenForm(),
  };
}

interface Overview {
  telegram: TelegramStatus;
  kinds: KindDescriptorData[];
  channels: ChannelStatus[];
  digest?: DigestStatus;
}

/**
 * The integrations answer (it applies the guarded-folder rule), or the
 * sentence why there is none. `lookup` says whether and how long Telegram
 * may be asked about the bot.
 */
async function overview(ctx: ApiContext, lookup: StatusLookup): Promise<Overview | { blocked: string } | null> {
  if (!ctx.integrations) return null;
  const out = await ctx.integrations.overview(lookup);
  if (out.status !== 200) return { blocked: (out.body as { error?: string }).error ?? "Tidegap cannot read the notification settings." };
  return out.body as Overview;
}

function kindRank(kinds: readonly KindDescriptorData[], kind: string): number {
  const i = kinds.findIndex((k) => k.kind === kind);
  return i < 0 ? kinds.length : i;
}

/** The times the daily summary may be set to, 24-hour, one per hour; a stored time off the hour is listed in its place. */
export function digestTimes(at: string | undefined): { value: string; label: string }[] {
  const times = Array.from({ length: 24 }, (_, h) => `${String(h).padStart(2, "0")}:00`);
  if (at && /^\d\d:\d\d$/.test(at) && !times.includes(at)) times.push(at);
  return times.sort().map((t) => ({ value: t, label: t }));
}

/** The section from an overview. */
function section(o: Overview, fmt: Formatter, nowMs: number): Record<string, unknown> {
  const pairedId = o.telegram.chat?.channel_id;
  const telegramRow = o.channels.find((c) => c.kind === "telegram" && (pairedId === undefined || c.id === pairedId));
  const entries: Record<string, unknown>[] = [];
  for (const d of o.kinds) {
    if (d.kind === "telegram") entries.push(telegramEntry(o.telegram, telegramRow, fmt, nowMs));
    else entries.push(channelEntry(d, o.channels.find((c) => c.kind === d.kind && c.id === d.kind), fmt, nowMs));
  }
  const rank = (e: Record<string, unknown>) => STATE[e.state as ChannelState].rank;
  entries.sort((a, b) => rank(a) - rank(b) || kindRank(o.kinds, a.kind as string) - kindRank(o.kinds, b.kind as string));
  // Of the kinds not set up, the first shows its state and a primary Set up (mockup).
  const firstNew = entries.find((e) => e.state === "not_set_up");
  if (firstNew) firstNew.row = { ...(firstNew.row as Row), dot: true, primary: "set_up" };
  const digest = o.digest;
  return {
    title: "Notifications",
    intro: "Where Tidegap tells you that work finished, failed or cannot run.",
    digest: digest
      ? {
          label: "Daily summary at",
          at: digest.at,
          options: digestTimes(digest.at),
          line: `for channels with “Daily summary” on · ${digest.last ? `last sent ${fmt.dayTime(digest.last)}` : "Not sent yet."}`,
          save: { method: "POST", path: "/api/integrations/digest", key: "at" },
          done: "Daily summary time saved.",
        }
      : null,
    channels: entries,
    desktop: `Desktop notifications are set in the ${machine()} app's Settings and in the browser extension's options.`,
  };
}

/**
 * The Notifications item of Settings' navigation: failing channels first,
 * else the connected count. From stored settings only: opening Settings
 * never asks Telegram (a refusal already known still counts).
 */
export async function channelsNav(ctx: ApiContext): Promise<NavHint> {
  const o = await overview(ctx, { lookup: false });
  if (!o) return { hint: null, tone: null, aria: "Not available" };
  if ("blocked" in o) return { hint: null, tone: null, aria: o.blocked };
  return navOf(o);
}

type NavHint = { hint: string | null; tone: "danger" | null; aria: string };

/** The Notifications item of Settings' navigation from one overview: also sent with the section, so the item follows a change made there. */
function navOf(o: Overview): NavHint {
  const states = o.channels.filter((c) => c.kind !== "telegram").map((c) => c.state);
  const tg = o.telegram;
  const tgProblem = tg.state === "error" || (tg.state === "paired" && tg.listener !== undefined && tg.listener.state !== "running" && tg.listener.state !== "manual");
  const failing = states.filter((s) => s === "error").length + (tgProblem ? 1 : 0);
  if (failing > 0) return { hint: String(failing), tone: "danger", aria: failing === 1 ? "1 channel needs you" : `${failing} channels need you` };
  const connected = states.filter((s) => s === "connected").length + (tg.state === "paired" ? 1 : 0);
  return { hint: connected ? String(connected) : null, tone: null, aria: connected === 0 ? "No channel set up" : connected === 1 ? "1 channel connected" : `${connected} channels connected` };
}

/** `GET /api/view/channels`. */
export async function channelsView(ctx: ApiContext, params: URLSearchParams): Promise<ApiResponse> {
  const o = await overview(ctx, { timeoutMs: BOT_LOOKUP_TIMEOUT_MS });
  // Every view answers; a server without the notification routes says so.
  if (!o) return { status: 200, body: { title: "Notifications", blocked: "Notifications are not set up on this page server." } };
  const now = ctx.now?.() ?? new Date();
  if ("blocked" in o) return { status: 200, body: { title: "Notifications", blocked: o.blocked } };
  return { status: 200, body: { ...section(o, formatterFor(params, now), now.getTime()), nav: navOf(o) } };
}

/**
 * `POST /api/view/telegram-events` `{"events"?, "quiet"?}`: the paired
 * chat's events and quiet hours, through the channel settings route (its
 * checks and its rate limit), so the page never sends the chat's id. 409
 * when no chat is paired.
 */
export async function telegramEvents(ctx: ApiContext, params: URLSearchParams, body: Record<string, unknown>): Promise<ApiResponse> {
  if (!ctx.integrations) return { status: 404, body: { error: "not found" } };
  const o = await overview(ctx, { lookup: false });
  if (!o) return { status: 404, body: { error: "not found" } };
  if ("blocked" in o) return { status: 409, body: { error: o.blocked, code: "guarded_folder" } };
  // The paired chat as Telegram's setup finds it, never another Telegram row (a disabled or older one).
  const id = o.telegram.state === "paired" ? o.telegram.chat?.channel_id : undefined;
  if (!id) return { status: 409, body: { error: "Telegram is not paired with a chat. Nothing changed.", code: "not_paired" } };
  const out = await ctx.integrations.handle("POST", ["channels", id, "settings"], body);
  if (out.status !== 200) return out;
  const now = ctx.now?.() ?? new Date();
  const fresh = await overview(ctx, { timeoutMs: BOT_LOOKUP_TIMEOUT_MS });
  return {
    status: 200,
    body: { ...(fresh && !("blocked" in fresh) ? { ...section(fresh, formatterFor(params, now), now.getTime()), nav: navOf(fresh) } : {}), done: SETTINGS_DONE },
  };
}
