// Client for the local `tidegap ui` API (docs/spec/ui-client-api.md). Every
// call returns a result, never throws:
//   { state: "ok", status, body }
//   { state: "offline", message }         nothing answered on the port
//   { state: "unpaired", message }        no token, or 401
//   { state: "error", status, message }   any other non-2xx
// Server text is shown only for the one-line 400/409 errors; anything else
// gets a fixed message (dependency-free-task-ui-patterns.md).

// The texts before any answer: the server has none to send then (design.md, "Extension").
export const NO_TOKEN_MESSAGE = "Not connected yet.";
export const UNPAIRED_MESSAGE = "Tidegap did not accept this token.";
export const OFFLINE_MESSAGE = "Tidegap's page is not running.";
export const FORBIDDEN_MESSAGE = "Tidegap refused the request. Use an access token from Settings › Browser extension, not the page link.";
const UNREADABLE_MESSAGE = "Tidegap sent an answer this extension cannot read.";

/** A server that accepts the connection and never answers counts as offline. */
const TIMEOUT_MS = 10_000;

export function baseUrl(port) {
  return `http://127.0.0.1:${port}`;
}

/**
 * The full page, signed in with the client token (it lands in the URL
 * fragment, never sent to the server). `view` opens that view (`&view=`, as
 * the Mac app links it).
 */
export function pageUrl({ port, token, view }) {
  return `${baseUrl(port)}/#token=${encodeURIComponent(token)}${view ? `&view=${encodeURIComponent(view)}` : ""}`;
}

async function serverMessage(res) {
  try {
    const body = await res.json();
    if (body && typeof body.error === "string") return body.error.split("\n")[0];
  } catch {
    // no JSON body
  }
  return "";
}

/**
 * One request. `settings` carries `port` and `token`; `body` (an object) is
 * sent as JSON. `fetchImpl` is for tests.
 */
export async function request(settings, path, { method = "GET", body, fetchImpl = globalThis.fetch } = {}) {
  if (!settings.token) return { state: "unpaired", message: NO_TOKEN_MESSAGE };
  const headers = { authorization: `Bearer ${settings.token}` };
  const init = { method, headers, cache: "no-store", credentials: "omit", signal: AbortSignal.timeout(TIMEOUT_MS) };
  if (body !== undefined) {
    headers["content-type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetchImpl(`${baseUrl(settings.port)}${path}`, init);
  } catch {
    return { state: "offline", message: OFFLINE_MESSAGE };
  }
  if (res.status === 401) return { state: "unpaired", message: UNPAIRED_MESSAGE };
  if (res.ok) {
    try {
      return { state: "ok", status: res.status, body: await res.json() };
    } catch {
      return { state: "error", status: res.status, message: UNREADABLE_MESSAGE };
    }
  }
  // 429: the job write limit; the server's sentence says how long to wait.
  if (res.status === 400 || res.status === 409 || res.status === 429) {
    const msg = await serverMessage(res);
    return { state: "error", status: res.status, message: msg || `Tidegap refused the request (${res.status}).` };
  }
  if (res.status === 403) return { state: "error", status: 403, message: FORBIDDEN_MESSAGE };
  return { state: "error", status: res.status, message: `Tidegap answered ${res.status}.` };
}

const ACTIVE = "queued,scheduled,running,submitted";
/** Rows requested: job runs are dropped client-side, so ask for more than the popup shows (TASK_LIMIT in model.js). */
const ACTIVE_PAGE = 100;
/** The failed tasks not read yet: the "Needs you" rows. */
const NEEDS_PAGE = 20;

/** `&tz=<zone>`: the server writes its times and sentences in the browser's zone. */
export function tzParam(zone = Intl.DateTimeFormat().resolvedOptions().timeZone) {
  return zone ? `&tz=${encodeURIComponent(zone)}` : "";
}

/**
 * A 200 whose body is no summary (`null`, a list, another program's JSON)
 * is an unreadable answer, so no caller draws or counts from it.
 */
function summaryOnly(result) {
  const b = result.state === "ok" ? result.body : null;
  if (result.state !== "ok" || (b && typeof b === "object" && Number.isFinite(b.active))) return result;
  return { state: "error", status: result.status, message: UNREADABLE_MESSAGE };
}

function summaryPath(since) {
  const query = `${since ? `&since=${encodeURIComponent(since)}` : ""}${tzParam()}`;
  return `/api/summary${query ? `?${query.slice(1)}` : ""}`;
}

// `states=1` adds each action's state (allowed, reason, question) and a
// job's status line; an older server ignores it and the popup falls back.
export const api = {
  summary: async (s, since, opts) => summaryOnly(await request(s, summaryPath(since), opts)),
  activeTasks: (s, opts) => request(s, `/api/tasks?status=${ACTIVE}&limit=${ACTIVE_PAGE}&states=1${tzParam()}`, opts),
  failedUnread: (s, opts) => request(s, `/api/tasks?status=failed&unread=1&limit=${NEEDS_PAGE}&states=1${tzParam()}`, opts),
  /** The page's words: the one view an extension token may read. */
  words: (s, opts) => request(s, "/api/view/words", opts),
  /** "Later": `choice` is `{preset}`, `{until}` or `{delay_minutes}` (spec, postpone). */
  postpone: (s, id, choice, opts) => request(s, itemPath("tasks", id, "postpone"), { ...opts, method: "POST", body: choice }),
  /** `body` `{waiting: true}` refuses the cancel when the task started meanwhile. */
  cancel: (s, id, opts, body = {}) => request(s, itemPath("tasks", id, "cancel"), { ...opts, method: "POST", body }),
  runNow: (s, id, opts) => request(s, itemPath("tasks", id, "run-now"), { ...opts, method: "POST" }),
  // Jobs: read, pause, resume and run now only. Authoring routes answer 403
  // to an extension, so the client has none.
  jobs: (s, opts) => request(s, `/api/jobs?states=1${tzParam()}`, opts),
  pauseJob: (s, id, opts) => request(s, itemPath("jobs", id, "pause"), { ...opts, method: "POST" }),
  resumeJob: (s, id, opts) => request(s, itemPath("jobs", id, "resume"), { ...opts, method: "POST" }),
  runJobNow: (s, id, opts) => request(s, itemPath("jobs", id, "run-now"), { ...opts, method: "POST" }),
};

function itemPath(collection, id, action) {
  return `/api/${collection}/${encodeURIComponent(id)}/${action}`;
}
