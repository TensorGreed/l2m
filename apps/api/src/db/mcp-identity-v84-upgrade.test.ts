/**
 * v84 — upgrading a database with gateway clients to workload identity: the trusted issuer and identity tables are
 * added, every existing client reads as token on with no CA pin (its token keeps working), and issuers and identities
 * save right after. v84 down drops only the new tables and columns. SQLite always; Postgres when TEST_POSTGRES_URL is set.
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

const LATEST = Math.max(...MIGRATIONS.map((m) => m.version));
const NOW = "2026-12-15T10:00:00.000Z";

let tempDir = "";

beforeAll(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "l2m-v84-"));
});

afterAll(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

async function seed(store: Store): Promise<void> {
  await store.createMcpClient({ id: "mcc_keep", name: "IDE", tokenPrefix: "l2m_mcp_keep", tokenHash: "h", toolsetIds: [], role: "builder", createdBy: null, createdByEmail: null, expiresAt: null });
  await store.updateMcpClientNetwork("mcc_keep", { allowedIps: ["10.0.0.0/8"], certFingerprints: [], certSubject: null });
}

async function expectUpgraded(store: Store): Promise<void> {
  const client = await store.getMcpClient("mcc_keep");
  expect(client).toMatchObject({ name: "IDE", allowedIps: ["10.0.0.0/8"], tokenEnabled: true, certIssuerCas: [] });
  expect((await store.findMcpClientByTokenPrefix("l2m_mcp_keep"))?.tokenEnabled).toBe(true);
  expect(await store.listMcpTrustedIssuers()).toEqual([]);
  const created = await store.createMcpTrustedIssuer({
    id: "mti_1",
    name: "Cluster",
    issuer: "https://k8s.example.test",
    jwksUri: null,
    audiences: [],
    subjectClaim: "sub",
    requireAtJwt: false,
    enabled: true,
    createdBy: "admin@example.com",
    now: NOW
  });
  expect(created.status).toBe("created");
  expect((await store.replaceMcpClientFederatedIdentities("mcc_keep", [{ issuerId: "mti_1", subject: "agent" }], NOW)).status).toBe("replaced");
  expect(await store.findMcpClientIdByFederatedIdentity("mti_1", "agent")).toBe("mcc_keep");
}

describe("v84 on SQLite", () => {
  it("a v83 database with clients gains the workload identity tables and columns in place", async () => {
    const file = path.join(tempDir, "v83.db");
    const fresh = await SqliteStore.create(file);
    await seed(fresh);
    await fresh.close();

    const db = new Database(file);
    db.exec(`
      DROP TABLE mcp_client_federated_identities;
      DROP TABLE mcp_trusted_issuers;
      ALTER TABLE mcp_clients DROP COLUMN token_enabled;
      ALTER TABLE mcp_clients DROP COLUMN cert_issuer_cas_json;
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
      expect(after.prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_mcp_client_fed_client'`).get()).toBeTruthy();
    } finally {
      after.close();
    }
  });
});

const postgresUrl = testPostgresUrl();

describe.skipIf(!postgresUrl)("v84 on Postgres", () => {
  async function chainVersion(pool: Pool): Promise<number> {
    const result = await pool.query<{ version: number }>(`SELECT COALESCE(MAX(version), 0)::int AS version FROM schema_migrations`);
    return result.rows[0].version;
  }

  it("a pre-v84 schema with clients migrates on boot; v84 down drops only what v84 added", async () => {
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
    const previous = Math.max(...MIGRATIONS.filter((m) => m.version < 84).map((m) => m.version));
    const added = async () => ({
      tables: (await pool.query(`SELECT 1 FROM information_schema.tables WHERE table_schema = $1 AND table_name IN ('mcp_trusted_issuers', 'mcp_client_federated_identities')`, [schema])).rows.length,
      columns: (await pool.query(`SELECT 1 FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'mcp_clients' AND column_name IN ('token_enabled', 'cert_issuer_cas_json')`, [schema])).rows.length
    });
    try {
      await pool.query(`CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
      await runMigrations(run, current, setApplied);
      const seeded = await PostgresStore.create(postgresStoreConfig(testPostgresSettings(), { schema, maxConnections: 2 }));
      await seed(seeded);
      await seeded.close();
      await rollbackMigrations(run, current, setRolledBack, previous);
      expect(await added()).toEqual({ tables: 0, columns: 0 });

      const store = await PostgresStore.create(postgresStoreConfig(testPostgresSettings(), { schema, maxConnections: 2 }));
      try {
        expect(await chainVersion(pool)).toBe(LATEST);
        expect(await added()).toEqual({ tables: 2, columns: 2 });
        await expectUpgraded(store);
      } finally {
        await store.close();
      }
      await rollbackMigrations(run, current, setRolledBack, previous);
      expect(await added()).toEqual({ tables: 0, columns: 0 });
      expect((await pool.query(`SELECT COUNT(*)::int AS n FROM mcp_clients WHERE id = 'mcc_keep'`)).rows[0].n).toBe(1);
    } finally {
      await pool.end();
      await admin.end();
      await dropTestSchema(schema);
    }
  }, 180_000);
});
