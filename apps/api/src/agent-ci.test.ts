/**
 * v86 — CI for any agent, Phase 0, in the app: saving a record run as a golden run (subject `agent`, facts from the
 * cassette), golden sets, replay jobs driven like the CLI drives them (one replay run and token per case and repeat,
 * ended through the end route), the default verdict (exit 0, the same tool sequence, no strict miss), opt-in scorers,
 * repeats, scoring on expiry, stranded-job recovery on two "instances", deleting a set with a running job, and the
 * cross-subject refusals of the subject helper (D9).
 *
 * The gateway side is simulated through the store: a record run's cassette is saved with `saveMcpCassette` and
 * `setAgentRunCassette`, and a replay run's calls are `mcp_tool_calls` rows tagged with the run (a strict miss is a
 * failed row whose error starts with AGENT_REPLAY_MISS_ERROR_PREFIX). Runs against the store TEST_STORE names (SQLite by
 * default; the Postgres suite runs it again).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import {
  AGENT_REPLAY_MISS_ERROR_PREFIX,
  MCP_CASSETTE_FORMAT,
  agentRunCassetteId,
  MCP_CASSETTE_VERSION,
  type AgentGoldenCreateResponse,
  type AgentGoldenSetDetail,
  type AgentReplayJobStartResponse,
  type AgentRunStartResponse,
  type EvalRunView,
  type ExternalAgent,
  type McpCassette
} from "@ai-orchestrator/shared";
import { createApp } from "./app.js";
import { parseConfig, type AppConfig } from "./config.js";
import type { Store } from "./db/store.js";
import { openTestStore } from "./test-support/test-store.js";
import { AuthService, type SafeUser, type UserRole } from "./services/auth-service.js";
import { SecretService } from "./services/secret-service.js";
import { AgentCiService, agentCaseResultId } from "./services/agent-ci-service.js";
import { expireIdleAgentRuns } from "./external-agent-routes.js";
import { parseAgentRunToken } from "./services/agent-run-tokens.js";

interface TestContext {
  app: FastifyInstance;
  store: Store;
  authService: AuthService;
  config: AppConfig;
  tempDir: string;
}

const contexts: TestContext[] = [];

async function createTestContext(): Promise<TestContext> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ao-agent-ci-"));
  const store = await openTestStore(path.join(tempDir, "orchestrator.db"));
  await store.ensureDefaultProject();
  await store.upsertProject({ id: "proj-a", name: "Project A", createdBy: "ana" });
  await store.upsertProject({ id: "proj-b", name: "Project B", createdBy: "ana" });
  await store.createMcpToolset({ id: "ts-a", slug: "ts-a", name: "ts-a", description: null, projectId: "proj-a", enabled: true, createdBy: null, members: [] });
  await store.createMcpClient({ id: "cl-a", name: "Client cl-a", tokenPrefix: "pre_cl-a", tokenHash: "h", toolsetIds: ["ts-a"], role: "operator", createdBy: null, createdByEmail: null, expiresAt: null });
  const config = parseConfig({
    LOG_LEVEL: "fatal",
    SEED_SAMPLE_WORKFLOWS: "false",
    SECRET_MASTER_KEY_BASE64: crypto.randomBytes(32).toString("base64"),
    COOKIE_SECURE: "false",
    RATE_LIMIT_ENABLED: "false",
    MCP_PROBE_INTERVAL_MS: "0",
    GIT_SYNC_WORKDIR: path.join(tempDir, "sync"),
    PROJECT_ISOLATION: "strict"
  });
  const secretService = new SecretService(store, config.SECRET_MASTER_KEY_BASE64);
  const authService = new AuthService(store, config.SESSION_TTL_HOURS);
  const app = await createApp(config, store, secretService, authService);
  await app.ready();
  const context: TestContext = { app, store, authService, config, tempDir };
  contexts.push(context);
  return context;
}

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

async function login(context: TestContext, role: UserRole): Promise<{ cookie: string; user: SafeUser }> {
  const email = `${role}-${crypto.randomUUID().slice(0, 6)}@example.com`;
  const password = `${role}-Pass-123!`;
  const user = await context.authService.register({ email, password, role });
  const response = await context.app.inject({ method: "POST", url: "/api/auth/login", payload: { email, password } });
  if (response.statusCode !== 200) throw new Error(`Login failed: ${response.statusCode} ${response.body}`);
  const header = response.headers["set-cookie"];
  const values = Array.isArray(header) ? header : [header ?? ""];
  const cookie = values.find((value) => value.startsWith(`${context.config.SESSION_COOKIE_NAME}=`));
  if (!cookie) throw new Error("No session cookie");
  return { cookie: cookie.split(";")[0]!, user };
}

async function addMember(context: TestContext, admin: string, userId: string, role: "editor" | "viewer", project = "proj-a"): Promise<void> {
  const response = await context.app.inject({ method: "POST", url: `/api/projects/${project}/members`, headers: { cookie: admin }, payload: { userId, role } });
  expect(response.statusCode, response.body).toBe(200);
}

function call(context: TestContext, cookie: string, method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: unknown) {
  return context.app.inject({ method, url, headers: { cookie }, ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }) });
}

async function people(context: TestContext) {
  const admin = await login(context, "admin");
  const editor = await login(context, "builder");
  const viewer = await login(context, "viewer");
  const outsider = await login(context, "builder");
  await addMember(context, admin.cookie, editor.user.id, "editor");
  await addMember(context, admin.cookie, viewer.user.id, "viewer");
  await addMember(context, admin.cookie, outsider.user.id, "editor", "proj-b");
  return { admin, editor, viewer, outsider };
}

async function agentWithClient(context: TestContext, cookie: string): Promise<ExternalAgent> {
  const agent = (await call(context, cookie, "POST", "/api/agents", { name: "Support bot", projectId: "proj-a" })).json<ExternalAgent>();
  expect((await call(context, cookie, "PUT", `/api/agents/${agent.id}/clients/cl-a`, {})).statusCode).toBe(201);
  return (await call(context, cookie, "GET", `/api/agents/${agent.id}`)).json<ExternalAgent>();
}

type Tool = [server: string, tool: string];

function cassetteOf(tools: Tool[]): McpCassette {
  const servers = [...new Set(tools.map(([server]) => server))].map((server) => ({ key: `registry:${server}`, adapterId: "http-mcp", registryServerId: server, label: server.toUpperCase() }));
  return {
    format: MCP_CASSETTE_FORMAT,
    version: MCP_CASSETTE_VERSION,
    recordedAt: new Date().toISOString(),
    servers,
    entries: tools.map(([server, tool], index) => ({
      seq: index + 1,
      server: `registry:${server}`,
      method: "tools/call" as const,
      name: tool,
      args: { q: index },
      argsHash: `hash-${index}`,
      result: { content: [{ type: "text", text: `answer ${index}` }] },
      at: index,
      durationMs: 3
    })),
    truncated: false,
    bytes: 100,
    llm: "not_recorded"
  };
}

let rowSeq = 0;

/** What the gateway writes for each call of a run: one tool-call row tagged with the run. */
async function gatewayCalls(store: Store, runId: string, tools: Tool[], options: { miss?: Tool } = {}): Promise<void> {
  const base = Date.now();
  const all: Array<{ tool: Tool; miss: boolean }> = [...tools.map((tool) => ({ tool, miss: false })), ...(options.miss ? [{ tool: options.miss, miss: true }] : [])];
  for (const [index, entry] of all.entries()) {
    rowSeq += 1;
    await store.insertMcpToolCall({
      id: `row_${rowSeq}_${crypto.randomUUID().slice(0, 6)}`,
      executionId: `gw_${rowSeq}`,
      workflowId: "",
      nodeId: "",
      registryServerId: entry.tool[0],
      adapterId: "http-mcp",
      toolName: entry.tool[1],
      startedAt: new Date(base + index * 10).toISOString(),
      durationMs: 3,
      ok: !entry.miss,
      error: entry.miss ? `${AGENT_REPLAY_MISS_ERROR_PREFIX} no recorded answer for ${entry.tool[1]}` : null,
      turnInputTokens: null,
      turnOutputTokens: null,
      estimatedCostUsd: null,
      source: "gateway",
      clientId: "cl-a",
      agentRunId: runId
    });
  }
}

/** A finished record run with a gateway cassette, as `l2m agent record` leaves it. */
async function recordedRun(context: TestContext, cookie: string, agent: ExternalAgent, tools: Tool[], exitCode = 0): Promise<string> {
  const started = await call(context, cookie, "POST", `/api/agents/${agent.id}/runs`, { input: { ticket: "T-1" }, label: "abc123" });
  expect(started.statusCode, started.body).toBe(201);
  const { run } = started.json<AgentRunStartResponse>();
  const cassette = await context.store.saveMcpCassette({
    id: `cas_${crypto.randomUUID()}`,
    executionId: run.id,
    workflowId: null,
    workflowName: null,
    projectId: agent.projectId,
    source: "gateway",
    cassette: cassetteOf(tools),
    createdBy: null
  });
  await context.store.setAgentRunCassette(run.id, { cassetteId: cassette.id, truncated: false });
  await gatewayCalls(context.store, run.id, tools);
  const ended = await call(context, cookie, "POST", `/api/agent-runs/${run.id}/end`, { exitCode, output: { answer: "refund approved" } });
  expect(ended.statusCode, ended.body).toBe(200);
  return run.id;
}

const GOLDEN: Tool[] = [
  ["crm", "lookup_customer"],
  ["billing", "refund"]
];

async function goldenSet(context: TestContext, cookie: string, agent: ExternalAgent, tools: Tool[] = GOLDEN): Promise<AgentGoldenCreateResponse> {
  const runId = await recordedRun(context, cookie, agent, tools);
  const saved = await call(context, cookie, "POST", `/api/agent-runs/${runId}/golden`, {});
  expect(saved.statusCode, saved.body).toBe(201);
  return saved.json<AgentGoldenCreateResponse>();
}

async function startJob(context: TestContext, cookie: string, setId: string, body: Record<string, unknown> = {}): Promise<AgentReplayJobStartResponse> {
  const started = await call(context, cookie, "POST", `/api/agent-golden-sets/${setId}/replay-jobs`, body);
  expect(started.statusCode, started.body).toBe(201);
  return started.json<AgentReplayJobStartResponse>();
}

type JobWithResults = EvalRunView & { results: Array<{ fixtureId: string; status: string; error: string | null; output?: unknown; agent: { attempts: Array<{ status: string; toolSequence: string[]; misses: number }>; goldenToolSequence: string[] } | null; score: { details: Array<{ type: string; pass: boolean; reason?: string }> } | null }> };

async function job(context: TestContext, cookie: string, id: string): Promise<JobWithResults> {
  const response = await call(context, cookie, "GET", `/api/agent-replay-jobs/${id}`);
  expect(response.statusCode, response.body).toBe(200);
  return response.json<{ run: JobWithResults }>().run;
}

describe("agent golden runs and replay jobs", () => {
  it("saves a finished record run as a golden run of the agent, with facts from its cassette", async () => {
    const context = await createTestContext();
    const { editor, viewer, outsider } = await people(context);
    const agent = await agentWithClient(context, editor.cookie);
    const runId = await recordedRun(context, editor.cookie, agent, GOLDEN);

    expect((await call(context, viewer.cookie, "POST", `/api/agent-runs/${runId}/golden`, {})).statusCode).toBe(403);
    expect((await call(context, outsider.cookie, "POST", `/api/agent-runs/${runId}/golden`, {})).statusCode).toBe(404);
    expect((await call(context, editor.cookie, "POST", `/api/agent-runs/${runId}/golden`, { setId: "x", setName: "y" })).statusCode).toBe(400);

    const saved = await call(context, editor.cookie, "POST", `/api/agent-runs/${runId}/golden`, {});
    expect(saved.statusCode, saved.body).toBe(201);
    const body = saved.json<AgentGoldenCreateResponse>();
    expect(body).toMatchObject({ setCreated: true, set: { name: "Golden runs", agentId: agent.id, cases: 1 } });

    const recording = await context.store.getReplayRecording(body.recordingId);
    expect(recording).toMatchObject({ subjectKind: "agent", agentId: agent.id, workflowId: "", projectId: "proj-a", sourceExecutionId: runId, sourceStatus: "success", input: { ticket: "T-1" } });
    expect(recording!.facts.toolCalls.map((entry) => `${entry.server}/${entry.tool}`)).toEqual(["crm/lookup_customer", "billing/refund"]);
    expect(recording!.facts).toMatchObject({ status: "success", output: { answer: "refund approved" } });
    expect(recording!.mcpCassette?.entries).toHaveLength(2);

    // Once only; a second run joins the same set.
    expect((await call(context, editor.cookie, "POST", `/api/agent-runs/${runId}/golden`, {})).json()).toMatchObject({ code: "duplicate" });
    const second = await recordedRun(context, editor.cookie, agent, GOLDEN);
    const again = (await call(context, editor.cookie, "POST", `/api/agent-runs/${second}/golden`, { name: "Second" })).json<AgentGoldenCreateResponse>();
    expect(again).toMatchObject({ setCreated: false, set: { id: body.set.id, cases: 2 } });

    const detail = (await call(context, viewer.cookie, "GET", `/api/agent-golden-sets/${body.set.id}`)).json<AgentGoldenSetDetail>();
    expect(detail.items.map((item) => item.toolSequence)).toEqual([
      ["crm/lookup_customer", "billing/refund"],
      ["crm/lookup_customer", "billing/refund"]
    ]);
    expect((await call(context, viewer.cookie, "GET", `/api/agents/${agent.id}/golden-sets`)).json<{ items: unknown[] }>().items).toHaveLength(1);
    expect((await call(context, viewer.cookie, "GET", `/api/agents/${agent.id}/golden-runs`)).json<{ total: number; canWrite: boolean }>()).toMatchObject({ total: 2, canWrite: false });
    expect((await call(context, editor.cookie, "GET", `/api/agents/${agent.id}/golden-runs`)).json<{ canWrite: boolean }>().canWrite).toBe(true);
    expect((await call(context, outsider.cookie, "GET", `/api/agent-golden-sets/${body.set.id}`)).statusCode).toBe(404);

    // Server display names come from the cassette's server labels.
    expect(detail.items[0]!.serverLabels).toEqual({ crm: "CRM", billing: "BILLING" });

    // A failed run (exit 1) is refused unless allowFailed; then its replays expect the same failure.
    const failedRun = await recordedRun(context, editor.cookie, agent, GOLDEN, 1);
    expect((await call(context, editor.cookie, "POST", `/api/agent-runs/${failedRun}/golden`, {})).json()).toMatchObject({ code: "run_failed" });
    const keptFailure = await call(context, editor.cookie, "POST", `/api/agent-runs/${failedRun}/golden`, { allowFailed: true, setName: "Failures" });
    expect(keptFailure.statusCode, keptFailure.body).toBe(201);
    const failureSet = keptFailure.json<AgentGoldenCreateResponse>();
    expect(await context.store.getReplayRecording(failureSet.recordingId)).toMatchObject({ sourceStatus: "error" });
    const failureJob = await startJob(context, editor.cookie, failureSet.set.id);
    await gatewayCalls(context.store, failureJob.runs[0]!.run.id, GOLDEN);
    await call(context, editor.cookie, "POST", `/api/agent-runs/${failureJob.runs[0]!.run.id}/end`, { exitCode: 1 });
    expect((await job(context, editor.cookie, failureJob.job.id)).summary).toMatchObject({ pass: 1 });

    // Only the gateway's cassette of this very run: one pointing at another run's cassette is refused.
    const borrowed = (await call(context, editor.cookie, "POST", `/api/agents/${agent.id}/runs`, {})).json<AgentRunStartResponse>().run;
    const otherCassette = (await context.store.getAgentRun(second))!.cassetteId!;
    await context.store.setAgentRunCassette(borrowed.id, { cassetteId: otherCassette, truncated: false });
    await call(context, editor.cookie, "POST", `/api/agent-runs/${borrowed.id}/end`, { exitCode: 0 });
    expect((await call(context, editor.cookie, "POST", `/api/agent-runs/${borrowed.id}/golden`, {})).json()).toMatchObject({ code: "no_cassette" });

    // A legal hold on a case keeps the golden run and the case: the check and the delete are one transaction.
    await context.store.placeLegalHold({ id: "hold-1", name: "Hold", reason: "r", matterRef: null, scopeType: "runs", scopeId: "hold-1", endsAt: null, createdBy: null, createdAt: new Date().toISOString(), items: [{ kind: "fixture", rowId: failureSet.caseId }] });
    const held = await call(context, editor.cookie, "DELETE", `/api/agent-golden-runs/${failureSet.recordingId}`);
    expect(held.statusCode, held.body).toBe(409);
    expect(await context.store.getReplayRecording(failureSet.recordingId)).not.toBeNull();
    expect(await context.store.getEvalFixture(failureSet.caseId)).not.toBeNull();
    await context.store.releaseLegalHold({ id: "hold-1", releasedBy: null, reason: "done", releasedAt: new Date().toISOString() });
    expect((await call(context, editor.cookie, "DELETE", `/api/agent-golden-runs/${failureSet.recordingId}`)).json()).toMatchObject({ deleted: true, removedCases: 1 });
    expect((await call(context, editor.cookie, "DELETE", `/api/agent-golden-sets/${failureSet.set.id}`)).statusCode).toBe(200);

    // A running run, and a run without a cassette, cannot be saved.
    const running = (await call(context, editor.cookie, "POST", `/api/agents/${agent.id}/runs`, {})).json<AgentRunStartResponse>().run;
    expect((await call(context, editor.cookie, "POST", `/api/agent-runs/${running.id}/golden`, {})).json()).toMatchObject({ code: "run_not_finished" });
    await call(context, editor.cookie, "POST", `/api/agent-runs/${running.id}/end`, { exitCode: 0 });
    expect((await call(context, editor.cookie, "POST", `/api/agent-runs/${running.id}/golden`, {})).json()).toMatchObject({ code: "no_cassette" });

    // The agent cannot go while it has golden runs; deleting them (and the set) frees it.
    expect((await call(context, editor.cookie, "DELETE", `/api/agents/${agent.id}`)).statusCode).toBe(409);
    expect((await call(context, editor.cookie, "DELETE", `/api/agent-golden-sets/${body.set.id}`)).statusCode).toBe(200);
    for (const id of [body.recordingId, again.recordingId]) expect((await call(context, editor.cookie, "DELETE", `/api/agent-golden-runs/${id}`)).statusCode).toBe(200);
    expect((await call(context, editor.cookie, "DELETE", `/api/agents/${agent.id}`)).statusCode).toBe(204);
  });

  it("a replay job passes when the agent exits 0 and calls the same tools, and fails on a changed tool order", async () => {
    const context = await createTestContext();
    const { editor, viewer, outsider } = await people(context);
    const agent = await agentWithClient(context, editor.cookie);
    const golden = await goldenSet(context, editor.cookie, agent);

    expect((await call(context, viewer.cookie, "POST", `/api/agent-golden-sets/${golden.set.id}/replay-jobs`, {})).statusCode).toBe(403);
    expect((await call(context, outsider.cookie, "POST", `/api/agent-golden-sets/${golden.set.id}/replay-jobs`, {})).statusCode).toBe(404);
    expect((await call(context, editor.cookie, "POST", `/api/agent-golden-sets/${golden.set.id}/replay-jobs`, { mcpMode: "live" })).statusCode).toBe(400);

    const passing = await startJob(context, editor.cookie, golden.set.id, { label: "build-7" });
    expect(passing.job).toMatchObject({ kind: "replay", status: "running", subjectKind: "agent", agentId: agent.id, workflowId: "" });
    expect(passing.runs).toHaveLength(1);
    const ticket = passing.runs[0]!;
    expect(ticket.token).toMatch(/^l2m_run_/);
    expect(ticket.input).toEqual({ ticket: "T-1" });
    const replayRun = await context.store.getAgentRun(ticket.run.id);
    expect(replayRun).toMatchObject({ kind: "replay", replayJobId: passing.job.id, replayCaseId: golden.caseId, replayRecordingId: golden.recordingId, label: "build-7" });
    // The gateway reads the job's mode.
    expect((await context.store.getEvalRun(passing.job.id))?.options).toMatchObject({ mcpMode: "strict", repeats: 1 });

    await gatewayCalls(context.store, ticket.run.id, GOLDEN);
    expect((await call(context, editor.cookie, "POST", `/api/agent-runs/${ticket.run.id}/end`, { exitCode: 0, output: "done" })).statusCode).toBe(200);
    const passed = await job(context, editor.cookie, passing.job.id);
    expect(passed.status).toBe("completed");
    expect(passed.summary).toMatchObject({ total: 1, pass: 1, fail: 0, error: 0 });
    expect(passed.results[0]).toMatchObject({ status: "pass", output: "done", agent: { goldenToolSequence: ["crm/lookup_customer", "billing/refund"], attempts: [{ status: "pass", misses: 0 }] } });
    expect(passed.results[0]!.score!.details.map((detail) => detail.type)).toEqual(["status", "tool_sequence"]);
    // Viewers see verdicts, not outputs.
    const seen = await job(context, viewer.cookie, passing.job.id);
    expect(seen.results[0]).not.toHaveProperty("output");
    expect((await call(context, outsider.cookie, "GET", `/api/agent-replay-jobs/${passing.job.id}`)).statusCode).toBe(404);

    const reordered = await startJob(context, editor.cookie, golden.set.id);
    const run = reordered.runs[0]!.run;
    await gatewayCalls(context.store, run.id, [GOLDEN[1]!, GOLDEN[0]!]);
    await call(context, editor.cookie, "POST", `/api/agent-runs/${run.id}/end`, { exitCode: 0 });
    const failed = await job(context, editor.cookie, reordered.job.id);
    expect(failed).toMatchObject({ status: "completed", summary: { pass: 0, fail: 1 } });
    expect(failed.results[0]!.agent!.attempts[0]!.toolSequence).toEqual(["billing/refund", "crm/lookup_customer"]);
    const orderCheck = failed.results[0]!.score!.details.find((detail) => detail.type === "tool_sequence");
    expect(orderCheck?.pass).toBe(false);
    // The same calls in another order: the message says so (never that a call is missing), with display names.
    expect(orderCheck?.reason).toMatch(/^same calls in a different order: /);
    expect(orderCheck?.reason).toContain("golden run: CRM/lookup_customer > BILLING/refund; this run: BILLING/refund > CRM/lookup_customer");
    expect(orderCheck?.reason).not.toMatch(/not called|missing/);

    const exitOne = await startJob(context, editor.cookie, golden.set.id);
    await gatewayCalls(context.store, exitOne.runs[0]!.run.id, GOLDEN);
    await call(context, editor.cookie, "POST", `/api/agent-runs/${exitOne.runs[0]!.run.id}/end`, { exitCode: 1 });
    expect((await job(context, editor.cookie, exitOne.job.id)).summary).toMatchObject({ fail: 1 });

    const listed = (await call(context, viewer.cookie, "GET", `/api/agents/${agent.id}/replay-jobs`)).json<{ items: EvalRunView[] }>().items;
    expect(listed.map((entry) => entry.id).sort()).toEqual([passing.job.id, reordered.job.id, exitOne.job.id].sort());
  });

  it("a strict cassette miss or a golden run without a cassette is inconclusive; a lenient miss stays in the sequence", async () => {
    const context = await createTestContext();
    const { editor } = await people(context);
    const agent = await agentWithClient(context, editor.cookie);
    const golden = await goldenSet(context, editor.cookie, agent);

    const strict = await startJob(context, editor.cookie, golden.set.id);
    await gatewayCalls(context.store, strict.runs[0]!.run.id, GOLDEN, { miss: ["crm", "delete_customer"] });
    await call(context, editor.cookie, "POST", `/api/agent-runs/${strict.runs[0]!.run.id}/end`, { exitCode: 0 });
    const inconclusive = await job(context, editor.cookie, strict.job.id);
    expect(inconclusive.summary).toMatchObject({ pass: 0, fail: 0, error: 1 });
    expect(inconclusive.results[0]!.error).toMatch(/not on the golden run's cassette/);
    expect(inconclusive.results[0]!.agent!.attempts[0]!.misses).toBe(1);
    // The run's timeline: names in order, the miss marked, no arguments.
    const timeline = (await call(context, editor.cookie, "GET", `/api/agent-runs/${strict.runs[0]!.run.id}/tool-calls`)).json<{ items: Array<Record<string, unknown>> }>().items;
    expect(timeline.map((entry) => [entry.server, entry.toolName, entry.replayMiss])).toEqual([
      ["crm", "lookup_customer", false],
      ["billing", "refund", false],
      ["crm", "delete_customer", true]
    ]);
    expect(timeline[0]).not.toHaveProperty("args");

    // Lenient: a call the golden run never made (here a miss) changes the sequence, so the case fails; never a pass.
    const lenient = await startJob(context, editor.cookie, golden.set.id, { mcpMode: "lenient" });
    await gatewayCalls(context.store, lenient.runs[0]!.run.id, GOLDEN, { miss: ["crm", "notes"] });
    await call(context, editor.cookie, "POST", `/api/agent-runs/${lenient.runs[0]!.run.id}/end`, { exitCode: 0 });
    const changed = await job(context, editor.cookie, lenient.job.id);
    expect(changed.summary).toMatchObject({ pass: 0, fail: 1 });
    expect(changed.results[0]!.agent!.attempts[0]).toMatchObject({ toolSequence: ["crm/lookup_customer", "billing/refund", "crm/notes"], misses: 1 });
    expect(changed.results[0]!.score!.details.find((detail) => detail.type === "tool_sequence")?.reason).toMatch(/^not in the golden run: CRM\/notes /);
    // Lenient, the same sequence but a call with no recorded answer (other arguments): inconclusive, not a pass.
    const sameOrder = await startJob(context, editor.cookie, golden.set.id, { mcpMode: "lenient" });
    await gatewayCalls(context.store, sameOrder.runs[0]!.run.id, [GOLDEN[0]!], { miss: GOLDEN[1]! });
    await call(context, editor.cookie, "POST", `/api/agent-runs/${sameOrder.runs[0]!.run.id}/end`, { exitCode: 0 });
    const unsure = await job(context, editor.cookie, sameOrder.job.id);
    expect(unsure.summary).toMatchObject({ pass: 0, fail: 0, error: 1 });
    expect(unsure.results[0]!.error).toMatch(/not on the golden run's cassette \(lenient\)/);

    // The golden run's cassette is gone: inconclusive at once, no run opened.
    const recording = await context.store.getReplayRecording(golden.recordingId);
    await context.store.deleteEvalFixturesForRecording(golden.recordingId);
    await context.store.deleteReplayRecording(golden.recordingId);
    await context.store.saveReplayRecording({
      id: "rec_no_cassette",
      workflowId: "",
      projectId: "proj-a",
      name: "No cassette",
      notes: null,
      sourceExecutionId: "arun_none",
      sourceTriggerType: "agent",
      sourceStatus: "success",
      workflowHash: "",
      workflowSavedVersion: null,
      capturedWorkflowJson: "{}",
      inputJson: "null",
      nodeOutputsJson: "{}",
      factsJson: JSON.stringify(recording!.facts),
      mcpCassetteJson: null,
      capabilities: { mcp: "none", models: "live", memory: "empty", workflowSource: "captured" },
      bytes: 10,
      truncated: false,
      createdAt: new Date().toISOString(),
      createdBy: null,
      agentId: agent.id
    });
    await context.store.createEvalFixture({ id: "fix_no_cassette", datasetId: golden.set.id, name: "No cassette", input: null, recordingId: "rec_no_cassette" });
    const none = await startJob(context, editor.cookie, golden.set.id);
    expect(none.runs).toEqual([]);
    const done = await job(context, editor.cookie, none.job.id);
    expect(done).toMatchObject({ status: "completed", summary: { error: 1 } });
    expect(done.results[0]!.error).toMatch(/no cassette/);
  });

  it("reads a replay run's calls and misses from its own gateway cassette, as the gateway writes it", async () => {
    const context = await createTestContext();
    const { editor } = await people(context);
    const agent = await agentWithClient(context, editor.cookie);
    const golden = await goldenSet(context, editor.cookie, agent);
    const ownCassette = (runId: string, tools: Tool[], misses: number): McpCassette => {
      const cassette = cassetteOf(tools);
      if (misses > 0) {
        cassette.entries.push({ ...cassette.entries[0]!, seq: cassette.entries.length + 1, name: "delete_customer", result: undefined, error: "Replay miss: no recorded answer" });
      }
      return {
        ...cassette,
        gatewayRun: { runId, kind: "replay", replay: { recordingId: golden.recordingId, cassetteId: null, mode: "strict", matched: tools.length, reused: 0, misses, unmatched: [], consumed: {} } }
      } as unknown as McpCassette;
    };
    const save = (runId: string, cassette: McpCassette) =>
      context.store.saveMcpCassette({ id: agentRunCassetteId(runId), executionId: runId, workflowId: null, workflowName: null, projectId: "proj-a", source: "gateway", cassette, createdBy: null });

    // No tool-call rows at all: the cassette alone decides (same names as the golden run's, so it passes).
    const clean = await startJob(context, editor.cookie, golden.set.id);
    await save(clean.runs[0]!.run.id, ownCassette(clean.runs[0]!.run.id, GOLDEN, 0));
    await call(context, editor.cookie, "POST", `/api/agent-runs/${clean.runs[0]!.run.id}/end`, { exitCode: 0 });
    expect((await job(context, editor.cookie, clean.job.id)).summary).toMatchObject({ pass: 1 });

    // The cassette's miss counter makes it inconclusive even when no row says so.
    const missed = await startJob(context, editor.cookie, golden.set.id);
    await save(missed.runs[0]!.run.id, ownCassette(missed.runs[0]!.run.id, GOLDEN, 1));
    await call(context, editor.cookie, "POST", `/api/agent-runs/${missed.runs[0]!.run.id}/end`, { exitCode: 0 });
    const inconclusive = await job(context, editor.cookie, missed.job.id);
    expect(inconclusive.summary).toMatchObject({ error: 1 });
    expect(inconclusive.results[0]!.agent!.attempts[0]).toMatchObject({ misses: 1, toolSequence: ["crm/lookup_customer", "billing/refund", "crm/delete_customer"] });
  });

  it("repeats are aggregated; opt-in scorers are added to the default checks; judges with a secretRef are refused", async () => {
    const context = await createTestContext();
    const { editor } = await people(context);
    const agent = await agentWithClient(context, editor.cookie);
    const golden = await goldenSet(context, editor.cookie, agent);

    const repeated = await startJob(context, editor.cookie, golden.set.id, { repeats: 3, aggregate: "majority" });
    expect(repeated.runs.map((ticket) => ticket.repeatIndex)).toEqual([0, 1, 2]);
    for (const [index, ticket] of repeated.runs.entries()) {
      await gatewayCalls(context.store, ticket.run.id, index === 2 ? [GOLDEN[0]!] : GOLDEN);
      await call(context, editor.cookie, "POST", `/api/agent-runs/${ticket.run.id}/end`, { exitCode: 0 });
      if (index < 2) expect((await job(context, editor.cookie, repeated.job.id)).status).toBe("running");
    }
    const aggregated = await job(context, editor.cookie, repeated.job.id);
    expect(aggregated).toMatchObject({ status: "completed", summary: { pass: 1, flaky: 1 } });
    expect(aggregated.results[0]!.agent!.attempts.map((attempt) => attempt.status)).toEqual(["pass", "pass", "fail"]);

    // An opt-in scorer checks more: the default checks still run, so a run that skips a tool fails even with the right output.
    const custom = await startJob(context, editor.cookie, golden.set.id, { scorers: [{ type: "json_equal", against: "expected" }] });
    await gatewayCalls(context.store, custom.runs[0]!.run.id, [GOLDEN[0]!]);
    await call(context, editor.cookie, "POST", `/api/agent-runs/${custom.runs[0]!.run.id}/end`, { exitCode: 0, output: { answer: "refund approved" } });
    const scored = await job(context, editor.cookie, custom.job.id);
    expect(scored.summary).toMatchObject({ pass: 0, fail: 1 });
    expect(scored.results[0]!.score!.details.map((detail) => [detail.type, detail.pass])).toEqual([
      ["status", true],
      ["tool_sequence", false],
      ["json_equal", true]
    ]);
    expect(scored.results[0]!.score!.details[1]!.reason).toMatch(/^not called: BILLING\/refund /);
    // The same tools and a different output: the added check fails the case.
    const wrong = await startJob(context, editor.cookie, golden.set.id, { scorers: [{ type: "json_equal", against: "expected" }] });
    await gatewayCalls(context.store, wrong.runs[0]!.run.id, GOLDEN);
    await call(context, editor.cookie, "POST", `/api/agent-runs/${wrong.runs[0]!.run.id}/end`, { exitCode: 0, output: { answer: "refused" } });
    expect((await job(context, editor.cookie, wrong.job.id)).summary).toMatchObject({ fail: 1 });
    const right = await startJob(context, editor.cookie, golden.set.id, { scorers: [{ type: "json_equal", against: "expected" }] });
    await gatewayCalls(context.store, right.runs[0]!.run.id, GOLDEN);
    await call(context, editor.cookie, "POST", `/api/agent-runs/${right.runs[0]!.run.id}/end`, { exitCode: 0, output: { answer: "refund approved" } });
    expect((await job(context, editor.cookie, right.job.id)).summary).toMatchObject({ pass: 1 });

    const judged = await call(context, editor.cookie, "POST", `/api/agent-golden-sets/${golden.set.id}/replay-jobs`, { scorers: [{ type: "llm_judge", rubric: "Is it right?", secretRef: { secretId: "sec_1" } }] });
    expect(judged.statusCode, judged.body).toBe(400);
  });

  it("a run that never ends is scored inconclusive when the idle sweep expires it", async () => {
    const context = await createTestContext();
    const { editor } = await people(context);
    const agent = await agentWithClient(context, editor.cookie);
    const golden = await goldenSet(context, editor.cookie, agent);
    const started = await startJob(context, editor.cookie, golden.set.id, { ttlSeconds: 60 });
    const service = new AgentCiService({ store: context.store, maxPerAgent: 10, maxRecordingBytes: 1 << 22, maxTotalBytes: 1 << 30, maxCases: 200, maxExecutions: 500, defaultMaxCostUsd: 5, idleMs: 60_000 });
    const later = new Date(Date.now() + 3 * 3600_000).toISOString();
    // The gateway's sweep, with the same hook the app passes to the end route.
    const expired = await expireIdleAgentRuns({ store: context.store, onRunEnded: (run, owner) => service.onRunEnded(run, owner) }, { idleBefore: later, now: later });
    expect(expired).toBe(1);
    const scored = await job(context, editor.cookie, started.job.id);
    expect(scored).toMatchObject({ status: "completed", summary: { error: 1 } });
    expect(scored.results[0]!.error).toMatch(/never ended/);
  });

  it("stranded jobs are settled once, on any instance: ended runs nobody scored, and runs whose CLI went away", async () => {
    const context = await createTestContext();
    const { editor } = await people(context);
    const agent = await agentWithClient(context, editor.cookie);
    const golden = await goldenSet(context, editor.cookie, agent);

    // Ended without the hook (a crash between the end and its scoring).
    const unscored = await startJob(context, editor.cookie, golden.set.id);
    await gatewayCalls(context.store, unscored.runs[0]!.run.id, GOLDEN);
    await context.store.endAgentRun(unscored.runs[0]!.run.id, { status: "success", exitCode: 0, error: null, now: new Date().toISOString() });
    // The CLI went away: the run is still running and its token will expire.
    const abandoned = await startJob(context, editor.cookie, golden.set.id, { ttlSeconds: 60 });

    const at = Date.now() + 3 * 3600_000;
    const instance = () =>
      new AgentCiService({ store: context.store, maxPerAgent: 10, maxRecordingBytes: 1 << 22, maxTotalBytes: 1 << 30, maxCases: 200, maxExecutions: 500, defaultMaxCostUsd: 5, idleMs: 60_000, now: () => at });
    const [first, second] = await Promise.all([instance().settleStrandedJobs(), instance().settleStrandedJobs()]);
    // The unscored job is finalized by one settle pass; the abandoned one by the run-ended hook of the sweep that expired its run.
    expect(first + second).toBeGreaterThanOrEqual(1);
    expect(first + second).toBeLessThanOrEqual(2);

    const settled = await job(context, editor.cookie, unscored.job.id);
    expect(settled).toMatchObject({ status: "completed", summary: { pass: 1 } });
    const gone = await job(context, editor.cookie, abandoned.job.id);
    expect(gone).toMatchObject({ status: "completed", summary: { error: 1 } });
    for (const id of [unscored.job.id, abandoned.job.id]) {
      const results = await context.store.listEvalResults(id);
      expect(results).toHaveLength(1);
      expect(results[0]!.id).toBe(agentCaseResultId(id, golden.caseId));
    }
    // Nothing is left to settle.
    expect(await instance().settleStrandedJobs()).toBe(0);
  });

  it("a server restart leaves a running agent job to its CLI (no interrupt), and the job still finishes", async () => {
    const context = await createTestContext();
    const { editor } = await people(context);
    const agent = await agentWithClient(context, editor.cookie);
    const golden = await goldenSet(context, editor.cookie, agent);
    const started = await startJob(context, editor.cookie, golden.set.id);
    // A second app on the same database runs the startup recovery of eval runs and replay jobs.
    const restarted = await createApp(context.config, context.store, new SecretService(context.store, context.config.SECRET_MASTER_KEY_BASE64), context.authService);
    await restarted.ready();
    try {
      expect((await context.store.getEvalRun(started.job.id))?.status).toBe("running");
      expect((await context.store.getAgentRun(started.runs[0]!.run.id))?.status).toBe("running");
      await gatewayCalls(context.store, started.runs[0]!.run.id, GOLDEN);
      await call(context, editor.cookie, "POST", `/api/agent-runs/${started.runs[0]!.run.id}/end`, { exitCode: 0 });
      expect((await job(context, editor.cookie, started.job.id)).summary).toMatchObject({ pass: 1 });
    } finally {
      // Its shutdown closes the shared store; the test's own cleanup tolerates that.
      await restarted.close().catch(() => undefined);
    }
  });

  it("deleting a golden set cancels its running jobs and their runs stop", async () => {
    const context = await createTestContext();
    const { editor } = await people(context);
    const agent = await agentWithClient(context, editor.cookie);
    const golden = await goldenSet(context, editor.cookie, agent);
    const started = await startJob(context, editor.cookie, golden.set.id);
    expect((await call(context, editor.cookie, "DELETE", `/api/agent-golden-sets/${golden.set.id}`)).statusCode).toBe(200);
    // The job was canceled (its runs ended, so their tokens stopped working), then went with its set.
    expect((await context.store.getAgentRun(started.runs[0]!.run.id))).toMatchObject({ status: "error", error: "The replay job was canceled." });
    expect(await context.store.getEvalRun(started.job.id)).toBeNull();
    expect((await context.store.listAuditLogs({ resourceType: "golden_set" })).items.map((entry) => entry.eventType)).toContain("agent.golden_set.deleted");
    expect(await context.store.getEvalDataset(golden.set.id)).toBeNull();

    // A job canceled on its own.
    const golden2 = await goldenSet(context, editor.cookie, agent);
    const other = await startJob(context, editor.cookie, golden2.set.id);
    expect((await call(context, editor.cookie, "POST", `/api/agent-replay-jobs/${other.job.id}/cancel`)).json<{ run: EvalRunView }>().run.status).toBe("canceled");
    expect((await call(context, editor.cookie, "POST", `/api/agent-replay-jobs/${other.job.id}/cancel`)).statusCode).toBe(409);
    // The end of a canceled job's run changes nothing.
    expect((await call(context, editor.cookie, "POST", `/api/agent-runs/${other.runs[0]!.run.id}/end`, { exitCode: 0 })).statusCode).toBe(409);
  });

  it("workflow routes treat agent rows as missing, and agent routes treat workflow rows as missing, admins included", async () => {
    const context = await createTestContext();
    const { admin, editor } = await people(context);
    const agent = await agentWithClient(context, editor.cookie);
    const golden = await goldenSet(context, editor.cookie, agent);
    const started = await startJob(context, editor.cookie, golden.set.id);
    await call(context, editor.cookie, "POST", `/api/agent-runs/${started.runs[0]!.run.id}/end`, { exitCode: 0 });
    const jobId = started.job.id;

    for (const [method, url] of [
      ["GET", `/api/replay/recordings/${golden.recordingId}`],
      ["DELETE", `/api/replay/recordings/${golden.recordingId}`],
      ["POST", `/api/replay/recordings/${golden.recordingId}/replay`],
      ["GET", `/api/eval/datasets/${golden.set.id}/fixtures`],
      ["POST", `/api/eval/datasets/${golden.set.id}/fixtures`],
      ["DELETE", `/api/eval/datasets/${golden.set.id}`],
      ["GET", `/api/eval/datasets/${golden.set.id}/export`],
      ["DELETE", `/api/eval/fixtures/${golden.caseId}`],
      ["GET", `/api/eval/runs/${jobId}`],
      ["POST", `/api/eval/runs/${jobId}/cancel`],
      ["GET", `/api/replay/runs/${jobId}`],
      ["POST", `/api/replay/runs/${jobId}/cancel`]
    ] as const) {
      const payload = method === "GET" || method === "DELETE" ? undefined : url.endsWith("/fixtures") ? { name: "x", input: {} } : {};
      const response = await call(context, admin.cookie, method, url, payload);
      expect(response.statusCode, `${method} ${url}: ${response.body}`).toBe(404);
    }
    const replayJob = await call(context, admin.cookie, "POST", "/api/replay/runs", { datasetIds: [golden.set.id] });
    expect([400, 404]).toContain(replayJob.statusCode);
    // Workflow lists never show them.
    expect((await call(context, admin.cookie, "GET", "/api/replay/recordings")).json<{ total: number }>().total).toBe(0);
    expect((await call(context, admin.cookie, "GET", "/api/replay/runs")).json<{ runs: unknown[] }>().runs).toEqual([]);
    // Everything is still there.
    expect(await context.store.getReplayRecording(golden.recordingId)).not.toBeNull();
    expect(await context.store.getEvalDataset(golden.set.id)).not.toBeNull();
    expect(await context.store.getEvalFixture(golden.caseId)).not.toBeNull();

    // A workflow's golden set, golden run and replay job, on the agent routes.
    await context.store.createEvalDataset({ id: "ds_wf", name: "Workflow set", workflowId: "wf-1", projectId: "proj-a" });
    await context.store.createEvalRun({ id: "run_wf", datasetId: "ds_wf", workflowId: "wf-1", kind: "replay", status: "completed" });
    await context.store.saveReplayRecording({
      id: "rec_wf",
      workflowId: "wf-1",
      projectId: "proj-a",
      name: "Workflow golden",
      notes: null,
      sourceExecutionId: "exec_wf",
      sourceTriggerType: "manual",
      sourceStatus: "success",
      workflowHash: "h",
      workflowSavedVersion: null,
      capturedWorkflowJson: "{}",
      inputJson: "null",
      nodeOutputsJson: "{}",
      factsJson: JSON.stringify({ status: "success", error: null, output: null, nodes: [], toolCalls: [], modelCalls: [], guard: [], totals: {} }),
      mcpCassetteJson: null,
      capabilities: { mcp: "none", models: "live", memory: "empty", workflowSource: "captured" },
      bytes: 10,
      truncated: false,
      createdAt: new Date().toISOString(),
      createdBy: null
    });
    for (const [method, url] of [
      ["GET", "/api/agent-golden-sets/ds_wf"],
      ["DELETE", "/api/agent-golden-sets/ds_wf"],
      ["POST", "/api/agent-golden-sets/ds_wf/replay-jobs"],
      ["DELETE", "/api/agent-golden-sets/ds_wf/cases/x"],
      ["GET", "/api/agent-replay-jobs/run_wf"],
      ["POST", "/api/agent-replay-jobs/run_wf/cancel"],
      ["DELETE", "/api/agent-golden-runs/rec_wf"]
    ] as const) {
      const response = await call(context, admin.cookie, method, url, method === "POST" ? {} : undefined);
      expect(response.statusCode, `${method} ${url}: ${response.body}`).toBe(404);
    }
    expect(await context.store.getEvalDataset("ds_wf")).not.toBeNull();
    expect(await context.store.getReplayRecording("rec_wf")).not.toBeNull();
  });
});

describe("agent CI limits, tokens and toolsets", () => {
  const serviceFor = (store: Store, extra: Partial<ConstructorParameters<typeof AgentCiService>[0]> = {}) =>
    new AgentCiService({ store, maxPerAgent: 10, maxRecordingBytes: 1 << 22, maxTotalBytes: 1 << 30, maxCases: 200, maxExecutions: 500, defaultMaxCostUsd: 5, idleMs: 60_000, ...extra });

  it("saving golden runs at the same time never goes past the per-agent count", async () => {
    const context = await createTestContext();
    const { editor } = await people(context);
    const agent = await agentWithClient(context, editor.cookie);
    const runIds = [];
    for (let index = 0; index < 4; index += 1) runIds.push(await recordedRun(context, editor.cookie, agent, GOLDEN));
    const service = serviceFor(context.store, { maxPerAgent: 2 });
    const runs = await Promise.all(runIds.map(async (runId) => (await context.store.getAgentRun(runId))!));
    const outcomes = await Promise.allSettled(runs.map(async (run) => await service.promote(run, agent, { setName: "Race" }, editor.user)));
    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(2);
    expect(outcomes.filter((outcome) => outcome.status === "rejected").map((outcome) => (outcome as PromiseRejectedResult).reason.code)).toEqual(["limit", "limit"]);
    // One set, made once, with the two saved cases; no golden run left without its case.
    const sets = (await call(context, editor.cookie, "GET", `/api/agents/${agent.id}/golden-sets`)).json<{ items: Array<{ id: string; cases: number }> }>().items;
    expect(sets).toHaveLength(1);
    expect(sets[0]!.cases).toBe(2);
    expect((await context.store.listReplayRecordings({ agentId: agent.id, status: "golden" })).total).toBe(2);
  });

  it("a max cost of 0 means no cap", async () => {
    const context = await createTestContext();
    const { editor } = await people(context);
    const agent = await agentWithClient(context, editor.cookie);
    const first = await goldenSet(context, editor.cookie, agent);
    const runId = await recordedRun(context, editor.cookie, agent, GOLDEN);
    expect((await call(context, editor.cookie, "POST", `/api/agent-runs/${runId}/golden`, { setId: first.set.id })).statusCode).toBe(201);
    const started = await startJob(context, editor.cookie, first.set.id, { maxCostUsd: 0 });
    expect(started.runs).toHaveLength(2);
    for (const ticket of started.runs) {
      await gatewayCalls(context.store, ticket.run.id, GOLDEN);
      await context.store.noteAgentRunCall(ticket.run.id, { now: new Date().toISOString(), costUsd: 3 });
      await call(context, editor.cookie, "POST", `/api/agent-runs/${ticket.run.id}/end`, { exitCode: 0 });
    }
    expect((await job(context, editor.cookie, started.job.id))).toMatchObject({ status: "completed", summary: { pass: 2 } });
    // A cap of 1 stops the job after the first case.
    const capped = await startJob(context, editor.cookie, first.set.id, { maxCostUsd: 1 });
    await gatewayCalls(context.store, capped.runs[0]!.run.id, GOLDEN);
    await context.store.noteAgentRunCall(capped.runs[0]!.run.id, { now: new Date().toISOString(), costUsd: 3 });
    await call(context, editor.cookie, "POST", `/api/agent-runs/${capped.runs[0]!.run.id}/end`, { exitCode: 0 });
    expect((await job(context, editor.cookie, capped.job.id)).error).toMatch(/budget_exhausted/);
  });

  it("the sweep scores a case whose runs all ended without the end hook, before the run's cassette is finalized", async () => {
    const context = await createTestContext();
    const { editor } = await people(context);
    const agent = await agentWithClient(context, editor.cookie);
    const golden = await goldenSet(context, editor.cookie, agent);
    // An instance stopped between ending each run and finalizing it: no hook, no `mcpcas_run_<id>` row yet.
    const clean = await startJob(context, editor.cookie, golden.set.id);
    const missed = await startJob(context, editor.cookie, golden.set.id);
    await gatewayCalls(context.store, clean.runs[0]!.run.id, GOLDEN);
    await gatewayCalls(context.store, missed.runs[0]!.run.id, [GOLDEN[0]!], { miss: GOLDEN[1]! });
    for (const started of [clean, missed]) {
      await context.store.endAgentRun(started.runs[0]!.run.id, { status: "success", exitCode: 0, error: null, now: new Date().toISOString() });
      expect(await context.store.getMcpCassette(agentRunCassetteId(started.runs[0]!.run.id))).toBeNull();
      expect(await context.store.listEvalResults(started.job.id)).toEqual([]);
    }
    // Not old yet: every run of each case has ended, so the sweep scores them now.
    expect(await serviceFor(context.store).settleStrandedJobs()).toBe(2);
    expect((await job(context, editor.cookie, clean.job.id))).toMatchObject({ status: "completed", summary: { pass: 1 } });
    expect((await job(context, editor.cookie, missed.job.id))).toMatchObject({ status: "completed", summary: { error: 1 } });
    // Once only: a second pass (or s2's later finalize, which calls no hook) changes nothing.
    expect(await serviceFor(context.store).settleStrandedJobs()).toBe(0);
    expect(await context.store.listEvalResults(clean.job.id)).toHaveLength(1);
  });

  it("misses are scored from the run's live counter, also one that landed after the cassette was assembled", async () => {
    const context = await createTestContext();
    const { editor } = await people(context);
    const agent = await agentWithClient(context, editor.cookie);
    const golden = await goldenSet(context, editor.cookie, agent);
    const started = await startJob(context, editor.cookie, golden.set.id);
    const runId = started.runs[0]!.run.id;
    // The cassette and the rows show a clean run; only the run row's counter knows of the late miss.
    await gatewayCalls(context.store, runId, GOLDEN);
    await context.store.saveMcpCassette({ id: agentRunCassetteId(runId), executionId: runId, workflowId: null, workflowName: null, projectId: "proj-a", source: "gateway", cassette: cassetteOf(GOLDEN), createdBy: null });
    await context.store.endAgentRun(runId, { status: "success", exitCode: 0, error: null, now: new Date().toISOString() });
    const counters: Record<string, number> = { [runId]: 1 };
    expect(await serviceFor(context.store, { replayMisses: async (_store, id) => counters[id] ?? 0 }).settleStrandedJobs()).toBe(1);
    const scored = await job(context, editor.cookie, started.job.id);
    expect(scored.summary).toMatchObject({ pass: 0, error: 1 });
    expect(scored.results[0]!.agent!.attempts[0]!.misses).toBe(1);
  });

  it("a truncated run or cassette makes the case inconclusive", async () => {
    const context = await createTestContext();
    const { editor } = await people(context);
    const agent = await agentWithClient(context, editor.cookie);
    const golden = await goldenSet(context, editor.cookie, agent);
    // The run row says the recording was cut short.
    const cutRun = await startJob(context, editor.cookie, golden.set.id);
    await gatewayCalls(context.store, cutRun.runs[0]!.run.id, GOLDEN);
    await context.store.noteAgentRunCall(cutRun.runs[0]!.run.id, { now: new Date().toISOString(), truncated: true });
    await call(context, editor.cookie, "POST", `/api/agent-runs/${cutRun.runs[0]!.run.id}/end`, { exitCode: 0 });
    const first = await job(context, editor.cookie, cutRun.job.id);
    expect(first.summary).toMatchObject({ pass: 0, error: 1 });
    expect(first.results[0]!.error).toMatch(/truncated/);
    // The run's own cassette is marked truncated.
    const cutCassette = await startJob(context, editor.cookie, golden.set.id);
    const runId = cutCassette.runs[0]!.run.id;
    await gatewayCalls(context.store, runId, GOLDEN);
    await context.store.saveMcpCassette({ id: agentRunCassetteId(runId), executionId: runId, workflowId: null, workflowName: null, projectId: "proj-a", source: "gateway", cassette: { ...cassetteOf(GOLDEN), truncated: true }, createdBy: null });
    await call(context, editor.cookie, "POST", `/api/agent-runs/${runId}/end`, { exitCode: 0 });
    const second = await job(context, editor.cookie, cutCassette.job.id);
    expect(second.summary).toMatchObject({ pass: 0, error: 1 });
    expect(second.results[0]!.error).toMatch(/truncated/);
  });

  it("the stranded-job sweep pages through every running job", async () => {
    const context = await createTestContext();
    const { editor } = await people(context);
    const agent = await agentWithClient(context, editor.cookie);
    const golden = await goldenSet(context, editor.cookie, agent);
    const jobs = [];
    for (let index = 0; index < 5; index += 1) {
      const started = await startJob(context, editor.cookie, golden.set.id);
      await gatewayCalls(context.store, started.runs[0]!.run.id, GOLDEN);
      // Ended with no hook: only the sweep can score these.
      await context.store.endAgentRun(started.runs[0]!.run.id, { status: "success", exitCode: 0, error: null, now: new Date().toISOString() });
      jobs.push(started.job.id);
    }
    // One job still running (its run has not ended) sits on the first page and must not stop the sweep.
    const running = await startJob(context, editor.cookie, golden.set.id);
    expect(await serviceFor(context.store, { settlePageSize: 2 }).settleStrandedJobs()).toBe(5);
    for (const id of jobs) expect((await context.store.getEvalRun(id))?.status).toBe("completed");
    expect((await context.store.getEvalRun(running.job.id))?.status).toBe("running");
  });

  it("each case's start moves the job's live run tokens on by one run; ended runs and other jobs keep theirs", async () => {
    const context = await createTestContext();
    const { editor, viewer } = await people(context);
    const agent = await agentWithClient(context, editor.cookie);
    const first = await goldenSet(context, editor.cookie, agent);
    const runId = await recordedRun(context, editor.cookie, agent, GOLDEN);
    expect((await call(context, editor.cookie, "POST", `/api/agent-runs/${runId}/golden`, { setId: first.set.id })).statusCode).toBe(201);
    const started = await startJob(context, editor.cookie, first.set.id, { timeoutSeconds: 60 });
    expect(started.warnings).toEqual([]);
    const other = await startJob(context, editor.cookie, first.set.id, { timeoutSeconds: 60 });
    const expiry = async (token: string) => (await context.store.findAgentRunToken(parseAgentRunToken(token)!.prefix))?.expiresAt ?? null;
    const [one, two] = started.runs;
    // Every token first lasts one run (the default lifetime at least), not the whole job.
    const before = Date.parse((await expiry(one!.token))!);
    expect(before - Date.now()).toBeLessThanOrEqual(3600_000 + 5_000);

    // The first case ends; the second starts later: only the live tokens of this job move.
    await gatewayCalls(context.store, one!.run.id, GOLDEN);
    await call(context, editor.cookie, "POST", `/api/agent-runs/${one!.run.id}/end`, { exitCode: 0 });
    const endedExpiry = await expiry(one!.token);
    const otherExpiry = await expiry(other.runs[0]!.token);
    const service = serviceFor(context.store, { now: () => Date.now() + 50 * 60_000 });
    const moved = await service.startCaseRun((await context.store.getEvalRun(started.job.id))!, two!.run.id, null);
    expect(Date.parse(moved.tokenExpiresAt)).toBeGreaterThan(before);
    expect(await expiry(two!.token)).toBe(moved.tokenExpiresAt);
    expect(await expiry(one!.token)).toBe(endedExpiry);
    expect(await expiry(other.runs[0]!.token)).toBe(otherExpiry);

    // Through the route: viewers and runs of other jobs are refused; an ended run cannot start.
    const url = `/api/agent-replay-jobs/${started.job.id}/runs/${two!.run.id}/start`;
    expect((await call(context, viewer.cookie, "POST", url, {})).statusCode).toBe(403);
    expect((await call(context, editor.cookie, "POST", `/api/agent-replay-jobs/${started.job.id}/runs/${other.runs[0]!.run.id}/start`, {})).statusCode).toBe(404);
    expect((await call(context, editor.cookie, "POST", `/api/agent-replay-jobs/${started.job.id}/runs/${one!.run.id}/start`, {})).json()).toMatchObject({ code: "run_not_running" });
    const response = await call(context, editor.cookie, "POST", url, {});
    expect(response.statusCode, response.body).toBe(200);

    // A client that expires before the run could end: the lifetime stops there and a warning says so.
    const soon = new Date(Date.now() + 5 * 60_000).toISOString();
    const capped = await service.startCaseRun((await context.store.getEvalRun(started.job.id))!, two!.run.id, soon);
    expect(capped.warnings[0]).toMatch(/expires at/);
    expect(await expiry(two!.token)).toBe(moved.tokenExpiresAt);
  });

  it("lists the toolsets a run of the agent can call, through the client it would use", async () => {
    const context = await createTestContext();
    const { editor, viewer, outsider } = await people(context);
    const agent = await agentWithClient(context, editor.cookie);
    const listed = await call(context, editor.cookie, "GET", `/api/agents/${agent.id}/toolsets`);
    expect(listed.statusCode, listed.body).toBe(200);
    expect(listed.json()).toEqual({ clientId: "cl-a", toolsets: [{ id: "ts-a", slug: "ts-a", name: "ts-a" }] });
    expect((await call(context, viewer.cookie, "GET", `/api/agents/${agent.id}/toolsets`)).statusCode).toBe(403);
    expect((await call(context, outsider.cookie, "GET", `/api/agents/${agent.id}/toolsets`)).statusCode).toBe(404);
    expect((await call(context, editor.cookie, "GET", `/api/agents/${agent.id}/toolsets?clientId=cl-x`)).json()).toMatchObject({ code: "client_not_linked" });
  });
});

/**
 * End to end through the gateway: a record run whose tool calls go through /mcp with the run token, saved as golden,
 * then replayed with the gateway answering from the golden run's cassette (lane s2). Skipped until s2's replay
 * answering is merged; the lead enables it after the merge.
 */
describe.skip("agent replay through the real gateway (enabled after the s2 merge)", () => {
  it("records through /mcp, saves the run as golden and passes a replay answered from its cassette", async () => {
    const context = await createTestContext();
    const { editor } = await people(context);
    const agent = await agentWithClient(context, editor.cookie);
    const started = (await call(context, editor.cookie, "POST", `/api/agents/${agent.id}/runs`, { input: { ticket: "T-1" } })).json<AgentRunStartResponse>();
    const mcpCall = (token: string, name: string) =>
      context.app.inject({ method: "POST", url: "/mcp/ts-a", headers: { authorization: `Bearer ${token}`, accept: "application/json, text/event-stream" }, payload: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } } });
    for (const [, tool] of GOLDEN) expect((await mcpCall(started.token, tool)).statusCode).toBe(200);
    await call(context, editor.cookie, "POST", `/api/agent-runs/${started.run.id}/end`, { exitCode: 0, output: "ok" });
    const saved = (await call(context, editor.cookie, "POST", `/api/agent-runs/${started.run.id}/golden`, {})).json<AgentGoldenCreateResponse>();
    const replay = await startJob(context, editor.cookie, saved.set.id);
    for (const [, tool] of GOLDEN) expect((await mcpCall(replay.runs[0]!.token, tool)).statusCode).toBe(200);
    await call(context, editor.cookie, "POST", `/api/agent-runs/${replay.runs[0]!.run.id}/end`, { exitCode: 0, output: "ok" });
    expect((await job(context, editor.cookie, replay.job.id)).summary).toMatchObject({ pass: 1 });
  });
});
