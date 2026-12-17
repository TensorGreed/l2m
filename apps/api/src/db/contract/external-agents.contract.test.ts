/**
 * v86 — store contract: external agents, their client links, agent runs and run tokens, the agent subject on golden
 * runs, golden sets and jobs, and the agent run id on gateway tool calls. On both stores.
 */
import { afterEach, describe, expect, it } from "vitest";
import type { Store } from "../store.js";
import { createTestStore, describeStoreContract, openTestStoreTwin, testPostgresUrl, type TestStore } from "../../test-support/test-store.js";
import { testSql } from "../../test-support/test-sql.js";
import { pruneFinishedAgentRuns } from "../../services/retention-service.js";

const T0 = "2026-12-17T10:00:00.000Z";
const T1 = "2026-12-17T10:05:00.000Z";
const T2 = "2026-12-17T11:00:00.000Z";
const T3 = "2026-12-17T12:00:00.000Z";

async function client(store: Store, id: string, expiresAt: string | null = null) {
  return await store.createMcpClient({ id, name: `Client ${id}`, tokenPrefix: `pre-${id}`, tokenHash: "h", toolsetIds: [], role: "operator", createdBy: null, createdByEmail: null, expiresAt });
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
      { prefix: "p1", hash: "a".repeat(64), clientId: "c1", projectId: "default", expiresAt: T2 }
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
    expect(token).toMatchObject({
      tokenHash: "a".repeat(64),
      expiresAt: T2,
      clientId: "c1",
      projectId: "default",
      linked: true,
      client: { revokedAt: null, expiresAt: null, tokenEnabled: true },
      run: { id: "run_1", status: "running" }
    });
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

  it("unlinking deletes the client's run tokens: a relink does not bring them back", async () => {
    const store = ctx.store();
    await client(store, "c1");
    await agent(store);
    await store.linkExternalAgentClient({ agentId: "agt_1", clientId: "c1", createdBy: null, now: T0 });
    await store.createAgentRun({ id: "run_1", agentId: "agt_1", clientId: "c1", kind: "record", createdBy: null, now: T0 }, { prefix: "p1", hash: "h", clientId: "c1", projectId: "default", expiresAt: T2 });
    expect(await store.findAgentRunToken("p1")).toMatchObject({ linked: true });
    expect(await store.unlinkExternalAgentClient("agt_1", "c1")).toBe(true);
    expect(await store.findAgentRunToken("p1")).toBeNull();
    await store.linkExternalAgentClient({ agentId: "agt_1", clientId: "c1", createdBy: null, now: T1 });
    expect(await store.findAgentRunToken("p1")).toBeNull();
    // The run itself stays running until it is ended or the idle sweep expires it.
    expect((await store.getAgentRun("run_1"))!.status).toBe("running");
  });

  it("a token reads its client's state: revoked, expired, token turned off, or deleted", async () => {
    const store = ctx.store();
    await client(store, "c1", T1);
    await agent(store);
    await store.linkExternalAgentClient({ agentId: "agt_1", clientId: "c1", createdBy: null, now: T0 });
    await store.createAgentRun({ id: "run_1", agentId: "agt_1", clientId: "c1", kind: "record", createdBy: null, now: T0 }, { prefix: "p1", hash: "h", clientId: "c1", projectId: "default", expiresAt: T2 });
    await store.updateMcpClientNetwork("c1", { allowedIps: [], certFingerprints: [], certSubject: null, tokenEnabled: false });
    expect((await store.findAgentRunToken("p1"))!.client).toEqual({ revokedAt: null, expiresAt: T1, tokenEnabled: false });
    await store.revokeMcpClient("c1");
    expect((await store.findAgentRunToken("p1"))!.client?.revokedAt).toBeTruthy();
    // A link to a client id that does not exist: the token reads with no client.
    await store.linkExternalAgentClient({ agentId: "agt_1", clientId: "ghost", createdBy: null, now: T0 });
    await store.createAgentRun({ id: "run_2", agentId: "agt_1", clientId: "ghost", kind: "record", createdBy: null, now: T0 }, { prefix: "p2", hash: "h", clientId: "ghost", projectId: "default", expiresAt: T2 });
    expect((await store.findAgentRunToken("p2"))!.client).toBeNull();
  });

  it("a link left to a deleted agent is free: the next link takes it", async () => {
    const store = ctx.store();
    await agent(store, "agt_1");
    // The leftover of a link that raced an agent delete (before the link insert checked the agent in one statement).
    await testSql(store).run(
      `INSERT INTO external_agent_clients (client_id, agent_id, record_runs, created_at, updated_at) VALUES ('c1', 'agt_gone', 0, '${T0}', '${T0}')`
    );
    expect(await store.findExternalAgentForClient("c1")).toBeNull();
    expect(await store.linkExternalAgentClient({ agentId: "agt_1", clientId: "c1", createdBy: null, now: T1 })).toMatchObject({ status: "linked", link: { agentId: "agt_1" } });
    // Linking to an agent that does not exist writes nothing.
    expect(await store.linkExternalAgentClient({ agentId: "agt_none", clientId: "c2", createdBy: null, now: T1 })).toEqual({ status: "agent_not_found" });
    expect(await testSql(store).all(`SELECT client_id FROM external_agent_clients WHERE client_id = 'c2'`)).toEqual([]);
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

  it("run keys: once the key's run ended or expired, the same key starts a new run", async () => {
    const store = ctx.store();
    await agent(store);
    const key = { agentId: "agt_1", clientId: "c1", runKeyHash: "n".repeat(64), createdBy: null };
    const first = await store.getOrCreateAgentRunByKey({ ...key, id: "run_n1", now: T0 });
    expect(first).toMatchObject({ created: true, run: { id: "run_n1" } });
    await store.endAgentRun("run_n1", { status: "success", exitCode: 0, error: null, now: T1 });
    const second = await store.getOrCreateAgentRunByKey({ ...key, id: "run_n2", now: T1 });
    expect(second).toMatchObject({ created: true, run: { id: "run_n2", status: "running" } });
    expect(await store.getOrCreateAgentRunByKey({ ...key, id: "run_n3", now: T1 })).toMatchObject({ created: false, run: { id: "run_n2" } });
    expect(await store.expireAgentRuns({ idleBefore: T2, now: T2 })).toMatchObject([{ id: "run_n2", status: "expired" }]);
    expect(await store.getOrCreateAgentRunByKey({ ...key, id: "run_n4", now: T3 })).toMatchObject({ created: true, run: { id: "run_n4" } });
  });

  it("expiry: idle runs without a live token end as expired; expired tokens go", async () => {
    const store = ctx.store();
    await agent(store);
    await store.createAgentRun({ id: "idle", agentId: "agt_1", clientId: "c1", kind: "record", createdBy: null, now: T0 }, { prefix: "old", hash: "h", clientId: "c1", projectId: "default", expiresAt: T1 });
    await store.createAgentRun({ id: "held", agentId: "agt_1", clientId: "c1", kind: "record", createdBy: null, now: T0 }, { prefix: "live", hash: "h", clientId: "c1", projectId: "default", expiresAt: T3 });
    await store.createAgentRun({ id: "busy", agentId: "agt_1", clientId: "c1", kind: "record", createdBy: null, now: T0 });
    await store.noteAgentRunCall("busy", { now: T2, toolCalls: 1 });
    const expired = await store.expireAgentRuns({ idleBefore: "2026-12-17T10:30:00.000Z", now: T2 });
    expect(expired.map((run) => [run.id, run.status, run.endedAt])).toEqual([["idle", "expired", T2]]);
    // A second sweep ends nothing more: each run is returned once, to the sweep that ended it.
    expect(await store.expireAgentRuns({ idleBefore: "2026-12-17T10:30:00.000Z", now: T2 })).toEqual([]);
    expect((await store.getAgentRun("idle"))!).toMatchObject({ status: "expired", endedAt: T2 });
    expect((await store.getAgentRun("held"))!.status).toBe("running");
    expect((await store.getAgentRun("busy"))!.status).toBe("running");
    expect(await store.findAgentRunToken("old")).toBeNull();
    expect(await store.findAgentRunToken("live")).not.toBeNull();
  });

  it("delete: removes runs, tokens and links, detaches tool calls; refused while golden runs, sets or jobs exist, or a hold keeps a run", async () => {
    const store = ctx.store();
    await agent(store);
    await store.linkExternalAgentClient({ agentId: "agt_1", clientId: "c1", createdBy: null, now: T0 });
    await store.createAgentRun({ id: "run_1", agentId: "agt_1", clientId: "c1", kind: "record", createdBy: null, now: T0 }, { prefix: "p1", hash: "h", clientId: "c1", projectId: "default", expiresAt: T2 });
    await store.insertMcpToolCall({
      id: "call_1", executionId: "gw_1", workflowId: "", nodeId: "", registryServerId: null, adapterId: "mock", toolName: "read", startedAt: T0, durationMs: 1, ok: true,
      error: null, turnInputTokens: null, turnOutputTokens: null, estimatedCostUsd: null, source: "gateway", clientId: "c1", agentRunId: "run_1"
    });
    await store.createEvalDataset({ id: "set_1", name: "Agent set", projectId: "default", agentId: "agt_1" });
    expect(await store.deleteExternalAgent("agt_1")).toEqual({ status: "in_use", goldenRuns: 0, goldenSets: 1, replayJobs: 0 });
    expect(await store.getExternalAgent("agt_1")).not.toBeNull();
    await store.deleteEvalDataset("set_1");
    // A replay job whose golden set is gone still names the agent.
    await store.createEvalRun({ id: "job_1", datasetId: "set_gone", workflowId: "", kind: "replay", agentId: "agt_1" });
    expect(await store.deleteExternalAgent("agt_1")).toEqual({ status: "in_use", goldenRuns: 0, goldenSets: 0, replayJobs: 1 });
    await testSql(store).run(`DELETE FROM eval_runs WHERE id = 'job_1'`);
    // A legal hold on the agent's project keeps its runs, and so the agent.
    await store.placeLegalHold({
      id: "hold_1", name: "Matter", reason: "Litigation", matterRef: null, scopeType: "project", scopeId: "default", endsAt: null, createdBy: "a@example.com", createdAt: T0, items: []
    });
    expect(await store.deleteExternalAgent("agt_1")).toEqual({ status: "held", holds: [{ id: "hold_1", name: "Matter" }] });
    await store.releaseLegalHold({ id: "hold_1", releasedBy: "a@example.com", reason: "Settled", releasedAt: T1 });
    expect(await store.deleteExternalAgent("agt_1")).toEqual({ status: "deleted", runs: 1 });
    expect(await store.getAgentRun("run_1")).toBeNull();
    expect(await store.findAgentRunToken("p1")).toBeNull();
    expect(await store.findExternalAgentForClient("c1")).toBeNull();
    // The tool-call row stays, under its own retention, no longer pointing at the deleted run.
    expect(await store.listMcpToolCallsForAgentRun("run_1")).toEqual([]);
    expect((await store.listMcpToolCallsForClient("c1", T0)).map((call) => call.id)).toContain("call_1");
    expect(await store.deleteExternalAgent("agt_1")).toEqual({ status: "not_found" });
  });

  it("data-subject erasure and retention: an agent run is erased with its token and a tombstone; finished runs age out, held ones stay", async () => {
    const store = ctx.store();
    await agent(store);
    await store.createAgentRun({ id: "run_e", agentId: "agt_1", clientId: "c1", kind: "record", input: { email: "x" }, createdBy: null, now: T0 }, { prefix: "pe", hash: "h", clientId: "c1", projectId: "default", expiresAt: T2 });
    const erased = await store.deleteSubjectRow("agent_run", "run_e", { requestId: "req_1", erasedAt: T1 });
    expect(erased).toMatchObject({ deleted: true, cascaded: [] });
    expect(await store.getAgentRun("run_e")).toBeNull();
    expect(await store.findAgentRunToken("pe")).toBeNull();
    expect(await testSql(store).all(`SELECT kind, row_id FROM erasure_tombstones WHERE row_id = 'run_e'`)).toEqual([{ kind: "agent_run", row_id: "run_e" }]);
    expect(await store.deleteSubjectRow("agent_run", "run_e")).toMatchObject({ deleted: false });

    await store.createAgentRun({ id: "run_old", agentId: "agt_1", clientId: "c1", kind: "record", createdBy: null, now: "2001-01-01T00:00:00.000Z" });
    await store.endAgentRun("run_old", { status: "success", exitCode: 0, error: null, now: "2001-01-01T00:01:00.000Z" });
    await store.createAgentRun({ id: "run_live", agentId: "agt_1", clientId: "c1", kind: "record", createdBy: null, now: "2001-01-01T00:00:00.000Z" });
    await store.createAgentRun({ id: "run_new", agentId: "agt_1", clientId: "c1", kind: "record", createdBy: null, now: T0 });
    await store.endAgentRun("run_new", { status: "success", exitCode: 0, error: null, now: T1 });
    await store.placeLegalHold({
      id: "hold_r", name: "Matter", reason: "Litigation", matterRef: null, scopeType: "project", scopeId: "default", endsAt: null, createdBy: "a@example.com", createdAt: T0, items: []
    });
    expect(await store.deleteSubjectRow("agent_run", "run_old")).toMatchObject({ deleted: false, heldBy: [{ id: "hold_r" }] });
    expect(await pruneFinishedAgentRuns(store, "2020-01-01T00:00:00.000Z")).toBe(0);
    await store.releaseLegalHold({ id: "hold_r", releasedBy: "a@example.com", reason: "Settled", releasedAt: T1 });
    expect(await pruneFinishedAgentRuns(store, "2020-01-01T00:00:00.000Z")).toBe(1);
    expect((await store.listAgentRuns({ agentId: "agt_1" })).items.map((run) => run.id).sort()).toEqual(["run_live", "run_new"]);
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
    // Every list without an agent sees workflow rows only; a fetch by id finds either.
    expect((await store.listEvalDatasets()).map((d) => d.id)).toEqual(["set_wf"]);
    expect((await store.listEvalDatasets({ projectId: "default" })).map((d) => d.id)).toEqual(["set_wf"]);

    await store.createEvalRun({ id: "job_wf", datasetId: "set_wf", workflowId: "wf_1", kind: "replay" });
    await store.createEvalRun({ id: "job_ag", datasetId: "set_ag", workflowId: "", kind: "replay", agentId: "agt_1" });
    expect(await store.getEvalRun("job_wf")).not.toHaveProperty("subjectKind");
    expect(await store.getEvalRun("job_ag")).toMatchObject({ subjectKind: "agent", agentId: "agt_1", workflowId: "" });
    expect((await store.listEvalRuns({ agentId: "agt_1" })).map((r) => r.id)).toEqual(["job_ag"]);
    // Interrupted-run recovery lists queued and running jobs: never an agent's (the CLI drives those).
    expect((await store.listEvalRuns({ statuses: ["queued", "running"] })).map((r) => r.id)).toEqual(["job_wf"]);
    expect((await store.listEvalRuns()).map((r) => r.id)).toEqual(["job_wf"]);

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
    // The admin list of golden runs: workflow golden runs only.
    expect(await store.listReplayRecordings({ status: "golden" })).toMatchObject({ total: 1, items: [{ id: "rec_wf" }] });
    expect((await store.listReplayRecordings()).items.map((r) => r.id)).toEqual(["rec_wf"]);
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

/**
 * Two API instances (two pools on one Postgres database): the run key and the idle sweep decide in the database, so
 * both instances join one run, and each expired run is returned to exactly one sweep. SQLite has one process.
 */
describe.skipIf(!testPostgresUrl())("external agents across two instances [postgres]", () => {
  const opened: TestStore[] = [];
  const twins: Store[] = [];
  afterEach(async () => {
    for (const twin of twins.splice(0)) await twin.close().catch(() => undefined);
    for (const test of opened.splice(0)) await test.cleanup().catch(() => undefined);
  }, 60_000);

  it("one run per key from both instances, and each expired run goes to one sweep", async () => {
    const first = await createTestStore({ kind: "postgres" });
    opened.push(first);
    const second = await openTestStoreTwin(first);
    twins.push(second);
    await agent(first.store);
    const stores = [first.store, second];
    const joined = await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        stores[index % 2]!.getOrCreateAgentRunByKey({ id: `run_t${index}`, agentId: "agt_1", clientId: "c1", runKeyHash: "t".repeat(64), createdBy: null, now: T0 })
      )
    );
    expect(new Set(joined.map((r) => r.run.id)).size).toBe(1);
    expect(joined.filter((r) => r.created)).toHaveLength(1);

    for (let index = 0; index < 6; index += 1) {
      await first.store.createAgentRun({ id: `idle_${index}`, agentId: "agt_1", clientId: "c1", kind: "record", createdBy: null, now: T0 });
    }
    const sweeps = await Promise.all(stores.map((store) => store.expireAgentRuns({ idleBefore: T2, now: T2 })));
    const ids = sweeps.flat().map((run) => run.id).sort();
    // Every idle run (and the key's run) exactly once across both sweeps.
    expect(ids).toEqual([...Array.from({ length: 6 }, (_, index) => `idle_${index}`), joined[0]!.run.id].sort());
  }, 60_000);
});
