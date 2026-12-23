import { afterEach, describe, expect, it, vi } from "vitest";
import { BudgetExceededError, DispatchBusyError, DispatchFailedError, DispatchTimeoutError, isNotQueuedError } from "./run-dispatch.js";
import { QueueFullError } from "./queue-service.js";
import {
  guardedRunState,
  parsePendingHolder,
  pendingHolder,
  holdWebhookIdempotencyLease,
  keyOutcomeForFailedRequest,
  replayStoredWebhookReply,
  storedWebhookReplyRecord,
  webhookIdempotencyLease
} from "./webhook-idempotency.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("webhook idempotency replies", () => {
  it("stores a 200 reply the webhook built as its body, and every other reply with its status", () => {
    const body = { output: "ok", idempotency: { key: "k", reused: false } };
    expect(storedWebhookReplyRecord({ statusCode: 200, headers: {}, body, ownBody: true })).toEqual(body);
    expect(storedWebhookReplyRecord({ statusCode: 400, headers: {}, body, ownBody: true })).toEqual({
      __webhookHttpResponse: { statusCode: 400, headers: {}, body, ownBody: true }
    });
    expect(storedWebhookReplyRecord({ statusCode: 200, headers: { "x-a": "1" }, body: "raw" })).toEqual({
      __webhookHttpResponse: { statusCode: 200, headers: { "x-a": "1" }, body: "raw" }
    });
  });

  it("replays the stored status, and marks a body the webhook built as reused", () => {
    const body = { output: "ok", idempotency: { key: "k", reused: false } };
    const stored = storedWebhookReplyRecord({ statusCode: 201, headers: {}, body, ownBody: true });
    expect(replayStoredWebhookReply({ status: "success", result: stored }, "k")).toEqual({
      statusCode: 201,
      headers: {},
      body: { output: "ok", idempotency: { key: "k", reused: true } }
    });
    // A Webhook Response node's body is replayed as it was.
    const node = storedWebhookReplyRecord({ statusCode: 202, headers: { "x-b": "2" }, body: { idempotency: "theirs" } });
    expect(replayStoredWebhookReply({ status: "success", result: node }, "k")).toEqual({ statusCode: 202, headers: { "x-b": "2" }, body: { idempotency: "theirs" } });
  });

  it("answers 400 for a failed run's body stored by an earlier version", () => {
    const replay = replayStoredWebhookReply({ status: "error", result: { output: null, error: "boom", idempotency: { key: "k", reused: false } } }, "k");
    expect(replay.statusCode).toBe(400);
    expect(replay.body).toEqual({ output: null, error: "boom", idempotency: { key: "k", reused: true } });
    expect(replayStoredWebhookReply({ status: "success", result: { output: 1 } }, "k").statusCode).toBe(200);
    expect(replayStoredWebhookReply({ status: "success", result: "text" }, "k").body).toEqual({ output: "text", idempotency: { key: "k", reused: true } });
  });
});

describe("a held key after a failed request", () => {
  it("is given back for any failure before the dispatch, and after it only for failures that come before any run", () => {
    expect(keyOutcomeForFailedRequest(new Error("reply check threw"), { dispatched: false, executionId: "r" })).toEqual({ kind: "release" });
    expect(keyOutcomeForFailedRequest(new DispatchBusyError(1), { dispatched: true, executionId: "r" })).toEqual({ kind: "release" });
    expect(keyOutcomeForFailedRequest(new QueueFullError("default", 5, 1), { dispatched: true, executionId: "r" })).toEqual({ kind: "release" });
    const budget = Object.create(BudgetExceededError.prototype) as BudgetExceededError;
    expect(keyOutcomeForFailedRequest(budget, { dispatched: true, executionId: "r" })).toEqual({ kind: "release" });
    expect(isNotQueuedError(new Error("x"))).toBe(false);
  });

  it("keeps the key with a 5xx naming the run otherwise: 504 for a run that outlived the wait, 500 for the rest", () => {
    const timeout = new DispatchTimeoutError("run-2", 5_000);
    expect(keyOutcomeForFailedRequest(timeout, { dispatched: true, executionId: "run-2" })).toEqual({
      kind: "keep",
      reply: { statusCode: 504, headers: {}, body: { error: timeout.message, executionId: "run-2" }, runId: "run-2" }
    });
    for (const error of [new DispatchFailedError("run-1", "boom"), new Error("disk full")]) {
      expect(keyOutcomeForFailedRequest(error, { dispatched: true, executionId: "run-1" })).toEqual({
        kind: "keep",
        reply: { statusCode: 500, headers: {}, body: { error: "Internal server error", executionId: "run-1" }, runId: "run-1" }
      });
    }
  });

  it("replays a kept 5xx with the run it names", () => {
    const stored = storedWebhookReplyRecord({ statusCode: 504, headers: {}, body: { error: "late", executionId: "run-2" }, runId: "run-2" });
    expect(replayStoredWebhookReply({ status: "error", result: stored }, "k")).toEqual({ statusCode: 504, headers: {}, body: { error: "late", executionId: "run-2" }, runId: "run-2" });
  });
});

describe("the run a pending key guards", () => {
  it("is recorded as the holder, and its state decides the key", () => {
    const holder = pendingHolder("run-1", "onReceived");
    expect(holder).toBe(pendingHolder("run-1", "onReceived"));
    expect(parsePendingHolder(JSON.parse(holder))).toEqual({ executionId: "run-1", mode: "onReceived" });
    expect(parsePendingHolder(null)).toBeNull();
    expect(parsePendingHolder({ __pending: {} })).toBeNull();

    expect(guardedRunState(null, null)).toEqual({ kind: "none" });
    expect(guardedRunState({ status: "pending", result: null }, null)).toEqual({ kind: "active" });
    expect(guardedRunState({ status: "running", result: null }, { status: "running" })).toEqual({ kind: "active" });
    expect(guardedRunState(null, { status: "running" })).toEqual({ kind: "active" });
    expect(guardedRunState({ status: "running", result: { status: "success" } }, null)).toEqual({ kind: "result", result: { status: "success" } });
    expect(guardedRunState({ status: "dead", result: null }, { status: "error" })).toEqual({ kind: "failed" });
    expect(guardedRunState({ status: "completed", result: null }, null)).toEqual({ kind: "failed" });
    expect(guardedRunState(null, { status: "success" })).toEqual({ kind: "history", status: "success" });
    expect(guardedRunState({ status: "completed", result: null }, { status: "waiting_approval" })).toEqual({ kind: "history", status: "waiting_approval" });
  });
});

describe("the held key's lease", () => {
  it("is the instance timeout, renewed at least three times per lease", () => {
    expect(webhookIdempotencyLease({ CLUSTER_HEARTBEAT_MS: 10_000, CLUSTER_INSTANCE_TIMEOUT_MS: 45_000 })).toEqual({ leaseMs: 45_000, renewEveryMs: 10_000 });
    expect(webhookIdempotencyLease({ CLUSTER_HEARTBEAT_MS: 60_000, CLUSTER_INSTANCE_TIMEOUT_MS: 30_000 })).toEqual({ leaseMs: 30_000, renewEveryMs: 10_000 });
  });

  it("renews until stopped, and stops (and says so) once the key is no longer held", async () => {
    vi.useFakeTimers();
    const renew = vi.fn(async () => true);
    const held = holdWebhookIdempotencyLease({ lease: { leaseMs: 300, renewEveryMs: 100 }, renew, onError: () => undefined });
    await vi.advanceTimersByTimeAsync(350);
    expect(renew).toHaveBeenCalledTimes(3);
    expect(renew).toHaveBeenCalledWith(300);
    held.stop();
    await vi.advanceTimersByTimeAsync(500);
    expect(renew).toHaveBeenCalledTimes(3);

    const gone = vi.fn(async () => false);
    const lost = vi.fn();
    holdWebhookIdempotencyLease({ lease: { leaseMs: 300, renewEveryMs: 100 }, renew: gone, onError: () => undefined, onLost: lost });
    await vi.advanceTimersByTimeAsync(500);
    expect(gone).toHaveBeenCalledTimes(1);
    expect(lost).toHaveBeenCalledTimes(1);
  });
});
