# Concepts

> Shared domain vocabulary for this project — entities, named processes, and status concepts with project-specific meaning. Seeded with core domain vocabulary, then accretes as ce-compound captures and refreshes learnings; direct edits are fine. Glossary only, not a spec or catch-all.

Each entry links the docs page that covers it.

## Work

### Task
One run of one **Runner**, queued to run at the **Clean window** before its **Deadline**; the unit Tidegap schedules, retries and writes a **Receipt** for. ([docs](https://www.tidegap.com/docs#handoff-queue))
*Avoid:* request, call (for the whole lifecycle)

A task never starts its runner more than once per attempt, so several pieces of work are several tasks. Its status moves from queued or scheduled to running (or submitted, while a **Batch** run is out), then ends as completed, failed or cancelled. A task stopped part way, by a crash or a restart, ends as failed, never as a silent success.

### Runner
What a **Task** runs: a model provider's API, a Claude Code run in a folder, or a shell command the user queued. ([docs](https://www.tidegap.com/docs#handoff-queue))
*Avoid:* provider (except for the model APIs), engine

Agents may queue model and Claude Code work. A shell command is queued only by the user, through the CLI or the page, never by an agent through the MCP tools or the plugin's commands.

### Job
A recurring **Task** template with a **Cadence**, which plans one run at a time at the cleanest hour of each period. ([docs](https://www.tidegap.com/docs#jobs-what))
*Avoid:* cron job, schedule

Each run is an ordinary Task with its own Receipt. A job is a prompt job or a command job; only the user creates command jobs. Jobs run only on the Node daemon. A job can be paused, can end after a date or a count of runs, and pauses itself after a run of failures.

### Cadence
How often a **Job** runs (daily, weekly, every N hours, and similar), with an optional **Window** of hours inside each period. ([docs](https://www.tidegap.com/docs#jobs-cadence))

### Window
The hours of the day a **Job** run may start in, such as a night window; the run floats to the cleanest hour inside it. ([docs](https://www.tidegap.com/docs#jobs-cadence))
*Avoid:* slot (for the hours)

### Series
The older kind of repeating **Task** that follows a **Quota reset**; it is not a **Job** and does not float. ([docs](https://www.tidegap.com/docs#jobs-agents))

### Reply
A follow-up to a completed **Task**'s result, queued as a new Task that carries the earlier turns as history. ([docs](https://www.tidegap.com/docs#commands))

## Time

### Deadline
The latest time a **Task** must finish by; the scheduler picks its run time between the **Earliest start** and the deadline. ([docs](https://www.tidegap.com/docs#handoff-queue))

### Earliest start
The time before which a **Task** may not start. It is a bound, not a run time: the task still runs at the **Clean window** after it. ([docs](https://www.tidegap.com/docs#handoff-queue))
*Avoid:* start time, run time

### Clean window
The hour the scheduler picks for a **Task**: the lowest forecast grid carbon intensity of its **Region** between its **Earliest start** and its **Deadline**. ([docs](https://www.tidegap.com/docs#example))
*Avoid:* best hour, green slot

A **Carbon budget** can rule out every hour; the task is then refused or fails, and never runs over the budget on its own.

### Quota reset
The time a Claude usage limit resets, which a **Task** can use as its **Deadline** or **Earliest start**. ([docs](https://www.tidegap.com/docs#tools-jobs))

### Expedite
Run a **Task** now, outside its **Clean window**; the task's history records an `expedited` event. The page calls it **Run now** on a task. ([docs](https://www.tidegap.com/docs#commands))

Postpone (`later`) is its opposite: it only moves a task later, never earlier. From the CLI and the Claude Code plugin, an expedite marks the task due, and the next **Tick** runs it.

### Retry
Run a failed **Task** again. A failed run is tried again by the task's retry policy unless the failure was permanent; a manual retry starts a new count. ([docs](https://www.tidegap.com/docs#retries))

## Grid and carbon

### Region
The electricity grid zone whose forecast decides a **Task**'s **Clean window**; each computer has a default region. ([docs](https://www.tidegap.com/docs#region))
*Avoid:* zone (in prose), location

### Carbon budget
An optional cap in grams CO2-equivalent on a **Task**; the scheduler only picks hours that keep the task under it. ([docs](https://www.tidegap.com/docs#example))

### Batch
A provider's Batch API, used for a model **Task** whose **Deadline** is long enough; it costs less, and the run is out (submitted) until the provider answers. ([docs](https://www.tidegap.com/docs#caveats))

## Records

### Ledger
The local SQLite database that holds every **Task**, **Job**, event and **Receipt** on one computer. ([docs](https://www.tidegap.com/docs#handoff-ledger))
*Avoid:* queue file, database (in prose)

Tidegap itself writes it: the CLI and its tick, the MCP tools, the page and the Python package. Any other reader opens it read-only.

### Receipt
The signed record of one **Task** run: the hour, the **Region**, the grid intensity, the energy and the carbon it was billed. ([docs](https://www.tidegap.com/docs#signing))
*Avoid:* report, certificate

A receipt is signed with the computer's own key, and verification reports it as valid, tampered, unsigned (from before signing) or signed by another key. A run that used several models bills each with its own coefficients and lists them in the receipt.

## Daemons and surfaces

### Tick
One pass of the scheduler that sends due **Tasks** to their **Runner** and polls the **Batch** runs that are out. The installed daemon ticks on a timer. ([docs](https://www.tidegap.com/docs#tick))
*Avoid:* cron run, worker

A tick started by the installed unit counts as the daemon's; a tick typed by hand proves nothing about the unit.

### Channel
A place Tidegap sends **Notices** to outside a session: a system notification, Telegram, email, Slack, Discord, ntfy, Pushover, a webhook, a Shortcut or a command. ([docs](https://www.tidegap.com/docs#notify-events))

A channel gets the final outcome of a Task or a Job run, never a failure whose retry is still planned. Quiet hours hold messages, and a daily summary can fold them.

### Notice
The message that a **Task** finished, sent to the session that queued it or to a **Channel**. ([docs](https://www.tidegap.com/docs#handoff-notices))

### Wake
Starting an idle Claude Code session again when its **Task** or bound **Job** run finishes, so the **Notice** arrives without a new prompt. ([docs](https://www.tidegap.com/docs#handoff-wake))

## Agent handoff

### Handoff
A Claude Code session queuing a **Task** and getting its outcome back in the same session, with no person relaying it. ([docs](https://www.tidegap.com/docs#handoff-queue))

### Delivery only mode
The four hooks that bring a **Notice** and a **Wake** back to a Claude Code session, without the rest of the plugin: `tidegap delivery on` adds them to the user's Claude Code settings. ([docs](https://www.tidegap.com/docs#handoff-delivery))
*Avoid:* delivery plugin, hooks mode

### CLI mode
How the Claude Code plugin works: each `/tidegap` command runs the `tidegap` CLI once, and no MCP server stays running. ([docs](https://www.tidegap.com/docs#commands))

### MCP opt-in
The MCP server added to Claude Code by hand, as one `node` process without `npx`, for the MCP tools beside the plugin's commands. ([docs](https://www.tidegap.com/docs#claude-code))

### Tool profile
The set of tools a Claude Code **Task** may use: `read` (Read, Grep and Glob in its folder), `web` (web search and fetch) or `none`. ([docs](https://www.tidegap.com/docs#handoff-profiles))
*Avoid:* permissions (for the profile)

### Result file
A new file a **Task** writes its result to, inside an allowed folder and never over an existing file. ([docs](https://www.tidegap.com/docs#handoff-results))
*Avoid:* output file

## Flagged ambiguities

- "Provider" had been used for both the model API and any **Runner**; a runner is what a Task runs, and a provider is one kind of runner.
- "Repeat" covers two things: a **Job** (floats, has a **Cadence**) and a **Series** (follows a **Quota reset**). They are distinct.
- "Run now" on a **Job** adds one extra run beside the planned one; "Run now" on a single **Task** is **Expedite** and moves that task to now.
