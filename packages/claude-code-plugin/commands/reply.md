---
description: Send a follow-up to a completed Tidegap task's result, as a new queued task with the earlier turns as history. For a failed task, /tidegap:retry runs it again instead.
---

Continue a finished Tidegap task's conversation. The follow-up is queued as
a new task: it carries the earlier turns as history, uses the same provider
and model, and runs at its own clean window before its deadline (one hour
from now unless the user names one). Only valid when the task's current
status is `completed` and it ran a model or Claude Code: a command run has
no conversation to continue. The text is at most 32000 characters.

Do not use it for:
- A failed task: `/tidegap:retry` runs it again.
- An unrelated new task: `/tidegap:defer` queues it.

## Arguments

`$ARGUMENTS`

Expected: a `task_id`, then the follow-up text, and optionally
`--by <when>`. If the task id is missing, call `check_queue_status` with no
arguments, pick out the completed tasks that are not command runs, then
ask which one to continue. If the text is missing, ask for it.

## What to do

1. Convert `--by <when>` to an ISO-8601 deadline with an offset, when given.
2. Call the `tidegap` MCP server's **`reply_task`** tool with `task_id`,
   `text` and, when given, `deadline`.
3. Show the new `task_id`, its `parent_task_id`, `status` and
   `scheduled_for`. On an error (the task is not completed, or is unknown),
   show the error string verbatim.

## Examples

```
/tidegap:reply 7f3a2b9e Now cut it to 3 bullets
/tidegap:reply 7f3a2b9e Add a table of the dates --by tonight
```
