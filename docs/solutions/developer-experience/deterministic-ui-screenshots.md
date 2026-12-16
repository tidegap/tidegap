---
title: "Byte-identical page screenshots across runs: one clock for every process, a fresh server and home per picture, fixed rendering, and a state that cannot be built fails"
date: 2026-12-06
last_updated: 2026-12-15
category: developer-experience
module: scripts/ui-states (shot.mjs, clock.mjs, scenarios.mjs, states/), scripts/ui-seed.mjs, apps/macos (MenuModel.swift, MenuSnapshotTests.swift)
problem_type: developer_experience
component: testing_framework
severity: medium
applies_when:
  - "Adding or changing a state in the `pnpm ui:shot` registry"
  - "Building a screenshot tool whose pictures are compared with a mockup or with an earlier run"
  - "A picture shows dates, relative times or data seeded through the CLI"
  - "Comparing a render with its mockup side by side, or rendering a native window offscreen"
tags: [screenshots, playwright, determinism, fake-clock, node-options, fonts, animation, reduced-motion, software-raster, isolated-home, ui-shot, redesign, side-pictures, seeds, offscreen-render, appkit]
---

# Deterministic page screenshots

## Context

The interface redesign renders each mockup state of the new page with `pnpm ui:shot` and puts the render beside its mockup window. Every later screen PR uses those pictures as its proof, so a picture must change only when the page changes. The first version of the tool (#357) gave different files on two runs of the same ids, and in one case drew another state than the one asked for. The review fixed both; two runs now give 74 of 74 byte-identical files.

## What had to be fixed

- **One clock for every process, not only the browser.** Dates and relative times ("in 2 h", "Today") come from the server and from the CLI calls that seed the scenario, not only from the page. `scripts/ui-states/clock.mjs` sets one instant (Sat 5 Dec 2026 11:40, `Europe/Paris`). Each child (`tidegap` seed calls, the page server) gets it through `NODE_OPTIONS=--import=<clock.mjs>` and `TIDEGAP_SHOT_NOW`; the harness swaps its own `Date` only while it seeds; the page's clock is fixed in the browser context, with the time zone and locale. The clock starts at that instant and runs from there; timers are untouched, so waits still work.
- **A fresh server and home per picture.** With one server for a run, the steps of one picture (a click, an opened dialog, a write) can leak into the next. The home is put back as the scenario left it, and a new page server starts on it for each picture, on a fixed port.
- **Fixed rendering.** Chromium runs with software raster and fixed colour and text settings (`--disable-gpu`, `--force-color-profile=srgb`, `--disable-lcd-text`, `--font-render-hinting=none`). Each capture waits for `document.fonts.ready`, uses `reducedMotion: "reduce"`, `animations: "disabled"` and a hidden caret, and waits two animation frames after a layout change.
- **Fixed home path and port.** The page shows file paths (data and log files), so the isolated home has one fixed path rather than a new temp folder per run.

## A state that cannot be built fails

The first version drew a picture even when the state was not reached: a stub no request used, a route id the scenario did not hold, a page error. The result was a picture of another state under the asked-for name, which a reviewer compares with the mockup and accepts or rejects for the wrong reason. Now each of these fails the id, as does a ready id with nothing to open and a server older than 50 s at capture. A picture exists only for the state it names.

## Side pictures: what they caught, and what they cannot show

Each later screen PR put the mockup on the left and the render on the right, light and dark, and the reviewer compared the pair. These pairs caught defects that no unit test held:

- **A seed in a shape no producer writes (#374).** The day scenario seeded a failure as `provider error: 429 …`. No runner writes that shape, so the task pane fell back to the raw line, and the picture showed a raw provider error where the mockup has the cause in one sentence. The seeds now write the failures in the runners' real shapes. A seed is test data: it has to come from the producer's shapes, or the picture tests a state that cannot happen.
- **A picture state that is not the named state (#387).** The first popup picture had opened the Later menu and scrolled the list, so it was compared with the mockup of the popup's top. The state now throws when the list is scrolled, and the `menu` variant fails when the menu is cut by the popup's edge (`scripts/ui-states/states/extension.mjs`). This is the "a state that cannot be built fails" rule above, applied to scroll and clipping.
- **Native colours and widths (#389).** The Mac menu drew a disabled item's text in the brighter secondary colour instead of the system's disabled colour, and long titles made the menu wider than the mockup. Both showed only in the pair. The menu now draws disabled text in `.disabledControlTextColor` (`StatusItemController.swift`) and cuts a long title into at most two rows at the mockup's width (`titleRows` in `MenuModel.swift`, held by `MenuSourceTests`); `MenuSnapshotTests` renders the same way.

An offscreen render of a native window differs from the real window in ways that are not defects (#390). The PR lists them so a reviewer does not chase them: switches grey and default buttons not blue (an offscreen window is never key), the light window white (the macOS 26 window colour), alert sheets without the window behind them. A state whose look depends on these (focus, the key window, a sheet over content) needs a check in the running app, not a side picture.

## Rules

- Every process that renders or seeds data in a picture reads the same fixed clock; a fixed browser clock alone is not enough.
- Each picture starts from the scenario's state on a fresh server; nothing carries over from the previous picture.
- Prove determinism by running the same ids twice and comparing the files byte for byte, not by eye.
- A screenshot tool fails a state it cannot build. It never writes a picture of something else under that state's name.
- Seeds write the shapes the real producer writes.
- The tool fingerprints the real home and the service labels before and after a run and fails on a change; an `--out` inside the repo is refused.

## Related

- `qa-step-typed-before-the-form-had-focus.md`
- `../logic-errors/time-of-day-bugs-and-fake-time-sweeps.md`
- `../workflow-issues/dispatched-agents-and-the-real-home.md`
