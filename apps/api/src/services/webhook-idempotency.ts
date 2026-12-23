/**
 * Webhook Input idempotency: what is stored under a key once a request is answered, what a retry with the same key
 * gets back, and what happens to the key when the request fails before it has an answer.
 *
 * - A retry gets the answer the first request got: the same HTTP status (a failed run's 400, a configured Response
 *   Status Code, a Webhook Response node's status), headers and body; a body the webhook built itself reads
 *   `idempotency.reused: true`.
 * - While a request holds a key (status `pending`), the key's row expires after a short lease that the holding
 *   instance renews while it waits for the run. When that instance stops (a crash, a restart), the lease runs out and a
 *   retry can run, instead of being refused as "in progress" until the 24 hour result window ends. The lease and its
 *   renewal interval are the cluster instance timeout and heartbeat (CLUSTER_INSTANCE_TIMEOUT_MS / CLUSTER_HEARTBEAT_MS):
 *   the same rule that counts an instance as stopped.
 * - A request that fails before the run has an answer gives the key back (a busy or refused dispatch, a failed
 *   enqueue, a run that threw), except when a dispatched run outlived the wait: it may still finish on its worker, so
 *   the key keeps that 504 answer (with the run's id) and a retry does not start a second run.
 */
import { DispatchTimeoutError } from "./run-dispatch.js";

/** How long an answered key is kept: a retry within it gets the stored answer. */
export const WEBHOOK_IDEMPOTENCY_RESULT_TTL_MS = 24 * 60 * 60 * 1000;

/** The stored form of a reply: kept under `__webhookHttpResponse` in the key's result. */
export interface StoredWebhookReply {
  statusCode: number;
  headers: Record<string, string>;
  body: unknown;
  /** The webhook built the body itself (its `idempotency` field is set to `reused: true` on a replay). */
  ownBody?: boolean;
}

export interface WebhookReplay {
  statusCode: number;
  headers: Record<string, string>;
  body: unknown;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function withReusedFlag(body: Record<string, unknown>, key: string): Record<string, unknown> {
  return { ...body, idempotency: { key, reused: true } };
}

/**
 * What a run's reply is stored as. A 200 reply the webhook built itself is stored as its body (the form earlier
 * versions stored); every other reply keeps its status, so a retry is answered with it.
 */
export function storedWebhookReplyRecord(reply: StoredWebhookReply): unknown {
  if (reply.ownBody && reply.statusCode === 200 && Object.keys(reply.headers).length === 0) return reply.body;
  return {
    __webhookHttpResponse: {
      statusCode: reply.statusCode,
      headers: reply.headers,
      body: reply.body,
      ...(reply.ownBody ? { ownBody: true } : {})
    }
  };
}

/** The answer a retry with the key gets, from what the first request stored (`status`: the run's status). */
export function replayStoredWebhookReply(stored: { status: string; result: unknown }, key: string): WebhookReplay {
  const record = isPlainObject(stored.result) ? stored.result : null;
  const raw = record?.__webhookHttpResponse;
  if (isPlainObject(raw)) {
    const statusCode =
      typeof raw.statusCode === "number" && Number.isFinite(raw.statusCode) ? Math.max(100, Math.min(599, Math.floor(raw.statusCode))) : 200;
    const headers: Record<string, string> = {};
    if (isPlainObject(raw.headers)) {
      for (const [name, value] of Object.entries(raw.headers)) headers[name] = String(value);
    }
    const body = raw.ownBody === true && isPlainObject(raw.body) ? withReusedFlag(raw.body, key) : raw.body;
    return { statusCode, headers, body };
  }
  if (record) {
    // Stored by an earlier version as the bare body: a failed run's body (it has `error`) was answered 400.
    const statusCode = stored.status === "error" && record.error !== undefined && record.error !== null ? 400 : 200;
    return { statusCode, headers: {}, body: withReusedFlag(record, key) };
  }
  return { statusCode: 200, headers: {}, body: { output: stored.result, idempotency: { key, reused: true } } };
}

/** What happens to a held key when the request fails before the run answered. */
export type FailedRequestKeyOutcome = { kind: "release" } | { kind: "keep"; reply: StoredWebhookReply };

export function keyOutcomeForFailedRequest(error: unknown): FailedRequestKeyOutcome {
  if (error instanceof DispatchTimeoutError) {
    return { kind: "keep", reply: { statusCode: error.statusCode, headers: {}, body: { error: error.message, executionId: error.executionId } } };
  }
  return { kind: "release" };
}

/** The pending lease: how long a held key lasts without a renewal, and how often its holder renews it. */
export interface WebhookIdempotencyLease {
  leaseMs: number;
  renewEveryMs: number;
}

export function webhookIdempotencyLease(config: { CLUSTER_HEARTBEAT_MS: number; CLUSTER_INSTANCE_TIMEOUT_MS: number }): WebhookIdempotencyLease {
  const leaseMs = config.CLUSTER_INSTANCE_TIMEOUT_MS;
  // At least three renewals per lease, whatever the two settings are (outside cluster mode they are not checked).
  const renewEveryMs = Math.max(50, Math.min(config.CLUSTER_HEARTBEAT_MS, Math.floor(leaseMs / 3)));
  return { leaseMs, renewEveryMs };
}

/**
 * Renews a held key's lease every `renewEveryMs` until stopped. A renewal that fails is logged; the next one tries
 * again. A renewal that finds the key no longer pending (answered, given back) stops.
 */
export function holdWebhookIdempotencyLease(input: {
  lease: WebhookIdempotencyLease;
  renew: (expiresAt: string) => Promise<boolean>;
  onError: (error: unknown) => void;
  now?: () => number;
}): { stop: () => void } {
  const now = input.now ?? Date.now;
  let stopped = false;
  let renewing = false;
  const timer = setInterval(() => {
    if (stopped || renewing) return;
    renewing = true;
    void input
      .renew(new Date(now() + input.lease.leaseMs).toISOString())
      .then((held) => {
        if (!held) stop();
      })
      .catch((error: unknown) => input.onError(error))
      .finally(() => {
        renewing = false;
      });
  }, input.lease.renewEveryMs);
  timer.unref?.();
  const stop = () => {
    stopped = true;
    clearInterval(timer);
  };
  return { stop };
}
