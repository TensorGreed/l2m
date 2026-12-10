/**
 * `execution_history.duration_ms` is a Postgres integer (at most 2147483647 ms, about 24.8 days). A run open longer
 * than that is still written: its duration is capped, without a database (the statements are captured).
 */
import { describe, expect, it } from "vitest";
import type { PoolClient } from "pg";
import type { PgContext } from "./context.js";
import { PG_DURATION_MS_MAX, pgDurationMs, pgDurationSinceStartSql } from "./helpers.js";
import { cancelExecution, saveExecutionHistory } from "./executions.js";

type Statement = { sql: string; params: unknown[] };

function capturingClient(statements: Statement[], startedAt: string): PoolClient {
  return {
    query: async (sql: string, params: unknown[] = []) => {
      statements.push({ sql, params });
      if (/^SELECT status, started_at, completed_at FROM execution_history/.test(sql.trim())) {
        return { rows: [{ status: "running", started_at: startedAt, completed_at: null }], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    },
    release: () => undefined
  } as unknown as PoolClient;
}

describe("Postgres run durations past the integer column's range", () => {
  it("caps a duration at the column's maximum, and keeps it whole and not below 0", () => {
    expect(PG_DURATION_MS_MAX).toBe(2 ** 31 - 1);
    expect(pgDurationMs(2405713553)).toBe(PG_DURATION_MS_MAX);
    expect(pgDurationMs(1500.9)).toBe(1500);
    expect(pgDurationMs(-5)).toBe(0);
  });

  it("caps the duration a cancel writes for a run started weeks ago", async () => {
    const statements: Statement[] = [];
    const client = capturingClient(statements, "2026-01-01T00:00:00.000Z");
    const ctx = { pool: { connect: async () => client } } as unknown as PgContext;
    const result = await cancelExecution(ctx, { id: "run-old", onlyFrom: ["running"], completedAt: "2026-12-10T00:00:00.000Z" });
    expect(result.outcome).toBe("canceled");
    const update = statements.find((s) => s.sql.startsWith("UPDATE execution_history SET status = 'canceled'"));
    expect(update?.params[1]).toBe(PG_DURATION_MS_MAX);
  });

  it("caps the duration a run's final write carries", async () => {
    const statements: Statement[] = [];
    const ctx = {
      pool: { query: async (sql: string, params: unknown[] = []) => (statements.push({ sql, params }), { rows: [], rowCount: 1 }) }
    } as unknown as PgContext;
    await saveExecutionHistory(ctx, {
      id: "run-long-approval",
      workflowId: "wf-1",
      status: "success",
      startedAt: "2026-01-01T00:00:00.000Z",
      completedAt: "2026-12-10T00:00:00.000Z",
      durationMs: 29_000_000_000
    });
    const insert = statements.find((s) => s.sql.includes("INSERT INTO execution_history"));
    expect(insert?.params[6]).toBe(PG_DURATION_MS_MAX);
  });

  it("caps the duration the reconcile and queue paths compute in SQL", () => {
    expect(pgDurationSinceStartSql("now()")).toBe(
      "LEAST(2147483647, GREATEST(0, (EXTRACT(EPOCH FROM (now() - started_at::timestamptz)) * 1000)::bigint))"
    );
  });
});
