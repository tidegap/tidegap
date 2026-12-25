// The page's client of the page server. The token lives in this module's
// memory only: boot.js reads it from the link's fragment, which the browser
// never sends, and every request carries it in the Authorization header. No
// cookie, no storage. View answers are asked in the zone the page runs in, so
// the server writes every time as the person reads it.

let token = null;

/** The server answered 401: the link is from another run of the page server, or the token was revoked. */
export class SessionExpired extends Error {}

/** A non-2xx answer: `message` is the server's one-line sentence, `code` and `field` what failed when the route says, `body` the answer as sent (a view's own words for its refusal). */
export class ApiError extends Error {
  constructor(status, message, { code, field, body } = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.field = field;
    this.body = body ?? null;
  }
}

export function setToken(value) {
  token = value;
}

/** The IANA zone the page runs in, or null when the browser does not say. */
export function zone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || null;
  } catch {
    return null;
  }
}

/** A fetch with the bearer header; 401 throws SessionExpired, a network failure the browser's error. */
export async function request(path, init = {}) {
  if (!token) throw new SessionExpired();
  const headers = { authorization: `Bearer ${token}`, ...(init.body !== undefined ? { "content-type": "application/json" } : {}) };
  const res = await fetch(path, { ...init, headers: { ...headers, ...init.headers } });
  if (res.status === 401) throw new SessionExpired();
  return res;
}

/** The JSON body of an answer, or null when it has none. */
async function bodyOf(res) {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

/** The refusal of a non-2xx answer, with the server's sentence. */
export async function errorOf(res) {
  const body = await bodyOf(res);
  const sentence = body && typeof body.error === "string" ? body.error : "";
  return new ApiError(res.status, sentence, { code: body?.code, field: body?.field, body });
}

async function answer(res) {
  if (res.ok) return bodyOf(res);
  throw await errorOf(res);
}

/** GET a JSON answer. */
export async function get(path, init) {
  return answer(await request(path, init));
}

/** POST, with a JSON body when one is given, and extra headers (the Update button's confirm header). */
export async function post(path, body, headers) {
  return answer(await request(path, { method: "POST", body: body === undefined ? undefined : JSON.stringify(body), headers }));
}

/** The address of view `name` with the page's zone and `params`. */
export function viewPath(name, params = {}) {
  const query = new URLSearchParams(params);
  const tz = zone();
  if (tz) query.set("tz", tz);
  const text = query.toString();
  return `/api/view/${encodeURIComponent(name)}${text ? `?${text}` : ""}`;
}

/** GET a view answer. */
export function view(name, params, init) {
  return get(viewPath(name, params), init);
}

/**
 * The Mac app's channel to the page: the `tidegap` script message handler,
 * absent in a browser. `expired()` tells the app the token is gone, at most
 * once per page; the message is the fixed string the app accepts.
 */
export function appChannel(win = globalThis) {
  const handler = win.webkit?.messageHandlers?.tidegap;
  const inApp = typeof handler?.postMessage === "function";
  let sent = false;
  return {
    inApp,
    expired() {
      if (!inApp || sent) return;
      sent = true;
      handler.postMessage("expired");
    },
  };
}
