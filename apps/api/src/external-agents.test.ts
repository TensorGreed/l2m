/**
 * v86 — external agent routes in the app: agent CRUD with project RBAC (strict isolation: non-members get 404,
 * project viewers read but do not write), linking gateway clients (an admin any client; a builder only a client whose
 * toolsets are all in the agent's project, any other reads as not found), starting a record run with its one-time run
 * token limited to the agent's project (checked again at start), resolving the token (hash only stored, expiry, end,
 * unlink, the client's state), ending a run (exit code, output, 1 MiB body cap), lists and details, and nothing
 * written while no agent exists.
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
import { testSql } from "./test-support/test-sql.js";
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
    // A client outside the project reads as missing, like one that does not exist.
    const mixed = await call(context, editor.cookie, "PUT", `/api/agents/${agent.id}/clients/cl-mixed`, {});
    expect(mixed.statusCode).toBe(404);
    expect(mixed.json()).toEqual({ error: "Client not found" });
    expect((await call(context, admin.cookie, "PUT", `/api/agents/${agent.id}/clients/cl-mixed`, {})).statusCode).toBe(201);

    const linked = await call(context, editor.cookie, "PUT", `/api/agents/${agent.id}/clients/cl-a`, {});
    expect(linked.statusCode, linked.body).toBe(201);
    expect(linked.json()).toMatchObject({ clientId: "cl-a", clientName: "Client cl-a", recordRuns: false });
    const changed = await call(context, editor.cookie, "PUT", `/api/agents/${agent.id}/clients/cl-a`, { recordRuns: true });
    expect(changed.statusCode).toBe(200);
    expect(changed.json()).toMatchObject({ recordRuns: true });
    // Nothing to change: the link as it is, nothing audited.
    for (const payload of [{}, { recordRuns: true }]) {
      const same = await call(context, editor.cookie, "PUT", `/api/agents/${agent.id}/clients/cl-a`, payload);
      expect(same.statusCode).toBe(200);
      expect(same.json()).toMatchObject({ clientId: "cl-a", recordRuns: true });
    }
    const linkAudit = (await context.store.listAuditLogs({ resourceType: "external_agent" })).items.map((entry) => entry.eventType).filter((type) => type.includes("client"));
    expect(linkAudit.sort()).toEqual(["external_agent.client_linked", "external_agent.client_linked", "external_agent.client_updated"]);
    const taken = await call(context, editor.cookie, "PUT", `/api/agents/${other.id}/clients/cl-a`, {});
    expect(taken.statusCode).toBe(409);
    expect(taken.json()).toMatchObject({ code: "client_linked_elsewhere", agentId: agent.id });

    // Linked to an agent of a project the caller cannot read: refused without naming that agent.
    await context.store.createMcpClient({ id: "cl-a3", name: "Client cl-a3", tokenPrefix: "pre_cl-a3", tokenHash: "h", toolsetIds: ["ts-a"], role: "operator", createdBy: null, createdByEmail: null, expiresAt: null });
    const hidden = (await call(context, admin.cookie, "POST", "/api/agents", { name: "Hidden", projectId: "proj-b" })).json<ExternalAgent>();
    expect((await call(context, admin.cookie, "PUT", `/api/agents/${hidden.id}/clients/cl-a3`, {})).statusCode).toBe(201);
    const elsewhere = await call(context, editor.cookie, "PUT", `/api/agents/${agent.id}/clients/cl-a3`, {});
    expect(elsewhere.statusCode).toBe(409);
    expect(elsewhere.json()).toEqual({ code: "client_linked_elsewhere", error: "The client is linked to another agent; unlink it there first" });

    const found = await context.store.findExternalAgentForClient("cl-a");
    expect(found).toMatchObject({ agent: { id: agent.id }, recordRuns: true });

    await context.store.revokeMcpClient("cl-a2");
    expect((await call(context, editor.cookie, "PUT", `/api/agents/${agent.id}/clients/cl-a2`, {})).json()).toMatchObject({ code: "client_revoked" });

    expect((await call(context, editor.cookie, "DELETE", `/api/agents/${agent.id}/clients/cl-a`)).statusCode).toBe(204);
    expect((await call(context, editor.cookie, "DELETE", `/api/agents/${agent.id}/clients/cl-a`)).statusCode).toBe(404);
    expect(await context.store.findExternalAgentForClient("cl-a")).toBeNull();
  });

  it("linkable clients: the picker lists what the caller may link, with clients linked elsewhere marked", async () => {
    const context = await createTestContext();
    const { admin, editor, projectViewer, outsider } = await people(context);
    const agent = (await call(context, editor.cookie, "POST", "/api/agents", { name: "Bot", projectId: "proj-a" })).json<ExternalAgent>();
    const other = (await call(context, editor.cookie, "POST", "/api/agents", { name: "Other", projectId: "proj-a" })).json<ExternalAgent>();
    const hidden = (await call(context, admin.cookie, "POST", "/api/agents", { name: "Hidden", projectId: "proj-b" })).json<ExternalAgent>();
    await context.store.createMcpClient({ id: "cl-a3", name: "Client cl-a3", tokenPrefix: "pre_cl-a3", tokenHash: "h", toolsetIds: ["ts-a"], role: "operator", createdBy: null, createdByEmail: null, expiresAt: null });
    await context.store.createMcpClient({ id: "cl-a4", name: "Client cl-a4", tokenPrefix: "pre_cl-a4", tokenHash: "h", toolsetIds: ["ts-a"], role: "operator", createdBy: null, createdByEmail: null, expiresAt: "2000-01-01T00:00:00.000Z" });
    expect((await call(context, editor.cookie, "PUT", `/api/agents/${agent.id}/clients/cl-a`, {})).statusCode).toBe(201);
    expect((await call(context, editor.cookie, "PUT", `/api/agents/${other.id}/clients/cl-a2`, {})).statusCode).toBe(201);
    expect((await call(context, admin.cookie, "PUT", `/api/agents/${hidden.id}/clients/cl-a3`, {})).statusCode).toBe(201);

    type Item = { id: string; name: string; linkedElsewhere: boolean; linkedAgentId: string | null; usable: boolean };
    const list = async (cookie: string) => {
      const response = await call(context, cookie, "GET", `/api/agents/${agent.id}/linkable-clients`);
      expect(response.statusCode, response.body).toBe(200);
      return response.json<{ items: Item[] }>().items;
    };
    // A builder: clients of the agent's project only (not cl-mixed), never its own linked client, sorted by name.
    expect(await list(editor.cookie)).toEqual([
      { id: "cl-a2", name: "Client cl-a2", linkedElsewhere: true, linkedAgentId: other.id, usable: true },
      // Linked to an agent the caller cannot read: marked, without naming it.
      { id: "cl-a3", name: "Client cl-a3", linkedElsewhere: true, linkedAgentId: null, usable: true },
      { id: "cl-a4", name: "Client cl-a4", linkedElsewhere: false, linkedAgentId: null, usable: false }
    ]);
    // A deployment admin: any client that is not revoked.
    await context.store.revokeMcpClient("cl-a4");
    expect((await list(admin.cookie)).map((item) => [item.id, item.linkedAgentId])).toEqual([
      ["cl-a2", other.id],
      ["cl-a3", hidden.id],
      ["cl-mixed", null]
    ]);
    // Write access to the agent's project is needed to see the picker.
    expect((await call(context, projectViewer.cookie, "GET", `/api/agents/${agent.id}/linkable-clients`)).statusCode).toBe(403);
    expect((await call(context, outsider.cookie, "GET", `/api/agents/${agent.id}/linkable-clients`)).statusCode).toBe(404);
  });

  it("Record runs on a client: one switch creates an agent named after it in its project, linked with Record runs on", async () => {
    const context = await createTestContext();
    const { admin, editor, projectViewer, outsider } = await people(context);
    const flip = (cookie: string, clientId: string, recordRuns: boolean) => call(context, cookie, "POST", `/api/mcp/clients/${clientId}/record-runs`, { recordRuns });

    // Off on a client no agent uses: nothing to do, nothing written.
    const idle = await flip(editor.cookie, "cl-a", false);
    expect(idle.statusCode, idle.body).toBe(200);
    expect(idle.json()).toEqual({ agent: null, link: null, created: false });
    expect(await context.store.listExternalAgents()).toEqual([]);

    const on = await flip(editor.cookie, "cl-a", true);
    expect(on.statusCode, on.body).toBe(201);
    const created = on.json<{ agent: ExternalAgent; link: { clientId: string; recordRuns: boolean }; created: boolean }>();
    expect(created).toMatchObject({ created: true, agent: { name: "Client cl-a", projectId: "proj-a" }, link: { clientId: "cl-a", recordRuns: true } });
    expect(await context.store.findExternalAgentForClient("cl-a")).toMatchObject({ agent: { id: created.agent.id }, recordRuns: true });
    const audit = (await context.store.listAuditLogs({ resourceType: "external_agent" })).items.map((entry) => entry.eventType).sort();
    expect(audit).toEqual(["external_agent.client_linked", "external_agent.created"]);

    // Again: the same agent, nothing new. Off: the link stays, Record runs goes off.
    expect((await flip(editor.cookie, "cl-a", true)).json()).toMatchObject({ created: false, agent: { id: created.agent.id }, link: { recordRuns: true } });
    const off = await flip(editor.cookie, "cl-a", false);
    expect(off.statusCode).toBe(200);
    expect(off.json()).toMatchObject({ created: false, agent: { id: created.agent.id }, link: { recordRuns: false } });
    expect(await context.store.listExternalAgents()).toHaveLength(1);

    // A client already linked to an agent: the switch changes that link.
    const agent = (await call(context, editor.cookie, "POST", "/api/agents", { name: "Bot", projectId: "proj-a" })).json<ExternalAgent>();
    expect((await call(context, editor.cookie, "PUT", `/api/agents/${agent.id}/clients/cl-a2`, {})).statusCode).toBe(201);
    expect((await flip(editor.cookie, "cl-a2", true)).json()).toMatchObject({ created: false, agent: { id: agent.id }, link: { recordRuns: true } });

    // Refusals: toolsets in several projects, no toolset, revoked, no edit access, no access at all.
    const spans = await flip(admin.cookie, "cl-mixed", true);
    expect(spans.statusCode).toBe(409);
    expect(spans.json()).toMatchObject({ code: "client_spans_projects" });
    expect([403, 404]).toContain((await flip(editor.cookie, "cl-mixed", true)).statusCode);
    await context.store.createMcpClient({ id: "cl-none", name: "Client cl-none", tokenPrefix: "pre_cl-none", tokenHash: "h", toolsetIds: [], role: "operator", createdBy: null, createdByEmail: null, expiresAt: null });
    expect((await flip(admin.cookie, "cl-none", true)).json()).toMatchObject({ code: "client_without_toolset" });
    expect((await flip(editor.cookie, "cl-none", true)).statusCode).toBe(404);
    await context.store.createMcpClient({ id: "cl-a5", name: "Client cl-a5", tokenPrefix: "pre_cl-a5", tokenHash: "h", toolsetIds: ["ts-a"], role: "operator", createdBy: null, createdByEmail: null, expiresAt: null });
    expect((await flip(projectViewer.cookie, "cl-a5", true)).statusCode).toBe(403);
    expect((await flip(outsider.cookie, "cl-a5", true)).statusCode).toBe(404);
    expect((await flip(editor.cookie, "cl-missing", true)).statusCode).toBe(404);
    await context.store.revokeMcpClient("cl-a5");
    expect((await flip(editor.cookie, "cl-a5", true)).json()).toMatchObject({ code: "client_revoked" });
    expect((await call(context, editor.cookie, "POST", "/api/mcp/clients/cl-a5/record-runs", { recordRuns: "yes" })).statusCode).toBe(400);

    // Two switches at once on a new client make one agent.
    await context.store.createMcpClient({ id: "cl-a6", name: "Client cl-a6", tokenPrefix: "pre_cl-a6", tokenHash: "h", toolsetIds: ["ts-a"], role: "operator", createdBy: null, createdByEmail: null, expiresAt: null });
    const both = await Promise.all([flip(editor.cookie, "cl-a6", true), flip(editor.cookie, "cl-a6", true)]);
    const codes = both.map((response) => response.statusCode);
    expect(codes.filter((code) => code === 201)).toHaveLength(1);
    expect([200, 409]).toContain(codes.find((code) => code !== 201));
    expect((await context.store.listExternalAgents()).filter((item) => item.name === "Client cl-a6")).toHaveLength(1);
    expect((await context.store.listExternalAgentClientOwners()).filter((owner) => owner.clientId === "cl-a6")).toHaveLength(1);
  });

  it("Record runs state per client: the agent is named only to readers, and canChange follows edit access", async () => {
    const context = await createTestContext();
    const { admin, editor, projectViewer, outsider, viewer } = await people(context);
    type State = { clientId: string; recordRuns: boolean; linked: boolean; agentId: string | null; agentName: string | null; canChange: boolean; reason: string | null };
    const states = async (cookie: string) => {
      const response = await call(context, cookie, "GET", "/api/mcp/clients/record-runs");
      expect(response.statusCode, response.body).toBe(200);
      return new Map(response.json<{ items: State[] }>().items.map((item) => [item.clientId, item]));
    };
    // cl-a records under an agent in proj-a; cl-b (proj-b) records under an agent in proj-b; cl-gone is revoked.
    const agentA = (await call(context, admin.cookie, "POST", "/api/agents", { name: "Bot A", projectId: "proj-a" })).json<ExternalAgent>();
    await call(context, admin.cookie, "PUT", `/api/agents/${agentA.id}/clients/cl-a`, { recordRuns: true });
    await context.store.createMcpClient({ id: "cl-b", name: "Client cl-b", tokenPrefix: "pre_cl-b", tokenHash: "h", toolsetIds: ["ts-b"], role: "operator", createdBy: null, createdByEmail: null, expiresAt: null });
    const agentB = (await call(context, admin.cookie, "POST", "/api/agents", { name: "Bot B", projectId: "proj-b" })).json<ExternalAgent>();
    await call(context, admin.cookie, "PUT", `/api/agents/${agentB.id}/clients/cl-b`, { recordRuns: true });
    await context.store.createMcpClient({ id: "cl-gone", name: "Client cl-gone", tokenPrefix: "pre_cl-gone", tokenHash: "h", toolsetIds: ["ts-a"], role: "operator", createdBy: null, createdByEmail: null, expiresAt: null });
    await context.store.revokeMcpClient("cl-gone");

    const byEditor = await states(editor.cookie);
    expect(byEditor.has("cl-gone")).toBe(false);
    expect(byEditor.get("cl-a")).toEqual({ clientId: "cl-a", recordRuns: true, linked: true, agentId: agentA.id, agentName: "Bot A", canChange: true, reason: null });
    // Recorded under an agent the editor cannot open: shown as recording, unnamed, not changeable, no project name.
    expect(byEditor.get("cl-b")).toEqual({ clientId: "cl-b", recordRuns: true, linked: true, agentId: null, agentName: null, canChange: false, reason: "Needs edit access to this client's project" });
    expect(byEditor.get("cl-a2")).toMatchObject({ recordRuns: false, linked: false, canChange: true, reason: null });
    expect(byEditor.get("cl-mixed")).toMatchObject({ canChange: false, reason: expect.stringContaining("several projects") });

    const byProjectViewer = await states(projectViewer.cookie);
    expect(byProjectViewer.get("cl-a")).toMatchObject({ agentName: "Bot A", canChange: false, reason: "Needs edit access to the Project A project" });
    expect(byProjectViewer.get("cl-a2")).toMatchObject({ canChange: false, reason: "Needs edit access to the Project A project" });

    const byOutsider = await states(outsider.cookie);
    expect(byOutsider.get("cl-b")).toMatchObject({ agentName: "Bot B", canChange: true });
    expect(byOutsider.get("cl-a")).toMatchObject({ agentName: null, canChange: false });

    const byAdmin = await states(admin.cookie);
    expect(byAdmin.get("cl-b")).toMatchObject({ agentName: "Bot B", canChange: true });
    expect(byAdmin.get("cl-mixed")).toMatchObject({ canChange: false });
    expect((await call(context, viewer.cookie, "GET", "/api/mcp/clients/record-runs")).statusCode).toBe(403);

    // The server agrees: the editor's switch on cl-b is refused as a client it cannot see.
    const refused = await call(context, editor.cookie, "POST", "/api/mcp/clients/cl-b/record-runs", { recordRuns: false });
    expect(refused.statusCode).toBe(404);
    expect(refused.json()).toMatchObject({ error: "Client not found" });

    // A revoked client that is linked cannot be turned on (as the link route), but can be turned off.
    await context.store.revokeMcpClient("cl-a");
    const revoked = await call(context, editor.cookie, "POST", "/api/mcp/clients/cl-a/record-runs", { recordRuns: true });
    expect(revoked.statusCode).toBe(409);
    expect(revoked.json()).toMatchObject({ code: "client_revoked" });
    const off = await call(context, editor.cookie, "POST", "/api/mcp/clients/cl-a/record-runs", { recordRuns: false });
    expect(off.statusCode).toBe(200);
    expect(off.json()).toMatchObject({ link: { recordRuns: false } });
  });

  it("store: creating an agent for a client is refused, writing nothing, once the client is linked", async () => {
    const context = await createTestContext();
    const now = new Date().toISOString();
    const write = (id: string) => ({ id, name: id, description: null, projectId: "proj-a", createdBy: null, now, clientId: "cl-a", recordRuns: true });
    const first = await context.store.createExternalAgentForClient(write("agt-one"));
    expect(first).toMatchObject({ status: "created", agent: { id: "agt-one", clients: [{ clientId: "cl-a", recordRuns: true }] } });
    expect(await context.store.createExternalAgentForClient(write("agt-two"))).toEqual({ status: "taken", agentId: "agt-one" });
    expect(await context.store.getExternalAgent("agt-two")).toBeNull();
    expect(await context.store.listExternalAgentClientOwners()).toEqual([{ clientId: "cl-a", agentId: "agt-one", agentName: "agt-one", projectId: "proj-a", recordRuns: true }]);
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

  it("several clients: the run names one; unlinking the client deletes its token, and a relink does not bring it back", async () => {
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
    expect(await resolveAgentRunToken(context.store, started.token)).toEqual({ ok: false, reason: "unknown" });
    expect((await call(context, editor.cookie, "PUT", `/api/agents/${agent.id}/clients/cl-a2`, {})).statusCode).toBe(201);
    expect(await resolveAgentRunToken(context.store, started.token)).toEqual({ ok: false, reason: "unknown" });
    await context.store.revokeMcpClient("cl-a");
    await call(context, editor.cookie, "DELETE", `/api/agents/${agent.id}/clients/cl-a2`);
    expect((await call(context, editor.cookie, "POST", `/api/agents/${agent.id}/runs`, {})).json()).toMatchObject({ code: "client_unusable" });
  });

  it("run tokens are limited to the agent's project, checked again at start, and follow the client's state", async () => {
    const context = await createTestContext();
    const { admin, editor } = await people(context);
    await context.store.createMcpToolset({ id: "ts-a3", slug: "ts-a3", name: "ts-a3", description: null, projectId: "proj-a", enabled: true, createdBy: null, members: [] });
    await context.store.createMcpClient({ id: "cl-a3", name: "Client cl-a3", tokenPrefix: "pre_cl-a3", tokenHash: "h", toolsetIds: ["ts-a3"], role: "operator", createdBy: null, createdByEmail: null, expiresAt: null });
    const agent = (await call(context, editor.cookie, "POST", "/api/agents", { name: "Bot", projectId: "proj-a" })).json<ExternalAgent>();
    expect((await call(context, editor.cookie, "PUT", `/api/agents/${agent.id}/clients/cl-a3`, {})).statusCode).toBe(201);
    const first = (await call(context, editor.cookie, "POST", `/api/agents/${agent.id}/runs`, {})).json<AgentRunStartResponse>();
    expect(await resolveAgentRunToken(context.store, first.token)).toMatchObject({ ok: true, clientId: "cl-a3", projectId: "proj-a" });

    // The client's toolset moves to another project after the link: a builder can no longer start its runs.
    await context.store.updateMcpToolset("ts-a3", { projectId: "proj-b" });
    const drifted = await call(context, editor.cookie, "POST", `/api/agents/${agent.id}/runs`, {});
    expect(drifted.statusCode).toBe(403);
    expect(drifted.json()).toMatchObject({ code: "client_outside_project" });
    // A deployment admin may, and the token is still limited to the agent's project.
    const byAdmin = (await call(context, admin.cookie, "POST", `/api/agents/${agent.id}/runs`, {})).json<AgentRunStartResponse>();
    expect(await resolveAgentRunToken(context.store, byAdmin.token)).toMatchObject({ ok: true, projectId: "proj-a" });

    // The client's static token turned off: no live token works and no run starts.
    await context.store.updateMcpClientNetwork("cl-a3", { allowedIps: [], certFingerprints: [], certSubject: null, tokenEnabled: false });
    expect(await resolveAgentRunToken(context.store, byAdmin.token)).toEqual({ ok: false, reason: "client_disabled" });
    expect((await call(context, admin.cookie, "POST", `/api/agents/${agent.id}/runs`, {})).json()).toMatchObject({ code: "client_unusable" });
    await context.store.updateMcpClientNetwork("cl-a3", { allowedIps: [], certFingerprints: [], certSubject: null, tokenEnabled: true });
    expect((await resolveAgentRunToken(context.store, byAdmin.token)).ok).toBe(true);
    // Revoked: refused.
    await context.store.revokeMcpClient("cl-a3");
    expect(await resolveAgentRunToken(context.store, byAdmin.token)).toEqual({ ok: false, reason: "client_revoked" });

    // A token never outlives its client.
    const soon = new Date(Date.now() + 5 * 60_000).toISOString();
    await context.store.createMcpClient({ id: "cl-exp", name: "Client cl-exp", tokenPrefix: "pre_cl-exp", tokenHash: "h", toolsetIds: ["ts-a"], role: "operator", createdBy: null, createdByEmail: null, expiresAt: soon });
    const shortAgent = (await call(context, editor.cookie, "POST", "/api/agents", { name: "Short", projectId: "proj-a" })).json<ExternalAgent>();
    await call(context, editor.cookie, "PUT", `/api/agents/${shortAgent.id}/clients/cl-exp`, {});
    const capped = (await call(context, editor.cookie, "POST", `/api/agents/${shortAgent.id}/runs`, { ttlSeconds: 86_400 })).json<AgentRunStartResponse>();
    expect(capped.tokenExpiresAt).toBe(soon);
  });

  it("agents live in a project that exists, and a project with agents is not deleted", async () => {
    const context = await createTestContext();
    const { admin, editor } = await people(context);
    const typo = await call(context, admin.cookie, "POST", "/api/agents", { name: "Bot", projectId: "proj-typo" });
    expect(typo.statusCode).toBe(404);
    expect(await context.store.listExternalAgents()).toEqual([]);
    await context.store.upsertProject({ id: "proj-c", name: "Project C", createdBy: "ana" });
    const agent = (await call(context, admin.cookie, "POST", "/api/agents", { name: "Bot", projectId: "proj-c" })).json<ExternalAgent>();
    const refused = await call(context, admin.cookie, "DELETE", "/api/projects/proj-c");
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ externalAgents: 1, workflows: 0 });
    expect((await call(context, admin.cookie, "DELETE", `/api/agents/${agent.id}`)).statusCode).toBe(204);
    expect((await call(context, admin.cookie, "DELETE", "/api/projects/proj-c")).statusCode).toBe(200);
    // Other projects' answers are unchanged: no agent count when there are no agents.
    const empty = await call(context, editor.cookie, "POST", "/api/agents", { name: "x", projectId: "proj-a" });
    expect(empty.statusCode).toBe(201);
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

  it("with no agents, nothing new is written and workflow answers carry no agent fields", async () => {
    const context = await createTestContext();
    const { admin } = await people(context);
    const workflow = {
      id: "wf-plain",
      name: "Plain",
      schemaVersion: "1.0.0",
      workflowVersion: 1,
      projectId: "proj-a",
      nodes: [
        { id: "start", type: "manual_trigger", name: "Start", position: { x: 0, y: 0 }, config: {} },
        { id: "out", type: "output", name: "Out", position: { x: 200, y: 0 }, config: { responseTemplate: "done" } }
      ],
      edges: [{ id: "e1", source: "start", target: "out" }]
    };
    const saved = await call(context, admin.cookie, "POST", "/api/workflows", workflow);
    expect(saved.statusCode, saved.body).toBeLessThan(300);
    const run = await call(context, admin.cookie, "POST", "/api/workflows/wf-plain/execute", {});
    expect(run.statusCode, run.body).toBeLessThan(300);
    const executionId = run.json<{ executionId: string }>().executionId;
    const golden = await call(context, admin.cookie, "POST", "/api/replay/recordings", { executionId, name: "Golden" });
    expect(golden.statusCode, golden.body).toBeLessThan(300);
    const set = await call(context, admin.cookie, "POST", "/api/eval/datasets", { name: "Set", workflowId: "wf-plain" });
    expect(set.statusCode, set.body).toBeLessThan(300);
    const answers = [
      golden.body,
      set.body,
      (await call(context, admin.cookie, "GET", "/api/replay/recordings")).body,
      (await call(context, admin.cookie, "GET", "/api/eval/datasets")).body,
      (await call(context, admin.cookie, "GET", `/api/executions/${executionId}`)).body
    ];
    for (const body of answers) expect(body).not.toMatch(/subjectKind|agentId|agentRunId/);
    expect((await call(context, admin.cookie, "GET", "/api/agents")).json()).toEqual({ items: [] });
    for (const table of ["external_agents", "external_agent_clients", "agent_runs", "agent_run_tokens"]) {
      expect(await testSql(context.store).all(`SELECT 1 AS one FROM ${table}`), table).toEqual([]);
    }
    expect(await testSql(context.store).all(`SELECT 1 AS one FROM replay_recordings WHERE subject_kind <> 'workflow' OR agent_id IS NOT NULL`)).toEqual([]);
    expect(await testSql(context.store).all(`SELECT 1 AS one FROM eval_datasets WHERE subject_kind <> 'workflow' OR agent_id IS NOT NULL`)).toEqual([]);
    expect(await testSql(context.store).all(`SELECT 1 AS one FROM mcp_tool_calls WHERE agent_run_id IS NOT NULL`)).toEqual([]);
  });
});
