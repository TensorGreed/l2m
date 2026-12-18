/**
 * v86 — CI for any agent: the external agents part of the Store contract (agents, client links, agent runs and run
 * tokens). Both stores run this SQL through the SCIM executor (`?` placeholders; Postgres numbers them), so they
 * cannot drift: SQLite in database.ts, Postgres in postgres-store.ts.
 *
 * Run state lives here, never in instance memory: a run started on one instance is ended, resolved from its token or
 * joined by its run key on any other (cluster parity).
 */
import type { AgentRun, AgentRunKind, AgentRunStatus, ExternalAgent, ExternalAgentClientLink, LegalHoldRef } from "@ai-orchestrator/shared";
import { heldRowSql, holdMatchSql } from "./legal-hold-sql.js";
import { storedTokenEnabled } from "./mcp-identity-store.js";
import { isUniqueViolation, type ScimSqlExecutor } from "./scim-store.js";

type Row = Record<string, unknown>;

/** A run with its input and output (parsed JSON; null when absent). */
export type AgentRunWithBodies = AgentRun & { input: unknown; output: unknown };

export interface ExternalAgentWrite {
  id: string;
  name: string;
  description: string | null;
  projectId: string;
  createdBy: string | null;
  now: string;
}

export interface ExternalAgentPatch {
  name?: string;
  description?: string | null;
}

export type ExternalAgentDeleteOutcome =
  | { status: "deleted"; runs: number }
  | { status: "not_found" }
  /** Golden runs, golden sets or replay jobs of the agent exist: delete those first. */
  | { status: "in_use"; goldenRuns: number; goldenSets: number; replayJobs: number }
  /** A legal hold keeps some of the agent's runs (its project is held). */
  | { status: "held"; holds: LegalHoldRef[] };

export type ExternalAgentLinkOutcome =
  | { status: "linked"; link: ExternalAgentClientLink }
  /** The client is linked to another agent (a client belongs to at most one agent). */
  | { status: "taken"; agentId: string }
  | { status: "agent_not_found" };

/** A run token as stored: the lookup prefix and the sha256 (hex) of its secret. */
export interface AgentRunTokenWrite {
  prefix: string;
  hash: string;
  clientId: string;
  /** The agent's project when the run started: the gateway serves the token only on toolsets in this project. */
  projectId: string;
  expiresAt: string;
}

export interface AgentRunWrite {
  id: string;
  agentId: string;
  clientId: string | null;
  kind: AgentRunKind;
  label?: string | null;
  /** Any JSON value; undefined stores no input. */
  input?: unknown;
  replayJobId?: string | null;
  replayCaseId?: string | null;
  replayRecordingId?: string | null;
  createdBy: string | null;
  now: string;
}

/** What a presented run token's prefix finds: the token row, its run, its client's state and whether it is still linked. */
export interface AgentRunTokenLookup {
  tokenHash: string;
  expiresAt: string;
  clientId: string;
  /** The project the token is limited to (the agent's, when the run started). */
  projectId: string;
  run: AgentRun;
  /** The token's client is still linked to the run's agent. */
  linked: boolean;
  /** The gateway client the token acts as, now; null when the client was deleted. */
  client: { revokedAt: string | null; expiresAt: string | null; tokenEnabled: boolean } | null;
}

export type AgentRunEndOutcome = { status: "ended"; run: AgentRunWithBodies } | { status: "not_running"; run: AgentRunWithBodies } | { status: "not_found" };

export interface AgentRunListFilter {
  agentId: string;
  kind?: AgentRunKind;
  status?: AgentRunStatus;
  replayJobId?: string;
  limit?: number;
  offset?: number;
}

export interface ExternalAgentStore {
  /** Agents ordered by name; `projectIds` narrows to those projects (an empty list matches nothing). */
  listExternalAgents(filter?: { projectIds?: string[] | null }): Promise<ExternalAgent[]>;
  getExternalAgent(id: string): Promise<ExternalAgent | null>;
  createExternalAgent(input: ExternalAgentWrite): Promise<ExternalAgent>;
  updateExternalAgent(id: string, patch: ExternalAgentPatch, now: string): Promise<ExternalAgent | null>;
  /**
   * Deletes the agent with its client links, runs and run tokens, in one transaction, and detaches its gateway
   * tool-call rows (agent_run_id set to null; the rows stay under their own retention, as do the cassettes its runs
   * recorded, which carry the project). Refused (`in_use`) while golden runs, golden sets or replay jobs of the agent
   * exist, and (`held`) while a legal hold keeps any of its runs; both checked in the same statement as the delete.
   */
  deleteExternalAgent(id: string): Promise<ExternalAgentDeleteOutcome>;
  /** Links the client to the agent, or changes `recordRuns` of its link (unchanged when not given). */
  linkExternalAgentClient(input: { agentId: string; clientId: string; recordRuns?: boolean; createdBy: string | null; now: string }): Promise<ExternalAgentLinkOutcome>;
  /**
   * Unlinks the client and deletes its run tokens in the same transaction, so a token never works again, even after a
   * relink (its run stays and is expired by the idle sweep, or ended by its caller).
   */
  unlinkExternalAgentClient(agentId: string, clientId: string): Promise<boolean>;
  /** The agent a gateway client is linked to, and whether the client's runs without a token are recorded. */
  findExternalAgentForClient(clientId: string): Promise<{ agent: ExternalAgent; recordRuns: boolean } | null>;
  /** Every client link whose agent exists, with the agent's project: one read for pickers over many clients. */
  listExternalAgentClientOwners(): Promise<Array<{ clientId: string; agentId: string; agentName: string; projectId: string; recordRuns: boolean }>>;
  /**
   * Creates an agent and links the client to it, in one transaction, unless the client is already linked to an
   * existing agent (`taken`, nothing written). A link left by a deleted agent is replaced.
   */
  createExternalAgentForClient(input: ExternalAgentWrite & { clientId: string; recordRuns: boolean }): Promise<{ status: "created"; agent: ExternalAgent } | { status: "taken"; agentId: string }>;

  /** Creates a run (status `running`) and, when given, its token, in one transaction. Expired tokens are removed on the way. */
  createAgentRun(input: AgentRunWrite, token?: AgentRunTokenWrite): Promise<AgentRunWithBodies>;
  /**
   * The running run of a client for a run key (sha256 hex of the key the client sent), created when there is none.
   * Atomic across instances: the unique (client_id, run_key_hash) index over running runs decides who creates it. Once
   * that run ended (or expired), the same key starts a new run.
   */
  getOrCreateAgentRunByKey(input: Omit<AgentRunWrite, "kind"> & { clientId: string; runKeyHash: string }): Promise<{ run: AgentRunWithBodies; created: boolean }>;
  getAgentRun(id: string): Promise<AgentRunWithBodies | null>;
  listAgentRuns(filter: AgentRunListFilter): Promise<{ items: AgentRun[]; total: number }>;
  /** Ends a running run and removes its tokens; a run that already ended is left as it is (`not_running`). */
  endAgentRun(id: string, input: { status: Exclude<AgentRunStatus, "running">; exitCode: number | null; output?: unknown; error: string | null; now: string }): Promise<AgentRunEndOutcome>;
  /** The token row of a prefix with its run, or null. The caller compares the hash and checks expiry. */
  findAgentRunToken(prefix: string): Promise<AgentRunTokenLookup | null>;
  /** A call of a running run: counters go up (atomically) and last_seen_at moves. False when the run is not running. */
  noteAgentRunCall(id: string, input: { now: string; toolCalls?: number; modelCalls?: number; costUsd?: number | null; truncated?: boolean }): Promise<boolean>;
  /** The cassette the gateway stored for the run (and whether recording was cut short). */
  setAgentRunCassette(id: string, input: { cassetteId: string; truncated: boolean }): Promise<boolean>;
  /**
   * Moves the live tokens of a replay job's running runs on to `expiresAt` (never earlier than they are; a token that
   * already expired stays dead). Returns how many tokens moved.
   */
  extendAgentRunTokens(input: { replayJobId: string; expiresAt: string; now: string }): Promise<number>;
  /**
   * Marks running runs `expired` whose last call (or start) is before `idleBefore` and that hold no unexpired token
   * (at most `limit`, default 500, oldest first); removes expired tokens. Returns the runs it ended, each ended by this
   * call alone (a run ended or called meanwhile is left out), so the caller fires the run-ended hook once per run.
   */
  expireAgentRuns(input: { idleBefore: string; now: string; limit?: number }): Promise<AgentRunWithBodies[]>;
}

export const SQLITE_EXTERNAL_AGENT_SCHEMA = `
  CREATE TABLE IF NOT EXISTS external_agents (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT,
    project_id TEXT NOT NULL,
    settings_json TEXT NOT NULL DEFAULT '{}',
    created_by TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_external_agents_project ON external_agents(project_id);
  CREATE TABLE IF NOT EXISTS external_agent_clients (
    client_id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL,
    record_runs INTEGER NOT NULL DEFAULT 0,
    created_by TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_external_agent_clients_agent ON external_agent_clients(agent_id);
  CREATE TABLE IF NOT EXISTS agent_runs (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL,
    client_id TEXT,
    kind TEXT NOT NULL,
    status TEXT NOT NULL,
    run_key_hash TEXT,
    label TEXT,
    replay_job_id TEXT,
    replay_case_id TEXT,
    replay_recording_id TEXT,
    cassette_id TEXT,
    input_json TEXT,
    output_json TEXT,
    exit_code INTEGER,
    error TEXT,
    tool_calls INTEGER NOT NULL DEFAULT 0,
    model_calls INTEGER NOT NULL DEFAULT 0,
    cost_usd REAL,
    truncated INTEGER NOT NULL DEFAULT 0,
    started_at TEXT NOT NULL,
    ended_at TEXT,
    last_seen_at TEXT,
    cassette_seq INTEGER NOT NULL DEFAULT 0,
    cassette_bytes INTEGER NOT NULL DEFAULT 0,
    cassette_finalized INTEGER NOT NULL DEFAULT 0,
    cassette_assembled INTEGER NOT NULL DEFAULT 0,
    replay_answered INTEGER NOT NULL DEFAULT 0,
    replay_matched INTEGER NOT NULL DEFAULT 0,
    replay_reused INTEGER NOT NULL DEFAULT 0,
    replay_misses INTEGER NOT NULL DEFAULT 0,
    created_by TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_agent_runs_agent ON agent_runs(agent_id, started_at);
  CREATE INDEX IF NOT EXISTS idx_agent_runs_replay_job ON agent_runs(replay_job_id);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_runs_run_key ON agent_runs(client_id, run_key_hash) WHERE run_key_hash IS NOT NULL AND status = 'running';
  CREATE INDEX IF NOT EXISTS idx_agent_runs_unassembled ON agent_runs(ended_at) WHERE cassette_assembled = 0 AND status <> 'running';
  CREATE TABLE IF NOT EXISTS agent_run_cassette_entries (
    run_id TEXT NOT NULL,
    call_seq INTEGER NOT NULL,
    server_json TEXT NOT NULL,
    entry_json TEXT NOT NULL,
    miss_reason TEXT,
    PRIMARY KEY (run_id, call_seq)
  );
  CREATE TABLE IF NOT EXISTS agent_run_replay_cursors (
    run_id TEXT NOT NULL,
    match_key TEXT NOT NULL,
    taken INTEGER NOT NULL,
    PRIMARY KEY (run_id, match_key)
  );
  CREATE TABLE IF NOT EXISTS agent_run_tokens (
    token_prefix TEXT PRIMARY KEY,
    token_hash TEXT NOT NULL,
    run_id TEXT NOT NULL,
    client_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_agent_run_tokens_client ON agent_run_tokens(client_id);
  CREATE INDEX IF NOT EXISTS idx_agent_run_tokens_run ON agent_run_tokens(run_id);
  CREATE INDEX IF NOT EXISTS idx_agent_run_tokens_expires ON agent_run_tokens(expires_at);
`;

/** v86 — the subject columns on golden runs, golden sets and jobs (SQLite adds the columns with ensureColumn first). */
export const SQLITE_EXTERNAL_AGENT_SUBJECT_INDEXES = `
  CREATE INDEX IF NOT EXISTS idx_replay_recordings_agent ON replay_recordings(agent_id) WHERE agent_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_eval_datasets_agent ON eval_datasets(agent_id) WHERE agent_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_eval_runs_agent ON eval_runs(agent_id) WHERE agent_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_mcp_tool_calls_agent_run ON mcp_tool_calls(agent_run_id) WHERE agent_run_id IS NOT NULL;
`;

const str = (value: unknown): string => (typeof value === "string" ? value : value instanceof Date ? value.toISOString() : String(value ?? ""));
const strOrNull = (value: unknown): string | null => (value === null || value === undefined ? null : str(value));
const numOrNull = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value));

function parseJsonOrNull(value: unknown): unknown {
  if (typeof value !== "string") return null;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}

/** JSON for a body column: null for undefined (nothing given). */
const jsonOrNull = (value: unknown): string | null => (value === undefined ? null : JSON.stringify(value));

const AGENT_COLUMNS = "id, name, description, project_id, created_by, created_at, updated_at";
const LINK_SELECT = `SELECT l.agent_id, l.client_id, l.record_runs, l.created_by, l.created_at, l.updated_at, c.name AS client_name
  FROM external_agent_clients l LEFT JOIN mcp_clients c ON c.id = l.client_id`;
const RUN_COLUMNS =
  "id, agent_id, client_id, kind, status, label, replay_job_id, replay_case_id, replay_recording_id, cassette_id, exit_code, error, tool_calls, model_calls, cost_usd, truncated, started_at, ended_at, last_seen_at, created_by";
const RUN_COLUMNS_WITH_BODIES = `${RUN_COLUMNS}, input_json, output_json`;

/** Byte-order ordering on both stores (see mcp-identity-store.ts `withCollation`). */
const COLLATE = "/*collate*/";

function linkFromRow(row: Row): ExternalAgentClientLink {
  return {
    agentId: str(row.agent_id),
    clientId: str(row.client_id),
    clientName: strOrNull(row.client_name),
    recordRuns: Number(row.record_runs) === 1,
    createdBy: strOrNull(row.created_by),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at)
  };
}

function agentFromRow(row: Row, links: ExternalAgentClientLink[]): ExternalAgent {
  return {
    id: str(row.id),
    name: str(row.name),
    description: strOrNull(row.description),
    projectId: str(row.project_id),
    createdBy: strOrNull(row.created_by),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
    clients: links
  };
}

const RUN_KINDS: readonly string[] = ["record", "replay"];
const RUN_STATUSES: readonly string[] = ["running", "success", "error", "expired"];

function runFromRow(row: Row): AgentRun {
  const kind = str(row.kind);
  const status = str(row.status);
  return {
    id: str(row.id),
    agentId: str(row.agent_id),
    clientId: strOrNull(row.client_id),
    kind: (RUN_KINDS.includes(kind) ? kind : "record") as AgentRunKind,
    status: (RUN_STATUSES.includes(status) ? status : "error") as AgentRunStatus,
    label: strOrNull(row.label),
    replayJobId: strOrNull(row.replay_job_id),
    replayCaseId: strOrNull(row.replay_case_id),
    replayRecordingId: strOrNull(row.replay_recording_id),
    cassetteId: strOrNull(row.cassette_id),
    exitCode: numOrNull(row.exit_code),
    error: strOrNull(row.error),
    toolCalls: Number(row.tool_calls ?? 0),
    modelCalls: Number(row.model_calls ?? 0),
    costUsd: numOrNull(row.cost_usd),
    truncated: Number(row.truncated) === 1,
    startedAt: str(row.started_at),
    endedAt: strOrNull(row.ended_at),
    lastSeenAt: strOrNull(row.last_seen_at),
    createdBy: strOrNull(row.created_by)
  };
}

function runWithBodiesFromRow(row: Row): AgentRunWithBodies {
  return { ...runFromRow(row), input: parseJsonOrNull(row.input_json), output: parseJsonOrNull(row.output_json) };
}

export function createExternalAgentSqlStore(db: ScimSqlExecutor): ExternalAgentStore {
  const linksOf = async (agentIds: string[]): Promise<Map<string, ExternalAgentClientLink[]>> => {
    const byAgent = new Map<string, ExternalAgentClientLink[]>();
    if (agentIds.length === 0) return byAgent;
    const rows = await db.all(
      `${LINK_SELECT} WHERE l.agent_id IN (${agentIds.map(() => "?").join(", ")}) ORDER BY l.created_at, l.client_id${COLLATE}`,
      agentIds
    );
    for (const row of rows) {
      const link = linkFromRow(row);
      byAgent.set(link.agentId, [...(byAgent.get(link.agentId) ?? []), link]);
    }
    return byAgent;
  };
  const withLinks = async (rows: Row[]): Promise<ExternalAgent[]> => {
    const links = await linksOf(rows.map((row) => str(row.id)));
    return rows.map((row) => agentFromRow(row, links.get(str(row.id)) ?? []));
  };
  const getAgent = async (id: string): Promise<ExternalAgent | null> => {
    const rows = await db.all(`SELECT ${AGENT_COLUMNS} FROM external_agents WHERE id = ?`, [id]);
    return rows[0] ? (await withLinks(rows))[0]! : null;
  };
  const getRun = async (id: string): Promise<AgentRunWithBodies | null> => {
    const rows = await db.all(`SELECT ${RUN_COLUMNS_WITH_BODIES} FROM agent_runs WHERE id = ?`, [id]);
    return rows[0] ? runWithBodiesFromRow(rows[0]) : null;
  };
  const getLink = async (clientId: string): Promise<ExternalAgentClientLink | null> => {
    const rows = await db.all(`${LINK_SELECT} WHERE l.client_id = ?`, [clientId]);
    return rows[0] ? linkFromRow(rows[0]) : null;
  };
  const insertRunStatement = (input: AgentRunWrite & { runKeyHash?: string | null }, conflict: string) => ({
    sql: `INSERT INTO agent_runs (id, agent_id, client_id, kind, status, run_key_hash, label, replay_job_id, replay_case_id, replay_recording_id,
            input_json, started_at, last_seen_at, created_by)
          VALUES (?, ?, ?, ?, 'running', ?, ?, ?, ?, ?, ?, ?, ?, ?)${conflict}`,
    params: [
      input.id,
      input.agentId,
      input.clientId,
      input.kind,
      input.runKeyHash ?? null,
      input.label ?? null,
      input.replayJobId ?? null,
      input.replayCaseId ?? null,
      input.replayRecordingId ?? null,
      jsonOrNull(input.input),
      input.now,
      input.now,
      input.createdBy
    ]
  });

  return {
    async listExternalAgents(filter = {}) {
      const projectIds = filter.projectIds;
      if (projectIds && projectIds.length === 0) return [];
      const where = projectIds ? `WHERE project_id IN (${projectIds.map(() => "?").join(", ")})` : "";
      const rows = await db.all(`SELECT ${AGENT_COLUMNS} FROM external_agents ${where} ORDER BY name${COLLATE}, id${COLLATE}`, projectIds ?? []);
      return await withLinks(rows);
    },

    getExternalAgent: getAgent,

    async createExternalAgent(input) {
      await db.run(`INSERT INTO external_agents (${AGENT_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?)`, [
        input.id,
        input.name,
        input.description,
        input.projectId,
        input.createdBy,
        input.now,
        input.now
      ]);
      return (await getAgent(input.id))!;
    },

    async updateExternalAgent(id, patch, now) {
      const fields: string[] = [];
      const params: unknown[] = [];
      if (patch.name !== undefined) {
        fields.push("name = ?");
        params.push(patch.name);
      }
      if (patch.description !== undefined) {
        fields.push("description = ?");
        params.push(patch.description);
      }
      fields.push("updated_at = ?");
      params.push(now);
      const changed = await db.run(`UPDATE external_agents SET ${fields.join(", ")} WHERE id = ?`, [...params, id]);
      return changed > 0 ? await getAgent(id) : null;
    },

    async deleteExternalAgent(id) {
      const unused = `NOT EXISTS (SELECT 1 FROM replay_recordings WHERE agent_id = ?) AND NOT EXISTS (SELECT 1 FROM eval_datasets WHERE agent_id = ?)
        AND NOT EXISTS (SELECT 1 FROM eval_runs WHERE agent_id = ?)`;
      const unheld = `NOT EXISTS (SELECT 1 FROM agent_runs lar WHERE lar.agent_id = ? AND ${heldRowSql("agent_runs", "lar")})`;
      // The first statement decides: nothing else runs unless the agent existed, had no golden runs, sets or jobs, and
      // no run under a legal hold.
      const counts = await db.batch([
        { sql: `DELETE FROM external_agents WHERE id = ? AND ${unused} AND ${unheld}`, params: [id, id, id, id, id], stopUnlessChanged: true },
        { sql: `DELETE FROM agent_run_tokens WHERE run_id IN (SELECT id FROM agent_runs WHERE agent_id = ?)`, params: [id] },
        { sql: `UPDATE mcp_tool_calls SET agent_run_id = NULL WHERE agent_run_id IN (SELECT id FROM agent_runs WHERE agent_id = ?)`, params: [id] },
        { sql: `DELETE FROM agent_run_cassette_entries WHERE run_id IN (SELECT id FROM agent_runs WHERE agent_id = ?)`, params: [id] },
        { sql: `DELETE FROM agent_run_replay_cursors WHERE run_id IN (SELECT id FROM agent_runs WHERE agent_id = ?)`, params: [id] },
        { sql: `DELETE FROM agent_runs WHERE agent_id = ?`, params: [id] },
        { sql: `DELETE FROM external_agent_clients WHERE agent_id = ?`, params: [id] }
      ]);
      if ((counts[0] ?? 0) > 0) return { status: "deleted", runs: counts[5] ?? 0 };
      const exists = await db.all(`SELECT 1 AS one FROM external_agents WHERE id = ?`, [id]);
      if (exists.length === 0) return { status: "not_found" };
      const count = async (table: string) => Number((await db.all(`SELECT COUNT(*) AS n FROM ${table} WHERE agent_id = ?`, [id]))[0]?.n ?? 0);
      const inUse = { goldenRuns: await count("replay_recordings"), goldenSets: await count("eval_datasets"), replayJobs: await count("eval_runs") };
      if (inUse.goldenRuns + inUse.goldenSets + inUse.replayJobs > 0) return { status: "in_use", ...inUse };
      const holds = await db.all(
        `SELECT DISTINCT lh.id, lh.name, lh.created_at FROM legal_holds lh, agent_runs lht
          WHERE lht.agent_id = ? AND lh.status = 'active' AND ${holdMatchSql("agent_runs", "lht", "lh")} ORDER BY lh.created_at, lh.id`,
        [id]
      );
      return { status: "held", holds: holds.map((row) => ({ id: str(row.id), name: str(row.name) })) };
    },

    async linkExternalAgentClient(input) {
      // One statement checks the agent and inserts, so a link never outlives an agent deleted at the same moment.
      const insert = () =>
        db.run(
          `INSERT INTO external_agent_clients (client_id, agent_id, record_runs, created_by, created_at, updated_at)
           SELECT ?, id, ?, ?, ?, ? FROM external_agents WHERE id = ?`,
          [input.clientId, input.recordRuns ? 1 : 0, input.createdBy, input.now, input.now, input.agentId]
        );
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          if ((await insert()) === 0) return { status: "agent_not_found" };
          break;
        } catch (error) {
          if (!isUniqueViolation(error)) throw error;
        }
        // Already linked. To an agent that no longer exists (left by an older race): the link is free, take it.
        const stale = await db.run(`DELETE FROM external_agent_clients WHERE client_id = ? AND NOT EXISTS (SELECT 1 FROM external_agents a WHERE a.id = external_agent_clients.agent_id)`, [
          input.clientId
        ]);
        if (stale > 0) continue;
        // To this agent: change the setting when given. To another: refused below.
        if (input.recordRuns !== undefined) {
          await db.run(`UPDATE external_agent_clients SET record_runs = ?, updated_at = ? WHERE client_id = ? AND agent_id = ?`, [
            input.recordRuns ? 1 : 0,
            input.now,
            input.clientId,
            input.agentId
          ]);
        }
        break;
      }
      const link = await getLink(input.clientId);
      if (!link) return { status: "agent_not_found" };
      if (link.agentId !== input.agentId) return { status: "taken", agentId: link.agentId };
      return { status: "linked", link };
    },

    async unlinkExternalAgentClient(agentId, clientId) {
      const [unlinked = 0] = await db.batch([
        { sql: `DELETE FROM external_agent_clients WHERE agent_id = ? AND client_id = ?`, params: [agentId, clientId], stopUnlessChanged: true },
        { sql: `DELETE FROM agent_run_tokens WHERE client_id = ?`, params: [clientId] }
      ]);
      return unlinked > 0;
    },

    async findExternalAgentForClient(clientId) {
      const link = await getLink(clientId);
      if (!link) return null;
      const agent = await getAgent(link.agentId);
      return agent ? { agent, recordRuns: link.recordRuns } : null;
    },

    async listExternalAgentClientOwners() {
      const rows = await db.all(
        `SELECT l.client_id, l.agent_id, l.record_runs, a.name AS agent_name, a.project_id FROM external_agent_clients l JOIN external_agents a ON a.id = l.agent_id ORDER BY l.client_id${COLLATE}`
      );
      return rows.map((row) => ({
        clientId: str(row.client_id),
        agentId: str(row.agent_id),
        agentName: str(row.agent_name),
        projectId: str(row.project_id),
        recordRuns: Number(row.record_runs) === 1
      }));
    },

    async createExternalAgentForClient(input) {
      const owner = async () => (await getLink(input.clientId))?.agentId ?? null;
      try {
        // The agent is inserted only while the client has no link (after a stale link is cleared), and the link in the
        // same transaction: a concurrent create for the same client fails on the link's key and rolls back whole.
        const counts = await db.batch([
          {
            sql: `DELETE FROM external_agent_clients WHERE client_id = ? AND NOT EXISTS (SELECT 1 FROM external_agents a WHERE a.id = external_agent_clients.agent_id)`,
            params: [input.clientId]
          },
          {
            sql: `INSERT INTO external_agents (${AGENT_COLUMNS}) SELECT ?, ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM external_agent_clients WHERE client_id = ?)`,
            params: [input.id, input.name, input.description, input.projectId, input.createdBy, input.now, input.now, input.clientId],
            stopUnlessChanged: true
          },
          {
            sql: `INSERT INTO external_agent_clients (client_id, agent_id, record_runs, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
            params: [input.clientId, input.id, input.recordRuns ? 1 : 0, input.createdBy, input.now, input.now]
          }
        ]);
        if ((counts[1] ?? 0) === 0) return { status: "taken", agentId: (await owner()) ?? "" };
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
        return { status: "taken", agentId: (await owner()) ?? "" };
      }
      return { status: "created", agent: (await getAgent(input.id))! };
    },

    async createAgentRun(input, token) {
      await db.batch([
        { sql: `DELETE FROM agent_run_tokens WHERE expires_at <= ?`, params: [input.now] },
        insertRunStatement(input, ""),
        ...(token
          ? [
              {
                sql: `INSERT INTO agent_run_tokens (token_prefix, token_hash, run_id, client_id, project_id, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
                params: [token.prefix, token.hash, input.id, token.clientId, token.projectId, token.expiresAt, input.now]
              }
            ]
          : [])
      ]);
      return (await getRun(input.id))!;
    },

    async getOrCreateAgentRunByKey(input) {
      const insert = insertRunStatement({ ...input, kind: "record" }, " ON CONFLICT DO NOTHING");
      // Twice at most: the running run the insert lost to may end between the insert and the read.
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const inserted = await db.run(insert.sql, insert.params);
        if (inserted > 0) return { run: (await getRun(input.id))!, created: true };
        const rows = await db.all(`SELECT ${RUN_COLUMNS_WITH_BODIES} FROM agent_runs WHERE client_id = ? AND run_key_hash = ? AND status = 'running'`, [
          input.clientId,
          input.runKeyHash
        ]);
        if (rows[0]) return { run: runWithBodiesFromRow(rows[0]), created: false };
      }
      throw new Error("The run key's run ended twice while it was being joined");
    },

    getAgentRun: getRun,

    async listAgentRuns(filter) {
      const where = ["agent_id = ?"];
      const params: unknown[] = [filter.agentId];
      if (filter.kind) {
        where.push("kind = ?");
        params.push(filter.kind);
      }
      if (filter.status) {
        where.push("status = ?");
        params.push(filter.status);
      }
      if (filter.replayJobId) {
        where.push("replay_job_id = ?");
        params.push(filter.replayJobId);
      }
      const limit = Math.max(1, Math.min(500, Math.floor(filter.limit ?? 50)));
      const offset = Math.max(0, Math.floor(filter.offset ?? 0));
      const clause = where.join(" AND ");
      const rows = await db.all(`SELECT ${RUN_COLUMNS} FROM agent_runs WHERE ${clause} ORDER BY started_at DESC, id${COLLATE} DESC LIMIT ${limit} OFFSET ${offset}`, params);
      const [count] = await db.all(`SELECT COUNT(*) AS n FROM agent_runs WHERE ${clause}`, params);
      return { items: rows.map(runFromRow), total: Number(count?.n ?? 0) };
    },

    async endAgentRun(id, input) {
      const [ended = 0] = await db.batch([
        {
          sql: `UPDATE agent_runs SET status = ?, exit_code = ?, output_json = ?, error = ?, ended_at = ?, last_seen_at = ? WHERE id = ? AND status = 'running'`,
          params: [input.status, input.exitCode, jsonOrNull(input.output), input.error, input.now, input.now, id],
          stopUnlessChanged: true
        },
        { sql: `DELETE FROM agent_run_tokens WHERE run_id = ?`, params: [id] }
      ]);
      const run = await getRun(id);
      if (!run) return { status: "not_found" };
      return ended > 0 ? { status: "ended", run } : { status: "not_running", run };
    },

    async findAgentRunToken(prefix) {
      const rows = await db.all(
        `SELECT t.token_hash, t.expires_at AS token_expires_at, t.client_id AS token_client_id, t.project_id AS token_project_id,
                (SELECT COUNT(*) FROM external_agent_clients l WHERE l.client_id = t.client_id AND l.agent_id = r.agent_id) AS linked,
                c.id AS client_row_id, c.revoked_at AS client_revoked_at, c.expires_at AS client_expires_at, c.token_enabled AS client_token_enabled,
                ${RUN_COLUMNS.split(", ").map((column) => `r.${column}`).join(", ")}
           FROM agent_run_tokens t JOIN agent_runs r ON r.id = t.run_id LEFT JOIN mcp_clients c ON c.id = t.client_id
          WHERE t.token_prefix = ?`,
        [prefix]
      );
      const row = rows[0];
      if (!row) return null;
      return {
        tokenHash: str(row.token_hash),
        expiresAt: str(row.token_expires_at),
        clientId: str(row.token_client_id),
        projectId: str(row.token_project_id),
        run: runFromRow(row),
        linked: Number(row.linked) > 0,
        client:
          row.client_row_id === null || row.client_row_id === undefined
            ? null
            : { revokedAt: strOrNull(row.client_revoked_at), expiresAt: strOrNull(row.client_expires_at), tokenEnabled: storedTokenEnabled(row.client_token_enabled) }
      };
    },

    async noteAgentRunCall(id, input) {
      const changed = await db.run(
        `UPDATE agent_runs SET tool_calls = tool_calls + ?, model_calls = model_calls + ?,
                cost_usd = CASE WHEN CAST(? AS DOUBLE PRECISION) IS NULL THEN cost_usd ELSE COALESCE(cost_usd, 0) + CAST(? AS DOUBLE PRECISION) END,
                truncated = CASE WHEN CAST(? AS INTEGER) = 1 THEN 1 ELSE truncated END, last_seen_at = ?
          WHERE id = ? AND status = 'running'`,
        [
          input.toolCalls ?? 0,
          input.modelCalls ?? 0,
          input.costUsd ?? null,
          input.costUsd ?? null,
          input.truncated ? 1 : 0,
          input.now,
          id
        ]
      );
      return changed > 0;
    },

    async setAgentRunCassette(id, input) {
      return (await db.run(`UPDATE agent_runs SET cassette_id = ?, truncated = CASE WHEN CAST(? AS INTEGER) = 1 THEN 1 ELSE truncated END WHERE id = ?`, [input.cassetteId, input.truncated ? 1 : 0, id])) > 0;
    },

    async extendAgentRunTokens(input) {
      return await db.run(
        `UPDATE agent_run_tokens SET expires_at = ?
         WHERE expires_at > ? AND expires_at < ?
           AND run_id IN (SELECT id FROM agent_runs WHERE replay_job_id = ? AND status = 'running')`,
        [input.expiresAt, input.now, input.expiresAt, input.replayJobId]
      );
    },

    async expireAgentRuns(input) {
      const idle = `status = 'running' AND COALESCE(last_seen_at, started_at) < ?
                   AND NOT EXISTS (SELECT 1 FROM agent_run_tokens t WHERE t.run_id = agent_runs.id AND t.expires_at > ?)`;
      const limit = Math.max(1, Math.min(5000, Math.floor(input.limit ?? 500)));
      const candidates = await db.all(`SELECT id FROM agent_runs WHERE ${idle} ORDER BY started_at, id${COLLATE} LIMIT ${limit}`, [input.idleBefore, input.now]);
      const ended: AgentRunWithBodies[] = [];
      for (const candidate of candidates) {
        const id = str(candidate.id);
        // Checked again row by row: another instance's sweep, an end or a call may have come in between.
        const [changed = 0] = await db.batch([
          { sql: `UPDATE agent_runs SET status = 'expired', ended_at = ? WHERE id = ? AND ${idle}`, params: [input.now, id, input.idleBefore, input.now], stopUnlessChanged: true },
          { sql: `DELETE FROM agent_run_tokens WHERE run_id = ?`, params: [id] }
        ]);
        if (changed > 0) {
          const run = await getRun(id);
          if (run) ended.push(run);
        }
      }
      await db.run(`DELETE FROM agent_run_tokens WHERE expires_at <= ?`, [input.now]);
      return ended;
    }
  };
}
