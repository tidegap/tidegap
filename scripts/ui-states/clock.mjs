// The fixed clock of the mockup shot harness (`pnpm ui:shot`). Every process
// of a shot run (the page server, each `tidegap` call that seeds a scenario)
// starts its clock at the same instant, SHOT_NOW, and lets it run from there,
// so a picture taken today equals one taken next month. Timers are untouched.
//
// Preloaded into a child with NODE_OPTIONS=--import=<this file> and
// TIDEGAP_SHOT_NOW=<epoch ms>; the harness process itself swaps the clock in
// only while it seeds (`withClock`).

/** Sat 5 Dec 2026, 11:40 in Paris: the "today" the mockups are drawn on. */
export const SHOT_NOW = Date.parse("2026-12-05T11:40:00+01:00");

/** A Date that reads `start` (plus the time since it was made, unless frozen) where the real one reads the wall clock. */
export function clockDate(start, { frozen = false } = {}) {
  const Real = globalThis.Date;
  const t0 = performance.now();
  const now = () => (frozen ? start : start + Math.floor(performance.now() - t0));
  function ShotDate(...args) {
    if (!new.target) return new Real(now()).toString();
    return args.length === 0 ? new Real(now()) : new Real(...args);
  }
  ShotDate.prototype = Real.prototype;
  ShotDate.now = now;
  ShotDate.parse = Real.parse;
  ShotDate.UTC = Real.UTC;
  return ShotDate;
}

/** Runs `fn` with the clock frozen at `start`; the real clock is back afterwards. */
export async function withClock(start, fn) {
  const Real = globalThis.Date;
  globalThis.Date = clockDate(start, { frozen: true });
  try {
    return await fn();
  } finally {
    globalThis.Date = Real;
  }
}

/** The env a child needs to start on the shot clock. */
export function clockEnv(start, env = process.env) {
  const preload = `--import=${new URL(import.meta.url).href}`;
  return { TIDEGAP_SHOT_NOW: String(start), NODE_OPTIONS: [env.NODE_OPTIONS, preload].filter(Boolean).join(" ") };
}

const preset = Number(process.env.TIDEGAP_SHOT_NOW);
if (process.env.TIDEGAP_SHOT_NOW && Number.isFinite(preset)) globalThis.Date = clockDate(preset);
