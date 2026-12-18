/**
 * Whether Tidegap's hooks (the plugin or the delivery mode) run in a Claude
 * Code session, and the words every surface uses when they do not. The
 * wake (Stop hook) and the notice with the next prompt (UserPromptSubmit
 * hook) come only from those hooks, so a session without them gets
 * neither, and the command that queued the task says so at once.
 *
 * The signal is the capture file that the SessionStart hook of either
 * carrier writes for the session's `claude` process
 * (`hooks/session-capture.sh`). It errs toward "off": no capture, or a
 * capture of another session, is "off"; a capture of this session while
 * the environment names another is "unsure" (the MCP server's environment
 * is fixed at its start), and so is a caller that cannot find the
 * session's `claude` process (the hook cannot find it either, so no
 * capture can exist). Hooks switched off in a running session leave the
 * capture in place until the next SessionStart, so that one case reads
 * "on"; the Stop and UserPromptSubmit hooks write nothing that could tell
 * it.
 */

import type { CapturedSession } from "./capture.js";

/** `on`: Tidegap's hooks ran for this session; `off`: they did not; `unsure`: the facts disagree. */
export type HookDelivery = "on" | "off" | "unsure";

/**
 * The delivery state of `sessionId`: `claudePid` is the session's `claude`
 * process (undefined when none was found), `captured` its capture file
 * (undefined when there is none), `envSessionId` the environment's
 * `CLAUDE_CODE_SESSION_ID`.
 */
export function hookDelivery(
  sessionId: string,
  claudePid: number | undefined,
  captured: CapturedSession | undefined,
  envSessionId: string | undefined,
): HookDelivery {
  if (claudePid === undefined) return "unsure";
  if (captured?.sessionId !== sessionId) return "off";
  return envSessionId === undefined || envSessionId === sessionId ? "on" : "unsure";
}

/** The two states in which the hooks deliver nothing, or may not. */
export type NoHooks = Exclude<HookDelivery, "on">;

function reason(delivery: NoHooks): string {
  return delivery === "off"
    ? "Tidegap's hooks left no record of this Claude Code session"
    : "Tidegap could not confirm that its hooks ran in this Claude Code session";
}

function notArmed(delivery: NoHooks): string {
  return delivery === "off" ? "not armed" : "not confirmed";
}

/** The lasting fix every line names: the hooks without the plugin, from the next session start or `/clear`. */
const DELIVERY_FIX = "for notices and wakes in later sessions, run tidegap delivery on";

/** The `wake:` line of a task queued with a wake in a session without the hooks. */
export function wakeNotArmedLine(delivery: NoHooks, taskId: string): string {
  return `wake: ${notArmed(delivery)} in this session (${reason(delivery)}); ${queueWaitHint(taskId)}; ${DELIVERY_FIX}`;
}

/** The line of a task bound to a session without the hooks: no notice comes with its next prompt. */
export function noticeOffLine(delivery: NoHooks, taskId: string): string {
  const none = delivery === "off" ? "none with the next prompt" : "may not come with the next prompt";
  return `notice: ${none} (${reason(delivery)}); ${queueWaitHint(taskId)}; ${DELIVERY_FIX}`;
}

/** The `wake:` line of a job bound to a session without the hooks (a job has no `queue wait`). */
export function jobWakeNotArmedLine(delivery: NoHooks): string {
  return `wake: ${notArmed(delivery)} in this session (${reason(delivery)}); read the runs with tidegap queue list; ${DELIVERY_FIX}`;
}

function queueWaitHint(taskId: string): string {
  return `to get the result now, run tidegap queue wait ${taskId} in the background`;
}
