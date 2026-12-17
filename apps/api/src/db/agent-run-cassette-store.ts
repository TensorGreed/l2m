/**
 * v86 — CI for any agent: the cassette the MCP gateway keeps for an agent run, written call by call. Both stores run
 * this SQL through the SCIM executor (`?` placeholders; Postgres numbers them), so they cannot drift.
 *
 * Any instance may answer the next call of a run, so nothing about a run is held in instance memory, and every write
 * is one row or one counter (O(1) per call, however long the run):
 * - each recorded call is one row of `agent_run_cassette_entries`, keyed by (run_id, call_seq). The seq is taken from the
 *   run row's `cassette_seq` in the same transaction, together with the byte count, under the run's limits: a call
 *   past them marks the run truncated instead (`truncated`, which never reverts);
 * - a replay run's answers taken per recorded call (its cursors) are rows of `agent_run_replay_cursors`, one per call
 *   the golden cassette has (so bounded by it), and its counts (`replay_answered`, `replay_matched`, `replay_reused`,
 *   `replay_misses`) are counters on the run row;
 * - when the run ends (or expires), `finalizeAgentRunCassette` turns the rows into one ordinary `mcp_cassettes` row
 *   (`mcpcas_run_<runId>`, source `gateway`, execution_id = the run id, project_id = the agent's) and deletes them, in
 *   one transaction. `cassette_finalized` on the run row closes the run's cassette first: a later write is refused, and
 *   the caller marks the run truncated. `cassette_assembled` is set once the cassette is stored (or there was nothing to
 *   store); until then the gateway's repair sweep retries, whatever step failed.
 */
import type { McpCassette } from "@ai-orchestrator/shared";
import type { ScimSqlExecutor } from "./scim-store.js";

/** A run's cassette counters (on its `agent_runs` row). */
export interface AgentRunCassetteState {
  /** Entries written (the last seq taken). */
  calls: number;
  bytes: number;
  truncated: boolean;
  finalized: boolean;
  /** Replay runs: calls answered, by outcome. */
  replayAnswered: number;
  replayMatched: number;
  replayReused: number;
  replayMisses: number;
}

/** One stored entry: the entry (without its seq) and the server it was filed under, as JSON. */
export interface AgentRunCassetteEntryRow {
  seq: number;
  entryJson: string;
  serverJson: string;
  missReason: string | null;
}

export type AgentRunCassetteAppend = "added" | "full" | "finalized" | "no_run";

export interface AgentRunCassetteStore {
  /**
   * Adds one entry to a run's cassette, under its limits: `added`; `full` (past `maxCalls` / `maxBytes`, or already
   * truncated: the run is marked truncated); `finalized` (the cassette was already assembled); `no_run`.
   */
  appendAgentRunCassetteEntry(input: {
    runId: string;
    entryJson: string;
    serverJson: string;
    /** The bytes the entry counts for against `maxBytes`. */
    bytes: number;
    /** A replay miss: counted in `replay_misses` in the same transaction as the entry (or alone, when not written). */
    missReason: string | null;
    maxCalls: number;
    maxBytes: number;
  }): Promise<AgentRunCassetteAppend>;
  /** Marks the run truncated (its cassette lacks a call). With `cassetteId`, the assembled cassette row too. */
  markAgentRunCassetteTruncated(runId: string, cassetteId?: string): Promise<void>;
  /** Takes one of a replay run's at most `max` answers; false past it or once the run's cassette was assembled. */
  takeAgentRunReplayAnswer(runId: string, max: number): Promise<boolean>;
  /** Counts one answer of a replay run. */
  countAgentRunReplayAnswer(runId: string, outcome: "matched" | "reused" | "miss"): Promise<void>;
  /**
   * Takes the next recorded answer of one call (its match key) for a replay run: the number of answers of that key
   * taken so far, this one included. Null once the run's cassette was assembled.
   */
  takeAgentRunReplayCursor(runId: string, matchKey: string): Promise<number | null>;
  readAgentRunCassetteState(runId: string): Promise<AgentRunCassetteState | null>;
  listAgentRunCassetteEntries(runId: string): Promise<AgentRunCassetteEntryRow[]>;
  listAgentRunReplayCursors(runId: string): Promise<Record<string, number>>;
  /** Closes the run's cassette to further writes (idempotent). False when the run does not exist. */
  closeAgentRunCassette(runId: string): Promise<boolean>;
  /**
   * Stores the assembled cassette (once: false when it already exists) and deletes the run's entry and cursor rows, in
   * one transaction; points the run at it unless the run already names a cassette.
   */
  finalizeAgentRunCassette(input: { runId: string; cassetteId: string; projectId: string | null; cassette: McpCassette; now: string }): Promise<boolean>;
  /** Whether the assembled cassette row exists. */
  agentRunCassetteExists(cassetteId: string): Promise<boolean>;
  /** The run's cassette was assembled, or there was nothing to assemble: the repair sweep leaves it alone. */
  markAgentRunCassetteAssembled(runId: string): Promise<void>;
  /**
   * Runs that ended before `endedBefore` whose cassette was never assembled (a finalize that never ran, or failed at
   * any step), oldest first. Served by idx_agent_runs_unassembled.
   */
  listUnfinalizedAgentRuns(input: { endedBefore: string; limit: number }): Promise<string[]>;
  /** Deletes entry and cursor rows whose run no longer exists or whose cassette was already assembled. */
  pruneOrphanAgentRunCassetteRows(): Promise<number>;
  /** Whether any client link records runs (the gateway skips run-key lookups while none does). */
  anyRecordingAgentLink(): Promise<boolean>;
}

type Row = Record<string, unknown>;
const num = (value: unknown): number => Number(value ?? 0);

function stateFromRow(row: Row): AgentRunCassetteState {
  return {
    calls: num(row.cassette_seq),
    bytes: num(row.cassette_bytes),
    truncated: num(row.truncated) === 1,
    finalized: num(row.cassette_finalized) === 1,
    replayAnswered: num(row.replay_answered),
    replayMatched: num(row.replay_matched),
    replayReused: num(row.replay_reused),
    replayMisses: num(row.replay_misses)
  };
}

const OUTCOME_COLUMN = { matched: "replay_matched", reused: "replay_reused", miss: "replay_misses" } as const;

export function createAgentRunCassetteSqlStore(db: ScimSqlExecutor): AgentRunCassetteStore {
  const readState = async (runId: string): Promise<AgentRunCassetteState | null> => {
    const [row] = await db.all(
      `SELECT cassette_seq, cassette_bytes, truncated, cassette_finalized, replay_answered, replay_matched, replay_reused, replay_misses
         FROM agent_runs WHERE id = ?`,
      [runId]
    );
    return row ? stateFromRow(row) : null;
  };

  return {
    async appendAgentRunCassetteEntry(input) {
      // One transaction: the seq and the bytes are taken under the limits, and the entry is stored with that seq.
      const [taken = 0] = await db.batch([
        {
          sql: `UPDATE agent_runs SET cassette_seq = cassette_seq + 1, cassette_bytes = cassette_bytes + ?
                 WHERE id = ? AND cassette_finalized = 0 AND truncated = 0 AND cassette_seq < ? AND cassette_bytes + ? <= ?`,
          params: [input.bytes, input.runId, input.maxCalls, input.bytes, input.maxBytes],
          stopUnlessChanged: true
        },
        {
          sql: `INSERT INTO agent_run_cassette_entries (run_id, call_seq, server_json, entry_json, miss_reason)
                SELECT id, cassette_seq, ?, ?, ? FROM agent_runs WHERE id = ?`,
          params: [input.serverJson, input.entryJson, input.missReason, input.runId]
        },
        ...(input.missReason !== null ? [{ sql: `UPDATE agent_runs SET replay_misses = replay_misses + 1 WHERE id = ?`, params: [input.runId] }] : [])
      ]);
      if (taken > 0) return "added";
      // Not written: the miss still counts, with the run marked truncated in the same statement.
      const counted = input.missReason !== null ? ", replay_misses = replay_misses + 1" : "";
      const state = await readState(input.runId);
      if (!state) return "no_run";
      await db.run(`UPDATE agent_runs SET truncated = 1${counted} WHERE id = ?`, [input.runId]);
      return state.finalized ? "finalized" : "full";
    },

    async markAgentRunCassetteTruncated(runId, cassetteId) {
      await db.run(`UPDATE agent_runs SET truncated = 1 WHERE id = ?`, [runId]);
      if (!cassetteId) return;
      // The assembled cassette says so too (in its JSON as well): rare, once per late call at most.
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const [row] = await db.all(`SELECT cassette_json FROM mcp_cassettes WHERE id = ? AND source = 'gateway'`, [cassetteId]);
        if (!row || typeof row.cassette_json !== "string") return;
        let cassette: McpCassette;
        try {
          cassette = JSON.parse(row.cassette_json) as McpCassette;
        } catch {
          return;
        }
        if (cassette.truncated) return;
        cassette.truncated = true;
        const changed = await db.run(`UPDATE mcp_cassettes SET truncated = 1, cassette_json = ? WHERE id = ? AND cassette_json = ?`, [
          JSON.stringify(cassette),
          cassetteId,
          row.cassette_json
        ]);
        if (changed > 0) return;
      }
      await db.run(`UPDATE mcp_cassettes SET truncated = 1 WHERE id = ?`, [cassetteId]);
    },

    async takeAgentRunReplayAnswer(runId, max) {
      const changed = await db.run(
        `UPDATE agent_runs SET replay_answered = replay_answered + 1
          WHERE id = ? AND cassette_finalized = 0 AND replay_answered < ?`,
        [runId, max]
      );
      return changed > 0;
    },

    async countAgentRunReplayAnswer(runId, outcome) {
      const column = OUTCOME_COLUMN[outcome];
      await db.run(`UPDATE agent_runs SET ${column} = ${column} + 1 WHERE id = ?`, [runId]);
    },

    async takeAgentRunReplayCursor(runId, matchKey) {
      const rows = await db.all(
        `INSERT INTO agent_run_replay_cursors (run_id, match_key, taken)
         SELECT id, ?, 1 FROM agent_runs WHERE id = ? AND cassette_finalized = 0
         ON CONFLICT (run_id, match_key) DO UPDATE SET taken = agent_run_replay_cursors.taken + 1
         RETURNING taken`,
        [matchKey, runId]
      );
      return rows[0] ? num(rows[0].taken) : null;
    },

    readAgentRunCassetteState: readState,

    async listAgentRunCassetteEntries(runId) {
      const rows = await db.all(`SELECT call_seq, server_json, entry_json, miss_reason FROM agent_run_cassette_entries WHERE run_id = ? ORDER BY call_seq`, [runId]);
      return rows.map((row) => ({
        seq: num(row.call_seq),
        serverJson: String(row.server_json ?? ""),
        entryJson: String(row.entry_json ?? ""),
        missReason: row.miss_reason === null || row.miss_reason === undefined ? null : String(row.miss_reason)
      }));
    },

    async listAgentRunReplayCursors(runId) {
      const rows = await db.all(`SELECT match_key, taken FROM agent_run_replay_cursors WHERE run_id = ?`, [runId]);
      const out: Record<string, number> = {};
      for (const row of rows) out[String(row.match_key)] = num(row.taken);
      return out;
    },

    async closeAgentRunCassette(runId) {
      // Waits for any write of the run in flight (it holds the run row) and closes the cassette after it.
      await db.run(`UPDATE agent_runs SET cassette_finalized = 1 WHERE id = ? AND cassette_finalized = 0`, [runId]);
      return (await readState(runId)) !== null;
    },

    async finalizeAgentRunCassette(input) {
      const { cassette } = input;
      const [stored = 0] = await db.batch([
        {
          sql: `INSERT INTO mcp_cassettes (
                  id, execution_id, workflow_id, workflow_name, project_id, source, eval_run_id, fixture_id,
                  call_count, server_count, bytes, truncated, cassette_json, created_at, created_by
                ) VALUES (?, ?, NULL, NULL, ?, 'gateway', NULL, NULL, ?, ?, ?, ?, ?, ?, NULL)
                ON CONFLICT (id) DO NOTHING`,
          params: [
            input.cassetteId,
            input.runId,
            input.projectId,
            cassette.entries.length,
            cassette.servers.length,
            cassette.bytes,
            cassette.truncated ? 1 : 0,
            JSON.stringify(cassette),
            input.now
          ],
          stopUnlessChanged: true
        },
        { sql: `DELETE FROM agent_run_cassette_entries WHERE run_id = ?`, params: [input.runId] },
        { sql: `DELETE FROM agent_run_replay_cursors WHERE run_id = ?`, params: [input.runId] },
        {
          sql: `UPDATE agent_runs SET cassette_id = COALESCE(cassette_id, ?), cassette_assembled = 1,
                       truncated = CASE WHEN CAST(? AS INTEGER) = 1 THEN 1 ELSE truncated END WHERE id = ?`,
          params: [input.cassetteId, cassette.truncated ? 1 : 0, input.runId]
        }
      ]);
      return stored > 0;
    },

    async agentRunCassetteExists(cassetteId) {
      return (await db.all(`SELECT 1 AS one FROM mcp_cassettes WHERE id = ?`, [cassetteId])).length > 0;
    },

    async markAgentRunCassetteAssembled(runId) {
      await db.run(`UPDATE agent_runs SET cassette_assembled = 1 WHERE id = ? AND cassette_assembled = 0`, [runId]);
    },

    async listUnfinalizedAgentRuns(input) {
      const limit = Math.max(1, Math.min(500, Math.floor(input.limit)));
      const rows = await db.all(
        `SELECT id FROM agent_runs WHERE cassette_assembled = 0 AND status <> 'running' AND ended_at < ? ORDER BY ended_at LIMIT ${limit}`,
        [input.endedBefore]
      );
      return rows.map((row) => String(row.id));
    },

    async pruneOrphanAgentRunCassetteRows() {
      // Rows of a deleted run, and rows written after the run's cassette was assembled (a cursor taken by a call that
      // raced the finalize; entries cannot: they take the run row first).
      const orphan = (table: string) =>
        `DELETE FROM ${table} WHERE NOT EXISTS (SELECT 1 FROM agent_runs r WHERE r.id = ${table}.run_id)
            OR EXISTS (SELECT 1 FROM mcp_cassettes c WHERE c.id = 'mcpcas_run_' || ${table}.run_id)`;
      return (await db.run(orphan("agent_run_cassette_entries"))) + (await db.run(orphan("agent_run_replay_cursors")));
    },

    async anyRecordingAgentLink() {
      return (await db.all(`SELECT 1 AS one FROM external_agent_clients WHERE record_runs = 1 LIMIT 1`)).length > 0;
    }
  };
}
