import { describe, expect, it } from "vitest";
import { readSseStream } from "./progress";

function chunked(parts: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const part of parts) controller.enqueue(encoder.encode(part));
      controller.close();
    }
  });
}

async function events(parts: string[]): Promise<string[]> {
  const seen: string[] = [];
  await readSseStream(chunked(parts), (data) => {
    seen.push(data);
    return false;
  });
  return seen;
}

describe("readSseStream (WHATWG HTML 9.2.6)", () => {
  it("splits events on CRLF, LF and lone CR line endings, across reads", async () => {
    expect(await events(["data: a\r\rdata: b\r\n\r\ndata: c\n\n"])).toEqual(["a", "b", "c"]);
    expect(await events(["data: a\r", "\n", "\r\ndata: b\r", "\r"])).toEqual(["a", "b"]);
  });

  it("removes one space after the colon, joins data lines with LF and skips comments and data-less events", async () => {
    expect(await events([": ping\n\nevent: x\nid: 1\n\ndata:  two\ndata:three\n\n"])).toEqual([" two\nthree"]);
  });

  it("still reads a final event without its blank line, and stops when asked", async () => {
    expect(await events(["data: a\n\ndata: tail"])).toEqual(["a", "tail"]);
    const seen: string[] = [];
    await readSseStream(chunked(["data: 1\n\ndata: 2\n\n"]), (data) => {
      seen.push(data);
      return true;
    });
    expect(seen).toEqual(["1"]);
  });
});
