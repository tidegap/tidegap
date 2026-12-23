/**
 * Secret redaction for prompts and persisted provider-call bodies.
 *
 * Used by the scheduler at terminal transitions (receipt prompt, body_json)
 * and at enqueue for task titles, so every stored copy of user text goes
 * through one set of patterns.
 */

import { parseBody } from "./types.js";

/**
 * Default redaction patterns — applied unless the spec passes its
 * own `redactInReceipt` array. Vendor-shaped credential patterns only:
 * a previous generic `[A-Z]{2,3}_[A-Z0-9]{6,}` catch-all mangled
 * legitimate prose (DB_PASSWORD, US-MIDA-PJM-style codes, ISO_8601)
 * while missing every real vendor key shape below.
 *
 * A pattern has no word boundary after the key: it is the prefix plus at
 * least the key's body length, and the match runs to the end of the body
 * characters, so a longer key or one that ends in `-` is redacted whole.
 */
export const DEFAULT_REDACTION_PATTERNS: ReadonlyArray<RegExp> = [
  /sk-(?:ant-)?[A-Za-z0-9_\-]{20,}/g,               // Anthropic / OpenAI legacy
  /sk-proj-[A-Za-z0-9_\-]{20,}/g,                   // OpenAI project keys
  /\bBearer\s+[A-Za-z0-9_\-.~+/=]{20,}/gi,          // OAuth bearer tokens (RFC 6750 token characters)
  /\bAKIA[0-9A-Z]{16,}/g,                           // AWS access key id
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}/g,    // GitHub tokens
  /\bgithub_pat_[A-Za-z0-9_]{22,}/g,                // GitHub fine-grained PAT
  /\bAIza[0-9A-Za-z_\-]{35,}/g,                     // Google API key
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/g,                // Slack tokens
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, // JWT
  // Telegram bot token. No word boundary before it: a Bot API URL puts "bot" right in front.
  /(?<!\d)\d{8,10}:[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])/g,
  /(?<=discord(?:app)?\.com\/api(?:\/v\d+)?\/webhooks\/\d+\/)[A-Za-z0-9_-]{30,}/g, // Discord webhook token; the id stays
];

/**
 * The token prefixes {@link DEFAULT_REDACTION_PATTERNS} match, each with the
 * characters its key body is made of (KTD13). {@link scrubCutEdges} drops a
 * token that starts with one of them at a cut end: the cut key is too short
 * for its full pattern. `prefix` is a regex source (`Bearer` takes any
 * whitespace after it). `boundary` is true where the pattern starts at a word
 * boundary; `sk-`, the Telegram token and the Discord webhook path have none,
 * so they are found inside a word too (the Telegram prefix carries its own
 * "no digit before" rule). A new pattern adds its prefix here.
 */
export const VENDOR_KEY_PREFIXES: ReadonlyArray<{ prefix: string; body: string; boundary: boolean; ignoreCase?: boolean }> = [
  { prefix: "sk-", body: "A-Za-z0-9_\\-", boundary: false },
  { prefix: "Bearer\\s+", body: "A-Za-z0-9_\\-.~+/=", boundary: true, ignoreCase: true },
  { prefix: "AKIA", body: "0-9A-Z", boundary: true },
  { prefix: "gh[pousr]_", body: "A-Za-z0-9", boundary: true },
  { prefix: "github_pat_", body: "A-Za-z0-9_", boundary: true },
  { prefix: "AIza", body: "0-9A-Za-z_\\-", boundary: true },
  { prefix: "xox", body: "A-Za-z0-9-", boundary: true },
  { prefix: "eyJ", body: "A-Za-z0-9_\\-.", boundary: true },
  { prefix: "(?<!\\d)\\d{8,10}:", body: "A-Za-z0-9_\\-", boundary: false },
  { prefix: "discord(?:app)?\\.com/api(?:/v\\d+)?/webhooks/\\d+/", body: "A-Za-z0-9_\\-", boundary: false },
];

/** One regex per prefix: the prefix and at least one body character, up to the end of the text. */
const TRAILING_KEY: ReadonlyArray<RegExp> = VENDOR_KEY_PREFIXES.map(
  ({ prefix, body, boundary, ignoreCase }) =>
    new RegExp(`${boundary ? "(?<![A-Za-z0-9_])" : ""}${prefix}[${body}]+$`, ignoreCase ? "i" : ""),
);

/** The end of a cut text the trailing-key search reads; no key shape is longer. */
const TRAILING_WINDOW = 8 * 1024;

/**
 * A leading token this long at a cut start may be the tail of a key; it is
 * dropped. It takes every body character of {@link VENDOR_KEY_PREFIXES}, so a
 * Bearer tail with `+`, `/`, `~` or `=` goes whole.
 */
const LEADING_TOKEN = /^[A-Za-z0-9_\-.~+/=]{16,}/;

/**
 * True when a custom pattern opens a `(?` group other than `(?:`, `(?=`,
 * `(?!`, a lookbehind or a named group. Such a pattern is skipped: Node
 * rejects `(?i)`, only Node 24 and later accept `(?i:...)`, and the Python
 * core skips the same patterns. Escapes and character classes are stepped
 * over.
 */
function opensUnsupportedGroup(pattern: string): boolean {
  let inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "\\") i++;
    else if (inClass) inClass = c !== "]";
    else if (c === "[") inClass = true;
    else if (c === "(" && pattern[i + 1] === "?" && !":=!<".includes(pattern.charAt(i + 2))) return true;
  }
  return false;
}

/**
 * Apply the spec's redaction patterns (or the default set) to the
 * prompt before storing it on the receipt. Original prompt is left
 * untouched on the live dispatch.
 */
export function redactPrompt(prompt: string, patterns: string[] | undefined): string {
  // A value that is not a list of strings is not given: the defaults apply.
  if (!Array.isArray(patterns) || !patterns.every((p) => typeof p === "string")) patterns = undefined;
  let out = prompt;
  const apply = (p: RegExp) => {
    out = out.replace(p, "[REDACTED]");
  };
  if (patterns === undefined) {
    for (const p of DEFAULT_REDACTION_PATTERNS) apply(p);
  } else if (patterns.length > 0) {
    for (const raw of patterns) {
      if (opensUnsupportedGroup(raw)) continue;
      try {
        apply(new RegExp(raw, "g"));
      } catch {
        // ignore malformed user regexes
      }
    }
  }
  return out;
}

/**
 * Redact secrets out of a persisted provider-call body. Applied when a
 * task reaches "completed" or "cancelled" — the live dispatch always
 * uses the original body, and only the final ledger write is rewritten.
 *
 * Deliberately NOT applied on "failed": `retryTask` re-dispatches the
 * persisted body, so a failed task must retain the caller's original
 * prompt until it either succeeds (redacted then) or is cancelled.
 */
export function redactBodyJson(bodyJson: string | undefined): string | undefined {
  if (!bodyJson) return bodyJson;
  try {
    const spec = parseBody(bodyJson);
    if (spec?.type !== "provider_call") return bodyJson;
    const patterns = spec.redactInReceipt;
    // The body keeps the key names its writer used: `system_prompt` is the
    // Python package's name for `systemPrompt`.
    const out = JSON.parse(bodyJson) as Record<string, unknown>;
    for (const key of ["prompt", "systemPrompt", "system_prompt"]) {
      const value = out[key];
      if (typeof value === "string") out[key] = redactPrompt(value, patterns);
    }
    // A one-off command (`queue add --runner command`) is this task's prompt:
    // it is never retried, so its stored text follows the prompt rule. A
    // command job run keeps its text; the job holds it anyway.
    const command = spec.command as { run?: unknown; origin?: unknown } | undefined;
    if (spec.provider === "command" && command && command.origin === "cli" && typeof command.run === "string") {
      out.command = { ...spec.command!, run: redactPrompt(command.run, patterns) };
    }
    // Prior conversation turns (v0.17) carry the same kind of secrets as
    // the prompt, so they follow the same rule.
    if (Array.isArray(spec.messages)) {
      out.messages = spec.messages.map((m) =>
        m && typeof m === "object" && typeof m.content === "string"
          ? { ...m, content: redactPrompt(m.content, patterns) }
          : m,
      );
    }
    return JSON.stringify(out);
  } catch {
    // Corrupt body — leave it untouched rather than destroy evidence.
    return bodyJson;
  }
}

/** Shortest secret value {@link scrubValues} replaces; shorter ones would mangle ordinary text. */
export const SCRUB_MIN_LENGTH = 4;

/** Shortest secret value whose encoded forms {@link scrubValues} also replaces (KTD10). */
export const SCRUB_ENCODED_MIN_LENGTH = 8;

/**
 * The forms of a secret value {@link scrubValues} replaces: the value, and
 * for a value of {@link SCRUB_ENCODED_MIN_LENGTH} or more its standard and
 * URL-safe base64 (with and without padding) and its percent-encoding as
 * `encodeURIComponent`, RFC 3986 (`!'()*` encoded too) and a form body (`+`
 * for a space) write it, each in upper and lower case hex. The forms come
 * from the known value; no pattern guesses at an encoding.
 */
function secretForms(value: string): string[] {
  if (value.length < SCRUB_ENCODED_MIN_LENGTH) return [value];
  const bytes = Buffer.from(value, "utf8");
  const b64 = bytes.toString("base64");
  // Unpadded base64 is the first ceil(4n/3) characters; no regex on the padding.
  const forms = [value, b64, b64.slice(0, Math.ceil((bytes.length * 4) / 3)), bytes.toString("base64url")];
  let percent: string;
  try {
    percent = encodeURIComponent(value);
  } catch {
    // A lone surrogate has no UTF-8 form: there is no percent form to find, and the scrub must not throw.
    return forms;
  }
  const strict = percent.replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  const formBody = new URLSearchParams({ v: value }).toString().slice(2);
  for (const p of [percent, strict, formBody]) forms.push(p, p.replace(/%[0-9A-F]{2}/g, (h) => h.toLowerCase()));
  return forms;
}

/**
 * Replace every occurrence of each value with `[redacted]` (job secrets,
 * KTD12), and of its encoded forms (base64, URL-safe base64,
 * percent-encoding, see {@link secretForms}) for a value of {@link SCRUB_ENCODED_MIN_LENGTH} or more.
 * Longest form first, so a form that contains another is replaced whole.
 * Values shorter than {@link SCRUB_MIN_LENGTH} are left alone. Literal
 * matching only: no regex is built from a value.
 */
export function scrubValues(text: string, values: readonly string[]): string {
  const forms = new Set(values.filter((v) => v.length >= SCRUB_MIN_LENGTH).flatMap(secretForms));
  let out = text;
  for (const v of [...forms].sort((a, b) => b.length - a.length)) out = out.split(v).join("[redacted]");
  return out;
}

/**
 * Scrub the edges of a text that was cut by bytes (an output cap, a tail
 * window). A cut can leave the head of a secret value at the end of the
 * text, or its tail at the start, which {@link scrubValues} cannot match.
 * At each cut edge the longest such fragment, of any length, becomes
 * `[redacted]`; the U+FFFD left by a cut inside a UTF-8 sequence goes with
 * it. Vendor key shapes are cut too, which the redaction patterns cannot
 * match (KTD13): at a cut end, a trailing token that starts with a prefix of
 * {@link VENDOR_KEY_PREFIXES}; at a cut start, a leading token of 16 or
 * more token characters, or the value fragment when that is longer. Part of an ordinary word at
 * a cut may go with them. Call it after `scrubValues`, and only for an edge
 * that was cut.
 */
export function scrubCutEdges(text: string, values: readonly string[], cut: { start?: boolean; end?: boolean }): string {
  const vals = [...new Set(values)].filter((v) => v.length >= SCRUB_MIN_LENGTH);
  let out = text;
  if (cut.end) {
    // A loop, not a `+$` regex: that is quadratic on a long run of U+FFFD.
    let end = out.length;
    while (end > 0 && out.charCodeAt(end - 1) === 0xfffd) end--;
    const body = out.slice(0, end);
    let longest = 0;
    for (const v of vals) {
      for (let n = Math.min(v.length - 1, body.length); n > longest; n--) {
        if (body.endsWith(v.slice(0, n))) {
          longest = n;
          break;
        }
      }
    }
    // A window keeps the search linear on a long run of prefixes ("sk-sk-...").
    const tail = body.slice(-TRAILING_WINDOW);
    for (const re of TRAILING_KEY) {
      const m = re.exec(tail);
      if (m) longest = Math.max(longest, m[0].length);
    }
    if (longest > 0) out = `${body.slice(0, body.length - longest)}[redacted]`;
  }
  if (cut.start) {
    let start = 0;
    while (start < out.length && out.charCodeAt(start) === 0xfffd) start++;
    const body = out.slice(start);
    let longest = 0;
    for (const v of vals) {
      for (let n = Math.min(v.length - 1, body.length); n > longest; n--) {
        if (body.startsWith(v.slice(v.length - n))) {
          longest = n;
          break;
        }
      }
    }
    // A long leading token may be a key's tail, whatever value fragment it starts with.
    longest = Math.max(longest, LEADING_TOKEN.exec(body)?.[0].length ?? 0);
    if (longest > 0) out = `[redacted]${body.slice(longest)}`;
  }
  return out;
}
