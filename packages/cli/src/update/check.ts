/**
 * The update check's request (KTD2): one anonymous GET of the npm registry's
 * `latest` of `@tidegap/cli`. It carries no Tidegap header and no
 * identifier; the registry sees the IP address, the time and Node's default
 * request headers. It follows no redirect, reads at most
 * {@link MAX_ANSWER_BYTES} of the answer and never throws.
 *
 * Loaded only behind the stale test (`checkForUpdateWhenStale` in
 * `cache.ts`), so a fresh cache loads none of this. It imports nothing at
 * run time: the bundle then keeps the rest of the program as it was.
 */

export const CLI_PACKAGE = "@tidegap/cli";
export const PUBLIC_REGISTRY = "https://registry.npmjs.org/";

/** The `latest` document is a few kB; a longer answer is not read on. */
export const MAX_ANSWER_BYTES = 1024 * 1024;

/** The subset of `fetch` the check uses, so tests inject a fake. */
export type RegistryFetch = (
  url: string,
  init: { method: "GET"; headers: Record<string, string>; redirect: "manual"; signal: AbortSignal },
) => Promise<{ status: number; body: ReadableStream<Uint8Array> | null }>;

/** The registry's `latest`, or one error word. */
export type RegistryAnswer = { latest: string } | { error: "timeout" | "network" | "http" | "bad-response" };

/**
 * The `latest` URL of the CLI package: `npm_config_registry` when it is an
 * http(s) URL, else the public registry. Only its origin and path are kept,
 * so a user name, a password (a token), a query or a fragment in it never
 * reaches the request.
 */
export function latestUrl(env: NodeJS.ProcessEnv = process.env): string {
  let base = PUBLIC_REGISTRY;
  const set = env.npm_config_registry?.trim();
  if (set) {
    try {
      const url = new URL(set);
      if (url.protocol === "https:" || url.protocol === "http:") base = `${url.origin}${url.pathname.endsWith("/") ? url.pathname : `${url.pathname}/`}`;
    } catch {
      // not a URL: the public registry
    }
  }
  return `${base}@tidegap%2fcli/latest`; // CLI_PACKAGE, its slash escaped as the registry expects
}

export interface AskOptions {
  fetch: RegistryFetch;
  url: string;
  timeoutMs: number;
  /** True for a version that counts (valid semver). */
  valid: (version: string) => boolean;
}

/** The body as text, or undefined when it is longer than `max` bytes (the rest is not read). */
async function readText(body: ReadableStream<Uint8Array> | null, max: number): Promise<string | undefined> {
  if (!body) return "";
  const reader = body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(parts).toString("utf8");
    size += value.byteLength;
    if (size > max) {
      reader.cancel().catch(() => undefined);
      return undefined;
    }
    parts.push(value);
  }
}

type Manifest = { version?: unknown; deprecated?: unknown };

/** Asks once. Gives up after `timeoutMs` even when `fetch` ignores the abort. Only a valid version without `deprecated` counts. */
export async function askRegistry(o: AskOptions): Promise<RegistryAnswer> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<RegistryAnswer>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve({ error: "timeout" });
    }, o.timeoutMs);
    // Not unref'd: a fetch that holds no socket must still end in a timeout, a cache write and a released lock.
  });
  const ask = async (): Promise<RegistryAnswer> => {
    const res = await o.fetch(o.url, { method: "GET", headers: {}, redirect: "manual", signal: controller.signal });
    if (res.status !== 200) {
      // A redirect or an error page: not read, so the connection is freed.
      res.body?.cancel().catch(() => undefined);
      return { error: "http" };
    }
    const text = await readText(res.body, MAX_ANSWER_BYTES);
    let body: Manifest | null = null;
    try {
      if (text !== undefined) body = JSON.parse(text) as Manifest | null;
    } catch {
      // not JSON
    }
    if (!body || typeof body !== "object" || typeof body.version !== "string" || !o.valid(body.version) || body.deprecated !== undefined) {
      return { error: "bad-response" };
    }
    return { latest: body.version.trim() };
  };
  try {
    return await Promise.race([ask().catch((): RegistryAnswer => ({ error: controller.signal.aborted ? "timeout" : "network" })), timeout]);
  } finally {
    clearTimeout(timer);
  }
}
