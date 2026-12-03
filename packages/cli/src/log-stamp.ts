/**
 * UTC time stamps on the lines a daemon writes to its log (`tick --daemon`,
 * `channels serve` without `--once`, and `tick --once` when launchd or
 * systemd started it). launchd and systemd append the process's stdout and
 * stderr to the log file and add no time of their own.
 *
 * {@link installLogStamps} wraps `process.stdout.write` and
 * `process.stderr.write`, so every writer in the process is stamped: the
 * CLI's `console.log`, `console.warn` in `@tidegap/core`, Node's warnings.
 * Each stream holds its partial line until the newline, so a line gets one
 * stamp however it was split, and a multi-line write gets one per line.
 * Interactive commands never install it.
 */

type Write = NodeJS.WriteStream["write"];

/**
 * Stamp the complete lines of `chunk`, after the `held` partial line.
 * Returns the text to write (complete lines only, each with
 * `<ISO time> ` in front) and the new partial line.
 */
export function stampLines(held: string, chunk: string, now: () => Date = () => new Date()): { out: string; held: string } {
  const text = held + chunk;
  const end = text.lastIndexOf("\n");
  if (end < 0) return { out: "", held: text };
  const stamp = now().toISOString();
  const out = text
    .slice(0, end)
    .split("\n")
    .map((line) => `${stamp} ${line}\n`)
    .join("");
  return { out, held: text.slice(end + 1) };
}

interface Wrapped {
  stream: NodeJS.WriteStream;
  original: Write;
  held: string;
}

let installed: { wrapped: Wrapped[]; flush: () => void } | undefined;

function wrap(stream: NodeJS.WriteStream, now: () => Date): Wrapped {
  const w: Wrapped = { stream, original: stream.write, held: "" };
  const original = w.original.bind(stream);
  stream.write = ((chunk: unknown, encoding?: unknown, cb?: unknown): boolean => {
    const callback = typeof encoding === "function" ? encoding : cb;
    const str = typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8");
    const r = stampLines(w.held, str, now);
    w.held = r.held;
    // Nothing complete yet: answer the callback now, so a caller waiting on it is not held.
    if (!r.out) {
      if (typeof callback === "function") process.nextTick(callback as () => void);
      return true;
    }
    return typeof callback === "function" ? original(r.out, callback as (err?: Error | null) => void) : original(r.out);
  }) as Write;
  return w;
}

/** Write each held partial line with its stamp. */
function flushHeld(wrapped: Wrapped[], now: () => Date): void {
  for (const w of wrapped) {
    if (!w.held) continue;
    const line = stampLines("", `${w.held}\n`, now).out;
    w.held = "";
    w.original.call(w.stream, line);
  }
}

/**
 * Stamp every line this process writes to stdout and stderr until
 * {@link removeLogStamps}. A second install while one is active does
 * nothing.
 */
export function installLogStamps(now: () => Date = () => new Date()): void {
  if (installed) return;
  const wrapped = [wrap(process.stdout, now), wrap(process.stderr, now)];
  const flush = () => flushHeld(wrapped, now);
  process.once("exit", flush);
  installed = { wrapped, flush };
}

/** Write any held partial line with its stamp and restore the streams' own `write`. */
export function removeLogStamps(): void {
  if (!installed) return;
  const { wrapped, flush } = installed;
  installed = undefined;
  process.off("exit", flush);
  flush();
  for (const w of wrapped) w.stream.write = w.original;
}
