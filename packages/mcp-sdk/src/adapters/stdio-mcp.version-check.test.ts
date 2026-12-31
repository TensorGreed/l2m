import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { MCPServerConfig } from "@ai-orchestrator/shared";
import { McpUnsupportedProtocolVersionError } from "../errors";
import { StdioMCPServerAdapter } from "./stdio-mcp";

/**
 * A stdio server that answers `initialize` with the version in ANSWER
 * (`missing` leaves it out) and appends every method it receives to the
 * file in LOG, so the test can tell what L2M sent after initialize, and
 * `exit` when its input closes or it is stopped.
 */
const SERVER_SCRIPT = `
const fs = require('fs');
const answer = process.env.ANSWER;
const log = (text) => fs.appendFileSync(process.env.LOG, text + '\\n');
process.on('SIGTERM', () => { log('exit'); process.exit(0); });
process.stdin.on('end', () => { log('exit'); process.exit(0); });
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
    log(req.method);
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

const logDir = mkdtempSync(join(tmpdir(), "l2m-stdio-version-"));
let logCount = 0;
afterAll(() => rmSync(logDir, { recursive: true, force: true }));

function makeConfig(answer: string, extras: Record<string, unknown> = {}): MCPServerConfig & { log: string } {
  const log = join(logDir, `log-${(logCount += 1)}.txt`);
  return {
    serverId: "stdio_mcp",
    label: "versioned",
    connection: { command: process.execPath, args: ["-e", SERVER_SCRIPT], env: { ANSWER: answer, LOG: log }, timeoutMs: 5000, ...extras },
    log
  };
}

function lines(file: string): string[] {
  try {
    return readFileSync(file, "utf-8").split("\n").filter(Boolean);
  } catch {
    return [];
  }
}

async function waitFor(check: () => boolean, ms = 3000): Promise<void> {
  const until = Date.now() + ms;
  while (!check() && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 20));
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
    const server = makeConfig(answer);
    const error = await adapter.discoverTools(server, makeContext()).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(McpUnsupportedProtocolVersionError);
    const message = (error as Error).message;
    expect(message).toContain(answer);
    expect(message).toContain("2025-11-25, 2025-06-18, 2025-03-26, 2024-11-05");
    expect(message).toMatch(hint);
    // Nothing after initialize: no initialized notification, no tools/list; the process is stopped.
    await waitFor(() => lines(server.log).includes("exit"));
    expect(lines(server.log)).toEqual(["initialize", "exit"]);
  });

  it("on an Auto connection, says to use Modern and probes again next time", async () => {
    const adapter = new StdioMCPServerAdapter();
    const first = makeConfig("2026-07-28", { protocolMode: "auto" });
    const error = await adapter.discoverTools(first, makeContext()).catch((caught: unknown) => caught);
    expect((error as Error).message).toContain("set the server's protocol to Modern.");
    expect(lines(first.log)[0]).toBe("server/discover");
    const again = await adapter.discoverTools(first, makeContext()).catch((caught: unknown) => caught);
    expect(again).toBeInstanceOf(McpUnsupportedProtocolVersionError);
    expect(lines(first.log).filter((method) => method === "server/discover")).toHaveLength(2);
  });
});
