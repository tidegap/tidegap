/**
 * KTD2's literal rule over every module of the new page (ui/next/*.js): the
 * page holds no words of its own. A string literal with a letter in it is
 * allowed only as a token: a path or a selector, a lower-case or camelCase
 * identifier (class, tag, attribute, event, field, role, word-list key), a
 * key the keyboard sends or the shortcuts dialog shows, or an HTTP token.
 * The only words live in boot-words.js (what the page shows before any
 * server answer). The page also never sorts or formats a date or a number
 * for the eye: the server does.
 */

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";
import { describe, expect, it } from "vitest";

const nextDir = resolve(dirname(fileURLToPath(import.meta.url)), "..", "ui", "next");
const modules = readdirSync(nextDir).filter((f) => f.endsWith(".js"));
/**
 * Exempt, with the reason: qr.js is the QR encoder copied unchanged from the
 * old page; its literals are the encoder's exception texts and its
 * alphanumeric alphabet, which no screen draws.
 */
const EXEMPT = new Set(["boot-words.js", "qr.js"]);

/** Keys and key labels: what KeyboardEvent.key holds and what the shortcuts dialog draws. */
const KEYS = new Set(["Mod+", "Enter", "Escape", "Tab", "Home", "End", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Mod+Enter", "Mod+z", "⌘Z", "C", "R"]);
/** HTTP tokens. */
const HTTP = new Set(["POST", "GET", "Bearer"]);

/** The string parts of a module: plain strings and the fixed parts of templates. */
function literals(file: string): string[] {
  const src = ts.createSourceFile(file, readFileSync(join(nextDir, file), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const out: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) out.push(node.text);
    else if (ts.isTemplateExpression(node)) out.push(node.head.text, ...node.templateSpans.map((s) => s.literal.text));
    ts.forEachChild(node, visit);
  };
  visit(src);
  return out;
}

/** A token, not words. */
export function allowed(text: string): boolean {
  if (!/\p{L}/u.test(text)) return true;
  if (/^[#/?.[]/.test(text)) return true; // paths, fragments, queries, selectors
  if (/^[a-z][a-z0-9]*(?:[-_:+][a-z0-9]+)*-?$/.test(text)) return true; // kebab, snake, tag, attribute, event, a class prefix
  if (/^[a-z]+\/[\w.+-]+$/.test(text)) return true; // a media type
  if (/^[a-z]+(?:[A-Z][a-z0-9]*)+$/.test(text)) return true; // camelCase keys
  if (/^\{\w+\}$/.test(text)) return true; // a placeholder alone
  if (/^Bearer $/.test(text)) return true;
  if (/^\p{L}$/u.test(text)) return true; // one letter: a key
  return KEYS.has(text) || HTTP.has(text);
}

describe("the literal rule", () => {
  it("knows words from tokens", () => {
    for (const ok of ["row", "aria-current", "new_results", "skipToTasks", "/api/view/", "#/agenda", ".sbf .stat", "j", "R", "Escape", "Mod+z", "POST", "{n}", "·", "–"]) expect([ok, allowed(ok)]).toEqual([ok, true]);
    for (const word of ["Close", "Retry now", "not built", "Tasks run", "Loading…", "Copied.", "failed: {reason}"]) expect([word, allowed(word)]).toEqual([word, false]);
  });

  it("no module but boot-words.js holds a word (qr.js exempt, see above)", () => {
    const found: string[] = [];
    for (const f of modules.filter((x) => !EXEMPT.has(x))) {
      for (const text of literals(f)) if (!allowed(text)) found.push(`${f}: ${JSON.stringify(text)}`);
    }
    expect(found).toEqual([]);
  });

  it("no module sorts, or formats a time or a number for the eye", () => {
    const found: string[] = [];
    for (const f of modules) {
      const src = readFileSync(join(nextDir, f), "utf8").replace(/^\s*(\/\/|\*).*$/gm, "");
      for (const m of src.matchAll(/\.sort\(|\.toLocale\w*\(|\.toFixed\(|new Intl\.(?!DateTimeFormat\(\)\.resolvedOptions)|\.get(?:Hours|Minutes|Day|Date|Month)\(/g)) found.push(`${f}: ${m[0]}`);
    }
    expect(found).toEqual([]);
  });
});
