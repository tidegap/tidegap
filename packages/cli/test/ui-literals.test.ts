/**
 * KTD2's literal rule over every module of the new page (ui/*.js): the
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

const nextDir = resolve(dirname(fileURLToPath(import.meta.url)), "..", "ui");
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
  if (/^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/.test(text)) return true; // a field path of the API (cadence.days)
  if (/^[a-z]+\/[\w.+-]+$/.test(text)) return true; // a media type
  if (/^[a-z]+(?:[A-Z][a-z0-9]*)+$/.test(text)) return true; // camelCase keys
  if (/^\{\w+\}$/.test(text)) return true; // a placeholder alone
  if (/^Bearer $/.test(text)) return true;
  if (text === "http://www.w3.org/2000/svg") return true; // the SVG namespace name (timeline.js)
  if (/^\p{L}$/u.test(text)) return true; // one letter: a key
  if (/\$\d/.test(text) && /^[\w$/=&?]+$/.test(text)) return true; // a route template of the old-route table (shell.js)
  if (text === "_blank") return true; // the link target that opens a new tab (Settings' Docs link)
  return KEYS.has(text) || HTTP.has(text);
}

/** Attributes whose value a screen reader or the eye reads as text. */
const TEXT_ATTRS = new Set(["aria-label", "aria-description", "aria-roledescription", "aria-valuetext", "title", "placeholder", "alt"]);
/** DOM methods that put a string argument on the page as text. */
const TEXT_CALLS = new Set(["createTextNode", "append", "prepend", "replaceChildren", "before", "after", "replaceWith"]);
/** Properties whose assigned string the page shows. */
const TEXT_PROPS = new Set(["textContent", "innerText", "nodeValue", "data", "title", "placeholder", "ariaLabel", "ariaDescription"]);
/** Keys of the kit's option objects that the kit draws as text (button label, banner title, toast text…). */
const TEXT_KEYS = new Set(["label", "title", "text", "body", "detail", "reason", "line", "hint", "copied", "heading", "note", "placeholder", "sub", "show", "error", "lead", "keep", "go"]);

/** The string literals in `node`, looking through arrays, conditionals and `||`/`??` (what a sink receives as it is written). */
function stringsIn(node: ts.Node): ts.Node[] {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateExpression(node)) return [node];
  if (ts.isParenthesizedExpression(node) || ts.isSpreadElement(node)) return stringsIn(node.expression);
  if (ts.isArrayLiteralExpression(node)) return node.elements.flatMap(stringsIn);
  if (ts.isConditionalExpression(node)) return [...stringsIn(node.whenTrue), ...stringsIn(node.whenFalse)];
  if (ts.isBinaryExpression(node) && ([ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.PlusToken] as ts.SyntaxKind[]).includes(node.operatorToken.kind)) return [...stringsIn(node.left), ...stringsIn(node.right)];
  return [];
}

function textOf(node: ts.Node): string {
  if (ts.isTemplateExpression(node)) return [node.head.text, ...node.templateSpans.map((s) => s.literal.text)].join("");
  return (node as ts.StringLiteral).text;
}

const propName = (n: ts.PropertyName | ts.MemberName): string | null => (ts.isIdentifier(n) || ts.isStringLiteral(n) || ts.isPrivateIdentifier(n) ? n.text : null);

/**
 * Every string literal of a module that reaches a text sink of the page as
 * written: a child of `h(tag, attrs, ...children)`, a text attribute of
 * `h`'s attrs or of setAttribute, a DOM call that inserts a string, an
 * assignment to a text property, or a drawn key of a kit option object.
 * Whatever its shape, such a literal may hold no letter: the words that
 * reach the page come from the server's answers or from boot-words.js.
 */
function sinkLiterals(file: string, text = readFileSync(join(nextDir, file), "utf8")): string[] {
  const src = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const hits: ts.Node[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (ts.isIdentifier(callee) && callee.text === "h") {
        node.arguments.slice(2).forEach((a) => hits.push(...stringsIn(a)));
        const attrs = node.arguments[1];
        if (attrs && ts.isObjectLiteralExpression(attrs)) {
          for (const p of attrs.properties) if (ts.isPropertyAssignment(p) && TEXT_ATTRS.has(propName(p.name) ?? "")) hits.push(...stringsIn(p.initializer));
        }
      } else if (ts.isPropertyAccessExpression(callee)) {
        const name = callee.name.text;
        if (TEXT_CALLS.has(name)) node.arguments.forEach((a) => hits.push(...stringsIn(a)));
        if (name === "setAttribute" && node.arguments[0] && ts.isStringLiteral(node.arguments[0]) && TEXT_ATTRS.has(node.arguments[0].text) && node.arguments[1]) hits.push(...stringsIn(node.arguments[1]));
      }
    } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isPropertyAccessExpression(node.left) && TEXT_PROPS.has(node.left.name.text)) {
      hits.push(...stringsIn(node.right));
    } else if (ts.isPropertyAssignment(node) && TEXT_KEYS.has(propName(node.name) ?? "") && ts.isCallExpression(node.parent.parent)) {
      // An option object handed to a call (a kit part, a toast): its drawn keys are text.
      hits.push(...stringsIn(node.initializer));
    }
    ts.forEachChild(node, visit);
  };
  visit(src);
  return hits.map(textOf).filter((t) => /\p{L}/u.test(t));
}

describe("the literal rule at the sinks", () => {
  it("finds a word at every kind of text sink, whatever its shape", () => {
    const probe = [
      'h("p", {}, "retry");',
      'h("p", {}, ["ok", x]);',
      'h("i", { "aria-label": "close" });',
      'el.setAttribute("title", "more");',
      'el.textContent = "done";',
      'host.append(a ? "yes" : b);',
      'button({ label: "send" });',
      'toast.show({ text: `saved ${n}` });',
    ].join("\n");
    expect(sinkLiterals("probe.js", probe)).toEqual(["retry", "ok", "close", "more", "done", "yes", "send", "saved "]);
    expect(sinkLiterals("probe.js", 'h("p", { class: "sr" }, " ", "·", label); el.setAttribute("aria-hidden", "true"); kbd("?");')).toEqual([]);
  });

  it("no module but boot-words.js puts a literal word on the page", () => {
    const found: string[] = [];
    for (const f of modules.filter((x) => x !== "boot-words.js")) for (const t of sinkLiterals(f)) found.push(`${f}: ${JSON.stringify(t)}`);
    expect(found).toEqual([]);
  });
});

describe("the literal rule", () => {
  it("knows words from tokens", () => {
    for (const ok of ["row", "cadence.days", "aria-current", "new_results", "skipToTasks", "/api/view/", "#/agenda", ".sbf .stat", "j", "R", "Escape", "Mod+z", "POST", "{n}", "·", "–", "agenda/task/$1", "$1runner="]) expect([ok, allowed(ok)]).toEqual([ok, true]);
    for (const word of ["Close", "Retry now", "not built", "Tasks run", "Loading…", "Copied.", "failed: {reason}", "Retry $1"]) expect([word, allowed(word)]).toEqual([word, false]);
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
