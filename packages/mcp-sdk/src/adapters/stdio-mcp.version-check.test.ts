import { describe, expect, it } from "vitest";
import type { MCPServerConfig } from "@ai-orchestrator/shared";
import { McpUnsupportedProtocolVersionError } from "../errors";
import { StdioMCPServerAdapter } from "./stdio-mcp";

/**
 * A stdio server that answers `initialize` with the version in ANSWER
 * (`missing` leaves it out) and writes every method it receives to stderr
 * as `seen:<method>`, so the test can tell what L2M sent after initialize.
 */
const SERVER_SCRIPT = `
const answer = process.env.ANSWER;
process.stdin.setEncoding('utf-8');
let buf = '';
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let nl = buf.indexOf('\\n');
  while (nl >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    nl = buf.indexOf('\\n');
    if (!line) continue;
    let req;
    try { req = JSON.parse(line); } catch { continue; }
    process.stderr.write('seen:' + req.method + '\\n');
    if (req.method === 'initialize') {
      const result = answer === 'missing' ? { capabilities: {} } : { protocolVersion: answer, capabilities: {} };
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result }) + '\\n');
    } else if (req.method === 'tools/list') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { tools: [{ name: 't', inputSchema: { type: 'object' } }] } }) + '\\n');
    } else if (req.id !== undefined) {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, error: { code: -32601, message: 'Unknown method' } }) + '\\n');
    }
  }
});
`;

function makeConfig(answer: string): MCPServerConfig {
  return {
    serverId: "stdio_mcp",
    label: "versioned",
    connection: { command: process.execPath, args: ["-e", SERVER_SCRIPT], env: { ANSWER: answer }, timeoutMs: 5000 }
  };
}

function makeContext() {
  return { resolveSecret: async () => undefined, runtimeState: new Map<string, unknown>() };
}

describe("StdioMCPServerAdapter initialize version check", () => {
  it.each(["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05", "missing"])("keeps a session whose server answers %s", async (answer) => {
    const adapter = new StdioMCPServerAdapter();
    const context = makeContext();
    const tools = await adapter.discoverTools(makeConfig(answer), context);
    expect(tools.map((tool) => tool.name)).toEqual(["t"]);
    await adapter.closeSessions?.(context);
  });

  it.each([
    ["1900-01-01", /does not support/],
    ["2026-07-28", /Auto or Modern/]
  ])("ends the process of a server that answers %s and names the versions L2M supports", async (answer, hint) => {
    const adapter = new StdioMCPServerAdapter();
    const error = await adapter.discoverTools(makeConfig(answer), makeContext()).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(McpUnsupportedProtocolVersionError);
    const message = (error as Error).message;
    expect(message).toContain(answer);
    expect(message).toContain("2025-11-25, 2025-06-18, 2025-03-26, 2024-11-05");
    expect(message).toMatch(hint);
  });
});
