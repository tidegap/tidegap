// The lists beside an open pane at the QA widths (scripts/qa/ui-next/):
// which form each width expects, and one check of both forms that runs in
// the page. One line only where a full row cannot fit (rows.css: a list
// column under 560 px; the Jobs table under 640 px).

/** The row form each width expects with a pane open: the rail's 380 px list (900) and 412 px (1,100) are one line; 592 px (1,280, mockup `journal`) and wider are full. */
export const ROW_FORMS = { 900: "one", 1100: "one", 1280: "full", 1440: "full", 1920: "full" };

/** The Jobs table needs 640 px for its full row: one line up to 1,280. */
export const JOB_ROW_FORMS = { 900: "one", 1100: "one", 1280: "one", 1440: "full", 1920: "full" };

/**
 * Runs in the page (sent as source: it uses nothing from here): what is
 * wrong with the rows matching `selector` in `form`. One line: a row is one
 * row high. Full: a row shows its second line and its end (the band and the
 * grams, or its acts), its acts in two lines at most, its words at the right
 * not cut, no part of its end over another. Both: the title box keeps 96 px, the title is not cut
 * under 96 px, the time fits its column, the time and the end stay off the
 * title, no sideways scroll.
 */
export function rowProblems({ selector, form, skipSelected = false }) {
  const out = [];
  const shown = (el) => Boolean(el) && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden";
  const meet = (a, b) => a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5;
  const line = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--row-h")) + 1;
  let rows = 0;
  for (const row of document.querySelectorAll(selector)) {
    if (!shown(row)) continue;
    rows++;
    const name = row.getAttribute("data-id") ?? row.textContent.slice(0, 30);
    const r = row.getBoundingClientRect();
    const end = row.children[3] && !row.children[3].classList.contains("hc") && row.children[3].textContent ? row.children[3] : null;
    if (form === "one") {
      if (r.height > line && !(skipSelected && row.classList.contains("sel"))) out.push(`${name}: ${Math.round(r.height)} px high, one line expected`);
    } else {
      const pv = row.querySelector(".pv");
      if (pv && pv.textContent && !shown(pv)) out.push(`${name}: the second line hidden, a full row expected`);
      if (end && !shown(end)) out.push(`${name}: the row's end hidden, a full row expected`);
      // Acts stand in two lines at most: the buttons, then one line of a grey act's reason (mockup `agenda`).
      const ac = row.querySelector(".ac");
      if (shown(ac)) {
        const boxes = [...ac.querySelectorAll("button, .why")].filter(shown).map((el) => el.getBoundingClientRect()).sort((a, b) => a.top - b.top);
        let lines = 0;
        let bottom = -Infinity;
        for (const b of boxes) {
          if (b.top >= bottom - 1) lines++;
          bottom = Math.max(bottom, b.bottom);
        }
        if (lines > 2) out.push(`${name}: the acts stand in ${lines} lines`);
      }
      // The words at the right wrap; they are not cut (inside a time, say).
      for (const w of row.querySelectorAll(".re > .rm > span:not(.mt)")) {
        if (shown(w) && (w.scrollWidth > w.clientWidth + 1 || w.scrollHeight > w.clientHeight + 1)) out.push(`${name}: the words at the right cut ("${w.textContent.slice(0, 40)}")`);
      }
      // No part of the end lies over another (a reason over a button, a button over the meta).
      const parts = end ? [...end.querySelectorAll("button, .why, .mt, .rm > span")].filter(shown) : [];
      for (let i = 0; i < parts.length; i++) {
        for (let j = i + 1; j < parts.length; j++) {
          if (!parts[i].contains(parts[j]) && meet(parts[i].getBoundingClientRect(), parts[j].getBoundingClientRect())) out.push(`${name}: "${parts[i].textContent.slice(0, 20)}" over "${parts[j].textContent.slice(0, 20)}"`);
        }
      }
    }
    const tt = row.querySelector(".tt");
    if (!tt) continue;
    const t = tt.getBoundingClientRect();
    const x = tt.querySelector(".x");
    if (t.width < 96) out.push(`${name}: title box ${Math.round(t.width)} px`);
    if (x && x.clientWidth < Math.min(96, x.scrollWidth)) out.push(`${name}: title cut to ${x.clientWidth} px`);
    if (shown(end) && meet(end.getBoundingClientRect(), t)) out.push(`${name}: the row's end over the title`);
    // A part of the end that spills out of its box (a reason line, a chip) may not lie over the title or its chips either.
    if (shown(end) && [...end.querySelectorAll("*")].some((el) => shown(el) && el.textContent && meet(el.getBoundingClientRect(), t))) out.push(`${name}: a part of the row's end over the title`);
    const tm = row.querySelector(":scope > .tm");
    if (!shown(tm) || !tm.textContent) continue;
    const m = tm.getBoundingClientRect();
    // A time wider than its column ("yesterday 21:15"): it wraps in a full row; one line cuts it, never past its column.
    if (tm.scrollWidth > tm.clientWidth + 1 && (form === "full" || getComputedStyle(tm).overflowX === "visible")) out.push(`${name}: the time "${tm.textContent}" does not fit its column`);
    if (meet(m, t)) out.push(`${name}: time over the title`);
    if ([...row.children].slice(3).some((el) => shown(el) && meet(m, el.getBoundingClientRect()))) out.push(`${name}: time over the row's end`);
  }
  if (rows === 0) out.push("no row shown");
  const content = document.querySelector("#content");
  if (content.scrollWidth > content.clientWidth + 1) out.push(`the list scrolls sideways (${content.scrollWidth} > ${content.clientWidth})`);
  return out;
}
