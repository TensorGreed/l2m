/**
 * v86 — CI for any agent, Phase 0: golden runs, golden sets and replay jobs of external agents.
 *
 *   GET    /api/agents/:id/toolsets                 the toolsets a run of the agent can call (through the client it would use)
 *   GET    /api/agent-runs/:id/tool-calls           a run's tool calls in order (names, outcome, timing; no arguments)
 *   POST   /api/agent-runs/:id/golden               save a finished record run as a golden run and add it to a set
 *   GET    /api/agents/:id/golden-runs              the agent's golden runs
 *   DELETE /api/agent-golden-runs/:id               delete one, with the cases that replay it
 *   GET    /api/agents/:id/golden-sets              the agent's golden sets
 *   GET    /api/agent-golden-sets/:id               one set with its cases
 *   DELETE /api/agent-golden-sets/:id               delete it (its running jobs are canceled first)
 *   DELETE /api/agent-golden-sets/:id/cases/:caseId remove a case (its golden run stays)
 *   POST   /api/agent-golden-sets/:id/replay-jobs   start a replay job: one replay run and run token per case and repeat
 *   POST   /api/agent-replay-jobs/:id/runs/:runId/start  a case's run is starting: the job's run tokens last one more run
 *   GET    /api/agents/:id/replay-jobs              the agent's replay jobs
 *   GET    /api/agent-replay-jobs/:id               one job with its case results
 *   POST   /api/agent-replay-jobs/:id/cancel        cancel it (its running runs end)
 *
 * Access follows the agent's project through the subject helper (subject-access.ts): reading needs `workflow:read`
 * there, everything else `workflow:write` (and the builder role). A workflow's golden run, set or job reads as missing
 * here, and an agent's reads as missing on the workflow routes. Outputs of a job's cases are shown to callers with
 * `workflow:write` only, like a run's input and output.
 *
 * Starting a job mints run tokens as starting a run does (external-agent-routes.ts): the client must be linked to the
 * agent and usable, and anyone but a deployment admin needs all of the client's toolsets in the agent's project.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  DEFAULT_PROJECT_ID,
  agentRunCassetteId,
  isAgentReplayMissError,
  agentGoldenCreateSchema,
  agentReplayJobCreateSchema,
  type AgentGoldenCreateResponse,
  type AgentGoldenSetDetail,
  type AgentReplayJobStartResponse,
  type AgentReplayRunStartResponse,
  type AgentRunToolCallView,
  type AgentToolsetsResponse,
  type EvalScorerSpec,
  type ExternalAgent
} from "@ai-orchestrator/shared";
import type { Store } from "./db/store.js";
import type { RunAccess, RunAccessDenial, RunPermission } from "./run-access.js";
import type { SafeUser, UserRole } from "./services/auth-service.js";
import type { AuditEventInput } from "./services/audit-service.js";
import { AgentCiError, type AgentCiService } from "./services/agent-ci-service.js";
import type { EvalService } from "./services/eval-service.js";
import { createSubjectAccess } from "./subject-access.js";

export interface AgentCiRoutesDeps {
  app: FastifyInstance;
  store: Store;
  agentCi: AgentCiService;
  evals: Pick<EvalService, "getRunView">;
  requireRole: (request: FastifyRequest, reply: FastifyReply, roles: UserRole[]) => Promise<SafeUser | null>;
  runAccess: RunAccess;
  audit: (request: FastifyRequest, user: SafeUser, event: Omit<AuditEventInput, "actor">) => Promise<void>;
  now?: () => number;
}

const deploymentAdmin = (user: SafeUser) => user.role === "admin" && !(user.projectScope && user.projectScope.length > 0);

/** Judges with a credential reference resolve it in a workflow's project; agent jobs support environment credentials only. */
function judgeSecretProblem(scorers: ReadonlyArray<EvalScorerSpec> | null | undefined): string | null {
  for (const scorer of scorers ?? []) {
    if (scorer.type === "llm_judge" && scorer.secretRef) {
      return "Judge scorers with a secretRef are not available for agent replay jobs yet: leave secretRef out to use the server's judge settings.";
    }
  }
  return null;
}

export function registerAgentCiRoutes(deps: AgentCiRoutesDeps): void {
  const { app, store, agentCi, requireRole, runAccess } = deps;
  const subjects = createSubjectAccess({ getExternalAgent: (id) => store.getExternalAgent(id), runAccess });

  const deny = (reply: FastifyReply, denial: RunAccessDenial) => {
    reply.code(denial.status);
    return { error: denial.error };
  };
  const fail = (reply: FastifyReply, error: unknown) => {
    if (error instanceof AgentCiError) {
      reply.code(error.status);
      return { error: error.message, code: error.code };
    }
    throw error;
  };
  const mayWrite = async (user: SafeUser, projectId: string) => (await runAccess.project(user, projectId, "workflow:write")).ok;

  const agentById = async (user: SafeUser, id: string, permission: RunPermission) => await subjects.agent(user, id, permission);

  const setFor = async (user: SafeUser, id: string, permission: RunPermission) => {
    const access = await subjects.check(user, await store.getEvalDataset(id), permission, { what: "Golden set", expect: "agent" });
    return access.ok && access.subject.kind === "agent" ? { ok: true as const, dataset: access.row, agent: access.subject.agent } : (access as RunAccessDenial);
  };

  const jobFor = async (user: SafeUser, id: string, permission: RunPermission) => {
    const record = await store.getEvalRun(id);
    const access = await subjects.check(user, record && record.kind === "replay" ? record : null, permission, { what: "Replay job", expect: "agent" });
    return access.ok && access.subject.kind === "agent" ? { ok: true as const, job: access.row, agent: access.subject.agent } : (access as RunAccessDenial);
  };

  // ---- a run's tool calls (the timeline in the UI) ----------------------------

  app.get<{ Params: { id: string } }>("/api/agent-runs/:id/tool-calls", async (request, reply) => {
    const user = await requireRole(request, reply, ["viewer"]);
    if (!user) return reply;
    const run = await store.getAgentRun(request.params.id);
    const access = run ? await agentById(user, run.agentId, "workflow:read") : null;
    if (!run || !access || !access.ok) {
      reply.code(access && !access.ok && access.status === 403 ? 403 : 404);
      return { error: access && !access.ok && access.status === 403 ? access.error : "Agent run not found" };
    }
    // Names, order, outcome and timing only: arguments and results stay in the cassette.
    const rows = await store.listMcpToolCallsForAgentRun(run.id);
    const ownCassette = await store.getMcpCassette(agentRunCassetteId(run.id));
    const labels = await agentCi.serverLabels(
      rows.map((row) => `${row.registryServerId ?? row.adapterId}/${row.toolName}`),
      ownCassette && ownCassette.source === "gateway" && ownCassette.executionId === run.id ? ownCassette.cassette : null
    );
    const items: AgentRunToolCallView[] = rows.map((row) => ({
      id: row.id,
      server: row.registryServerId ?? row.adapterId,
      serverLabel: labels[row.registryServerId ?? row.adapterId] ?? null,
      toolName: row.toolName,
      startedAt: row.startedAt,
      durationMs: row.durationMs,
      ok: row.ok,
      error: row.error,
      replayMiss: !row.ok && isAgentReplayMissError(row.error)
    }));
    return { items };
  });

  // ---- golden runs ------------------------------------------------------------

  app.post<{ Params: { id: string } }>("/api/agent-runs/:id/golden", async (request, reply) => {
    const user = await requireRole(request, reply, ["builder"]);
    if (!user) return reply;
    const parsed = agentGoldenCreateSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      reply.code(400);
      return { error: "Invalid golden run payload", details: parsed.error.issues };
    }
    const run = await store.getAgentRun(request.params.id);
    const access = run ? await agentById(user, run.agentId, "workflow:write") : null;
    if (!run || !access) {
      reply.code(404);
      return { error: "Agent run not found" };
    }
    if (!access.ok) return deny(reply, access.status === 404 ? { ok: false, status: 404, error: "Agent run not found" } : access);
    const problem = judgeSecretProblem(parsed.data.scorers);
    if (problem) {
      reply.code(400);
      return { error: problem };
    }
    try {
      const saved = await agentCi.promote(run, access.agent, parsed.data, user);
      await deps.audit(request, user, {
        category: "workflow",
        eventType: "agent.golden_run.created",
        action: "create",
        outcome: "success",
        resourceType: "replay_recording",
        resourceId: saved.recordingId,
        projectId: access.agent.projectId,
        metadata: { agentId: access.agent.id, agentRunId: run.id, datasetId: saved.set.id, caseId: saved.caseId, setCreated: saved.setCreated }
      });
      reply.code(201);
      const body: AgentGoldenCreateResponse = saved;
      return body;
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.get<{ Params: { id: string }; Querystring: { limit?: string; offset?: string } }>("/api/agents/:id/golden-runs", async (request, reply) => {
    const user = await requireRole(request, reply, ["viewer"]);
    if (!user) return reply;
    const access = await agentById(user, request.params.id, "workflow:read");
    if (!access.ok) return deny(reply, access);
    const limit = Number(request.query.limit);
    const offset = Number(request.query.offset);
    const page = await store.listReplayRecordings({
      agentId: access.agent.id,
      status: "golden",
      limit: Number.isFinite(limit) ? Math.max(1, Math.min(500, limit)) : 50,
      offset: Number.isFinite(offset) ? Math.max(0, offset) : 0
    });
    // Whether the caller may save and delete golden runs of this agent (the UI shows its buttons by this).
    return { ...page, canWrite: (user.role === "builder" || user.role === "admin") && (await mayWrite(user, access.agent.projectId)) };
  });

  app.delete<{ Params: { id: string } }>("/api/agent-golden-runs/:id", async (request, reply) => {
    const user = await requireRole(request, reply, ["builder"]);
    if (!user) return reply;
    const access = await subjects.check(user, await store.getReplayRecordingSummary(request.params.id), "workflow:write", { what: "Golden run", expect: "agent" });
    if (!access.ok) return deny(reply, access);
    // One transaction: a legal hold on the golden run or one of its cases refuses it all (409), deleting nothing.
    const { removedCases } = await agentCi.deleteGoldenRun(access.row.id);
    await deps.audit(request, user, {
      category: "workflow",
      eventType: "agent.golden_run.deleted",
      action: "delete",
      outcome: "success",
      resourceType: "replay_recording",
      resourceId: access.row.id,
      projectId: access.row.projectId,
      metadata: { agentId: access.row.agentId, removedCases }
    });
    return { deleted: true, removedCases };
  });

  // ---- golden sets ------------------------------------------------------------

  app.get<{ Params: { id: string } }>("/api/agents/:id/golden-sets", async (request, reply) => {
    const user = await requireRole(request, reply, ["viewer"]);
    if (!user) return reply;
    const access = await agentById(user, request.params.id, "workflow:read");
    if (!access.ok) return deny(reply, access);
    return { items: await agentCi.listSets(access.agent.id) };
  });

  app.get<{ Params: { id: string } }>("/api/agent-golden-sets/:id", async (request, reply) => {
    const user = await requireRole(request, reply, ["viewer"]);
    if (!user) return reply;
    const access = await setFor(user, request.params.id, "workflow:read");
    if (!access.ok) return deny(reply, access);
    const body: AgentGoldenSetDetail = { ...agentCi.setView(access.dataset), items: await agentCi.setCases(access.dataset) };
    return body;
  });

  app.delete<{ Params: { id: string } }>("/api/agent-golden-sets/:id", async (request, reply) => {
    const user = await requireRole(request, reply, ["builder"]);
    if (!user) return reply;
    const access = await setFor(user, request.params.id, "workflow:write");
    if (!access.ok) return deny(reply, access);
    await agentCi.deleteSet(access.dataset);
    await deps.audit(request, user, {
      category: "workflow",
      eventType: "agent.golden_set.deleted",
      action: "delete",
      outcome: "success",
      resourceType: "golden_set",
      resourceId: access.dataset.id,
      projectId: access.agent.projectId,
      metadata: { agentId: access.agent.id }
    });
    return { deleted: true };
  });

  app.delete<{ Params: { id: string; caseId: string } }>("/api/agent-golden-sets/:id/cases/:caseId", async (request, reply) => {
    const user = await requireRole(request, reply, ["builder"]);
    if (!user) return reply;
    const access = await setFor(user, request.params.id, "workflow:write");
    if (!access.ok) return deny(reply, access);
    const fixture = await store.getEvalFixture(request.params.caseId);
    if (!fixture || fixture.datasetId !== access.dataset.id) {
      reply.code(404);
      return { error: "Case not found" };
    }
    await store.deleteEvalFixture(fixture.id);
    await deps.audit(request, user, {
      category: "workflow",
      eventType: "agent.golden_set.case_removed",
      action: "update",
      outcome: "success",
      resourceType: "golden_set",
      resourceId: access.dataset.id,
      projectId: access.agent.projectId,
      metadata: { agentId: access.agent.id, caseId: fixture.id }
    });
    return { deleted: true };
  });

  // ---- replay jobs ------------------------------------------------------------

  app.post<{ Params: { id: string } }>("/api/agent-golden-sets/:id/replay-jobs", async (request, reply) => {
    const user = await requireRole(request, reply, ["builder"]);
    if (!user) return reply;
    const parsed = agentReplayJobCreateSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      reply.code(400);
      return { error: "Invalid replay job", details: parsed.error.issues };
    }
    const access = await setFor(user, request.params.id, "workflow:write");
    if (!access.ok) return deny(reply, access);
    const { agent, dataset } = access;
    const fixtures = await store.listEvalFixtures(dataset.id);
    const problem = judgeSecretProblem(parsed.data.scorers) ?? fixtures.map((fixture) => judgeSecretProblem(fixture.scorers as EvalScorerSpec[] | null)).find(Boolean) ?? null;
    if (problem) {
      reply.code(400);
      return { error: problem };
    }
    const client = await clientFor(agent, parsed.data.clientId, user, reply);
    if (!client) return reply;
    try {
      const started = await agentCi.startJob({ dataset, agent, request: parsed.data, clientId: client.id, clientExpiresAt: client.expiresAt, user });
      const job = await deps.evals.getRunView(started.job.id);
      await deps.audit(request, user, {
        category: "execution",
        eventType: "agent.replay_job.started",
        action: "execute",
        outcome: "success",
        resourceType: "replay_job",
        resourceId: started.job.id,
        projectId: agent.projectId,
        metadata: { agentId: agent.id, datasetId: dataset.id, clientId: client.id, runs: started.runs.length, options: started.job.options }
      });
      reply.code(201);
      const body: AgentReplayJobStartResponse = { job: job!, runs: started.runs, warnings: started.warnings };
      return body;
    } catch (error) {
      return fail(reply, error);
    }
  });

  /** The client a job's run tokens act as, checked as the run route checks it; null once the reply is sent. */
  const clientFor = async (agent: ExternalAgent, requested: string | undefined, user: SafeUser, reply: FastifyReply) => {
    let clientId = requested;
    if (clientId === undefined) {
      if (agent.clients.length === 0) {
        reply.code(409).send({ code: "no_client", error: "Link a gateway client to the agent first" });
        return null;
      }
      if (agent.clients.length > 1) {
        reply.code(400).send({ code: "client_required", error: "The agent has several clients: name one with clientId" });
        return null;
      }
      clientId = agent.clients[0]!.clientId;
    } else if (!agent.clients.some((link) => link.clientId === clientId)) {
      reply.code(400).send({ code: "client_not_linked", error: "The client is not linked to this agent" });
      return null;
    }
    const client = await store.getMcpClient(clientId);
    const now = (deps.now ?? Date.now)();
    if (!client || client.revokedAt || (client.expiresAt && Date.parse(client.expiresAt) <= now) || !client.tokenEnabled) {
      reply.code(409).send({ code: "client_unusable", error: "The client is missing, revoked or expired, or its token is turned off" });
      return null;
    }
    if (!deploymentAdmin(user)) {
      const projects = await Promise.all(client.toolsetIds.map(async (id) => (await store.getMcpToolset(id))?.projectId ?? DEFAULT_PROJECT_ID));
      if (projects.length === 0 || !projects.every((projectId) => projectId === agent.projectId)) {
        reply.code(403).send({ code: "client_outside_project", error: "The client has toolsets outside the agent's project: only an admin can start its runs" });
        return null;
      }
    }
    return client;
  };

  app.get<{ Params: { id: string }; Querystring: { clientId?: string } }>("/api/agents/:id/toolsets", async (request, reply) => {
    const user = await requireRole(request, reply, ["builder"]);
    if (!user) return reply;
    const access = await agentById(user, request.params.id, "workflow:write");
    if (!access.ok) return deny(reply, access);
    const client = await clientFor(access.agent, request.query.clientId || undefined, user, reply);
    if (!client) return reply;
    // Only the toolsets in the agent's project: the gateway serves a run token on those alone.
    const toolsets: AgentToolsetsResponse["toolsets"] = [];
    for (const id of client.toolsetIds) {
      const toolset = await store.getMcpToolset(id);
      if (toolset && (toolset.projectId ?? DEFAULT_PROJECT_ID) === access.agent.projectId) toolsets.push({ id: toolset.id, slug: toolset.slug, name: toolset.name });
    }
    const body: AgentToolsetsResponse = { clientId: client.id, toolsets };
    return body;
  });

  app.post<{ Params: { id: string; runId: string } }>("/api/agent-replay-jobs/:id/runs/:runId/start", async (request, reply) => {
    const user = await requireRole(request, reply, ["builder"]);
    if (!user) return reply;
    const access = await jobFor(user, request.params.id, "workflow:write");
    if (!access.ok) return deny(reply, access);
    const run = await store.getAgentRun(request.params.runId);
    const client = run?.clientId ? await store.getMcpClient(run.clientId) : null;
    try {
      const body: AgentReplayRunStartResponse = await agentCi.startCaseRun(access.job, request.params.runId, client?.expiresAt ?? null);
      return body;
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.get<{ Params: { id: string }; Querystring: { datasetId?: string; limit?: string } }>("/api/agents/:id/replay-jobs", async (request, reply) => {
    const user = await requireRole(request, reply, ["viewer"]);
    if (!user) return reply;
    const access = await agentById(user, request.params.id, "workflow:read");
    if (!access.ok) return deny(reply, access);
    const limit = Number(request.query.limit);
    const records = await agentCi.listJobs(access.agent.id, {
      ...(request.query.datasetId ? { datasetId: request.query.datasetId } : {}),
      limit: Number.isFinite(limit) ? Math.max(1, Math.min(500, limit)) : 50
    });
    const items = [];
    for (const record of records) {
      const view = await deps.evals.getRunView(record.id);
      if (view) items.push(view);
    }
    return { items };
  });

  app.get<{ Params: { id: string } }>("/api/agent-replay-jobs/:id", async (request, reply) => {
    const user = await requireRole(request, reply, ["viewer"]);
    if (!user) return reply;
    const access = await jobFor(user, request.params.id, "workflow:read");
    if (!access.ok) return deny(reply, access);
    const view = await deps.evals.getRunView(access.job.id);
    if (!view) {
      reply.code(404);
      return { error: "Replay job not found" };
    }
    return { run: { ...view, results: await agentCi.resultsOf(access.job.id, await mayWrite(user, access.agent.projectId)) } };
  });

  app.post<{ Params: { id: string } }>("/api/agent-replay-jobs/:id/cancel", async (request, reply) => {
    const user = await requireRole(request, reply, ["builder"]);
    if (!user) return reply;
    const access = await jobFor(user, request.params.id, "workflow:write");
    if (!access.ok) return deny(reply, access);
    if (access.job.status !== "queued" && access.job.status !== "running") {
      reply.code(409);
      return { error: `The job already finished (${access.job.status}).`, run: await deps.evals.getRunView(access.job.id) };
    }
    await agentCi.cancelJob(access.job);
    await deps.audit(request, user, {
      category: "execution",
      eventType: "agent.replay_job.canceled",
      action: "cancel",
      outcome: "success",
      resourceType: "replay_job",
      resourceId: access.job.id,
      projectId: access.agent.projectId,
      metadata: { agentId: access.agent.id }
    });
    return { run: await deps.evals.getRunView(access.job.id) };
  });
}
