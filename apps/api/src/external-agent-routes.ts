/**
 * v86 — CI for any agent: external agents and their runs.
 *
 *   GET    /api/agents                          agents in the projects the caller reads
 *   POST   /api/agents                          create (builder, `workflow:write` in the project)
 *   GET    /api/agents/:id                      one agent with its client links
 *   PATCH  /api/agents/:id                      rename or describe (`workflow:write`)
 *   DELETE /api/agents/:id                      delete with its runs (`workflow:write`); 409 while golden runs, sets or
 *                                               replay jobs exist, or a legal hold keeps one of its runs
 *   GET    /api/agents/:id/linkable-clients     gateway clients the caller may link to the agent (for the UI's picker)
 *   POST   /api/mcp/clients/:id/record-runs     the one switch: "Record runs" on a client. On, for a client no agent uses,
 *                                               creates an agent named after it in its toolsets' project and links it
 *   PUT    /api/agents/:id/clients/:clientId    link a gateway client, or change its "record runs" setting
 *   DELETE /api/agents/:id/clients/:clientId    unlink it (its run tokens stop working)
 *   POST   /api/agents/:id/runs                 start a record run: the run and its token `l2m_run_...`, shown once
 *   GET    /api/agents/:id/runs                 the agent's runs, newest first
 *   GET    /api/agent-runs/:id                  one run; input and output only for callers with `workflow:write`
 *   POST   /api/agent-runs/:id/end              end a run with its exit code and output (body at most 1 MiB)
 *
 * Access follows the agent's project, with the same 404/403 rules as runs (run-access.ts): a caller who cannot read
 * the project gets 404. Linking a client records what it sends: a deployment admin may link any client; anyone else
 * with `workflow:write` in the agent's project only a client whose toolsets all belong to that project (any other
 * client reads as not found). Starting a run checks that again for anyone but a deployment admin, and the run token is
 * limited to the agent's project: the gateway serves it only on toolsets in that project.
 *
 * Nothing here runs unless someone creates an agent: with no agents, the gateway and every other route behave as
 * before and nothing new is written.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { nanoid } from "nanoid";
import {
  AGENT_RUN_END_MAX_BYTES,
  AGENT_RUN_INPUT_MAX_BYTES,
  AGENT_RUN_KINDS,
  AGENT_RUN_STATUSES,
  AGENT_RUN_TOKEN_DEFAULT_TTL_SECONDS,
  DEFAULT_PROJECT_ID,
  EXTERNAL_AGENT_NAME_MAX,
  agentRunCreateSchema,
  agentRunEndSchema,
  clientRecordRunsSchema,
  externalAgentClientLinkSchema,
  externalAgentCreateSchema,
  externalAgentUpdateSchema,
  type AgentLinkableClient,
  type ClientRecordRunsResponse,
  type ClientRecordRunsState,
  type AgentRunDetail,
  type AgentRunKind,
  type AgentRunStartResponse,
  type AgentRunStatus,
  type ExternalAgent
} from "@ai-orchestrator/shared";
import type { AgentRunWithBodies } from "./db/external-agent-store.js";
import type { Store } from "./db/store.js";
import type { RunAccess, RunPermission } from "./run-access.js";
import type { SafeUser, UserRole } from "./services/auth-service.js";
import type { AuditEventInput } from "./services/audit-service.js";
import { mintAgentRunToken } from "./services/agent-run-tokens.js";
import { LegalHoldError } from "./db/legal-hold-sql.js";

/**
 * The idle sweep for agent runs (D-M4): ends running runs idle since `idleBefore` with no live token as `expired`,
 * then calls `onRunEnded` once for each, as the end route does, so a replay case whose agent died is still scored.
 * The gateway's sweep calls this on its interval; a hook failure is logged and does not stop the others. Returns how
 * many runs it ended.
 */
export async function expireIdleAgentRuns(
  deps: {
    store: Pick<Store, "expireAgentRuns" | "getExternalAgent">;
    onRunEnded?: (run: AgentRunWithBodies, agent: ExternalAgent) => Promise<void>;
    log?: { error: (fields: Record<string, unknown>, message: string) => void };
  },
  input: { idleBefore: string; now: string; limit?: number }
): Promise<number> {
  const ended = await deps.store.expireAgentRuns(input);
  if (deps.onRunEnded) {
    for (const run of ended) {
      const agent = await deps.store.getExternalAgent(run.agentId);
      if (!agent) continue;
      try {
        await deps.onRunEnded(run, agent);
      } catch (error) {
        deps.log?.error({ err: error, agentRunId: run.id }, "agent run end hook failed");
      }
    }
  }
  return ended.length;
}

export interface ExternalAgentRoutesDeps {
  app: FastifyInstance;
  store: Pick<
    Store,
    | "listExternalAgents"
    | "getExternalAgent"
    | "createExternalAgent"
    | "updateExternalAgent"
    | "deleteExternalAgent"
    | "linkExternalAgentClient"
    | "unlinkExternalAgentClient"
    | "createAgentRun"
    | "getAgentRun"
    | "listAgentRuns"
    | "endAgentRun"
    | "getMcpClient"
    | "listMcpClients"
    | "listMcpToolsets"
    | "listExternalAgentClientOwners"
    | "listProjects"
    | "createExternalAgentForClient"
    | "findExternalAgentForClient"
    | "getMcpToolset"
    | "getProject"
  >;
  requireRole: (request: FastifyRequest, reply: FastifyReply, roles: UserRole[]) => Promise<SafeUser | null>;
  runAccess: Pick<RunAccess, "project" | "readableProjectIds">;
  audit: (request: FastifyRequest, user: SafeUser, event: Omit<AuditEventInput, "actor">) => Promise<void>;
  /**
   * Called once a run has ended through `POST /api/agent-runs/:id/end` (not for a run that had already ended), before
   * the answer is sent; the idle sweep (`expireIdleAgentRuns`) calls the same hook for runs it expires. Replay jobs
   * score the case here. A failure is logged and does not change the answer.
   */
  onRunEnded?: (run: AgentRunWithBodies, agent: ExternalAgent) => Promise<void>;
  /** v86 (s2) — a client link was made or changed on this instance (the gateway's "any link records runs" cache). */
  onLinksChanged?: () => void;
  now?: () => number;
}

/** A gateway client as the link and run-start checks read it. */
type ClientForAgent = { toolsetIds: string[] };

/** A deployment admin: the admin role, not narrowed to some projects. */
const deploymentAdmin = (user: SafeUser) => user.role === "admin" && !(user.projectScope && user.projectScope.length > 0);

const byteLength = (value: unknown): number => (value === undefined ? 0 : Buffer.byteLength(JSON.stringify(value) ?? "null", "utf8"));

function runDetail(run: AgentRunWithBodies, showBodies: boolean): AgentRunDetail {
  return showBodies ? { ...run, bodiesHidden: false } : { ...run, input: null, output: null, bodiesHidden: true };
}

function withoutBodies(run: AgentRunWithBodies) {
  const { input: _input, output: _output, ...rest } = run;
  return rest;
}

export function registerExternalAgentRoutes(deps: ExternalAgentRoutesDeps): void {
  const { app, store, requireRole, runAccess } = deps;
  const now = () => new Date((deps.now ?? Date.now)()).toISOString();

  /** The agent, once the caller may act on its project with `permission`; otherwise the reply is sent and null comes back. */
  const agentFor = async (
    request: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply,
    user: SafeUser,
    permission: RunPermission
  ): Promise<ExternalAgent | null> => {
    const agent = await store.getExternalAgent(request.params.id);
    const access = agent ? await runAccess.project(user, agent.projectId, permission, "Agent") : null;
    if (!agent || !access) {
      reply.code(404).send({ error: "Agent not found" });
      return null;
    }
    if (!access.ok) {
      reply.code(access.status).send({ error: access.error });
      return null;
    }
    return agent;
  };

  /** The run and its agent, once the caller may act on the agent's project with `permission`. */
  const runFor = async (
    request: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply,
    user: SafeUser,
    permission: RunPermission
  ): Promise<{ run: AgentRunWithBodies; agent: ExternalAgent } | null> => {
    const run = await store.getAgentRun(request.params.id);
    const agent = run ? await store.getExternalAgent(run.agentId) : null;
    // A run of a deleted agent is gone with it; this only covers a read racing the delete.
    const access = agent ? await runAccess.project(user, agent.projectId, permission, "Agent run") : null;
    if (!run || !agent || !access) {
      reply.code(404).send({ error: "Agent run not found" });
      return null;
    }
    if (!access.ok) {
      reply.code(access.status).send({ error: access.status === 404 ? "Agent run not found" : access.error });
      return null;
    }
    return { run, agent };
  };

  const mayWrite = async (user: SafeUser, projectId: string) => (await runAccess.project(user, projectId, "workflow:write")).ok;

  /** Whether every toolset of the client is in `projectId` (and it has at least one): what a non-admin may link or run. */
  const clientInProject = async (client: ClientForAgent, projectId: string): Promise<boolean> => {
    const projects = await Promise.all(client.toolsetIds.map(async (id) => (await store.getMcpToolset(id))?.projectId ?? DEFAULT_PROJECT_ID));
    return projects.length > 0 && projects.every((toolsetProject) => toolsetProject === projectId);
  };

  app.get("/api/agents", async (request, reply) => {
    const user = await requireRole(request, reply, ["viewer"]);
    if (!user) return reply;
    const projectIds = await runAccess.readableProjectIds(user);
    return { items: await store.listExternalAgents({ projectIds }) };
  });

  app.post("/api/agents", async (request, reply) => {
    const user = await requireRole(request, reply, ["builder"]);
    if (!user) return reply;
    const parsed = externalAgentCreateSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      reply.code(400);
      return { error: "Invalid agent payload", details: parsed.error.issues };
    }
    const projectId = parsed.data.projectId ?? DEFAULT_PROJECT_ID;
    const access = await runAccess.project(user, projectId, "workflow:write");
    if (!access.ok) {
      reply.code(access.status);
      return { error: access.error };
    }
    // A deployment admin passes the access check for any id: the project must exist too.
    if (!(await store.getProject(projectId))) {
      reply.code(404);
      return { error: "Project not found" };
    }
    const agent = await store.createExternalAgent({
      id: `agt_${nanoid(16)}`,
      name: parsed.data.name,
      description: parsed.data.description ?? null,
      projectId,
      createdBy: user.email,
      now: now()
    });
    await deps.audit(request, user, {
      category: "project",
      eventType: "external_agent.created",
      action: "create",
      outcome: "success",
      resourceType: "external_agent",
      resourceId: agent.id,
      projectId,
      metadata: { name: agent.name }
    });
    reply.code(201);
    return agent;
  });

  app.get<{ Params: { id: string } }>("/api/agents/:id", async (request, reply) => {
    const user = await requireRole(request, reply, ["viewer"]);
    if (!user) return reply;
    return (await agentFor(request, reply, user, "workflow:read")) ?? reply;
  });

  app.patch<{ Params: { id: string } }>("/api/agents/:id", async (request, reply) => {
    const user = await requireRole(request, reply, ["builder"]);
    if (!user) return reply;
    const agent = await agentFor(request, reply, user, "workflow:write");
    if (!agent) return reply;
    const parsed = externalAgentUpdateSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      reply.code(400);
      return { error: "Invalid agent payload", details: parsed.error.issues };
    }
    const updated = await store.updateExternalAgent(agent.id, parsed.data, now());
    if (!updated) {
      reply.code(404);
      return { error: "Agent not found" };
    }
    await deps.audit(request, user, {
      category: "project",
      eventType: "external_agent.updated",
      action: "update",
      outcome: "success",
      resourceType: "external_agent",
      resourceId: agent.id,
      projectId: agent.projectId,
      metadata: { before: { name: agent.name }, after: { name: updated.name } }
    });
    return updated;
  });

  app.delete<{ Params: { id: string } }>("/api/agents/:id", async (request, reply) => {
    const user = await requireRole(request, reply, ["builder"]);
    if (!user) return reply;
    const agent = await agentFor(request, reply, user, "workflow:write");
    if (!agent) return reply;
    const outcome = await store.deleteExternalAgent(agent.id);
    if (outcome.status === "not_found") {
      reply.code(404);
      return { error: "Agent not found" };
    }
    if (outcome.status === "in_use") {
      reply.code(409);
      return {
        code: "agent_in_use",
        error: "Delete the agent's golden runs, golden sets and replay jobs first",
        goldenRuns: outcome.goldenRuns,
        goldenSets: outcome.goldenSets,
        replayJobs: outcome.replayJobs
      };
    }
    if (outcome.status === "held") throw new LegalHoldError("This agent", outcome.holds);
    await deps.audit(request, user, {
      category: "project",
      eventType: "external_agent.deleted",
      action: "delete",
      outcome: "success",
      resourceType: "external_agent",
      resourceId: agent.id,
      projectId: agent.projectId,
      metadata: { name: agent.name, runs: outcome.runs }
    });
    reply.code(204);
    return reply.send();
  });

  app.get<{ Params: { id: string } }>("/api/agents/:id/linkable-clients", async (request, reply) => {
    const user = await requireRole(request, reply, ["builder"]);
    if (!user) return reply;
    const agent = await agentFor(request, reply, user, "workflow:write");
    if (!agent) return reply;
    const admin = deploymentAdmin(user);
    const linkedHere = new Set(agent.clients.map((link) => link.clientId));
    const nowMs = (deps.now ?? Date.now)();
    // Three reads for the whole list: clients, toolsets and every client's owner.
    const [clients, toolsets, owners] = await Promise.all([store.listMcpClients(), store.listMcpToolsets(), store.listExternalAgentClientOwners()]);
    const toolsetProjects = new Map(toolsets.map((toolset) => [toolset.id, toolset.projectId ?? DEFAULT_PROJECT_ID]));
    const ownerOf = new Map(owners.map((owner) => [owner.clientId, owner]));
    // The same rule as the link route: anyone but a deployment admin sees only clients that work in this project alone.
    const inProject = (client: ClientForAgent) =>
      client.toolsetIds.length > 0 && client.toolsetIds.every((id) => (toolsetProjects.get(id) ?? DEFAULT_PROJECT_ID) === agent.projectId);
    const readable = new Map<string, boolean>();
    const items: AgentLinkableClient[] = [];
    for (const client of clients) {
      if (client.revokedAt || linkedHere.has(client.id)) continue;
      if (!admin && !inProject(client)) continue;
      const other = ownerOf.get(client.id);
      let linkedAgentId: string | null = null;
      if (other) {
        if (!readable.has(other.projectId)) readable.set(other.projectId, (await runAccess.project(user, other.projectId, "workflow:read")).ok);
        if (readable.get(other.projectId)) linkedAgentId = other.agentId;
      }
      items.push({
        id: client.id,
        name: client.name,
        linkedElsewhere: Boolean(other),
        linkedAgentId,
        usable: client.tokenEnabled && !(client.expiresAt && Date.parse(client.expiresAt) <= nowMs)
      });
    }
    items.sort((a, b) => a.name.localeCompare(b.name));
    return { items };
  });

  // The Record runs state of every active client, as the caller may see and change it: the same rules as the POST below,
  // in four reads (clients, toolsets, client owners, projects) and one permission check per project.
  app.get("/api/mcp/clients/record-runs", async (request, reply) => {
    const user = await requireRole(request, reply, ["builder"]);
    if (!user) return reply;
    const admin = deploymentAdmin(user);
    const [clients, toolsets, owners, projects] = await Promise.all([
      store.listMcpClients(),
      store.listMcpToolsets(),
      store.listExternalAgentClientOwners(),
      store.listProjects()
    ]);
    const toolsetProjects = new Map(toolsets.map((toolset) => [toolset.id, toolset.projectId ?? DEFAULT_PROJECT_ID]));
    const ownerOf = new Map(owners.map((owner) => [owner.clientId, owner]));
    const projectName = new Map(projects.map((project) => [project.id, project.name]));
    const can = new Map<string, boolean>();
    const allowed = async (projectId: string, permission: "workflow:read" | "workflow:write") => {
      const key = `${permission}:${projectId}`;
      if (!can.has(key)) can.set(key, (await runAccess.project(user, projectId, permission)).ok);
      return can.get(key)!;
    };
    // A project is named only to callers who can read it.
    const needsEdit = async (projectId: string) =>
      (await allowed(projectId, "workflow:read")) ? `Needs edit access to the ${projectName.get(projectId) ?? projectId} project` : "Needs edit access to this client's project";
    const items: ClientRecordRunsState[] = [];
    for (const client of clients) {
      if (client.revokedAt) continue;
      const clientProjects = [...new Set(client.toolsetIds.map((id) => toolsetProjects.get(id) ?? DEFAULT_PROJECT_ID))];
      const owner = ownerOf.get(client.id);
      if (owner) {
        const readable = await allowed(owner.projectId, "workflow:read");
        const writable = await allowed(owner.projectId, "workflow:write");
        const inProject = clientProjects.length > 0 && clientProjects.every((id) => id === owner.projectId);
        items.push({
          clientId: client.id,
          recordRuns: owner.recordRuns,
          linked: true,
          agentId: readable ? owner.agentId : null,
          agentName: readable ? owner.agentName : null,
          canChange: writable && (admin || inProject),
          reason: !writable ? await needsEdit(owner.projectId) : admin || inProject ? null : "The client works in projects outside its agent's project"
        });
        continue;
      }
      let reason: string | null = null;
      if (clientProjects.length === 0) reason = "The client has no toolset";
      else if (clientProjects.length > 1) reason = "The client's toolsets are in several projects; link it from the Agents page";
      else if (!admin && !(await allowed(clientProjects[0]!, "workflow:write"))) reason = await needsEdit(clientProjects[0]!);
      items.push({ clientId: client.id, recordRuns: false, linked: false, agentId: null, agentName: null, canChange: reason === null, reason });
    }
    return { items };
  });

  app.post<{ Params: { id: string } }>("/api/mcp/clients/:id/record-runs", async (request, reply) => {
    const user = await requireRole(request, reply, ["builder"]);
    if (!user) return reply;
    const parsed = clientRecordRunsSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      reply.code(400);
      return { error: "Invalid payload", details: parsed.error.issues };
    }
    const { recordRuns } = parsed.data;
    const client = await store.getMcpClient(request.params.id);
    if (!client) {
      reply.code(404);
      return { error: "Client not found" };
    }
    if (recordRuns && client.revokedAt) {
      reply.code(409);
      return { code: "client_revoked", error: "The client is revoked" };
    }
    const existing = await store.findExternalAgentForClient(client.id);
    if (existing) {
      // Linked already: the same checks as changing the setting on the agent's link.
      const agent = existing.agent;
      const access = await runAccess.project(user, agent.projectId, "workflow:write", "Agent");
      if (!access.ok || (!deploymentAdmin(user) && !(await clientInProject(client, agent.projectId)))) {
        reply.code(access.ok ? 404 : access.status);
        return { error: access.ok || access.status === 404 ? "Client not found" : access.error };
      }
      const before = agent.clients.find((link) => link.clientId === client.id)!;
      if (before.recordRuns === recordRuns) {
        const body: ClientRecordRunsResponse = { agent, link: before, created: false };
        return body;
      }
      const outcome = await store.linkExternalAgentClient({ agentId: agent.id, clientId: client.id, recordRuns, createdBy: user.email, now: now() });
      if (outcome.status !== "linked") {
        reply.code(409);
        return { code: "client_linked_elsewhere", error: "The client's agent changed meanwhile; try again" };
      }
      deps.onLinksChanged?.();
      await deps.audit(request, user, {
        category: "project",
        eventType: "external_agent.client_updated",
        action: "update",
        outcome: "success",
        resourceType: "external_agent",
        resourceId: agent.id,
        projectId: agent.projectId,
        metadata: { clientId: client.id, recordRuns, recordRunsBefore: before.recordRuns, from: "client" }
      });
      const body: ClientRecordRunsResponse = { agent: (await store.getExternalAgent(agent.id)) ?? agent, link: outcome.link, created: false };
      return body;
    }
    // Not linked. The client's toolsets decide the project the new agent lives in: they must all be in one.
    const projects = [...new Set(await Promise.all(client.toolsetIds.map(async (id) => (await store.getMcpToolset(id))?.projectId ?? DEFAULT_PROJECT_ID)))];
    const projectId = projects.length === 1 ? projects[0]! : null;
    // Anyone but a deployment admin needs edit access in every project the client works in (a client with no toolset
    // reads as missing to them).
    if (!deploymentAdmin(user)) {
      if (projects.length === 0) {
        reply.code(404);
        return { error: "Client not found" };
      }
      for (const id of projects) {
        const access = await runAccess.project(user, id, "workflow:write", "Project");
        if (!access.ok) {
          reply.code(access.status);
          return { error: access.status === 404 ? "Client not found" : access.error };
        }
      }
    }
    if (!recordRuns) {
      const body: ClientRecordRunsResponse = { agent: null, link: null, created: false };
      return body;
    }
    if (!projectId) {
      reply.code(409);
      return projects.length === 0
        ? { code: "client_without_toolset", error: "The client has no toolset, so there is no project to create its agent in. Give it a toolset first." }
        : { code: "client_spans_projects", error: "The client's toolsets are in several projects. Create an agent on the Agents page and link the client there." };
    }
    if (!(await store.getProject(projectId))) {
      reply.code(404);
      return { error: "Project not found" };
    }
    const outcome = await store.createExternalAgentForClient({
      id: `agt_${nanoid(16)}`,
      name: client.name.slice(0, EXTERNAL_AGENT_NAME_MAX),
      description: null,
      projectId,
      createdBy: user.email,
      now: now(),
      clientId: client.id,
      recordRuns: true
    });
    if (outcome.status === "taken") {
      reply.code(409);
      return { code: "client_linked_elsewhere", error: "The client was linked to an agent meanwhile; try again" };
    }
    deps.onLinksChanged?.();
    const agent = outcome.agent;
    await deps.audit(request, user, {
      category: "project",
      eventType: "external_agent.created",
      action: "create",
      outcome: "success",
      resourceType: "external_agent",
      resourceId: agent.id,
      projectId,
      metadata: { name: agent.name, fromClient: client.id }
    });
    await deps.audit(request, user, {
      category: "project",
      eventType: "external_agent.client_linked",
      action: "create",
      outcome: "success",
      resourceType: "external_agent",
      resourceId: agent.id,
      projectId,
      metadata: { clientId: client.id, recordRuns: true, from: "client" }
    });
    reply.code(201);
    const body: ClientRecordRunsResponse = { agent, link: agent.clients.find((link) => link.clientId === client.id) ?? null, created: true };
    return body;
  });

  app.put<{ Params: { id: string; clientId: string } }>("/api/agents/:id/clients/:clientId", async (request, reply) => {
    const user = await requireRole(request, reply, ["builder"]);
    if (!user) return reply;
    const agent = await agentFor(request, reply, user, "workflow:write");
    if (!agent) return reply;
    const parsed = externalAgentClientLinkSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      reply.code(400);
      return { error: "Invalid link payload", details: parsed.error.issues };
    }
    const client = await store.getMcpClient(request.params.clientId);
    // Linking records what the client sends: anyone but a deployment admin links only a client that works in this
    // project alone. Any other client reads as not found, so its existence does not leak outside its projects.
    if (!client || (!deploymentAdmin(user) && !(await clientInProject(client, agent.projectId)))) {
      reply.code(404);
      return { error: "Client not found" };
    }
    if (client.revokedAt) {
      reply.code(409);
      return { code: "client_revoked", error: "The client is revoked" };
    }
    const before = agent.clients.find((link) => link.clientId === client.id) ?? null;
    // Already linked, and nothing to change: the link as it is, nothing written or audited.
    if (before && (parsed.data.recordRuns === undefined || parsed.data.recordRuns === before.recordRuns)) return before;
    const outcome = await store.linkExternalAgentClient({ agentId: agent.id, clientId: client.id, recordRuns: parsed.data.recordRuns, createdBy: user.email, now: now() });
    if (outcome.status === "agent_not_found") {
      reply.code(404);
      return { error: "Agent not found" };
    }
    if (outcome.status === "taken") {
      // The other agent's id only for a caller who can read its project.
      const other = await store.getExternalAgent(outcome.agentId);
      const readable = other ? (await runAccess.project(user, other.projectId, "workflow:read")).ok : false;
      reply.code(409);
      return {
        code: "client_linked_elsewhere",
        error: "The client is linked to another agent; unlink it there first",
        ...(readable ? { agentId: outcome.agentId } : {})
      };
    }
    deps.onLinksChanged?.();
    await deps.audit(request, user, {
      category: "project",
      eventType: before ? "external_agent.client_updated" : "external_agent.client_linked",
      action: before ? "update" : "create",
      outcome: "success",
      resourceType: "external_agent",
      resourceId: agent.id,
      projectId: agent.projectId,
      metadata: { clientId: client.id, recordRuns: outcome.link.recordRuns, ...(before ? { recordRunsBefore: before.recordRuns } : {}) }
    });
    reply.code(before ? 200 : 201);
    return outcome.link;
  });

  app.delete<{ Params: { id: string; clientId: string } }>("/api/agents/:id/clients/:clientId", async (request, reply) => {
    const user = await requireRole(request, reply, ["builder"]);
    if (!user) return reply;
    const agent = await agentFor(request, reply, user, "workflow:write");
    if (!agent) return reply;
    if (!(await store.unlinkExternalAgentClient(agent.id, request.params.clientId))) {
      reply.code(404);
      return { error: "The client is not linked to this agent" };
    }
    await deps.audit(request, user, {
      category: "project",
      eventType: "external_agent.client_unlinked",
      action: "delete",
      outcome: "success",
      resourceType: "external_agent",
      resourceId: agent.id,
      projectId: agent.projectId,
      metadata: { clientId: request.params.clientId }
    });
    reply.code(204);
    return reply.send();
  });

  app.post<{ Params: { id: string } }>("/api/agents/:id/runs", { bodyLimit: AGENT_RUN_INPUT_MAX_BYTES + 64 * 1024 }, async (request, reply) => {
    const user = await requireRole(request, reply, ["builder"]);
    if (!user) return reply;
    const agent = await agentFor(request, reply, user, "workflow:write");
    if (!agent) return reply;
    const parsed = agentRunCreateSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      reply.code(400);
      return { error: "Invalid run payload", details: parsed.error.issues };
    }
    if (byteLength(parsed.data.input) > AGENT_RUN_INPUT_MAX_BYTES) {
      reply.code(413);
      return { error: `The run input is over ${AGENT_RUN_INPUT_MAX_BYTES} bytes` };
    }
    let clientId = parsed.data.clientId;
    if (clientId === undefined) {
      if (agent.clients.length === 0) {
        reply.code(409);
        return { code: "no_client", error: "Link a gateway client to the agent first" };
      }
      if (agent.clients.length > 1) {
        reply.code(400);
        return { code: "client_required", error: "The agent has several clients: name one with clientId" };
      }
      clientId = agent.clients[0]!.clientId;
    } else if (!agent.clients.some((link) => link.clientId === clientId)) {
      reply.code(400);
      return { code: "client_not_linked", error: "The client is not linked to this agent" };
    }
    const client = await store.getMcpClient(clientId);
    const startedAt = (deps.now ?? Date.now)();
    if (!client || client.revokedAt || (client.expiresAt && Date.parse(client.expiresAt) <= startedAt) || !client.tokenEnabled) {
      reply.code(409);
      return { code: "client_unusable", error: "The client is missing, revoked or expired, or its token is turned off" };
    }
    // The client may have gained a toolset in another project since it was linked: only a deployment admin starts a
    // run then. Either way the token is limited to the agent's project.
    if (!deploymentAdmin(user) && !(await clientInProject(client, agent.projectId))) {
      reply.code(403);
      return { code: "client_outside_project", error: "The client has toolsets outside the agent's project: only an admin can start its runs" };
    }
    const ttlMs = (parsed.data.ttlSeconds ?? AGENT_RUN_TOKEN_DEFAULT_TTL_SECONDS) * 1000;
    // Never past the client's own expiry.
    const expiresAtMs = Math.min(startedAt + ttlMs, client.expiresAt ? Date.parse(client.expiresAt) : Number.POSITIVE_INFINITY);
    const tokenExpiresAt = new Date(expiresAtMs).toISOString();
    const { token, stored } = mintAgentRunToken(clientId, agent.projectId, tokenExpiresAt);
    const run = await store.createAgentRun(
      {
        id: `arun_${nanoid(16)}`,
        agentId: agent.id,
        clientId,
        kind: "record",
        label: parsed.data.label ?? null,
        input: parsed.data.input,
        createdBy: user.email,
        now: new Date(startedAt).toISOString()
      },
      stored
    );
    await deps.audit(request, user, {
      category: "execution",
      eventType: "agent_run.started",
      action: "create",
      outcome: "success",
      resourceType: "agent_run",
      resourceId: run.id,
      projectId: agent.projectId,
      metadata: { agentId: agent.id, clientId, kind: run.kind, label: run.label, tokenExpiresAt }
    });
    reply.code(201);
    const body: AgentRunStartResponse = { run: withoutBodies(run), token, tokenExpiresAt };
    return body;
  });

  app.get<{ Params: { id: string }; Querystring: Record<string, string | undefined> }>("/api/agents/:id/runs", async (request, reply) => {
    const user = await requireRole(request, reply, ["viewer"]);
    if (!user) return reply;
    const agent = await agentFor(request, reply, user, "workflow:read");
    if (!agent) return reply;
    const query = request.query ?? {};
    const kind = query.kind;
    const status = query.status;
    if ((kind !== undefined && !(AGENT_RUN_KINDS as readonly string[]).includes(kind)) || (status !== undefined && !(AGENT_RUN_STATUSES as readonly string[]).includes(status))) {
      reply.code(400);
      return { error: "Unknown kind or status" };
    }
    const limit = query.limit !== undefined ? Number(query.limit) : undefined;
    const offset = query.offset !== undefined ? Number(query.offset) : undefined;
    if ((limit !== undefined && !Number.isFinite(limit)) || (offset !== undefined && !Number.isFinite(offset))) {
      reply.code(400);
      return { error: "limit and offset must be numbers" };
    }
    return await store.listAgentRuns({
      agentId: agent.id,
      kind: kind as AgentRunKind | undefined,
      status: status as AgentRunStatus | undefined,
      ...(query.replayJobId ? { replayJobId: query.replayJobId } : {}),
      limit,
      offset
    });
  });

  app.get<{ Params: { id: string } }>("/api/agent-runs/:id", async (request, reply) => {
    const user = await requireRole(request, reply, ["viewer"]);
    if (!user) return reply;
    const found = await runFor(request, reply, user, "workflow:read");
    if (!found) return reply;
    return runDetail(found.run, await mayWrite(user, found.agent.projectId));
  });

  app.post<{ Params: { id: string } }>("/api/agent-runs/:id/end", { bodyLimit: AGENT_RUN_END_MAX_BYTES }, async (request, reply) => {
    const user = await requireRole(request, reply, ["builder"]);
    if (!user) return reply;
    const found = await runFor(request, reply, user, "workflow:write");
    if (!found) return reply;
    const parsed = agentRunEndSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      reply.code(400);
      return { error: "Invalid run end payload", details: parsed.error.issues };
    }
    const outcome = await store.endAgentRun(found.run.id, {
      status: parsed.data.exitCode === 0 && !parsed.data.error ? "success" : "error",
      exitCode: parsed.data.exitCode,
      output: parsed.data.output,
      error: parsed.data.error ?? null,
      now: now()
    });
    if (outcome.status === "not_found") {
      reply.code(404);
      return { error: "Agent run not found" };
    }
    if (outcome.status === "not_running") {
      reply.code(409);
      return { code: "run_not_running", error: `The run already ended (${outcome.run.status})`, run: runDetail(outcome.run, true) };
    }
    await deps.audit(request, user, {
      category: "execution",
      eventType: "agent_run.ended",
      action: "update",
      outcome: "success",
      resourceType: "agent_run",
      resourceId: outcome.run.id,
      projectId: found.agent.projectId,
      metadata: { agentId: found.agent.id, status: outcome.run.status, exitCode: outcome.run.exitCode }
    });
    if (deps.onRunEnded) {
      try {
        await deps.onRunEnded(outcome.run, found.agent);
      } catch (error) {
        request.log.error({ err: error, agentRunId: outcome.run.id }, "agent run end hook failed");
      }
      // The hook may have changed the run (s2: its cassette and whether it was cut short).
      return runDetail((await store.getAgentRun(outcome.run.id)) ?? outcome.run, true);
    }
    return runDetail(outcome.run, true);
  });
}
