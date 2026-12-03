// The receipts drift rule of docs-drift.mjs, as a pure function: K27 (the {#receipt-models}
// section of the receipts page states the fields, the typical count, the order and the
// rounding of a several-model receipt as the core bills them). It takes the section text and
// code values and returns the list of problems; docs-drift.mjs reads the page and the built
// modules. Tests: docs-drift-receipts.test.mjs (node --test).

import { listProblems } from "./docs-drift-plugin.mjs";

/**
 * K27. `billModelUsage` is the core's several-model bill; `typicalTokens` is
 * `{ input, output }` from the data tables. Checks, in the section's bullets:
 * - the one that starts "Each entry has" names the keys of a full entry, in the bill's order;
 * - the one that says "typical count" names that count as "N tokens", and input and output agree;
 * - the one that says "most first" holds: the bill lists the most output tokens first, and its
 *   `model` is the first entry's;
 * - the one that says "rounded to 0.01 g" holds: an entry's grams have at most two decimals.
 */
export function receiptModelsProblems({ section, where, billModelUsage, typicalTokens }) {
  if (section === undefined) return [`${where}: no {#receipt-models} section`];
  if (typeof billModelUsage !== "function") return ["the core exports no billModelUsage"];
  const bad = [];
  const bullets = section.split("\n").filter((l) => l.startsWith("- "));
  const bullet = (label, match) => {
    const hits = bullets.filter(match);
    if (hits.length !== 1) bad.push(`${where}: ${hits.length} bullets ${label}, want 1`);
    return hits.length === 1 ? hits[0] : undefined;
  };
  const bill = billModelUsage(400, [
    { model: "gpt-4o-mini", inputTokens: 1234, outputTokens: 50 },
    { model: "claude-sonnet-4", inputTokens: 777, outputTokens: 4321 },
  ]);
  const fields = bullet('start with "Each entry has"', (l) => l.startsWith("- Each entry has"));
  if (fields && bill) {
    const got = [...fields.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
    bad.push(...listProblems(`${where} entry fields`, got, Object.keys(bill.models[0]), "a billModelUsage entry", { ordered: true }));
  }
  const typical = bullet('say "typical count"', (l) => l.includes("typical count"));
  if (typical) {
    const n = /typical count, (\d+) tokens/.exec(typical)?.[1];
    if (n === undefined) bad.push(`${where}: the typical-count bullet names no "N tokens"`);
    else if (typicalTokens.input !== typicalTokens.output) bad.push(`typical input (${typicalTokens.input}) and output (${typicalTokens.output}) counts differ; the page names one`);
    else if (Number(n) !== typicalTokens.input) bad.push(`${where}: typical count ${n}, the data tables say ${typicalTokens.input}`);
  }
  if (!bill) {
    bad.push("billModelUsage bills two models as none");
    return bad;
  }
  if (bullet('say "most first"', (l) => l.includes("most first"))) {
    const outs = bill.models.map((m) => m.outputTokens ?? 0);
    if (outs.some((o, i) => i > 0 && o > outs[i - 1]) || bill.model !== bill.models[0].model) {
      bad.push(`${where} says the most output tokens come first and the receipt's model is the first entry; the bill lists ${bill.models.map((m) => m.model).join(", ")} with model ${bill.model}`);
    }
  }
  if (bullet('say "rounded to 0.01 g"', (l) => l.includes("rounded to 0.01 g"))) {
    const loose = bill.models.filter((m) => typeof m.carbonGCo2 !== "number" || Math.abs(m.carbonGCo2 * 100 - Math.round(m.carbonGCo2 * 100)) > 1e-9);
    if (loose.length > 0) bad.push(`${where} says each entry's grams are rounded to 0.01 g; the bill gives ${loose.map((m) => m.carbonGCo2).join(", ")}`);
  }
  return bad;
}
