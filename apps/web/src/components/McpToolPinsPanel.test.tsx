import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { VisibleText, diffWords } from "./McpToolPinsPanel";

describe("tool definition diff", () => {
  it("marks added and removed words and keeps the rest", () => {
    expect(diffWords("Search the issues.", "Search all the open issues.")).toEqual([
      { kind: "same", text: "Search " },
      { kind: "added", text: "all " },
      { kind: "same", text: "the " },
      { kind: "added", text: "open " },
      { kind: "same", text: "issues." }
    ]);
    expect(diffWords("", "New.")).toEqual([{ kind: "added", text: "New." }]);
    expect(diffWords("Old.", "")).toEqual([{ kind: "removed", text: "Old." }]);
  });

  it("falls back to a whole replacement for very long text", () => {
    const long = Array.from({ length: 2000 }, (_, index) => `w${index}`).join(" ");
    expect(diffWords(long, `${long} more`).map((part) => part.kind)).toEqual(["removed", "added"]);
  });

  it("shows hidden characters, including ones outside the BMP, as code points", () => {
    const { container } = render(<VisibleText text={"a​b\u{E0041}c‮d"} />);
    expect([...container.querySelectorAll("mark")].map((mark) => mark.textContent)).toEqual(["U+200B", "U+E0041", "U+202E"]);
    expect(container.textContent).toBe("aU+200BbU+E0041cU+202Ed");
  });
});
