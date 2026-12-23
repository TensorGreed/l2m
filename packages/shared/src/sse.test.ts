import { describe, expect, it } from "vitest";
import { parseSseText, SseParser } from "./sse";

/** Feed `text` one character at a time: every chunk boundary the parser can meet. */
function charByChar(text: string, options?: { dispatchIncomplete?: boolean }) {
  const parser = new SseParser();
  const events = [];
  for (const char of text) events.push(...parser.push(char));
  events.push(...parser.end(options));
  return events;
}

describe("SseParser (WHATWG HTML 9.2.6)", () => {
  it("removes exactly one space after the colon", () => {
    expect(parseSseText("data:  two spaces\n\n").map((event) => event.data)).toEqual([" two spaces"]);
    expect(parseSseText("data:\tTab\n\n").map((event) => event.data)).toEqual(["\tTab"]);
    expect(parseSseText("data:no space\n\n").map((event) => event.data)).toEqual(["no space"]);
  });

  it("ends lines with CRLF, LF or a lone CR", () => {
    for (const eol of ["\n", "\r\n", "\r"]) {
      const text = `data: a${eol}data: b${eol}${eol}data: c${eol}${eol}`;
      expect(parseSseText(text).map((event) => event.data), JSON.stringify(eol)).toEqual(["a\nb", "c"]);
      expect(charByChar(text).map((event) => event.data), JSON.stringify(eol)).toEqual(["a\nb", "c"]);
    }
    // A CR at the end of one chunk and the LF at the start of the next are one line end, not a blank line.
    const parser = new SseParser();
    expect(parser.push("data: a\r")).toEqual([]);
    expect(parser.push("\ndata: b\r\n\r\n").map((event) => event.data)).toEqual(["a\nb"]);
  });

  it("ignores comments and unknown fields, reads event, id and retry, and keeps the last event id", () => {
    const parser = new SseParser();
    const events = parser.push(": ping\nevent: delta\nid: 7\nretry: 1500\nfoo: bar\ndata: x\n\ndata: y\n\nid\ndata: z\n\nretry: soon\nid: a\u0000b\ndata: w\n\n");
    expect(events).toEqual([
      { type: "delta", data: "x", lastEventId: "7", id: "7" },
      { type: "message", data: "y", lastEventId: "7" },
      { type: "message", data: "z", lastEventId: "", id: "" },
      { type: "message", data: "w", lastEventId: "" }
    ]);
    expect(parser.retryMs).toBe(1500);
  });

  it("treats a line without a colon as a field with an empty value, and dispatches nothing without data", () => {
    expect(parseSseText("data\ndata\n\n")).toEqual([{ type: "message", data: "\n", lastEventId: "" }]);
    expect(parseSseText("event: ping\n\n: comment\n\n")).toEqual([]);
    expect(parseSseText("data:\n\n")).toEqual([{ type: "message", data: "", lastEventId: "" }]);
  });

  it("compares field names literally and strips one leading BOM", () => {
    expect(parseSseText("Data: x\n\n")).toEqual([]);
    expect(parseSseText("﻿data: x\n\n").map((event) => event.data)).toEqual(["x"]);
    expect(parseSseText("﻿﻿data: x\n\n")).toEqual([]);
  });

  it("discards an unterminated final event unless asked to dispatch it", () => {
    expect(charByChar("data: done\n\ndata: half")).toEqual([{ type: "message", data: "done", lastEventId: "" }]);
    expect(charByChar("data: done\n\ndata: half", { dispatchIncomplete: true }).map((event) => event.data)).toEqual(["done", "half"]);
  });

  it("keeps raw lines on request and reports what it holds", () => {
    expect(parseSseText("event: e\r\ndata: 1\r\n\r\n", { keepRaw: true })[0]?.raw).toBe("event: e\ndata: 1");
    const parser = new SseParser();
    parser.push("data: abc\ndata: de");
    expect(parser.pendingLength).toBe("abc\n".length + "data: de".length);
  });
});
