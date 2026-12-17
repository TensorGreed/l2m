/**
 * v86 — CI for any agent: the cassette the MCP gateway keeps for an agent run, written call by call. Both stores run
 * this SQL through the SCIM executor (`?` placeholders; Postgres numbers them), so they cannot drift.
 *
 * Any instance may answer the next call of a run, so the cassette is never held in instance memory: each call reads
 * the stored cassette, adds its entry and writes it back only if nobody wrote in between (compare-and-set on the whole
 * stored text). A writer that lost the race reads again and retries. The row is an ordinary `mcp_cassettes` row
 * (source `gateway`, `execution_id` = the run id, `project_id` = the agent's), so retention, legal holds and
 * data-subject requests cover it like any other cassette.
 */
import type { McpCassette } from "@ai-orchestrator/shared";
import type { ScimSqlExecutor } from "./scim-store.js";

/** A run's stored cassette: the text it was read as (the compare-and-set token) and its parsed form. */
export interface AgentRunCassetteSnapshot {
  id: string;
  text: string;
  cassette: McpCassette;
}

export interface AgentRunCassetteWrite {
  /** The cassette row's id (one per run). */
  id: string;
  runId: string;
  projectId: string | null;
  /** The text last read, or null when the row did not exist yet. */
  previousText: string | null;
  cassette: McpCassette;
  now: string;
}

export interface AgentRunCassetteStore {
  /** The cassette the gateway keeps for a run (by its row id), or null. */
  readAgentRunCassette(id: string): Promise<AgentRunCassetteSnapshot | null>;
  /**
   * Writes the run's cassette only if the stored text is still `previousText` (or, with null, only if the row does not
   * exist yet). False when another writer came first: read again and retry.
   */
  writeAgentRunCassette(input: AgentRunCassetteWrite): Promise<boolean>;
}

export function createAgentRunCassetteSqlStore(db: ScimSqlExecutor): AgentRunCassetteStore {
  return {
    async readAgentRunCassette(id) {
      const [row] = await db.all(`SELECT id, cassette_json FROM mcp_cassettes WHERE id = ? AND source = 'gateway'`, [id]);
      if (!row || typeof row.cassette_json !== "string") return null;
      try {
        return { id, text: row.cassette_json, cassette: JSON.parse(row.cassette_json) as McpCassette };
      } catch {
        return null;
      }
    },

    async writeAgentRunCassette(input) {
      const { cassette } = input;
      const text = JSON.stringify(cassette);
      const counts = [cassette.entries.length, cassette.servers.length, cassette.bytes, cassette.truncated ? 1 : 0];
      if (input.previousText === null) {
        const inserted = await db.run(
          `INSERT INTO mcp_cassettes (
             id, execution_id, workflow_id, workflow_name, project_id, source, eval_run_id, fixture_id,
             call_count, server_count, bytes, truncated, cassette_json, created_at, created_by
           ) VALUES (?, ?, NULL, NULL, ?, 'gateway', NULL, NULL, ?, ?, ?, ?, ?, ?, NULL)
           ON CONFLICT (id) DO NOTHING`,
          [input.id, input.runId, input.projectId, ...counts, text, input.now]
        );
        return inserted > 0;
      }
      const updated = await db.run(
        `UPDATE mcp_cassettes SET call_count = ?, server_count = ?, bytes = ?, truncated = ?, cassette_json = ?
          WHERE id = ? AND source = 'gateway' AND cassette_json = ?`,
        [...counts, text, input.id, input.previousText]
      );
      return updated > 0;
    }
  };
}
