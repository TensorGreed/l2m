/**
 * v86 — CI for any agent: agent runs at the MCP gateway (CONTRACT-s2).
 *
 * The gateway files a `tools/call` under an agent run when the caller names one:
 *   1. a run token `l2m_run_…` as its bearer (the run of the token, `record` or `replay`);
 *   2. else the `L2M-Run-Id` header or `params._meta["l2m/run"]` (a `record` run, created or joined by that key);
 *   3. else a legacy session's `Mcp-Session-Id` (same);
 *   4. else no run.
 * Keys 2 and 3 count only for a client linked to an agent with "record runs" on, and only on toolsets of the agent's
 * project. A client with no agent writes nothing new and answers exactly as before.
 *
 * Record runs: each call goes to the server as usual and is written to the run's cassette (scrubbed like every
 * cassette, within MCP_CASSETTE_MAX_BYTES / MCP_CASSETTE_MAX_CALLS; past them the run is marked truncated and the
 * calls are still served). Replay runs: each call is answered from the golden run's cassette and never reaches a
 * server; the answer (or the miss) is written to the run's own cassette too. Every write is one row or one counter
 * (db/agent-run-cassette-store.ts), so any instance can answer any call of a run, and the run's cassette is assembled
 * into one `mcp_cassettes` row when the run ends or expires (`finalize`).
 */
import crypto from "node:crypto";
import { nanoid } from "nanoid";
import {
  AGENT_REPLAY_MISS_ERROR_PREFIX,
  agentRunCassetteId,
  MCP_CASSETTE_FORMAT,
  MCP_CASSETTE_VERSION,
  MCP_GATEWAY_RUN_UNMATCHED_MAX,
  MCP_RUNTIME_REJECTIONS,
  type AgentRun,
  type McpCassette,
  type McpCassetteEntry,
  type McpCassetteGatewayReplay,
  type McpCassetteServer,
  type McpReplayMode,
  type McpReplayReport,
  type MCPServerConfig,
  type MCPToolResult
} from "@ai-orchestrator/shared";
import {
  McpCassetteMissError,
  McpCassetteRecorder,
  cassetteCallIdentity,
  cassetteMatchKey,
  cassetteServerKey,
  createReplayRegistry,
  recordingAdapter,
  type McpCassetteAnswerEvent,
  type MCPExecutionContext,
  type MCPRegistry,
  type MCPServerAdapter
} from "@ai-orchestrator/mcp-sdk";
import type { Store } from "../db/store.js";
import type { AgentRunCassetteStore } from "../db/agent-run-cassette-store.js";

/** The run a gateway call belongs to, as resolved for that call. */
export interface GatewayRunScope {
  run: AgentRun;
  /** The project of the run's agent: the run's cassette is filed under it. */
  projectId: string;
  /** How the caller named the run. */
  via: "token" | "header" | "session";
}

/** A replay run's call the golden run's cassette could not answer. Answered with the gateway's `replay_miss` error. */
export class GatewayReplayMissError extends Error {
  constructor(readonly reason: string) {
    super(`${AGENT_REPLAY_MISS_ERROR_PREFIX} ${reason}`);
    this.name = "GatewayReplayMissError";
  }
}

/** What one call did to its run's cassette. */
export interface GatewayRunCallOutcome {
  /** The call is not on the run's cassette (past its limits, the run already ended, or the write failed). */
  truncated: boolean;
}

/** The header a caller names its run with (also `params._meta["l2m/run"]`). */
export const AGENT_RUN_HEADER = "l2m-run-id";
export const AGENT_RUN_META_KEY = "l2m/run";
/** Longest run key the gateway takes; a longer one is ignored (no run). */
export const AGENT_RUN_KEY_MAX = 200;
/** How long an instance trusts "no client link records runs" before asking the store again (other instances' links). */
export const AGENT_RUN_LINKS_TTL_MS = 5_000;
/** The cluster message (topic `ctl`) a link change is announced with: every instance drops its cached answer. */
export const AGENT_LINKS_CHANGED_MESSAGE = "agent_links_changed";

/** The cassette row the gateway assembles for a run: one per run. */
export { agentRunCassetteId };

/**
 * sha256 hex of a run key, as `agent_runs.run_key_hash` stores it: the header (or `_meta`) key as it is (s1's
 * contract), a legacy session's id behind a NUL-delimited prefix. A header key cannot contain NUL (it is refused by
 * normalizeAgentRunKey), so the two never collide.
 */
export function agentRunKeyHash(key: string, via: "header" | "session"): string {
  return crypto.createHash("sha256").update(via === "session" ? `\u0000session\u0000${key}` : key).digest("hex");
}

/** A run key from a header or `_meta` value: a non-empty string of printable characters, at most AGENT_RUN_KEY_MAX. */
export function normalizeAgentRunKey(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const key = value.trim();
  if (!key || key.length > AGENT_RUN_KEY_MAX || /[\u0000-\u001f\u007f]/.test(key)) return null;
  return key;
}

/** The server identity a workflow tool's calls are filed under in a cassette (`registry:workflow:<id>`). */
export function workflowToolCassetteConfig(workflowId: string, workflowName: string, adapterId: string): MCPServerConfig {
  return { serverId: adapterId, registryServerId: `workflow:${workflowId}`, label: workflowName, connection: {} };
}

type ReadStore = Pick<
  Store,
  "getAgentRun" | "getEvalRun" | "getMcpCassette" | "readAgentRunCassetteState" | "listAgentRunCassetteEntries" | "listAgentRunReplayCursors"
>;

/** A run's replay misses so far (0 for none, or for a record run). s3 scores a replay run with any miss inconclusive. */
export async function readAgentRunReplayMisses(store: Pick<Store, "readAgentRunCassetteState">, runId: string): Promise<number> {
  return (await store.readAgentRunCassetteState(runId))?.replayMisses ?? 0;
}

/** A replay run's report in the shape workflow replays use (`McpReplayReport`), or null for a run that is not a replay. */
export async function readAgentRunReplayReport(store: ReadStore, runId: string): Promise<McpReplayReport | null> {
  const run = await store.getAgentRun(runId);
  if (!run || run.kind !== "replay") return null;
  const cassette = await assembleAgentRunCassette(store, run);
  const replay = cassette?.gatewayRun?.replay ?? (await replayLedger(store, run, []));
  return { cassetteId: agentRunCassetteId(run.id), mode: replay.mode, matched: replay.matched, reused: replay.reused, live: 0, unmatched: replay.unmatched };
}

/**
 * A run's cassette as it stands: the assembled row once the run ended (and its cassette was finalized), else built
 * from the calls held so far. Null for a run with nothing on it.
 */
export async function assembleAgentRunCassette(store: ReadStore, run: AgentRun): Promise<McpCassette | null> {
  const state = await store.readAgentRunCassetteState(run.id);
  if (!state) return null;
  if (state.finalized) {
    const stored = await store.getMcpCassette(agentRunCassetteId(run.id));
    if (stored) return stored.cassette;
  }
  const rows = await store.listAgentRunCassetteEntries(run.id);
  if (rows.length === 0 && state.replayAnswered === 0 && !state.truncated) return null;
  const servers: McpCassetteServer[] = [];
  const entries: McpCassetteEntry[] = [];
  const unmatched: McpReplayReport["unmatched"] = [];
  let bytes = 0;
  for (const row of rows) {
    let entry: McpCassetteEntry;
    try {
      entry = { ...(JSON.parse(row.entryJson) as Omit<McpCassetteEntry, "seq">), seq: row.seq } as McpCassetteEntry;
    } catch {
      continue;
    }
    entries.push(entry);
    bytes += Buffer.byteLength(JSON.stringify(entry), "utf8");
    if (!servers.some((known) => known.key === entry.server)) {
      try {
        servers.push(JSON.parse(row.serverJson) as McpCassetteServer);
      } catch {
        servers.push({ key: entry.server, adapterId: "unknown" });
      }
    }
    if (row.missReason !== null && unmatched.length < MCP_GATEWAY_RUN_UNMATCHED_MAX) {
      unmatched.push({ server: entry.server, method: entry.method, ...(entry.name !== undefined ? { name: entry.name } : {}), reason: row.missReason });
    }
  }
  return {
    format: MCP_CASSETTE_FORMAT,
    version: MCP_CASSETTE_VERSION,
    recordedAt: run.startedAt,
    servers,
    entries,
    truncated: state.truncated,
    bytes,
    llm: "not_recorded",
    gatewayRun: { runId: run.id, kind: run.kind, ...(run.kind === "replay" ? { replay: await replayLedger(store, run, unmatched) } : {}) }
  };
}

/** A replay run's shared state, from its counters and cursors. */
async function replayLedger(store: ReadStore, run: AgentRun, unmatched: McpReplayReport["unmatched"]): Promise<McpCassetteGatewayReplay> {
  const state = await store.readAgentRunCassetteState(run.id);
  const matching = await replayMatching(store, run);
  const source = goldenSourceIds(run);
  return {
    recordingId: source.recordingId,
    cassetteId: source.cassetteId,
    mode: matching.mode,
    ...(matching.serverModes ? { serverModes: matching.serverModes } : {}),
    consumed: await store.listAgentRunReplayCursors(run.id),
    matched: state?.replayMatched ?? 0,
    reused: state?.replayReused ?? 0,
    misses: state?.replayMisses ?? 0,
    unmatched
  };
}

/** Where a replay run's golden cassette comes from: the golden run (preferred), else a cassette named on the run. */
function goldenSourceIds(run: AgentRun): { recordingId: string | null; cassetteId: string | null } {
  if (run.replayRecordingId) return { recordingId: run.replayRecordingId, cassetteId: null };
  if (run.cassetteId && run.cassetteId !== agentRunCassetteId(run.id)) return { recordingId: null, cassetteId: run.cassetteId };
  return { recordingId: null, cassetteId: null };
}

function replayModeOf(value: unknown): McpReplayMode | null {
  return value === "strict" || value === "lenient" ? value : null;
}

/**
 * The replay job's matching: `options.mcpMode` (strict by default) and per server `candidate.mcpServers`, as for
 * workflow replay jobs. A replay never goes live, so `live_read_only` counts as strict here.
 */
async function replayMatching(store: Pick<Store, "getEvalRun">, run: AgentRun): Promise<{ mode: McpReplayMode; serverModes?: Record<string, McpReplayMode> }> {
  if (!run.replayJobId) return { mode: "strict" };
  const job = await store.getEvalRun(run.replayJobId);
  const mode = replayModeOf(job?.options?.mcpMode) ?? "strict";
  const servers = job?.candidate?.mcpServers;
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) return { mode };
  const serverModes: Record<string, McpReplayMode> = {};
  for (const [serverId, value] of Object.entries(servers as Record<string, unknown>)) serverModes[serverId] = replayModeOf(value) ?? "strict";
  return Object.keys(serverModes).length > 0 ? { mode, serverModes } : { mode };
}

interface GoldenSource {
  cassette: McpCassette;
  /** Recorded answers per match key. */
  counts: Map<string, number>;
  mode: McpReplayMode;
  serverModes?: Record<string, McpReplayMode>;
}

type RecordingStore = Pick<
  Store,
  | "findExternalAgentForClient"
  | "getOrCreateAgentRunByKey"
  | "getExternalAgent"
  | "getAgentRun"
  | "noteAgentRunCall"
  | "getReplayRecording"
  | "getMcpCassette"
  | "getEvalRun"
> &
  AgentRunCassetteStore;

export interface AgentRunRecordingOptions {
  store: RecordingStore;
  /** The deployment's MCP registry: adapter definitions for replay registries (never called from a replay). */
  definitions: MCPRegistry;
  redact: (value: string) => string;
  maxBytes: number;
  maxCalls: number;
  log: { warn: (fields: Record<string, unknown>, message: string) => void };
}

/** Golden cassettes kept in memory, least recently used first out (they never change for a run). */
const GOLDEN_CACHE_MAX = 32;
const GOLDEN_CACHE_MAX_BYTES = 64 * 1024 * 1024;
/** How long after a run ended the repair sweep finalizes a cassette nobody finalized. */
const FINALIZE_GRACE_MS = 60_000;
/** How often an instance's repair pass prunes held rows of deleted or finalized runs. */
const ORPHAN_PRUNE_INTERVAL_MS = 60 * 60_000;

const runtimeRejections = new Set<string>(MCP_RUNTIME_REJECTIONS);

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function stubAdapter(serverId: string, invokeTool: MCPServerAdapter["invokeTool"]): MCPServerAdapter {
  return { definition: { id: serverId, label: serverId, description: "", configSchema: {}, authSchema: {} }, discoverTools: async () => [], invokeTool };
}

export class AgentRunRecording {
  private readonly golden = new Map<string, Promise<GoldenSource | null>>();
  private readonly goldenBytes = new Map<string, number>();
  private links: { value: boolean; at: number } | null = null;
  /** Bumped by invalidateLinks: a store read that started before a bump does not cache its (possibly stale) answer. */
  private linksGeneration = 0;
  private lastPrune = 0;

  constructor(private readonly options: AgentRunRecordingOptions) {}

  /** A client link changed on this instance: ask the store again on the next call (other instances: within the TTL). */
  invalidateLinks(): void {
    this.links = null;
    this.linksGeneration += 1;
  }

  /**
   * The record run of a run key (header, `_meta` or legacy session) when the client's agent records runs and the
   * toolset is in the agent's project; null otherwise (nothing written). While no client link records runs, no
   * lookup is made at all (cached for AGENT_RUN_LINKS_TTL_MS).
   */
  async runForKey(input: { clientId: string; key: string; via: "header" | "session"; toolsetProjectId: string; now: Date }): Promise<GatewayRunScope | null> {
    if (!(await this.anyRecordingLink(input.now.getTime()))) return null;
    const found = await this.options.store.findExternalAgentForClient(input.clientId);
    if (!found || !found.recordRuns || found.agent.projectId !== input.toolsetProjectId) return null;
    const { run } = await this.options.store.getOrCreateAgentRunByKey({
      id: `arun_${nanoid(16)}`,
      agentId: found.agent.id,
      clientId: input.clientId,
      runKeyHash: agentRunKeyHash(input.key, input.via),
      createdBy: null,
      now: input.now.toISOString()
    });
    // The client was linked to another agent while this key's run was running: the run stays its own agent's.
    const projectId = run.agentId === found.agent.id ? found.agent.projectId : ((await this.options.store.getExternalAgent(run.agentId))?.projectId ?? null);
    if (projectId !== input.toolsetProjectId) return null;
    return { run, projectId, via: input.via };
  }

  /** A call of the run starts: its idle clock restarts, so a long call does not let the run expire under it. */
  async begin(scope: GatewayRunScope): Promise<void> {
    try {
      await this.options.store.noteAgentRunCall(scope.run.id, { now: new Date().toISOString(), toolCalls: 0 });
    } catch (error) {
      this.options.log.warn({ err: this.options.redact(errorMessage(error)), agentRunId: scope.run.id }, "Could not note the start of a call of an agent run");
    }
  }

  /**
   * An adapter to call one server tool through, for a call of `scope`'s run: a record run calls `adapter` and writes
   * the call to the run's cassette; a replay run answers from the golden run's cassette and never calls `adapter`. A
   * replay miss rejects with GatewayReplayMissError. `outcome` is filled in once the call settles.
   */
  forCall(scope: GatewayRunScope, adapter: MCPServerAdapter, outcome: GatewayRunCallOutcome): MCPServerAdapter {
    const invokeTool =
      scope.run.kind === "replay"
        ? (toolName: string, args: Record<string, unknown>, config: MCPServerConfig, context: MCPExecutionContext) =>
            this.replayCall<MCPToolResult>(scope, { toolName, args, config, context }, outcome)
        : (toolName: string, args: Record<string, unknown>, config: MCPServerConfig, context: MCPExecutionContext) =>
            this.recordCall(scope, { toolName, args, config, context, call: (ctx) => adapter.invokeTool(toolName, args, config, ctx) }, outcome);
    return { definition: adapter.definition, discoverTools: (config, context) => adapter.discoverTools(config, context), invokeTool };
  }

  /**
   * A workflow tool's call under a run (D10): a record run runs it (`run`) and writes its MCP result to the cassette
   * like any tool's; a replay run answers it from the golden run's cassette and never runs the workflow.
   */
  async workflowCall<T>(
    scope: GatewayRunScope,
    input: { config: MCPServerConfig; toolName: string; args: Record<string, unknown>; context: MCPExecutionContext; run: () => Promise<T> },
    outcome: GatewayRunCallOutcome
  ): Promise<T> {
    if (scope.run.kind === "replay") {
      const answered = await this.replayCall<MCPToolResult>(scope, { toolName: input.toolName, args: input.args, config: input.config, context: input.context }, outcome);
      return answered.output as T;
    }
    const recorded = await this.recordCall(
      scope,
      {
        toolName: input.toolName,
        args: input.args,
        config: input.config,
        context: input.context,
        call: async () => {
          const result = await input.run();
          const failed = Boolean((result as { isError?: unknown } | null)?.isError);
          return { ok: !failed, output: result } satisfies MCPToolResult;
        }
      },
      outcome
    );
    return recorded.output as T;
  }

  /**
   * A replay run's call the gateway cannot answer from the cassette and must not run live (a built-in tool, or a server
   * that is gone or blocked): counted as a miss and written to the run's cassette. Returns the error to answer with.
   */
  async replayMiss(
    scope: GatewayRunScope,
    input: { toolName: string; args: Record<string, unknown>; config: MCPServerConfig; context: MCPExecutionContext; reason: string },
    outcome: GatewayRunCallOutcome
  ): Promise<GatewayReplayMissError> {
    // The miss is counted with its entry, in one transaction (writeMiss).
    outcome.truncated = !(await this.writeMiss(scope, input, input.reason, Date.now()));
    return new GatewayReplayMissError(input.reason);
  }

  /**
   * Assembles the run's cassette into its `mcp_cassettes` row (`mcpcas_run_<runId>`) and points the run at it, once the
   * run ended or expired. Safe to call again. Never throws.
   */
  async finalize(run: AgentRun): Promise<void> {
    const { store } = this.options;
    try {
      // Closing waits for any write of the run in flight; a call that comes later marks the run truncated.
      if (!(await store.closeAgentRunCassette(run.id))) return;
      const id = agentRunCassetteId(run.id);
      const cassette = (await store.agentRunCassetteExists(id)) ? null : await assembleAgentRunCassette(store, run);
      if (cassette) {
        const projectId = (await store.getExternalAgent(run.agentId))?.projectId ?? null;
        // Marks the run assembled in the same transaction; false when another finalize stored it first.
        if (await store.finalizeAgentRunCassette({ runId: run.id, cassetteId: id, projectId, cassette, now: new Date().toISOString() })) return;
      }
      // Already assembled, or nothing to assemble: the repair sweep can leave the run alone. Any failure above leaves
      // it unassembled, so the sweep tries again.
      await store.markAgentRunCassetteAssembled(run.id);
    } catch (error) {
      this.options.log.warn({ err: this.options.redact(errorMessage(error)), agentRunId: run.id }, "Could not finalize the cassette of an agent run");
    } finally {
      this.dropGolden(run.id);
    }
  }

  /**
   * The sweeper's repair pass: assembles the cassettes of runs that ended over a minute ago and were never assembled
   * (the instance that ended them stopped first, or a finalize failed at any step; idx_agent_runs_unassembled), and,
   * once an hour per instance, deletes held rows of deleted or finalized runs (a full pass over the held rows).
   */
  async repair(now: Date): Promise<void> {
    const { store } = this.options;
    const ids = await store.listUnfinalizedAgentRuns({ endedBefore: new Date(now.getTime() - FINALIZE_GRACE_MS).toISOString(), limit: 100 });
    for (const id of ids) {
      const run = await store.getAgentRun(id);
      if (run) await this.finalize(run);
    }
    if (now.getTime() - this.lastPrune >= ORPHAN_PRUNE_INTERVAL_MS) {
      this.lastPrune = now.getTime();
      await store.pruneOrphanAgentRunCassetteRows();
    }
  }

  // ---------------------------------------------------------------------------

  private async anyRecordingLink(now: number): Promise<boolean> {
    if (this.links && now - this.links.at < AGENT_RUN_LINKS_TTL_MS) return this.links.value;
    const generation = this.linksGeneration;
    const value = await this.options.store.anyRecordingAgentLink();
    if (generation === this.linksGeneration) this.links = { value, at: now };
    return value;
  }

  private async recordCall(
    scope: GatewayRunScope,
    input: { toolName: string; args: Record<string, unknown>; config: MCPServerConfig; context: MCPExecutionContext; call: (context: MCPExecutionContext) => Promise<MCPToolResult> },
    outcome: GatewayRunCallOutcome
  ): Promise<MCPToolResult> {
    // One recorder per call, with the scrubbing and capture of every cassette; its entry then joins the run's cassette.
    const recorder = new McpCassetteRecorder({ redact: this.options.redact, maxBytes: this.options.maxBytes, maxEntries: 1 });
    const startedAt = Date.now();
    const single = stubAdapter(input.config.serverId, (_name, _args, _config, context) => input.call(context));
    const settle = async () => {
      const recorded = recorder.toCassette();
      const entry = recorded.entries[0];
      if (!entry) {
        // Bigger than the whole budget on its own: the run's cassette is cut here.
        if (recorded.truncated) {
          outcome.truncated = true;
          await this.markTruncated(scope);
        }
        return;
      }
      // A call the runtime guard refused never reached the server: nothing to replay.
      const result = entry.result as Partial<MCPToolResult> | undefined;
      if (result && result.ok === false && typeof result.errorKind === "string" && runtimeRejections.has(result.errorKind)) return;
      outcome.truncated = !(await this.write(scope, entry, recorded.servers, null, startedAt));
    };
    let result: MCPToolResult;
    try {
      result = await recordingAdapter(single, recorder).invokeTool(input.toolName, input.args, input.config, input.context);
    } catch (error) {
      await settle();
      throw error;
    }
    await settle();
    return result;
  }

  /** Writes one entry to the run's cassette. False when it is not on it (the run is then marked truncated). Never throws. */
  private async write(scope: GatewayRunScope, entry: McpCassetteEntry, servers: McpCassetteServer[], missReason: string | null, startedAt: number): Promise<boolean> {
    const { store, maxCalls, maxBytes } = this.options;
    const { seq: _seq, ...body } = { ...entry, at: Math.max(0, startedAt - Date.parse(scope.run.startedAt)) };
    const server = servers.find((known) => known.key === entry.server) ?? { key: entry.server, adapterId: "unknown" };
    try {
      const outcome = await store.appendAgentRunCassetteEntry({
        runId: scope.run.id,
        entryJson: JSON.stringify(body),
        serverJson: JSON.stringify(server),
        // Counted with the largest seq the run can reach, so the assembled cassette never exceeds the limit.
        bytes: Buffer.byteLength(JSON.stringify({ ...body, seq: maxCalls }), "utf8"),
        missReason,
        maxCalls,
        maxBytes
      });
      if (outcome === "added") return true;
      if (outcome === "finalized") await this.markTruncated(scope, true);
      return false;
    } catch (error) {
      this.options.log.warn({ err: this.options.redact(errorMessage(error)), agentRunId: scope.run.id }, "Could not write a call to the cassette of an agent run");
      // The transaction that would have counted a miss rolled back: count it on its own.
      if (missReason !== null) await this.countReplay(scope, "miss");
      await this.markTruncated(scope);
      return false;
    }
  }

  private async markTruncated(scope: GatewayRunScope, assembled = false): Promise<void> {
    try {
      await this.options.store.markAgentRunCassetteTruncated(scope.run.id, assembled ? agentRunCassetteId(scope.run.id) : undefined);
    } catch (error) {
      this.options.log.warn({ err: this.options.redact(errorMessage(error)), agentRunId: scope.run.id }, "Could not mark the cassette of an agent run truncated");
    }
  }

  private async countReplay(scope: GatewayRunScope, outcome: "matched" | "reused" | "miss"): Promise<void> {
    try {
      await this.options.store.countAgentRunReplayAnswer(scope.run.id, outcome);
    } catch (error) {
      this.options.log.warn({ err: this.options.redact(errorMessage(error)), agentRunId: scope.run.id }, "Could not count an answer of a replay run");
    }
  }

  /** Writes a miss (scrubbed like any entry) to the run's cassette and counts it. */
  private async writeMiss(
    scope: GatewayRunScope,
    input: { toolName: string; args: Record<string, unknown>; config: MCPServerConfig; context: MCPExecutionContext },
    reason: string,
    startedAt: number
  ): Promise<boolean> {
    const recorder = new McpCassetteRecorder({ redact: this.options.redact, maxEntries: 1 });
    const missing = stubAdapter(input.config.serverId, async () => {
      throw new GatewayReplayMissError(reason);
    });
    await recordingAdapter(missing, recorder)
      .invokeTool(input.toolName, input.args, input.config, input.context)
      .catch(() => undefined);
    const recorded = recorder.toCassette();
    const entry = recorded.entries[0];
    if (!entry) {
      await this.countReplay(scope, "miss");
      await this.markTruncated(scope);
      return false;
    }
    // Counted in the same transaction as the entry (or with the truncated mark, when it is not written).
    return await this.write(scope, entry, recorded.servers, reason, startedAt);
  }

  private async replayCall<T>(
    scope: GatewayRunScope,
    input: { toolName: string; args: Record<string, unknown>; config: MCPServerConfig; context: MCPExecutionContext },
    outcome: GatewayRunCallOutcome
  ): Promise<T> {
    const { store, maxCalls, redact } = this.options;
    const startedAt = Date.now();
    let missReason: string | null = null;
    let answer: { result: T } | { error: unknown } | undefined;
    let event: McpCassetteAnswerEvent | undefined;
    const recorder = new McpCassetteRecorder({ redact, maxBytes: Number.MAX_SAFE_INTEGER, maxEntries: 1 });
    try {
      const golden = await this.goldenFor(scope.run);
      if (!golden) {
        missReason = "this replay run has no recorded run to answer from.";
      } else if (!(await store.takeAgentRunReplayAnswer(scope.run.id, maxCalls))) {
        missReason = `the replay run already took its ${maxCalls} answers, or it ended.`;
      } else {
        // The answer of this call's turn: its cursor is taken in the store, so concurrent calls on any instance each
        // get the next recorded answer. Only calls the golden cassette has take a cursor.
        const { key } = await cassetteCallIdentity({ method: "tools/call", config: input.config, context: input.context, name: input.toolName, args: input.args, redact });
        let consumed = 0;
        if ((golden.counts.get(key) ?? 0) > 0) {
          const taken = await store.takeAgentRunReplayCursor(scope.run.id, key);
          if (taken === null) missReason = "the replay run already ended.";
          else consumed = taken - 1;
        }
        if (missReason === null) {
          const { registry } = createReplayRegistry(golden.cassette, {
            mode: golden.mode,
            ...(golden.serverModes ? { serverModes: golden.serverModes } : {}),
            ...(consumed > 0 ? { consumed: { [key]: consumed } } : {}),
            onAnswer: (answered) => {
              event = answered;
            },
            redact,
            definitions: this.options.definitions
          });
          const replayAdapter = registry.tryGet(input.config.serverId);
          if (!replayAdapter) {
            missReason = `the cassette has no calls to server ${cassetteServerKey(input.config)}.`;
          } else {
            try {
              const result = await recordingAdapter(replayAdapter, recorder).invokeTool(input.toolName, input.args, input.config, input.context);
              answer = { result: result as T };
            } catch (error) {
              if (error instanceof McpCassetteMissError) missReason = event?.outcome === "miss" && event.reason ? event.reason : error.message;
              else answer = { error };
            }
          }
        }
      }
    } catch (error) {
      // The run's replay state could not be read or taken: never a live call, never an uncounted answer.
      this.options.log.warn({ err: redact(errorMessage(error)), agentRunId: scope.run.id }, "Could not answer a call of a replay run");
      missReason = "the replay run's state could not be read.";
    }

    if (missReason !== null) {
      outcome.truncated = !(await this.writeMiss(scope, input, missReason, startedAt));
      throw new GatewayReplayMissError(missReason);
    }
    await this.countReplay(scope, event?.outcome === "reused" ? "reused" : "matched");
    const recorded = recorder.toCassette();
    const entry = recorded.entries[0];
    outcome.truncated = entry ? !(await this.write(scope, entry, recorded.servers, null, startedAt)) : true;
    if (!entry) await this.markTruncated(scope);
    if (answer && "error" in answer) throw answer.error;
    return (answer as { result: T }).result;
  }

  /** The cassette a replay run is answered from, with the job's matching modes; an LRU cache (it never changes for a run). */
  private goldenFor(run: AgentRun): Promise<GoldenSource | null> {
    const cached = this.golden.get(run.id);
    if (cached) {
      this.golden.delete(run.id);
      this.golden.set(run.id, cached);
      return cached;
    }
    const loading: Promise<GoldenSource | null> = this.loadGolden(run).then(
      (golden) => {
        // promise-ok: identity check: the cache still holds this load (not one that replaced it after an eviction)
        if (this.golden.get(run.id) === loading) {
          this.goldenBytes.set(run.id, golden?.cassette.bytes ?? 0);
          this.evictGolden();
        }
        return golden;
      },
      (error: unknown) => {
        // promise-ok: identity check, as above
        if (this.golden.get(run.id) === loading) this.dropGolden(run.id);
        throw error;
      }
    );
    this.golden.set(run.id, loading);
    this.evictGolden();
    return loading;
  }

  private evictGolden(): void {
    let total = 0;
    for (const bytes of this.goldenBytes.values()) total += bytes;
    while (this.golden.size > 1 && (this.golden.size > GOLDEN_CACHE_MAX || total > GOLDEN_CACHE_MAX_BYTES)) {
      const oldest = this.golden.keys().next().value;
      if (oldest === undefined) break;
      total -= this.goldenBytes.get(oldest) ?? 0;
      this.dropGolden(oldest);
    }
  }

  private dropGolden(runId: string): void {
    this.golden.delete(runId);
    this.goldenBytes.delete(runId);
  }

  private async loadGolden(run: AgentRun): Promise<GoldenSource | null> {
    const source = goldenSourceIds(run);
    let cassette: McpCassette | null = null;
    if (source.recordingId) cassette = (await this.options.store.getReplayRecording(source.recordingId))?.mcpCassette ?? null;
    else if (source.cassetteId) cassette = (await this.options.store.getMcpCassette(source.cassetteId))?.cassette ?? null;
    if (!cassette) return null;
    const counts = new Map<string, number>();
    for (const entry of cassette.entries) {
      const key = cassetteMatchKey(entry.server, entry.method, entry.name, entry.argsHash);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return { cassette, counts, ...(await replayMatching(this.options.store, run)) };
  }
}
