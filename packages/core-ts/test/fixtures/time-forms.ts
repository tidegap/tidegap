/**
 * Stored time forms for the reads that narrow on a time column (SQL widens,
 * JavaScript decides): both cores' forms, an older CLI's, a hand edit's, at
 * every boundary around a center, and the odd values SQLite and
 * `Date.parse` read differently. Shared by the tick's narrowed reads and the
 * Agenda's waiting reads.
 */

/** `t` written as a writer may have: both cores' forms, an older CLI's, a hand edit's. */
export function forms(t: number): string[] {
  const iso = new Date(t).toISOString();
  const at = (offsetMin: number, ms = true) => {
    const local = new Date(t + offsetMin * 60_000).toISOString().slice(0, ms ? 23 : 19);
    const sign = offsetMin < 0 ? "-" : "+";
    const abs = Math.abs(offsetMin);
    return `${local}${sign}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
  };
  return [
    iso, // Node and the Python core (`_iso_utc`)
    iso.replace(/\.\d{3}Z$/, "Z"), // no milliseconds
    `${iso.slice(0, 23)}456+00:00`, // Python `isoformat()` with microseconds
    at(0), // `+00:00`
    at(330), // +05:30
    at(840, false), // +14:00
    at(-720), // -12:00
    at(-150), // -02:30
    iso.slice(0, 19), // no offset: JavaScript reads it as local time
    iso.slice(0, 16), // no seconds, no offset
    `${iso.slice(0, 10)} ${iso.slice(11, 19)}`, // a space: SQLite reads it, JavaScript too
    iso.toLowerCase(), // lower case: SQLite does not read it
    `${iso} `, // trailing space
    iso.slice(0, 10), // a day
  ];
}
export const OFFSETS_MS = [-86_400_000 * 2, -86_400_000, -3_600_000, -60_001, -1, 0, 1, 59_000, 61_000, 3_600_000, 13 * 3_600_000, 15 * 3_600_000, 86_400_000 + 1, 2 * 86_400_000];
export const ODD_TIMES = [
  ...[null, "", "not a time", "2026-13-01T00:00:00Z", "2026-02-30T00:00:00Z", "2026-01-01T24:00:00Z", "2460000.5", "now", "+002026-11-01T09:07:30.000Z"],
  // SQLite reads these and `Date.parse` does not (an unreadable time is due,
  // and passes the Batch step's deadline check): far past and far future.
  ...["2000-01-01T", "2099-01-01T", "2099-01-01T24:30:00Z", "2000-01-01T24:30:00Z", "2099-01-01T10:00:00.Z", "2099-01-01T10:00:60Z", "2099-01-01T10:00:00+0000", "2099-01-01T10:00:00ZZ"],
];

export function times(center: number): Array<string | null> {
  return [...OFFSETS_MS.flatMap((d) => forms(center + d)), ...ODD_TIMES];
}

/** Runs `fn` in `zone`, then restores the zone; an async `fn` keeps the zone until its promise settles, not only until its first `await`. */
export function inZone<T>(zone: string, fn: () => T): T {
  const saved = process.env.TZ;
  const restore = () => {
    if (saved === undefined) delete process.env.TZ;
    else process.env.TZ = saved;
  };
  process.env.TZ = zone;
  let result: T;
  try {
    result = fn();
  } catch (err) {
    restore();
    throw err;
  }
  if (result instanceof Promise) return result.finally(restore) as T;
  restore();
  return result;
}
export const ZONES = ["UTC", "Pacific/Kiritimati", "Etc/GMT+12", "Asia/Kathmandu", "America/St_Johns", "Europe/Berlin"];

