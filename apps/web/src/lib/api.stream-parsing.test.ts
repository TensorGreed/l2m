/** The run stream reads events by the WHATWG event-stream rules, whatever line ends a proxy rewrites them to. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { executeWorkflowStream, type StreamNodeStartEvent } from "./api";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the run stream's event parsing", () => {
  it("reads events with CRLF or lone CR line ends, split across reads, and skips comments", async () => {
    const result = JSON.stringify({ workflowId: "wf", status: "success", startedAt: "2026-12-23T00:00:00.000Z", nodeResults: [] });
    const parts = [": ping\r\r", "event: node_start\rdata: {\"nodeId\":\"a\"}\r", "\r", "event: node_start\r\ndata: {\"nodeId\":\"b\"}\r", "\n\r\n", `event: result \rdata: ${result}\r\r`];
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const part of parts) controller.enqueue(encoder.encode(part));
        controller.close();
      }
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })));
    const started: StreamNodeStartEvent[] = [];
    const final = await executeWorkflowStream("wf", {}, { onNodeStart: (event) => started.push(event) });
    expect(final.status).toBe("success");
    expect(started.map((event) => event.nodeId)).toEqual(["a", "b"]);
  });
});
