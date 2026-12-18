/**
 * v86 (CI for any agent, Phase 1) — golden-set files of external agents (version 2) over the API and the CLI: export
 * and import round trips (into another agent, and into another deployment's database) with the replay facts intact,
 * signed and unsigned files and tampering, version 1 files unchanged, files refused by the other subject's routes,
 * access, the size caps and the golden-run limits, the re-scrub of a file that is not trusted, and imported golden runs
 * under legal holds and data-subject erasure like saved ones.
 *
 * The gateway side is simulated through the store, as in agent-ci.test.ts. Runs against the store TEST_STORE names
 * (SQLite by default; the Postgres suite runs it again).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import {
  MCP_CASSETTE_FORMAT,
  MCP_CASSETTE_VERSION,
  goldenSetSignedBytes,
  type AgentGoldenCreateResponse,
  type AgentGoldenSetDetail,
  type AgentReplayJobStartResponse,
  type AgentRunStartResponse,
  type ExternalAgent,
  type GoldenSetFile,
  type GoldenSetFileAgent,
  type McpCassette
} from "@ai-orchestrator/shared";
import { main as cliMain, type CliIo } from "../../../packages/cli/src/main.js";
import { createApp } from "./app.js";
import { parseConfig, type AppConfig } from "./config.js";
import type { Store } from "./db/store.js";
import { openTestStore } from "./test-support/test-store.js";
import { AuthService, type SafeUser, type UserRole } from "./services/auth-service.js";
import { SecretService } from "./services/secret-service.js";

interface TestContext {
  app: FastifyInstance;
  store: Store;
  authService: AuthService;
  secretService: SecretService;
  config: AppConfig;
  tempDir: string;
}

const contexts: TestContext[] = [];
const PLANTED = "sk-planted-AGENT-FILE-secret-5d0c2e7a91b3f846";

/**
 * A deployment with project A's toolset serving two registry servers named CRM and BILLING. The servers' ids default to
 * the ones the test cassettes record (`crm`, `billing`); another deployment passes its own, as real ids differ.
 */
async function createTestContext(overrides: Record<string, string> = {}, serverIds: { crm: string; billing: string } = { crm: "crm", billing: "billing" }): Promise<TestContext> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ao-agent-golden-file-"));
  const store = await openTestStore(path.join(tempDir, "orchestrator.db"));
  await store.ensureDefaultProject();
  await store.upsertProject({ id: "proj-a", name: "Project A", createdBy: "ana" });
  await store.upsertProject({ id: "proj-b", name: "Project B", createdBy: "ana" });
  await store.createMcpServer({ id: serverIds.crm, name: "CRM", adapterId: "mock-mcp", projectId: "proj-a" });
  await store.createMcpServer({ id: serverIds.billing, name: "BILLING", adapterId: "mock-mcp", projectId: "proj-a" });
  await store.createMcpToolset({
    id: "ts-a",
    slug: "ts-a",
    name: "ts-a",
    description: null,
    projectId: "proj-a",
    enabled: true,
    createdBy: null,
    members: [
      { kind: "server", serverId: serverIds.crm, toolGlob: null },
      { kind: "server", serverId: serverIds.billing, toolGlob: null }
    ]
  });
  for (const id of ["cl-a", "cl-a2"]) {
    await store.createMcpClient({ id, name: `Client ${id}`, tokenPrefix: `pre_${id}`, tokenHash: "h", toolsetIds: ["ts-a"], role: "operator", createdBy: null, createdByEmail: null, expiresAt: null });
  }
  const config = parseConfig({
    LOG_LEVEL: "fatal",
    SEED_SAMPLE_WORKFLOWS: "false",
    SECRET_MASTER_KEY_BASE64: crypto.randomBytes(32).toString("base64"),
    COOKIE_SECURE: "false",
    RATE_LIMIT_ENABLED: "false",
    MCP_PROBE_INTERVAL_MS: "0",
    GIT_SYNC_WORKDIR: path.join(tempDir, "sync"),
    PROJECT_ISOLATION: "strict",
    ...overrides
  });
  const secretService = new SecretService(store, config.SECRET_MASTER_KEY_BASE64);
  const authService = new AuthService(store, config.SESSION_TTL_HOURS);
  const app = await createApp(config, store, secretService, authService);
  await app.ready();
  const context: TestContext = { app, store, authService, secretService, config, tempDir };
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

async function agentWithClient(context: TestContext, cookie: string, clientId = "cl-a", name = "Support bot"): Promise<ExternalAgent> {
  const created = await call(context, cookie, "POST", "/api/agents", { name, projectId: "proj-a" });
  expect(created.statusCode, created.body).toBe(201);
  const agent = created.json<ExternalAgent>();
  expect((await call(context, cookie, "PUT", `/api/agents/${agent.id}/clients/${clientId}`, {})).statusCode).toBe(201);
  return (await call(context, cookie, "GET", `/api/agents/${agent.id}`)).json<ExternalAgent>();
}

type Tool = [server: string, tool: string];

function cassetteOf(tools: Tool[], answer = "answer"): McpCassette {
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
      result: { content: [{ type: "text", text: `${answer} ${index}` }] },
      at: index,
      durationMs: 3
    })),
    truncated: false,
    bytes: 100,
    llm: "not_recorded"
  };
}

const GOLDEN: Tool[] = [
  ["crm", "lookup_customer"],
  ["billing", "refund"]
];

/** A finished record run with a gateway cassette, as `l2m agent record` leaves it. */
async function recordedRun(context: TestContext, cookie: string, agent: ExternalAgent, tools: Tool[] = GOLDEN, exitCode = 0): Promise<string> {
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
  const ended = await call(context, cookie, "POST", `/api/agent-runs/${run.id}/end`, { exitCode, output: { answer: "refund approved" } });
  expect(ended.statusCode, ended.body).toBe(200);
  return run.id;
}

/** A golden set of `cases` golden runs of the agent. */
async function goldenSet(context: TestContext, cookie: string, agent: ExternalAgent, cases = 1): Promise<string> {
  let setId = "";
  for (let index = 0; index < cases; index += 1) {
    const runId = await recordedRun(context, cookie, agent);
    const saved = await call(context, cookie, "POST", `/api/agent-runs/${runId}/golden`, { name: `Case ${index + 1}`, scorers: [{ type: "json_equal", against: "baseline" }] });
    expect(saved.statusCode, saved.body).toBe(201);
    setId = saved.json<AgentGoldenCreateResponse>().set.id;
  }
  return setId;
}

async function exportFile(context: TestContext, cookie: string, setId: string, sign = false): Promise<GoldenSetFileAgent> {
  const response = await call(context, cookie, "GET", `/api/agent-golden-sets/${setId}/export${sign ? "?sign=true" : ""}`);
  expect(response.statusCode, response.body).toBe(200);
  return response.json<GoldenSetFileAgent>();
}

const importInto = (context: TestContext, cookie: string, agentId: string, file: unknown, extra: Record<string, unknown> = {}) =>
  call(context, cookie, "POST", `/api/agents/${agentId}/golden-sets/import`, { file, ...extra });

const verifyWithEmbeddedKey = (file: GoldenSetFileAgent): boolean => {
  const { keyId, publicKey, signedAt, signature } = file.signature!;
  return crypto.verify(
    null,
    Buffer.from(goldenSetSignedBytes(file as unknown as Record<string, unknown>, keyId, signedAt)),
    crypto.createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(publicKey, "base64")]), format: "der", type: "spki" }),
    Buffer.from(signature, "base64")
  );
};

const memoryIo = (env: Record<string, string | undefined>) => {
  let out = "";
  let err = "";
  const sink = (append: (text: string) => void) => ({ write: (chunk: string | Uint8Array) => (append(String(chunk)), true) }) as unknown as NodeJS.WritableStream;
  const io: CliIo = { stdin: process.stdin, stdout: sink((text) => (out += text)), stderr: sink((text) => (err += text)), env };
  return { io, out: () => out, err: () => err };
};

describe("golden-set files of external agents (version 2)", () => {
  it("exports an agent's set as a version 2 file with the replay facts, and imports it into another agent intact", async () => {
    const context = await createTestContext();
    const { admin, editor } = await people(context);
    const source = await agentWithClient(context, editor.cookie);
    const setId = await goldenSet(context, editor.cookie, source);

    const file = await exportFile(context, editor.cookie, setId);
    expect(file).toMatchObject({ format: "l2m.golden-set", version: 2, agent: { id: source.id, name: "Support bot" }, name: "Golden runs", exportedBy: editor.user.email });
    expect(file).not.toHaveProperty("workflow");
    expect(file.signature).toBeUndefined();
    const recording = file.cases[0]!.recording;
    expect(recording).toMatchObject({ subject: "agent", name: "Case 1", sourceStatus: "success", origin: "recorded", label: "abc123", exitCode: 0, input: { ticket: "T-1" }, truncated: false });
    expect(recording).not.toHaveProperty("workflow");
    expect(recording).not.toHaveProperty("workflowHash");
    expect(recording.facts.toolCalls.map((entry) => `${entry.server}/${entry.tool}`)).toEqual(["crm/lookup_customer", "billing/refund"]);
    expect(recording.facts).toMatchObject({ status: "success", output: { answer: "refund approved" } });
    expect((recording.cassette as McpCassette).entries.map((entry) => entry.name)).toEqual(["lookup_customer", "refund"]);
    expect(file.cases[0]!.scorers).toEqual([{ type: "json_equal", against: "baseline" }]);

    // Into another agent: refused without the switch, imported with it.
    const target = await agentWithClient(context, editor.cookie, "cl-a2", "Support bot v2");
    const refused = await importInto(context, editor.cookie, target.id, file);
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ code: "agent_mismatch" });
    expect(await context.store.listEvalDatasets({ agentId: target.id })).toEqual([]);
    const imported = await importInto(context, editor.cookie, target.id, file, { allowAgentMismatch: true, name: "From git" });
    expect(imported.statusCode, imported.body).toBe(201);
    const body = imported.json<{ dataset: { id: string; name: string; projectId: string; subjectKind: string; agentId: string }; imported: number; warnings: string[] }>();
    expect(body).toMatchObject({ imported: 1, dataset: { name: "From git", projectId: "proj-a", subjectKind: "agent", agentId: target.id } });
    expect(body.warnings.join(" ")).toContain(`exported from agent ${source.id}`);

    // The agent's golden-set routes see it as one of its sets, with the same tool sequence.
    const detail = (await call(context, editor.cookie, "GET", `/api/agent-golden-sets/${body.dataset.id}`)).json<AgentGoldenSetDetail>();
    expect(detail.items).toHaveLength(1);
    expect(detail.items[0]).toMatchObject({ name: "Case 1", toolSequence: ["crm/lookup_customer", "billing/refund"], sourceStatus: "success", scorers: [{ type: "json_equal", against: "baseline" }] });
    const stored = (await context.store.getReplayRecording(detail.items[0]!.recordingId!))!;
    expect(stored).toMatchObject({ subjectKind: "agent", agentId: target.id, workflowId: "", workflowHash: "", projectId: "proj-a", sourceExecutionId: null, sourceStatus: "success", input: { ticket: "T-1" } });
    expect(stored.capabilities).toMatchObject({ mcp: "cassette", origin: "imported", sourceAgentId: source.id, agentRun: { label: "abc123", exitCode: 0 } });
    expect(stored.facts).toMatchObject({ status: "success", output: { answer: "refund approved" } });
    expect(stored.mcpCassette!.entries.map((entry) => entry.name)).toEqual(["lookup_customer", "refund"]);
    expect((await context.store.listEvalFixtures(body.dataset.id))[0]).toMatchObject({ input: { ticket: "T-1" } });
    // Within the agent's own lists, and not in any workflow's.
    expect((await call(context, editor.cookie, "GET", `/api/agents/${target.id}/golden-runs`)).json<{ total: number }>().total).toBe(1);
    expect((await context.store.listEvalDatasets({})).map((entry) => entry.id)).not.toContain(body.dataset.id);

    // A replay job runs the imported set: one run and token per case, answered from the imported recording.
    const job = await call(context, editor.cookie, "POST", `/api/agent-golden-sets/${body.dataset.id}/replay-jobs`, {});
    expect(job.statusCode, job.body).toBe(201);
    const started = job.json<AgentReplayJobStartResponse>();
    expect(started.runs).toHaveLength(1);
    expect((await context.store.getAgentRun(started.runs[0]!.run.id))?.replayRecordingId).toBe(stored.id);

    // Exported again, the case says where it came from; it stays imported even when the file says otherwise.
    const again = await exportFile(context, admin.cookie, body.dataset.id);
    expect(again.cases[0]!.recording).toMatchObject({ origin: "imported", sourceAgentId: source.id, label: "abc123", exitCode: 0 });
    const relabelled = JSON.parse(JSON.stringify(again)) as GoldenSetFileAgent;
    relabelled.cases[0]!.recording.origin = "recorded";
    const reimported = await importInto(context, editor.cookie, target.id, relabelled);
    expect(reimported.statusCode, reimported.body).toBe(201);
    const reimportedRun = (await context.store.listEvalFixtures(reimported.json<{ dataset: { id: string } }>().dataset.id))[0]!.recordingId!;
    expect((await context.store.getReplayRecordingSummary(reimportedRun))?.capabilities).toMatchObject({ origin: "imported", sourceAgentId: target.id });

    // Both sides audited.
    const events = (await context.store.listAuditLogs({ resourceType: "golden_set" })).items.map((entry) => entry.eventType);
    expect(events).toContain("agent.golden_set.exported");
    expect(events).toContain("agent.golden_set.imported");
  }, 60_000);

  it("moves a signed set to another deployment's database: signed there by another key, imported with the facts intact", async () => {
    const first = await createTestContext();
    const firstPeople = await people(first);
    const agent = await agentWithClient(first, firstPeople.editor.cookie);
    const setId = await goldenSet(first, firstPeople.editor.cookie, agent, 2);

    // Signing is for deployment admins; builders export unsigned.
    expect((await call(first, firstPeople.editor.cookie, "GET", `/api/agent-golden-sets/${setId}/export?sign=true`)).statusCode).toBe(403);
    const signed = await exportFile(first, firstPeople.admin.cookie, setId, true);
    expect(signed.signature).toMatchObject({ algorithm: "Ed25519" });
    expect(verifyWithEmbeddedKey(signed)).toBe(true);
    // Any change after signing breaks it.
    const tampered = JSON.parse(JSON.stringify(signed)) as GoldenSetFileAgent;
    tampered.cases[0]!.recording.label = "edited";
    expect(verifyWithEmbeddedKey(tampered)).toBe(false);

    // On the deployment that signed it, the signature verifies and no warning is given; a changed file gets one.
    const same = await importInto(first, firstPeople.editor.cookie, agent.id, signed);
    expect(same.statusCode, same.body).toBe(201);
    expect(same.json<{ warnings: string[] }>().warnings).toEqual([]);
    const changed = await importInto(first, firstPeople.editor.cookie, agent.id, tampered);
    expect(changed.statusCode, changed.body).toBe(201);
    expect(changed.json<{ warnings: string[] }>().warnings.join(" ")).toContain("cannot verify");
    const audits = (await first.store.listAuditLogs({ resourceType: "golden_set" })).items.filter((entry) => entry.eventType === "agent.golden_set.imported");
    expect(audits.map((entry) => (entry.metadata as { signature: string }).signature).sort()).toEqual(["unverified", "verified"]);

    // Another deployment: its own database, signing key and server ids (the servers have the same names).
    const second = await createTestContext({}, { crm: "mcp_second_crm", billing: "mcp_second_billing" });
    const secondPeople = await people(second);
    const there = await agentWithClient(second, secondPeople.editor.cookie);
    const moved = await importInto(second, secondPeople.editor.cookie, there.id, signed, { allowAgentMismatch: true });
    expect(moved.statusCode, moved.body).toBe(201);
    expect(moved.json<{ imported: number; warnings: string[] }>()).toMatchObject({ imported: 2 });
    expect(moved.json<{ warnings: string[] }>().warnings.join(" ")).toContain("cannot verify");
    expect(moved.json<{ warnings: string[] }>().warnings.join(" ")).toContain("2 servers were matched by name to this deployment's server in the agent's project: CRM, BILLING.");
    const datasetId = moved.json<{ dataset: { id: string } }>().dataset.id;
    const fixtures = await second.store.listEvalFixtures(datasetId);
    expect(fixtures.map((fixture) => fixture.name)).toEqual(["Case 1", "Case 2"]);
    for (const fixture of fixtures) {
      const recording = (await second.store.getReplayRecording(fixture.recordingId!))!;
      expect(recording).toMatchObject({ subjectKind: "agent", agentId: there.id, input: { ticket: "T-1" }, facts: { status: "success", output: { answer: "refund approved" } } });
      // Filed under this deployment's servers, so the gateway answers the agent's calls from it.
      expect(recording.facts.toolCalls.map((entry) => `${entry.server}/${entry.tool}`)).toEqual(["mcp_second_crm/lookup_customer", "mcp_second_billing/refund"]);
      expect(recording.mcpCassette!.servers.map((server) => [server.key, server.label])).toEqual([
        ["registry:mcp_second_crm", "CRM"],
        ["registry:mcp_second_billing", "BILLING"]
      ]);
      expect(recording.mcpCassette!.entries.map((entry) => entry.server)).toEqual(["registry:mcp_second_crm", "registry:mcp_second_billing"]);
      // The claimed recording time is kept (never later than the import).
      expect(Date.parse(recording.createdAt)).toBeLessThanOrEqual(Date.now());
    }
    // An unsigned file works the same.
    const unsigned = await importInto(second, secondPeople.editor.cookie, there.id, await exportFile(first, firstPeople.editor.cookie, setId), { allowAgentMismatch: true });
    expect(unsigned.statusCode, unsigned.body).toBe(201);
    expect(unsigned.json<{ warnings: string[] }>().warnings.join(" ")).not.toContain("verify");
  }, 60_000);

  it("keeps version 1 files for workflows, and refuses a file of one subject on the other's routes", async () => {
    const context = await createTestContext();
    const { admin, editor } = await people(context);
    const agent = await agentWithClient(context, editor.cookie);
    const setId = await goldenSet(context, editor.cookie, agent);
    const agentFile = await exportFile(context, editor.cookie, setId);

    // A workflow's set and import: a version 1 file, as before.
    await context.store.upsertWorkflow({
      id: "wf-1",
      name: "Workflow",
      schemaVersion: "1.0.0",
      workflowVersion: 1,
      projectId: "proj-a",
      nodes: [
        { id: "start", type: "manual_trigger", name: "Start", position: { x: 0, y: 0 }, config: {} },
        { id: "out", type: "output", name: "Out", position: { x: 200, y: 0 }, config: { responseTemplate: "done" } }
      ],
      edges: [{ id: "e1", source: "start", target: "out" }]
    });
    const executed = await call(context, editor.cookie, "POST", "/api/workflows/wf-1/execute", { input: {} });
    expect(executed.statusCode, executed.body).toBe(200);
    const recording = await call(context, editor.cookie, "POST", "/api/replay/recordings", { executionId: executed.json<{ executionId: string }>().executionId, name: "Workflow case" });
    expect(recording.statusCode, recording.body).toBe(201);
    const workflowSet = await call(context, editor.cookie, "POST", "/api/eval/datasets", { name: "Workflow suite", workflowId: "wf-1" });
    expect(workflowSet.statusCode, workflowSet.body).toBe(200);
    const workflowSetId = workflowSet.json<{ dataset: { id: string } }>().dataset.id;
    const added = await call(context, editor.cookie, "POST", `/api/eval/datasets/${workflowSetId}/recordings`, { recordingId: recording.json<{ recording: { id: string } }>().recording.id });
    expect(added.statusCode, added.body).toBe(201);
    const workflowFile = (await call(context, editor.cookie, "GET", `/api/eval/datasets/${workflowSetId}/export`)).json<GoldenSetFile>();
    expect(workflowFile).toMatchObject({ version: 1, workflow: { id: "wf-1" } });
    expect(workflowFile.cases[0]!.recording).toHaveProperty("workflowHash");
    const workflowImport = await call(context, editor.cookie, "POST", "/api/eval/datasets/import", { file: workflowFile, workflowId: "wf-1" });
    expect(workflowImport.statusCode, workflowImport.body).toBe(201);
    expect(workflowImport.json()).not.toHaveProperty("dataset.agentId");

    // Cross-subject: each route refuses the other's file, before anything is written.
    const before = (await context.store.listEvalDatasets({ agentId: agent.id })).length;
    const agentIntoWorkflow = await call(context, editor.cookie, "POST", "/api/eval/datasets/import", { file: agentFile, workflowId: "wf-1" });
    expect(agentIntoWorkflow.statusCode).toBe(400);
    expect(agentIntoWorkflow.json()).toMatchObject({ code: "wrong_subject" });
    const workflowIntoAgent = await importInto(context, editor.cookie, agent.id, workflowFile);
    expect(workflowIntoAgent.statusCode).toBe(400);
    expect(workflowIntoAgent.json()).toMatchObject({ code: "wrong_subject" });
    expect((await context.store.listEvalDatasets({ agentId: agent.id })).length).toBe(before);
    // A version 1 file relabelled as version 2 is not an agent's file either.
    expect((await importInto(context, editor.cookie, agent.id, { ...workflowFile, version: 2 })).statusCode).toBe(400);

    // Each export reads the other's set as missing, admins included.
    expect((await call(context, admin.cookie, "GET", `/api/eval/datasets/${setId}/export`)).statusCode).toBe(404);
    expect((await call(context, admin.cookie, "GET", `/api/agent-golden-sets/${workflowSetId}/export`)).statusCode).toBe(404);
  }, 60_000);

  it("follows the agent's project: exporting needs edit access, importing needs a builder with edit access", async () => {
    const context = await createTestContext();
    const { editor, viewer, outsider } = await people(context);
    const agent = await agentWithClient(context, editor.cookie);
    const setId = await goldenSet(context, editor.cookie, agent);
    const file = await exportFile(context, editor.cookie, setId);

    // A viewer sees the set but not the run bodies a file carries.
    expect((await call(context, viewer.cookie, "GET", `/api/agent-golden-sets/${setId}`)).statusCode).toBe(200);
    expect((await call(context, viewer.cookie, "GET", `/api/agent-golden-sets/${setId}/export`)).statusCode).toBe(403);
    expect((await call(context, outsider.cookie, "GET", `/api/agent-golden-sets/${setId}/export`)).statusCode).toBe(404);
    expect((await context.app.inject({ method: "GET", url: `/api/agent-golden-sets/${setId}/export` })).statusCode).toBe(401);

    expect((await importInto(context, viewer.cookie, agent.id, file)).statusCode).toBe(403);
    expect((await importInto(context, outsider.cookie, agent.id, file)).statusCode).toBe(404);
    expect((await importInto(context, editor.cookie, "agt_missing", file)).statusCode).toBe(404);
    expect((await context.app.inject({ method: "POST", url: `/api/agents/${agent.id}/golden-sets/import`, payload: { file } })).statusCode).toBe(401);
    expect((await importInto(context, editor.cookie, agent.id, file, { workflowId: "wf-1" })).statusCode).toBe(400);
  });

  it("re-scrubs every case on import: secret values, token shapes and credential keys never reach the store", async () => {
    const source = await createTestContext();
    const sourcePeople = await people(source);
    const agent = await agentWithClient(source, sourcePeople.editor.cookie);
    const file = await exportFile(source, sourcePeople.editor.cookie, await goldenSet(source, sourcePeople.editor.cookie, agent));

    // The receiving deployment holds a secret; the file (edited by hand) carries it, a token shape and credential keys.
    const target = await createTestContext();
    const targetPeople = await people(target);
    await target.secretService.createSecret({ name: "Planted", provider: "openai", value: PLANTED, projectId: "proj-a" });
    const there = await agentWithClient(target, targetPeople.editor.cookie);
    const edited = JSON.parse(JSON.stringify(file)) as GoldenSetFileAgent;
    const caseRecording = edited.cases[0]!.recording;
    caseRecording.input = { ticket: `T-1 ${PLANTED}`, apiKey: "plain-credential-value" };
    caseRecording.label = `build ${PLANTED}`;
    caseRecording.notes = `See ${PLANTED}`;
    const cassette = caseRecording.cassette as McpCassette;
    cassette.entries[0]!.args = { q: PLANTED, authorization: "Bearer abcdefghijklmnopqrstuvwxyz0123456789" };
    cassette.entries[0]!.result = { content: [{ type: "text", text: `token ${PLANTED}` }] };
    (caseRecording.facts as { output: unknown }).output = { answer: PLANTED };
    edited.description = `Copied with ${PLANTED}`;

    const imported = await importInto(target, targetPeople.editor.cookie, there.id, edited, { allowAgentMismatch: true });
    expect(imported.statusCode, imported.body).toBe(201);
    expect(imported.body).not.toContain(PLANTED);
    const datasetId = imported.json<{ dataset: { id: string } }>().dataset.id;
    const recordingId = (await target.store.listEvalFixtures(datasetId))[0]!.recordingId!;
    const stored = (await target.store.getReplayRecording(recordingId))!;
    const everything = JSON.stringify({ stored, fixtures: await target.store.listEvalFixtures(datasetId), dataset: await target.store.getEvalDataset(datasetId) });
    expect(everything).not.toContain(PLANTED);
    expect(everything).not.toContain("plain-credential-value");
    expect(everything).not.toContain("abcdefghijklmnopqrstuvwxyz0123456789");
    // The cassette still answers: its entries stay in order and the argument hash is taken over the scrubbed arguments.
    expect(stored.mcpCassette!.entries.map((entry) => entry.name)).toEqual(["lookup_customer", "refund"]);
    expect(stored.mcpCassette!.entries[0]!.argsHash).not.toBe(cassette.entries[0]!.argsHash);
    expect(stored.capabilities.scrubbed).toMatchObject({ input: true, output: true });
    // And the scrub runs again on the way out.
    const out = JSON.stringify(await exportFile(target, targetPeople.editor.cookie, datasetId));
    expect(out).not.toContain(PLANTED);
  }, 60_000);

  it("refuses broken files, files over the size caps and imports over the agent's golden-run count, leaving nothing behind", async () => {
    const context = await createTestContext({ REPLAY_RECORDINGS_MAX_PER_WORKFLOW: "3", REPLAY_JOB_MAX_CASES: "3", REPLAY_RECORDING_MAX_BYTES: "16384" });
    const { editor } = await people(context);
    const agent = await agentWithClient(context, editor.cookie);
    const file = await exportFile(context, editor.cookie, await goldenSet(context, editor.cookie, agent, 2));
    const setsBefore = (await context.store.listEvalDatasets({ agentId: agent.id })).length;
    const goldenRuns = async () => (await context.store.listReplayRecordings({ agentId: agent.id, status: "golden" })).total;
    const runsBefore = await goldenRuns();
    const nothingWritten = async () => {
      expect((await context.store.listEvalDatasets({ agentId: agent.id })).length).toBe(setsBefore);
      expect(await goldenRuns()).toBe(runsBefore);
    };
    const refused = async (body: unknown, status: number, code?: string) => {
      const response = await importInto(context, editor.cookie, agent.id, body);
      expect(response.statusCode, response.body).toBe(status);
      if (code) expect(response.json()).toMatchObject({ code });
      await nothingWritten();
    };

    // Two golden runs already; two more would make four, over the agent's three: refused in the transaction.
    await refused(file, 409, "limit");
    // Within the count, one case imports.
    const one = { ...file, cases: [file.cases[0]] };
    expect((await importInto(context, editor.cookie, agent.id, one)).statusCode).toBe(201);
    const afterOne = await goldenRuns();
    expect(afterOne).toBe(runsBefore + 1);

    const fresh = await agentWithClient(context, editor.cookie, "cl-a2", "Other");
    // More cases than a replay job can run.
    const many = { ...file, cases: [file.cases[0], file.cases[0], file.cases[0], file.cases[0]] };
    const tooMany = await importInto(context, editor.cookie, fresh.id, many, { allowAgentMismatch: true });
    expect(tooMany.statusCode).toBe(413);
    // A case over REPLAY_RECORDING_MAX_BYTES.
    const big = JSON.parse(JSON.stringify(one)) as GoldenSetFileAgent;
    big.cases[0]!.recording.input = { blob: "x".repeat(20_000) };
    expect((await importInto(context, editor.cookie, fresh.id, big, { allowAgentMismatch: true })).statusCode).toBe(413);
    // No cassette, an invalid cassette, a bad recording time, a bad case, too deep.
    const variant = (edit: (recording: GoldenSetFileAgent["cases"][number]["recording"]) => void) => {
      const copy = JSON.parse(JSON.stringify(one)) as GoldenSetFileAgent;
      edit(copy.cases[0]!.recording);
      return copy;
    };
    for (const [body, status] of [
      [variant((recording) => { recording.cassette = null; }), 400],
      [variant((recording) => { recording.cassette = { format: "other" }; }), 400],
      [variant((recording) => { recording.recordedAt = "1999-01-01T00:00:00.000Z"; }), 400],
      [variant((recording) => { (recording as { subject: string }).subject = "workflow"; }), 400],
      [{ ...one, cases: [{ name: "x" }] }, 400],
      [{ ...one, agent: { id: "a" } }, 400],
      [{ format: "l2m.golden-set", version: 3 }, 400]
    ] as Array<[unknown, number]>) {
      const response = await importInto(context, editor.cookie, fresh.id, body, { allowAgentMismatch: true });
      expect(response.statusCode, response.body).toBe(status);
    }
    let deep: unknown = "leaf";
    for (let level = 0; level < 80; level += 1) deep = { nested: deep };
    const tooDeep = variant((recording) => { recording.input = deep; });
    expect((await importInto(context, editor.cookie, fresh.id, tooDeep, { allowAgentMismatch: true })).statusCode).toBe(400);
    expect(await context.store.listEvalDatasets({ agentId: fresh.id })).toEqual([]);
    expect(await goldenRuns()).toBe(afterOne);
  }, 60_000);

  it("refuses an export over the import limit", async () => {
    const context = await createTestContext({ GOLDEN_SET_IMPORT_MAX_BYTES: "65536" });
    const { editor } = await people(context);
    const agent = await agentWithClient(context, editor.cookie);
    const setId = await goldenSet(context, editor.cookie, agent);
    // Grow the stored golden run past the file cap.
    const fixture = (await context.store.listEvalFixtures(setId))[0]!;
    const runId = await recordedRun(context, editor.cookie, agent);
    const huge = await context.store.saveMcpCassette({
      id: `cas_${crypto.randomUUID()}`,
      executionId: runId,
      workflowId: null,
      workflowName: null,
      projectId: agent.projectId,
      source: "gateway",
      cassette: cassetteOf(GOLDEN, "y".repeat(40_000)),
      createdBy: null
    });
    await context.store.setAgentRunCassette(runId, { cassetteId: huge.id, truncated: false });
    const saved = await call(context, editor.cookie, "POST", `/api/agent-runs/${runId}/golden`, { setId });
    expect(saved.statusCode, saved.body).toBe(201);
    expect(fixture.recordingId).toBeTruthy();
    const response = await call(context, editor.cookie, "GET", `/api/agent-golden-sets/${setId}/export`);
    expect(response.statusCode).toBe(413);
    expect(response.json<{ error: string }>().error).toContain("GOLDEN_SET_IMPORT_MAX_BYTES");
  });

  it("keeps imported golden runs under legal holds and data-subject erasure like saved ones", async () => {
    const context = await createTestContext();
    const { admin, editor } = await people(context);
    const agent = await agentWithClient(context, editor.cookie);
    const file = await exportFile(context, editor.cookie, await goldenSet(context, editor.cookie, agent));
    const imported = await importInto(context, editor.cookie, agent.id, file);
    expect(imported.statusCode, imported.body).toBe(201);
    const recordingId = (await context.store.listEvalFixtures(imported.json<{ dataset: { id: string } }>().dataset.id))[0]!.recordingId!;

    // The data-subject lookup reads it, as it reads every golden run.
    const searchable = await context.store.subjectTextRow("recording", recordingId);
    expect(searchable).toMatchObject({ id: recordingId, projectId: "proj-a", status: "golden" });
    expect(JSON.stringify(searchable!.texts)).toContain("T-1");

    // A hold on the agent's project keeps it: the delete route and an erasure both leave it.
    const hold = await call(context, admin.cookie, "POST", "/api/legal-holds", { name: "Matter", reason: "Litigation", scopeType: "project", scopeId: "proj-a" });
    expect(hold.statusCode, hold.body).toBe(201);
    const holdId = hold.json<{ hold?: { id: string }; id?: string }>().hold?.id ?? hold.json<{ id: string }>().id!;
    expect((await call(context, editor.cookie, "DELETE", `/api/agent-golden-runs/${recordingId}`)).statusCode).toBe(409);
    const held = await context.store.deleteSubjectRow("recording", recordingId);
    expect(held.deleted).toBe(false);
    expect(held.heldBy?.length).toBeGreaterThan(0);
    expect(await context.store.getReplayRecordingSummary(recordingId)).not.toBeNull();

    // Released, an erasure deletes it with its case.
    const released = await call(context, admin.cookie, "POST", `/api/legal-holds/${holdId}/release`, { reason: "Settled" });
    expect(released.statusCode, released.body).toBe(200);
    const erased = await context.store.deleteSubjectRow("recording", recordingId);
    expect(erased.deleted).toBe(true);
    expect(erased.cascaded.map((entry) => entry.kind)).toContain("fixture");
    expect(await context.store.getReplayRecordingSummary(recordingId)).toBeNull();
  }, 60_000);

  it("the CLI exports, verifies and imports an agent's set against a running server", async () => {
    const context = await createTestContext();
    const { admin } = await people(context);
    const agent = await agentWithClient(context, admin.cookie);
    const setId = await goldenSet(context, admin.cookie, agent);
    const created = await call(context, admin.cookie, "POST", "/api/auth/api-keys", { name: "ci" });
    expect(created.statusCode, created.body).toBe(200);
    await context.app.listen({ port: 0, host: "127.0.0.1" });
    const address = context.app.server.address();
    if (!address || typeof address === "string") throw new Error("not listening");
    const env = { L2M_API_URL: `http://127.0.0.1:${address.port}`, L2M_API_KEY: created.json<{ key: string }>().key };
    const out = path.join(context.tempDir, "agent.golden.json");

    // Without --agent: the workflow export does not know the set, so the agent's export answers.
    const exported = memoryIo(env);
    expect(await cliMain(["golden", "export", setId, "-o", out, "--sign"], exported.io), exported.err()).toBe(0);
    expect(fs.statSync(out).mode & 0o777).toBe(0o600);
    expect(JSON.parse(fs.readFileSync(out, "utf8"))).toMatchObject({ version: 2, agent: { id: agent.id } });
    const named = memoryIo(env);
    expect(await cliMain(["golden", "export", setId, "--agent", agent.id], named.io), named.err()).toBe(0);
    const wrongAgent = memoryIo(env);
    expect(await cliMain(["golden", "export", setId, "--agent", "agt_other"], wrongAgent.io)).toBe(1);

    const keys = (await call(context, admin.cookie, "GET", "/api/audit/signing-keys")).json<{ activeKeyId: string; keys: Array<{ keyId: string; publicKey: string }> }>();
    const publicKey = keys.keys.find((key) => key.keyId === keys.activeKeyId)!.publicKey;
    const verified = memoryIo({});
    expect(await cliMain(["golden", "verify", out, "--public-key", publicKey], verified.io), verified.out()).toBe(0);
    expect(verified.out()).toContain(`v2 (agent ${agent.id})`);
    const tampered = JSON.parse(fs.readFileSync(out, "utf8")) as GoldenSetFileAgent;
    tampered.cases[0]!.recording.label = "edited";
    const tamperedFile = path.join(context.tempDir, "tampered.json");
    fs.writeFileSync(tamperedFile, JSON.stringify(tampered));
    expect(await cliMain(["golden", "verify", tamperedFile, "--public-key", publicKey], memoryIo({}).io)).toBe(1);

    // Imported into the agent the file names (no flag), into another one with --agent, and never into a workflow.
    const importedIo = memoryIo(env);
    expect(await cliMain(["golden", "import", out, "--public-key", publicKey], importedIo.io), importedIo.err()).toBe(0);
    expect(importedIo.out()).toContain(`Imported 1 case`);
    expect(importedIo.out()).toContain(`of agent ${agent.id}`);
    const other = await agentWithClient(context, admin.cookie, "cl-a2", "Other");
    const mismatch = memoryIo(env);
    expect(await cliMain(["golden", "import", out, "--agent", other.id], mismatch.io)).toBe(1);
    expect(mismatch.err()).toContain("409");
    const allowed = memoryIo(env);
    expect(await cliMain(["golden", "import", out, "--agent", other.id, "--allow-other-agent"], allowed.io), allowed.err()).toBe(0);
    expect(await cliMain(["golden", "import", out, "--workflow", "wf-1"], memoryIo(env).io)).toBe(2);
    expect((await context.store.listEvalDatasets({ agentId: other.id })).length).toBe(1);
  }, 60_000);
});

describe("golden-set files of agents: what an import derives instead of trusting", () => {
  type Recording = GoldenSetFileAgent["cases"][number]["recording"];
  const variant = (file: GoldenSetFileAgent, edit: (recording: Recording) => void): GoldenSetFileAgent => {
    const copy = JSON.parse(JSON.stringify(file)) as GoldenSetFileAgent;
    edit(copy.cases[0]!.recording);
    return copy;
  };
  const storedOf = async (context: TestContext, response: { json: <T>() => T }) => {
    const datasetId = response.json<{ dataset: { id: string } }>().dataset.id;
    return (await context.store.getReplayRecording((await context.store.listEvalFixtures(datasetId))[0]!.recordingId!))!;
  };

  it("builds the facts from the cassette and the exit code, refuses a status they disagree with, and imports expected failures on purpose only", async () => {
    const context = await createTestContext();
    const { editor } = await people(context);
    const agent = await agentWithClient(context, editor.cookie);
    const file = await exportFile(context, editor.cookie, await goldenSet(context, editor.cookie, agent));
    const sets = async () => (await context.store.listEvalDatasets({ agentId: agent.id })).length;
    const before = await sets();

    // The status must agree everywhere: exit code, sourceStatus and the facts.
    for (const [edit, reason] of [
      [(recording: Recording) => { (recording.facts as { status: string }).status = "error"; }, "facts say"],
      [(recording: Recording) => { recording.exitCode = 3; }, "exited with code 3"],
      [(recording: Recording) => { recording.sourceStatus = "error"; (recording.facts as { status: string }).status = "error"; }, "exited with code 0 and no error"],
      [(recording: Recording) => { recording.sourceStatus = "canceled"; }, "sourceStatus must be"]
    ] as Array<[(recording: Recording) => void, string]>) {
      const response = await importInto(context, editor.cookie, agent.id, variant(file, edit));
      expect(response.statusCode, response.body).toBe(400);
      expect(response.json<{ error: string }>().error).toContain(reason);
    }
    expect(await sets()).toBe(before);

    // Tool calls, totals and sizes the file claims are replaced by what the cassette holds.
    const claimed = variant(file, (recording) => {
      (recording.facts as { toolCalls: unknown[] }).toolCalls = [{ nodeId: "", iteration: null, server: "mcp_elsewhere", tool: "never_on_cassette", args: null, argsHash: "", outcome: "ok", durationMs: 1 }];
      (recording.facts as { totals: Record<string, unknown> }).totals = { inputTokens: 9, outputTokens: 9, totalTokens: 18, costUsd: -5, durationMs: -1, modelCalls: 2, toolCalls: 99 };
      (recording.cassette as McpCassette).bytes = 0;
    });
    const imported = await importInto(context, editor.cookie, agent.id, claimed);
    expect(imported.statusCode, imported.body).toBe(201);
    const stored = await storedOf(context, imported);
    expect(stored.facts.toolCalls.map((call) => `${call.server}/${call.tool}`)).toEqual(["crm/lookup_customer", "billing/refund"]);
    expect(stored.facts.totals).toMatchObject({ costUsd: null, durationMs: null, modelCalls: 2, toolCalls: 2, inputTokens: 0 });
    expect(stored.mcpCassette!.bytes).toBe(Buffer.byteLength(JSON.stringify(stored.mcpCassette!.entries)));
    expect(stored.mcpCassette!.bytes).toBeGreaterThan(0);

    // A case that expects the agent to fail needs allowFailed, as saving a failed run does.
    const failing = variant(file, (recording) => {
      recording.exitCode = 2;
      recording.sourceStatus = "error";
      (recording.facts as { status: string; error: string | null }).status = "error";
    });
    const refused = await importInto(context, editor.cookie, agent.id, failing);
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ code: "run_failed" });
    const counted = await sets();
    const allowed = await importInto(context, editor.cookie, agent.id, failing, { allowFailed: true });
    expect(allowed.statusCode, allowed.body).toBe(201);
    expect(allowed.json<{ warnings: string[] }>().warnings.join(" ")).toContain("1 case expects the agent to fail");
    expect((await storedOf(context, allowed)).facts).toMatchObject({ status: "error", error: "exit code 2" });
    expect(await sets()).toBe(counted + 1);
  }, 60_000);

  it("remaps servers and workflow tools by name within the agent's project, and lists what it could not match", async () => {
    const context = await createTestContext();
    const { editor } = await people(context);
    // Two servers named DUP and a workflow tool on a second toolset of the project; a server named Secret B in another project.
    await context.store.createMcpServer({ id: "dup-1", name: "DUP", adapterId: "mock-mcp", projectId: "proj-a" });
    await context.store.createMcpServer({ id: "dup-2", name: "DUP", adapterId: "mock-mcp", projectId: "proj-a" });
    await context.store.createMcpServer({ id: "mcp_b", name: "Secret B", adapterId: "mock-mcp", projectId: "proj-b" });
    await context.store.upsertWorkflow({ id: "wf-lookup", name: "Lookup flow", schemaVersion: "1.0.0", workflowVersion: 1, projectId: "proj-a", nodes: [], edges: [] });
    await context.store.createMcpToolset({
      id: "ts-a2",
      slug: "ts-a2",
      name: "ts-a2",
      description: null,
      projectId: "proj-a",
      enabled: true,
      createdBy: null,
      members: [
        { kind: "server", serverId: "dup-1", toolGlob: null },
        { kind: "server", serverId: "dup-2", toolGlob: null },
        { kind: "workflow", workflowId: "wf-lookup" }
      ]
    });
    const agent = await agentWithClient(context, editor.cookie);
    const file = await exportFile(context, editor.cookie, await goldenSet(context, editor.cookie, agent));
    const edited = variant(file, (recording) => {
      const cassette = recording.cassette as McpCassette;
      const add = (registryServerId: string, label: string, tool: string) => {
        cassette.servers.push({ key: `registry:${registryServerId}`, adapterId: "http-mcp", registryServerId, label });
        cassette.entries.push({ ...cassette.entries[0]!, seq: cassette.entries.length + 1, server: `registry:${registryServerId}`, name: tool });
      };
      // The crm server under another deployment's id: matched by its name.
      cassette.servers[0] = { ...cassette.servers[0]!, key: "registry:mcp_old_crm", registryServerId: "mcp_old_crm", snapshotHash: "old" };
      for (const entry of cassette.entries) if (entry.server === "registry:crm") entry.server = "registry:mcp_old_crm";
      add("workflow:wf-old", "Lookup flow", "lookup");
      add("mcp_old_dup", "DUP", "dup_tool");
      add("mcp_old_search", "SEARCH", "search");
      add("mcp_b", "Fake", "spoof");
    });
    const imported = await importInto(context, editor.cookie, agent.id, edited);
    expect(imported.statusCode, imported.body).toBe(201);
    const warnings = imported.json<{ warnings: string[] }>().warnings.join("\n");
    expect(warnings).toContain("2 servers were matched by name to this deployment's server in the agent's project: CRM, Lookup flow.");
    expect(warnings).toContain("2 servers in the file match no server or workflow on the toolsets of the agent's project, by id or name: SEARCH, Fake.");
    expect(warnings).toContain("1 server in the file matches several servers or workflows of the agent's project by name, so it was left as recorded: DUP.");
    const stored = await storedOf(context, imported);
    expect(stored.facts.toolCalls.map((call) => `${call.server}/${call.tool}`)).toEqual([
      "crm/lookup_customer",
      "billing/refund",
      "workflow:wf-lookup/lookup",
      "mcp_old_dup/dup_tool",
      "mcp_old_search/search",
      "mcp_b/spoof"
    ]);
    expect(stored.mcpCassette!.servers.find((server) => server.registryServerId === "crm")).not.toHaveProperty("snapshotHash");

    // Names come from the registry only for servers of the agent's project: another project's server keeps the file's label.
    const detail = (await call(context, editor.cookie, "GET", `/api/agent-golden-sets/${imported.json<{ dataset: { id: string } }>().dataset.id}`)).json<AgentGoldenSetDetail>();
    expect(detail.items[0]!.serverLabels).toMatchObject({ crm: "CRM", billing: "BILLING", mcp_b: "Fake" });
    expect(JSON.stringify(detail)).not.toContain("Secret B");
  }, 60_000);

  it("names an imported set apart from the agent's sets, so Save as golden keeps adding to the original", async () => {
    const context = await createTestContext();
    const { editor } = await people(context);
    const agent = await agentWithClient(context, editor.cookie);
    const originalSet = await goldenSet(context, editor.cookie, agent);
    const file = await exportFile(context, editor.cookie, originalSet);
    const day = new Date().toISOString().slice(0, 10);
    const first = await importInto(context, editor.cookie, agent.id, file);
    expect(first.json<{ dataset: { name: string } }>().dataset.name).toBe(`Golden runs (imported ${day})`);
    const second = await importInto(context, editor.cookie, agent.id, file);
    expect(second.json<{ dataset: { name: string } }>().dataset.name).toBe(`Golden runs (imported ${day} 2)`);
    const named = await importInto(context, editor.cookie, agent.id, file, { name: "Release 1" });
    expect(named.json<{ dataset: { name: string } }>().dataset.name).toBe("Release 1");
    expect(named.json<{ warnings: string[] }>().warnings.join(" ")).not.toContain("already has a set named");
    // A requested name that is taken is changed too, and the import says so.
    const renamed = await importInto(context, editor.cookie, agent.id, file, { name: "Release 1" });
    expect(renamed.json<{ dataset: { name: string } }>().dataset.name).toBe(`Release 1 (imported ${day})`);
    expect(renamed.json<{ warnings: string[] }>().warnings).toContain(`This agent already has a set named "Release 1"; the file was imported as "Release 1 (imported ${day})".`);

    // Imports running at once pick their names in the store's transaction: no two sets share one.
    const racing = await Promise.all([1, 2, 3].map(() => importInto(context, editor.cookie, agent.id, file, { name: "Nightly" })));
    expect(racing.map((response) => response.statusCode)).toEqual([201, 201, 201]);
    const names = racing.map((response) => response.json<{ dataset: { name: string } }>().dataset.name);
    expect(new Set(names).size).toBe(3);
    expect([...names].sort()).toEqual(["Nightly", `Nightly (imported ${day})`, `Nightly (imported ${day} 2)`].sort());
    const all = (await context.store.listEvalDatasets({ agentId: agent.id })).map((dataset) => dataset.name);
    expect(new Set(all).size).toBe(all.length);

    const runId = await recordedRun(context, editor.cookie, agent);
    const saved = (await call(context, editor.cookie, "POST", `/api/agent-runs/${runId}/golden`, {})).json<AgentGoldenCreateResponse>();
    expect(saved.set.id).toBe(originalSet);
  }, 60_000);

  it("refuses a cassette whose servers and entries disagree, and drops the file's snapshot hashes", async () => {
    const context = await createTestContext();
    const { editor } = await people(context);
    const agent = await agentWithClient(context, editor.cookie);
    const file = await exportFile(context, editor.cookie, await goldenSet(context, editor.cookie, agent));
    const sets = (await context.store.listEvalDatasets({ agentId: agent.id })).length;
    for (const [edit, reason] of [
      // The server in the project, filed under another deployment's key: its facts would name it, its calls never match.
      [(cassette: McpCassette) => { cassette.servers[0] = { ...cassette.servers[0]!, key: "registry:mcp_other" }; for (const entry of cassette.entries) if (entry.server === "registry:crm") entry.server = "registry:mcp_other"; }, "under another key"],
      [(cassette: McpCassette) => { cassette.entries[0]!.server = "registry:nowhere"; }, "which the cassette does not list"],
      [(cassette: McpCassette) => { cassette.servers.push({ ...cassette.servers[0]! }); }, "twice"]
    ] as Array<[(cassette: McpCassette) => void, string]>) {
      const response = await importInto(context, editor.cookie, agent.id, variant(file, (recording) => edit(recording.cassette as McpCassette)));
      expect(response.statusCode, response.body).toBe(400);
      expect(response.json<{ error: string }>().error).toContain(reason);
    }
    expect((await context.store.listEvalDatasets({ agentId: agent.id })).length).toBe(sets);

    const hashed = variant(file, (recording) => {
      for (const server of (recording.cassette as McpCassette).servers) server.snapshotHash = "fromfile";
    });
    const imported = await importInto(context, editor.cookie, agent.id, hashed);
    expect(imported.statusCode, imported.body).toBe(201);
    const stored = await storedOf(context, imported);
    expect(stored.mcpCassette!.servers.map((server) => server.key)).toEqual(["registry:crm", "registry:billing"]);
    for (const server of stored.mcpCassette!.servers) expect(server).not.toHaveProperty("snapshotHash");
  }, 60_000);

  it("refuses an import over the deployment's golden-run bytes in the transaction, leaving nothing", async () => {
    const context = await createTestContext({ REPLAY_RECORDINGS_MAX_TOTAL_BYTES: "16384" });
    const { editor } = await people(context);
    const agent = await agentWithClient(context, editor.cookie);
    const file = await exportFile(context, editor.cookie, await goldenSet(context, editor.cookie, agent));
    const heavy = variant(file, (recording) => { recording.input = { blob: "x".repeat(8_000) }; });
    const two = { ...heavy, cases: [heavy.cases[0]!, { ...heavy.cases[0]!, name: "Second" }] };
    const runs = (await context.store.listReplayRecordings({ agentId: agent.id, status: "golden" })).total;
    const response = await importInto(context, editor.cookie, agent.id, two);
    expect(response.statusCode, response.body).toBe(409);
    expect(response.json<{ code: string; error: string }>()).toMatchObject({ code: "limit" });
    expect(response.json<{ error: string }>().error).toContain("REPLAY_RECORDINGS_MAX_TOTAL_BYTES");
    expect((await context.store.listReplayRecordings({ agentId: agent.id, status: "golden" })).total).toBe(runs);
    expect((await context.store.listEvalDatasets({ agentId: agent.id })).length).toBe(1);
  }, 60_000);

  it("checks and scrubs a model tape and the cassette's sampling exchanges, keeping the tape's request hashes", async () => {
    const context = await createTestContext();
    const { editor } = await people(context);
    await context.secretService.createSecret({ name: "Planted", provider: "openai", value: PLANTED, projectId: "proj-a" });
    const agent = await agentWithClient(context, editor.cookie);
    const file = await exportFile(context, editor.cookie, await goldenSet(context, editor.cookie, agent));
    const requestHash = "b".repeat(64);
    const tape = {
      format: "l2m.model-tape",
      version: 1,
      recordedAt: "2026-12-01T00:00:00.000Z",
      entries: [
        { nodeId: null, iteration: 0, seq: 1, providerId: "openai", model: "gpt-4o-mini", requestHash, request: { messages: [{ role: "user", content: PLANTED }], tools: null, params: null }, response: { text: PLANTED }, at: 0, durationMs: 1 }
      ],
      truncated: false,
      bytes: 0
    };
    const withTape = variant(file, (recording) => {
      recording.modelTape = tape;
      const cassette = recording.cassette as McpCassette;
      cassette.entries[0]!.exchanges = [{ kind: "sampling", at: 0, request: { messages: [{ role: "user", content: PLANTED }] }, response: { text: `answer ${PLANTED}` } }];
    });
    const imported = await importInto(context, editor.cookie, agent.id, withTape);
    expect(imported.statusCode, imported.body).toBe(201);
    const stored = await storedOf(context, imported);
    expect(JSON.stringify(stored)).not.toContain(PLANTED);
    expect(stored.capabilities.models).toBe("tape");
    expect(stored.modelTape!.entries[0]!.requestHash).toBe(requestHash);
    expect(stored.modelTape!.bytes).toBe(Buffer.byteLength(JSON.stringify(stored.modelTape!.entries)));
    expect(stored.mcpCassette!.entries[0]!.exchanges).toHaveLength(1);
    // Exported again, the hashes survive the export scrub too.
    const again = await exportFile(context, editor.cookie, imported.json<{ dataset: { id: string } }>().dataset.id);
    expect((again.cases[0]!.recording.modelTape as { entries: Array<{ requestHash: string }> }).entries[0]!.requestHash).toBe(requestHash);

    const broken = variant(file, (recording) => { recording.modelTape = { ...tape, entries: [{ ...tape.entries[0]!, requestHash: "not-a-hash" }] }; });
    const refused = await importInto(context, editor.cookie, agent.id, broken);
    expect(refused.statusCode).toBe(400);
    expect(refused.json<{ error: string }>().error).toContain("model tape is not valid");
  }, 60_000);
});
