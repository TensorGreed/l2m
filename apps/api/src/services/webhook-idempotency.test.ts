import { afterEach, describe, expect, it, vi } from "vitest";
import { DispatchBusyError, DispatchFailedError, DispatchTimeoutError } from "./run-dispatch.js";
import { QueueFullError } from "./queue-service.js";
import {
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
  it("is given back unless a dispatched run outlived the wait, which keeps its 504 and run id", () => {
    expect(keyOutcomeForFailedRequest(new DispatchBusyError(1))).toEqual({ kind: "release" });
    expect(keyOutcomeForFailedRequest(new QueueFullError("default", 5, 1))).toEqual({ kind: "release" });
    expect(keyOutcomeForFailedRequest(new DispatchFailedError("run-1", "boom"))).toEqual({ kind: "release" });
    expect(keyOutcomeForFailedRequest(new Error("disk full"))).toEqual({ kind: "release" });
    const timeout = new DispatchTimeoutError("run-2", 5_000);
    expect(keyOutcomeForFailedRequest(timeout)).toEqual({
      kind: "keep",
      reply: { statusCode: 504, headers: {}, body: { error: timeout.message, executionId: "run-2" } }
    });
  });
});

describe("the held key's lease", () => {
  it("is the instance timeout, renewed at least three times per lease", () => {
    expect(webhookIdempotencyLease({ CLUSTER_HEARTBEAT_MS: 10_000, CLUSTER_INSTANCE_TIMEOUT_MS: 45_000 })).toEqual({ leaseMs: 45_000, renewEveryMs: 10_000 });
    expect(webhookIdempotencyLease({ CLUSTER_HEARTBEAT_MS: 60_000, CLUSTER_INSTANCE_TIMEOUT_MS: 30_000 })).toEqual({ leaseMs: 30_000, renewEveryMs: 10_000 });
  });

  it("renews until stopped, and stops once the key is no longer pending", async () => {
    vi.useFakeTimers();
    const renew = vi.fn(async () => true);
    const held = holdWebhookIdempotencyLease({ lease: { leaseMs: 300, renewEveryMs: 100 }, renew, onError: () => undefined, now: () => 1_000 });
    await vi.advanceTimersByTimeAsync(350);
    expect(renew).toHaveBeenCalledTimes(3);
    expect(renew).toHaveBeenCalledWith(new Date(1_300).toISOString());
    held.stop();
    await vi.advanceTimersByTimeAsync(500);
    expect(renew).toHaveBeenCalledTimes(3);

    const gone = vi.fn(async () => false);
    holdWebhookIdempotencyLease({ lease: { leaseMs: 300, renewEveryMs: 100 }, renew: gone, onError: () => undefined });
    await vi.advanceTimersByTimeAsync(500);
    expect(gone).toHaveBeenCalledTimes(1);
  });
});
