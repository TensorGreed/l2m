/**
 * Webhook Input idempotency: what is stored under a key once a request is answered, what a retry with the same key
 * gets back, and what happens to the key when the request fails or its holder stops.
 *
 * The rule: a key never lets a second run start while the first is known to be running or to have ended. A stuck
 * answer (409, a kept 5xx) is preferred to a duplicate run. What remains: a run of which nothing was recorded yet (an
 * inline run whose holder could not renew its lease for a whole lease before the run's first progress write) or
 * whose record was deleted from Runs reads as never started, so its key is free again.
 *
 * - A retry gets the answer the first request got: the same HTTP status (a failed run's 400, a configured Response
 *   Status Code, a Webhook Response node's status), headers and body; a body the webhook built itself reads
 *   `idempotency.reused: true`.
 * - While a request holds a key, the key's row is `pending` and records its holder (the run's execution id, see
 *   pendingHolder). The row has a short lease, which the holding request renews while it waits; renewals, releases and
 *   the final answer match the holder, never another request's reservation.
 * - A pending row whose lease ran out (its holder stopped renewing: a crash, a restart) is looked at by the next
 *   request with its key: while its run is still going (queued or running) the key stays in progress; once the run
 *   ended, its final answer is replayed and stored; only when nothing of the run exists is the key free again.
 * - A request that fails gives its key back only when the failure is known to come before any run started (a busy
 *   instance, a full queue, a budget refusal, a failed enqueue, anything before the dispatch). Every other failure
 *   keeps the key with a 5xx answer naming the run (504 for a queued run that outlived the wait, 500 otherwise); a
 *   retry after that run ended gets the run's final answer instead.
 */
import { BudgetExceededError, DispatchBusyError, DispatchTimeoutError, isNotQueuedError, QueueFullError } from "./run-dispatch.js";

/** How long an answered key is kept: a retry within it gets the stored answer. */
export const WEBHOOK_IDEMPOTENCY_RESULT_TTL_MS = 24 * 60 * 60 * 1000;

/** The stored form of a reply: kept under `__webhookHttpResponse` in the key's result. */
export interface StoredWebhookReply {
  statusCode: number;
  headers: Record<string, string>;
  body: unknown;
  /** The webhook built the body itself (its `idempotency` field is set to `reused: true` on a replay). */
  ownBody?: boolean;
  /** A kept 5xx answer: the run it was given for. A retry once that run ended gets the run's final answer instead. */
  runId?: string;
}

export interface WebhookReplay {
  statusCode: number;
  headers: Record<string, string>;
  body: unknown;
  /** Set for a kept 5xx answer (see StoredWebhookReply.runId). */
  runId?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function withReusedFlag(body: Record<string, unknown>, key: string): Record<string, unknown> {
  return { ...body, idempotency: { key, reused: true } };
}

/**
 * What a reply is stored as. A 200 reply the webhook built itself is stored as its body (the form earlier versions
 * stored); every other reply keeps its status, so a retry is answered with it.
 */
export function storedWebhookReplyRecord(reply: StoredWebhookReply): unknown {
  if (reply.ownBody && reply.statusCode === 200 && Object.keys(reply.headers).length === 0 && !reply.runId) return reply.body;
  return {
    __webhookHttpResponse: {
      statusCode: reply.statusCode,
      headers: reply.headers,
      body: reply.body,
      ...(reply.ownBody ? { ownBody: true } : {}),
      ...(reply.runId ? { runId: reply.runId } : {})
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
    return { statusCode, headers, body, ...(typeof raw.runId === "string" && raw.runId ? { runId: raw.runId } : {}) };
  }
  if (record) {
    // Stored by an earlier version as the bare body: a failed run's body (it has `error`) was answered 400.
    const statusCode = stored.status === "error" && record.error !== undefined && record.error !== null ? 400 : 200;
    return { statusCode, headers: {}, body: withReusedFlag(record, key) };
  }
  return { statusCode: 200, headers: {}, body: { output: stored.result, idempotency: { key, reused: true } } };
}

/** How a request that holds a key waits for its run: for its answer, or (Response Mode On Received) not at all. */
export type PendingHolderMode = "wait" | "onReceived";

export interface PendingHolder {
  executionId: string;
  mode: PendingHolderMode;
}

/**
 * The pending row's record of its holder (stored as its result while pending). Always built the same way, so the
 * text itself is the holder token the store matches on.
 */
export function pendingHolder(executionId: string, mode: PendingHolderMode): string {
  return JSON.stringify({ __pending: { executionId, mode } });
}

/** The holder a pending row records, from its parsed result; null for a row that records none (an earlier version). */
export function parsePendingHolder(result: unknown): PendingHolder | null {
  const pending = isPlainObject(result) ? result.__pending : undefined;
  if (!isPlainObject(pending) || typeof pending.executionId !== "string" || !pending.executionId) return null;
  return { executionId: pending.executionId, mode: pending.mode === "onReceived" ? "onReceived" : "wait" };
}

/** Where the run a key guards stands, from its queue item and its history record. */
export type GuardedRunState =
  /** Queued or running (or its record still reads running): the key stays in progress. */
  | { kind: "active" }
  /** Nothing of the run exists: it never started, and the key is free. */
  | { kind: "none" }
  /** A worker stored its full result. */
  | { kind: "result"; result: unknown }
  /** Its queue job failed on the workers (dead-lettered), or the job ended with no record of the run. */
  | { kind: "failed" }
  /** Its history record is final (or paused for an approval): the answer is built from it. */
  | { kind: "history"; status: string };

export function guardedRunState(
  queueItem: { status: string; result: unknown } | null,
  history: { status: string } | null
): GuardedRunState {
  if (queueItem && queueItem.result !== null && queueItem.result !== undefined) return { kind: "result", result: queueItem.result };
  if (queueItem && (queueItem.status === "pending" || queueItem.status === "running")) return { kind: "active" };
  if (history && history.status === "running") return { kind: "active" };
  if (queueItem?.status === "dead") return { kind: "failed" };
  if (history) return { kind: "history", status: history.status };
  if (queueItem) return { kind: "failed" };
  return { kind: "none" };
}

/** What happens to a held key when the request fails. */
export type FailedRequestKeyOutcome = { kind: "release" } | { kind: "keep"; reply: StoredWebhookReply };

/** Failures known to come before any run started: nothing ran, so the key is given back. */
export function failedBeforeAnyRun(error: unknown): boolean {
  return (
    error instanceof DispatchBusyError ||
    error instanceof QueueFullError ||
    error instanceof BudgetExceededError ||
    isNotQueuedError(error)
  );
}

/**
 * `dispatched`: the request had handed the run to the dispatcher (from there a run may have started). Before that every
 * failure gives the key back; after it only the failures failedBeforeAnyRun lists do.
 */
export function keyOutcomeForFailedRequest(error: unknown, input: { dispatched: boolean; executionId: string }): FailedRequestKeyOutcome {
  if (!input.dispatched || failedBeforeAnyRun(error)) return { kind: "release" };
  if (error instanceof DispatchTimeoutError) {
    return {
      kind: "keep",
      reply: { statusCode: error.statusCode, headers: {}, body: { error: error.message, executionId: error.executionId }, runId: error.executionId }
    };
  }
  return { kind: "keep", reply: { statusCode: 500, headers: {}, body: { error: "Internal server error", executionId: input.executionId }, runId: input.executionId } };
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
 * Renews a held key's lease every `renewEveryMs` until stopped. A renewal that fails is reported to `onError`; the next
 * one tries again. A renewal that finds the key no longer held stops and reports it to `onLost`.
 */
export function holdWebhookIdempotencyLease(input: {
  lease: WebhookIdempotencyLease;
  renew: (leaseMs: number) => Promise<boolean>;
  onError: (error: unknown) => void;
  onLost?: () => void;
}): { stop: () => void } {
  let stopped = false;
  let renewing = false;
  const timer = setInterval(() => {
    if (stopped || renewing) return;
    renewing = true;
    void input
      .renew(input.lease.leaseMs)
      .then((held) => {
        if (!held && !stopped) {
          stop();
          input.onLost?.();
        }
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
