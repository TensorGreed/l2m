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
 * Until the merge, the cassette is the stored row alone, and the counter stands in as the cassette's
 * `gatewayRun.replay.misses` (s2's counter is never lower). Scoring also counts the miss rows and miss entries.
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
export async function agentRunReplayMisses(store: Store, runId: string): Promise<number> {
  const cassette = await agentRunOwnCassette(store, { id: runId });
  const replay = (cassette as { gatewayRun?: { replay?: { misses?: unknown } } } | null)?.gatewayRun?.replay;
  const misses = Number(replay?.misses ?? 0);
  return Number.isFinite(misses) && misses > 0 ? misses : 0;
}
