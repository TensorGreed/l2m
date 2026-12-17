/**
 * MERGE ADAPTERS (lane s2). What agent CI reads from the MCP gateway's per-run recording, behind two functions so the
 * merge swaps their bodies only. s2's `services/agent-run-recording.ts` exports the real ones:
 *
 *   agentRunOwnCassette(store, run)  ->  assembleAgentRunCassette(store, run)
 *       The run's own gateway cassette: the assembled `mcpcas_run_<runId>` row once the run is finalized, else built
 *       from the per-call rows still held (a run that ended but was not finalized yet). Null with nothing on it.
 *   agentRunReplayMisses(store, runId)  ->  readAgentRunReplayMisses(store, runId)
 *       The run's live miss counter (the run row's `replay_misses`).
 *
 * Until the merge, the cassette is the stored row alone and the counter is not there (0): scoring also counts the
 * misses on the cassette and on the run's tool-call rows, so it is correct either way.
 */
import { agentRunCassetteId, type AgentRun, type McpCassette } from "@ai-orchestrator/shared";
import type { Store } from "../db/store.js";

/** MERGE ADAPTER: becomes `assembleAgentRunCassette(store, run)` (agent-run-recording.ts, lane s2). */
export async function agentRunOwnCassette(store: Store, run: Pick<AgentRun, "id">): Promise<McpCassette | null> {
  const record = (await store.getMcpCassette(agentRunCassetteId(run.id))) ?? (await store.getMcpCassetteForExecution(run.id));
  // Only the gateway's recording of this very run.
  return record && record.source === "gateway" && record.executionId === run.id ? record.cassette : null;
}

/** MERGE ADAPTER: becomes `readAgentRunReplayMisses(store, runId)` (agent-run-recording.ts, lane s2). */
export async function agentRunReplayMisses(_store: Store, _runId: string): Promise<number> {
  return 0;
}
