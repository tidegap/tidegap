// Tests of the receipts drift rule (K27) in docs-drift-receipts.mjs. Run: node --test.

import { test } from "node:test";
import assert from "node:assert/strict";
import { receiptModelsProblems } from "./docs-drift-receipts.mjs";

const SECTION = `A run can use several models.

- Each entry has \`model\`, \`inputTokens\`, \`outputTokens\`, \`carbonGCo2\`, \`energySource\` and \`energyResolution\`.
- A count that a model did not report is billed at the typical count, 500 tokens.
- The entries are in order of output tokens, most first. The receipt's \`model\` is the first entry.
- Each entry's \`carbonGCo2\` is rounded to 0.01 g and the total to 0.1 g.
`;

/** A stand-in bill: entries most output first, grams at two decimals, as the core bills them. */
const goodBill = () => ({
  model: "b",
  models: [
    { model: "b", inputTokens: 1, outputTokens: 9, carbonGCo2: 1.23, energySource: "estimated", energyResolution: "exact" },
    { model: "a", inputTokens: 1, outputTokens: 2, carbonGCo2: 0.5, energySource: "estimated", energyResolution: "exact" },
  ],
});
const check = (over = {}) =>
  receiptModelsProblems({ section: SECTION, where: "receipts", billModelUsage: goodBill, typicalTokens: { input: 500, output: 500 }, ...over });

test("K27 passes a section that states what the bill does", () => {
  assert.deepEqual(check(), []);
});

test("K27 fails a page whose entry fields differ from the bill's, or are in another order", () => {
  assert.deepEqual(check({ section: SECTION.replace(", `energySource`", "") }), ["receipts entry fields: in a billModelUsage entry but not on the page: energySource"]);
  assert.deepEqual(check({ section: SECTION.replace("`inputTokens`, `outputTokens`", "`outputTokens`, `inputTokens`") }), [
    "receipts entry fields: not in the order of a billModelUsage entry: model inputTokens outputTokens carbonGCo2 energySource energyResolution",
  ]);
});

test("K27 fails a typical count that differs from the data tables", () => {
  assert.deepEqual(check({ typicalTokens: { input: 400, output: 400 } }), ["receipts: typical count 500, the data tables say 400"]);
});

test("K27 fails a bill that does not list the most output first, or rounds an entry past 0.01 g", () => {
  const unsorted = () => ({ ...goodBill(), models: goodBill().models.reverse() });
  assert.equal(check({ billModelUsage: unsorted }).length, 1);
  const loose = () => ({ ...goodBill(), models: goodBill().models.map((m) => ({ ...m, carbonGCo2: 1.234 })) });
  assert.deepEqual(check({ billModelUsage: loose }), ["receipts says each entry's grams are rounded to 0.01 g; the bill gives 1.234, 1.234"]);
});

test("K27 fails a missing section or a missing bullet", () => {
  assert.deepEqual(check({ section: undefined }), ["receipts: no {#receipt-models} section"]);
  assert.deepEqual(check({ section: SECTION.replace(/^- Each entry has.*\n/m, "") }), ['receipts: 0 bullets start with "Each entry has", want 1']);
});
