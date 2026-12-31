import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HttpMCPServerAdapter } from "./http-mcp";

/**
 * A server that answers `tools/list` with SSE-style `data:` lines under a
 * content type that is not `text/event-stream` (so the client cannot read
 * it as a stream and falls back to scanning the body). The URL path picks
 * the body layout.
 */
let server: Server;
let base = "";
/** Client responses (POSTs with an id and no method) the server received. */
const clientResponses: unknown[] = [];

const tools = (name: string) => ({ tools: [{ name, inputSchema: { type: "object" } }] });
const progress = { jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: "p", progress: 1 } };

function body(layout: string, id: unknown): string {
  const line = (message: unknown) => `data: ${JSON.stringify(message)}`;
  switch (layout) {
    case "trailing-notification":
      return ["event: message", line({ jsonrpc: "2.0", id, result: tools("ours") }), "", "event: message", line(progress), ""].join("\n");
    case "other-id-last":
      return [line({ jsonrpc: "2.0", id, result: tools("ours") }), "", line({ jsonrpc: "2.0", id: "someone-else", result: tools("theirs") }), ""].join("\n");
    case "other-id-only":
      return [line(progress), "", line({ jsonrpc: "2.0", id: "someone-else", result: tools("only") }), "", line(progress), ""].join("\n");
    case "error-for-us":
      return [line({ jsonrpc: "2.0", id, error: { code: -32603, message: "tools broke" } }), "", line(progress), ""].join("\n");
    case "stale-server-request":
      return [
        line({ jsonrpc: "2.0", id: "srv-1", method: "elicitation/create", params: { message: "Pick one", requestedSchema: { type: "object", properties: {} } } }),
        "",
        line({ jsonrpc: "2.0", id, result: tools("ours") }),
        ""
      ].join("\n");
    case "garbage-then-ours":
      return ["data: {not json", line({ jsonrpc: "2.0", id, result: tools("ours") }), "data: [DONE]", ""].join("\n");
    default:
      return "";
  }
}

beforeAll(async () => {
  server = createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk) => {
      raw += chunk;
    });
    request.on("end", () => {
      const layout = (request.url ?? "").split("/b/")[1] ?? "";
      const rpc = raw ? (JSON.parse(raw) as { id?: string; method?: string; params?: { _meta?: { progressToken?: string } } }) : {};
      if (rpc.id !== undefined && rpc.method === undefined) clientResponses.push(rpc);
      if (rpc.id === undefined || rpc.method === undefined) {
        response.statusCode = 202;
        response.end();
        return;
      }
      if (rpc.method === "initialize") {
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: "2025-06-18", capabilities: {} } }));
        return;
      }
      response.setHeader("content-type", "text/plain");
      if (rpc.method === "tools/call") {
        // Progress before the answer, a stray notification after it.
        const progressToken = rpc.params?._meta?.progressToken;
        response.end(
          [
            `data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken, progress: 1, total: 2 } })}`,
            "",
            `data: ${JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: "done" }] } })}`,
            "",
            `data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken, progress: 2, total: 2 } })}`,
            ""
          ].join("\n")
        );
        return;
      }
      response.end(body(layout, rpc.id));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function discover(layout: string) {
  return new HttpMCPServerAdapter().discoverTools(
    { serverId: "http_mcp", connection: { endpoint: `${base}/b/${layout}` } },
    { resolveSecret: async () => undefined, runtimeState: new Map<string, unknown>() }
  );
}

describe("HttpMCPServerAdapter data: lines under the wrong content type", () => {
  it("uses the response, not a notification that follows it", async () => {
    expect((await discover("trailing-notification")).map((tool) => tool.name)).toEqual(["ours"]);
  });

  it("uses the response whose id matches the request over a later one for another id", async () => {
    expect((await discover("other-id-last")).map((tool) => tool.name)).toEqual(["ours"]);
  });

  it("falls back to the last response when none carries the request's id", async () => {
    expect((await discover("other-id-only")).map((tool) => tool.name)).toEqual(["only"]);
  });

  it("reports an error response for the request even when a notification follows it", async () => {
    await expect(discover("error-for-us")).rejects.toThrow(/tools broke/);
  });

  it("passes notifications that come before the response to the progress handler, and returns the tool's answer", async () => {
    const events: number[] = [];
    const result = await new HttpMCPServerAdapter().invokeTool(
      "t",
      {},
      { serverId: "http_mcp", connection: { endpoint: `${base}/b/call` } },
      { resolveSecret: async () => undefined, runtimeState: new Map<string, unknown>(), onProgress: (event) => events.push(event.progress) }
    );
    expect(result.ok).toBe(true);
    expect(JSON.stringify(result.output)).toContain("done");
    expect(events).toEqual([1]);
  });

  it("does not answer a server request found in such a body: the response already came with it", async () => {
    clientResponses.length = 0;
    let asked = 0;
    const result = await new HttpMCPServerAdapter().discoverTools(
      { serverId: "http_mcp", connection: { endpoint: `${base}/b/stale-server-request` } },
      {
        resolveSecret: async () => undefined,
        runtimeState: new Map<string, unknown>(),
        onElicitation: async () => {
          asked += 1;
          return { action: "decline" as const };
        }
      }
    );
    expect(result.map((tool) => tool.name)).toEqual(["ours"]);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(asked).toBe(0);
    expect(clientResponses).toEqual([]);
  });

  it("skips lines that are not JSON and the [DONE] marker", async () => {
    expect((await discover("garbage-then-ours")).map((tool) => tool.name)).toEqual(["ours"]);
  });
});
