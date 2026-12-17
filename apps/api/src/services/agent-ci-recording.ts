/**
 * What agent CI reads from the MCP gateway's per-run recording (services/agent-run-recording.ts): a run's own cassette
 * (assembled, or built from the per-call rows still held) and its live replay miss counter.
 */
import type { AgentRun, McpCassette } from "@ai-orchestrator/shared";
import type { Store } from "../db/store.js";
import { assembleAgentRunCassette, readAgentRunReplayMisses } from "./agent-run-recording.js";

export async function agentRunOwnCassette(store: Store, run: AgentRun): Promise<McpCassette | null> {
  return await assembleAgentRunCassette(store, run);
}

export async function agentRunReplayMisses(store: Store, runId: string): Promise<number> {
  return await readAgentRunReplayMisses(store, runId);
}
