/**
 * v86 — CI for any agent, Phase 0: golden runs, golden sets, replay jobs and their scoring for external agents.
 *
 * Golden runs and sets reuse `replay_recordings` and `eval_datasets` with subject `agent` (D9): a golden run is a
 * finished record run with its cassette, its `RunFacts` built from the cassette (tool calls, in order), the exit code
 * (status) and the output. Replay jobs are `eval_runs` of kind `replay` with subject `agent`.
 *
 * A replay job is driven by the CLI, not by this server: the job opens one replay run with a run token per case and
 * repeat; the CLI runs the user's agent once per token and ends the run (`POST /api/agent-runs/:id/end`). Every run
 * end, on any instance, calls `onRunEnded`, which settles the run's job: a case whose runs have all ended is scored
 * (`eval_results`, one row per case with a deterministic id, so two instances settling at once write it once), and a
 * job whose cases are all scored is finalized (`finalizeEvalRun` only from `running`, so once).
 *
 * The job holds nothing in instance memory. A server restart therefore does not interrupt it (`recoverInterrupted`
 * never sees agent jobs: workflow lists leave them out), and the CLI keeps going against any instance. What can strand
 * a job is a CLI that disappeared (its runs never end) or a settle that never ran (a crash between a run's end and its
 * hook). `settleStrandedJobs` handles both, cluster-safe, on boot and on an interval: it expires idle runs whose tokens
 * have expired (the same sweep as the gateway's, scored as inconclusive), then settles every running agent job. A case
 * with no run at all (the job's creation stopped halfway) is inconclusive once the job is older than
 * `AGENT_JOB_STRANDED_MS`.
 */
import crypto, { randomUUID } from "node:crypto";
import { nanoid } from "nanoid";
import {
  DEFAULT_PROJECT_ID,
  AGENT_DEFAULT_GOLDEN_SET_NAME,
  AGENT_DEFAULT_SCORERS,
  agentRunCassetteId,
  describeAgentToolSequenceDiff,
  isAgentReplayMissError,
  AGENT_RUN_TOKEN_DEFAULT_TTL_SECONDS,
  AGENT_RUN_TOKEN_MAX_TTL_SECONDS,
  aggregateReplayAttempts,
  agentToolSequence,
  type AgentGoldenCase,
  type AgentGoldenCreateInput,
  type AgentGoldenSet,
  type AgentReplayJobCreateInput,
  type AgentReplayRunTicket,
  type AgentRun,
  type EvalCaseResult,
  type EvalRunProgress,
  type EvalRunSummary,
  type EvalScoreDetail,
  type EvalScorerSpec,
  type ExternalAgent,
  type McpCassette,
  type ReplayAggregateRule,
  type ReplayAttemptStatus,
  type RunFactToolCall,
  type RunFacts
} from "@ai-orchestrator/shared";
import type { AgentRunWithBodies } from "../db/external-agent-store.js";
import type { EvalDatasetRecord, EvalFixtureRecord, EvalResultRecord, EvalRunRecord, McpToolCallRecord, ReplayRecordingRecord } from "../db/database.js";
import { agentRunOwnCassette, agentRunReplayMisses } from "./agent-ci-recording.js";
import type { Store } from "../db/store.js";
import type { SafeUser } from "./auth-service.js";
import { applyScorer, type EvalLlmJudge } from "./eval-scorers.js";
import { mintAgentRunToken } from "./agent-run-tokens.js";
import { expireIdleAgentRuns } from "../external-agent-routes.js";

/** A job younger than this may still be creating its runs: a case without a run is not judged before. */
export const AGENT_JOB_STRANDED_MS = 10 * 60_000;

/** How often each instance settles stranded agent replay jobs (app.ts). */
export const AGENT_JOB_SETTLE_INTERVAL_MS = 5 * 60_000;

const RUNS_PAGE = 500;
/** Jobs read per page by the stranded-job sweep (it pages through all of them). */
export const SETTLE_JOBS_PAGE = 500;

export class AgentCiError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403 | 404 | 409 | 413,
    readonly code: string
  ) {
    super(message);
    this.name = "AgentCiError";
  }
}

export interface AgentCiServiceOptions {
  store: Store;
  /** Golden-run limits (REPLAY_RECORDINGS_*): the count per agent, and the deployment's total bytes. */
  maxPerAgent: number;
  maxRecordingBytes: number;
  maxTotalBytes: number;
  /** REPLAY_JOB_MAX_CASES and REPLAY_JOB_MAX_EXECUTIONS. */
  maxCases: number;
  maxExecutions: number;
  defaultMaxCostUsd: number;
  /** How long a replay run may go without a call before the sweep expires it (MCP_GATEWAY_SESSION_IDLE_MS). */
  idleMs: number;
  /** Secret scrubbing for input and output kept with a golden run. */
  redact?: (value: unknown) => unknown;
  /** The LLM judge for opt-in judge scorers (environment credentials only; see the job route). */
  llmJudge?: EvalLlmJudge;
  log?: { warn: (fields: Record<string, unknown>, message: string) => void; error: (fields: Record<string, unknown>, message: string) => void };
  now?: () => number;
  /** Jobs the stranded-job sweep reads per page (default SETTLE_JOBS_PAGE). */
  settlePageSize?: number;
  /** A run's live miss counter (default `agentRunReplayMisses`, the gateway's counter; tests pass their own). */
  replayMisses?: (store: Store, runId: string) => Promise<number>;
}

/** The job options an agent job stores (`eval_runs.options_json`). The gateway reads `mcpMode`. */
export interface AgentJobOptions {
  subject: "agent";
  mcpMode: "strict" | "lenient";
  repeats: number;
  aggregate: ReplayAggregateRule;
  maxCostUsd: number;
  models: "live";
  compare: "recording";
  timeoutSeconds: number | null;
  label: string | null;
  /** The job's cases, in order, as they were when it started. */
  caseIds: string[];
}

/** One run of a case, as stored with its case result (`eval_results.diff_json`). */
export interface AgentCaseAttempt {
  runId: string;
  runStatus: string;
  exitCode: number | null;
  status: ReplayAttemptStatus;
  toolSequence: string[];
  misses: number;
  reasons: string[];
  durationMs: number | null;
  costUsd: number | null;
}

/** The diff an agent case stores: the golden run's tool sequence and every attempt. */
export interface AgentCaseDiff {
  kind: "agent";
  goldenToolSequence: string[];
  /** Display names of the servers in the sequences, by id. */
  serverLabels: Record<string, string>;
  attempts: AgentCaseAttempt[];
}

const round = (value: number) => Math.round(value * 1e8) / 1e8;

function bytesOf(value: unknown): number {
  return value === undefined ? 0 : Buffer.byteLength(JSON.stringify(value) ?? "null", "utf8");
}

/** The tool calls a cassette answered, in recording order, as RunFacts tool calls. */
export function toolCallsFromCassette(cassette: McpCassette): RunFactToolCall[] {
  const servers = new Map(cassette.servers.map((server) => [server.key, server]));
  return [...cassette.entries]
    .filter((entry) => entry.method === "tools/call")
    .sort((a, b) => a.seq - b.seq)
    .map((entry) => {
      const server = servers.get(entry.server);
      return {
        nodeId: "",
        iteration: null,
        server: server?.registryServerId ?? server?.adapterId ?? entry.server,
        tool: entry.name ?? "",
        args: entry.args ?? null,
        argsHash: entry.argsHash,
        outcome: entry.error ? "error" : "ok",
        durationMs: entry.durationMs
      };
    });
}

/** The tool calls a replay run made, from the gateway's tool-call rows (names only; arguments are not kept there). */
export function toolCallsFromRows(rows: McpToolCallRecord[]): RunFactToolCall[] {
  return rows.map((row) => ({
    nodeId: "",
    iteration: null,
    server: row.registryServerId ?? row.adapterId,
    tool: row.toolName,
    args: null,
    argsHash: "",
    outcome: row.ok ? "ok" : "error",
    durationMs: row.durationMs
  }));
}

const isMissRow = (row: McpToolCallRecord) => !row.ok && isAgentReplayMissError(row.error);

/** A run's facts for scoring: status from the exit code, output, tool calls and totals. */
export function agentRunFacts(run: AgentRunWithBodies, toolCalls: RunFactToolCall[]): RunFacts {
  const started = Date.parse(run.startedAt);
  const ended = run.endedAt ? Date.parse(run.endedAt) : NaN;
  return {
    status: run.status === "success" ? "success" : "error",
    error: run.error ?? (run.status === "expired" ? "The run never ended" : run.exitCode !== null && run.exitCode !== 0 ? `exit code ${run.exitCode}` : null),
    output: run.output ?? null,
    nodes: [],
    toolCalls,
    modelCalls: [],
    guard: [],
    totals: {
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      costUsd: run.costUsd,
      durationMs: Number.isFinite(started) && Number.isFinite(ended) ? Math.max(0, ended - started) : null,
      modelCalls: run.modelCalls,
      toolCalls: Math.max(run.toolCalls, toolCalls.length)
    }
  };
}

/**
 * The checks of an agent case: the default verdict (the golden run's status, the same tool sequence), then the job's
 * and the case's opt-in scorers, added. Scorers that check the same thing run once: they are compared by what they
 * check, with their optional settings filled in, not by how they are written. A `status` scorer with no `expect`
 * checks the golden run's status here (as the default does), so it adds nothing; one with its own `expect` is kept.
 */
export function agentScorersFor(goldenStatus: string, jobScorers: readonly EvalScorerSpec[], caseScorers: readonly EvalScorerSpec[]): EvalScorerSpec[] {
  const expectStatus = goldenStatus === "error" ? "error" : "success";
  const defaults = AGENT_DEFAULT_SCORERS.map((scorer) => (scorer.type === "status" ? { ...scorer, expect: expectStatus } : scorer));
  const seen = new Set<string>();
  const out: EvalScorerSpec[] = [];
  for (const scorer of [...defaults, ...jobScorers, ...caseScorers]) {
    const key = agentScorerMeaning(scorer, expectStatus);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(scorer);
  }
  return out;
}

/** What a scorer checks, as a key: its optional settings filled with the values the scorer uses, keys sorted. */
function agentScorerMeaning(scorer: EvalScorerSpec, expectStatus: string): string {
  const filled: unknown =
    scorer.type === "status"
      ? { ...scorer, expect: scorer.expect ?? expectStatus }
      : scorer.type === "tool_sequence"
        ? { ...scorer, mode: scorer.mode ?? "exact", args: scorer.args ?? "ignore" }
        : scorer;
  return canonicalJson(filled);
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** The deterministic id of a case's result in a job: a second settle of the same case cannot add another. */
export function agentCaseResultId(jobId: string, caseId: string): string {
  return `res_${crypto.createHash("sha256").update(`${jobId}\u0000${caseId}`).digest("hex").slice(0, 32)}`;
}

const asOptions = (job: EvalRunRecord): AgentJobOptions => {
  const raw = (job.options ?? {}) as Partial<AgentJobOptions>;
  return {
    subject: "agent",
    mcpMode: raw.mcpMode === "lenient" ? "lenient" : "strict",
    repeats: typeof raw.repeats === "number" && raw.repeats >= 1 ? Math.floor(raw.repeats) : 1,
    aggregate: raw.aggregate === "majority" || raw.aggregate === "any" ? raw.aggregate : "all",
    maxCostUsd: typeof raw.maxCostUsd === "number" ? raw.maxCostUsd : Number.POSITIVE_INFINITY,
    models: "live",
    compare: "recording",
    timeoutSeconds: typeof raw.timeoutSeconds === "number" ? raw.timeoutSeconds : null,
    label: typeof raw.label === "string" ? raw.label : null,
    caseIds: Array.isArray(raw.caseIds) ? raw.caseIds.filter((id): id is string => typeof id === "string") : []
  };
};

export class AgentCiService {
  constructor(private readonly options: AgentCiServiceOptions) {}

  private get store(): Store {
    return this.options.store;
  }

  private nowIso(): string {
    return new Date((this.options.now ?? Date.now)()).toISOString();
  }

  // ---------------------------------------------------------------------------
  // Golden runs and sets
  // ---------------------------------------------------------------------------

  setView(dataset: EvalDatasetRecord): AgentGoldenSet {
    return {
      id: dataset.id,
      agentId: dataset.agentId ?? "",
      name: dataset.name,
      description: dataset.description,
      cases: dataset.fixtureCount,
      createdBy: dataset.createdBy,
      createdAt: dataset.createdAt
    };
  }

  async listSets(agentId: string): Promise<AgentGoldenSet[]> {
    return (await this.store.listEvalDatasets({ agentId })).map((dataset) => this.setView(dataset));
  }

  async setCases(dataset: EvalDatasetRecord): Promise<AgentGoldenCase[]> {
    const cases: AgentGoldenCase[] = [];
    for (const fixture of await this.store.listEvalFixtures(dataset.id)) {
      const recording = fixture.recordingId ? await this.store.getReplayRecording(fixture.recordingId) : null;
      const own = recording && recording.subjectKind === "agent" && recording.agentId === dataset.agentId ? recording : null;
      cases.push({
        id: fixture.id,
        name: fixture.name,
        recordingId: fixture.recordingId,
        toolSequence: own ? agentToolSequence(own.facts.toolCalls) : [],
        serverLabels: own ? await this.serverLabels(agentToolSequence(own.facts.toolCalls), own.mcpCassette, own.projectId ?? dataset.projectId ?? DEFAULT_PROJECT_ID) : {},
        sourceRunId: own?.sourceExecutionId ?? null,
        sourceStatus: own?.sourceStatus ?? null,
        scorers: (fixture.scorers as EvalScorerSpec[] | null) ?? null,
        createdAt: fixture.createdAt
      });
    }
    return cases;
  }

  /**
   * Saves a finished record run with its own cassette as a golden run of its agent and adds it to a golden set (the
   * one named, else the set called `setName`, made when missing), all in one store transaction: a refusal (already
   * saved, the agent's golden-run count, the deployment's bytes, the set gone) leaves nothing behind. A run that failed
   * is saved only with `allowFailed`; its replays then expect the same failure.
   */
  async promote(run: AgentRunWithBodies, agent: ExternalAgent, input: AgentGoldenCreateInput, user: SafeUser): Promise<{ recordingId: string; set: AgentGoldenSet; caseId: string; setCreated: boolean }> {
    const store = this.store;
    if (run.kind !== "record") throw new AgentCiError("Only record runs can be saved as golden runs.", 409, "not_record_run");
    if (run.status !== "success" && run.status !== "error") {
      throw new AgentCiError(run.status === "running" ? "The run has not ended yet." : "The run never ended (it expired), so it has no exit code to keep.", 409, "run_not_finished");
    }
    if (run.status === "error" && !input.allowFailed) {
      throw new AgentCiError(
        `The run failed${run.exitCode !== null ? ` (exit code ${run.exitCode})` : ""}. Save it with allowFailed to keep it anyway: its replays will then expect the same failure.`,
        409,
        "run_failed"
      );
    }
    if (!run.cassetteId) throw new AgentCiError("The run has no recorded tool calls (no cassette).", 409, "no_cassette");
    const cassetteRecord = await store.getMcpCassette(run.cassetteId);
    if (!cassetteRecord) throw new AgentCiError("The run's cassette is gone (retention removed it).", 409, "no_cassette");
    // Only the gateway's recording of this very run, in the agent's project.
    if (cassetteRecord.source !== "gateway" || cassetteRecord.executionId !== run.id || (cassetteRecord.projectId !== null && cassetteRecord.projectId !== agent.projectId)) {
      throw new AgentCiError("The run's cassette is not the gateway's recording of this run.", 409, "no_cassette");
    }

    const cassette = cassetteRecord.cassette;
    const redact = this.options.redact ?? ((value: unknown) => value);
    const toolCalls = toolCallsFromCassette(cassette);
    const facts = agentRunFacts({ ...run, output: redact(run.output) }, toolCalls);
    const inputValue = run.input === undefined ? null : redact(run.input);
    const factsJson = JSON.stringify(facts);
    const cassetteJson = JSON.stringify(cassette);
    const inputJson = JSON.stringify(inputValue);
    const bytes = Buffer.byteLength(factsJson) + Buffer.byteLength(cassetteJson) + Buffer.byteLength(inputJson);
    if (bytes > this.options.maxRecordingBytes) {
      throw new AgentCiError(`The golden run would be ${bytes} bytes, more than REPLAY_RECORDING_MAX_BYTES (${this.options.maxRecordingBytes}).`, 413, "too_large");
    }
    const recordingId = `rec_${randomUUID()}`;
    const caseId = `fix_${randomUUID()}`;
    const name = input.name ?? run.label ?? `Run of ${run.startedAt.slice(0, 19).replace("T", " ")}`;
    const outcome = await store.saveAgentGoldenRun({
      recording: {
        id: recordingId,
        workflowId: "",
        projectId: agent.projectId,
        name,
        notes: input.notes ?? null,
        sourceExecutionId: run.id,
        sourceTriggerType: "agent",
        sourceStatus: run.status,
        workflowHash: "",
        workflowSavedVersion: null,
        capturedWorkflowJson: "{}",
        inputJson,
        nodeOutputsJson: "{}",
        factsJson,
        mcpCassetteJson: cassetteJson,
        // The run's label and exit code travel with the golden run, so a golden-set file can carry them after the run is gone.
        capabilities: { mcp: "cassette", models: "live", memory: "empty", workflowSource: "captured", agentRun: { label: run.label ?? null, exitCode: run.exitCode ?? null } },
        bytes,
        truncated: cassette.truncated || run.truncated,
        createdAt: this.nowIso(),
        createdBy: user.email,
        agentId: agent.id
      },
      target: input.setId
        ? { datasetId: input.setId }
        : { findOrCreate: { id: `ds_${randomUUID()}`, name: input.setName ?? AGENT_DEFAULT_GOLDEN_SET_NAME, projectId: agent.projectId, createdBy: user.email } },
      fixture: {
        id: caseId,
        name,
        input: inputValue,
        ...(input.scorers && input.scorers.length > 0 ? { scorers: input.scorers as unknown as Array<Record<string, unknown>> } : {})
      },
      limits: { maxPerAgent: this.options.maxPerAgent, maxTotalBytes: this.options.maxTotalBytes }
    });
    if ("refused" in outcome) {
      if (outcome.refused === "duplicate") throw new AgentCiError("This run is already a golden run.", 409, "duplicate");
      if (outcome.refused === "set_gone") throw new AgentCiError("Golden set not found", 404, "not_found");
      if (outcome.refused === "count") {
        throw new AgentCiError(`This agent already has ${this.options.maxPerAgent} golden runs (REPLAY_RECORDINGS_MAX_PER_WORKFLOW). Delete some before saving more.`, 409, "limit");
      }
      throw new AgentCiError("Golden runs use all the storage this deployment allows (REPLAY_RECORDINGS_MAX_TOTAL_BYTES). Delete some before saving more.", 409, "limit");
    }
    const dataset = await store.getEvalDataset(outcome.datasetId);
    if (!dataset) throw new AgentCiError("Golden set not found", 404, "not_found");
    return { recordingId: outcome.recordingId, set: this.setView(dataset), caseId: outcome.fixtureId, setCreated: outcome.setCreated };
  }

  /** Deletes a golden run with the cases that replay it, in one transaction (a legal hold on either refuses it all). */
  async deleteGoldenRun(recordingId: string): Promise<{ deleted: boolean; removedCases: number }> {
    return await this.store.deleteAgentGoldenRun(recordingId);
  }

  // ---------------------------------------------------------------------------
  // Replay jobs
  // ---------------------------------------------------------------------------

  /** The agent's jobs (agent id always given: workflow lists leave agent rows out). */
  async listJobs(agentId: string, filter: { datasetId?: string; statuses?: string[]; limit?: number } = {}): Promise<EvalRunRecord[]> {
    return await this.store.listEvalRuns({ agentId, kind: "replay", ...filter, limit: filter.limit ?? 50 });
  }

  /**
   * Starts a replay job over one golden set: one replay run and run token per case and repeat. Cases that cannot run
   * (a hand-written case, a golden run that is gone or has no cassette) get their result at once.
   */
  async startJob(input: {
    dataset: EvalDatasetRecord;
    agent: ExternalAgent;
    request: AgentReplayJobCreateInput;
    clientId: string;
    clientExpiresAt: string | null;
    user: SafeUser;
  }): Promise<{ job: EvalRunRecord; runs: AgentReplayRunTicket[]; warnings: string[] }> {
    const { dataset, agent, request, clientId, user } = input;
    const store = this.store;
    const fixtures = await store.listEvalFixtures(dataset.id);
    if (fixtures.length === 0) throw new AgentCiError("This golden set has no cases.", 400, "invalid");
    if (fixtures.length > this.options.maxCases) {
      throw new AgentCiError(`This golden set has ${fixtures.length} cases; a replay job can have at most ${this.options.maxCases} (REPLAY_JOB_MAX_CASES).`, 409, "limit");
    }
    const repeats = request.repeats ?? 1;
    const executions = fixtures.filter((fixture) => fixture.recordingId).length * repeats;
    if (executions > this.options.maxExecutions) {
      throw new AgentCiError(`This job would run the agent ${executions} times; a replay job can run at most ${this.options.maxExecutions} (REPLAY_JOB_MAX_EXECUTIONS). Use fewer repeats or cases.`, 400, "invalid");
    }
    const options: AgentJobOptions = {
      subject: "agent",
      mcpMode: request.mcpMode ?? "strict",
      repeats,
      aggregate: request.aggregate ?? "all",
      // 0 (asked for, or the deployment's default): no cap.
      maxCostUsd: request.maxCostUsd ?? this.options.defaultMaxCostUsd,
      models: "live",
      compare: "recording",
      timeoutSeconds: request.timeoutSeconds ?? null,
      label: request.label ?? null,
      caseIds: fixtures.map((fixture) => fixture.id)
    };
    const nowMs = (this.options.now ?? Date.now)();
    // Each run starts a millisecond after the one before, so a case's runs keep their repeat order (by start time).
    let runClock = nowMs;
    const jobId = `run_${randomUUID()}`;
    await store.createEvalRun({
      id: jobId,
      kind: "replay",
      status: "running",
      datasetId: dataset.id,
      datasetIds: [dataset.id],
      workflowId: "",
      workflowName: agent.name,
      triggeredBy: user.email,
      triggeredByUserId: user.id,
      ...(request.scorers && request.scorers.length > 0 ? { scorers: request.scorers as unknown as Array<Record<string, unknown>> } : {}),
      options: options as unknown as Record<string, unknown>,
      progress: this.progressOf(fixtures.length, [], 0) as unknown as Record<string, unknown>,
      agentId: agent.id
    });

    // Every token first lasts one run (the first case's); each case's start moves the job's live tokens on by one run
    // again (`startCaseRun`), so a long job never outlives its tokens and an abandoned one loses them soon.
    const { expiresAt: tokenExpiresAt, warnings } = this.tokenLifetime(nowMs, request.ttlSeconds ?? null, request.timeoutSeconds ?? null, input.clientExpiresAt);

    const runs: AgentReplayRunTicket[] = [];
    try {
      for (const fixture of fixtures) {
        const problem = await this.caseProblem(fixture, agent.id);
        if (problem) {
          await this.writeResult(jobId, fixture, problem.status === "skipped" ? { status: "skipped", error: problem.error } : { status: "error", error: problem.error });
          continue;
        }
        for (let repeatIndex = 0; repeatIndex < repeats; repeatIndex += 1) {
          const { token, stored } = mintAgentRunToken(clientId, agent.projectId, tokenExpiresAt);
          const run = await store.createAgentRun(
            {
              id: `arun_${nanoid(16)}`,
              agentId: agent.id,
              clientId,
              kind: "replay",
              label: options.label,
              input: fixture.input ?? null,
              replayJobId: jobId,
              replayCaseId: fixture.id,
              replayRecordingId: fixture.recordingId,
              createdBy: user.email,
              now: new Date(runClock++).toISOString()
            },
            stored
          );
          const { input: runInput, output: _output, ...summary } = run;
          runs.push({ caseId: fixture.id, caseName: fixture.name, repeatIndex, run: summary, token, tokenExpiresAt, input: runInput ?? null });
        }
      }
    } catch (error) {
      // Never leave a job running that cannot finish: end its runs (their tokens go) and mark it errored.
      await this.closeRuns(agent.id, jobId, "The replay job could not start all of its runs.");
      await store.finalizeEvalRun({ id: jobId, status: "errored", error: "The replay job could not start all of its runs.", onlyFrom: ["queued", "running"] });
      throw error;
    }
    // Every case may already be judged (nothing to run).
    await this.settleJob(jobId);
    return { job: (await store.getEvalRun(jobId))!, runs, warnings };
  }

  /**
   * How long a job's run tokens last from `nowMs`: one run at the job's timeout plus 10 minutes (at least the default
   * token lifetime, at most the longest), or the lifetime the request names; never past the client's own expiry, which
   * a warning names when it cuts the lifetime short.
   */
  private tokenLifetime(nowMs: number, ttlSeconds: number | null, timeoutSeconds: number | null, clientExpiresAt: string | null): { expiresAt: string; warnings: string[] } {
    const seconds = ttlSeconds ?? Math.min(AGENT_RUN_TOKEN_MAX_TTL_SECONDS, Math.max(AGENT_RUN_TOKEN_DEFAULT_TTL_SECONDS, (timeoutSeconds ?? 600) + 600));
    const wanted = nowMs + seconds * 1000;
    const clientMs = clientExpiresAt ? Date.parse(clientExpiresAt) : Number.POSITIVE_INFINITY;
    const warnings: string[] = [];
    if (clientMs < wanted) {
      warnings.push(`The gateway client this job acts as expires at ${new Date(clientMs).toISOString()}; runs after that cannot call tools and end up inconclusive.`);
    }
    return { expiresAt: new Date(Math.min(wanted, clientMs)).toISOString(), warnings };
  }

  /**
   * A case's run is about to start (the CLI says so before it runs the agent): the job's live run tokens, this run's
   * and those of the cases still to come, last one more run from now. Refused when the run is not one of this job's
   * running runs, or the job is no longer running.
   */
  async startCaseRun(job: EvalRunRecord, runId: string, clientExpiresAt: string | null): Promise<{ tokenExpiresAt: string; warnings: string[] }> {
    if (job.status !== "queued" && job.status !== "running") throw new AgentCiError(`The replay job is ${job.status}.`, 409, "job_not_running");
    const run = await this.store.getAgentRun(runId);
    if (!run || run.replayJobId !== job.id) throw new AgentCiError("Agent run not found", 404, "not_found");
    if (run.status !== "running") throw new AgentCiError("The run has already ended.", 409, "run_not_running");
    const options = asOptions(job);
    const nowMs = (this.options.now ?? Date.now)();
    const { expiresAt, warnings } = this.tokenLifetime(nowMs, null, options.timeoutSeconds, clientExpiresAt);
    await this.store.extendAgentRunTokens({ replayJobId: job.id, expiresAt, now: new Date(nowMs).toISOString() });
    return { tokenExpiresAt: expiresAt, warnings };
  }

  /** Why a case cannot run, or null when it can. */
  private async caseProblem(fixture: EvalFixtureRecord, agentId: string): Promise<{ status: "skipped" | "error"; error: string } | null> {
    if (!fixture.recordingId) return { status: "skipped", error: "A hand-written case: replay jobs replay golden runs only." };
    const recording = await this.store.getReplayRecording(fixture.recordingId);
    if (!recording || recording.subjectKind !== "agent" || recording.agentId !== agentId) return { status: "error", error: "The golden run for this case was deleted." };
    if (!recording.mcpCassette) return { status: "error", error: "The golden run for this case has no cassette, so its tool calls cannot be answered." };
    return null;
  }

  /** Every run of a job, oldest first. */
  private async jobRuns(agentId: string, jobId: string): Promise<AgentRun[]> {
    const runs: AgentRun[] = [];
    for (let offset = 0; ; offset += RUNS_PAGE) {
      const page = await this.store.listAgentRuns({ agentId, replayJobId: jobId, limit: RUNS_PAGE, offset });
      runs.push(...page.items);
      if (page.items.length < RUNS_PAGE) break;
    }
    return runs.sort((a, b) => a.startedAt.localeCompare(b.startedAt) || a.id.localeCompare(b.id));
  }

  /** Ends a job's running runs (their tokens go); the run-ended hook is not called, the job no longer scores. */
  private async closeRuns(agentId: string, jobId: string, reason: string): Promise<number> {
    let closed = 0;
    for (const run of await this.jobRuns(agentId, jobId)) {
      if (run.status !== "running") continue;
      const outcome = await this.store.endAgentRun(run.id, { status: "error", exitCode: null, error: reason, now: this.nowIso() });
      if (outcome.status === "ended") closed += 1;
    }
    return closed;
  }

  /** Cancels a running job: its running runs end (their tokens stop working) and it is `canceled`. */
  async cancelJob(job: EvalRunRecord): Promise<EvalRunRecord> {
    if (job.status === "queued" || job.status === "running") {
      const results = await this.store.listEvalResults(job.id);
      const options = asOptions(job);
      await this.store.finalizeEvalRun({
        id: job.id,
        status: "canceled",
        summary: this.summaryOf(options.caseIds.length, results) as unknown as Record<string, unknown>,
        progress: this.progressOf(options.caseIds.length, results, 0) as unknown as Record<string, unknown>,
        error: "Canceled",
        onlyFrom: ["queued", "running"]
      });
      if (job.agentId) await this.closeRuns(job.agentId, job.id, "The replay job was canceled.");
    }
    return (await this.store.getEvalRun(job.id)) ?? job;
  }

  /** Deletes an agent's golden set after canceling its running jobs (N1: listed with the agent id). */
  async deleteSet(dataset: EvalDatasetRecord): Promise<boolean> {
    const agentId = dataset.agentId;
    if (agentId) {
      for (;;) {
        const live = await this.listJobs(agentId, { datasetId: dataset.id, statuses: ["queued", "running"], limit: 500 });
        for (const job of live) await this.cancelJob(job);
        if (live.length < 500) break;
      }
    }
    return await this.store.deleteEvalDataset(dataset.id);
  }

  // ---------------------------------------------------------------------------
  // Scoring
  // ---------------------------------------------------------------------------

  /** The run-ended hook (external-agent-routes.ts and the idle sweep): settles the replay run's job. */
  async onRunEnded(run: AgentRunWithBodies, _agent: ExternalAgent): Promise<void> {
    if (run.kind !== "replay" || !run.replayJobId) return;
    await this.settleJob(run.replayJobId);
  }

  /**
   * Scores every case of a running agent job whose runs have all ended, and finalizes the job once every case has its
   * result (or its spend reached the budget). Safe to call any number of times, from any instance.
   */
  async settleJob(jobId: string): Promise<boolean> {
    const store = this.store;
    const job = await store.getEvalRun(jobId);
    if (!job || job.subjectKind !== "agent" || !job.agentId) return false;
    if (job.status !== "queued" && job.status !== "running") return false;
    const options = asOptions(job);
    const nowMs = (this.options.now ?? Date.now)();
    const old = nowMs - Date.parse(job.startedAt) >= AGENT_JOB_STRANDED_MS;
    let results = await store.listEvalResults(job.id);
    const scored = new Set(results.map((result) => result.fixtureId));
    const runs = await this.jobRuns(job.agentId, job.id);
    let running = 0;
    let wrote = false;
    for (const caseId of options.caseIds) {
      if (scored.has(caseId)) continue;
      const caseRuns = runs.filter((run) => run.replayCaseId === caseId);
      const live = caseRuns.filter((run) => run.status === "running").length;
      running += live;
      if (live > 0) continue;
      // Fewer runs than repeats: the job's creation may still be adding them, until it is old enough to say otherwise.
      if (caseRuns.length < options.repeats && !old) continue;
      const fixture = await store.getEvalFixture(caseId);
      await this.scoreCase(job, options, fixture, caseId, caseRuns);
      wrote = true;
    }
    if (wrote) results = await store.listEvalResults(job.id);
    const total = options.caseIds.length;
    const spent = round(results.reduce((sum, result) => sum + (result.costUsd ?? 0), 0));
    const summary = this.summaryOf(total, results);
    const progress = this.progressOf(total, results, running);
    if (results.length >= total) {
      return await store.finalizeEvalRun({
        id: job.id,
        status: "completed",
        summary: summary as unknown as Record<string, unknown>,
        progress: progress as unknown as Record<string, unknown>,
        onlyFrom: ["queued", "running"]
      });
    }
    if (options.maxCostUsd > 0 && spent >= options.maxCostUsd) {
      const stopped = await store.finalizeEvalRun({
        id: job.id,
        status: "failed",
        summary: summary as unknown as Record<string, unknown>,
        progress: progress as unknown as Record<string, unknown>,
        error: `Stopped after ${results.length} of ${total} cases (budget_exhausted): the job spent $${spent.toFixed(4)} of its $${options.maxCostUsd} budget.`,
        onlyFrom: ["queued", "running"]
      });
      if (stopped) await this.closeRuns(job.agentId, job.id, "The replay job reached its budget.");
      return stopped;
    }
    if (wrote) await store.updateEvalRunProgress({ id: job.id, progress: progress as unknown as Record<string, unknown> });
    return false;
  }

  private async scoreCase(job: EvalRunRecord, options: AgentJobOptions, fixture: EvalFixtureRecord | null, caseId: string, runs: AgentRun[]): Promise<void> {
    const store = this.store;
    const recording = fixture?.recordingId ? await store.getReplayRecording(fixture.recordingId) : null;
    const name = fixture?.name ?? caseId;
    if (!fixture || !recording || recording.subjectKind !== "agent" || !recording.mcpCassette) {
      await this.writeResult(job.id, fixture ?? { id: caseId, name }, { status: "error", error: "The golden run for this case was deleted." });
      return;
    }
    const goldenToolSequence = agentToolSequence(recording.facts.toolCalls);
    const serverLabels = await this.serverLabels(goldenToolSequence, recording.mcpCassette, recording.projectId ?? DEFAULT_PROJECT_ID);
    const attempts: Array<{ attempt: AgentCaseAttempt; details: EvalScoreDetail[] | null; output: unknown; judgeCostUsd: number; serverLabels: Record<string, string> }> = [];
    for (const summary of runs) {
      const run = await store.getAgentRun(summary.id);
      if (!run) continue;
      attempts.push(await this.scoreAttempt(job, options, fixture, recording, run, serverLabels));
    }
    const missing = options.repeats - attempts.length;
    if (attempts.length === 0) {
      await this.writeResult(job.id, fixture, { status: "error", error: "No run was started for this case.", diff: { kind: "agent", goldenToolSequence, serverLabels, attempts: [] } satisfies AgentCaseDiff });
      return;
    }
    const statuses = attempts.map((entry) => entry.attempt.status);
    const status: ReplayAttemptStatus = missing > 0 ? "error" : aggregateReplayAttempts(statuses, options.aggregate);
    const decisive = attempts.find((entry) => entry.attempt.status === status) ?? attempts[attempts.length - 1]!;
    const flaky = attempts.length > 1 && new Set(statuses).size > 1;
    const costUsd = round(attempts.reduce((sum, entry) => sum + (entry.attempt.costUsd ?? 0) + entry.judgeCostUsd, 0));
    const error =
      missing > 0
        ? `Only ${attempts.length} of ${options.repeats} runs were started, so the case is inconclusive.`
        : status === "error"
          ? decisive.attempt.reasons.join(" ") || "The case was inconclusive."
          : undefined;
    const repeats = options.repeats > 1 ? { total: attempts.length, pass: statuses.filter((value) => value === "pass").length, fail: statuses.filter((value) => value === "fail").length, error: statuses.filter((value) => value === "error").length, aggregate: options.aggregate, flaky } : null;
    const details = decisive.details ?? [];
    await this.writeResult(job.id, fixture, {
      status,
      executionId: decisive.attempt.runId,
      ...(decisive.details || repeats ? { score: { pass: status === "pass", details, ...(repeats ? { repeats } : {}) } } : {}),
      output: decisive.output,
      ...(error ? { error } : {}),
      ...(decisive.attempt.durationMs !== null ? { durationMs: decisive.attempt.durationMs } : {}),
      recordingId: recording.id,
      verdict: status,
      diff: { kind: "agent", goldenToolSequence, serverLabels: { ...serverLabels, ...Object.assign({}, ...attempts.map((entry) => entry.serverLabels)) }, attempts: attempts.map((entry) => entry.attempt) } satisfies AgentCaseDiff,
      costUsd
    });
  }

  private async scoreAttempt(
    job: EvalRunRecord,
    options: AgentJobOptions,
    fixture: EvalFixtureRecord,
    recording: ReplayRecordingRecord,
    run: AgentRunWithBodies,
    goldenLabels: Record<string, string>
  ): Promise<{ attempt: AgentCaseAttempt; details: EvalScoreDetail[] | null; output: unknown; judgeCostUsd: number; serverLabels: Record<string, string> }> {
    // The run's calls come from its own cassette when it is whole (the same server and tool names as the golden run's,
    // with arguments), else from its tool-call rows (names only). A call the gateway could not answer from the golden
    // run (a miss) stays in the run's calls: a call the golden run never made changes the sequence. Misses come from the
    // run row's live counter, which also counts a miss that landed after the cassette was assembled; the miss rows and
    // the cassette's miss entries can only add to it.
    const rows = await this.store.listMcpToolCallsForAgentRun(run.id);
    // Assembled from the held per-call rows when the run ended but was not finalized yet (an instance stopped between).
    const ownCassette = await agentRunOwnCassette(this.store, run);
    const cassetteMisses = ownCassette ? ownCassette.entries.filter((entry) => entry.method === "tools/call" && isAgentReplayMissError(entry.error)).length : 0;
    const counted = await (this.options.replayMisses ?? agentRunReplayMisses)(this.store, run.id);
    const misses = Math.max(rows.filter(isMissRow).length, cassetteMisses, counted);
    const toolCalls = ownCassette ? toolCallsFromCassette(ownCassette) : toolCallsFromRows(rows);
    const toolSequence = agentToolSequence(toolCalls);
    const serverLabels = await this.serverLabels(toolSequence, ownCassette, recording.projectId ?? DEFAULT_PROJECT_ID, goldenLabels);
    const facts = agentRunFacts(run, toolCalls);
    const base = {
      runId: run.id,
      runStatus: run.status,
      exitCode: run.exitCode,
      toolSequence,
      misses,
      durationMs: facts.totals.durationMs,
      costUsd: run.costUsd
    };
    const missText = `${misses} tool call${misses === 1 ? " was" : "s were"} not on the golden run's cassette`;
    if (run.status === "expired") {
      return { attempt: { ...base, status: "error", reasons: ["The agent never ended this run (its token expired or it went idle)."] }, details: null, output: run.output, judgeCostUsd: 0, serverLabels };
    }
    // A cut recording (the run's own, or its cassette) may hide calls: the run cannot be judged.
    if (run.truncated || ownCassette?.truncated) {
      return {
        attempt: { ...base, status: "error", reasons: ["The run's tool calls were not all recorded (truncated), so the replay cannot judge the run."] },
        details: null,
        output: run.output,
        judgeCostUsd: 0,
        serverLabels
      };
    }
    if (misses > 0 && options.mcpMode === "strict") {
      return {
        attempt: { ...base, status: "error", reasons: [`${missText} (strict), so the replay cannot judge the run.`] },
        details: null,
        output: run.output,
        judgeCostUsd: 0,
        serverLabels
      };
    }
    const scorers = agentScorersFor(recording.facts.status, (job.scorers ?? []) as unknown as EvalScorerSpec[], (fixture.scorers ?? []) as EvalScorerSpec[]);
    const judge = this.options.llmJudge;
    const ctx = {
      output: run.output,
      expected: fixture.expected ?? recording.facts.output,
      fixtureInput: recording.input,
      baseline: recording.facts,
      candidate: facts,
      judgeCalls: { count: 0 },
      ...(judge
        ? { llmJudge: ((input) => judge({ ...input, context: { runId: job.id, workflowId: "", actorUserId: null, actorEmail: job.triggeredBy ?? null, executionId: run.id } })) as EvalLlmJudge }
        : {})
    };
    const goldenSequence = agentToolSequence(recording.facts.toolCalls);
    const labels = { ...goldenLabels, ...serverLabels };
    const details = (await Promise.all(scorers.map((scorer) => applyScorer(scorer, ctx)))).map((detail) =>
      // The order check says exactly which call is missing, extra or out of order.
      detail.type === "tool_sequence" && !detail.pass ? { ...detail, reason: describeAgentToolSequenceDiff(goldenSequence, toolSequence, labels) || detail.reason } : detail
    );
    const judgeCostUsd = round(details.reduce((sum, detail) => sum + (detail.costUsd ?? 0), 0));
    const pass = details.every((detail) => detail.pass);
    const reasons = details.filter((detail) => !detail.pass).map((detail) => `${detail.type}: ${detail.reason}`);
    // Lenient: a run that passes every check but made a call with no recorded answer cannot be judged either.
    if (pass && misses > 0) {
      return { attempt: { ...base, status: "error", reasons: [`${missText} (lenient), so the replay cannot judge the run.`] }, details, output: run.output, judgeCostUsd, serverLabels };
    }
    return { attempt: { ...base, status: pass ? "pass" : "fail", reasons }, details, output: run.output, judgeCostUsd, serverLabels };
  }

  /**
   * Display names of the servers in `server/tool` entries, by server id: from the cassette's server labels, else the
   * registered server's name; `known` ones are kept as they are.
   */
  /**
   * Display names of the servers in tool sequences, by id. A server registered on a toolset of `projectId` (the
   * agent's project) shows its registered name; any other id shows the cassette's label, or nothing. Ids from a
   * golden run may come from a file, so the registry is never read for a server outside the project.
   */
  async serverLabels(entries: readonly string[], cassette: McpCassette | null | undefined, projectId: string, known: Record<string, string> = {}): Promise<Record<string, string>> {
    const labels: Record<string, string> = {};
    const ids = [...new Set(entries.map((entry) => entry.slice(0, Math.max(0, entry.indexOf("/")))).filter(Boolean))];
    let inProject: Set<string> | null = null;
    for (const id of ids) {
      if (known[id]) {
        labels[id] = known[id];
        continue;
      }
      inProject ??= await this.projectServerIds(projectId);
      const registered = inProject.has(id) ? await this.store.getMcpServer(id).catch(() => null) : null;
      if (registered?.name) {
        labels[id] = registered.name;
        continue;
      }
      const fromCassette = cassette?.servers.find((server) => (server.registryServerId ?? server.adapterId) === id)?.label;
      if (fromCassette) labels[id] = fromCassette;
    }
    return labels;
  }

  /** The registry servers on the toolsets of a project. */
  private async projectServerIds(projectId: string): Promise<Set<string>> {
    const ids = new Set<string>();
    for (const toolset of await this.store.listMcpToolsets()) {
      if ((toolset.projectId ?? DEFAULT_PROJECT_ID) !== projectId) continue;
      for (const member of toolset.members) if (member.kind === "server") ids.add(member.serverId);
    }
    return ids;
  }

  /** Writes a case's result once: a second write of the same case (another instance settled it) is dropped. */
  private async writeResult(
    jobId: string,
    fixture: { id: string; name: string },
    result: { status: "pass" | "fail" | "error" | "skipped"; executionId?: string; score?: Record<string, unknown>; output?: unknown; error?: string; durationMs?: number; recordingId?: string; verdict?: string; diff?: unknown; costUsd?: number | null }
  ): Promise<void> {
    const id = agentCaseResultId(jobId, fixture.id);
    try {
      await this.store.recordEvalResult({ id, runId: jobId, fixtureId: fixture.id, fixtureName: fixture.name, ...result, costUsd: result.costUsd ?? null });
    } catch (error) {
      if (await this.store.getEvalResult(jobId, id)) return;
      throw error;
    }
  }

  private summaryOf(total: number, results: EvalResultRecord[]): EvalRunSummary {
    const count = (status: string) => results.filter((result) => result.status === status).length;
    const pass = count("pass");
    const fail = count("fail");
    const error = count("error");
    const skipped = count("skipped");
    const scored = pass + fail + error;
    const totalDurationMs = results.reduce((sum, result) => sum + (result.durationMs ?? 0), 0);
    const flaky = results.filter((result) => {
      const repeats = (result.score as { repeats?: { flaky?: unknown } } | null)?.repeats;
      return repeats?.flaky === true;
    }).length;
    return {
      total,
      pass,
      fail,
      error,
      skipped,
      passRate: scored > 0 ? pass / scored : 0,
      totalTokenInput: 0,
      totalTokenOutput: 0,
      totalTokenTotal: 0,
      totalDurationMs,
      avgDurationMs: scored > 0 ? Math.round(totalDurationMs / scored) : 0,
      costUsd: round(results.reduce((sum, result) => sum + (result.costUsd ?? 0), 0)),
      judgeCostUsd: 0,
      ...(flaky > 0 ? { flaky } : {})
    };
  }

  private progressOf(total: number, results: EvalResultRecord[], running: number): EvalRunProgress {
    const count = (status: string) => results.filter((result) => result.status === status).length;
    return {
      total,
      done: results.length,
      running,
      pass: count("pass"),
      fail: count("fail"),
      error: count("error"),
      skipped: count("skipped"),
      spentUsd: round(results.reduce((sum, result) => sum + (result.costUsd ?? 0), 0)),
      updatedAt: this.nowIso()
    };
  }

  // ---------------------------------------------------------------------------
  // Stranded jobs
  // ---------------------------------------------------------------------------

  /**
   * Moves stranded agent jobs on, safe on every instance at once: expires idle replay runs whose tokens are gone (each
   * ended, and its hook fired, by one sweep only), then settles every running agent job (a case is scored once, a job
   * finalized once). Runs it expires go through `onRunEnded`: pass the app's one run-ended hook (the gateway's cassette
   * finalization, then this service's scoring), so no expiry skips either. Returns how many jobs its own settle pass
   * finalized (jobs the hook finished are not counted).
   */
  async settleStrandedJobs(onRunEnded: (run: AgentRunWithBodies, agent: ExternalAgent) => Promise<void> = async (run, agent) => await this.onRunEnded(run, agent)): Promise<number> {
    const now = (this.options.now ?? Date.now)();
    let finalized = 0;
    await expireIdleAgentRuns(
      {
        store: this.store,
        onRunEnded,
        ...(this.options.log ? { log: this.options.log } : {})
      },
      { idleBefore: new Date(now - this.options.idleMs).toISOString(), now: new Date(now).toISOString() }
    );
    const pageSize = Math.max(1, this.options.settlePageSize ?? SETTLE_JOBS_PAGE);
    for (const agent of await this.store.listExternalAgents()) {
      // Jobs left running stay in the list, so the next page starts after them (as recoverInterrupted pages).
      let kept = 0;
      for (;;) {
        const jobs = await this.store.listEvalRuns({ agentId: agent.id, kind: "replay", statuses: ["queued", "running"], limit: pageSize, offset: kept });
        for (const job of jobs) {
          let done = false;
          try {
            // Counted only by the call whose finalize moved the job (the store's `onlyFrom`).
            done = await this.settleJob(job.id);
            if (done) finalized += 1;
          } catch (error) {
            this.options.log?.warn({ jobId: job.id, err: error instanceof Error ? error.message : String(error) }, "Could not settle an agent replay job");
          }
          if (!done) {
            const after = await this.store.getEvalRun(job.id);
            if (after && (after.status === "queued" || after.status === "running")) kept += 1;
          }
        }
        if (jobs.length < pageSize) break;
      }
    }
    return finalized;
  }

  // ---------------------------------------------------------------------------
  // Views
  // ---------------------------------------------------------------------------

  /** A job's results with each case's attempts (`agent`), outputs only when `withOutputs`. */
  async resultsOf(jobId: string, withOutputs: boolean): Promise<Array<EvalCaseResult & { agent: AgentCaseDiff | null; output?: unknown }>> {
    const results: Array<EvalCaseResult & { agent: AgentCaseDiff | null; output?: unknown }> = [];
    for (const row of await this.store.listEvalResults(jobId)) {
      const detail = await this.store.getEvalResult(jobId, row.id);
      const diff = detail?.diff && typeof detail.diff === "object" && (detail.diff as { kind?: unknown }).kind === "agent" ? (detail.diff as AgentCaseDiff) : null;
      const score = row.score as { pass?: unknown; details?: unknown; repeats?: unknown } | null;
      results.push({
        id: row.id,
        runId: row.runId,
        fixtureId: row.fixtureId,
        fixtureName: row.fixtureName,
        recordingId: row.recordingId,
        status: row.status,
        executionId: row.executionId,
        score: score ? { pass: Boolean(score.pass), details: Array.isArray(score.details) ? (score.details as EvalScoreDetail[]) : [] } : null,
        error: row.error,
        durationMs: row.durationMs,
        tokenInput: row.tokenInput,
        tokenOutput: row.tokenOutput,
        tokenTotal: row.tokenTotal,
        costUsd: row.costUsd,
        verdict: (row.verdict as EvalCaseResult["verdict"]) ?? null,
        ...(score?.repeats && typeof score.repeats === "object" ? { repeats: score.repeats as EvalCaseResult["repeats"] } : {}),
        agent: diff,
        ...(withOutputs ? { output: row.output } : {})
      });
    }
    return results;
  }
}
