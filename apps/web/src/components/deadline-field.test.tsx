import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DeadlineField } from "@/components/deadline-field";

describe("DeadlineField server markup", () => {
  it("renders no deadline on the server, so the server's UTC wall clock never reaches the form", () => {
    for (const initialIso of [undefined, "2026-12-03T10:00:00.000Z"]) {
      const html = renderToStaticMarkup(<DeadlineField initialIso={initialIso} />);
      expect(html, String(initialIso)).toMatch(/<input type="datetime-local" required="" value=""\/>/);
      expect(html, String(initialIso)).toContain('<input type="hidden" name="deadline" value=""/>');
    }
  });
});
