/**
 * v86 — the gateway's cassette of an agent run (services/agent-run-recording.ts, db/agent-run-cassette-store.ts):
 * written call by call with compare-and-set, so two recorders (two API instances) adding calls to one run at the same
 * time lose none; run keys; and the miss count a replay run keeps. On the store TEST_STORE names.
 */
import { afterEach, describe, expect, it } from "vitest";
import type { MCPServerConfig, MCPToolResult } from "@ai-orchestrator/shared";
import { MCPRegistry, type MCPServerAdapter } from "@ai-orchestrator/mcp-sdk";
import { createTestStore, type TestStore } from "../test-support/test-store.js";
import {
  AgentRunRecording,
  agentRunCassetteId,
  agentRunKeyHash,
  normalizeAgentRunKey,
  readAgentRunReplayMisses,
  type GatewayRunScope
} from "./agent-run-recording.js";

const stores: TestStore[] = [];
afterEach(async () => {
  for (const store of stores.splice(0)) await store.cleanup();
});

const config: MCPServerConfig = { serverId: "echo", registryServerId: "srv_echo", connection: {} };
const adapter: MCPServerAdapter = {
  definition: { id: "echo", label: "Echo", description: "", configSchema: {}, authSchema: {} },
  discoverTools: async () => [],
  invokeTool: async (_name, args) => {
    // Yield, so calls of the two recorders interleave.
    await new Promise((resolve) => setTimeout(resolve, Math.floor(Math.random() * 5)));
    return { ok: true, output: { echoed: args } } satisfies MCPToolResult;
  }
};
const context = { resolveSecret: async () => undefined, runtimeState: new Map<string, unknown>() };

async function runFixture(kind: "record" | "replay" = "record") {
  const test = await createTestStore();
  stores.push(test);
  const { store } = test;
  await store.ensureDefaultProject();
  const now = new Date().toISOString();
  const agent = await store.createExternalAgent({ id: "agt_1", name: "Bot", description: null, projectId: "default", createdBy: null, now });
  const run = await store.createAgentRun({ id: `arun_${kind}`, agentId: agent.id, clientId: null, kind, createdBy: null, now });
  const recorder = (maxCalls = 100) =>
    new AgentRunRecording({ store, definitions: new MCPRegistry(), redact: (value) => value, maxBytes: 1_000_000, maxCalls, log: { warn: () => undefined } });
  const scope: GatewayRunScope = { run, projectId: "default", via: "token" };
  return { store, run, scope, recorder };
}

describe("agent run cassettes", () => {
  it("keeps every call two recorders add to one run at the same time, numbered in one order", async () => {
    const { store, run, scope, recorder } = await runFixture();
    const one = recorder();
    const two = recorder();
    await Promise.all(
      Array.from({ length: 12 }, (_, index) => {
        const outcome = { truncated: false };
        return (index % 2 === 0 ? one : two).forCall(scope, adapter, outcome).invokeTool("echo", { n: index }, config, context);
      })
    );
    const cassette = (await store.readAgentRunCassette(agentRunCassetteId(run.id)))!.cassette;
    expect(cassette.entries.map((entry) => entry.seq)).toEqual(Array.from({ length: 12 }, (_, index) => index + 1));
    expect(cassette.entries.map((entry) => (entry.args as { n: number }).n).sort((a, b) => a - b)).toEqual(Array.from({ length: 12 }, (_, index) => index));
    expect(cassette.servers).toEqual([{ key: "registry:srv_echo", adapterId: "echo", registryServerId: "srv_echo" }]);
    expect((await store.getAgentRun(run.id))?.cassetteId).toBe(agentRunCassetteId(run.id));
  });

  it("stops at the call limit, marks the cassette truncated and tells the caller", async () => {
    const { store, run, scope, recorder } = await runFixture();
    const recording = recorder(1);
    const first = { truncated: false };
    const second = { truncated: false };
    await recording.forCall(scope, adapter, first).invokeTool("echo", { n: 1 }, config, context);
    await recording.forCall(scope, adapter, second).invokeTool("echo", { n: 2 }, config, context);
    expect([first.truncated, second.truncated]).toEqual([false, true]);
    const cassette = (await store.readAgentRunCassette(agentRunCassetteId(run.id)))!.cassette;
    expect(cassette).toMatchObject({ truncated: true, entries: [{ seq: 1 }] });
  });

  it("a replay run with nothing to answer from counts every call as a miss", async () => {
    const { store, run, scope, recorder } = await runFixture("replay");
    const outcome = { truncated: false };
    await expect(recorder().forCall(scope, adapter, outcome).invokeTool("echo", {}, config, context)).rejects.toThrow(/no recorded run to answer from/);
    expect(await readAgentRunReplayMisses(store, run.id)).toBe(1);
  });

  it("takes printable run keys up to 200 characters and hashes session keys apart from header keys", () => {
    expect(normalizeAgentRunKey("  build-42 ")).toBe("build-42");
    expect(normalizeAgentRunKey("")).toBeNull();
    expect(normalizeAgentRunKey("a\nb")).toBeNull();
    expect(normalizeAgentRunKey("x".repeat(201))).toBeNull();
    expect(normalizeAgentRunKey(42)).toBeNull();
    expect(agentRunKeyHash("abc", "header")).not.toBe(agentRunKeyHash("abc", "session"));
    expect(agentRunKeyHash("abc", "header")).toMatch(/^[0-9a-f]{64}$/);
  });
});
