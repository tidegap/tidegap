<img src="https://www.tidegap.com/icon-192.png" alt="Tidegap" width="48" height="48">

# @tidegap/core

> Renamed from `@ebb-ai/core` in 0.18.0. See [Renamed from Ebb AI](https://github.com/tidegap/tidegap#renamed-from-ebb-ai).

Workload scheduling for the agentic-AI economy — the core TypeScript library.

`@tidegap/core` lets your code defer non-urgent LLM tasks to cheap, off-peak
grid windows. Anthropic and OpenAI Batch APIs already give a flat **50%
discount (projected, provider list price)** for 24h-tolerant work;
`@tidegap/core` makes the choice automatic,
picks the cheapest window inside your deadline, and writes an auditable
receipt (cost + carbon + provider + duration) for every dispatch.

It ships:

- `defer(fn, { deadline, region, carbonBudgetG })` — wrap any async task.
- `Scheduler` — opt-in SQLite-backed durable queue (`new Scheduler({ dbPath })`).
- Provider adapters for Anthropic + OpenAI, with sync and Batch API paths.
- Grid carbon-intensity feeds:
  - `mockGridFeed()` — deterministic synthetic curve.
  - `electricityMapsFeed(apiKey)` — Electricity Maps free-tier API.
  - `ukCarbonIntensityFeed()` — UK National Grid ESO (free, no key, GB only).
  - `multiSourceGridFeed({ feeds, fallback })` — per-zone routing.
- `recommendWindow({ region, deadline })` — planning-only API; returns the
  cleanest window without queueing.

## Install

```bash
npm install @tidegap/core
# optional adapters; install only what you use
npm install @anthropic-ai/sdk openai
```

## Quick start

```ts
import { defer } from "@tidegap/core";

const summary = await defer(
  async () => callAnthropic("Summarize today's CHANGELOG"),
  { deadline: new Date(Date.now() + 12 * 3600 * 1000).toISOString(), region: "US-CAL-CISO" },
);
```

### When the process ends first

A task queued with `defer` or `enqueue` (and MCP `schedule_task` with
`dispatch=false`) keeps its function in memory, so it runs only in the
process that queued it. Its ledger row records that process (`owner` in
the `created` event). When the process ends before the task finishes, the
next locked tick (`tidegap tick`, the tick daemon) fails the task as
interrupted, with the usual failure notice. To run it, queue it again.

A tick fails such a task only on proof that its process is gone. It keeps:

- a task queued by an earlier version (no owner record): cancel it;
- a task whose process still runs, also one that no longer runs its scheduler;
- every task while no locked tick runs (a library used without `tidegap tick`);
- on Linux, a task whose process id was taken by another long-lived process,
  until that process ends (Linux `ps` start times move with the wall clock,
  so a later start time proves nothing there);
- a task queued by a Python process that could not read its own start time.

The tick reads `ps` at most once per distinct owner process. Once its `ps`
reads took 10 s, the other owners count as unknown until the next tick, so a
slow `ps` cannot hold the tick.

A ledger shared between machines or containers is not supported: a process
id means nothing on another machine, so a tick there can fail a task whose
process still runs on the other side.

## Documentation

Full docs, MCP server, dashboard, and architecture in the
[monorepo README](https://github.com/tidegap/tidegap).

## License

Apache-2.0.
