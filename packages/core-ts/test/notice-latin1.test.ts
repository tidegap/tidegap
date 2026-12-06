/**
 * The notice normalizer writes its characters above U+00FF as `\u` escapes (so the CLI bundles stay Latin-1); it must
 * answer exactly as the 0.32.0 core did. The golden file holds that build's answers for list marks, pictographs,
 * status words with dashes, `…`, CJK sentence ends and Russian abbreviations.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { cutPreview, stripBidiControls, structureSummary } from "../src/channels/notice.js";

const golden = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "fixtures/notice-latin1.golden.json"), "utf8")) as {
  text: string;
  structureSummary: unknown;
  cutPreview: string[];
  stripBidiControls: string;
}[];

describe("notice normalizer, characters as \\u escapes", () => {
  it("the source of its regexes holds no character above U+00FF", () => {
    const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../src/channels/notice.ts"), "utf8");
    const code = src.split("\n").filter((l) => !/^\s*(\/\/|\/\*\*|\*)/.test(l) && /^(const [A-Z_]+ = \/|\s*String\.raw`)/.test(l));
    expect(code.length).toBeGreaterThan(5);
    expect(code.filter((l) => /[^\0-\xff]/.test(l))).toEqual([]);
  });

  for (const [i, g] of golden.entries()) {
    it(`answers as 0.32.0 for case ${i}: ${JSON.stringify(g.text.slice(0, 40))}`, () => {
      expect(structureSummary(g.text)).toEqual(g.structureSummary);
      expect([10, 40, 200].map((n) => cutPreview(g.text, n))).toEqual(g.cutPreview);
      expect(stripBidiControls(g.text)).toEqual(g.stripBidiControls);
    });
  }
});
