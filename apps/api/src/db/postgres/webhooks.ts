/**
 * Phase 13.1 — PostgresStore: Webhook replay keys and idempotency state.
 * Plain functions over a PgContext; PostgresStore delegates here. Every method is implemented.
 */
import { type Store } from "../store.js";
import { parseJsonSafe, toStr } from "./helpers.js";
import type { PgContext } from "./context.js";
import { WEBHOOK_PENDING_HOLDER_PREFIX, WEBHOOK_PENDING_RUN_MAX_AGE_MS } from "../webhook-idempotency-rows.js";

/** `now() + ms` on the database clock. */
const PG_NOW_PLUS_MS = (param: string) => `now() + make_interval(secs => ${param}::double precision / 1000)`;

export async function clearExpiredWebhookSecurityState(ctx: PgContext, nowIso?: string): Promise<void> {
  // Without a time given, the database clock decides (leases are judged on it, whichever instance asks).
  await ctx.execute(`DELETE FROM webhook_replay_keys WHERE expires_at <= COALESCE($1::timestamptz, now())`, [nowIso ?? null]);
  // A pending row that names its run stays past its lease (the next request with its key decides), up to the max age.
  await ctx.execute(
    `DELETE FROM webhook_idempotency
      WHERE expires_at <= COALESCE($1::timestamptz, now())
        AND (status <> 'pending' OR result_json IS NULL OR left(result_json, $2) <> $3
             OR created_at <= COALESCE($1::timestamptz, now()) - make_interval(secs => $4::double precision / 1000))`,
    [nowIso ?? null, WEBHOOK_PENDING_HOLDER_PREFIX.length, WEBHOOK_PENDING_HOLDER_PREFIX, WEBHOOK_PENDING_RUN_MAX_AGE_MS]
  );
}

export async function hasWebhookReplayKey(ctx: PgContext, replayKey: string): Promise<boolean> {
  const row = await ctx.queryOne<{ replay_key: string }>(
    `SELECT replay_key FROM webhook_replay_keys WHERE replay_key = $1`,
    [replayKey]
  );
  return Boolean(row);
}

export async function saveWebhookReplayKey(ctx: PgContext, input: { replayKey: string; endpointKey: string; expiresAt: string }): Promise<boolean> {
  const result = await ctx.pool.query(
    `INSERT INTO webhook_replay_keys (replay_key, endpoint_key, created_at, expires_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (replay_key) DO NOTHING`,
    [input.replayKey, input.endpointKey, new Date().toISOString(), input.expiresAt]
  );
  return (result.rowCount ?? 0) > 0;
}

export async function getWebhookIdempotency(ctx: PgContext, input: { endpointKey: string; idempotencyKey: string }): Promise<{
  endpointKey: string;
  idempotencyKey: string;
  requestHash: string;
  status: string;
  result: unknown;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
  leaseExpired: boolean;
} | null> {
  const row = await ctx.queryOne<{
    endpoint_key: string;
    idempotency_key: string;
    request_hash: string;
    status: string;
    result_json: string | null;
    created_at: string;
    updated_at: string;
    expires_at: string;
    lease_expired: boolean;
  }>(
    `SELECT endpoint_key, idempotency_key, request_hash, status, result_json, created_at, updated_at, expires_at,
            expires_at <= now() AS lease_expired
       FROM webhook_idempotency
       WHERE endpoint_key = $1 AND idempotency_key = $2`,
    [input.endpointKey, input.idempotencyKey]
  );
  if (!row) return null;
  return {
    endpointKey: toStr(row.endpoint_key),
    idempotencyKey: toStr(row.idempotency_key),
    requestHash: toStr(row.request_hash),
    status: toStr(row.status),
    result: row.result_json ? parseJsonSafe(row.result_json) : null,
    createdAt: toStr(row.created_at),
    updatedAt: toStr(row.updated_at),
    expiresAt: toStr(row.expires_at),
    leaseExpired: row.lease_expired === true
  };
}

export async function saveWebhookIdempotencyPending(ctx: PgContext, input: {
  endpointKey: string;
  idempotencyKey: string;
  requestHash: string;
  expiresAt?: string;
  leaseMs?: number;
  holder?: string;
}): Promise<void> {
  if (input.leaseMs === undefined && !input.expiresAt) throw new Error("saveWebhookIdempotencyPending needs expiresAt or leaseMs");
  await ctx.execute(
    `INSERT INTO webhook_idempotency (endpoint_key, idempotency_key, request_hash, status, result_json, created_at, updated_at, expires_at)
       VALUES ($1, $2, $3, 'pending', $4, now(), now(),
               CASE WHEN $5::double precision IS NULL THEN $6::timestamptz ELSE ${PG_NOW_PLUS_MS("$5")} END)`,
    [input.endpointKey, input.idempotencyKey, input.requestHash, input.holder ?? null, input.leaseMs ?? null, input.expiresAt ?? null]
  );
}

export async function releaseWebhookIdempotencyPending(ctx: PgContext, input: {
  endpointKey: string;
  idempotencyKey: string;
  requestHash: string;
  holder?: string;
}): Promise<boolean> {
  const result = input.holder !== undefined
    ? await ctx.pool.query(
        `DELETE FROM webhook_idempotency
           WHERE endpoint_key = $1 AND idempotency_key = $2 AND status = 'pending' AND result_json = $3`,
        [input.endpointKey, input.idempotencyKey, input.holder]
      )
    : await ctx.pool.query(
        `DELETE FROM webhook_idempotency
           WHERE endpoint_key = $1 AND idempotency_key = $2 AND request_hash = $3 AND status = 'pending'`,
        [input.endpointKey, input.idempotencyKey, input.requestHash]
      );
  return (result.rowCount ?? 0) > 0;
}

export async function saveWebhookIdempotencyResult(ctx: PgContext, input: {
  endpointKey: string;
  idempotencyKey: string;
  status: "success" | "error" | "partial" | "waiting_approval" | "canceled";
  result: unknown;
  ttlMs?: number;
  holder?: string;
}): Promise<boolean> {
  const result = await ctx.pool.query(
    `UPDATE webhook_idempotency
        SET status = $1, result_json = $2, updated_at = now(),
            expires_at = CASE WHEN $5::double precision IS NULL THEN expires_at ELSE ${PG_NOW_PLUS_MS("$5")} END
      WHERE endpoint_key = $3 AND idempotency_key = $4
        AND ($6::text IS NULL OR (status = 'pending' AND result_json = $6))`,
    [input.status, JSON.stringify(input.result ?? null), input.endpointKey, input.idempotencyKey, input.ttlMs ?? null, input.holder ?? null]
  );
  return (result.rowCount ?? 0) > 0;
}

export async function renewWebhookIdempotencyPending(ctx: PgContext, input: {
  endpointKey: string;
  idempotencyKey: string;
  holder: string;
  leaseMs: number;
}): Promise<boolean> {
  const result = await ctx.pool.query(
    `UPDATE webhook_idempotency SET expires_at = ${PG_NOW_PLUS_MS("$4")}, updated_at = now()
       WHERE endpoint_key = $1 AND idempotency_key = $2 AND status = 'pending' AND result_json = $3`,
    [input.endpointKey, input.idempotencyKey, input.holder, input.leaseMs]
  );
  return (result.rowCount ?? 0) > 0;
}
