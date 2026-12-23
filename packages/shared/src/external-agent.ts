import { z } from "zod";

/**
 * CI for any agent (v86) — external agents and their runs.
 *
 * An external agent is an agent whose loop runs outside L2M (any framework, script or IDE agent). It calls tools
 * through `/mcp/<toolset>` with a gateway client's credentials. An agent belongs to a project (access follows the
 * project, as for workflows) and is linked to one or more gateway clients; a client is linked to at most one agent.
 *
 * An agent run is one task the agent performs, from input to answer. A run is either a `record` run (its tool calls
 * are recorded) or a `replay` run (the gateway answers its tool calls from a golden run's cassette). A run is started
 * with `POST /api/agents/:id/runs`, which returns a short-lived run token `l2m_run_...` (shown once) bound to the run
 * and one of the agent's clients, and ended with `POST /api/agent-runs/:id/end`.
 */

export const EXTERNAL_AGENT_NAME_MAX = 120;
export const EXTERNAL_AGENT_DESCRIPTION_MAX = 2000;

export const AGENT_RUN_KINDS = ["record", "replay"] as const;
export type AgentRunKind = (typeof AGENT_RUN_KINDS)[number];

/**
 * `running` until the run ends. `success`: ended with exit code 0. `error`: ended with another exit code or an error.
 * `expired`: never ended explicitly; its token expired or it went idle.
 */
export const AGENT_RUN_STATUSES = ["running", "success", "error", "expired"] as const;
export type AgentRunStatus = (typeof AGENT_RUN_STATUSES)[number];

/** Run tokens look like `l2m_run_<prefix>.<secret>`; only the prefix and the sha256 of the secret are stored. */
export const AGENT_RUN_TOKEN_PREFIX = "l2m_run_";
/** How long a run token works when the request names no lifetime. */
export const AGENT_RUN_TOKEN_DEFAULT_TTL_SECONDS = 3600;
export const AGENT_RUN_TOKEN_MIN_TTL_SECONDS = 60;
export const AGENT_RUN_TOKEN_MAX_TTL_SECONDS = 24 * 3600;

/** The largest body `POST /api/agent-runs/:id/end` accepts, in bytes. */
export const AGENT_RUN_END_MAX_BYTES = 1024 * 1024;
/** The largest run input `POST /api/agents/:id/runs` accepts, in bytes (as JSON). */
export const AGENT_RUN_INPUT_MAX_BYTES = 1024 * 1024;
/** Longest build label on a run (a git SHA, a tag, a CI build number). */
export const AGENT_RUN_LABEL_MAX = 200;

const nameSchema = z.string().trim().min(1).max(EXTERNAL_AGENT_NAME_MAX);
const descriptionSchema = z.string().trim().max(EXTERNAL_AGENT_DESCRIPTION_MAX);
const idSchema = z.string().trim().min(1).max(200);

export const externalAgentCreateSchema = z
  .object({
    name: nameSchema,
    description: descriptionSchema.optional(),
    /** Absent: the default project. */
    projectId: idSchema.optional()
  })
  .strict();
export type ExternalAgentCreateInput = z.infer<typeof externalAgentCreateSchema>;

export const externalAgentUpdateSchema = z
  .object({
    name: nameSchema.optional(),
    description: descriptionSchema.nullable().optional()
  })
  .strict()
  .refine((value) => value.name !== undefined || value.description !== undefined, { message: "Nothing to change" });
export type ExternalAgentUpdateInput = z.infer<typeof externalAgentUpdateSchema>;

/** Body of `PUT /api/agents/:id/clients/:clientId`: links the client (or changes its setting). */
export const externalAgentClientLinkSchema = z
  .object({
    /**
     * Record runs the client makes without a run token (by run header or session, later phases). Off by default.
     * Runs started with a run token are always recorded: the caller asked for them.
     */
    recordRuns: z.boolean().optional()
  })
  .strict();
export type ExternalAgentClientLinkInput = z.infer<typeof externalAgentClientLinkSchema>;

export interface ExternalAgentClientLink {
  agentId: string;
  clientId: string;
  /** The client's name when the client still exists; null otherwise. */
  clientName: string | null;
  recordRuns: boolean;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * Body of `POST /api/mcp/clients/:id/record-runs`: the one-switch path. On, for a client no agent uses, creates an
 * agent named after the client in its toolsets' project and links the client with Record runs on. Otherwise it sets
 * Record runs on the client's existing link.
 */
export const clientRecordRunsSchema = z.object({ recordRuns: z.boolean() }).strict();
export type ClientRecordRunsInput = z.infer<typeof clientRecordRunsSchema>;

/** Answer of `POST /api/mcp/clients/:id/record-runs`. */
/**
 * One gateway client's "Record runs" state as the caller may see it (`GET /api/mcp/clients/record-runs`).
 * `agentName` is given only when the caller can read the agent's project; `reason` says why `canChange` is false.
 */
export interface ClientRecordRunsState {
  clientId: string;
  recordRuns: boolean;
  linked: boolean;
  agentId: string | null;
  agentName: string | null;
  canChange: boolean;
  reason: string | null;
}

export interface ClientRecordRunsResponse {
  /** The client's agent; null when the client is not linked to any (only when turning off). */
  agent: ExternalAgent | null;
  link: ExternalAgentClientLink | null;
  /** The agent was created by this request. */
  created: boolean;
}

/**
 * One entry of `GET /api/agents/:id/linkable-clients`: a gateway client the caller may link to the agent (a deployment
 * admin: any client that is not revoked; anyone else: a client whose toolsets are all in the agent's project). Clients
 * already linked to this agent are not listed.
 */
export interface AgentLinkableClient {
  id: string;
  name: string;
  /** Linked to another agent: linking it here is refused until it is unlinked there. */
  linkedElsewhere: boolean;
  /** That agent's id, only when the caller can read its project; null otherwise. */
  linkedAgentId: string | null;
  /** Whether runs can use it now: not expired and its token turned on. */
  usable: boolean;
}

export interface ExternalAgent {
  id: string;
  name: string;
  description: string | null;
  projectId: string;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  clients: ExternalAgentClientLink[];
}

/** Body of `POST /api/agents/:id/runs`. */
export const agentRunCreateSchema = z
  .object({
    /** `record` (default). `replay` runs are created by replay jobs, not by this route. */
    kind: z.literal("record").optional(),
    /** Which linked client the run token acts as. Required only when the agent has more than one linked client. */
    clientId: idSchema.optional(),
    /** The task given to the agent (any JSON). */
    input: z.unknown().optional(),
    /** A build label (git SHA, tag), shown with the run. */
    label: z.string().trim().min(1).max(AGENT_RUN_LABEL_MAX).optional(),
    /** How long the run token works. */
    ttlSeconds: z.number().int().min(AGENT_RUN_TOKEN_MIN_TTL_SECONDS).max(AGENT_RUN_TOKEN_MAX_TTL_SECONDS).optional()
  })
  .strict();
export type AgentRunCreateInput = z.infer<typeof agentRunCreateSchema>;

/** Body of `POST /api/agent-runs/:id/end` (at most AGENT_RUN_END_MAX_BYTES). */
export const agentRunEndSchema = z
  .object({
    /** The agent process's exit code: 0 ends the run as `success`, anything else as `error`. */
    exitCode: z.number().int().min(-2147483648).max(2147483647),
    /** The agent's answer: its stdout parsed as JSON when it is JSON, else the text. */
    output: z.unknown().optional(),
    /** A short error message (for example, the process could not start). */
    error: z.string().max(4000).optional()
  })
  .strict();
export type AgentRunEndInput = z.infer<typeof agentRunEndSchema>;

export interface AgentRun {
  id: string;
  agentId: string;
  /** The gateway client the run acts as; null when none is bound. */
  clientId: string | null;
  kind: AgentRunKind;
  status: AgentRunStatus;
  label: string | null;
  /** Replay runs: the replay job (eval run), the case (eval fixture) and the golden run whose cassette answers the run. */
  replayJobId: string | null;
  replayCaseId: string | null;
  replayRecordingId: string | null;
  /** Record runs: the cassette the gateway stored for the run (`mcp_cassettes`, source `gateway`). */
  cassetteId: string | null;
  exitCode: number | null;
  error: string | null;
  toolCalls: number;
  modelCalls: number;
  costUsd: number | null;
  truncated: boolean;
  startedAt: string;
  endedAt: string | null;
  lastSeenAt: string | null;
  createdBy: string | null;
}

/** A run with its input and output; the bodies are null for callers who may not read them (`bodiesHidden`). */
export interface AgentRunDetail extends AgentRun {
  input: unknown;
  output: unknown;
  bodiesHidden: boolean;
}

/** Answer of `POST /api/agents/:id/runs`: the run and its token, shown once. */
export interface AgentRunStartResponse {
  run: AgentRun;
  token: string;
  tokenExpiresAt: string;
}
