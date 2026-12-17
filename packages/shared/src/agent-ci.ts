import { z } from "zod";
import { evalScorerListSchema, type EvalCaseResult, type EvalRunView, type EvalScorerSpec } from "./evals";
import type { AgentRun } from "./external-agent";
import {
  AGENT_RUN_LABEL_MAX,
  AGENT_RUN_TOKEN_MAX_TTL_SECONDS,
  AGENT_RUN_TOKEN_MIN_TTL_SECONDS
} from "./external-agent";
import { REPLAY_AGGREGATE_RULES, REPLAY_MCP_MODES, REPLAY_REPEATS_MAX } from "./replay";

/**
 * CI for any agent (Phase 0) — golden runs, golden sets and replay jobs of external agents.
 *
 * A finished record run with a cassette is saved as a golden run (`replay_recordings`, subject `agent`) and joins a
 * golden set of the agent (`eval_datasets`, subject `agent`). A replay job (`eval_runs` kind `replay`, subject
 * `agent`) opens one replay run and run token per case and repeat; the CLI runs the agent once per token and ends each
 * run with its exit code and output. Each case is scored when its runs have ended.
 *
 * Default verdict of a case: pass when the agent exited 0, called the same tools (server and tool names, in order;
 * arguments are not compared) as the golden run, and every tool call was answered from the golden run's cassette.
 * A call the cassette could not answer in strict mode, a golden run without a cassette, or a run that never ended makes
 * the case inconclusive.
 */

/** The golden set a "Save as golden" lands in when the request names none. */
export const AGENT_DEFAULT_GOLDEN_SET_NAME = "Golden runs";

/**
 * A call of a replay run the golden run's cassette had no answer for: the gateway writes its `mcp_tool_calls` row
 * (tagged with the run) with `ok: false` and an `error` starting with this prefix, and a cassette entry with the same
 * error on the run's own cassette, whose `gatewayRun.replay.misses` counts them. Any miss in strict mode makes the case
 * inconclusive.
 */
export const AGENT_REPLAY_MISS_ERROR_PREFIX = "Replay miss:";

/** Whether a tool call's error marks a replay miss. */
export function isAgentReplayMissError(error: string | null | undefined): boolean {
  return typeof error === "string" && error.startsWith(AGENT_REPLAY_MISS_ERROR_PREFIX);
}

/** The id of the cassette the gateway writes a run's own calls to (record and replay runs alike). */
export function agentRunCassetteId(runId: string): string {
  return `mcpcas_run_${runId}`;
}

/**
 * The default verdict of every agent replay case (D4): the run ends as the golden run did (exit 0 for a golden run that
 * succeeded) and calls the same tools in the same order. Scorers a case or a job names are added to these, never in
 * their place. The `status` check expects the golden run's own status (see `agentDefaultScorers`).
 */
export const AGENT_DEFAULT_SCORERS: EvalScorerSpec[] = [
  { type: "status", expect: "success" },
  { type: "tool_sequence", mode: "exact", args: "ignore" }
];

/** The longest a replay job waits for one run of the agent, as the CLI's `--timeout` (seconds). */
export const AGENT_REPLAY_TIMEOUT_MAX_SECONDS = 24 * 3600;

/** Body of `POST /api/agent-runs/:id/golden`. */
export const agentGoldenCreateSchema = z
  .object({
    /** The golden run's name. Absent: the run's label, else its start time. */
    name: z.string().trim().min(1).max(200).optional(),
    notes: z.string().trim().max(2000).optional(),
    /** The agent's golden set to add the case to. Absent: the set named `setName` (made when missing). */
    setId: z.string().trim().min(1).max(200).optional(),
    /** Absent: AGENT_DEFAULT_GOLDEN_SET_NAME. */
    setName: z.string().trim().min(1).max(200).optional(),
    /** More checks for this case (opt-in), added to the default verdict and to the job's. */
    scorers: evalScorerListSchema.optional(),
    /**
     * Save a run that failed (a non-zero exit code). Replays of such a golden run then expect the same failure.
     * Absent or false: a failed run is refused (409 `run_failed`).
     */
    allowFailed: z.boolean().optional()
  })
  .strict()
  .refine((value) => !(value.setId && value.setName), { message: "Name setId or setName, not both" });
export type AgentGoldenCreateInput = z.infer<typeof agentGoldenCreateSchema>;

/** Body of `POST /api/agent-golden-sets/:id/replay-jobs`. */
export const agentReplayJobCreateSchema = z
  .object({
    /** How the gateway answers tool calls from the cassette: `strict` (default) or `lenient`. */
    mcpMode: z.enum(REPLAY_MCP_MODES).optional(),
    repeats: z.number().int().min(1).max(REPLAY_REPEATS_MAX).optional(),
    aggregate: z.enum(REPLAY_AGGREGATE_RULES).optional(),
    /** The job stops once its runs and judges spent this much (USD). 0: no cap. */
    maxCostUsd: z.number().min(0).max(1e6).optional(),
    /** How long the CLI lets one run of the agent take; also stretches the run tokens' lifetime. */
    timeoutSeconds: z.number().int().min(1).max(AGENT_REPLAY_TIMEOUT_MAX_SECONDS).optional(),
    /** More checks for every case (opt-in), added to the default verdict. */
    scorers: evalScorerListSchema.optional(),
    /** A build label (git SHA, tag) put on every replay run. */
    label: z.string().trim().min(1).max(AGENT_RUN_LABEL_MAX).optional(),
    /** Which linked client the run tokens act as; required only when the agent has several. */
    clientId: z.string().trim().min(1).max(200).optional(),
    /** How long each run token works. Absent: long enough for every run at `timeoutSeconds`. */
    ttlSeconds: z.number().int().min(AGENT_RUN_TOKEN_MIN_TTL_SECONDS).max(AGENT_RUN_TOKEN_MAX_TTL_SECONDS).optional()
  })
  .strict();
export type AgentReplayJobCreateInput = z.infer<typeof agentReplayJobCreateSchema>;

/** An agent's golden set as the agent routes list it. */
export interface AgentGoldenSet {
  id: string;
  agentId: string;
  name: string;
  description: string | null;
  cases: number;
  createdBy: string | null;
  createdAt: string;
}

/** One case of an agent golden set. */
export interface AgentGoldenCase {
  id: string;
  name: string;
  recordingId: string | null;
  /** The tools the golden run called, in order (`server/tool`, the server by id). */
  toolSequence: string[];
  /** Display names of the servers in `toolSequence`, by id (absent when the server is not known by name). */
  serverLabels: Record<string, string>;
  sourceRunId: string | null;
  sourceStatus: string | null;
  scorers: EvalScorerSpec[] | null;
  createdAt: string;
}

export interface AgentGoldenSetDetail extends AgentGoldenSet {
  items: AgentGoldenCase[];
}

/** Answer of `POST /api/agent-runs/:id/golden`. */
export interface AgentGoldenCreateResponse {
  recordingId: string;
  set: AgentGoldenSet;
  caseId: string;
  /** The golden set was made by this request. */
  setCreated: boolean;
}

/** One run of a replay job for the CLI to drive: the agent runs once with this token and this input. */
export interface AgentReplayRunTicket {
  caseId: string;
  caseName: string;
  repeatIndex: number;
  run: AgentRun;
  /** The run token (`l2m_run_...`), shown once. */
  token: string;
  tokenExpiresAt: string;
  input: unknown;
}

/** Answer of `POST /api/agent-golden-sets/:id/replay-jobs`. */
export interface AgentReplayJobStartResponse {
  job: EvalRunView;
  /** One per case and repeat, in case order; cases that could not run (no golden run, no cassette) have none. */
  runs: AgentReplayRunTicket[];
  /** Things the CLI should say before it starts, such as a client that expires before the job could end. */
  warnings: string[];
}

/** Answer of `POST /api/agent-replay-jobs/:id/runs/:runId/start`: the job's run tokens now last until this time. */
export interface AgentReplayRunStartResponse {
  tokenExpiresAt: string;
  warnings: string[];
}

/** Answer of `GET /api/agents/:id/toolsets`: the toolsets a run of the agent can call, through the client it would use. */
export interface AgentToolsetsResponse {
  clientId: string;
  toolsets: Array<{ id: string; slug: string; name: string }>;
}

/** Answer of `GET /api/agent-replay-jobs/:id` (the same shape as a workflow replay job's). */
export interface AgentReplayJobView {
  run: EvalRunView & { results: EvalCaseResult[] };
}

/** The `server/tool` names of a tool call list, for timelines and diffs. */
export function agentToolSequence(calls: ReadonlyArray<{ server: string; tool: string }>): string[] {
  return calls.map((call) => `${call.server}/${call.tool}`);
}

/** `server/tool` with the server's display name when known (`labels` by server id). */
export function agentToolLabel(entry: string, labels: Readonly<Record<string, string>> | null | undefined): string {
  const slash = entry.indexOf("/");
  if (slash <= 0 || !labels) return entry;
  const label = labels[entry.slice(0, slash)];
  return label ? `${label}/${entry.slice(slash + 1)}` : entry;
}

/**
 * Says exactly how a run's tool calls differ from the golden run's (`server/tool` lists, in call order): the calls it
 * did not make, the calls the golden run never made, and the calls both made but in a different order. Empty when the
 * lists are equal.
 */
export function describeAgentToolSequenceDiff(golden: readonly string[], got: readonly string[], labels?: Readonly<Record<string, string>> | null): string {
  if (golden.length === got.length && golden.every((entry, index) => entry === got[index])) return "";
  const show = (entry: string) => agentToolLabel(entry, labels);
  const count = (list: readonly string[]) => {
    const counts = new Map<string, number>();
    for (const entry of list) counts.set(entry, (counts.get(entry) ?? 0) + 1);
    return counts;
  };
  const goldenCounts = count(golden);
  const gotCounts = count(got);
  const missing: string[] = [];
  const extra: string[] = [];
  for (const [entry, times] of goldenCounts) for (let i = gotCounts.get(entry) ?? 0; i < times; i += 1) missing.push(entry);
  for (const [entry, times] of gotCounts) for (let i = goldenCounts.get(entry) ?? 0; i < times; i += 1) extra.push(entry);
  // The calls both runs made, each list in its own order; those outside their longest common order are out of order.
  const keep = (list: readonly string[], drop: string[]) => {
    const left = count(drop);
    return list.filter((entry) => {
      const n = left.get(entry) ?? 0;
      if (n > 0) {
        left.set(entry, n - 1);
        return false;
      }
      return true;
    });
  };
  const goldenCommon = keep(golden, missing);
  const gotCommon = keep(got, extra);
  const lcs: number[][] = Array.from({ length: goldenCommon.length + 1 }, () => new Array<number>(gotCommon.length + 1).fill(0));
  for (let i = goldenCommon.length - 1; i >= 0; i -= 1) {
    for (let j = gotCommon.length - 1; j >= 0; j -= 1) {
      lcs[i]![j] = goldenCommon[i] === gotCommon[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
    }
  }
  const outOfOrder: string[] = [];
  for (let i = 0, j = 0; j < gotCommon.length; ) {
    if (i < goldenCommon.length && goldenCommon[i] === gotCommon[j]) {
      i += 1;
      j += 1;
    } else if (i < goldenCommon.length && lcs[i + 1]![j]! >= lcs[i]![j + 1]!) {
      i += 1;
    } else {
      outOfOrder.push(gotCommon[j]!);
      j += 1;
    }
  }
  const list = (entries: string[]) => entries.map(show).join(", ");
  const parts: string[] = [];
  if (missing.length > 0) parts.push(`not called: ${list(missing)}`);
  if (extra.length > 0) parts.push(`not in the golden run: ${list(extra)}`);
  if (outOfOrder.length > 0) parts.push(`${missing.length === 0 && extra.length === 0 ? "same calls in a different order" : "in a different order"}: ${list(outOfOrder)}`);
  const sequence = (entries: readonly string[]) => (entries.length > 0 ? entries.map(show).join(" > ") : "no tool calls");
  return `${parts.join("; ")} (golden run: ${sequence(golden)}; this run: ${sequence(got)})`;
}

/** One tool call of an agent run, as `GET /api/agent-runs/:id/tool-calls` lists it (oldest first, no arguments). */
export interface AgentRunToolCallView {
  id: string;
  server: string;
  /** The server's display name, when known. */
  serverLabel: string | null;
  toolName: string;
  startedAt: string;
  durationMs: number | null;
  ok: boolean;
  error: string | null;
  /** A replay call the golden run's cassette had no answer for. */
  replayMiss: boolean;
}
