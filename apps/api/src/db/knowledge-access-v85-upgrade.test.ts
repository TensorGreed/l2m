/**
 * v85 — upgrading a database with knowledge bases and runs to per-document access: every existing knowledge base
 * reads as `everyone` (nothing changes for its runs), the access and assigned-group tables and the run columns are
 * added, and v85 down drops only those. SQLite always; Postgres when TEST_POSTGRES_URL is set.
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

const V85 = MIGRATIONS.find((migration) => migration.description.startsWith("Per-document access for knowledge bases"))!.version;
const LATEST = Math.max(...MIGRATIONS.map((m) => m.version));
const BEFORE = Math.max(...MIGRATIONS.filter((m) => m.version < V85).map((m) => m.version));

let tempDir = "";

beforeAll(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "l2m-v85-"));
});

afterAll(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

async function seed(store: Store): Promise<void> {
  await store.createKnowledgeBase({ id: "kb-keep", name: "Keep", embedderId: "token-embedder" });
  await store.addKnowledgeBaseChunks({ knowledgeBaseId: "kb-keep", chunks: [{ id: "c1", sourceId: "s1", chunkIndex: 0, content: "kept text", vector: [1, 0] }] });
  await store.saveExecutionHistory({ id: "ex-keep", workflowId: "wf", status: "success", startedAt: new Date().toISOString() });
}

async function expectUpgraded(store: Store): Promise<void> {
  expect(await store.getKnowledgeBase("kb-keep")).toMatchObject({ documentAccess: "everyone", chunkCount: 1 });
  // An everyone knowledge base reads every chunk for any asker, as before.
  expect((await store.listKnowledgeBaseChunks("kb-keep", { accessKeys: ["everyone"] })).map((c) => c.id)).toEqual(["c1"]);
  expect(await store.getExecutionRetrieval("ex-keep")).toEqual({ askerJson: null, restrictedRead: false });
  expect(await store.listKnowledgeBaseSourceAccess("kb-keep")).toEqual([]);
  await store.setKnowledgeBaseSourceAccess({ knowledgeBaseId: "kb-keep", sourceId: "s1", keys: ["group:a"], origin: "manual" });
  await store.updateKnowledgeBase("kb-keep", { documentAccess: "per_document" });
  expect(await store.listKnowledgeBaseChunks("kb-keep", { accessKeys: ["everyone"] })).toEqual([]);
  await store.setRetrievalPrincipalGroups({ principal: "user:u1", groups: ["a"] });
  expect(await store.listRetrievalPrincipalGroups("user:u1")).toEqual(["a"]);
}

describe("v85 on SQLite", () => {
  it("a database from before v85 gains the mode, the tables and the run columns in place", async () => {
    const file = path.join(tempDir, "v84.db");
    const fresh = await SqliteStore.create(file);
    await seed(fresh);
    await fresh.close();

    const db = new Database(file);
    db.exec(`
      DROP TABLE knowledge_base_source_access;
      DROP TABLE retrieval_principal_groups;
      ALTER TABLE knowledge_bases DROP COLUMN document_access;
      ALTER TABLE execution_history DROP COLUMN retrieval_asker_json;
      ALTER TABLE execution_history DROP COLUMN restricted_read;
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
      expect(after.prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_kb_source_access_key'`).get()).toBeTruthy();
    } finally {
      after.close();
    }
  });
});

const postgresUrl = testPostgresUrl();

describe.skipIf(!postgresUrl)("v85 on Postgres", () => {
  async function chainVersion(pool: Pool): Promise<number> {
    const result = await pool.query<{ version: number }>(`SELECT COALESCE(MAX(version), 0)::int AS version FROM schema_migrations`);
    return result.rows[0].version;
  }

  it("a schema from before v85 with data migrates on boot; v85 down drops only what it added", async () => {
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
      Number((await pool.query(
        `SELECT (SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = $1 AND table_name IN ('knowledge_base_source_access', 'retrieval_principal_groups'))
              + (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = $1 AND ((table_name = 'knowledge_bases' AND column_name = 'document_access')
                   OR (table_name = 'execution_history' AND column_name IN ('retrieval_asker_json', 'restricted_read')))) AS n`,
        [schema]
      )).rows[0].n);
    try {
      await pool.query(`CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
      await runMigrations(run, current, setApplied);
      const seeded = await PostgresStore.create(postgresStoreConfig(testPostgresSettings(), { schema, maxConnections: 2 }));
      await seed(seeded);
      await seeded.close();
      await rollbackMigrations(run, current, setRolledBack, BEFORE);
      expect(await added()).toBe(0);

      const store = await PostgresStore.create(postgresStoreConfig(testPostgresSettings(), { schema, maxConnections: 2 }));
      try {
        expect(await chainVersion(pool)).toBe(LATEST);
        expect(await added()).toBe(5);
        await expectUpgraded(store);
      } finally {
        await store.close();
      }
      await rollbackMigrations(run, current, setRolledBack, BEFORE);
      expect(await added()).toBe(0);
      expect((await pool.query(`SELECT COUNT(*)::int AS n FROM knowledge_base_chunks WHERE knowledge_base_id = 'kb-keep'`)).rows[0].n).toBe(1);
    } finally {
      await pool.end();
      await admin.end();
      await dropTestSchema(schema);
    }
  }, 180_000);
});
