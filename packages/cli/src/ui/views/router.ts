/**
 * `GET /api/view/<name>` (redesign KTD2): page-only answers that carry what
 * a surface draws, ready to draw. One module per view registers here.
 *
 * Scope: every view answers the page token and a `macos` client token; a
 * view marked `extension` also answers an extension token. A known view the
 * caller may not use is 403, an unknown view 404, any method but GET 405.
 * The server sets the caller kind (`ctx.caller`) per request.
 */

import type { ApiContext, ApiResponse } from "../api.js";
import { needsYouView } from "./needs-you.js";
import { statusView } from "./status.js";
import { usageView } from "./usage.js";
import { WORDS, WORDS_VERSION } from "./words.js";

interface View {
  /** Also for an extension token. */
  extension?: true;
  answer: (ctx: ApiContext, params: URLSearchParams) => ApiResponse | Promise<ApiResponse>;
}

const VIEWS: Readonly<Record<string, View>> = {
  words: { extension: true, answer: () => ({ status: 200, body: { version: WORDS_VERSION, words: WORDS } }) },
  "needs-you": { answer: needsYouView },
  status: { answer: statusView },
  usage: { answer: usageView },
};

/** The names of the registered views. */
export const VIEW_NAMES: readonly string[] = Object.keys(VIEWS);

/** Route one `/api/view/<name>` request; `route` is the path after `/api/view`. */
export async function handleView(ctx: ApiContext, method: string, route: readonly string[], params: URLSearchParams): Promise<ApiResponse> {
  const view = route.length === 1 && Object.hasOwn(VIEWS, route[0]!) ? VIEWS[route[0]!] : undefined;
  if (!view) return { status: 404, body: { error: "not found" } };
  if (ctx.caller === "extension" && !view.extension) return { status: 403, body: { error: "forbidden" } };
  if (method !== "GET") return { status: 405, body: { error: "method not allowed" } };
  return view.answer(ctx, params);
}
