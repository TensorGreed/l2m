/**
 * v86 — CI for any agent: agent runs at the MCP gateway (CONTRACT-s2).
 *
 * The gateway files a `tools/call` under an agent run when the caller names one:
 *   1. a run token `l2m_run_…` as its bearer (the run of the token, `record` or `replay`);
 *   2. else the `L2M-Run-Id` header or `params._meta["l2m/run"]` (a `record` run, created or joined by that key);
 *   3. else a legacy session's `Mcp-Session-Id` (same);
 *   4. else no run.
 * Keys 2 and 3 count only for a client linked to an agent with "record runs" on. A client with no agent writes
 * nothing new and answers exactly as before.
 *
 * Record runs: each call goes to the server as usual and is written to the run's cassette (scrubbed like every
 * cassette, within MCP_CASSETTE_MAX_BYTES / MCP_CASSETTE_MAX_CALLS; past them the cassette is marked truncated and the
 * calls are still served). Replay runs: each call is answered from the golden run's cassette and never reaches a
 * server; the answer is written to the run's own cassette too, with the replay's shared state (answers taken per call,
 * misses). The cassette is written call by call with compare-and-set, so whichever instance answers a call adds to
 * the same cassette (see db/agent-run-cassette-store.ts).
 */
import crypto from "node:crypto";
import { nanoid } from "nanoid";
import {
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
  cassetteServerKey,
  createReplayRegistry,
  recordingAdapter,
  type McpCassetteAnswerEvent,
  type MCPExecutionContext,
  type MCPRegistry,
  type MCPServerAdapter
} from "@ai-orchestrator/mcp-sdk";
import type { Store } from "../db/store.js";

/** The run a gateway call belongs to, as resolved for that call. */
export interface GatewayRunScope {
  run: AgentRun;
  /** The agent's project: the run's cassette is filed under it. */
  projectId: string;
  /** How the caller named the run. */
  via: "token" | "header" | "session";
}

/** A replay run's call the golden run's cassette could not answer. Answered with the gateway's `replay_miss` error. */
export class GatewayReplayMissError extends Error {
  constructor(readonly reason: string) {
    super(`Replay miss: ${reason}`);
    this.name = "GatewayReplayMissError";
  }
}

/** What one call did to its run's cassette. */
export interface GatewayRunCallOutcome {
  /** The cassette was already full, or this call filled it: the call is not on it. */
  truncated: boolean;
}

/** The header a caller names its run with (also `params._meta["l2m/run"]`). */
export const AGENT_RUN_HEADER = "l2m-run-id";
export const AGENT_RUN_META_KEY = "l2m/run";
/** Longest run key the gateway takes; a longer one is ignored (no run). */
export const AGENT_RUN_KEY_MAX = 200;

/** The cassette row the gateway keeps for a run: one per run, so every instance writes the same one. */
export function agentRunCassetteId(runId: string): string {
  return `mcpcas_run_${runId}`;
}

/** sha256 hex of a run key, as `agent_runs.run_key_hash` stores it. A legacy session's id is namespaced. */
export function agentRunKeyHash(key: string, via: "header" | "session"): string {
  return crypto.createHash("sha256").update(via === "session" ? `mcp-session:${key}` : key).digest("hex");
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

/** A run's replay misses, from its cassette (0 when it has none). s3 scores a replay run with any miss inconclusive. */
export async function readAgentRunReplayMisses(store: Pick<Store, "readAgentRunCassette">, runId: string): Promise<number> {
  const snapshot = await store.readAgentRunCassette(agentRunCassetteId(runId));
  return snapshot?.cassette.gatewayRun?.replay?.misses ?? 0;
}

/** A replay run's report in the shape workflow replays use (`McpReplayReport`), or null for a run with no replay state. */
export async function readAgentRunReplayReport(store: Pick<Store, "readAgentRunCassette">, runId: string): Promise<McpReplayReport | null> {
  const snapshot = await store.readAgentRunCassette(agentRunCassetteId(runId));
  const replay = snapshot?.cassette.gatewayRun?.replay;
  if (!snapshot || !replay) return null;
  return { cassetteId: snapshot.id, mode: replay.mode, matched: replay.matched, reused: replay.reused, live: 0, unmatched: replay.unmatched };
}

interface GoldenSource {
  cassette: McpCassette;
  recordingId: string | null;
  cassetteId: string | null;
  mode: McpReplayMode;
  serverModes?: Record<string, McpReplayMode>;
}

type RecordingStore = Pick<
  Store,
  | "findExternalAgentForClient"
  | "getOrCreateAgentRunByKey"
  | "readAgentRunCassette"
  | "writeAgentRunCassette"
  | "setAgentRunCassette"
  | "getReplayRecording"
  | "getMcpCassette"
  | "getEvalRun"
>;

export interface AgentRunRecordingOptions {
  store: RecordingStore;
  /** The deployment's MCP registry: adapter definitions for replay registries (never called from a replay). */
  definitions: MCPRegistry;
  redact: (value: string) => string;
  maxBytes: number;
  maxCalls: number;
  log: { warn: (fields: Record<string, unknown>, message: string) => void };
}

/** Attempts at a compare-and-set write before a call gives up on its cassette entry. */
const CAS_ATTEMPTS = 20;
/** Golden cassettes kept in memory (they never change for a run). */
const GOLDEN_CACHE_MAX = 32;

const runtimeRejections = new Set<string>(MCP_RUNTIME_REJECTIONS);

function emptyCassette(run: AgentRun): McpCassette {
  return {
    format: MCP_CASSETTE_FORMAT,
    version: MCP_CASSETTE_VERSION,
    recordedAt: run.startedAt,
    servers: [],
    entries: [],
    truncated: false,
    bytes: 0,
    llm: "not_recorded",
    gatewayRun: { runId: run.id, kind: run.kind }
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function replayModeOf(value: unknown): McpReplayMode | null {
  return value === "strict" || value === "lenient" ? value : null;
}

export class AgentRunRecording {
  private readonly golden = new Map<string, Promise<GoldenSource | null>>();

  constructor(private readonly options: AgentRunRecordingOptions) {}

  /**
   * The record run of a run key (header, `_meta` or legacy session) when the client's agent records runs; null
   * otherwise (nothing written).
   */
  async runForKey(input: { clientId: string; key: string; via: "header" | "session"; now: Date }): Promise<GatewayRunScope | null> {
    const found = await this.options.store.findExternalAgentForClient(input.clientId);
    if (!found || !found.recordRuns) return null;
    const { run } = await this.options.store.getOrCreateAgentRunByKey({
      id: `arun_${nanoid(16)}`,
      agentId: found.agent.id,
      clientId: input.clientId,
      runKeyHash: agentRunKeyHash(input.key, input.via),
      createdBy: null,
      now: input.now.toISOString()
    });
    return { run, projectId: found.agent.projectId, via: input.via };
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

  /** Points the run row at its cassette (when the run has one) once the run ended or expired. Never throws. */
  async finalize(run: AgentRun): Promise<void> {
    try {
      const snapshot = await this.options.store.readAgentRunCassette(agentRunCassetteId(run.id));
      if (!snapshot) return;
      // A replay run whose cassette_id names the cassette it is answered from keeps it.
      if (run.cassetteId && run.cassetteId !== snapshot.id) return;
      await this.options.store.setAgentRunCassette(run.id, { cassetteId: snapshot.id, truncated: snapshot.cassette.truncated });
    } catch (error) {
      this.options.log.warn({ err: this.options.redact(errorMessage(error)), agentRunId: run.id }, "Could not finalize the cassette of an agent run");
    }
  }

  // ---------------------------------------------------------------------------

  private async recordCall(
    scope: GatewayRunScope,
    input: { toolName: string; args: Record<string, unknown>; config: MCPServerConfig; context: MCPExecutionContext; call: (context: MCPExecutionContext) => Promise<MCPToolResult> },
    outcome: GatewayRunCallOutcome
  ): Promise<MCPToolResult> {
    // One recorder per call, with the scrubbing and capture of every cassette; its entry then joins the run's cassette.
    const recorder = new McpCassetteRecorder({ redact: this.options.redact, maxBytes: this.options.maxBytes, maxEntries: 1 });
    const startedAt = Date.now();
    const single: MCPServerAdapter = {
      definition: { id: input.config.serverId, label: input.config.serverId, description: "", configSchema: {}, authSchema: {} },
      discoverTools: async () => [],
      invokeTool: (_name, _args, _config, context) => input.call(context)
    };
    const settle = async () => {
      const recorded = recorder.toCassette();
      const entry = recorded.entries[0];
      if (!entry) {
        // Bigger than the whole budget on its own: the run's cassette is cut here.
        if (recorded.truncated) outcome.truncated = (await this.addEntry(scope, null, recorded.servers)) || outcome.truncated;
        return;
      }
      // A call the runtime guard refused never reached the server: nothing to replay.
      const result = entry.result as Partial<MCPToolResult> | undefined;
      if (result && result.ok === false && typeof result.errorKind === "string" && runtimeRejections.has(result.errorKind)) return;
      entry.at = Math.max(0, startedAt - Date.parse(scope.run.startedAt));
      outcome.truncated = await this.addEntry(scope, entry, recorded.servers);
    };
    let result: MCPToolResult;
    try {
      result = await recordingAdapter(single, recorder).invokeTool(input.toolName, input.args, input.config, input.context);
    } catch (error) {
      await this.settleQuietly(scope, settle);
      throw error;
    }
    await this.settleQuietly(scope, settle);
    return result;
  }

  private async settleQuietly(scope: GatewayRunScope, settle: () => Promise<void>): Promise<void> {
    try {
      await settle();
    } catch (error) {
      this.options.log.warn({ err: this.options.redact(errorMessage(error)), agentRunId: scope.run.id }, "Could not write a call to the cassette of an agent run");
    }
  }

  /** Adds `entry` (or only marks the cassette truncated, with null). Returns true when the entry is not on it. */
  private async addEntry(scope: GatewayRunScope, entry: McpCassetteEntry | null, servers: McpCassetteServer[]): Promise<boolean> {
    let dropped = true;
    await this.mutate(scope, (cassette) => {
      if (cassette.truncated) {
        dropped = true;
        return false;
      }
      dropped = !this.append(cassette, entry, servers);
      return true;
    });
    return dropped;
  }

  /** Appends within the limits; false (and the cassette marked truncated) when the entry does not fit. */
  private append(cassette: McpCassette, entry: McpCassetteEntry | null, servers: McpCassetteServer[]): boolean {
    if (cassette.truncated) return false;
    if (!entry) {
      cassette.truncated = true;
      return false;
    }
    const full: McpCassetteEntry = { ...entry, seq: (cassette.entries.at(-1)?.seq ?? 0) + 1 };
    const size = Buffer.byteLength(JSON.stringify(full), "utf8");
    if (cassette.entries.length >= this.options.maxCalls || cassette.bytes + size > this.options.maxBytes) {
      cassette.truncated = true;
      return false;
    }
    cassette.entries.push(full);
    cassette.bytes += size;
    for (const server of servers) {
      if (server.key === full.server && !cassette.servers.some((known) => known.key === server.key)) cassette.servers.push(server);
    }
    return true;
  }

  /**
   * Read the run's cassette, change it and write it back unless another writer came first (then again). `change`
   * returns false when there is nothing to write.
   */
  private async mutate(scope: GatewayRunScope, change: (cassette: McpCassette) => boolean): Promise<void> {
    const id = agentRunCassetteId(scope.run.id);
    for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt += 1) {
      const snapshot = await this.options.store.readAgentRunCassette(id);
      const cassette = snapshot ? (structuredClone(snapshot.cassette) as McpCassette) : emptyCassette(scope.run);
      if (!change(cassette)) return;
      const written = await this.options.store.writeAgentRunCassette({
        id,
        runId: scope.run.id,
        projectId: scope.projectId,
        previousText: snapshot?.text ?? null,
        cassette,
        now: new Date().toISOString()
      });
      if (written) {
        await this.nameCassetteOnRun(scope, snapshot === null, cassette);
        return;
      }
    }
    throw new Error(`The cassette of agent run ${scope.run.id} is too busy: ${CAS_ATTEMPTS} writes in a row lost the race.`);
  }

  /** The run row names its cassette from the first call on (a replay run already told which cassette answers it keeps that). */
  private async nameCassetteOnRun(scope: GatewayRunScope, created: boolean, cassette: McpCassette): Promise<void> {
    if (created && !scope.run.cassetteId) {
      await this.options.store.setAgentRunCassette(scope.run.id, { cassetteId: agentRunCassetteId(scope.run.id), truncated: cassette.truncated });
    }
  }

  private async replayCall<T>(
    scope: GatewayRunScope,
    input: { toolName: string; args: Record<string, unknown>; config: MCPServerConfig; context: MCPExecutionContext },
    outcome: GatewayRunCallOutcome
  ): Promise<T> {
    const golden = await this.goldenFor(scope.run);
    const id = agentRunCassetteId(scope.run.id);
    for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt += 1) {
      const snapshot = await this.options.store.readAgentRunCassette(id);
      const cassette = snapshot ? (structuredClone(snapshot.cassette) as McpCassette) : emptyCassette(scope.run);
      const ledger: McpCassetteGatewayReplay = cassette.gatewayRun?.replay ?? {
        recordingId: golden?.recordingId ?? null,
        cassetteId: golden?.cassetteId ?? null,
        mode: golden?.mode ?? "strict",
        ...(golden?.serverModes ? { serverModes: golden.serverModes } : {}),
        consumed: {},
        matched: 0,
        reused: 0,
        misses: 0,
        unmatched: []
      };

      // The answer, from a player that starts where the run's earlier calls (on any instance) left each key.
      const recorder = new McpCassetteRecorder({ redact: this.options.redact, maxBytes: Number.MAX_SAFE_INTEGER, maxEntries: 1 });
      let event: McpCassetteAnswerEvent | undefined;
      let missReason: string | null = null;
      let answer: { result: T } | { error: unknown } | undefined;
      const startedAt = Date.now();
      if (!golden) {
        missReason = "this replay run has no recorded run to answer from.";
      } else {
        const { registry } = createReplayRegistry(golden.cassette, {
          mode: golden.mode,
          ...(golden.serverModes ? { serverModes: golden.serverModes } : {}),
          consumed: ledger.consumed,
          onAnswer: (answered) => {
            event = answered;
          },
          redact: this.options.redact,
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

      // The run's own cassette: what it was answered (or the miss), and the shared replay state.
      let recorded = recorder.toCassette();
      if (missReason !== null) {
        const scrubbed = new McpCassetteRecorder({ redact: this.options.redact, maxEntries: 1 });
        const missing: MCPServerAdapter = {
          definition: { id: input.config.serverId, label: input.config.serverId, description: "", configSchema: {}, authSchema: {} },
          discoverTools: async () => [],
          invokeTool: async () => {
            throw new GatewayReplayMissError(missReason!);
          }
        };
        await recordingAdapter(missing, scrubbed)
          .invokeTool(input.toolName, input.args, input.config, input.context)
          .catch(() => undefined);
        recorded = scrubbed.toCassette();
        const missKey = event?.key;
        ledger.misses += 1;
        if (ledger.unmatched.length < MCP_GATEWAY_RUN_UNMATCHED_MAX) {
          ledger.unmatched.push({ server: cassetteServerKey(input.config), method: "tools/call", name: input.toolName, reason: missReason });
        }
        if (missKey) ledger.consumed[missKey] = (ledger.consumed[missKey] ?? 0) + 1;
      } else if (event) {
        ledger.consumed[event.key] = (ledger.consumed[event.key] ?? 0) + 1;
        if (event.outcome === "reused") ledger.reused += 1;
        else ledger.matched += 1;
      }
      const entry = recorded.entries[0] ?? null;
      if (entry) entry.at = Math.max(0, startedAt - Date.parse(scope.run.startedAt));
      cassette.gatewayRun = { runId: scope.run.id, kind: "replay", replay: ledger };
      const added = this.append(cassette, entry, recorded.servers);
      const written = await this.options.store.writeAgentRunCassette({
        id,
        runId: scope.run.id,
        projectId: scope.projectId,
        previousText: snapshot?.text ?? null,
        cassette,
        now: new Date().toISOString()
      });
      if (!written) continue;
      outcome.truncated = !added;
      await this.nameCassetteOnRun(scope, snapshot === null, cassette);
      if (missReason !== null) throw new GatewayReplayMissError(missReason);
      if (answer && "error" in answer) throw answer.error;
      return (answer as { result: T }).result;
    }
    throw new Error(`The cassette of agent run ${scope.run.id} is too busy: ${CAS_ATTEMPTS} writes in a row lost the race.`);
  }

  /** The cassette a replay run is answered from, with the job's matching modes; cached (it never changes for a run). */
  private goldenFor(run: AgentRun): Promise<GoldenSource | null> {
    const cached = this.golden.get(run.id);
    if (cached) return cached;
    const loading = this.loadGolden(run).catch((error: unknown) => {
      this.golden.delete(run.id);
      throw error;
    });
    this.golden.set(run.id, loading);
    while (this.golden.size > GOLDEN_CACHE_MAX) {
      const oldest = this.golden.keys().next().value;
      if (oldest === undefined) break;
      this.golden.delete(oldest);
    }
    return loading;
  }

  private async loadGolden(run: AgentRun): Promise<GoldenSource | null> {
    let cassette: McpCassette | null = null;
    let recordingId: string | null = null;
    let cassetteId: string | null = null;
    if (run.replayRecordingId) {
      const recording = await this.options.store.getReplayRecording(run.replayRecordingId);
      cassette = recording?.mcpCassette ?? null;
      recordingId = run.replayRecordingId;
    } else if (run.cassetteId && run.cassetteId !== agentRunCassetteId(run.id)) {
      cassette = (await this.options.store.getMcpCassette(run.cassetteId))?.cassette ?? null;
      cassetteId = run.cassetteId;
    }
    if (!cassette) return null;
    // The job's matching: `options.mcpMode` (strict by default) and per server `candidate.mcpServers`, as for workflow
    // replay jobs. A replay never goes live, so `live_read_only` counts as strict here.
    let mode: McpReplayMode = "strict";
    let serverModes: Record<string, McpReplayMode> | undefined;
    if (run.replayJobId) {
      const job = await this.options.store.getEvalRun(run.replayJobId);
      mode = replayModeOf(job?.options?.mcpMode) ?? "strict";
      const servers = job?.candidate?.mcpServers;
      if (servers && typeof servers === "object" && !Array.isArray(servers)) {
        serverModes = {};
        for (const [serverId, value] of Object.entries(servers as Record<string, unknown>)) serverModes[serverId] = replayModeOf(value) ?? "strict";
      }
    }
    return { cassette, recordingId, cassetteId, mode, ...(serverModes && Object.keys(serverModes).length > 0 ? { serverModes } : {}) };
  }
}
