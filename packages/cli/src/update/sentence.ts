/**
 * The release check's sentence (updates plan KTD14). Settings › General, the
 * page's callout, `lines.update`, `tidegap status` and the plugin's session
 * line say these words. A module of its own, so the CLI program loads the
 * sentence without the page's view code.
 */

/** The `update` field as a client reads it (docs/spec/ui-client-api.md "The update field"): an absent key reads as null. */
export interface UpdateFacts {
  state?: string;
  running?: string;
  installed?: string;
  latest?: string | null;
  restart_needed?: boolean;
  command?: string | null;
  run?: { state: string; target: string; step: string; line: string } | null;
}

/** The release check's sentences: Settings › General, the page's callout, `lines.update` and `tidegap status` say the same words. */
export const UPDATE_WORDS = {
  label: "Update",
  newer: "Tidegap {latest} is out. You have {installed}. Run {command}.",
  newerNoCommand: "Tidegap {latest} is out. You have {installed}. Update it the way you installed it.",
  current: "This is the newest release.",
  off: "The release check is off: TIDEGAP_UPDATE_CHECK or DO_NOT_TRACK is set. To turn it on, remove that key from the environment and from ~/.config/tidegap/env.",
  unknown: "Tidegap could not reach the npm registry yet, so it cannot tell whether a newer release is out. It asks once a day.",
  restart: "Tidegap {installed} is installed, but this page server still runs {running}. Restart it: quit and reopen tidegap ui or the Mac app.",
  // Settings › General's Update button and the progress of a live run.
  button: "Update",
  buttonBusy: "Updating\u2026",
  progress: "Updating to {target}: {step}.",
  progressStarting: "Updating.",
} as const;

const fill = (text: string, values: Record<string, string>): string => text.replace(/\{(\w+)\}/g, (_, k: string) => values[k] ?? "");

/** The release check in one sentence, for every state; null without the field or for a state this release does not know. */
export function updateSentence(u: UpdateFacts | null | undefined): string | null {
  if (!u) return null;
  if (u.restart_needed && u.installed && u.running) return fill(UPDATE_WORDS.restart, { installed: u.installed, running: u.running });
  switch (u.state) {
    case "newer":
      // R2: the new version, the installed version and the step.
      if (!u.latest || !u.installed) return null;
      // The command comes from the field: a copy with no update step gets a sentence that names none.
      return u.command
        ? fill(UPDATE_WORDS.newer, { latest: u.latest, installed: u.installed, command: u.command })
        : fill(UPDATE_WORDS.newerNoCommand, { latest: u.latest, installed: u.installed });
    case "current":
      return UPDATE_WORDS.current;
    case "off":
      return UPDATE_WORDS.off;
    case "unknown":
      return UPDATE_WORDS.unknown;
    default:
      return null;
  }
}

/**
 * `lines.update` of the summary, the page's callout, the last line of
 * `tidegap status` and the plugin's session line (KTD14): the sentence when
 * a newer release is out or a restart is needed (the restart sentence when
 * both), else null.
 */
export function updateLine(u: UpdateFacts | null | undefined): string | null {
  // A restart without both versions has no restart sentence: it gets no line.
  return u && (u.state === "newer" || (u.restart_needed && u.installed && u.running)) ? updateSentence(u) : null;
}
