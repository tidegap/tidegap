/**
 * The new page's tokens (ui/next/tokens.css) against the design
 * (docs/design/2026-12-05-redesign/design.md, "Design system"): the values
 * are the design's, both themes are complete, `system` follows the Mac, and
 * every text and background pair a component draws meets WCAG AA in both
 * themes: 4.5:1 for text (all text in the kit is 12 px or more but below the
 * large-text size), 3:1 for the parts of a control (focus ring, field edge).
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const next = join(dirname(fileURLToPath(import.meta.url)), "..", "ui", "next");
const tokensCss = readFileSync(join(next, "tokens.css"), "utf8");
const componentsCss = readFileSync(join(next, "components.css"), "utf8");

type Tokens = Record<string, string>;

/** The `--name: value` declarations of the first block whose selector text is `selector`. */
function block(css: string, selector: RegExp): Tokens {
  const m = selector.exec(css);
  if (!m) throw new Error(`no block ${selector}`);
  const body = css.slice(m.index + m[0].length, css.indexOf("}", m.index + m[0].length));
  const out: Tokens = {};
  for (const d of body.matchAll(/--([\w-]+):\s*([^;]+);/g)) out[d[1]!] = d[2]!.trim();
  return out;
}

const light = block(tokensCss, /:root,\s*\[data-theme=light\]\s*\{/);
const dark = block(tokensCss, /\n\[data-theme=dark\]\s*\{/);
const systemDark = block(tokensCss, /@media \(prefers-color-scheme: dark\) \{\s*\[data-theme=system\]\s*\{/);
const THEMES = { light, dark } as const;

/** The design's table, light then dark (design.md "Design system"). */
const DESIGN: Record<string, [string, string]> = {
  bg: ["#f6f6f3", "#141416"],
  surface: ["#ffffff", "#1a1a1d"],
  "surface-2": ["#f2f2ee", "#222226"],
  "surface-3": ["#e9e9e4", "#2b2b30"],
  line: ["#e6e5df", "#2a2a30"],
  "line-strong": ["#d3d2cb", "#3b3b43"],
  fg: ["#1c1c1e", "#ededf0"],
  "fg-2": ["#4f4f56", "#b6b6be"],
  "fg-3": ["#6a6a71", "#8f8f99"],
  accent: ["#4c42d9", "#aaa4ff"],
  "accent-bg": ["#4c42d9", "#5a50e0"],
  "accent-fg": ["#ffffff", "#ffffff"],
  "accent-soft": ["#eeedfc", "#262449"],
  danger: ["#b8322a", "#ff8f86"],
  "danger-bg": ["#c0352b", "#c9473c"],
  "danger-soft": ["#fcecea", "#3a1e1d"],
  warn: ["#8a5a00", "#f0c46a"],
  // Dark: #33291a in the design, #312719 here for AA (fg-3 on it, 4.45:1 → 4.57:1); design.md notes it.
  "warn-soft": ["#fbf1dc", "#312719"],
  ok: ["#2a6b46", "#82d3a4"],
  "ok-soft": ["#e5f2ea", "#173023"],
  b1: ["#0e5a39", "#86e0b0"],
  b1bg: ["#d9f1e3", "#12362a"],
  b2: ["#3b6912", "#bfe08f"],
  b2bg: ["#e8f2d4", "#26341a"],
  b3: ["#755600", "#ecca69"],
  b3bg: ["#f5ecc9", "#3a3116"],
  b4: ["#954612", "#f6ab72"],
  b4bg: ["#f8e0cd", "#41291a"],
  b5: ["#981c1c", "#ff9e9e"],
  b5bg: ["#f6d7d7", "#46201f"],
  scrim: ["rgba(24, 24, 30, .26)", "rgba(0, 0, 0, .5)"],
  toast: ["#26262b", "#ececf0"],
  "toast-fg": ["#f4f4f6", "#1b1b1e"],
  "toast-acc": ["#bdb8ff", "#4b42d6"],
  // From design.html's style block, which the table does not list.
  pop: ["#ffffff", "#232327"],
  "accent-line": ["#c9c5f6", "#3f3a86"],
  "danger-fg": ["#ffffff", "#ffffff"],
  "toast-edge": ["#e5534b", "#e5534b"],
};

function rgb(hex: string): [number, number, number] {
  const m = /^#([0-9a-f]{6})$/i.exec(hex);
  if (!m) throw new Error(`not a 6-digit colour: ${hex}`);
  const n = Number.parseInt(m[1]!, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function luminance(hex: string): number {
  const [r, g, b] = rgb(hex).map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

/** The WCAG contrast ratio of two colours. */
export function ratio(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

const TEXT = 4.5;
const PART = 3;

/** Every text or control-part colour a component draws on a background: [foreground, background, minimum, where]. */
const PAIRS: [string, string, number, string][] = [
  ["fg", "surface", TEXT, "row titles, field values, dialog titles"],
  ["fg", "bg", TEXT, "sidebar"],
  ["fg", "surface-2", TEXT, "rows on hover, Needs-you block, code"],
  ["fg", "surface-3", TEXT, "selected nav, needs-you row on hover"],
  ["fg", "accent-soft", TEXT, "selected row, menu item in focus, callout"],
  ["fg", "pop", TEXT, "menus and confirmations"],
  ["fg", "warn-soft", TEXT, "banner, late callout"],
  ["fg", "danger-soft", TEXT, "failure callout"],
  ["fg-2", "surface", TEXT, "times, previews, quiet buttons"],
  ["fg-2", "bg", TEXT, "sidebar views"],
  ["fg-2", "surface-2", TEXT, "segmented control, previews in Needs you"],
  ["fg-2", "surface-3", TEXT, "counts, plain tags"],
  ["fg-2", "accent-soft", TEXT, "time in a selected row"],
  ["fg-2", "pop", TEXT, "confirmation body"],
  ["fg-2", "warn-soft", TEXT, "banner detail"],
  ["fg-3", "surface", TEXT, "meta, hints, reasons"],
  ["fg-3", "bg", TEXT, "sidebar meta"],
  ["fg-3", "surface-2", TEXT, "hints in blocks, code folder"],
  ["fg-3", "pop", TEXT, "menu keys, disabled menu reason"],
  ["fg-3", "warn-soft", TEXT, "reason under a warn callout"],
  ["fg-3", "danger-soft", TEXT, "reason under a failure callout"],
  ["accent", "surface", TEXT, "links"],
  ["accent", "accent-soft", TEXT, "New result tag"],
  ["accent-fg", "accent-bg", TEXT, "primary button, accent count"],
  ["danger", "surface", TEXT, "destructive button, field error"],
  ["danger", "pop", TEXT, "destructive menu item"],
  ["danger", "danger-soft", TEXT, "Failed tag"],
  ["danger-fg", "danger-bg", TEXT, "confirm-destructive button, danger count"],
  ["warn", "surface", TEXT, "warn state dot"],
  ["warn", "warn-soft", TEXT, "Late tag"],
  ["ok", "surface", TEXT, "Connected state dot"],
  ["ok", "ok-soft", TEXT, "ok tag"],
  ["b1", "b1bg", TEXT, "band very clean"],
  ["b2", "b2bg", TEXT, "band clean"],
  ["b3", "b3bg", TEXT, "band average"],
  ["b4", "b4bg", TEXT, "band dirty"],
  ["b5", "b5bg", TEXT, "band very dirty"],
  ["toast-fg", "toast", TEXT, "toast text"],
  ["toast-acc", "toast", TEXT, "toast act (Undo, Start it)"],
  ["accent", "surface", PART, "focus ring, unread dot"],
  ["accent", "accent-soft", PART, "focus ring on a selected row"],
  ["accent-bg", "surface", PART, "checked checkbox"],
  ["danger", "surface", PART, "edge of a field in error"],
  ["toast-edge", "toast", PART, "red edge of a refusal toast"],
  ["line-strong", "surface", PART, "edge of a field and a secondary button"],
];

/**
 * Pairs that fail their minimum and stay as drawn: the owner kept the field
 * and button edge of the design (`line-strong`, a 1 px line beside a label
 * that names the control). The test fails when one starts to pass (drop it
 * here) or measures otherwise (the token changed).
 */
const ACCEPTED: Record<string, number> = {
  "light line-strong/surface": 1.5,
  "dark line-strong/surface": 1.6,
};

describe("tokens.css", () => {
  it("carries the design's value of every token, in both themes", () => {
    for (const [name, [l, d]] of Object.entries(DESIGN)) {
      expect(light[name], `light --${name}`).toBe(l);
      expect(dark[name], `dark --${name}`).toBe(d);
    }
  });

  it("defines the same tokens in both themes", () => {
    expect(Object.keys(dark).sort()).toEqual(Object.keys(light).sort());
  });

  it("resolves system to the dark values under a dark system and to the light ones otherwise", () => {
    // Under a dark system only the media block applies to [data-theme=system]; under a light one only :root does.
    expect(systemDark).toEqual(dark);
    expect(tokensCss).not.toMatch(/(^|\n)\[data-theme=system\]\s*\{/);
    expect(/:root,\s*\[data-theme=light\]/.test(tokensCss)).toBe(true);
    expect(tokensCss.match(/color-scheme: (light|dark);/g)).toEqual(["color-scheme: light;", "color-scheme: dark;", "color-scheme: dark;"]);
  });

  for (const [theme, tokens] of Object.entries(THEMES)) {
    it(`meets AA for every pair a component draws, ${theme}`, () => {
      const failing: string[] = [];
      for (const [fg, bg, min, where] of PAIRS) {
        const key = `${theme} ${fg}/${bg}`;
        const r = ratio(tokens[fg]!, tokens[bg]!);
        const accepted = ACCEPTED[key];
        if (accepted !== undefined) {
          expect(r, `${key} (${where}) now passes: drop it from ACCEPTED`).toBeLessThan(min);
          expect(r.toFixed(1), `${key} measured`).toBe(String(accepted));
          continue;
        }
        if (r < min) failing.push(`${key} ${r.toFixed(2)}:1 < ${min}:1 (${where})`);
      }
      expect(failing).toEqual([]);
    });
  }

  it("the focus ring and the error edge pass 3:1 wherever they are drawn; only the line-strong edge is accepted below", () => {
    for (const [theme, t] of Object.entries(THEMES)) {
      for (const bg of ["surface", "bg", "surface-2", "accent-soft", "pop"]) expect(ratio(t.accent!, t[bg]!), `${theme} focus ring on ${bg}`).toBeGreaterThanOrEqual(PART);
      expect(ratio(t["toast-acc"]!, t.toast!), `${theme} focus ring in a toast`).toBeGreaterThanOrEqual(PART);
      expect(ratio(t.danger!, t.surface!), `${theme} error edge`).toBeGreaterThanOrEqual(PART);
    }
    expect(Object.keys(ACCEPTED).every((k) => k.endsWith(" line-strong/surface"))).toBe(true);
  });

  it("every colour token a component names exists in both themes", () => {
    const used = new Set([...componentsCss.matchAll(/var\(--([\w-]+)\)/g)].map((m) => m[1]!));
    // --icon is set per icon class in components.css itself.
    const scales = new Set([...tokensCss.matchAll(/^\s*--([\w-]+):/gm)].map((m) => m[1]!).concat("icon"));
    for (const name of used) expect(scales.has(name), `--${name}`).toBe(true);
  });

  it("is the only source of colours and lengths: components.css and kit.js name tokens, never values", () => {
    // Icons are masks (their stroke colour is never drawn); a media query cannot read a token.
    const css = componentsCss.slice(0, componentsCss.indexOf("/* Icons (the design")).replace(/\/\*[\s\S]*?\*\//g, "").replace(/^@media[^{]*\{/gm, "");
    const kitJs = readFileSync(join(next, "kit.js"), "utf8").replace(/^\s*(\/\/|\*).*$/gm, "");
    for (const [name, text] of [["components.css", css], ["kit.js", kitJs]] as const) {
      expect([name, text.match(/#[0-9a-f]{3,8}\b|\b(rgba?|hsla?)\(/gi) ?? []]).toEqual([name, []]);
      // Lengths: only 0 and the 1 px hairline.
      expect([name, (text.match(/(?<![\w-])-?\d*\.?\d+(px|em|rem)\b/g) ?? []).filter((v) => !/^-?1px$/.test(v))]).toEqual([name, []]);
    }
    // Opacity of a state comes from the tokens too.
    expect(css.match(/opacity:\s*(?![01];)[.\d]+/g) ?? []).toEqual([]);
    // Theme-specific rules live in tokens.css only.
    expect(componentsCss).not.toMatch(/data-theme|prefers-color-scheme/);
  });

  it("turns every move off under reduced motion", () => {
    const reduce = block(tokensCss, /@media \(prefers-reduced-motion: reduce\) \{\s*:root\s*\{/);
    expect(reduce).toEqual({ "dur-1": "0ms", "dur-2": "0ms" });
    // Every transition and animation outside a no-preference block runs on those durations.
    const outside = componentsCss.replace(/@media \(prefers-reduced-motion: no-preference\) \{[^@]*?\}\s*\}/g, "");
    for (const m of outside.matchAll(/^\s*(transition|animation):([^;]+);/gm)) expect(m[2], m[0]).toMatch(/var\(--dur-[12]\)/);
  });
});
