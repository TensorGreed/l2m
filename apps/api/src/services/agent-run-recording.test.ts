/**
 * v86 — the gateway's cassette of an agent run (services/agent-run-recording.ts, db/agent-run-cassette-store.ts): one
 * row per call and atomic counters, so recorders (API instances) adding calls to one run at the same time lose none,
 * however many; limits mark the run truncated; replay cursors and misses are shared; the cassette is assembled once
 * when the run ends; run keys. On the store TEST_STORE names.
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  MCP_CASSETTE_FORMAT,
  MCP_CASSETTE_VERSION,
  type McpCassette,
  type McpCassetteEntry,
  type MCPServerConfig,
  type MCPToolResult
} from "@ai-orchestrator/shared";
import { MCPRegistry, hashCassetteArgs, type MCPServerAdapter } from "@ai-orchestrator/mcp-sdk";
import { createTestStore, type TestStore } from "../test-support/test-store.js";
import { testSql } from "../test-support/test-sql.js";
import { markRestoredAgentRuns } from "../scripts/db-shared.js";
import {
  AgentRunRecording,
  agentRunCassetteId,
  agentRunKeyHash,
  assembleAgentRunCassette,
  normalizeAgentRunKey,
  readAgentRunReplayMisses,
  readAgentRunReplayReport,
  type GatewayRunScope
} from "./agent-run-recording.js";

const stores: TestStore[] = [];
afterEach(async () => {
  for (const store of stores.splice(0)) await store.cleanup();
});

const config: MCPServerConfig = { serverId: "echo", registryServerId: "srv_echo", connection: {} };
let liveCalls = 0;
const adapter: MCPServerAdapter = {
  definition: { id: "echo", label: "Echo", description: "", configSchema: {}, authSchema: {} },
  discoverTools: async () => [],
  invokeTool: async (_name, args) => {
    liveCalls += 1;
    // Yield, so calls of the recorders interleave.
    await new Promise((resolve) => setTimeout(resolve, Math.floor(Math.random() * 5)));
    return { ok: true, output: { echoed: args } } satisfies MCPToolResult;
  }
};
const context = { resolveSecret: async () => undefined, runtimeState: new Map<string, unknown>() };

function goldenOf(answers: unknown[], args: Record<string, unknown> = { q: "same" }): McpCassette {
  const entries: McpCassetteEntry[] = answers.map((output, index) => ({
    seq: index + 1,
    at: index,
    server: "registry:srv_echo",
    method: "tools/call",
    name: "echo",
    args,
    argsHash: hashCassetteArgs(args),
    result: { ok: true, output },
    durationMs: 1
  }));
  return {
    format: MCP_CASSETTE_FORMAT,
    version: MCP_CASSETTE_VERSION,
    recordedAt: new Date().toISOString(),
    servers: [{ key: "registry:srv_echo", adapterId: "echo", registryServerId: "srv_echo" }],
    entries,
    truncated: false,
    bytes: 0,
    llm: "not_recorded"
  };
}

async function runFixture(kind: "record" | "replay" = "record", golden?: McpCassette) {
  const test = await createTestStore();
  stores.push(test);
  const { store } = test;
  await store.ensureDefaultProject();
  const now = new Date().toISOString();
  const agent = await store.createExternalAgent({ id: "agt_1", name: "Bot", description: null, projectId: "default", createdBy: null, now });
  let run = await store.createAgentRun({ id: `arun_${kind}`, agentId: agent.id, clientId: null, kind, createdBy: null, now });
  if (golden) {
    await store.saveMcpCassette({ id: "mcpcas_golden", executionId: null, workflowId: null, workflowName: null, projectId: "default", source: "manual", cassette: golden, createdBy: null });
    await store.setAgentRunCassette(run.id, { cassetteId: "mcpcas_golden", truncated: false });
    run = (await store.getAgentRun(run.id))!;
  }
  const recorder = (maxCalls = 100) =>
    new AgentRunRecording({ store, definitions: new MCPRegistry(), redact: (value) => value, maxBytes: 1_000_000, maxCalls, log: { warn: () => undefined } });
  const scope: GatewayRunScope = { run, projectId: "default", via: "token" };
  const ended = async (recording: AgentRunRecording) => {
    await store.endAgentRun(run.id, { status: "success", exitCode: 0, error: null, now: new Date().toISOString() });
    await recording.finalize((await store.getAgentRun(run.id))!);
    return (await store.getMcpCassette(agentRunCassetteId(run.id)))?.cassette ?? null;
  };
  return { store, run, scope, recorder, ended };
}

describe("agent run cassettes", () => {
  for (const calls of [25, 40]) {
    it(`keeps all ${calls} calls two recorders add to one run at the same time, numbered in one order`, async () => {
      const { store, run, scope, recorder, ended } = await runFixture();
      const one = recorder();
      const two = recorder();
      const outcomes = Array.from({ length: calls }, () => ({ truncated: false }));
      await Promise.all(outcomes.map((outcome, index) => (index % 2 === 0 ? one : two).forCall(scope, adapter, outcome).invokeTool("echo", { n: index }, config, context)));
      expect(outcomes.every((outcome) => !outcome.truncated)).toBe(true);
      const cassette = (await ended(one))!;
      expect(cassette.entries.map((entry) => entry.seq)).toEqual(Array.from({ length: calls }, (_, index) => index + 1));
      expect(cassette.entries.map((entry) => (entry.args as { n: number }).n).sort((a, b) => a - b)).toEqual(Array.from({ length: calls }, (_, index) => index));
      expect(cassette).toMatchObject({ truncated: false, gatewayRun: { runId: run.id, kind: "record" } });
      expect(cassette.servers).toEqual([{ key: "registry:srv_echo", adapterId: "echo", registryServerId: "srv_echo" }]);
      expect(await store.getAgentRun(run.id)).toMatchObject({ cassetteId: agentRunCassetteId(run.id), truncated: false });
      // The held rows went into the assembled cassette.
      expect(await store.listAgentRunCassetteEntries(run.id)).toEqual([]);
    });
  }

  it("stops at the call limit, marks the run and its cassette truncated and tells the caller", async () => {
    const { store, run, scope, recorder, ended } = await runFixture();
    const recording = recorder(1);
    const first = { truncated: false };
    const second = { truncated: false };
    await recording.forCall(scope, adapter, first).invokeTool("echo", { n: 1 }, config, context);
    await recording.forCall(scope, adapter, second).invokeTool("echo", { n: 2 }, config, context);
    expect([first.truncated, second.truncated]).toEqual([false, true]);
    expect(await store.getAgentRun(run.id)).toMatchObject({ truncated: true });
    expect(await ended(recording)).toMatchObject({ truncated: true, entries: [{ seq: 1 }] });
  });

  it("marks the run truncated when a call lands after its cassette was assembled", async () => {
    const { store, run, scope, recorder, ended } = await runFixture();
    const recording = recorder();
    await recording.forCall(scope, adapter, { truncated: false }).invokeTool("echo", { n: 1 }, config, context);
    expect(await ended(recording)).toMatchObject({ truncated: false });
    const late = { truncated: false };
    await recording.forCall(scope, adapter, late).invokeTool("echo", { n: 2 }, config, context);
    expect(late.truncated).toBe(true);
    expect(await store.getAgentRun(run.id)).toMatchObject({ truncated: true });
    expect((await store.getMcpCassette(agentRunCassetteId(run.id)))?.cassette).toMatchObject({ truncated: true, entries: [{ seq: 1 }] });
    // Finalizing again changes nothing.
    await recording.finalize((await store.getAgentRun(run.id))!);
    expect((await store.getMcpCassette(agentRunCassetteId(run.id)))?.cassette.entries).toHaveLength(1);
  });

  it("gives concurrent replay calls on two recorders each the next recorded answer, then misses (strict)", async () => {
    liveCalls = 0;
    const { store, run, scope, recorder, ended } = await runFixture("replay", goldenOf(["first", "second", "third"]));
    const one = recorder();
    const two = recorder();
    const settled = await Promise.allSettled(
      Array.from({ length: 4 }, (_, index) => (index % 2 === 0 ? one : two).forCall(scope, adapter, { truncated: false }).invokeTool("echo", { q: "same" }, config, context))
    );
    const answers = settled.flatMap((result) => (result.status === "fulfilled" ? [result.value.output] : []));
    expect(answers.sort()).toEqual(["first", "second", "third"]);
    expect(settled.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect(liveCalls).toBe(0);
    expect(await readAgentRunReplayMisses(store, run.id)).toBe(1);
    expect(await readAgentRunReplayReport(store, run.id)).toMatchObject({ mode: "strict", matched: 3, reused: 0, unmatched: [{ name: "echo" }] });
    const cassette = (await ended(one))!;
    expect(cassette.gatewayRun?.replay).toMatchObject({ cassetteId: "mcpcas_golden", matched: 3, misses: 1 });
    expect(Object.values(cassette.gatewayRun?.replay?.consumed ?? {})).toEqual([4]);
    expect(cassette.entries).toHaveLength(4);
    // The golden cassette is still the one the run names; its own is found by id.
    expect((await store.getAgentRun(run.id))?.cassetteId).toBe("mcpcas_golden");
  });

  it("counts every one of 40 concurrent replay calls with nothing to answer from as a miss, and keeps no cursor for them", async () => {
    const { store, run, scope, recorder } = await runFixture("replay", goldenOf(["only"]));
    const recording = recorder();
    const settled = await Promise.allSettled(
      Array.from({ length: 40 }, (_, index) => recording.forCall(scope, adapter, { truncated: false }).invokeTool("echo", { q: `other-${index}` }, config, context))
    );
    expect(settled.every((result) => result.status === "rejected" && /^Replay miss:/.test(String((result.reason as Error).message)))).toBe(true);
    expect(await readAgentRunReplayMisses(store, run.id)).toBe(40);
    expect(await store.listAgentRunReplayCursors(run.id)).toEqual({});
  });

  it("answers at most MCP_CASSETTE_MAX_CALLS calls of a replay run; past that every call is a miss", async () => {
    const { store, run, scope, recorder } = await runFixture("replay", goldenOf(["a"]));
    await store.createEvalRun({ id: "job_lenient", datasetId: "ds", workflowId: "", kind: "replay", status: "running", agentId: "agt_1", options: { mcpMode: "lenient" } });
    await testSql(store).run("UPDATE agent_runs SET replay_job_id = ? WHERE id = ?", "job_lenient", run.id);
    const lenient: GatewayRunScope = { ...scope, run: (await store.getAgentRun(run.id))! };
    const recording = recorder(2);
    const call = () => recording.forCall(lenient, adapter, { truncated: false }).invokeTool("echo", { q: "same" }, config, context);
    await expect(call()).resolves.toMatchObject({ output: "a" });
    await expect(call()).resolves.toMatchObject({ output: "a" });
    await expect(call()).rejects.toThrow(/already took its 2 answers/);
    expect(await readAgentRunReplayReport(store, run.id)).toMatchObject({ mode: "lenient", matched: 1, reused: 1 });
    expect(await readAgentRunReplayMisses(store, run.id)).toBe(1);
  });

  it("a replay run with nothing to answer from counts every call as a miss", async () => {
    const { store, run, scope, recorder } = await runFixture("replay");
    await expect(recorder().forCall(scope, adapter, { truncated: false }).invokeTool("echo", {}, config, context)).rejects.toThrow(/no recorded run to answer from/);
    expect(await readAgentRunReplayMisses(store, run.id)).toBe(1);
  });

  it("repairs: finalizes a run that ended without it, and drops held rows of deleted runs", async () => {
    const { store, run, scope, recorder } = await runFixture();
    const recording = recorder();
    await recording.forCall(scope, adapter, { truncated: false }).invokeTool("echo", { n: 1 }, config, context);
    await store.endAgentRun(run.id, { status: "success", exitCode: 0, error: null, now: new Date(Date.now() - 120_000).toISOString() });
    await testSql(store).run("INSERT INTO agent_run_cassette_entries (run_id, call_seq, server_json, entry_json) VALUES ('arun_gone', 1, '{}', '{}')");
    await recording.repair(new Date());
    expect((await store.getMcpCassette(agentRunCassetteId(run.id)))?.cassette.entries).toHaveLength(1);
    expect(await store.getAgentRun(run.id)).toMatchObject({ cassetteId: agentRunCassetteId(run.id) });
    expect(Number((await testSql(store).get<{ n: unknown }>("SELECT COUNT(*) AS n FROM agent_run_cassette_entries"))?.n)).toBe(0);
  });

  it("assembles on the repair sweep a cassette whose finalize failed after it was closed", async () => {
    const { store, run, scope } = await runFixture();
    let failures = 1;
    const flaky = new Proxy(store, {
      get(target, property, receiver) {
        if (property === "finalizeAgentRunCassette" && failures > 0) {
          return async () => {
            failures -= 1;
            throw new Error("database unavailable");
          };
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      }
    });
    const recording = new AgentRunRecording({ store: flaky, definitions: new MCPRegistry(), redact: (value) => value, maxBytes: 1_000_000, maxCalls: 10, log: { warn: () => undefined } });
    for (const n of [1, 2]) await recording.forCall(scope, adapter, { truncated: false }).invokeTool("echo", { n }, config, context);
    await store.endAgentRun(run.id, { status: "success", exitCode: 0, error: null, now: new Date().toISOString() });
    await recording.finalize((await store.getAgentRun(run.id))!);
    expect(await store.getMcpCassette(agentRunCassetteId(run.id))).toBeNull();
    expect(await store.readAgentRunCassetteState(run.id)).toMatchObject({ finalized: true });
    // Not yet past the grace period: left alone; then assembled.
    await recording.repair(new Date());
    expect(await store.getMcpCassette(agentRunCassetteId(run.id))).toBeNull();
    await recording.repair(new Date(Date.now() + 120_000));
    expect((await store.getMcpCassette(agentRunCassetteId(run.id)))?.cassette.entries.map((entry) => entry.seq)).toEqual([1, 2]);
    expect(await store.getAgentRun(run.id)).toMatchObject({ cassetteId: agentRunCassetteId(run.id) });
    expect(await store.listUnfinalizedAgentRuns({ endedBefore: new Date(Date.now() + 120_000).toISOString(), limit: 10 })).toEqual([]);
  });

  it("marks restored running runs that had held calls truncated", () => {
    const { rows, marked } = markRestoredAgentRuns([
      { id: "a", status: "running", cassette_seq: 3, replay_answered: 0, truncated: 0 },
      { id: "b", status: "running", cassette_seq: 0, replay_answered: 2, truncated: 0 },
      { id: "c", status: "running", cassette_seq: 0, replay_answered: 0, truncated: 0 },
      { id: "d", status: "success", cassette_seq: 4, replay_answered: 0, truncated: 0 }
    ]);
    expect(marked).toBe(2);
    expect(rows.map((row) => row.truncated)).toEqual([1, 1, 0, 0]);
  });

  it("shows a running run's cassette as it stands", async () => {
    const { run, scope, recorder, store } = await runFixture();
    await recorder().forCall(scope, adapter, { truncated: false }).invokeTool("echo", { n: 1 }, config, context);
    expect(await assembleAgentRunCassette(store, run)).toMatchObject({ entries: [{ seq: 1, args: { n: 1 } }], truncated: false });
    expect(await store.getMcpCassette(agentRunCassetteId(run.id))).toBeNull();
  });

  it("restarts a run's idle clock when a call starts", async () => {
    const { store, run, scope, recorder } = await runFixture();
    await testSql(store).run("UPDATE agent_runs SET last_seen_at = ? WHERE id = ?", "2000-01-01T00:00:00.000Z", run.id);
    await recorder().begin(scope);
    expect(Date.parse((await store.getAgentRun(run.id))!.lastSeenAt!)).toBeGreaterThan(Date.now() - 60_000);
  });

  it("joins key runs only on toolsets of the agent's project, and asks nothing while no link records runs", async () => {
    const { store } = await runFixture();
    const recording = new AgentRunRecording({ store, definitions: new MCPRegistry(), redact: (value) => value, maxBytes: 1_000_000, maxCalls: 10, log: { warn: () => undefined } });
    const now = new Date();
    expect(await recording.runForKey({ clientId: "cli_1", key: "k", via: "header", toolsetProjectId: "default", now })).toBeNull();
    await store.linkExternalAgentClient({ agentId: "agt_1", clientId: "cli_1", recordRuns: true, createdBy: null, now: now.toISOString() });
    // Cached "no link records runs" until invalidated (or the TTL passes).
    expect(await recording.runForKey({ clientId: "cli_1", key: "k", via: "header", toolsetProjectId: "default", now })).toBeNull();
    recording.invalidateLinks();
    expect(await recording.runForKey({ clientId: "cli_1", key: "k", via: "header", toolsetProjectId: "proj-b", now })).toBeNull();
    const joined = await recording.runForKey({ clientId: "cli_1", key: "k", via: "header", toolsetProjectId: "default", now });
    expect(joined).toMatchObject({ projectId: "default", via: "header", run: { agentId: "agt_1", kind: "record" } });
  });

  it("takes printable run keys up to 200 characters and hashes session keys apart from header keys", () => {
    expect(normalizeAgentRunKey("  build-42 ")).toBe("build-42");
    expect(normalizeAgentRunKey("")).toBeNull();
    expect(normalizeAgentRunKey("a\nb")).toBeNull();
    expect(normalizeAgentRunKey("\u0000session\u0000abc")).toBeNull();
    expect(normalizeAgentRunKey("x".repeat(201))).toBeNull();
    expect(normalizeAgentRunKey(42)).toBeNull();
    expect(agentRunKeyHash("abc", "header")).not.toBe(agentRunKeyHash("abc", "session"));
    // The prefix the session domain used before cannot reach it from a header any more.
    expect(agentRunKeyHash("mcp-session:abc", "header")).not.toBe(agentRunKeyHash("abc", "session"));
    expect(agentRunKeyHash("abc", "header")).toMatch(/^[0-9a-f]{64}$/);
  });
});
