/**
 * v86 — external agent routes in the app: agent CRUD with project RBAC (strict isolation: non-members get 404,
 * project viewers read but do not write), linking gateway clients (an admin any client; a builder only a client whose
 * toolsets are all in the agent's project), starting a record run with its one-time run token, resolving the token
 * (hash only stored, expiry, end, unlink), ending a run (exit code, output, 1 MiB body cap), and lists and details.
 * Runs against the store TEST_STORE names (SQLite by default; the Postgres suite runs it again).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { AGENT_RUN_END_MAX_BYTES, type AgentRun, type AgentRunDetail, type AgentRunStartResponse, type ExternalAgent } from "@ai-orchestrator/shared";
import { createApp } from "./app.js";
import { parseConfig, type AppConfig } from "./config.js";
import type { Store } from "./db/store.js";
import { openTestStore } from "./test-support/test-store.js";
import { AuthService, type SafeUser, type UserRole } from "./services/auth-service.js";
import { SecretService } from "./services/secret-service.js";
import { hashSecret } from "./services/api-key-service.js";
import { isAgentRunToken, parseAgentRunToken, resolveAgentRunToken } from "./services/agent-run-tokens.js";

interface TestContext {
  app: FastifyInstance;
  store: Store;
  authService: AuthService;
  config: AppConfig;
  tempDir: string;
}

const contexts: TestContext[] = [];

async function createTestContext(env: Record<string, string> = {}): Promise<TestContext> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ao-external-agents-"));
  const store = await openTestStore(path.join(tempDir, "orchestrator.db"));
  await store.ensureDefaultProject();
  await store.upsertProject({ id: "proj-a", name: "Project A", createdBy: "ana" });
  await store.upsertProject({ id: "proj-b", name: "Project B", createdBy: "ana" });
  const toolset = (id: string, projectId: string) =>
    store.createMcpToolset({ id, slug: id, name: id, description: null, projectId, enabled: true, createdBy: null, members: [] });
  await toolset("ts-a", "proj-a");
  await toolset("ts-b", "proj-b");
  const client = (id: string, toolsetIds: string[]) =>
    store.createMcpClient({ id, name: `Client ${id}`, tokenPrefix: `pre_${id}`, tokenHash: "h", toolsetIds, role: "operator", createdBy: null, createdByEmail: null, expiresAt: null });
  await client("cl-a", ["ts-a"]);
  await client("cl-a2", ["ts-a"]);
  await client("cl-mixed", ["ts-a", "ts-b"]);
  const config = parseConfig({
    LOG_LEVEL: "fatal",
    SEED_SAMPLE_WORKFLOWS: "false",
    SECRET_MASTER_KEY_BASE64: crypto.randomBytes(32).toString("base64"),
    COOKIE_SECURE: "false",
    RATE_LIMIT_ENABLED: "false",
    MCP_PROBE_INTERVAL_MS: "0",
    GIT_SYNC_WORKDIR: path.join(tempDir, "sync"),
    PROJECT_ISOLATION: "strict",
    ...env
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

async function addMember(context: TestContext, admin: string, userId: string, role: "project_admin" | "editor" | "viewer", project = "proj-a"): Promise<void> {
  const response = await context.app.inject({ method: "POST", url: `/api/projects/${project}/members`, headers: { cookie: admin }, payload: { userId, role } });
  expect(response.statusCode, response.body).toBe(200);
}

function call(context: TestContext, cookie: string, method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE", url: string, payload?: unknown) {
  return context.app.inject({ method, url, headers: { cookie }, ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }) });
}

/** An admin, a builder editing proj-a, a builder viewing proj-a, a viewer of proj-a and a builder outside it. */
async function people(context: TestContext) {
  const admin = await login(context, "admin");
  const editor = await login(context, "builder");
  const projectViewer = await login(context, "builder");
  const viewer = await login(context, "viewer");
  const outsider = await login(context, "builder");
  await addMember(context, admin.cookie, editor.user.id, "editor");
  await addMember(context, admin.cookie, projectViewer.user.id, "viewer");
  await addMember(context, admin.cookie, viewer.user.id, "viewer");
  await addMember(context, admin.cookie, outsider.user.id, "editor", "proj-b");
  return { admin, editor, projectViewer, viewer, outsider };
}

describe("external agent routes", () => {
  it("agent CRUD follows the agent's project", async () => {
    const context = await createTestContext();
    const { admin, editor, projectViewer, viewer, outsider } = await people(context);

    expect((await call(context, viewer.cookie, "POST", "/api/agents", { name: "Bot", projectId: "proj-a" })).statusCode).toBe(403);
    expect((await call(context, projectViewer.cookie, "POST", "/api/agents", { name: "Bot", projectId: "proj-a" })).statusCode).toBe(403);
    expect((await call(context, outsider.cookie, "POST", "/api/agents", { name: "Bot", projectId: "proj-a" })).statusCode).toBe(404);
    expect((await call(context, editor.cookie, "POST", "/api/agents", { name: "", projectId: "proj-a" })).statusCode).toBe(400);
    const created = await call(context, editor.cookie, "POST", "/api/agents", { name: "Support bot", description: "Answers tickets", projectId: "proj-a" });
    expect(created.statusCode, created.body).toBe(201);
    const agent = created.json<ExternalAgent>();
    expect(agent).toMatchObject({ name: "Support bot", description: "Answers tickets", projectId: "proj-a", createdBy: editor.user.email, clients: [] });
    expect(agent.id).toMatch(/^agt_/);

    expect((await call(context, viewer.cookie, "GET", "/api/agents")).json<{ items: ExternalAgent[] }>().items.map((a) => a.id)).toEqual([agent.id]);
    expect((await call(context, outsider.cookie, "GET", "/api/agents")).json<{ items: ExternalAgent[] }>().items).toEqual([]);
    expect((await call(context, admin.cookie, "GET", "/api/agents")).json<{ items: ExternalAgent[] }>().items).toHaveLength(1);
    expect((await call(context, viewer.cookie, "GET", `/api/agents/${agent.id}`)).statusCode).toBe(200);
    expect((await call(context, outsider.cookie, "GET", `/api/agents/${agent.id}`)).statusCode).toBe(404);
    expect((await call(context, viewer.cookie, "GET", "/api/agents/agt_missing")).statusCode).toBe(404);

    expect((await call(context, projectViewer.cookie, "PATCH", `/api/agents/${agent.id}`, { name: "x" })).statusCode).toBe(403);
    expect((await call(context, editor.cookie, "PATCH", `/api/agents/${agent.id}`, {})).statusCode).toBe(400);
    const renamed = await call(context, editor.cookie, "PATCH", `/api/agents/${agent.id}`, { name: "Renamed", description: null });
    expect(renamed.statusCode, renamed.body).toBe(200);
    expect(renamed.json<ExternalAgent>()).toMatchObject({ name: "Renamed", description: null });

    expect((await call(context, outsider.cookie, "DELETE", `/api/agents/${agent.id}`)).statusCode).toBe(404);
    expect((await call(context, editor.cookie, "DELETE", `/api/agents/${agent.id}`)).statusCode).toBe(204);
    expect((await call(context, editor.cookie, "GET", `/api/agents/${agent.id}`)).statusCode).toBe(404);

    const audit = (await context.store.listAuditLogs({ resourceType: "external_agent" })).items.map((entry) => entry.eventType).sort();
    expect(audit).toEqual(["external_agent.created", "external_agent.deleted", "external_agent.updated"]);
  });

  it("linking clients: admins any client, builders only a client of the agent's project; one agent per client", async () => {
    const context = await createTestContext();
    const { admin, editor, projectViewer } = await people(context);
    const agent = (await call(context, editor.cookie, "POST", "/api/agents", { name: "Bot", projectId: "proj-a" })).json<ExternalAgent>();
    const other = (await call(context, editor.cookie, "POST", "/api/agents", { name: "Other", projectId: "proj-a" })).json<ExternalAgent>();

    expect((await call(context, projectViewer.cookie, "PUT", `/api/agents/${agent.id}/clients/cl-a`, {})).statusCode).toBe(403);
    expect((await call(context, editor.cookie, "PUT", `/api/agents/${agent.id}/clients/cl-missing`, {})).statusCode).toBe(404);
    const mixed = await call(context, editor.cookie, "PUT", `/api/agents/${agent.id}/clients/cl-mixed`, {});
    expect(mixed.statusCode).toBe(403);
    expect(mixed.json()).toMatchObject({ code: "client_outside_project" });
    expect((await call(context, admin.cookie, "PUT", `/api/agents/${agent.id}/clients/cl-mixed`, {})).statusCode).toBe(201);

    const linked = await call(context, editor.cookie, "PUT", `/api/agents/${agent.id}/clients/cl-a`, {});
    expect(linked.statusCode, linked.body).toBe(201);
    expect(linked.json()).toMatchObject({ clientId: "cl-a", clientName: "Client cl-a", recordRuns: false });
    const changed = await call(context, editor.cookie, "PUT", `/api/agents/${agent.id}/clients/cl-a`, { recordRuns: true });
    expect(changed.statusCode).toBe(200);
    expect(changed.json()).toMatchObject({ recordRuns: true });
    const taken = await call(context, editor.cookie, "PUT", `/api/agents/${other.id}/clients/cl-a`, {});
    expect(taken.statusCode).toBe(409);
    expect(taken.json()).toMatchObject({ code: "client_linked_elsewhere", agentId: agent.id });

    const found = await context.store.findExternalAgentForClient("cl-a");
    expect(found).toMatchObject({ agent: { id: agent.id }, recordRuns: true });

    await context.store.revokeMcpClient("cl-a2");
    expect((await call(context, editor.cookie, "PUT", `/api/agents/${agent.id}/clients/cl-a2`, {})).json()).toMatchObject({ code: "client_revoked" });

    expect((await call(context, editor.cookie, "DELETE", `/api/agents/${agent.id}/clients/cl-a`)).statusCode).toBe(204);
    expect((await call(context, editor.cookie, "DELETE", `/api/agents/${agent.id}/clients/cl-a`)).statusCode).toBe(404);
    expect(await context.store.findExternalAgentForClient("cl-a")).toBeNull();
  });

  it("a record run: token shown once, only its hash stored; resolve, end, and the token stops working", async () => {
    const context = await createTestContext();
    const { editor, projectViewer, viewer, outsider } = await people(context);
    const agent = (await call(context, editor.cookie, "POST", "/api/agents", { name: "Bot", projectId: "proj-a" })).json<ExternalAgent>();

    const noClient = await call(context, editor.cookie, "POST", `/api/agents/${agent.id}/runs`, {});
    expect(noClient.statusCode).toBe(409);
    expect(noClient.json()).toMatchObject({ code: "no_client" });
    await call(context, editor.cookie, "PUT", `/api/agents/${agent.id}/clients/cl-a`, {});
    expect((await call(context, projectViewer.cookie, "POST", `/api/agents/${agent.id}/runs`, {})).statusCode).toBe(403);
    expect((await call(context, editor.cookie, "POST", `/api/agents/${agent.id}/runs`, { kind: "replay" })).statusCode).toBe(400);

    const started = await call(context, editor.cookie, "POST", `/api/agents/${agent.id}/runs`, { input: { ticket: 42 }, label: "abc123", ttlSeconds: 600 });
    expect(started.statusCode, started.body).toBe(201);
    const body = started.json<AgentRunStartResponse>();
    expect(body.run).toMatchObject({ agentId: agent.id, clientId: "cl-a", kind: "record", status: "running", label: "abc123", createdBy: editor.user.email });
    expect(body.run).not.toHaveProperty("input");
    expect(isAgentRunToken(body.token)).toBe(true);
    const parsed = parseAgentRunToken(body.token)!;
    expect(Date.parse(body.tokenExpiresAt) - Date.parse(body.run.startedAt)).toBe(600_000);

    // Only the prefix and the hash of the secret are stored.
    const stored = await context.store.findAgentRunToken(parsed.prefix);
    expect(stored?.tokenHash).toBe(hashSecret(parsed.secret));
    expect(JSON.stringify(stored)).not.toContain(parsed.secret);

    const resolved = await resolveAgentRunToken(context.store, body.token);
    expect(resolved).toMatchObject({ ok: true, clientId: "cl-a", run: { id: body.run.id, status: "running" } });
    expect(await resolveAgentRunToken(context.store, `${body.token}x`)).toEqual({ ok: false, reason: "unknown" });
    expect(await resolveAgentRunToken(context.store, "l2m_mcp_abc.def")).toEqual({ ok: false, reason: "malformed" });
    expect(await resolveAgentRunToken(context.store, body.token, Date.parse(body.tokenExpiresAt))).toEqual({ ok: false, reason: "expired" });

    // Viewers see the run without its bodies; writers see them; outsiders get 404.
    const asViewer = (await call(context, viewer.cookie, "GET", `/api/agent-runs/${body.run.id}`)).json<AgentRunDetail>();
    expect(asViewer).toMatchObject({ input: null, output: null, bodiesHidden: true, status: "running" });
    expect((await call(context, editor.cookie, "GET", `/api/agent-runs/${body.run.id}`)).json<AgentRunDetail>()).toMatchObject({ input: { ticket: 42 }, bodiesHidden: false });
    expect((await call(context, outsider.cookie, "GET", `/api/agent-runs/${body.run.id}`)).statusCode).toBe(404);
    expect((await call(context, viewer.cookie, "GET", "/api/agent-runs/arun_missing")).statusCode).toBe(404);

    expect((await call(context, viewer.cookie, "POST", `/api/agent-runs/${body.run.id}/end`, { exitCode: 0 })).statusCode).toBe(403);
    expect((await call(context, projectViewer.cookie, "POST", `/api/agent-runs/${body.run.id}/end`, { exitCode: 0 })).statusCode).toBe(403);
    expect((await call(context, editor.cookie, "POST", `/api/agent-runs/${body.run.id}/end`, { output: "x" })).statusCode).toBe(400);
    const ended = await call(context, editor.cookie, "POST", `/api/agent-runs/${body.run.id}/end`, { exitCode: 0, output: { answer: "refunded" } });
    expect(ended.statusCode, ended.body).toBe(200);
    expect(ended.json<AgentRunDetail>()).toMatchObject({ status: "success", exitCode: 0, output: { answer: "refunded" } });
    expect(await resolveAgentRunToken(context.store, body.token)).toEqual({ ok: false, reason: "unknown" });
    const again = await call(context, editor.cookie, "POST", `/api/agent-runs/${body.run.id}/end`, { exitCode: 1 });
    expect(again.statusCode).toBe(409);
    expect(again.json()).toMatchObject({ code: "run_not_running", run: { status: "success" } });

    const failed = (await call(context, editor.cookie, "POST", `/api/agents/${agent.id}/runs`, {})).json<AgentRunStartResponse>();
    expect((await call(context, editor.cookie, "POST", `/api/agent-runs/${failed.run.id}/end`, { exitCode: 3, error: "crashed" })).json()).toMatchObject({ status: "error", exitCode: 3, error: "crashed" });

    const list = await call(context, viewer.cookie, "GET", `/api/agents/${agent.id}/runs?status=success`);
    expect(list.json<{ items: AgentRun[]; total: number }>()).toMatchObject({ total: 1, items: [{ id: body.run.id }] });
    expect((await call(context, viewer.cookie, "GET", `/api/agents/${agent.id}/runs`)).json<{ total: number }>().total).toBe(2);
    expect((await call(context, viewer.cookie, "GET", `/api/agents/${agent.id}/runs?kind=other`)).statusCode).toBe(400);
    expect((await call(context, outsider.cookie, "GET", `/api/agents/${agent.id}/runs`)).statusCode).toBe(404);

    const runAudit = (await context.store.listAuditLogs({ resourceType: "agent_run" })).items;
    expect(runAudit.map((entry) => entry.eventType).sort()).toEqual(["agent_run.ended", "agent_run.ended", "agent_run.started", "agent_run.started"]);
    expect(JSON.stringify(runAudit)).not.toContain(parsed.secret);
  });

  it("several clients: the run names one; unlinking the client stops its token", async () => {
    const context = await createTestContext();
    const { editor } = await people(context);
    const agent = (await call(context, editor.cookie, "POST", "/api/agents", { name: "Bot", projectId: "proj-a" })).json<ExternalAgent>();
    await call(context, editor.cookie, "PUT", `/api/agents/${agent.id}/clients/cl-a`, {});
    await call(context, editor.cookie, "PUT", `/api/agents/${agent.id}/clients/cl-a2`, {});
    expect((await call(context, editor.cookie, "POST", `/api/agents/${agent.id}/runs`, {})).json()).toMatchObject({ code: "client_required" });
    expect((await call(context, editor.cookie, "POST", `/api/agents/${agent.id}/runs`, { clientId: "cl-mixed" })).json()).toMatchObject({ code: "client_not_linked" });
    const started = (await call(context, editor.cookie, "POST", `/api/agents/${agent.id}/runs`, { clientId: "cl-a2" })).json<AgentRunStartResponse>();
    expect(started.run.clientId).toBe("cl-a2");
    expect((await resolveAgentRunToken(context.store, started.token)).ok).toBe(true);
    await call(context, editor.cookie, "DELETE", `/api/agents/${agent.id}/clients/cl-a2`);
    expect(await resolveAgentRunToken(context.store, started.token)).toEqual({ ok: false, reason: "unlinked" });
    await context.store.revokeMcpClient("cl-a");
    expect((await call(context, editor.cookie, "POST", `/api/agents/${agent.id}/runs`, {})).json()).toMatchObject({ code: "client_unusable" });
  });

  it("the end body is capped at 1 MiB", async () => {
    const context = await createTestContext();
    const { editor } = await people(context);
    const agent = (await call(context, editor.cookie, "POST", "/api/agents", { name: "Bot", projectId: "proj-a" })).json<ExternalAgent>();
    await call(context, editor.cookie, "PUT", `/api/agents/${agent.id}/clients/cl-a`, {});
    const started = (await call(context, editor.cookie, "POST", `/api/agents/${agent.id}/runs`, {})).json<AgentRunStartResponse>();
    const tooBig = await call(context, editor.cookie, "POST", `/api/agent-runs/${started.run.id}/end`, { exitCode: 0, output: "x".repeat(AGENT_RUN_END_MAX_BYTES) });
    expect(tooBig.statusCode).toBe(413);
    expect((await context.store.getAgentRun(started.run.id))!.status).toBe("running");
    const fits = await call(context, editor.cookie, "POST", `/api/agent-runs/${started.run.id}/end`, { exitCode: 0, output: "x".repeat(AGENT_RUN_END_MAX_BYTES - 1000) });
    expect(fits.statusCode, fits.body.slice(0, 200)).toBe(200);
  });

  it("with no agents, nothing new is written", async () => {
    const context = await createTestContext();
    const { admin } = await people(context);
    expect((await call(context, admin.cookie, "GET", "/api/agents")).json()).toEqual({ items: [] });
    expect(await context.store.listExternalAgents()).toEqual([]);
    expect(await context.store.findExternalAgentForClient("cl-a")).toBeNull();
  });
});
