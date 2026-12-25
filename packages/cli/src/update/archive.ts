/**
 * The release archives of the Mac app and the extension (updates plan
 * KTD10, KTD11): their names, the SHA-256 this CLI package carries for them
 * (`tidegap.assets`, written by the release before npm publishes with
 * provenance), the download, the hash, the zip's entry list and the unpacked
 * tree's check. `app.ts` and `extension.ts` use it; nothing here replaces a
 * file the user has.
 *
 * The download URL is built from this CLI's version and a constant asset
 * name only: nothing from the user, the environment or a request reaches it.
 */

import { createHash } from "node:crypto";
import { createReadStream, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { open } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { QUICK_MS, why, type Resolved } from "./run.js";
import { words } from "./words.js";

/** The Mac app's archive (`release.yml`, `ditto -c -k --sequesterRsrc --keepParent Tidegap.app`). */
export const MACOS_APP_ASSET = "Tidegap-macos.zip";
/** The extension's archive of one browser; its root is the extension's root. */
export const extensionAsset = (browser: ExtensionBrowser, version: string): string => `tidegap-extension-${browser}-${version}.zip`;
export type ExtensionBrowser = "chrome" | "firefox";

const RELEASE_DOWNLOAD = "https://github.com/tidegap/tidegap/releases/download/";
/** The real archives are near 1 MB together (the release dry run of U11); this cap is far above them. */
export const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;
/** GitHub sends a release download to its storage host in one hop. */
export const MAX_REDIRECTS = 3;
/** One download, redirects included. */
export const DOWNLOAD_MS = 5 * 60_000;
/** More entries than this in one archive is not a Tidegap archive. */
const MAX_ENTRIES = 50_000;

const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const SHA256 = /^[0-9a-f]{64}$/;

/** The release download URL of `asset` for `version`, or undefined for a version that is not plain semver. */
export function releaseUrl(version: string, asset: string): string | undefined {
  return VERSION.test(version) ? `${RELEASE_DOWNLOAD}v${version}/${asset}` : undefined;
}

/** The SHA-256 that this CLI package records for `asset` (`tidegap.assets`), or undefined. */
export function recordedHash(manifestText: string | undefined, asset: string): string | undefined {
  try {
    const m = JSON.parse(manifestText ?? "") as { tidegap?: { assets?: Record<string, { sha256?: unknown }> } };
    const sha = m.tidegap?.assets?.[asset]?.sha256;
    return typeof sha === "string" && SHA256.test(sha) ? sha : undefined;
  } catch {
    return undefined;
  }
}

/** The only fetch the download needs: no headers, no credentials, manual redirects. Injected in tests. */
export type AssetFetch = (
  url: string,
  init: { method: "GET"; redirect: "manual"; signal: AbortSignal },
) => Promise<{ status: number; headers: { get: (name: string) => string | null }; body: ReadableStream<Uint8Array> | null }>;

export const defaultAssetFetch: AssetFetch = (url, init) => fetch(url, init);

export type DownloadResult =
  | { ok: true; bytes: number }
  | { ok: false; reason: "not_attached" | "http" | "redirect" | "too_large" | "short" | "timeout" | "network"; detail: string };

export interface DownloadOptions {
  maxBytes?: number;
  maxRedirects?: number;
  timeoutMs?: number;
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/**
 * Download `url` to `dest` (a new file, mode 0600). Redirects are followed
 * by hand: only to `https:`, with no user name or password, at most
 * `maxRedirects` hops. Any https host is accepted after a redirect (GitHub
 * moves its storage hosts): the trust anchor is the SHA-256 this package
 * records (R15, KTD11), compared before anything is unpacked, not the host.
 * No request carries a header or a credential of ours, so a redirect host
 * gets nothing. The body may not pass `maxBytes`; a body shorter than
 * its Content-Length is a short read. The time limit's timer is not
 * unref'd: it is the one thing that ends a stalled download
 * (docs/solutions/logic-errors/an-unrefd-timeout-times-nothing-out.md).
 */
export async function downloadTo(fetchFn: AssetFetch, url: string, dest: string, opts: DownloadOptions = {}): Promise<DownloadResult> {
  const maxBytes = opts.maxBytes ?? MAX_ARCHIVE_BYTES;
  const maxRedirects = opts.maxRedirects ?? MAX_REDIRECTS;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), opts.timeoutMs ?? DOWNLOAD_MS);
  try {
    let current = url;
    for (let hop = 0; ; hop++) {
      const res = await fetchFn(current, { method: "GET", redirect: "manual", signal: ac.signal });
      if (REDIRECTS.has(res.status)) {
        await res.body?.cancel().catch(() => {});
        if (hop >= maxRedirects) return { ok: false, reason: "redirect", detail: `more than ${maxRedirects} redirects` };
        let next: URL;
        try {
          next = new URL(res.headers.get("location") ?? "", current);
        } catch {
          return { ok: false, reason: "redirect", detail: "a redirect with no valid address" };
        }
        if (next.protocol !== "https:" || next.username || next.password) return { ok: false, reason: "redirect", detail: `a redirect to ${next.protocol} that is not plain https` };
        current = next.href;
        continue;
      }
      if (res.status === 404) return await cancelled(res, { ok: false, reason: "not_attached", detail: "404" });
      if (res.status !== 200 || !res.body) return await cancelled(res, { ok: false, reason: "http", detail: `HTTP ${res.status}` });
      const lengthText = res.headers.get("content-length");
      const length = lengthText !== null && /^\d+$/.test(lengthText) ? Number(lengthText) : undefined;
      if (length !== undefined && length > maxBytes) return await cancelled(res, { ok: false, reason: "too_large", detail: `${length} bytes` });
      return await writeBody(res.body, dest, maxBytes, length, ac);
    }
  } catch (e) {
    return ac.signal.aborted ? { ok: false, reason: "timeout", detail: "no answer in time" } : { ok: false, reason: "network", detail: (e as Error)?.message ?? String(e) };
  } finally {
    clearTimeout(timer);
  }
}

async function cancelled(res: { body: ReadableStream<Uint8Array> | null }, result: DownloadResult): Promise<DownloadResult> {
  await res.body?.cancel().catch(() => {});
  return result;
}

async function writeBody(body: ReadableStream<Uint8Array>, dest: string, maxBytes: number, length: number | undefined, ac: AbortController): Promise<DownloadResult> {
  const file = await open(dest, "wx", 0o600);
  const reader = body.getReader();
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        ac.abort();
        await reader.cancel().catch(() => {});
        return { ok: false, reason: "too_large", detail: `over ${maxBytes} bytes` };
      }
      await file.write(value);
    }
  } finally {
    await file.close();
  }
  if (bytes === 0 || (length !== undefined && bytes !== length)) return { ok: false, reason: "short", detail: `${bytes} of ${length ?? "?"} bytes` };
  return { ok: true, bytes };
}

/** The SHA-256 (hex) of the file's bytes on disk. */
export function sha256OfFile(path: string): Promise<string> {
  return new Promise((done, fail) => {
    const hash = createHash("sha256");
    createReadStream(path)
      .on("data", (chunk) => hash.update(chunk))
      .on("error", fail)
      .on("end", () => done(hash.digest("hex")));
  });
}

/**
 * The entry names of a zip, from its central directory, or undefined when
 * the file is not a zip this code reads (no end record, a zip64 archive, a
 * cut directory). Read before anything is unpacked.
 */
export function zipEntryNames(path: string): string[] | undefined {
  const buf = readFileSync(path);
  const min = Math.max(0, buf.length - 22 - 0xffff);
  let end = -1;
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      end = i;
      break;
    }
  }
  if (end < 0) return undefined;
  const count = buf.readUInt16LE(end + 10);
  const offset = buf.readUInt32LE(end + 16);
  if (count === 0xffff || offset === 0xffffffff || count > MAX_ENTRIES) return undefined;
  const names: string[] = [];
  let at = offset;
  for (let n = 0; n < count; n++) {
    if (at + 46 > buf.length || buf.readUInt32LE(at) !== 0x02014b50) return undefined;
    const nameLen = buf.readUInt16LE(at + 28);
    const skip = nameLen + buf.readUInt16LE(at + 30) + buf.readUInt16LE(at + 32);
    if (at + 46 + nameLen > buf.length) return undefined;
    names.push(buf.toString("utf8", at + 46, at + 46 + nameLen));
    at += 46 + skip;
  }
  return names;
}

/** True when a zip entry name stays inside the folder it unpacks into. */
export function safeEntryName(name: string): boolean {
  if (!name || name.includes("\0") || name.includes("\\") || name.startsWith("/") || /^[A-Za-z]:/.test(name)) return false;
  return !name.split("/").some((part) => part === "..");
}

/**
 * Why the unpacked tree at `root` (the folder that moves into place) is not
 * safe to move, or undefined: an entry that is not a file, a folder or a
 * link, or a link that points out of `root` as written or as the file system
 * resolves it (a chain of links, `..` after a link) or points nowhere. The
 * walk never descends into a link, so it ends on every tree.
 */
export function treeProblem(root: string): string | undefined {
  const top = realpathSync.native(root);
  const stack = [top];
  let seen = 0;
  while (stack.length) {
    const dir = stack.pop()!;
    for (const name of readdirSync(dir)) {
      if (++seen > MAX_ENTRIES) return `more than ${MAX_ENTRIES} entries`;
      const path = join(dir, name);
      const st = lstatSync(path);
      if (st.isDirectory()) stack.push(path);
      else if (st.isSymbolicLink()) {
        const target = readlinkSync(path);
        if (isAbsolute(target) || !inside(resolve(dirname(path), target), top) || !inside(realOf(path) ?? "\0", top)) return `a link that points out of the archive (${relative(top, path)})`;
      } else if (!st.isFile()) return `an entry that is not a file (${relative(top, path)})`;
    }
  }
  return undefined;
}

/** The resolved path of a link, or undefined when it points nowhere or loops. */
function realOf(path: string): string | undefined {
  try {
    // The native call resolves `..` after a link as the file system does; the JS one resolves it as text.
    return realpathSync.native(path);
  } catch {
    return undefined;
  }
}

function inside(path: string, parent: string): boolean {
  if (!isAbsolute(path)) return false;
  const rel = relative(parent, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** How this platform unpacks a zip into `dest`: an argv, no shell. macOS: `ditto -x -k`, as `install.sh` and the release use. */
export function unzipArgv(platform: NodeJS.Platform, zip: string, dest: string): [string, string[]] {
  if (platform === "darwin") return ["ditto", ["-x", "-k", zip, dest]];
  if (platform === "win32") return ["tar", ["-xf", zip, "-C", dest]];
  return ["unzip", ["-q", zip, "-d", dest]];
}

/** This CLI package's `package.json`: two folders up from `src/update` and from `dist/entries` alike. */
const ownManifest = (): string => fileURLToPath(new URL("../../package.json", import.meta.url));

/** The SHA-256 this CLI records for `asset`, or undefined (a version released before the archives, a source checkout). */
export function hashFor(c: Resolved, asset: string): string | undefined {
  let text: string | undefined;
  try {
    text = c.readFile(c.cliManifest ?? ownManifest());
  } catch {
    text = undefined;
  }
  return recordedHash(text, asset);
}

export interface Unpacked {
  /** The downloaded zip, in the private temp folder. */
  zip: string;
  /** The folder the zip unpacked into. */
  tree: string;
}

export interface FetchSpec {
  asset: string;
  sha256: string;
  /** "Mac app" or "Chrome extension": the archive's name in a sentence. */
  what: string;
  /** A private temp folder (mode 0700) the caller made and removes. */
  tmp: string;
  /** Why the entry list is not the archive's shape, or undefined. */
  shape: (names: string[]) => string | undefined;
  /** The entry of the unpacked tree that moves into place ("Tidegap.app"); default the whole tree. Its links must stay inside it. */
  moves?: string;
  /** Before the hash: a reason to stop with the zip on disk (the quarantine attribute), or undefined. */
  vetZip?: (zip: string) => Promise<string | undefined>;
}

/**
 * Download the archive into `spec.tmp`, hash the bytes on disk against the
 * recorded SHA-256, read the zip's entry list, unpack it with an argv (no
 * shell) and check the unpacked tree. Returns the paths, or the sentence of
 * the step that failed (nothing was replaced).
 */
export async function fetchAndUnpack(c: Resolved, spec: FetchSpec): Promise<Unpacked | string> {
  const url = releaseUrl(c.running, spec.asset);
  if (!url) return words.archiveNoUrl(c.running);
  const zip = join(spec.tmp, spec.asset);
  const got = await downloadTo(c.fetchAsset ?? defaultAssetFetch, url, zip);
  if (!got.ok) return got.reason === "not_attached" ? words.notAttached(spec.what, c.running) : words.downloadFailed(spec.what, got.detail);
  const vetted = await spec.vetZip?.(zip);
  if (vetted) return vetted;
  if ((await sha256OfFile(zip)) !== spec.sha256) return words.hashMismatch(spec.what);
  const names = zipEntryNames(zip);
  if (!names) return words.archiveBad(spec.what, "not a zip archive this version reads");
  const unsafe = names.find((n) => !safeEntryName(n));
  if (unsafe !== undefined) return words.archiveBad(spec.what, `an entry outside its folder: ${JSON.stringify(unsafe)}`);
  const shape = spec.shape(names);
  if (shape) return words.archiveBad(spec.what, shape);
  const tree = join(spec.tmp, "unpacked");
  const [cmd, args] = unzipArgv(c.platform, zip, tree);
  const r = await c.exec(cmd, args, { timeoutMs: QUICK_MS });
  if (r.status !== 0) return words.unpackFailed(spec.what, why(r));
  let problem: string | undefined;
  try {
    problem = treeProblem(join(tree, spec.moves ?? ""));
  } catch (e) {
    problem = (e as Error)?.message ?? String(e);
  }
  return problem ? words.archiveBad(spec.what, problem) : { zip, tree };
}
