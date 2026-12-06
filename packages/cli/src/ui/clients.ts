/**
 * Client token registry for `tidegap ui` (native clients, KTD2).
 *
 * A client token (`tgc_…`) lets a browser extension or the Mac app call the
 * local API across `tidegap ui` restarts. The registry file
 * `<tidegap home>/ui-clients.json` (mode 0600, written atomically) stores
 * only the SHA-256 of each token, never the token itself. The server re-reads
 * the file when it changes on disk, so `tidegap clients add` and `revoke`
 * apply without a restart.
 *
 * Use and revocation live in a second file beside it,
 * `<tidegap home>/ui-clients-use.json` (mode 0600, written atomically): when
 * each token was last used (at most one write a minute per token; a failed
 * write is ignored) and the tokens revoked, with their name, so Settings can
 * list them. A request never rewrites `ui-clients.json`, so a use cannot
 * bring back a token revoked meanwhile. The use file holds no token or hash.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { resolveTidegapHome, stripControlChars } from "@tidegap/core";

export const CLIENTS_FILE = "ui-clients.json";
export const CLIENTS_USE_FILE = "ui-clients-use.json";
/** Shortest gap between two "last used" writes of one token. */
export const USE_WRITE_EVERY_MS = 60_000;
/** Most revoked tokens the use file keeps (newest first). */
export const REVOKED_KEPT = 20;
export const CLIENT_TOKEN_PREFIX = "tgc_";
export const CLIENT_KINDS = ["extension", "macos"] as const;
export type ClientKind = (typeof CLIENT_KINDS)[number];
/** Longest client name, in characters. */
export const CLIENT_NAME_MAX = 64;

/** One registry entry, as stored. */
export interface ClientEntry {
  id: string;
  name: string;
  kind: ClientKind;
  token_sha256: string;
  created_at: string;
}

/** What `list` and the API show: the entry without its hash. */
export type ClientInfo = Omit<ClientEntry, "token_sha256">;

/** One token's use record: when it was last used, and, once revoked, what it was. */
export interface ClientUse {
  last_used_at?: string;
  revoked_at?: string;
  name?: string;
  kind?: ClientKind;
  created_at?: string;
}

/** The registry file is unreadable or malformed, or the input is invalid. */
export class ClientRegistryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ClientRegistryError";
  }
}

function sha256Hex(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

function info(e: ClientEntry): ClientInfo {
  return { id: e.id, name: e.name, kind: e.kind, created_at: e.created_at };
}

function isEntry(v: unknown): v is ClientEntry {
  if (!v || typeof v !== "object") return false;
  const e = v as Record<string, unknown>;
  return (
    typeof e.id === "string" &&
    typeof e.name === "string" &&
    typeof e.created_at === "string" &&
    typeof e.token_sha256 === "string" &&
    /^[0-9a-f]{64}$/.test(e.token_sha256) &&
    (CLIENT_KINDS as readonly string[]).includes(e.kind as string)
  );
}

/** A clean client name, or the error message. */
export function cleanClientName(raw: unknown): string | ClientRegistryError {
  const name = typeof raw === "string" ? stripControlChars(raw).trim() : "";
  if (name.length === 0 || name.length > CLIENT_NAME_MAX) {
    return new ClientRegistryError(`name must be 1 to ${CLIENT_NAME_MAX} characters`);
  }
  return name;
}

export function isClientKind(v: unknown): v is ClientKind {
  return (CLIENT_KINDS as readonly unknown[]).includes(v);
}

function isUse(v: unknown): v is ClientUse {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const u = v as Record<string, unknown>;
  const opt = (k: string) => u[k] === undefined || typeof u[k] === "string";
  return opt("last_used_at") && opt("revoked_at") && opt("name") && opt("created_at") && (u.kind === undefined || isClientKind(u.kind));
}

/** Write `text` to `path` through a temporary file and a rename, mode 0600. */
function writeAtomic(path: string, text: string): void {
  mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, text, { encoding: "utf8", mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, path);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // nothing to clean up
    }
    throw err;
  }
}

export class ClientRegistry {
  readonly path: string;
  readonly usePath: string;
  private cache: { key: string; entries: ClientEntry[] } | undefined;
  /** When this process last wrote each token's use, by client id. */
  private readonly lastWrite = new Map<string, number>();

  constructor(stateDir: string = resolveTidegapHome()) {
    this.path = join(stateDir, CLIENTS_FILE);
    this.usePath = join(stateDir, CLIENTS_USE_FILE);
  }

  /** Every use record by client id; a missing or malformed file is none. */
  uses(): Record<string, ClientUse> {
    try {
      const parsed = JSON.parse(readFileSync(this.usePath, "utf8")) as { version?: unknown; clients?: unknown } | null;
      const clients = parsed?.clients;
      if (parsed?.version !== 1 || !clients || typeof clients !== "object" || Array.isArray(clients)) return {};
      const out: Record<string, ClientUse> = {};
      for (const [id, use] of Object.entries(clients)) if (isUse(use)) out[id] = use;
      return out;
    } catch {
      return {};
    }
  }

  /**
   * Change the use records with `change`, keep only live ids and the newest
   * revoked ones, and write the file. Throws on a file error.
   */
  private updateUses(change: (uses: Record<string, ClientUse>) => void, live: ReadonlySet<string>): void {
    const uses = this.uses();
    change(uses);
    const revoked = Object.entries(uses)
      .filter(([id, u]) => u.revoked_at && !live.has(id))
      .sort((a, b) => Date.parse(b[1].revoked_at!) - Date.parse(a[1].revoked_at!))
      .slice(0, REVOKED_KEPT);
    const kept: Record<string, ClientUse> = Object.fromEntries([...Object.entries(uses).filter(([id]) => live.has(id)), ...revoked]);
    writeAtomic(this.usePath, `${JSON.stringify({ version: 1, clients: kept }, null, 2)}\n`);
  }

  /** Note a use of `entry` at `now`: at most one write a minute per token; a failed write is ignored. */
  private noteUse(entry: ClientEntry, now: Date): void {
    const at = now.getTime();
    const last = this.lastWrite.get(entry.id);
    if (last !== undefined && at - last < USE_WRITE_EVERY_MS && at >= last) return;
    this.lastWrite.set(entry.id, at);
    try {
      const live = new Set(this.cached().map((e) => e.id));
      // Revoked meanwhile (from the CLI): nothing to note.
      if (!live.has(entry.id)) return;
      this.updateUses((uses) => {
        uses[entry.id] = { ...uses[entry.id], last_used_at: now.toISOString() };
      }, live);
    } catch {
      // "Last used" is a convenience: a request never fails on it.
    }
  }

  /**
   * Every entry. A missing file is zero clients; a malformed one throws
   * `ClientRegistryError` (the CLI reports it, the server treats it as zero).
   */
  load(): ClientEntry[] {
    let text: string;
    try {
      text = readFileSync(this.path, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw new ClientRegistryError(`cannot read ${this.path}: ${(err as Error).message}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new ClientRegistryError(`${this.path} is not valid JSON; fix or delete it`);
    }
    const clients = (parsed as { version?: unknown; clients?: unknown } | null)?.clients;
    if ((parsed as { version?: unknown } | null)?.version !== 1 || !Array.isArray(clients) || !clients.every(isEntry)) {
      throw new ClientRegistryError(`${this.path} is malformed; fix or delete it`);
    }
    return clients;
  }

  list(): ClientInfo[] {
    return this.load().map(info);
  }

  /** Mint a client token. The token is returned once and never stored. */
  add(input: { name: unknown; kind: unknown }, now: Date = new Date()): { client: ClientInfo; token: string } {
    const name = cleanClientName(input.name);
    if (name instanceof ClientRegistryError) throw name;
    if (!isClientKind(input.kind)) throw new ClientRegistryError(`kind must be one of ${CLIENT_KINDS.join(", ")}`);
    const entries = this.load();
    const token = `${CLIENT_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
    const entry: ClientEntry = {
      id: randomBytes(6).toString("hex"),
      name,
      kind: input.kind,
      token_sha256: sha256Hex(token),
      created_at: now.toISOString(),
    };
    this.write([...entries, entry]);
    return { client: info(entry), token };
  }

  /**
   * Remove a client; false when no client has that id. The use file then
   * keeps its name, kind and the time of the revoke, so Settings lists it as
   * revoked (best effort: a failed write there does not undo the revoke).
   */
  revoke(id: string, now: Date = new Date()): boolean {
    const entries = this.load();
    const gone = entries.find((e) => e.id === id);
    if (!gone) return false;
    const rest = entries.filter((e) => e.id !== id);
    this.write(rest);
    try {
      this.updateUses((uses) => {
        uses[id] = { ...uses[id], revoked_at: now.toISOString(), name: gone.name, kind: gone.kind, created_at: gone.created_at };
      }, new Set(rest.map((e) => e.id)));
    } catch {
      // The token is revoked; only its line in Settings is lost.
    }
    return true;
  }

  /**
   * The client a bearer token belongs to, or `undefined`. Hashes the bearer
   * once and compares it with every stored hash in constant time, without
   * stopping at the first match. Never throws: a bad registry means no
   * clients, so the server stays up.
   */
  verify(bearer: string, now: Date = new Date()): ClientInfo | undefined {
    if (!bearer.startsWith(CLIENT_TOKEN_PREFIX)) return undefined;
    const presented = createHash("sha256").update(bearer).digest();
    let match: ClientEntry | undefined;
    for (const e of this.cached()) {
      if (timingSafeEqual(presented, Buffer.from(e.token_sha256, "hex")) && !match) match = e;
    }
    if (!match) return undefined;
    this.noteUse(match, now);
    return info(match);
  }

  /** Entries re-read only when the file changes (inode, mtime or size). */
  private cached(): ClientEntry[] {
    let key: string;
    try {
      const st = statSync(this.path);
      key = `${st.ino}:${st.mtimeMs}:${st.size}`;
    } catch {
      this.cache = undefined;
      return [];
    }
    if (this.cache?.key === key) return this.cache.entries;
    let entries: ClientEntry[];
    try {
      entries = this.load();
    } catch {
      entries = [];
    }
    this.cache = { key, entries };
    return entries;
  }

  private write(clients: ClientEntry[]): void {
    writeAtomic(this.path, `${JSON.stringify({ version: 1, clients }, null, 2)}\n`);
  }
}
