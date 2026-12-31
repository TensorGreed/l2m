import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { McpUnsupportedProtocolVersionError, classifyMcpError } from "../errors";
import { HttpMCPServerAdapter } from "./http-mcp";

/**
 * The version a server answers `initialize` with must be one L2M speaks
 * (MCP 2025-11-25 lifecycle, "Version Negotiation": the client SHOULD
 * disconnect otherwise). Each test picks the answer with the URL path:
 * `/v/<answer>`, where `missing` leaves `protocolVersion` out.
 */
let server: Server;
let base = "";
const seen: Array<{ method: string; rpc?: string; protocolHeader?: string; sessionHeader?: string }> = [];

beforeAll(async () => {
  server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      const answer = decodeURIComponent((request.url ?? "").split("/v/")[1] ?? "");
      const rpc = body ? (JSON.parse(body) as { id?: string; method?: string }) : {};
      seen.push({
        method: request.method ?? "",
        ...(rpc.method ? { rpc: rpc.method } : {}),
        ...(typeof request.headers["mcp-protocol-version"] === "string" ? { protocolHeader: request.headers["mcp-protocol-version"] } : {}),
        ...(typeof request.headers["mcp-session-id"] === "string" ? { sessionHeader: request.headers["mcp-session-id"] } : {})
      });
      if (request.method === "DELETE") {
        response.statusCode = 204;
        response.end();
        return;
      }
      if (rpc.id === undefined) {
        response.statusCode = 202;
        response.end();
        return;
      }
      if (rpc.method === "server/discover") {
        // A plain 400 without a modern error body: Auto reads it as an initialize-based server.
        response.statusCode = 400;
        response.end("bad request");
        return;
      }
      response.setHeader("content-type", "application/json");
      if (rpc.method === "initialize") {
        response.setHeader("mcp-session-id", "sess-1");
        const result = answer === "missing" ? { capabilities: {} } : { protocolVersion: answer, capabilities: {} };
        response.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
        return;
      }
      if (rpc.method === "tools/list") {
        response.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { tools: [{ name: "t", inputSchema: { type: "object" } }] } }));
        return;
      }
      response.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: {} }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  seen.length = 0;
});

function config(answer: string, connection: Record<string, unknown> = {}) {
  return { serverId: "http_mcp", label: "versioned", connection: { endpoint: `${base}/v/${encodeURIComponent(answer)}`, ...connection } };
}

function context() {
  return { resolveSecret: async () => undefined, runtimeState: new Map<string, unknown>() };
}

describe("HttpMCPServerAdapter initialize version check", () => {
  it.each(["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"])("keeps a session whose server answers %s", async (version) => {
    const adapter = new HttpMCPServerAdapter();
    const tools = await adapter.discoverTools(config(version), context());
    expect(tools.map((tool) => tool.name)).toEqual(["t"]);
    const list = seen.find((entry) => entry.rpc === "tools/list");
    expect(list?.protocolHeader).toBe(version);
    expect(seen.some((entry) => entry.method === "DELETE")).toBe(false);
  });

  it("disconnects from a server that answers with a version L2M does not speak, naming both sides", async () => {
    const adapter = new HttpMCPServerAdapter();
    const error = await adapter.discoverTools(config("1900-01-01"), context()).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(McpUnsupportedProtocolVersionError);
    const message = (error as Error).message;
    expect(message).toContain("'versioned'");
    expect(message).toContain("1900-01-01");
    expect(message).toContain("2025-11-25, 2025-06-18, 2025-03-26, 2024-11-05");
    expect((error as McpUnsupportedProtocolVersionError).received).toBe("1900-01-01");
    expect(classifyMcpError(error)).toBe("protocol");
    // Nothing else is sent on the session: no initialized notification, no tools/list; the session is ended.
    expect(seen.map((entry) => entry.rpc ?? entry.method)).toEqual(["initialize", "DELETE"]);
    expect(seen[1]).toMatchObject({ method: "DELETE", sessionHeader: "sess-1" });
  });

  it("refuses a modern version offered over initialize and points at the Auto or Modern protocol setting", async () => {
    const adapter = new HttpMCPServerAdapter();
    const error = await adapter.discoverTools(config("2026-07-28"), context()).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(McpUnsupportedProtocolVersionError);
    expect((error as Error).message).toContain("2026-07-28");
    expect((error as Error).message).toMatch(/Auto or Modern/);
    expect(seen.some((entry) => entry.rpc === "tools/list")).toBe(false);
  });

  it("refuses a value that is not a dated version, quoting it safely", async () => {
    const adapter = new HttpMCPServerAdapter();
    const error = await adapter.discoverTools(config("1.0.0\u0007"), context()).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(McpUnsupportedProtocolVersionError);
    expect((error as Error).message).not.toContain("\u0007");
  });

  it("keeps the earlier behaviour for a server that leaves protocolVersion out: no version header", async () => {
    const adapter = new HttpMCPServerAdapter();
    const tools = await adapter.discoverTools(config("missing"), context());
    expect(tools).toHaveLength(1);
    expect(seen.find((entry) => entry.rpc === "tools/list")?.protocolHeader).toBeUndefined();
  });

  it("trims whitespace around a supported version before using it", async () => {
    const adapter = new HttpMCPServerAdapter();
    await adapter.discoverTools(config(" 2025-06-18 "), context());
    expect(seen.find((entry) => entry.rpc === "tools/list")?.protocolHeader).toBe("2025-06-18");
  });

  it("on an Auto connection, says to use Modern and probes again next time instead of trusting the cached era", async () => {
    const adapter = new HttpMCPServerAdapter();
    const auto = config("2026-07-28", { protocolMode: "auto" });
    const first = await adapter.discoverTools(auto, context()).catch((caught: unknown) => caught);
    expect(first).toBeInstanceOf(McpUnsupportedProtocolVersionError);
    expect((first as Error).message).toContain("set the server's protocol to Modern.");
    expect(seen.filter((entry) => entry.rpc === "server/discover")).toHaveLength(1);
    await adapter.discoverTools(auto, context()).catch(() => undefined);
    expect(seen.filter((entry) => entry.rpc === "server/discover")).toHaveLength(2);
  });
});
