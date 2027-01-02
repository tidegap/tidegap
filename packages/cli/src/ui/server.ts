/**
 * `tidegap ui` HTTP server (KTD8, KTD9). Loopback only. Writes by POST, never
 * dispatches: actions go through a Scheduler with no adapters, and the
 * dispatcher (`tidegap tick` or the OpenClaw loop) runs the task.
 *
 * Security model:
 *   - binds 127.0.0.1 only; there is no host option;
 *   - every `/api/*` request (JSON and SSE) needs `Authorization: Bearer
 *     <token>`, compared in constant time. Two scopes (native clients KTD3):
 *     `page`, the random per-run token in the page link, and `client`, a
 *     long-lived `tgc_` token from the registry (`ui-clients.json`, SHA-256
 *     only; `tidegap clients`). A client token never reaches `/api/clients*`
 *     and never creates a task (`POST /api/tasks`: 403);
 *   - `POST /api/tasks/<id>/reply`, `/api/integrations*` (the Telegram bot
 *     token's screen), `/api/settings*` (the grid region, the run limits),
 *     `/api/usage/statusline` (Connect Claude Code, which edits
 *     `~/.claude/settings.json`) and `/api/service*` ("Start it with the
 *     Mac", which installs the background service) and `POST /api/update` answer the page token and a `macos` client token only,
 *     and never an extension origin, whatever the token (403). A caller that
 *     cannot reply gets `actions.reply: false`;
 *   - `POST /api/update` (the Update button) also needs the header
 *     `X-Tidegap-Confirm: update` (403 without it): a cross-site form cannot
 *     send a custom header. The route takes no version, package, path or
 *     command, and starts at most 3 updates per 10 minutes (`update-route.ts`);
 *   - `GET /api/tasks/<id>/attachments/<n>` (a run's stored file) answers
 *     the page token and a `macos` client token only, never an extension;
 *     `n` is a number, the file comes from the stored list, and the answer
 *     carries `nosniff` and a `sandbox` policy; only PNG, JPEG, GIF and WebP
 *     keep their type, the rest is an `application/octet-stream` download;
 *   - job authoring (`POST /api/jobs`, `/api/jobs/<id>/update`, `/remove`,
 *     `/api/jobs/preview`, `GET /api/jobs/secrets`) follows the same rule:
 *     the page or a `macos` token, never an extension (jobs KTD13).
 *     Pause, resume and run now take any client token. 60 job writes
 *     (create, update, remove, pause, resume, run now) and 20 previews per
 *     minute per token;
 *   - a `Host` header whose name is not 127.0.0.1, localhost or [::1] (with
 *     no port or this server's port) gets 403, which blocks DNS-rebinding
 *     pages;
 *   - an `Origin` header, when sent, must name the same loopback host, or be
 *     a browser extension origin (`chrome-extension://`, `moz-extension://`,
 *     `safari-web-extension://` plus an id). Any other origin, `null`
 *     included, gets 403. An extension origin reaches `/api/*` only, and only
 *     with a client token: the page token from an extension gets 403, and so
 *     does a static file. The origin only keeps web pages out; the token is
 *     the authentication;
 *   - no CORS headers, so other origins cannot read responses;
 *   - static files come from a fixed map; no request path touches the disk;
 *   - every write is a POST with the bearer header; routes that read a body
 *     (create, cancel, reschedule, postpone, reply, clients) need `Content-Type:
 *     application/json` (415 otherwise: a cross-site form cannot send it
 *     without a preflight, which gets no CORS answer) and at most 64 KiB
 *     (413); body-less routes (read, unread, run-now, retry, dispatcher/start,
 *     revoke, usage/statusline, service/install) refuse a non-empty body (400); bodies are strict JSON objects.
 *     No cookie is ever set.
 * The static page holds no data; it reads the token from the URL fragment,
 * which browsers never send to the server.
 */

import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

import { ATTACHMENT_TYPES, LAST_TICK_META_KEY, resolveTidegapHome, RUN_REGISTER_META_KEY, runRead, taskAttachments, TaskStore, TICK_RUNNERS_META_KEY, TICK_SLEEP_META_KEY, type Readiness } from "@tidegap/core";

import { resolveLauncher } from "../commands/install.js";
import { claudeSettingsPath } from "../claude-settings.js";
import { hookLauncher } from "../commands/statusline-setup.js";
import { actionScheduler } from "../commands/queue.js";
import { attachmentPath, attachmentsRoot } from "../jobs/attachments.js";
import { regionGetter } from "../region.js";
import { handleApi, postBodyKind, type ApiContext, type ReadinessRead } from "./api.js";
import { isJobAuthorRoute, isJobFormCheckRoute, isJobPreviewRoute, isJobWriteRoute, JOB_FORM_CHECKS_PER_MINUTE, JOB_PREVIEWS_PER_MINUTE, JOB_WRITES_PER_MINUTE } from "./jobs-api.js";
import { ClientRegistry } from "./clients.js";
import { DEFAULT_UI_PORT } from "./discovery.js";
import { Appearance, type Theme } from "./appearance.js";
import { DispatcherControl, type Spawner } from "./dispatcher.js";
import { TaskEvents, type SettingsSection } from "./events.js";
import { Integrations, type IntegrationsConfig } from "./integrations.js";
import { rateLimited, SlidingWindowLimiter } from "./rate-limit.js";
import { ServiceInstaller } from "./service-install.js";
import { PageUpdater, UPDATE_CONFIRM_HEADER, UPDATE_CONFIRM_VALUE } from "./update-route.js";

/** Largest POST body read, in bytes. */
export const MAX_BODY_BYTES = 64 * 1024;

export const LOOPBACK = "127.0.0.1";

const SECURITY_HEADERS: Record<string, string> = {
  "content-security-policy":
    "default-src 'self'; connect-src 'self'; img-src 'self' data: blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
};

const JS = "text/javascript; charset=utf-8";
const CSS = "text/css; charset=utf-8";

/** ES modules of the page. Each is listed: no path touches the disk. */
export const UI_MODULES = [
  "boot.js",
  "boot-words.js",
  "app.js",
  "api.js",
  "state.js",
  "kit.js",
  "shell.js",
  "keys.js",
  "status.js",
  "row.js",
  "row-menu.js",
  "move.js",
  "undo.js",
  "acts.js",
  "agenda.js",
  "task-pane.js",
  "reply.js",
  "attachments.js",
  "journal.js",
  "timeline.js",
  "jobs.js",
  "job-pane.js",
  "job-form.js",
  "settings.js",
  "region.js",
  "limits.js",
  "notifications.js",
  "telegram.js",
  "tokens-section.js",
  "qr.js",
] as const;

export const UI_STYLES = [
  "tokens.css",
  "components.css",
  "shell.css",
  "rows.css",
  "agenda.css",
  "task-pane.css",
  "journal.css",
  "timeline.css",
  "jobs.css",
  "job-pane.css",
  "job-form.css",
  "settings.css",
  "notifications.css",
] as const;

export const STATIC_FILES: Readonly<Record<string, { file: string; type: string }>> = {
  "/": { file: "index.html", type: "text/html; charset=utf-8" },
  // Settings › Notifications › Telegram links it ("Download avatar").
  "/tidegap-avatar.png": { file: "tidegap-avatar.png", type: "image/png" },
  ...Object.fromEntries(UI_STYLES.map((f) => [`/${f}`, { file: f, type: CSS }])),
  ...Object.fromEntries(UI_MODULES.map((f) => [`/${f}`, { file: f, type: JS }])),
};

/** `packages/cli/ui`, from both `src/ui` (tests) and `dist/ui` (published). */
export function defaultAssetDir(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "..", "..", "ui");
}

export interface UiServerOptions
  extends Omit<ApiContext, "store" | "dispatcher" | "integrations" | "appearance"> {
  token: string;
  /** Settings → Integrations; absent = no `/api/integrations` routes. */
  integrations?: IntegrationsConfig;
  /** `tidegap` launcher for Start dispatcher; default: the install step's. */
  launcher?: string[];
  /** Inject the dispatcher spawner, liveness probe and log dir (tests). */
  spawn?: Spawner;
  isAlive?: (pid: number) => boolean;
  logDir?: string;
  /** 0 (default) picks a free port. */
  port?: number;
  /** Directory of the client registry (`ui-clients.json`); default: the Tidegap home. */
  stateDir?: string;
  assetDir?: string;
  /** data_version poll interval for the change stream. */
  pollMs?: number;
}

export interface UiServer {
  port: number;
  address: string;
  url: string;
  server: Server;
  events: TaskEvents;
  close(): Promise<void>;
}

/** How long one readiness answer is reused while neither the ledger nor the last check moved. */
export const READINESS_CACHE_MS = 30_000;

/** The meta values a tick writes that readiness reads: the last check, the runners it saw, the sleep reading, the live runs. */
const READINESS_META_KEYS = [LAST_TICK_META_KEY, TICK_RUNNERS_META_KEY, TICK_SLEEP_META_KEY, RUN_REGISTER_META_KEY] as const;

/** The shared readiness read; {@link CachedReadiness.forget} drops the kept answer. */
export interface CachedReadiness {
  (read?: Pick<ReadinessRead, "runs">): Promise<Readiness>;
  /** The next read reads again and probes the service and the runners anew (the server's own install or start). */
  forget(): void;
}

/**
 * The readiness read shared by every request of one server (the summary
 * polls, the status view, needs-you). Reading it opens the ledger and lists
 * the waiting tasks: about 20 ms and 1,100 rows at 20,000 tasks. One answer
 * is reused for {@link READINESS_CACHE_MS}, keyed in one statement by the
 * ledger's change count and the meta a tick writes (the last check, its
 * runners, its sleep reading, the live runs), so a task, a job or a check written by any
 * process is read again at once; the server forgets it after its own
 * "Start it with the Mac" or Start it. What the key does not see
 * shows up to 30 s later, on top of the 30 s the service and runner probes
 * keep their own answers: a time threshold (a check turning late, a run
 * turning long), the service unloaded or a key added outside Tidegap.
 * Concurrent misses share one read; a failed read, or one that could not
 * read the ledger, is not kept, and an answer is dropped when a background
 * service check it started ends (`service-check.ts`).
 */
export function cachedReadiness(read: (opts: ReadinessRead) => Promise<Readiness>, store: TaskStore, now: () => number = Date.now): CachedReadiness {
  let hit: { key: string; at: number; value: Promise<Readiness> } | undefined;
  let fresh = false;
  const get = ((asked = {}) => {
    let key: string;
    let { runs } = asked;
    try {
      const { count, meta } = store.changeCountAndMeta(READINESS_META_KEYS);
      key = JSON.stringify([count, ...READINESS_META_KEYS.map((k) => meta.get(k) ?? null)]);
      // The request reads its live runs from this statement; an answer is kept only under the runs it was made from.
      const raw = meta.get(RUN_REGISTER_META_KEY);
      if (!runs?.adopt(raw)) (runs = runRead(store)).adopt(raw);
    } catch {
      // A busy ledger: read without the cache.
      return read(asked);
    }
    const at = now();
    // A clock set back counts as expired.
    if (hit && hit.key === key && at >= hit.at && at - hit.at < READINESS_CACHE_MS) return hit.value;
    let entry: { key: string; at: number; value: Promise<Readiness> } | undefined;
    let kept = true;
    // The ledger error can come before the read returns (its first step is synchronous).
    const drop = () => {
      kept = false;
      if (entry && hit === entry) hit = undefined;
    };
    const value = read({ runs, ...(fresh ? { fresh: true } : {}), onLedgerError: drop, onCheckDone: drop });
    fresh = false;
    entry = { key, at, value };
    if (kept) hit = entry;
    value.catch(drop);
    return value;
  }) as CachedReadiness;
  get.forget = () => {
    hit = undefined;
    fresh = true;
  };
  return get;
}

/** Most replies one token may send in a minute. */
const REPLIES_PER_MINUTE = 30;

function digest(s: string): Buffer {
  return createHash("sha256").update(s).digest();
}

const LOOPBACK_NAMES = new Set([LOOPBACK, "localhost", "[::1]"]);

/**
 * True when `host` (a Host header, or the host part of an Origin) names a
 * loopback address with no port or with `port`. Anything else, including a
 * DNS name that resolves to 127.0.0.1, is refused.
 */
export function isLoopbackHost(host: string, port: number): boolean {
  const m = /^(\[::1\]|[^:]+)(?::(\d+))?$/.exec(host.trim().toLowerCase());
  if (!m || !LOOPBACK_NAMES.has(m[1]!)) return false;
  return m[2] === undefined || Number(m[2]) === port;
}

/** A browser extension origin: scheme plus an id, nothing else (KTD3). */
const EXTENSION_ORIGIN = /^(?:chrome-extension|moz-extension|safari-web-extension):\/\/[a-z0-9-]+$/i;

export type OriginClass = "none" | "loopback" | "extension" | "foreign";

/** Classify an `Origin` header for a server on `port`. */
export function classifyOrigin(origin: string | undefined, port: number): OriginClass {
  if (origin === undefined) return "none";
  const m = /^http:\/\/([^/]+)$/i.exec(origin);
  if (m && isLoopbackHost(m[1]!, port)) return "loopback";
  return EXTENSION_ORIGIN.test(origin) ? "extension" : "foreign";
}

/**
 * `/api/clients` and everything under it: page token only. Splits the path
 * the way the router does (empty segments dropped), so `/api//clients`
 * cannot route to the clients handlers past this check.
 */
function isClientsRoute(pathname: string): boolean {
  return isApiRoute(pathname, "clients");
}

/** `/api/<name>` and everything under it, split the way the router splits. */
function isApiRoute(pathname: string, name: string): boolean {
  const segs = pathname.split("/").filter(Boolean);
  return segs[0] === "api" && segs[1] === name;
}

/** The route segments after `/api`, split the way the router splits (empty segments dropped). */
function apiSegments(pathname: string): string[] {
  const segs = pathname.split("/").filter(Boolean);
  return segs[0] === "api" ? segs.slice(1) : [];
}

/**
 * The settings routes, `/api/integrations` and `/api/settings` and
 * everything under them (integrations plan KTD1, region plan KTD7): the page
 * token, or a `macos` client token, and never from an extension origin.
 * Same segment split as the router.
 */
function isSettingsRoute(pathname: string): boolean {
  return isApiRoute(pathname, "integrations") || isApiRoute(pathname, "settings");
}

/**
 * The Settings section a successful POST changes, or undefined: the region
 * and run limits (`/api/settings/region|limits`, `/api/view/limits`) and
 * the notification channels (`/api/integrations/*`,
 * `/api/view/telegram-events`) and the access tokens (`/api/clients*`:
 * Create and Revoke). The theme has its own `appearance` event.
 */
function settingsWriteSection(segments: readonly string[]): SettingsSection | undefined {
  const [a, b] = segments;
  if (a === "settings" && b === "region") return "region";
  if ((a === "settings" || a === "view") && b === "limits") return "limits";
  if (a === "integrations" || (a === "view" && b === "telegram-events")) return "notifications";
  if (a === "clients") return "extension";
  return undefined;
}

/**
 * `/api/usage/statusline`: Connect Claude Code writes its settings file, so
 * the page token or a `macos` client token, never an extension origin.
 */
function isUsageStatuslineRoute(pathname: string): boolean {
  const segs = apiSegments(pathname);
  return segs.length === 2 && segs[0] === "usage" && segs[1] === "statusline";
}

/**
 * `POST /api/tasks`, the route that creates a task from nothing (coherence
 * R21, KTD8). Page token only; only agents create tasks, so a client token
 * gets 403. Same segment split as the router.
 */
function isTaskCreateRoute(method: string, pathname: string): boolean {
  if (method !== "POST") return false;
  const segs = pathname.split("/").filter(Boolean);
  return segs.length === 2 && segs[0] === "api" && segs[1] === "tasks";
}

/**
 * `POST /api/tasks/<id>/reply`: a follow-up to a finished task. The page
 * token and a `macos` client token (owner decision D1), never an extension.
 * Same segment split as the router.
 */
function isTaskReplyRoute(method: string, pathname: string): boolean {
  if (method !== "POST") return false;
  const segs = pathname.split("/").filter(Boolean);
  return segs.length === 4 && segs[0] === "api" && segs[1] === "tasks" && segs[3] === "reply";
}

/**
 * `GET /api/tasks/<id>/attachments/<n>`: one stored file of a run. The
 * page token or a `macos` client token, never an extension. Same segment
 * split as the router.
 */
function isAttachmentRoute(segments: readonly string[]): boolean {
  return segments.length === 4 && segments[0] === "tasks" && segments[2] === "attachments";
}

/**
 * One attachment's bytes: the stored type for an image, else
 * `application/octet-stream` with `Content-Disposition: attachment` and an
 * RFC 5987 file name. `nosniff` and a `sandbox` policy on both, so a file
 * opened on its own runs nothing. The index is a number, never a path; the
 * file name comes from the stored type (`taskAttachments`).
 */
async function sendAttachment(res: ServerResponse, method: string, store: TaskStore, dbPath: string, taskId: string, index: string): Promise<void> {
  if (method !== "GET") return send(res, 405, { error: "method not allowed" });
  const record = /^[1-9]\d{0,2}$/.test(index) ? store.get(taskId) : undefined;
  const a = record ? taskAttachments(record).find((x) => x.index === Number(index)) : undefined;
  const root = attachmentsRoot(dbPath);
  let bytes: Buffer | undefined;
  try {
    if (a && root) bytes = await readFile(attachmentPath(root, taskId, a.file));
  } catch {
    bytes = undefined;
  }
  if (!a || !bytes) return send(res, 404, { error: "attachment not found" });
  const inline = ATTACHMENT_TYPES[a.type].inline;
  res.writeHead(200, {
    ...SECURITY_HEADERS,
    "content-security-policy": "sandbox; default-src 'none'",
    "content-type": inline ? a.type : "application/octet-stream",
    ...(inline ? {} : { "content-disposition": `attachment; filename*=UTF-8''${encodeRfc5987(a.name)}` }),
    "content-length": String(bytes.length),
  });
  res.end(bytes);
}

/** RFC 5987 percent-encoding of a file name (`encodeURIComponent` plus the marks it leaves). */
function encodeRfc5987(name: string): string {
  return encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/**
 * The page's files, read when the server starts, so a page and its API come
 * from the same install even when an update replaces the files under a
 * running server; a file missing at start is read per request until it exists.
 */
class StaticAssets {
  private readonly raw = new Map<string, Buffer>();
  private readonly gzipped = new Map<string, Buffer>();

  constructor(
    private readonly dir: string,
    files: Readonly<Record<string, { file: string }>>,
  ) {
    for (const { file } of Object.values(files)) this.get(file);
  }

  get(file: string): Buffer | undefined {
    let bytes = this.raw.get(file);
    if (bytes) return bytes;
    try {
      bytes = readFileSync(join(this.dir, file));
    } catch {
      return undefined;
    }
    this.raw.set(file, bytes);
    return bytes;
  }

  /**
   * `file` (an HTML page) with `data-theme` on its `<html>` tag set to
   * `theme`, kept as one copy per theme under its own key (for {@link gzip}).
   */
  themed(file: string, theme: Theme): { key: string; bytes: Buffer } | undefined {
    const key = `${file}#${theme}`;
    let bytes = this.raw.get(key);
    if (!bytes) {
      const page = this.get(file)?.toString("utf8");
      if (page === undefined) return undefined;
      const set = /(<html\b[^>]*?\sdata-theme=")[^"]*"/;
      bytes = Buffer.from(set.test(page) ? page.replace(set, `$1${theme}"`) : page.replace(/<html\b/, `<html data-theme="${theme}"`));
      this.raw.set(key, bytes);
    }
    return { key, bytes };
  }

  /** The gzip copy of a text file; undefined for an image (already compressed). */
  gzip(file: string, type: string): Buffer | undefined {
    if (!type.startsWith("text/")) return undefined;
    let gz = this.gzipped.get(file);
    if (!gz) {
      const bytes = this.get(file);
      if (!bytes) return undefined;
      gz = gzipSync(bytes);
      this.gzipped.set(file, gz);
    }
    return gz;
  }
}

/** True when an `Accept-Encoding` header lists `gzip` with a non-zero `q`. */
export function acceptsGzip(header: string | undefined): boolean {
  if (!header) return false;
  return header.split(",").some((part) => {
    const [coding, ...params] = part.split(";").map((x) => x.trim().toLowerCase());
    if (coding !== "gzip") return false;
    const q = params.find((x) => x.startsWith("q="));
    return q === undefined || Number(q.slice(2)) > 0;
  });
}

function send(res: ServerResponse, status: number, body?: unknown, type = "application/json; charset=utf-8"): void {
  res.writeHead(status, { ...SECURITY_HEADERS, ...(body === undefined ? {} : { "content-type": type }) });
  if (body === undefined) res.end();
  else res.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

/** Read a request body, keeping at most `max + 1` bytes; `null` when over `max`. */
function readBody(req: IncomingMessage, max: number): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      // Keep draining past the cap so the client can read the 413.
      if (size <= max) chunks.push(chunk);
    });
    req.on("end", () => resolve(size > max ? null : Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

type BodyCheck = { ok: true; body: Record<string, unknown> } | { ok: false; status: number; error: string };

/** KTD9 body rules for one POST route. */
async function checkBody(req: IncomingMessage, kind: "json" | "none"): Promise<BodyCheck> {
  if (kind === "json") {
    const type = (req.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
    if (type !== "application/json") {
      return { ok: false, status: 415, error: "content-type must be application/json" };
    }
  }
  const raw = await readBody(req, MAX_BODY_BYTES);
  if (raw === null) return { ok: false, status: 413, error: "body too large" };
  if (kind === "none") {
    return raw.length === 0 ? { ok: true, body: {} } : { ok: false, status: 400, error: "this route takes no body" };
  }
  if (raw.length === 0) return { ok: true, body: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString("utf8"));
  } catch {
    return { ok: false, status: 400, error: "body is not JSON" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, status: 400, error: "body must be a JSON object" };
  }
  return { ok: true, body: parsed as Record<string, unknown> };
}

export async function startUiServer(opts: UiServerOptions): Promise<UiServer> {
  const store = new TaskStore({ dbPath: opts.dbPath });
  const events = new TaskEvents(store, opts.pollMs);
  // Writes go through a Scheduler built WITHOUT adapters (KTD8): it can
  // cancel, move, mark run-now or a retry due and enqueue a reply, never dispatch.
  const ownScheduler = opts.scheduler === undefined;
  const scheduler =
    opts.scheduler ??
    actionScheduler({
      dbPath: opts.dbPath,
      feed: opts.feed,
      region: opts.region ? regionGetter(opts.region) : opts.defaultRegion,
    });
  const launcher = opts.launcher ?? resolveLauncher(undefined, []);
  const dispatcher = new DispatcherControl(store, {
    launcher,
    dbPath: opts.dbPath,
    daemonStatus: opts.daemonStatus,
    ...(opts.spawn ? { spawn: opts.spawn } : {}),
    ...(opts.isAlive ? { isAlive: opts.isAlive } : {}),
    ...(opts.logDir ? { logDir: opts.logDir } : {}),
    ...(opts.now ? { now: opts.now } : {}),
  });
  const clients = opts.clients ?? new ClientRegistry(opts.stateDir);
  let port = 0;
  // The URL policy refuses this server's own port once it listens (KTD8).
  const integrations = opts.integrations
    ? new Integrations({ dbPath: opts.dbPath, uiPorts: () => (port ? [port, DEFAULT_UI_PORT] : [DEFAULT_UI_PORT]), ...opts.integrations, store })
    : undefined;
  // Connect Claude Code stores the same launcher, with the node path that survives an upgrade.
  const statusline = opts.statusline ?? { settingsPath: claudeSettingsPath(), launcher: hookLauncher(launcher) };
  // "Start it with the Mac" installs the same launcher Start it runs, for this ledger.
  const serviceInstall = opts.serviceInstall ?? new ServiceInstaller({ launcher, dbPath: opts.dbPath, ...(opts.guard ? { guard: opts.guard } : {}), ...(opts.now ? { now: opts.now } : {}) });
  const appearance = new Appearance({
    ...(opts.region?.configPath ? { configPath: opts.region.configPath } : {}),
    ...(opts.guard ? { guard: opts.guard } : {}),
    onChange: (theme) => events.emitAppearance(theme),
  });
  // Read once at start, as the static files are: serving `/` then only stats the config file.
  appearance.theme();
  const readiness = opts.readiness ? cachedReadiness(opts.readiness, store, () => (opts.now?.() ?? new Date()).getTime()) : undefined;
  // The Update button updates the copy the services run, for the user of this Tidegap home.
  const updater = opts.updater ?? new PageUpdater({ running: () => opts.update?.().running ?? "0.0.0", tidegapHome: opts.stateDir ?? resolveTidegapHome() });
  const ctx: ApiContext = { ...opts, store, scheduler, dispatcher, clients, integrations, statusline, serviceInstall, updater, appearance, page: "next", ...(readiness ? { readiness } : {}) };
  const assets = new StaticAssets(opts.assetDir ?? defaultAssetDir(), STATIC_FILES);
  const tokenDigest = digest(opts.token);
  /** Replies per minute, per token (the key is a digest, never the token). */
  const replyLimiter = new SlidingWindowLimiter(REPLIES_PER_MINUTE, 60_000);
  /** Job writes per minute, per token: create, update, remove, pause, resume, run now. */
  const jobLimiter = new SlidingWindowLimiter(JOB_WRITES_PER_MINUTE, 60_000);
  /** Job previews per minute, per token: each one reads a live forecast. */
  const previewLimiter = new SlidingWindowLimiter(JOB_PREVIEWS_PER_MINUTE, 60_000);
  /** Job form checks per minute, per token: sized for typing, apart from the previews. */
  const checkLimiter = new SlidingWindowLimiter(JOB_FORM_CHECKS_PER_MINUTE, 60_000);

  /** The bearer's scope: the per-run page token, a registry client token, or none. */
  const scope = (bearer: string | undefined): "page" | "client" | undefined => {
    if (bearer === undefined) return undefined;
    if (timingSafeEqual(digest(bearer), tokenDigest)) return "page";
    return clients.verify(bearer) ? "client" : undefined;
  };

  /**
   * The change stream. For a client token (`clientBearer`), the bearer is
   * checked again before each event and on each keep-alive: once it is
   * revoked the stream ends, and a reconnect gets 401. `settings` events go
   * only to callers that may open Settings (the page and the Mac window): an
   * extension learns nothing of Settings, not even that a section changed.
   */
  const openStream = (req: IncomingMessage, res: ServerResponse, clientBearer: string | undefined, settingsEvents: boolean): void => {
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      "content-type": "text/event-stream; charset=utf-8",
      connection: "keep-alive",
    });
    res.write(`event: hello\ndata: {}\n\n`);
    const valid = () => clientBearer === undefined || clients.verify(clientBearer) !== undefined;
    let open = true;
    const end = () => {
      if (!open) return;
      open = false;
      clearInterval(keepAlive);
      unsubscribe();
      unsubscribeTheme();
      unwatchTheme();
      unsubscribeSettings();
      res.end();
    };
    const unsubscribe = events.subscribe((ids, jobs) => {
      if (!valid()) return end();
      res.write(`event: tasks\ndata: ${JSON.stringify(jobs ? { ids, jobs: true } : { ids })}\n\n`);
    });
    // A client that does not know this event ignores it, as the released page, Mac app and extension do.
    const unsubscribeTheme = events.subscribeAppearance((theme) => {
      if (!valid()) return end();
      res.write(`event: appearance\ndata: ${JSON.stringify({ theme })}\n\n`);
    });
    // A theme the CLI or an edit of the config file stores reaches the stream too.
    const unwatchTheme = appearance.watch();
    // A stored setting changed: open Settings pages read the section again; nothing in it is secret.
    const unsubscribeSettings = settingsEvents
      ? events.subscribeSettings((section) => {
          if (!valid()) return end();
          res.write(`event: settings\ndata: ${JSON.stringify({ section })}\n\n`);
        })
      : () => {};
    const keepAlive = setInterval(() => (valid() ? res.write(`: keep-alive\n\n`) : end()), 15_000);
    keepAlive.unref();
    req.on("close", end);
  };

  const server = createServer((req, res) => {
    void (async () => {
      if (!isLoopbackHost(req.headers.host ?? "", port)) return send(res, 403, { error: "forbidden host" });
      const origin = classifyOrigin(req.headers.origin, port);
      if (origin === "foreign") return send(res, 403, { error: "forbidden origin" });
      const url = new URL(req.url ?? "/", `http://${LOOPBACK}`);
      const method = req.method ?? "GET";
      if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
        const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
        const who = scope(bearer);
        if (!who) return send(res, 401, { error: "unauthorized" });
        // An extension uses a client token; the page token stays in the page.
        if (origin === "extension" && who === "page") return send(res, 403, { error: "forbidden origin" });
        if (who === "client" && (isClientsRoute(url.pathname) || isTaskCreateRoute(method, url.pathname))) {
          return send(res, 403, { error: "forbidden" });
        }
        // The page and the Mac app only, never an extension: the bot token's
        // screen (KTD1), a reply to a task (D1) and Connect Claude Code.
        const client = who === "client" ? clients.verify(bearer!) : undefined;
        const pageOrMac = who === "page" || (origin !== "extension" && client?.kind === "macos");
        const segments = apiSegments(url.pathname);
        const jobAuthor = isJobAuthorRoute(method, segments) || isJobFormCheckRoute(method, segments);
        const pageOrMacOnly =
          isSettingsRoute(url.pathname) ||
          isTaskReplyRoute(method, url.pathname) ||
          isUsageStatuslineRoute(url.pathname) ||
          isApiRoute(url.pathname, "service") ||
          // An update starts only on a click in the page or the Mac app, never from an extension.
          isApiRoute(url.pathname, "update") ||
          jobAuthor ||
          isAttachmentRoute(segments) ||
          // The views' writes (a group act, a run limit, Telegram's events): refused before the body is read.
          (method === "POST" && segments[0] === "view");
        if (pageOrMacOnly && !pageOrMac) {
          return send(res, 403, { error: "forbidden" });
        }
        if (method === "POST" && isApiRoute(url.pathname, "update") && req.headers[UPDATE_CONFIRM_HEADER] !== UPDATE_CONFIRM_VALUE) {
          return send(res, 403, { error: "missing confirm header", code: "confirm_header" });
        }
        if (isAttachmentRoute(segments)) return sendAttachment(res, method, store, opts.dbPath, segments[1]!, segments[3]!);
        const limiter = isTaskReplyRoute(method, url.pathname)
          ? replyLimiter
          : isJobPreviewRoute(method, segments)
            ? previewLimiter
            : isJobFormCheckRoute(method, segments)
              ? checkLimiter
              : isJobWriteRoute(method, segments)
                ? jobLimiter
                : undefined;
        if (limiter) {
          const wait = limiter.check(digest(bearer!).toString("hex"));
          if (wait !== undefined) {
            const limited = rateLimited(wait);
            return send(res, limited.status, limited.body);
          }
        }
        if (url.pathname === "/api/events") {
          return method === "GET"
            ? openStream(req, res, who === "client" ? bearer : undefined, pageOrMac)
            : send(res, 405, { error: "method not allowed" });
        }
        let body: Record<string, unknown> = {};
        const kind = method === "POST" ? postBodyKind(url.pathname) : undefined;
        if (kind) {
          const checked = await checkBody(req, kind);
          if (!checked.ok) return send(res, checked.status, { error: checked.error });
          body = checked.body;
        }
        events.noteRead();
        const out = await handleApi(
          // The task-events actor: `page` or `client:<name>`.
          {
            ...ctx,
            actor: who === "page" ? "page" : `client:${client?.name ?? "unknown"}`,
            canReply: pageOrMac,
            canAuthorJobs: pageOrMac,
            caller: who === "page" ? "page" : pageOrMac ? "macos" : "extension",
            userAgent: typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"].slice(0, 300) : undefined,
          },
          method,
          url.pathname,
          url.searchParams,
          body,
        );
        if (out.changedIds || out.jobsChanged) events.emit(out.changedIds ?? [], out.jobsChanged === true);
        // "Start it with the Mac" and Start it change readiness where the ledger does not show it (a refused install can leave its file).
        if (method === "POST" && (isApiRoute(url.pathname, "service") || isApiRoute(url.pathname, "dispatcher"))) readiness?.forget();
        // A stored setting changed (a region, a run limit, a channel, quiet hours): what tasks can do may differ, and other open pages redraw.
        const section = method === "POST" && out.status >= 200 && out.status < 300 ? settingsWriteSection(segments) : undefined;
        if (section) {
          readiness?.forget();
          events.emitSettings(section);
        }
        return send(res, out.status, out.body);
      }
      if (origin === "extension") return send(res, 403, { error: "forbidden origin" });
      const asset = Object.hasOwn(STATIC_FILES, url.pathname) ? STATIC_FILES[url.pathname] : undefined;
      if (!asset) return send(res, 404, "not found", "text/plain; charset=utf-8");
      if (method !== "GET" && method !== "HEAD") return send(res, 405, "method not allowed", "text/plain; charset=utf-8");
      // The page paints the stored theme from its first byte.
      const themed = url.pathname === "/" ? assets.themed(asset.file, appearance.theme()) : undefined;
      const key = themed?.key ?? asset.file;
      const bytes = themed?.bytes ?? assets.get(asset.file);
      if (!bytes) return send(res, 404, "not found", "text/plain; charset=utf-8");
      const gzip = acceptsGzip(req.headers["accept-encoding"]) ? assets.gzip(key, asset.type) : undefined;
      if (!gzip) return send(res, 200, bytes, asset.type);
      res.writeHead(200, { ...SECURITY_HEADERS, "content-type": asset.type, "content-encoding": "gzip", vary: "accept-encoding" });
      return void res.end(gzip);
    })().catch(() => {
      // No error text in the response: it can carry paths or provider detail.
      if (!res.headersSent) send(res, 500, { error: "internal error" });
      else res.end();
    });
  });

  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(opts.port ?? 0, LOOPBACK, () => resolve());
    });
  } catch (err) {
    // Port taken (the CLI retries on a free port): release what was opened.
    if (ownScheduler) scheduler.shutdown();
    store.close();
    throw err;
  }
  const addr = server.address() as AddressInfo;
  port = addr.port;
  events.start();

  return {
    port,
    address: addr.address,
    url: `http://${LOOPBACK}:${port}/`,
    server,
    events,
    close: async () => {
      await integrations?.close();
      appearance.stop();
      events.stop();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (ownScheduler) scheduler.shutdown();
      store.close();
    },
  };
}
