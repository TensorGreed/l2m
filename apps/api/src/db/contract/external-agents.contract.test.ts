/**
 * v86 — store contract: external agents, their client links, agent runs and run tokens, the agent subject on golden
 * runs, golden sets and jobs, and the agent run id on gateway tool calls. On both stores.
 */
import { expect, it } from "vitest";
import type { Store } from "../store.js";
import { describeStoreContract } from "../../test-support/test-store.js";

const T0 = "2026-12-17T10:00:00.000Z";
const T1 = "2026-12-17T10:05:00.000Z";
const T2 = "2026-12-17T11:00:00.000Z";
const T3 = "2026-12-17T12:00:00.000Z";

async function client(store: Store, id: string) {
  return await store.createMcpClient({ id, name: `Client ${id}`, tokenPrefix: `pre-${id}`, tokenHash: "h", toolsetIds: [], role: "operator", createdBy: null, createdByEmail: null, expiresAt: null });
}

async function agent(store: Store, id = "agt_1", projectId = "default") {
  return await store.createExternalAgent({ id, name: `Agent ${id}`, description: null, projectId, createdBy: "builder@example.com", now: T0 });
}

describeStoreContract("store contract: external agents", (ctx) => {
  it("agents: create, list by project and name, update, get", async () => {
    const store = ctx.store();
    const created = await agent(store, "agt_b");
    expect(created).toEqual({
      id: "agt_b",
      name: "Agent agt_b",
      description: null,
      projectId: "default",
      createdBy: "builder@example.com",
      createdAt: T0,
      updatedAt: T0,
      clients: []
    });
    await agent(store, "agt_a", "other");
    expect((await store.listExternalAgents()).map((a) => a.id)).toEqual(["agt_a", "agt_b"]);
    expect((await store.listExternalAgents({ projectIds: ["default"] })).map((a) => a.id)).toEqual(["agt_b"]);
    expect(await store.listExternalAgents({ projectIds: [] })).toEqual([]);
    const updated = await store.updateExternalAgent("agt_b", { name: "Renamed", description: "Does things" }, T1);
    expect(updated).toMatchObject({ name: "Renamed", description: "Does things", updatedAt: T1, createdAt: T0 });
    expect(await store.updateExternalAgent("missing", { name: "x" }, T1)).toBeNull();
    expect(await store.getExternalAgent("missing")).toBeNull();
  });

  it("client links: one agent per client, record setting, unlink, lookup by client", async () => {
    const store = ctx.store();
    await client(store, "c1");
    await agent(store, "agt_1");
    await agent(store, "agt_2");
    const linked = await store.linkExternalAgentClient({ agentId: "agt_1", clientId: "c1", createdBy: "b@example.com", now: T0 });
    expect(linked).toEqual({
      status: "linked",
      link: { agentId: "agt_1", clientId: "c1", clientName: "Client c1", recordRuns: false, createdBy: "b@example.com", createdAt: T0, updatedAt: T0 }
    });
    expect(await store.linkExternalAgentClient({ agentId: "agt_2", clientId: "c1", createdBy: null, now: T1 })).toEqual({ status: "taken", agentId: "agt_1" });
    expect(await store.linkExternalAgentClient({ agentId: "nope", clientId: "c1", createdBy: null, now: T1 })).toEqual({ status: "agent_not_found" });
    const again = await store.linkExternalAgentClient({ agentId: "agt_1", clientId: "c1", recordRuns: true, createdBy: null, now: T1 });
    expect(again).toMatchObject({ status: "linked", link: { recordRuns: true, updatedAt: T1, createdAt: T0 } });
    // A link to a client that does not exist (yet) reads with no name.
    await store.linkExternalAgentClient({ agentId: "agt_1", clientId: "ghost", createdBy: null, now: T1 });
    expect((await store.getExternalAgent("agt_1"))!.clients.map((l) => [l.clientId, l.clientName])).toEqual([
      ["c1", "Client c1"],
      ["ghost", null]
    ]);
    const found = await store.findExternalAgentForClient("c1");
    expect(found?.agent.id).toBe("agt_1");
    expect(found?.recordRuns).toBe(true);
    expect(await store.findExternalAgentForClient("c-none")).toBeNull();
    expect(await store.unlinkExternalAgentClient("agt_2", "c1")).toBe(false);
    expect(await store.unlinkExternalAgentClient("agt_1", "c1")).toBe(true);
    expect(await store.findExternalAgentForClient("c1")).toBeNull();
  });

  it("runs: create with a token, find the token, note calls, end once, list", async () => {
    const store = ctx.store();
    await client(store, "c1");
    await agent(store);
    await store.linkExternalAgentClient({ agentId: "agt_1", clientId: "c1", createdBy: null, now: T0 });
    const run = await store.createAgentRun(
      { id: "run_1", agentId: "agt_1", clientId: "c1", kind: "record", input: { q: "hi" }, label: "abc", createdBy: "b@example.com", now: T0 },
      { prefix: "p1", hash: "a".repeat(64), clientId: "c1", expiresAt: T2 }
    );
    expect(run).toEqual({
      id: "run_1",
      agentId: "agt_1",
      clientId: "c1",
      kind: "record",
      status: "running",
      label: "abc",
      replayJobId: null,
      replayCaseId: null,
      replayRecordingId: null,
      cassetteId: null,
      exitCode: null,
      error: null,
      toolCalls: 0,
      modelCalls: 0,
      costUsd: null,
      truncated: false,
      startedAt: T0,
      endedAt: null,
      lastSeenAt: T0,
      createdBy: "b@example.com",
      input: { q: "hi" },
      output: null
    });
    const token = await store.findAgentRunToken("p1");
    expect(token).toMatchObject({ tokenHash: "a".repeat(64), expiresAt: T2, clientId: "c1", linked: true, run: { id: "run_1", status: "running" } });
    expect(await store.findAgentRunToken("nope")).toBeNull();

    expect(await store.noteAgentRunCall("run_1", { now: T1, toolCalls: 1, costUsd: 0.25 })).toBe(true);
    expect(await store.noteAgentRunCall("run_1", { now: T1, toolCalls: 2, truncated: true })).toBe(true);
    expect(await store.setAgentRunCassette("run_1", { cassetteId: "cas_1", truncated: false })).toBe(true);
    expect(await store.getAgentRun("run_1")).toMatchObject({ toolCalls: 3, costUsd: 0.25, truncated: true, lastSeenAt: T1, cassetteId: "cas_1" });

    const ended = await store.endAgentRun("run_1", { status: "success", exitCode: 0, output: { answer: 42 }, error: null, now: T2 });
    expect(ended).toMatchObject({ status: "ended", run: { status: "success", exitCode: 0, output: { answer: 42 }, endedAt: T2 } });
    // Ending removes the run's tokens; a second end changes nothing; a call after the end is not counted.
    expect(await store.findAgentRunToken("p1")).toBeNull();
    expect(await store.endAgentRun("run_1", { status: "error", exitCode: 1, error: "late", now: T3 })).toMatchObject({ status: "not_running", run: { status: "success" } });
    expect(await store.noteAgentRunCall("run_1", { now: T3, toolCalls: 1 })).toBe(false);
    expect(await store.endAgentRun("missing", { status: "error", exitCode: 1, error: null, now: T3 })).toEqual({ status: "not_found" });

    await store.createAgentRun({ id: "run_2", agentId: "agt_1", clientId: "c1", kind: "replay", replayJobId: "job_1", replayCaseId: "case_1", replayRecordingId: "rec_1", createdBy: null, now: T1 });
    const all = await store.listAgentRuns({ agentId: "agt_1" });
    expect(all.total).toBe(2);
    expect(all.items.map((r) => r.id)).toEqual(["run_2", "run_1"]);
    expect(all.items[0]).not.toHaveProperty("input");
    expect((await store.listAgentRuns({ agentId: "agt_1", kind: "replay", replayJobId: "job_1" })).items).toMatchObject([
      { id: "run_2", replayJobId: "job_1", replayCaseId: "case_1", replayRecordingId: "rec_1" }
    ]);
    expect((await store.listAgentRuns({ agentId: "agt_1", status: "success" })).items.map((r) => r.id)).toEqual(["run_1"]);
    expect((await store.listAgentRuns({ agentId: "agt_1", limit: 1, offset: 1 })).items.map((r) => r.id)).toEqual(["run_1"]);
  });

  it("a token whose client was unlinked reads as not linked", async () => {
    const store = ctx.store();
    await agent(store);
    await store.linkExternalAgentClient({ agentId: "agt_1", clientId: "c1", createdBy: null, now: T0 });
    await store.createAgentRun({ id: "run_1", agentId: "agt_1", clientId: "c1", kind: "record", createdBy: null, now: T0 }, { prefix: "p1", hash: "h", clientId: "c1", expiresAt: T2 });
    await store.unlinkExternalAgentClient("agt_1", "c1");
    expect(await store.findAgentRunToken("p1")).toMatchObject({ linked: false });
  });

  it("run keys: one run per client and key, from concurrent callers", async () => {
    const store = ctx.store();
    await agent(store);
    const results = await Promise.all(
      Array.from({ length: 5 }, (_, index) =>
        store.getOrCreateAgentRunByKey({ id: `run_k${index}`, agentId: "agt_1", clientId: "c1", runKeyHash: "k".repeat(64), createdBy: null, now: T0 })
      )
    );
    expect(new Set(results.map((r) => r.run.id)).size).toBe(1);
    expect(results.filter((r) => r.created)).toHaveLength(1);
    const other = await store.getOrCreateAgentRunByKey({ id: "run_other", agentId: "agt_1", clientId: "c2", runKeyHash: "k".repeat(64), createdBy: null, now: T0 });
    expect(other).toMatchObject({ created: true, run: { id: "run_other", kind: "record", status: "running" } });
  });

  it("expiry: idle runs without a live token end as expired; expired tokens go", async () => {
    const store = ctx.store();
    await agent(store);
    await store.createAgentRun({ id: "idle", agentId: "agt_1", clientId: "c1", kind: "record", createdBy: null, now: T0 }, { prefix: "old", hash: "h", clientId: "c1", expiresAt: T1 });
    await store.createAgentRun({ id: "held", agentId: "agt_1", clientId: "c1", kind: "record", createdBy: null, now: T0 }, { prefix: "live", hash: "h", clientId: "c1", expiresAt: T3 });
    await store.createAgentRun({ id: "busy", agentId: "agt_1", clientId: "c1", kind: "record", createdBy: null, now: T0 });
    await store.noteAgentRunCall("busy", { now: T2, toolCalls: 1 });
    expect(await store.expireAgentRuns({ idleBefore: "2026-12-17T10:30:00.000Z", now: T2 })).toBe(1);
    expect((await store.getAgentRun("idle"))!).toMatchObject({ status: "expired", endedAt: T2 });
    expect((await store.getAgentRun("held"))!.status).toBe("running");
    expect((await store.getAgentRun("busy"))!.status).toBe("running");
    expect(await store.findAgentRunToken("old")).toBeNull();
    expect(await store.findAgentRunToken("live")).not.toBeNull();
  });

  it("delete: removes runs, tokens and links; refused while golden runs or sets of the agent exist", async () => {
    const store = ctx.store();
    await agent(store);
    await store.linkExternalAgentClient({ agentId: "agt_1", clientId: "c1", createdBy: null, now: T0 });
    await store.createAgentRun({ id: "run_1", agentId: "agt_1", clientId: "c1", kind: "record", createdBy: null, now: T0 }, { prefix: "p1", hash: "h", clientId: "c1", expiresAt: T2 });
    await store.createEvalDataset({ id: "set_1", name: "Agent set", projectId: "default", agentId: "agt_1" });
    expect(await store.deleteExternalAgent("agt_1")).toEqual({ status: "in_use", goldenRuns: 0, goldenSets: 1 });
    expect(await store.getExternalAgent("agt_1")).not.toBeNull();
    await store.deleteEvalDataset("set_1");
    expect(await store.deleteExternalAgent("agt_1")).toEqual({ status: "deleted", runs: 1 });
    expect(await store.getAgentRun("run_1")).toBeNull();
    expect(await store.findAgentRunToken("p1")).toBeNull();
    expect(await store.findExternalAgentForClient("c1")).toBeNull();
    expect(await store.deleteExternalAgent("agt_1")).toEqual({ status: "not_found" });
  });

  it("subject columns: agent golden sets, jobs and golden runs carry the agent; workflow rows are unchanged", async () => {
    const store = ctx.store();
    await store.createEvalDataset({ id: "set_wf", name: "WF set", projectId: "default", workflowId: "wf_1" });
    await store.createEvalDataset({ id: "set_ag", name: "Agent set", projectId: "default", agentId: "agt_1" });
    const wfSet = await store.getEvalDataset("set_wf");
    expect(wfSet).not.toHaveProperty("subjectKind");
    expect(wfSet).not.toHaveProperty("agentId");
    expect(await store.getEvalDataset("set_ag")).toMatchObject({ subjectKind: "agent", agentId: "agt_1", workflowId: null });
    expect((await store.listEvalDatasets({ agentId: "agt_1" })).map((d) => d.id)).toEqual(["set_ag"]);

    await store.createEvalRun({ id: "job_wf", datasetId: "set_wf", workflowId: "wf_1", kind: "replay" });
    await store.createEvalRun({ id: "job_ag", datasetId: "set_ag", workflowId: "", kind: "replay", agentId: "agt_1" });
    expect(await store.getEvalRun("job_wf")).not.toHaveProperty("subjectKind");
    expect(await store.getEvalRun("job_ag")).toMatchObject({ subjectKind: "agent", agentId: "agt_1", workflowId: "" });
    expect((await store.listEvalRuns({ agentId: "agt_1" })).map((r) => r.id)).toEqual(["job_ag"]);

    const base = {
      projectId: "default",
      notes: null,
      sourceExecutionId: null,
      sourceTriggerType: null,
      sourceStatus: "success",
      workflowSavedVersion: null,
      inputJson: "{}",
      factsJson: "{}",
      mcpCassetteJson: null,
      capabilities: { mcp: "none" as const, models: "live" as const, memory: "empty" as const, workflowSource: "captured" as const },
      bytes: 10,
      truncated: false,
      createdAt: T0,
      createdBy: null
    };
    await store.saveReplayRecording({ ...base, id: "rec_wf", workflowId: "wf_1", name: "WF run", workflowHash: "h", capturedWorkflowJson: "{}", nodeOutputsJson: "{}" });
    const saved = await store.saveReplayRecording({ ...base, id: "rec_ag", workflowId: "", name: "Agent run", workflowHash: "", capturedWorkflowJson: "{}", nodeOutputsJson: "{}", agentId: "agt_1" });
    expect(saved).toMatchObject({ subjectKind: "agent", agentId: "agt_1", workflowId: "" });
    expect(await store.getReplayRecordingSummary("rec_wf")).not.toHaveProperty("subjectKind");
    expect((await store.listReplayRecordings({ agentId: "agt_1" })).items.map((r) => r.id)).toEqual(["rec_ag"]);
    expect(await store.getReplayRecording("rec_ag")).toMatchObject({ subjectKind: "agent", agentId: "agt_1" });
  });

  it("tool calls: the agent run id is written and read back only when set", async () => {
    const store = ctx.store();
    const call = {
      executionId: "gw_1",
      workflowId: "",
      nodeId: "",
      registryServerId: null,
      adapterId: "mock",
      toolName: "read",
      startedAt: T0,
      durationMs: 1,
      ok: true,
      error: null,
      turnInputTokens: null,
      turnOutputTokens: null,
      estimatedCostUsd: null,
      source: "gateway" as const,
      clientId: "c1"
    };
    await store.insertMcpToolCall({ ...call, id: "call_plain" });
    await store.insertMcpToolCall({ ...call, id: "call_run", agentRunId: "run_1", startedAt: T1 });
    const forRun = await store.listMcpToolCallsForAgentRun("run_1");
    expect(forRun.map((c) => [c.id, c.agentRunId])).toEqual([["call_run", "run_1"]]);
    const plain = (await store.listMcpToolCallsForClient("c1", T0)).find((c) => c.id === "call_plain");
    expect(plain).toBeDefined();
    expect(plain).not.toHaveProperty("agentRunId");
  });
});
