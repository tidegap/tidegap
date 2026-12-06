// Perf driver: the page server's clients, as the page and the Mac app use it.
// It runs in the harness process and talks HTTP only: it never imports a
// product module, so a page server in another language is measured the same.
//
// - startPageServer: `tidegap ui --no-open --port <p>` (or TIDEGAP_PERF_UI_CMD),
//   waits for the printed link and returns the base URL and the page token.
// - getRaw: one GET with the bearer, the body bytes as sent (no decoding),
//   so `accept-encoding: gzip` shows the bytes on the wire.
// - openEvents: the `/api/events` stream; counts `tasks` events and their bytes.
// - staticPaths: the paths a page open requests, from the CLI's `ui/` folder.

import { spawn } from "node:child_process";
import { readdirSync } from "node:fs";
import { request } from "node:http";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

/** Splits an override command line on whitespace (no quoting). */
const overrideArgv = (value) => (value ? value.trim().split(/\s+/) : undefined);

/**
 * Starts the page server in `home` and waits for its link. Returns
 * `{ child, base, token, startMs }`, or `{ child, error }` when no link came.
 * The caller stops it with {@link stopProcess}.
 */
export async function startPageServer(ctx, home, env, port) {
  const argv = overrideArgv(process.env.TIDEGAP_PERF_UI_CMD) ?? ["node", ctx.cli, "ui", "--no-open", "--port", String(port)];
  const t0 = performance.now();
  const child = spawn(argv[0], argv.slice(1), { env, cwd: home.home, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.once("error", (e) => (output += e.message));
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));
  for (let i = 0; i < 600; i++) {
    const link = /(http:\/\/127\.0\.0\.1:\d+)\/#token=([\w-]+)/.exec(output);
    if (link) return { child, base: link[1], token: link[2], startMs: Math.round(performance.now() - t0) };
    if (child.exitCode !== null) break;
    await sleep(50);
  }
  return { child, error: `the page server printed no link: ${output.trim().split("\n")[0] ?? ""}` };
}

/** SIGTERM, then SIGKILL after `ms`; resolves when the process is gone. */
export async function stopProcess(child, ms = 3_000) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const gone = new Promise((r) => child.once("exit", r));
  child.kill("SIGTERM");
  if (await Promise.race([gone.then(() => true), sleep(ms).then(() => false)])) return;
  child.kill("SIGKILL");
  await Promise.race([gone, sleep(2_000)]);
}

/** One GET: `{ status, bytes, body, ms, encoding }`; `bytes` as sent on the wire. */
export function getRaw(base, path, token, headers = {}) {
  return new Promise((resolve, reject) => {
    const t0 = performance.now();
    const req = request(`${base}${path}`, { headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers } }, (res) => {
      const chunks = [];
      res.on("data", (d) => chunks.push(d));
      res.on("end", () => {
        const body = Buffer.concat(chunks);
        resolve({ status: res.statusCode, bytes: body.length, body, ms: Math.round((performance.now() - t0) * 10) / 10, encoding: res.headers["content-encoding"] ?? null });
      });
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end();
  });
}

/**
 * Opens `/api/events` and resolves after the `hello` event. `count()` gives
 * the `tasks` events and their bytes received so far (keep-alive comments
 * left out); `close()` ends the stream.
 */
export function openEvents(base, token) {
  return new Promise((resolve, reject) => {
    let events = 0;
    let bytes = 0;
    let buf = "";
    let hello = false;
    const req = request(`${base}/api/events`, { headers: { authorization: `Bearer ${token}`, accept: "text/event-stream" } }, (res) => {
      if (res.statusCode !== 200) return reject(new Error(`/api/events answered ${res.statusCode}`));
      res.setEncoding("utf8");
      res.on("data", (d) => {
        buf += d;
        let i;
        while ((i = buf.indexOf("\n\n")) >= 0) {
          const frame = buf.slice(0, i + 2);
          buf = buf.slice(i + 2);
          if (/^event: hello$/m.test(frame) && !hello) {
            hello = true;
            resolve({ count: () => ({ events, bytes }), close: () => req.destroy() });
          } else if (/^event: tasks$/m.test(frame)) {
            events += 1;
            bytes += Buffer.byteLength(frame);
          }
        }
      });
    });
    req.on("error", (err) => (hello ? undefined : reject(err)));
    req.end();
  });
}

/** The paths one page open requests: `/` and every other file of the CLI's `ui/` folder (not its `next/` folder: the new page, behind a start switch). */
export function staticPaths(cli) {
  const dir = join(dirname(dirname(cli)), "ui");
  const files = readdirSync(dir, { withFileTypes: true }).filter((f) => f.isFile() && f.name !== "index.html" && !f.name.startsWith("."));
  return ["/", ...files.map((f) => `/${f.name}`).sort()];
}
