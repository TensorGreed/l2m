/**
 * v86 — upgrading a database with golden sets, jobs, golden runs and gateway tool calls to external agents: every
 * existing row reads as a workflow's, exactly as before (no subject fields), the new tables start empty, and v86 down
 * drops only what it added. SQLite always; Postgres when TEST_POSTGRES_URL is set.
 */
import Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SqliteStore } from "./database.js";
import { MIGRATIONS, rollbackMigrations, runMigrations } from "./migrations.js";
import { createStore, postgresStoreConfig } from "./create-store.js";
import { PostgresStore } from "./postgres-store.js";
import type { Store } from "./store.js";
import { dropTestSchema, randomTestSchema, testPostgresPool, testPostgresSettings, testPostgresUrl } from "../test-support/test-store.js";

const V86 = MIGRATIONS.find((migration) => migration.description.startsWith("CI for any agent"))!.version;
const LATEST = Math.max(...MIGRATIONS.map((m) => m.version));
const BEFORE = Math.max(...MIGRATIONS.filter((m) => m.version < V86).map((m) => m.version));
const NOW = "2026-12-17T10:00:00.000Z";

let tempDir = "";

beforeAll(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "l2m-v86-"));
});

afterAll(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

async function seed(store: Store): Promise<void> {
  await store.createEvalDataset({ id: "set_keep", name: "Keep", projectId: "default", workflowId: "wf_keep" });
  await store.createEvalRun({ id: "job_keep", datasetId: "set_keep", workflowId: "wf_keep", kind: "replay" });
  await store.saveReplayRecording({
    id: "rec_keep",
    workflowId: "wf_keep",
    projectId: "default",
    name: "Kept run",
    notes: null,
    sourceExecutionId: null,
    sourceTriggerType: null,
    sourceStatus: "success",
    workflowHash: "h",
    workflowSavedVersion: null,
    capturedWorkflowJson: "{}",
    inputJson: null,
    nodeOutputsJson: "{}",
    factsJson: "{}",
    mcpCassetteJson: null,
    capabilities: { mcp: "none", models: "live", memory: "empty", workflowSource: "captured" },
    bytes: 2,
    truncated: false,
    createdAt: NOW,
    createdBy: null
  });
  await store.insertMcpToolCall({
    id: "call_keep",
    executionId: "gw",
    workflowId: "",
    nodeId: "",
    registryServerId: null,
    adapterId: "mock",
    toolName: "read",
    startedAt: NOW,
    durationMs: 1,
    ok: true,
    error: null,
    turnInputTokens: null,
    turnOutputTokens: null,
    estimatedCostUsd: null,
    source: "gateway",
    clientId: "c1"
  });
}

async function expectUpgraded(store: Store): Promise<void> {
  const set = await store.getEvalDataset("set_keep");
  expect(set).toMatchObject({ id: "set_keep", workflowId: "wf_keep" });
  expect(set).not.toHaveProperty("subjectKind");
  const job = await store.getEvalRun("job_keep");
  expect(job).toMatchObject({ id: "job_keep", workflowId: "wf_keep" });
  expect(job).not.toHaveProperty("subjectKind");
  const recording = await store.getReplayRecordingSummary("rec_keep");
  expect(recording).toMatchObject({ id: "rec_keep", workflowId: "wf_keep" });
  expect(recording).not.toHaveProperty("subjectKind");
  const call = (await store.listMcpToolCallsForClient("c1", NOW))[0];
  expect(call?.id).toBe("call_keep");
  expect(call).not.toHaveProperty("agentRunId");
  expect(await store.listExternalAgents()).toEqual([]);
  expect(await store.listEvalDatasets({ agentId: "any" })).toEqual([]);
  // The new tables work after the upgrade.
  await store.createExternalAgent({ id: "agt_1", name: "Agent", description: null, projectId: "default", createdBy: null, now: NOW });
  await store.createAgentRun({ id: "run_1", agentId: "agt_1", clientId: null, kind: "record", createdBy: null, now: NOW });
  expect((await store.listAgentRuns({ agentId: "agt_1" })).total).toBe(1);
}

describe("v86 on SQLite", () => {
  it("a database from before v86 gains the tables and the subject columns in place", async () => {
    const file = path.join(tempDir, "v85.db");
    const fresh = await SqliteStore.create(file);
    await seed(fresh);
    await fresh.close();

    const db = new Database(file);
    db.exec(`
      DROP TABLE agent_run_tokens;
      DROP TABLE agent_runs;
      DROP TABLE external_agent_clients;
      DROP TABLE external_agents;
      DROP INDEX idx_replay_recordings_agent;
      DROP INDEX idx_eval_datasets_agent;
      DROP INDEX idx_eval_runs_agent;
      DROP INDEX idx_mcp_tool_calls_agent_run;
      ALTER TABLE replay_recordings DROP COLUMN subject_kind;
      ALTER TABLE replay_recordings DROP COLUMN agent_id;
      ALTER TABLE eval_datasets DROP COLUMN subject_kind;
      ALTER TABLE eval_datasets DROP COLUMN agent_id;
      ALTER TABLE eval_runs DROP COLUMN subject_kind;
      ALTER TABLE eval_runs DROP COLUMN agent_id;
      ALTER TABLE mcp_tool_calls DROP COLUMN agent_run_id;
    `);
    db.close();

    const store = await createStore({ env: { DB_SQLITE_PATH: file } });
    try {
      await expectUpgraded(store);
    } finally {
      await store.close();
    }
    const after = new Database(file, { readonly: true });
    try {
      for (const index of ["idx_agent_runs_run_key", "idx_mcp_tool_calls_agent_run", "idx_eval_runs_agent"]) {
        expect(after.prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?`).get(index)).toBeTruthy();
      }
      expect(after.prepare(`SELECT subject_kind FROM eval_datasets WHERE id = 'set_keep'`).get()).toEqual({ subject_kind: "workflow" });
    } finally {
      after.close();
    }
  });
});

const postgresUrl = testPostgresUrl();

describe.skipIf(!postgresUrl)("v86 on Postgres", () => {
  async function chainVersion(pool: Pool): Promise<number> {
    const result = await pool.query<{ version: number }>(`SELECT COALESCE(MAX(version), 0)::int AS version FROM schema_migrations`);
    return result.rows[0].version;
  }

  it("a schema from before v86 with data migrates on boot; v86 down drops only what it added", async () => {
    const schema = randomTestSchema();
    const admin = testPostgresPool();
    await admin.query(`CREATE SCHEMA "${schema}"`);
    const pool = testPostgresPool(schema);
    const run = async (sql: string) => {
      await pool.query(sql);
    };
    const current = () => chainVersion(pool);
    const setApplied = async (version: number) => {
      await pool.query(`INSERT INTO schema_migrations (version) VALUES ($1) ON CONFLICT (version) DO NOTHING`, [version]);
    };
    const setRolledBack = async (version: number) => {
      await pool.query(`DELETE FROM schema_migrations WHERE version > $1`, [version]);
    };
    const added = async () =>
      Number(
        (
          await pool.query(
            `SELECT (SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = $1
                       AND table_name IN ('external_agents', 'external_agent_clients', 'agent_runs', 'agent_run_tokens'))
                  + (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = $1
                       AND ((table_name IN ('replay_recordings', 'eval_datasets', 'eval_runs') AND column_name IN ('subject_kind', 'agent_id'))
                         OR (table_name = 'mcp_tool_calls' AND column_name = 'agent_run_id'))) AS n`,
            [schema]
          )
        ).rows[0].n
      );
    try {
      await pool.query(`CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
      await runMigrations(run, current, setApplied);
      await rollbackMigrations(run, current, setRolledBack, BEFORE);
      expect(await added()).toBe(0);
      // Seed on the v85 schema directly: the v86 store would write the new columns.
      await pool.query(`INSERT INTO eval_datasets (id, name, project_id, workflow_id, created_at, updated_at) VALUES ('set_keep', 'Keep', 'default', 'wf_keep', $1, $1)`, [NOW]);
      await pool.query(`INSERT INTO eval_runs (id, dataset_id, workflow_id, status, started_at, kind) VALUES ('job_keep', 'set_keep', 'wf_keep', 'running', $1, 'replay')`, [NOW]);
      await pool.query(
        `INSERT INTO replay_recordings (id, workflow_id, project_id, name, source_status, workflow_hash, captured_workflow_json, node_outputs_json, facts_json,
           capabilities_json, bytes, truncated, created_at, status)
         VALUES ('rec_keep', 'wf_keep', 'default', 'Kept run', 'success', 'h', '{}', '{}', '{}', '{}', 2, 0, $1, 'golden')`,
        [NOW]
      );
      await pool.query(
        `INSERT INTO mcp_tool_calls (id, execution_id, workflow_id, node_id, adapter_id, tool_name, started_at, ok, source, client_id, created_at)
         VALUES ('call_keep', 'gw', '', '', 'mock', 'read', $1, 1, 'gateway', 'c1', $1)`,
        [NOW]
      );

      const store = await PostgresStore.create(postgresStoreConfig(testPostgresSettings(), { schema, maxConnections: 2 }));
      try {
        expect(await chainVersion(pool)).toBe(LATEST);
        expect(await added()).toBe(11);
        await expectUpgraded(store);
      } finally {
        await store.close();
      }
      await rollbackMigrations(run, current, setRolledBack, BEFORE);
      expect(await added()).toBe(0);
      expect((await pool.query(`SELECT COUNT(*)::int AS n FROM eval_datasets WHERE id = 'set_keep'`)).rows[0].n).toBe(1);
    } finally {
      await pool.end();
      await admin.end();
      await dropTestSchema(schema);
    }
  }, 180_000);
});
