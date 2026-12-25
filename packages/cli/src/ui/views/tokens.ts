/**
 * `GET /api/view/tokens` (redesign U41): Settings › Browser extension, and
 * the General section the Settings view carries. Each access token with its
 * kind, when it was added and last used, and Revoke with its question;
 * revoked tokens stay listed, grey, so the person knows why an extension
 * stopped. "Connect the browser extension" makes an extension token
 * (`POST /api/clients`, the page token only), so in the Mac window Create
 * and Revoke are grey with the reason; the Mac app pairs itself.
 *
 * No token or hash is ever in an answer: the registry lists names, kinds and
 * times only, and "last used" comes from the use file beside it.
 */

import { createRequire } from "node:module";

import type { ApiContext, ApiResponse } from "../api.js";
import { CLIENT_NAME_MAX, ClientRegistryError, type ClientInfo, type ClientKind, type ClientUse } from "../clients.js";
import type { ActionState, Confirm } from "./actions.js";
import { runningCopy } from "../../update/install-kind.js";
import type { UpdateFacts } from "../../update/sentence.js";
import { stepFor } from "../../update/page-words.js";
import { updateOf } from "./needs-you.js";
import { countText, formatterFor, machine, TYPED_DISCARD, UPDATE_WORDS, updateSentence, type Formatter } from "./words.js";

/** A use this recent reads "in use now". */
const IN_USE_MS = 2 * 60_000;

const KIND_LABEL: Readonly<Record<ClientKind, string>> = { extension: "Browser extension", macos: "Mac app" };

/** The CLI's version, read once. */
let version: string | undefined;
function cliVersion(): string {
  if (version === undefined) {
    try {
      version = (createRequire(import.meta.url)("../../../package.json") as { version?: string }).version ?? "unknown";
    } catch {
      version = "unknown";
    }
  }
  return version;
}

/** The reason Create and Revoke are grey in the Mac window: one sentence for both, drawn once above the list. */
function browserOnly(): string {
  return `Create and Revoke work in a browser only: this window uses the Mac app's own access. Open the page from tidegap ui in your browser.`;
}

/** "last used 5 min ago", "in use now", "never used". */
function usedText(use: ClientUse | undefined, fmt: Formatter, nowMs: number): string {
  const at = use?.last_used_at ? Date.parse(use.last_used_at) : NaN;
  if (!Number.isFinite(at)) return "never used";
  return nowMs - at < IN_USE_MS ? "in use now" : `last used ${fmt.ago(at)}`;
}

function addedText(kind: ClientKind, createdAt: string, fmt: Formatter): string {
  if (kind === "macos") return `paired by itself on ${fmt.shortDate(createdAt)}`;
  const ago = fmt.ago(createdAt);
  return ago === "just now" ? "added just now" : `added ${ago}`;
}

/** The new token's card title: `POST /api/clients` gives it with the token, as only that answer knows the stored name. */
export function createdTitle(name: string): string {
  return `Access token for “${name}”`;
}

/** A refused name, in the plain words the page shows at the field (the route's `error` keeps its released text). */
export const NAME_REFUSED = `Give it a name of 1 to ${CLIENT_NAME_MAX} characters.`;

function revokeConfirm(name: string, kind: ClientKind): Confirm {
  return {
    title: `Revoke “${name}”?`,
    body:
      kind === "macos"
        ? `Its access token stops working on its next request. To use the Mac app again, reconnect it in App Settings.`
        : "Its access token stops working on its next request. To use the extension again, connect it again for a new token.",
    keep: "Keep",
    go: "Revoke",
  };
}

export interface TokenLine {
  id: string;
  name: string;
  kind: ClientKind;
  kind_label: string;
  state: "active" | "revoked";
  /** "Revoked" beside the name of a revoked token, else null. */
  state_label: string | null;
  line: string;
  /**
   * Revoke…, absent on a revoked token. `path` is the request; `reason_with`
   * `"browser_only"` when its reason is the answer's `browser_only` sentence,
   * drawn once above the list (the Mac window), so the grey button points at it.
   */
  revoke: { label: string; state: ActionState; path: string; done: string; reason_with: "browser_only" | null } | null;
}

/** Every token: live ones in the order they were made, then revoked ones, newest first. */
function tokenLines(ctx: ApiContext, live: readonly ClientInfo[], fmt: Formatter, nowMs: number): TokenLine[] {
  const uses = ctx.clients!.uses();
  const page = ctx.caller === undefined || ctx.caller === "page";
  const active: TokenLine[] = live.map((c) => ({
    id: c.id,
    name: c.name,
    kind: c.kind,
    kind_label: KIND_LABEL[c.kind],
    state: "active",
    state_label: null,
    line: `${KIND_LABEL[c.kind]} · ${addedText(c.kind, c.created_at, fmt)} · ${usedText(uses[c.id], fmt, nowMs)}`,
    revoke: {
      label: "Revoke…",
      state: page ? { allowed: true, confirm: revokeConfirm(c.name, c.kind) } : { allowed: false, reason: browserOnly() },
      path: `/api/clients/${encodeURIComponent(c.id)}/revoke`,
      done: `Revoked “${c.name}”.`,
      reason_with: page ? null : "browser_only",
    },
  }));
  const liveIds = new Set(live.map((c) => c.id));
  const revoked: TokenLine[] = Object.entries(uses)
    .filter(([id, u]) => u.revoked_at && u.name && u.kind && !liveIds.has(id))
    .sort((a, b) => Date.parse(b[1].revoked_at!) - Date.parse(a[1].revoked_at!))
    .map(([id, u]) => ({
      id,
      name: u.name!,
      kind: u.kind!,
      kind_label: KIND_LABEL[u.kind!],
      state: "revoked",
      state_label: "Revoked",
      line: `Revoked ${fmt.shortDate(u.revoked_at!)} · its token no longer works`,
      revoke: null,
    }));
  return [...active, ...revoked];
}

/** The live tokens, or the sentence why the list cannot be read. */
function liveTokens(ctx: ApiContext): ClientInfo[] | string {
  if (!ctx.clients) return "Access tokens are not available on this page server.";
  try {
    return ctx.clients!.list();
  } catch (err) {
    if (err instanceof ClientRegistryError) return "Tidegap cannot read its list of access tokens. Run tidegap clients list in a terminal to see why.";
    throw err;
  }
}

/** The Browser extension item of Settings' navigation: the number of connected extensions (from `live` when the caller read it already). */
export function tokensNav(ctx: ApiContext, live: ClientInfo[] | string = ctx.clients ? liveTokens(ctx) : ""): { hint: string | null; tone: null; aria: string } {
  if (!ctx.clients) return { hint: null, tone: null, aria: "Not available" };
  if (typeof live === "string") return { hint: null, tone: null, aria: live };
  const n = live.filter((c) => c.kind === "extension").length;
  if (n === 0) return { hint: null, tone: null, aria: "No browser extension connected" };
  return { hint: countText(n), tone: null, aria: n === 1 ? "1 browser extension connected" : `${countText(n)} browser extensions connected` };
}

/** `GET /api/view/tokens`. */
export function tokensView(ctx: ApiContext, params: URLSearchParams): ApiResponse {
  const now = ctx.now?.() ?? new Date();
  const fmt = formatterFor(params, now);
  const live = liveTokens(ctx);
  const page = ctx.caller === undefined || ctx.caller === "page";
  const tokens = typeof live === "string" ? [] : tokenLines(ctx, live, fmt, now.getTime());
  const create: ActionState = page ? { allowed: true } : { allowed: false, reason: browserOnly() };
  return {
    status: 200,
    body: {
      title: "Browser extension",
      intro: "The extension shows your queue in the browser toolbar. It can move, cancel and run tasks and pause jobs; it cannot reply, edit jobs or open Settings.",
      // The Mac window's one reason for every grey Create and Revoke, drawn once above the list; null in a browser.
      browser_only: page ? null : browserOnly(),
      tokens,
      empty: tokens.length === 0 && typeof live !== "string" ? "No access token yet. Connect the browser extension below." : null,
      error: typeof live === "string" ? live : null,
      // The Settings nav item from the same read, so it follows a Create or a Revoke made here.
      nav: tokensNav(ctx, live),
      connect: {
        title: "Connect the browser extension",
        // No name to type in the Mac window: only Create, grey with its reason, is drawn there (mockup `apps`).
        name: page ? { label: "Name", note: "so you know it later", placeholder: "Chrome on this Mac", max: CLIENT_NAME_MAX } : null,
        // Asked when the person leaves with a typed name; an untouched field asks nothing.
        discard: TYPED_DISCARD,
        create: { label: "Create access token", state: create, reason_with: page ? null : "browser_only", method: "POST", path: "/api/clients", body: { kind: "extension" } },
        created: {
          hint: "Shown only now. Copy it and paste it into the extension's options, under Access token.",
          copy: "Copy",
          copied: "Copied.",
          copy_failed: "Copy did not work here. The token is selected: copy it with the keyboard.",
          steps: ["Click the Tidegap icon in the browser toolbar, then Options.", "Paste the token, press Save, then Test connection."],
          done: "Done",
        },
      },
    },
  };
}

/**
 * The Update row of Settings › General: the release check's sentence, the
 * last run's progress or result, and the Update button where the copy has an
 * update step (grey while a run is live). A copy with none gets its step.
 */
function updateRow(u: UpdateFacts, text: string): Record<string, unknown> {
  const run = u.run;
  const live = run?.state === "running";
  const progress = live && run.target ? UPDATE_WORDS.progress.replace("{target}", () => run.target).replace("{step}", () => run.step) : run?.line;
  const newer = u.state === "newer" && !u.restart_needed;
  return {
    label: UPDATE_WORDS.label,
    text,
    run: run ? { state: run.state, text: progress || UPDATE_WORDS.progressStarting } : null,
    button: newer && u.command ? { label: UPDATE_WORDS.button, busy: UPDATE_WORDS.buttonBusy, disabled: live } : null,
    step: newer && !u.command ? stepFor(runningCopy().kind) : null,
  };
}

/** Settings › General: the theme, the version and the release check, this page and help. */
export function generalSection(ctx: ApiContext): Record<string, unknown> {
  const where = machine();
  const update = updateOf(ctx);
  const sentence = updateSentence(update);
  const appearance = ctx.appearance?.handle("GET", {});
  const mac = ctx.caller === "macos";
  return {
    title: "General",
    intro: "How the page looks and what this Tidegap is.",
    appearance:
      appearance?.status === 200
        ? { label: "Appearance", ...(appearance.body as Record<string, unknown>) }
        : appearance
          ? { label: "Appearance", blocked: (appearance.body as { error?: string }).error ?? "Tidegap cannot read the theme." }
          : null,
    // The copy on disk: after an update it is newer than this server, and the Update row says to restart.
    version: { label: "Version", value: `tidegap ${update?.installed ?? cliVersion()}` },
    update: sentence ? updateRow(update!, sentence) : null,
    this_page: {
      label: "This page",
      text: mac
        ? "The Mac app opens this page with its own access; it is served by this Mac only."
        : `Served by this ${where} only. Its link works until Tidegap's page restarts.`,
    },
    help: {
      label: "Help",
      links: [
        { label: "Docs", href: "https://www.tidegap.com/docs" },
        { label: "Keyboard shortcuts", action: "shortcuts" },
      ],
    },
    what_is_where: {
      label: "What is where",
      text: "Grid region: which grid's forecast picks the hours. Run limits: how long a run may take and how often it retries. Notifications: Telegram, email and the other channels, quiet hours and the daily summary. Browser extension: access for the extension.",
    },
  };
}
