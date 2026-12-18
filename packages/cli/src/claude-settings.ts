/**
 * The user's Claude Code settings file. Every Tidegap write to it goes
 * through this module, and only on the user's explicit act.
 *
 * Read: plain JSON only; a file that is not a JSON object (comments, JSONC,
 * broken JSON, an array, an empty file) is refused with a fixed reason and
 * never written. So is a file whose values a rewrite would change (a
 * duplicate key, a number such as `1e3`, `1.0` or one past 2^53, a key
 * that is a number, which JSON.parse moves first), a link to a missing
 * file, and a path that is not absolute (a relative `CLAUDE_CONFIG_DIR`).
 * A parser's message quotes the file near the error, and the file can hold
 * secrets in `env`, so no reason carries file text.
 *
 * Write: the bytes outside the change keep the file's shape: the BOM, the
 * line end (LF or CRLF), the final newline or its absence, and the indent
 * (the first indented line's, else two spaces). Spacing inside a line, a
 * second kind of line end and `\u` escapes of printable characters are
 * printed the standard way. The write is refused when the file changed
 * since it was read (checked under a lock, so two Tidegap writers take
 * turns) and when the file is read-only; otherwise it makes a
 * `.tidegap.bak` backup, keeps the file's mode and owner, replaces the
 * target of a symlink (not the link), and renames a temp file made with
 * exclusive create beside the target.
 */

import {
  accessSync,
  chmodSync,
  chownSync,
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, sep } from "node:path";

import { withFileLock } from "./atomic-file.js";

/** `path` as messages name it: under the home as `~/...` (`~/.claude/settings.json`), else as it is. */
export function shownSettingsPath(path: string = claudeSettingsPath(), home: string = homedir()): string {
  return home && path.startsWith(home + sep) ? `~/${path.slice(home.length + 1).split(sep).join("/")}` : path;
}

/**
 * `$CLAUDE_CONFIG_DIR/settings.json` when the variable is set, else
 * `~/.claude/settings.json`. A relative value (or one starting with `~`,
 * which no shell expanded) stays relative, and the read refuses it.
 */
export function claudeSettingsPath(home: string = homedir(), env: NodeJS.ProcessEnv = process.env): string {
  const dir = env.CLAUDE_CONFIG_DIR;
  return dir ? join(dir, "settings.json") : join(home, ".claude", "settings.json");
}

/**
 * The file as read. `raw`: its text (undefined: no file), for the unchanged
 * check before a write. `settings`: the parsed object ({} for no file);
 * undefined when `reason` says why the file cannot be used.
 */
export interface ClaudeSettingsRead {
  path: string;
  raw?: string;
  settings?: Record<string, unknown>;
  /** A fixed phrase, never file content. */
  reason?: string;
}

/** Strict UTF-8 that keeps a BOM: a byte that is not UTF-8 throws instead of becoming U+FFFD. */
const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function readRaw(path: string): string | undefined {
  let bytes: Buffer;
  try {
    bytes = readFileSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
  return UTF8.decode(bytes);
}

const BOM = "\uFEFF";

function isLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * The tokens of a JSON text that carry its values: strings decoded, numbers
 * and literals as written, and the punctuation. Two texts with the same
 * tokens differ only in spacing and escapes.
 */
function valueTokens(json: string): string[] {
  return Array.from(json.matchAll(/"(?:[^"\\]|\\.)*"|[{}[\]:,]|[^\s{}[\]:,"]+/g), ([t]) =>
    t.startsWith('"') ? `s${JSON.parse(t) as string}` : t,
  );
}

function sameTokens(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((t, i) => t === b[i]);
}

/** Read and parse the settings file at `path`. Never throws. */
export function readClaudeSettings(path: string = claudeSettingsPath()): ClaudeSettingsRead {
  if (!isAbsolute(path)) return { path, reason: "is not a full path (CLAUDE_CONFIG_DIR must name a full path)" };
  let raw: string | undefined;
  try {
    raw = readRaw(path);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return { path, reason: err instanceof TypeError && code === "ERR_ENCODING_INVALID_ENCODED_DATA" ? "is not UTF-8 text" : `cannot be read (${code ?? "error"})` };
  }
  if (raw === undefined) return isLink(path) ? { path, reason: "is a link to a missing file" } : { path, settings: {} };
  const body = raw.startsWith(BOM) ? raw.slice(1) : raw;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return { path, raw, reason: "is not valid JSON" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { path, raw, reason: "is not a JSON object" };
  if (!sameTokens(valueTokens(body), valueTokens(JSON.stringify(parsed)))) {
    return { path, raw, reason: "has a value a rewrite would change (a duplicate key, a number such as 1e3 or 1.0, or a key that is a number)" };
  }
  return { path, raw, settings: parsed as Record<string, unknown> };
}

/**
 * `settings` as JSON in the shape of `raw`: its BOM, line end, final newline
 * and indent. With no `raw` (a new file): LF, two spaces, a final newline.
 */
export function formatClaudeSettings(settings: Record<string, unknown>, raw?: string): string {
  const bom = raw?.startsWith(BOM) ? BOM : "";
  const body = (raw ?? "\n").slice(bom.length);
  const eol = /^[^\n]*\r\n/.test(body) ? "\r\n" : "\n";
  const indent = /^([ \t]+)\S/m.exec(body)?.[1] ?? "  ";
  const end = body.endsWith("\n") ? eol : "";
  // JSON.stringify escapes every line break inside a string, so each "\n" left is a line end.
  return bom + JSON.stringify(settings, null, indent).replace(/\n/g, eol) + end;
}

/**
 * Write `settings` back over what `read` saw. Undefined (nothing written)
 * when the file changed since; else the backup path, when there was a file.
 */
export function commitClaudeSettings(read: ClaudeSettingsRead, settings: Record<string, unknown>): { backup?: string } | undefined {
  if (!isAbsolute(read.path)) throw new Error(`not a full path: ${read.path}`);
  // The lock file sits beside the settings file: its folder must exist first.
  if (read.raw === undefined) mkdirSync(dirname(read.path), { recursive: true, mode: 0o700 });
  return withFileLock(read.path, () => {
    if (readRaw(read.path) !== read.raw) return undefined;
    const backup = writeSettings(read.path, formatClaudeSettings(settings, read.raw));
    return backup === undefined ? {} : { backup };
  });
}

/**
 * Backup, then an atomic write that keeps the file's mode and owner and
 * replaces the target of a symlink, not the link. A read-only file is
 * refused (EACCES). A link at the backup or temp path is removed first,
 * never written through. Returns the backup path.
 */
function writeSettings(path: string, text: string): string | undefined {
  let target = path;
  let mode = 0o600;
  let owner: { uid: number; gid: number } | undefined;
  let backup: string | undefined;
  if (existsSync(path)) {
    target = realpathSync(path);
    const st = statSync(target);
    mode = st.mode & 0o777;
    owner = { uid: st.uid, gid: st.gid };
    accessSync(target, constants.W_OK);
    backup = `${target}.tidegap.bak`;
    rmSync(backup, { force: true });
    copyFileSync(target, backup, constants.COPYFILE_EXCL);
    chmodSync(backup, mode);
  } else {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  }
  const tmp = `${target}.tidegap.tmp`;
  rmSync(tmp, { force: true });
  try {
    writeFileSync(tmp, text, { encoding: "utf8", mode, flag: "wx" });
    chmodSync(tmp, mode);
    if (owner && process.platform !== "win32") {
      const made = statSync(tmp);
      // Only a change of owner needs the right to make it; without it the file stays as it was.
      if (made.uid !== owner.uid || made.gid !== owner.gid) chownSync(tmp, owner.uid, owner.gid);
    }
    renameSync(tmp, target);
  } catch (err) {
    // The settings file is untouched; leave no temp file beside it.
    rmSync(tmp, { force: true });
    throw err;
  }
  return backup;
}
