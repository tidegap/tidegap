"use client";

import { useState } from "react";
import { useIsClient } from "@/lib/use-is-client";

/**
 * Deadline picker that resolves the visitor's timezone in the browser.
 *
 * `datetime-local` inputs submit a timezone-less `YYYY-MM-DDTHH:MM`
 * string; parsing that on the server (UTC on Vercel) skews the deadline
 * by the visitor's UTC offset — near-term deadlines get falsely
 * rejected as past, and the rendered deadline differs from what was
 * typed. So the visible input is intentionally unnamed (never
 * submitted); a hidden `deadline` field carries the equivalent UTC ISO
 * instant, converted here in the browser where the visitor's timezone
 * is known.
 */
export function DeadlineField({
  initialIso,
  className,
}: {
  /** Previously-submitted deadline (UTC ISO), echoed back into the form. */
  initialIso?: string;
  className?: string;
}) {
  // Empty on the server and in the hydration render, then filled on the
  // client: both the "echo the submitted deadline back" and the "default
  // to ~12h from now" values need the visitor's timezone, which only
  // exists client-side. Rendering the value during SSR would bake in the
  // server's UTC wall clock.
  const onClient = useIsClient();
  const [typed, setTyped] = useState<string | null>(null);
  const local = typed ?? (onClient ? initialLocal(initialIso) : "");

  // `new Date("YYYY-MM-DDTHH:MM")` in the browser parses in the
  // visitor's local timezone; toISOString() converts to UTC.
  const parsed = local ? new Date(local) : null;
  const iso =
    parsed && !Number.isNaN(parsed.getTime()) ? parsed.toISOString() : "";

  return (
    <>
      <input
        type="datetime-local"
        required
        value={local}
        onChange={(e) => setTyped(e.target.value)}
        className={className}
      />
      <input type="hidden" name="deadline" value={iso} />
    </>
  );
}

/** The submitted deadline in the visitor's wall clock, else the next whole hour about 12 h ahead. */
function initialLocal(initialIso: string | undefined): string {
  if (initialIso) {
    const d = new Date(initialIso);
    if (!Number.isNaN(d.getTime())) return toDatetimeLocal(d);
  }
  const d = new Date(Date.now() + 12 * 60 * 60 * 1000);
  d.setMinutes(0, 0, 0);
  return toDatetimeLocal(d);
}

function toDatetimeLocal(d: Date): string {
  const pad = (n: number) => n.toString().padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
