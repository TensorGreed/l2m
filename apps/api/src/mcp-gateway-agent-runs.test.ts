/**
 * v86 — CI for any agent at the MCP gateway (lane s2): which run a call belongs to (run token, `L2M-Run-Id` header,
 * `params._meta["l2m/run"]`, legacy session), recording of server and workflow tools into the run's cassette
 * (scrubbed, limited, tagged), run tokens limited to the agent's project, replay runs answered from the golden run's
 * cassette (strict, lenient, misses, approvals replayed, workflow tools never run), the idle sweep, and nothing new
 * written or answered differently while no agent records. Runs on the store TEST_STORE names (SQLite by default; the
 * Postgres suite runs it again). Two API instances on one Postgres database: see the last block.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import type { AgentRunDetail, AgentRunStartResponse, ExternalAgent, McpCassette, McpClient, McpToolset, Workflow } from "@ai-orchestrator/shared";
import { createApp } from "./app.js";
import { parseConfig, type AppConfig } from "./config.js";
import type { Store } from "./db/store.js";
import type { PostgresStore } from "./db/postgres-store.js";
import { AppLifecycle } from "./services/app-lifecycle.js";
import { AuthService } from "./services/auth-service.js";
import { SecretService } from "./services/secret-service.js";
import { mintAgentRunToken } from "./services/agent-run-tokens.js";
import { agentRunCassetteId, readAgentRunReplayMisses, readAgentRunReplayReport } from "./services/agent-run-recording.js";
import { createTestStore, noticePostgresSkipped, openTestStore, openTestStoreTwin, testPostgresUrl, type TestStore } from "./test-support/test-store.js";
import { testSql } from "./test-support/test-sql.js";

const MODERN = "2026-07-28";
const META = {
  "io.modelcontextprotocol/protocolVersion": MODERN,
  "io.modelcontextprotocol/clientCapabilities": {},
  "io.modelcontextprotocol/clientInfo": { name: "agent", version: "1" }
};

interface Context {
  app: FastifyInstance;
  store: Store;
  config: AppConfig;
  tempDir: string;
  cookie: string;
}

const contexts: Context[] = [];

afterEach(async () => {
  while (contexts.length > 0) {
    const context = contexts.pop()!;
    await context.app.close();
    try {
      await context.store.close();
    } catch {
      // Already closed by the app shutdown hooks.
    }
    fs.rmSync(context.tempDir, { recursive: true, force: true });
  }
});

async function createContext(env: Record<string, string> = {}): Promise<Context> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ao-gw-agent-runs-"));
  const store = await openTestStore(path.join(tempDir, "orchestrator.db"));
  await store.ensureDefaultProject();
  await store.upsertProject({ id: "proj-b", name: "Project B", createdBy: "ana" });
  const config = parseConfig({
    LOG_LEVEL: "fatal",
    SEED_SAMPLE_WORKFLOWS: "false",
    SECRET_MASTER_KEY_BASE64: crypto.randomBytes(32).toString("base64"),
    COOKIE_SECURE: "false",
    RATE_LIMIT_ENABLED: "false",
    MCP_PROBE_INTERVAL_MS: "0",
    GIT_SYNC_WORKDIR: path.join(tempDir, "sync"),
    MCP_GATEWAY_MODERN_PROTOCOL: "on",
    ...env
  });
  const authService = new AuthService(store, config.SESSION_TTL_HOURS);
  const app = await createApp(config, store, new SecretService(store, config.SECRET_MASTER_KEY_BASE64), authService);
  await app.ready();
  const email = "admin@example.com";
  const password = "admin-Pass-123!";
  await authService.register({ email, password, role: "admin" });
  const login = await app.inject({ method: "POST", url: "/api/auth/login", payload: { email, password } });
  const cookie = String([login.headers["set-cookie"]].flat().find((value) => String(value).startsWith(`${config.SESSION_COOKIE_NAME}=`))).split(";")[0]!;
  const context = { app, store, config, tempDir, cookie };
  contexts.push(context);
  return context;
}

async function api<T = Record<string, unknown>>(context: Pick<Context, "app" | "cookie">, method: "GET" | "POST" | "PUT" | "DELETE" | "PATCH", url: string, payload?: unknown) {
  const response = await context.app.inject({ method, url, headers: { cookie: context.cookie }, ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}) });
  return { status: response.statusCode, body: (response.body ? response.json() : {}) as T, raw: response.body };
}

function echoWorkflow(id: string): Workflow {
  return {
    id,
    name: "Echo workflow",
    schemaVersion: "1.0.0",
    workflowVersion: 1,
    projectId: "default",
    nodes: [
      {
        id: "trigger",
        type: "mcp_server_trigger",
        name: "Trigger",
        position: { x: 0, y: 0 },
        config: { path: `${id}-path`, toolName: "echo_workflow", toolDescription: "Echo", inputSchema: { type: "object", properties: { text: { type: "string" } } }, authMode: "public" }
      },
      { id: "out", type: "output", name: "Out", position: { x: 400, y: 0 }, config: { outputKey: "result", responseTemplate: "answered:{{text}}" } }
    ],
    edges: [{ id: "e-out", source: "trigger", target: "out" }]
  };
}

interface Fixture extends Context {
  toolset: McpToolset;
  otherToolset: McpToolset;
  serverId: string;
  /** A client of both toolsets (default project and proj-b), linked to `agent`. */
  client: McpClient;
  token: string;
  /** A client with no agent. */
  plain: { client: McpClient; token: string };
  agent: ExternalAgent;
}

async function fixture(options: { env?: Record<string, string>; recordRuns?: boolean } = {}): Promise<Fixture> {
  const context = await createContext(options.env);
  const server = await api<{ server: { id: string } }>(context, "POST", "/api/mcp/servers", { name: "Mock", adapterId: "mock-mcp", probeEnabled: false });
  expect(server.status, server.raw).toBe(201);
  const serverId = server.body.server.id;
  expect((await api(context, "POST", `/api/mcp/servers/${serverId}/probe`)).status).toBe(200);
  await context.store.upsertWorkflow(echoWorkflow("wf-echo"), { createdBy: null });
  const toolset = await api<{ toolset: McpToolset }>(context, "POST", "/api/mcp/toolsets", {
    name: "Main",
    projectId: "default",
    members: [
      { kind: "workflow", workflowId: "wf-echo" },
      { kind: "server", serverId }
    ]
  });
  expect(toolset.status, toolset.raw).toBe(201);
  const other = await api<{ toolset: McpToolset }>(context, "POST", "/api/mcp/toolsets", { name: "Other", projectId: "proj-b", members: [{ kind: "server", serverId }] });
  expect(other.status, other.raw).toBe(201);
  const client = await api<{ client: McpClient; token: string }>(context, "POST", "/api/mcp/clients", {
    name: "CI agent",
    toolsetIds: [toolset.body.toolset.id, other.body.toolset.id],
    role: "builder"
  });
  expect(client.status, client.raw).toBe(201);
  const plain = await api<{ client: McpClient; token: string }>(context, "POST", "/api/mcp/clients", { name: "Plain", toolsetIds: [toolset.body.toolset.id], role: "builder" });
  const agent = await api<ExternalAgent>(context, "POST", "/api/agents", { name: "Support bot", projectId: "default" });
  expect(agent.status, agent.raw).toBe(201);
  const link = await api(context, "PUT", `/api/agents/${agent.body.id}/clients/${client.body.client.id}`, { recordRuns: options.recordRuns ?? false });
  expect(link.status, link.raw).toBe(201);
  return { ...context, toolset: toolset.body.toolset, otherToolset: other.body.toolset, serverId, client: client.body.client, token: client.body.token, plain: plain.body, agent: agent.body };
}

async function startRun(f: Fixture, input?: unknown): Promise<AgentRunStartResponse> {
  const started = await api<AgentRunStartResponse>(f, "POST", `/api/agents/${f.agent.id}/runs`, { clientId: f.client.id, ...(input !== undefined ? { input } : {}) });
  expect(started.status, started.raw).toBe(201);
  return started.body;
}

function modern(app: FastifyInstance, slug: string, token: string, name: string, args: Record<string, unknown>, extra: { headers?: Record<string, string>; meta?: Record<string, unknown> } = {}) {
  return app.inject({
    method: "POST",
    url: `/mcp/${slug}`,
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
      "mcp-protocol-version": MODERN,
      "mcp-method": "tools/call",
      "mcp-name": name,
      ...(extra.headers ?? {})
    },
    payload: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args, _meta: { ...META, ...(extra.meta ?? {}) } } })
  });
}

async function openSession(app: FastifyInstance, slug: string, token: string): Promise<string> {
  const response = await app.inject({
    method: "POST",
    url: `/mcp/${slug}`,
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}` },
    payload: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "raw", version: "1" } } })
  });
  expect(response.statusCode, response.body).toBe(200);
  return String(response.headers["mcp-session-id"]);
}

function legacy(app: FastifyInstance, slug: string, token: string, sessionId: string, name: string, args: Record<string, unknown>, id = 2) {
  return app.inject({
    method: "POST",
    url: `/mcp/${slug}`,
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}`, "mcp-session-id": sessionId },
    payload: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } })
  });
}

async function count(store: Store, table: string, where = "1 = 1", ...params: unknown[]): Promise<number> {
  const row = await testSql(store).get<{ n: unknown }>(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`, ...params);
  return Number(row?.n ?? 0);
}

async function cassetteOf(store: Store, runId: string): Promise<McpCassette> {
  const snapshot = await store.readAgentRunCassette(agentRunCassetteId(runId));
  expect(snapshot, `no cassette for ${runId}`).not.toBeNull();
  return snapshot!.cassette;
}

async function endRun(f: Fixture, runId: string): Promise<AgentRunDetail> {
  const ended = await api<AgentRunDetail>(f, "POST", `/api/agent-runs/${runId}/end`, { exitCode: 0, output: "done" });
  expect(ended.status, ended.raw).toBe(200);
  return ended.body;
}

/** A golden run of the agent whose cassette is `cassette`, and a replay run answered from it with its token. */
async function replayRunOf(f: Fixture, cassette: McpCassette, options: { mcpMode?: "strict" | "lenient"; mcpServers?: Record<string, string> } = {}) {
  const recordingId = `rec_${crypto.randomUUID()}`;
  await f.store.saveReplayRecording({
    id: recordingId,
    workflowId: "",
    projectId: "default",
    name: "Golden",
    notes: null,
    sourceExecutionId: null,
    sourceTriggerType: null,
    sourceStatus: "success",
    workflowHash: "",
    workflowSavedVersion: null,
    capturedWorkflowJson: "{}",
    inputJson: null,
    nodeOutputsJson: "{}",
    factsJson: "{}",
    mcpCassetteJson: JSON.stringify(cassette),
    capabilities: { mcp: "cassette", models: "live", memory: "empty", workflowSource: "captured" },
    bytes: 0,
    truncated: false,
    createdAt: new Date().toISOString(),
    createdBy: null,
    agentId: f.agent.id
  });
  let jobId: string | undefined;
  if (options.mcpMode || options.mcpServers) {
    jobId = `job_${crypto.randomUUID()}`;
    await f.store.createEvalRun({
      id: jobId,
      datasetId: `ds_${crypto.randomUUID()}`,
      workflowId: "",
      kind: "replay",
      status: "running",
      agentId: f.agent.id,
      options: { mcpMode: options.mcpMode ?? "strict" },
      ...(options.mcpServers ? { candidate: { mcpServers: options.mcpServers } } : {})
    });
  }
  const { token, stored } = mintAgentRunToken(f.client.id, "default", new Date(Date.now() + 3_600_000).toISOString());
  const run = await f.store.createAgentRun(
    { id: `arun_${crypto.randomUUID().slice(0, 12)}`, agentId: f.agent.id, clientId: f.client.id, kind: "replay", replayRecordingId: recordingId, ...(jobId ? { replayJobId: jobId } : {}), createdBy: null, now: new Date().toISOString() },
    stored
  );
  return { run, token };
}

const CALC = "mock__calculator";
const KB = "mock__lookup_kb";
const TIME = "mock__get_current_time";
const ECHO = "echo_workflow";

describe("MCP gateway: agent runs", () => {
  it("answers and writes exactly as before for clients that record nothing (legacy and modern)", async () => {
    const f = await fixture({ recordRuns: false });
    const tables = ["agent_runs", "mcp_cassettes", "agent_run_tokens"];
    const before = await Promise.all(tables.map((table) => count(f.store, table)));

    // Modern: a client with no agent, and the linked client that does not record runs, even with a run key.
    const plainModern = await modern(f.app, f.toolset.slug, f.plain.token, CALC, { expression: "6*7" });
    const linkedModern = await modern(f.app, f.toolset.slug, f.token, CALC, { expression: "6*7" }, { headers: { "l2m-run-id": "key-1" }, meta: { "l2m/run": "key-2" } });
    expect(plainModern.statusCode).toBe(200);
    expect(linkedModern.body).toBe(plainModern.body);
    expect(JSON.parse(plainModern.body)).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: {
        content: [{ type: "text", text: JSON.stringify({ expression: "6*7", result: 42 }, null, 2) }],
        structuredContent: { expression: "6*7", result: 42 },
        resultType: "complete",
        _meta: { "io.modelcontextprotocol/serverInfo": expect.objectContaining({ name: `l2m-${f.toolset.slug}` }) }
      }
    });

    // Legacy: sessions of both clients.
    const plainLegacy = await legacy(f.app, f.toolset.slug, f.plain.token, await openSession(f.app, f.toolset.slug, f.plain.token), CALC, { expression: "6*7" });
    const linkedLegacy = await legacy(f.app, f.toolset.slug, f.token, await openSession(f.app, f.toolset.slug, f.token), CALC, { expression: "6*7" });
    expect(plainLegacy.statusCode).toBe(200);
    expect(linkedLegacy.body).toBe(plainLegacy.body);
    expect(JSON.parse(plainLegacy.body)).toEqual({ jsonrpc: "2.0", id: 2, result: { content: [{ type: "text", text: JSON.stringify({ expression: "6*7", result: 42 }, null, 2) }], structuredContent: { expression: "6*7", result: 42 } } });

    expect(await Promise.all(tables.map((table) => count(f.store, table)))).toEqual(before);
    expect(await count(f.store, "mcp_tool_calls", "agent_run_id IS NOT NULL")).toBe(0);
    expect(await count(f.store, "mcp_tool_calls")).toBe(4);
  });

  it("records a run token's calls, server and workflow tools, on modern and legacy MCP, without changing the answers", async () => {
    const f = await fixture();
    const { run, token } = await startRun(f, { task: "sum" });
    const plain = await modern(f.app, f.toolset.slug, f.plain.token, CALC, { expression: "2+3" });
    const recorded = await modern(f.app, f.toolset.slug, token, CALC, { expression: "2+3" });
    expect(recorded.body).toBe(plain.body);
    const session = await openSession(f.app, f.toolset.slug, token);
    const viaLegacy = await legacy(f.app, f.toolset.slug, token, session, KB, { topic: "mcp" });
    expect(JSON.parse(viaLegacy.body).result.structuredContent).toMatchObject({ topic: "mcp", found: true });
    const workflow = await modern(f.app, f.toolset.slug, token, ECHO, { text: "hi" });
    expect(JSON.parse(workflow.body).result.isError, workflow.body).toBeUndefined();

    const cassette = await cassetteOf(f.store, run.id);
    expect(cassette.entries.map((entry) => [entry.seq, entry.server, entry.name])).toEqual([
      [1, `registry:${f.serverId}`, "calculator"],
      [2, `registry:${f.serverId}`, "lookup_kb"],
      [3, "registry:workflow:wf-echo", ECHO]
    ]);
    expect(cassette.entries[0]!.args).toEqual({ expression: "2+3" });
    expect(cassette.entries[0]!.result).toMatchObject({ ok: true, output: { expression: "2+3", result: 5 } });
    // A workflow tool's entry holds the MCP result the client got (D10).
    expect(cassette.entries[2]!.result).toMatchObject({ ok: true, output: { structuredContent: expect.anything() } });
    expect(cassette.gatewayRun).toEqual({ runId: run.id, kind: "record" });
    const row = await testSql(f.store).get<{ source: string; execution_id: string; project_id: string; workflow_id: string | null; call_count: unknown }>(
      "SELECT source, execution_id, project_id, workflow_id, call_count FROM mcp_cassettes WHERE id = ?",
      agentRunCassetteId(run.id)
    );
    expect(row).toMatchObject({ source: "gateway", execution_id: run.id, project_id: "default", workflow_id: null });
    expect(Number(row!.call_count)).toBe(3);

    const calls = await f.store.listMcpToolCallsForAgentRun(run.id);
    expect(calls.map((call) => call.toolName)).toEqual(["calculator", "lookup_kb", ECHO]);
    const detail = await api<AgentRunDetail>(f, "GET", `/api/agent-runs/${run.id}`);
    expect(detail.body).toMatchObject({ toolCalls: 3, cassetteId: agentRunCassetteId(run.id), truncated: false });
    expect(detail.body.lastSeenAt).not.toBeNull();

    const ended = await endRun(f, run.id);
    expect(ended).toMatchObject({ status: "success", cassetteId: agentRunCassetteId(run.id), truncated: false });
    // An ended run's token is refused like any unknown one.
    expect((await modern(f.app, f.toolset.slug, token, CALC, { expression: "1" })).statusCode).toBe(401);
  });

  it("serves a run token only on toolsets in the agent's project", async () => {
    const f = await fixture();
    const { token } = await startRun(f);
    const outside = await modern(f.app, f.otherToolset.slug, token, CALC, { expression: "1+1" });
    const missing = await modern(f.app, "no-such-toolset", token, CALC, { expression: "1+1" });
    expect(outside.statusCode).toBe(404);
    expect(outside.body).toBe(missing.body.replace("no-such-toolset", f.otherToolset.slug));
    // The client's own token still reaches it.
    expect((await modern(f.app, f.otherToolset.slug, f.token, CALC, { expression: "1+1" })).statusCode).toBe(200);
    // A token that is not a live run token reads like an invalid client token.
    const forged = await modern(f.app, f.toolset.slug, `${token.slice(0, -4)}AAAA`, CALC, { expression: "1+1" });
    expect(forged.statusCode).toBe(401);
    expect(JSON.parse(forged.body).error.message).toBe("Invalid client token.");
  });

  it("groups calls by the L2M-Run-Id header, `_meta` or the legacy session when the agent records runs", async () => {
    const f = await fixture({ recordRuns: true });
    await modern(f.app, f.toolset.slug, f.token, CALC, { expression: "1+1" }, { headers: { "l2m-run-id": "build-7" } });
    await modern(f.app, f.toolset.slug, f.token, CALC, { expression: "2+2" }, { meta: { "l2m/run": "build-7" } });
    await modern(f.app, f.toolset.slug, f.token, CALC, { expression: "3+3" }, { meta: { "l2m/run": "build-8" } });
    // Modern calls without a key are not grouped.
    await modern(f.app, f.toolset.slug, f.token, CALC, { expression: "4+4" });
    const session = await openSession(f.app, f.toolset.slug, f.token);
    await legacy(f.app, f.toolset.slug, f.token, session, CALC, { expression: "5+5" });
    await legacy(f.app, f.toolset.slug, f.token, session, CALC, { expression: "6+6" }, 3);

    const runs = (await f.store.listAgentRuns({ agentId: f.agent.id })).items;
    expect(runs).toHaveLength(3);
    const byCalls = await Promise.all(runs.map(async (run) => (await cassetteOf(f.store, run.id)).entries.map((entry) => (entry.args as { expression: string }).expression)));
    expect(byCalls.map((list) => list.join(",")).sort()).toEqual(["1+1,2+2", "3+3", "5+5,6+6"]);
    expect(runs.every((run) => run.kind === "record" && run.status === "running")).toBe(true);
    expect(await count(f.store, "mcp_tool_calls", "agent_run_id IS NULL")).toBe(1);
  });

  it("marks the run truncated past MCP_CASSETTE_MAX_CALLS and still serves every call", async () => {
    const f = await fixture({ env: { MCP_CASSETTE_MAX_CALLS: "2" } });
    const { run, token } = await startRun(f);
    for (const expression of ["1+1", "2+2", "3+3"]) {
      const response = await modern(f.app, f.toolset.slug, token, CALC, { expression });
      expect(JSON.parse(response.body).result.structuredContent.expression).toBe(expression);
    }
    const cassette = await cassetteOf(f.store, run.id);
    expect(cassette.entries).toHaveLength(2);
    expect(cassette.truncated).toBe(true);
    expect((await f.store.getAgentRun(run.id))).toMatchObject({ truncated: true, toolCalls: 3 });
    expect(await endRun(f, run.id)).toMatchObject({ truncated: true });
  });

  it("scrubs credential keys and token shapes from what it records", async () => {
    const f = await fixture();
    const { run, token } = await startRun(f);
    const leaked = "ghp_abcdefghijklmnopqrstuvwxyz0123";
    const response = await modern(f.app, f.toolset.slug, token, KB, { topic: leaked, api_key: "k-very-secret-123" });
    expect(response.statusCode).toBe(200);
    const cassette = await cassetteOf(f.store, run.id);
    const text = JSON.stringify(cassette);
    expect(text).not.toContain(leaked);
    expect(text).not.toContain("k-very-secret-123");
    expect(cassette.entries[0]!.args).toEqual({ api_key: "[REDACTED]", topic: "[REDACTED]" });
  });

  it("replays server tools from the golden cassette and never calls the server (strict: misses are counted)", async () => {
    const f = await fixture();
    const recorded = await startRun(f);
    const live = JSON.parse((await modern(f.app, f.toolset.slug, recorded.token, TIME, {})).body).result.structuredContent;
    await modern(f.app, f.toolset.slug, recorded.token, CALC, { expression: "6*7" });
    await endRun(f, recorded.run.id);
    const golden = await cassetteOf(f.store, recorded.run.id);

    const { run, token } = await replayRunOf(f, golden);
    // get_current_time answers what the recording saw: a live call would give a later time.
    const replayed = JSON.parse((await modern(f.app, f.toolset.slug, token, TIME, {})).body).result.structuredContent;
    expect(replayed).toEqual(live);
    const calc = JSON.parse((await modern(f.app, f.toolset.slug, token, CALC, { expression: "6*7" })).body);
    expect(calc.result.structuredContent).toEqual({ expression: "6*7", result: 42 });
    // Called more often than recorded, and with arguments the recording never saw: strict misses.
    const again = JSON.parse((await modern(f.app, f.toolset.slug, token, CALC, { expression: "6*7" })).body);
    expect(again.error).toMatchObject({ code: -31033, data: { gatewayError: "replay_miss", agentRunId: run.id } });
    expect(again.error.message).toMatch(/called more often than recorded/);
    const other = JSON.parse((await modern(f.app, f.toolset.slug, token, CALC, { expression: "1+1" })).body);
    expect(other.error.code).toBe(-31033);

    expect(await readAgentRunReplayMisses(f.store, run.id)).toBe(2);
    expect(await readAgentRunReplayReport(f.store, run.id)).toMatchObject({ mode: "strict", matched: 2, reused: 0, live: 0, unmatched: [{ name: "calculator" }, { name: "calculator" }] });
    const own = await cassetteOf(f.store, run.id);
    expect(own.entries).toHaveLength(4);
    expect(own.entries[2]!.error).toMatch(/^Replay miss:/);
    expect((await f.store.getAgentRun(run.id))).toMatchObject({ toolCalls: 4, cassetteId: agentRunCassetteId(run.id) });
    expect((await f.store.listMcpToolCallsForAgentRun(run.id)).map((call) => call.ok)).toEqual([true, true, false, false]);
  });

  it("replays leniently when the job says so: repeats reuse the last answer, unknown calls still miss", async () => {
    const f = await fixture();
    const recorded = await startRun(f);
    await modern(f.app, f.toolset.slug, recorded.token, CALC, { expression: "6*7" });
    await endRun(f, recorded.run.id);
    const golden = await cassetteOf(f.store, recorded.run.id);

    const { run, token } = await replayRunOf(f, golden, { mcpMode: "lenient" });
    for (let i = 0; i < 2; i += 1) {
      const answer = JSON.parse((await modern(f.app, f.toolset.slug, token, CALC, { expression: "6*7" })).body);
      expect(answer.result.structuredContent).toEqual({ expression: "6*7", result: 42 });
    }
    const unknown = JSON.parse((await modern(f.app, f.toolset.slug, token, CALC, { expression: "9-1" })).body);
    expect(unknown.error.code).toBe(-31033);
    expect(await readAgentRunReplayReport(f.store, run.id)).toMatchObject({ mode: "lenient", matched: 1, reused: 1, unmatched: [{ name: "calculator" }] });

    // A per-server strict mode wins over the job's lenient one.
    const strictServer = await replayRunOf(f, golden, { mcpMode: "lenient", mcpServers: { [f.serverId]: "strict" } });
    await modern(f.app, f.toolset.slug, strictServer.token, CALC, { expression: "6*7" });
    expect(JSON.parse((await modern(f.app, f.toolset.slug, strictServer.token, CALC, { expression: "6*7" })).body).error.code).toBe(-31033);
  });

  it("answers a workflow tool from the cassette in a replay: the workflow does not run", async () => {
    const f = await fixture();
    const recorded = await startRun(f);
    const first = JSON.parse((await modern(f.app, f.toolset.slug, recorded.token, ECHO, { text: "hi" })).body);
    await endRun(f, recorded.run.id);
    const golden = await cassetteOf(f.store, recorded.run.id);
    const executions = await count(f.store, "workflow_executions");

    const { run, token } = await replayRunOf(f, golden);
    const replayed = JSON.parse((await modern(f.app, f.toolset.slug, token, ECHO, { text: "hi" })).body);
    expect(replayed.result).toEqual(first.result);
    expect(await count(f.store, "workflow_executions")).toBe(executions);
    const miss = JSON.parse((await modern(f.app, f.toolset.slug, token, ECHO, { text: "other" })).body);
    expect(miss.error).toMatchObject({ code: -31033, data: { gatewayError: "replay_miss" } });
    expect(await count(f.store, "workflow_executions")).toBe(executions);
    expect(await readAgentRunReplayMisses(f.store, run.id)).toBe(1);
    expect((await f.store.listMcpToolCallsForAgentRun(run.id)).map((call) => call.toolName)).toEqual([ECHO, ECHO]);
  });

  it("replays calls a rule holds for approval without asking anybody; recording still asks", async () => {
    const f = await fixture();
    const recorded = await startRun(f);
    await modern(f.app, f.toolset.slug, recorded.token, CALC, { expression: "6*7" });
    await endRun(f, recorded.run.id);
    const golden = await cassetteOf(f.store, recorded.run.id);
    const rule = await api(f, "POST", "/api/mcp/policies", { name: "Sums need a person", effect: "require_approval", serverId: f.serverId, toolPattern: "calculator" });
    expect(rule.status, rule.raw).toBe(201);

    const { token } = await replayRunOf(f, golden);
    const replayed = JSON.parse((await modern(f.app, f.toolset.slug, token, CALC, { expression: "6*7" })).body);
    expect(replayed.result.structuredContent).toEqual({ expression: "6*7", result: 42 });
    expect(await count(f.store, "mcp_gateway_approvals")).toBe(0);

    const live = await startRun(f);
    const held = JSON.parse((await modern(f.app, f.toolset.slug, live.token, CALC, { expression: "6*7" })).body);
    expect(held.error.data.gatewayError).toBe("approval_pending");
    expect(await count(f.store, "mcp_gateway_approvals")).toBe(1);
  });

  it("expires idle runs on the gateway's sweep and points them at their cassette", async () => {
    const f = await fixture({ recordRuns: true, env: { MCP_GATEWAY_SESSION_IDLE_MS: "10000" } });
    await modern(f.app, f.toolset.slug, f.token, CALC, { expression: "1+1" }, { headers: { "l2m-run-id": "nightly" } });
    const [run] = (await f.store.listAgentRuns({ agentId: f.agent.id })).items;
    expect(run).toBeDefined();
    // Idle for longer than the window: the next sweep (every 5 s here) expires it.
    await testSql(f.store).run("UPDATE agent_runs SET last_seen_at = ?, cassette_id = NULL WHERE id = ?", new Date(Date.now() - 60_000).toISOString(), run!.id);
    const deadline = Date.now() + 15_000;
    let current = await f.store.getAgentRun(run!.id);
    while (current?.status === "running" && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      current = await f.store.getAgentRun(run!.id);
    }
    expect(current).toMatchObject({ status: "expired", cassetteId: agentRunCassetteId(run!.id) });
    // The same key starts a new run.
    await modern(f.app, f.toolset.slug, f.token, CALC, { expression: "2+2" }, { headers: { "l2m-run-id": "nightly" } });
    expect((await f.store.listAgentRuns({ agentId: f.agent.id })).total).toBe(2);
  }, 30_000);
});

// ---------------------------------------------------------------------------
// Two API instances on one Postgres database
// ---------------------------------------------------------------------------

const pg = testPostgresUrl() ? describe : describe.skip;
if (!testPostgresUrl()) noticePostgresSkipped("MCP gateway agent runs across two instances");

pg("MCP gateway agent runs across two instances", () => {
  let primary: TestStore | undefined;
  const replicas: Array<{ app: FastifyInstance; store: PostgresStore }> = [];
  const dirs: string[] = [];
  const masterKey = crypto.randomBytes(32).toString("base64");

  afterEach(async () => {
    for (const replica of replicas.splice(0)) {
      await replica.app.close();
      await replica.store.close();
    }
    await primary?.cleanup();
    primary = undefined;
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  }, 60_000);

  async function replica(name: string) {
    primary ??= await createTestStore({ kind: "postgres" });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "l2m-gw-agent-runs-"));
    dirs.push(dir);
    const store = await openTestStoreTwin(primary, { maxConnections: 8 });
    const config = parseConfig({
      LOG_LEVEL: "fatal",
      SEED_SAMPLE_WORKFLOWS: "false",
      SECRET_MASTER_KEY_BASE64: masterKey,
      COOKIE_SECURE: "false",
      RATE_LIMIT_ENABLED: "false",
      MCP_PROBE_INTERVAL_MS: "0",
      GIT_SYNC_WORKDIR: path.join(dir, "sync"),
      DB_TYPE: "postgres",
      DB_POSTGRESDB_HOST: "unused-the-store-is-passed-in",
      HA_ENABLED: "true",
      HA_INSTANCE_ID: name,
      HA_RENEW_INTERVAL_MS: "100",
      CLUSTER_HEARTBEAT_MS: "200",
      CLUSTER_INSTANCE_TIMEOUT_MS: "5000",
      WORKER_MODE: "api",
      MCP_GATEWAY_MODERN_PROTOCOL: "on"
    });
    const app = await createApp(config, store, new SecretService(store, masterKey), new AuthService(store, config.SESSION_TTL_HOURS), undefined, undefined, undefined, { lifecycle: new AppLifecycle() });
    await app.ready();
    const entry = { app, store };
    replicas.push(entry);
    return entry;
  }

  it("adds the calls answered by either instance to one run and one cassette, also concurrently", async () => {
    const a = await replica("agent-runs-a");
    const b = await replica("agent-runs-b");
    await a.store.ensureDefaultProject();
    const email = "admin@example.com";
    const password = "admin-Pass-123!";
    await new AuthService(a.store, 24).register({ email, password, role: "admin" });
    const login = await a.app.inject({ method: "POST", url: "/api/auth/login", payload: { email, password } });
    const cookie = String([login.headers["set-cookie"]].flat()[0]).split(";")[0]!;
    const on = { app: a.app, cookie };
    const server = await api<{ server: { id: string } }>(on, "POST", "/api/mcp/servers", { name: "Mock", adapterId: "mock-mcp", probeEnabled: false });
    expect((await api(on, "POST", `/api/mcp/servers/${server.body.server.id}/probe`)).status).toBe(200);
    const toolset = await api<{ toolset: McpToolset }>(on, "POST", "/api/mcp/toolsets", { name: "Main", projectId: "default", members: [{ kind: "server", serverId: server.body.server.id }] });
    expect(toolset.status, toolset.raw).toBe(201);
    const client = await api<{ client: McpClient; token: string }>(on, "POST", "/api/mcp/clients", { name: "CI agent", toolsetIds: [toolset.body.toolset.id], role: "builder" });
    expect(client.status, client.raw).toBe(201);
    const agent = await api<ExternalAgent>(on, "POST", "/api/agents", { name: "Bot", projectId: "default" });
    expect(agent.status, agent.raw).toBe(201);
    expect((await api(on, "PUT", `/api/agents/${agent.body.id}/clients/${client.body.client.id}`, { recordRuns: true })).status).toBe(201);
    const started = await api<AgentRunStartResponse>(on, "POST", `/api/agents/${agent.body.id}/runs`, { clientId: client.body.client.id });
    expect(started.status, started.raw).toBe(201);
    const slug = toolset.body.toolset.slug;
    const token = started.body.token;

    await modern(a.app, slug, token, CALC, { expression: "1+1" });
    await modern(b.app, slug, token, CALC, { expression: "2+2" });
    // Concurrent calls on both instances: compare-and-set keeps every one of them.
    await Promise.all(["3+3", "4+4", "5+5", "6+6"].map((expression, index) => modern(index % 2 === 0 ? a.app : b.app, slug, token, CALC, { expression })));
    // A header run joined from both instances is one run too.
    await modern(a.app, slug, client.body.token, CALC, { expression: "7+7" }, { headers: { "l2m-run-id": "shared" } });
    await modern(b.app, slug, client.body.token, CALC, { expression: "8+8" }, { headers: { "l2m-run-id": "shared" } });

    const cassette = (await b.store.readAgentRunCassette(agentRunCassetteId(started.body.run.id)))!.cassette;
    expect(cassette.entries.map((entry) => entry.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(cassette.entries.map((entry) => (entry.args as { expression: string }).expression).sort()).toEqual(["1+1", "2+2", "3+3", "4+4", "5+5", "6+6"]);
    expect(await a.store.getAgentRun(started.body.run.id)).toMatchObject({ toolCalls: 6 });
    const runs = (await a.store.listAgentRuns({ agentId: agent.body.id })).items;
    expect(runs).toHaveLength(2);
    const header = runs.find((run) => run.id !== started.body.run.id)!;
    expect((await a.store.readAgentRunCassette(agentRunCassetteId(header.id)))!.cassette.entries).toHaveLength(2);

    // A replay run answered on both instances: the second identical call is a miss wherever it lands.
    const golden = cassette;
    const recordingId = `rec_${crypto.randomUUID()}`;
    await a.store.saveReplayRecording({
      id: recordingId, workflowId: "", projectId: "default", name: "Golden", notes: null, sourceExecutionId: null, sourceTriggerType: null, sourceStatus: "success",
      workflowHash: "", workflowSavedVersion: null, capturedWorkflowJson: "{}", inputJson: null, nodeOutputsJson: "{}", factsJson: "{}",
      mcpCassetteJson: JSON.stringify(golden), capabilities: { mcp: "cassette", models: "live", memory: "empty", workflowSource: "captured" },
      bytes: 0, truncated: false, createdAt: new Date().toISOString(), createdBy: null, agentId: agent.body.id
    });
    const minted = mintAgentRunToken(client.body.client.id, "default", new Date(Date.now() + 3_600_000).toISOString());
    const replayRun = await a.store.createAgentRun({ id: `arun_${crypto.randomUUID().slice(0, 12)}`, agentId: agent.body.id, clientId: client.body.client.id, kind: "replay", replayRecordingId: recordingId, createdBy: null, now: new Date().toISOString() }, minted.stored);
    const first = JSON.parse((await modern(a.app, slug, minted.token, CALC, { expression: "1+1" })).body);
    const second = JSON.parse((await modern(b.app, slug, minted.token, CALC, { expression: "1+1" })).body);
    expect(first.result.structuredContent).toEqual({ expression: "1+1", result: 2 });
    expect(second.error.code).toBe(-31033);
    expect(await readAgentRunReplayMisses(b.store, replayRun.id)).toBe(1);
  }, 60_000);
});
