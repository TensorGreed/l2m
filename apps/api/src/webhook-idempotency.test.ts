/**
 * Webhook Input idempotency (SQLite, and Postgres under TEST_STORE=postgres):
 * - a retry after a failed run gets the first answer's status (400), not 200;
 * - a retry under a Response Status Code other than 200 says `reused: true`;
 * - a held key lasts a short lease that its request renews while it waits, and the full result window once answered;
 * - a reservation whose holder stopped is decided by its run: in progress while it goes on, its answer once it ended,
 *   free only when it never started;
 * - a request refused before any run started gives its key back; one whose run may have run keeps it (a stored answer,
 *   a kept 5xx, or the key pending), so a retry never runs it again.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import type { Workflow, WorkflowNode } from "@ai-orchestrator/shared";
import { createApp } from "./app.js";
import { parseConfig, type AppConfig } from "./config.js";
import type { Store } from "./db/store.js";
import { AuthService } from "./services/auth-service.js";
import { SecretService } from "./services/secret-service.js";
import { openTestStore } from "./test-support/test-store.js";
import { pendingHolder } from "./services/webhook-idempotency.js";
import { DispatchTimeoutError } from "./services/run-dispatch.js";

interface TestContext {
  app: FastifyInstance;
  store: Store;
  config: AppConfig;
  tempDir: string;
}

const contexts: TestContext[] = [];

async function createTestContext(env: Record<string, string> = {}): Promise<TestContext> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ao-idempotency-"));
  const store = await openTestStore(path.join(tempDir, "orchestrator.db"));
  await store.ensureDefaultProject();
  const config = parseConfig({
    LOG_LEVEL: "fatal",
    SEED_SAMPLE_WORKFLOWS: "false",
    SECRET_MASTER_KEY_BASE64: crypto.randomBytes(32).toString("base64"),
    COOKIE_SECURE: "false",
    RATE_LIMIT_ENABLED: "false",
    MCP_PROBE_INTERVAL_MS: "0",
    OLLAMA_BASE_URL: "http://127.0.0.1:9",
    GIT_SYNC_WORKDIR: path.join(tempDir, "git"),
    ...env
  });
  const app = await createApp(config, store, new SecretService(store, config.SECRET_MASTER_KEY_BASE64), new AuthService(store, config.SESSION_TTL_HOURS));
  await app.ready();
  const context: TestContext = { app, store, config, tempDir };
  contexts.push(context);
  return context;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (contexts.length > 0) {
    const context = contexts.pop()!;
    await context.app.close();
    try {
      await context.store.close();
    } catch {
      // Already closed by the app shutdown hooks.
    }
    fs.rmSync(context.tempDir, { recursive: true, force: true });
  }
});

const position = { x: 0, y: 0 };

function node(id: string, type: string, config: Record<string, unknown>): WorkflowNode {
  return { id, type: type as WorkflowNode["type"], name: id, position, config };
}

/** Webhook Input (idempotency on) → the given steps, in a line. */
function hookWorkflow(id: string, hookConfig: Record<string, unknown>, steps: WorkflowNode[]): Workflow {
  const nodes = [
    node("hook", "webhook_input", { path: id, method: "POST", authMode: "none", idempotencyEnabled: true, idempotencyHeaderName: "idempotency-key", ...hookConfig }),
    ...steps
  ];
  return {
    id,
    name: id,
    schemaVersion: "1.0.0",
    workflowVersion: 1,
    projectId: "default",
    nodes,
    edges: nodes.slice(1).map((target, index) => ({ id: `e${index}`, source: nodes[index]!.id, target: target.id }))
  } as Workflow;
}

const keyRow = async (context: TestContext, workflowId: string, key: string) =>
  await context.store.getWebhookIdempotency({ endpointKey: `prod:${workflowId}:hook:POST:${workflowId}`, idempotencyKey: key });

describe("Webhook Input idempotency", () => {
  it("answers a retry after a failed run with the first answer's status and body", async () => {
    const context = await createTestContext();
    await context.store.upsertWorkflow(hookWorkflow("wf-fails", {}, [node("stop", "stop_and_error", { message: "no stock", errorCode: "NO_STOCK" })]));
    const send = () => context.app.inject({ method: "POST", url: "/webhook/wf-fails", headers: { "idempotency-key": "k-fail" }, payload: { order: 1 } });

    const first = await send();
    expect(first.statusCode, first.body).toBe(400);
    const firstBody = first.json<{ error?: string; idempotency?: { reused?: boolean } }>();
    expect(firstBody.error).toBeTruthy();
    expect(firstBody.idempotency?.reused).toBe(false);

    const again = await send();
    expect(again.statusCode, again.body).toBe(400);
    const againBody = again.json<{ error?: string; idempotency?: { key?: string; reused?: boolean } }>();
    expect(againBody.error).toBe(firstBody.error);
    expect(againBody.idempotency).toEqual({ key: "k-fail", reused: true });
    const runs = await context.store.listExecutionHistory({ workflowId: "wf-fails", limit: 10 } as never);
    const items = Array.isArray(runs) ? runs : (runs as { items: unknown[] }).items;
    expect(items).toHaveLength(1);
  });

  it("says reused: true on a retry when the Webhook Input's Response Status Code is not 200", async () => {
    const context = await createTestContext();
    await context.store.upsertWorkflow(hookWorkflow("wf-created", { responseCode: 201 }, [node("out", "output", { responseTemplate: "made" })]));
    const send = () => context.app.inject({ method: "POST", url: "/webhook/wf-created", headers: { "idempotency-key": "k-201" }, payload: { order: 2 } });

    const first = await send();
    expect(first.statusCode, first.body).toBe(201);
    expect(first.json<{ idempotency?: { reused?: boolean } }>().idempotency).toEqual({ key: "k-201", reused: false });

    const again = await send();
    expect(again.statusCode, again.body).toBe(201);
    const againBody = again.json<{ output?: unknown; idempotency?: { reused?: boolean } }>();
    expect(againBody.idempotency).toEqual({ key: "k-201", reused: true });
    expect(againBody.output).toEqual(first.json<{ output?: unknown }>().output);
  });

  it("holds a key for a short lease its request renews while the run goes on, and for the result window once answered", async () => {
    const context = await createTestContext({ CLUSTER_HEARTBEAT_MS: "100", CLUSTER_INSTANCE_TIMEOUT_MS: "400" });
    await context.store.upsertWorkflow(
      hookWorkflow("wf-slow", {}, [node("wait", "wait_node", { delayMs: 1_200, maxDelayMs: 1_200 }), node("out", "output", { responseTemplate: "done" })])
    );
    const pending = context.app.inject({ method: "POST", url: "/webhook/wf-slow", headers: { "idempotency-key": "k-slow" }, payload: { order: 3 } });

    const held = await vi.waitFor(async () => {
      const row = await keyRow(context, "wf-slow", "k-slow");
      expect(row?.status).toBe("pending");
      return row!;
    });
    // The lease, not the 24 hour result window.
    expect(Date.parse(held.expiresAt) - Date.now()).toBeLessThanOrEqual(400);
    // Past the first lease, the request still holds the key: it renewed it.
    await new Promise((resolve) => setTimeout(resolve, 700));
    const renewed = await keyRow(context, "wf-slow", "k-slow");
    expect(renewed?.status).toBe("pending");
    expect(Date.parse(renewed!.expiresAt)).toBeGreaterThan(Date.now());
    const busy = await context.app.inject({ method: "POST", url: "/webhook/wf-slow", headers: { "idempotency-key": "k-slow" }, payload: { order: 3 } });
    expect(busy.statusCode).toBe(409);

    const first = await pending;
    expect(first.statusCode, first.body).toBe(200);
    const answered = await keyRow(context, "wf-slow", "k-slow");
    expect(answered?.status).toBe("success");
    expect(Date.parse(answered!.expiresAt) - Date.now()).toBeGreaterThan(23 * 60 * 60 * 1000);
  });

  it("frees a key an earlier version left pending once its expiry passed", async () => {
    const context = await createTestContext({ CLUSTER_HEARTBEAT_MS: "100", CLUSTER_INSTANCE_TIMEOUT_MS: "300" });
    await context.store.upsertWorkflow(hookWorkflow("wf-orphan", {}, [node("out", "output", { responseTemplate: "done" })]));
    const body = JSON.stringify({ order: 4 });
    // What a process that stopped while holding the key left behind: a pending row under its lease, never renewed.
    await context.store.saveWebhookIdempotencyPending({
      endpointKey: "prod:wf-orphan:hook:POST:wf-orphan",
      idempotencyKey: "k-orphan",
      requestHash: crypto.createHash("sha256").update(body).digest("hex"),
      expiresAt: new Date(Date.now() + 300).toISOString()
    });
    const send = () =>
      context.app.inject({ method: "POST", url: "/webhook/wf-orphan", headers: { "idempotency-key": "k-orphan", "content-type": "application/json" }, payload: body });
    expect((await send()).statusCode).toBe(409);
    await new Promise((resolve) => setTimeout(resolve, 400));
    const retry = await send();
    expect(retry.statusCode, retry.body).toBe(200);
    expect(retry.json<{ idempotency?: { reused?: boolean } }>().idempotency?.reused).toBe(false);
  });

  const runCount = async (context: TestContext, workflowId: string) => {
    const runs = await context.store.listExecutionHistory({ workflowId, limit: 10 } as never);
    return (Array.isArray(runs) ? runs : (runs as { items: unknown[] }).items).length;
  };

  it("keeps the key when saving the answer fails after the run: the retry gets the answer and nothing runs twice", async () => {
    const context = await createTestContext();
    await context.store.upsertWorkflow(hookWorkflow("wf-h1", {}, [node("out", "output", { responseTemplate: "done" })]));
    const spy = vi.spyOn(context.store, "saveWebhookIdempotencyResult").mockImplementationOnce(async () => {
      throw new Error("db blip");
    });
    const send = () => context.app.inject({ method: "POST", url: "/webhook/wf-h1", headers: { "idempotency-key": "k" }, payload: { order: 1 } });
    expect((await send()).statusCode).toBe(500);
    spy.mockRestore();
    const retry = await send();
    expect(retry.statusCode, retry.body).toBe(200);
    expect(retry.json<{ idempotency?: { reused?: boolean } }>().idempotency?.reused).toBe(true);
    expect(await runCount(context, "wf-h1")).toBe(1);
  });

  it("keeps the key pending for the result window when no answer can be stored, so a retry is refused, not run", async () => {
    const context = await createTestContext();
    await context.store.upsertWorkflow(hookWorkflow("wf-nosave", {}, [node("out", "output", { responseTemplate: "done" })]));
    const spy = vi.spyOn(context.store, "saveWebhookIdempotencyResult").mockImplementation(async () => {
      throw new Error("db down");
    });
    const send = () => context.app.inject({ method: "POST", url: "/webhook/wf-nosave", headers: { "idempotency-key": "k" }, payload: { order: 1 } });
    expect((await send()).statusCode).toBe(500);
    spy.mockRestore();
    const row = await keyRow(context, "wf-nosave", "k");
    expect(row?.status).toBe("pending");
    expect(Date.parse(row!.expiresAt) - Date.now()).toBeGreaterThan(23 * 60 * 60 * 1000);
    expect((await send()).statusCode).toBe(409);
    expect(await runCount(context, "wf-nosave")).toBe(1);
  });

  it("gives the key back when the request is refused before any run started (On Received, instance busy)", async () => {
    const context = await createTestContext({ DISPATCH_MAX_WAITING: "1" });
    await context.store.upsertWorkflow(
      hookWorkflow("wf-busy", { responseMode: "onReceived" }, [node("wait", "wait_node", { delayMs: 800, maxDelayMs: 800 }), node("out", "output", { responseTemplate: "done" })])
    );
    const send = (key: string) => context.app.inject({ method: "POST", url: "/webhook/wf-busy", headers: { "idempotency-key": key }, payload: { key } });
    const first = await send("a");
    expect(first.statusCode, first.body).toBe(202);
    const refused = await send("b");
    expect(refused.statusCode, refused.body).toBe(503);
    expect(await keyRow(context, "wf-busy", "b")).toBeNull();
    const firstId = first.json<{ executionId: string }>().executionId;
    await vi.waitFor(async () => expect((await context.store.getExecutionHistory(firstId))?.status).toBe("success"), { timeout: 10_000 });
    // The instance counts the run as in flight until just after its record is final: retry until it is free. Each
    // refusal gives the key back again, and the retry then runs.
    await vi.waitFor(async () => {
      const retry = await send("b");
      expect(retry.statusCode, retry.body).toBe(202);
    }, { timeout: 5_000 });
  });

  it("On Received: a 202 whose answer cannot be stored keeps its key pending for the result window", async () => {
    const context = await createTestContext();
    await context.store.upsertWorkflow(hookWorkflow("wf-ack", { responseMode: "onReceived" }, [node("out", "output", { responseTemplate: "done" })]));
    const spy = vi.spyOn(context.store, "saveWebhookIdempotencyResult").mockImplementationOnce(async () => {
      throw new Error("db blip");
    });
    const send = () => context.app.inject({ method: "POST", url: "/webhook/wf-ack", headers: { "idempotency-key": "k" }, payload: { order: 1 } });
    const first = await send();
    expect(first.statusCode, first.body).toBe(202);
    spy.mockRestore();
    const row = await keyRow(context, "wf-ack", "k");
    expect(row?.status).toBe("pending");
    expect(Date.parse(row!.expiresAt) - Date.now()).toBeGreaterThan(23 * 60 * 60 * 1000);
    expect((await send()).statusCode).toBe(409);
    await vi.waitFor(async () => expect(await runCount(context, "wf-ack")).toBe(1));
  });

  describe("a reservation whose holder stopped renewing", () => {
    const body = JSON.stringify({ order: 7 });
    const hash = crypto.createHash("sha256").update(body).digest("hex");
    const abandon = async (context: TestContext, workflowId: string, runId: string) => {
      await context.store.saveWebhookIdempotencyPending({
        endpointKey: `prod:${workflowId}:hook:POST:${workflowId}`,
        idempotencyKey: "k-gone",
        requestHash: hash,
        leaseMs: 1,
        holder: pendingHolder(runId, "wait")
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
    };
    const send = (context: TestContext, workflowId: string) =>
      context.app.inject({ method: "POST", url: `/webhook/${workflowId}`, headers: { "idempotency-key": "k-gone", "content-type": "application/json" }, payload: body });

    it("stays in progress while its run goes on", async () => {
      const context = await createTestContext();
      await context.store.upsertWorkflow(hookWorkflow("wf-going", {}, [node("out", "output", { responseTemplate: "done" })]));
      await context.store.saveExecutionHistory({ id: "run-going", workflowId: "wf-going", status: "running", startedAt: new Date().toISOString() });
      await abandon(context, "wf-going", "run-going");
      expect((await send(context, "wf-going")).statusCode).toBe(409);
      expect(await runCount(context, "wf-going")).toBe(1);
    });

    it("answers its run's outcome once the run ended, and runs nothing", async () => {
      const context = await createTestContext();
      await context.store.upsertWorkflow(hookWorkflow("wf-ended", {}, [node("out", "output", { responseTemplate: "done" })]));
      await context.store.saveExecutionHistory({
        id: "run-ended",
        workflowId: "wf-ended",
        status: "error",
        startedAt: new Date().toISOString(),
        completedAt: new Date().toISOString(),
        error: "boom with run data"
      });
      await abandon(context, "wf-ended", "run-ended");
      const retry = await send(context, "wf-ended");
      expect(retry.statusCode, retry.body).toBe(400);
      expect(retry.json()).toMatchObject({ executionId: "run-ended", error: "Workflow execution failed", idempotency: { key: "k-gone", reused: true } });
      expect(retry.body).not.toContain("run data");
      expect((await keyRow(context, "wf-ended", "k-gone"))?.status).toBe("error");
      expect(await runCount(context, "wf-ended")).toBe(1);
    });

    it("is free when its run never started", async () => {
      const context = await createTestContext();
      await context.store.upsertWorkflow(hookWorkflow("wf-never", {}, [node("out", "output", { responseTemplate: "done" })]));
      await abandon(context, "wf-never", "run-never");
      const retry = await send(context, "wf-never");
      expect(retry.statusCode, retry.body).toBe(200);
      expect(retry.json<{ idempotency?: { reused?: boolean } }>().idempotency?.reused).toBe(false);
    });
  });

  it("keeps a 504 for a run that may still finish, and answers the run's outcome once it ended", async () => {
    const context = await createTestContext();
    await context.store.upsertWorkflow(hookWorkflow("wf-late", {}, [node("out", "output", { responseTemplate: "done" })]));
    // The run is handed off and its wait ends before it answers (as a queued run that outlives the wait does).
    let timedOut: string | null = null;
    const spy = vi.spyOn(context.store, "getWorkflowCreatedBy").mockImplementationOnce(async () => {
      timedOut = crypto.randomUUID();
      throw new DispatchTimeoutError(timedOut, 5_000);
    });
    const send = () => context.app.inject({ method: "POST", url: "/webhook/wf-late", headers: { "idempotency-key": "k-late" }, payload: { order: 8 } });
    const first = await send();
    spy.mockRestore();
    expect(first.statusCode, first.body).toBe(504);
    const runId = first.json<{ executionId: string }>().executionId;
    expect(timedOut).not.toBeNull();
    const again = await send();
    expect(again.statusCode).toBe(504);
    expect(again.json()).toEqual(first.json());
    // The run ended: a retry now gets its outcome, and nothing runs again.
    await context.store.saveExecutionHistory({
      id: runId,
      workflowId: "wf-late",
      status: "success",
      startedAt: new Date().toISOString(),
      completedAt: new Date().toISOString()
    });
    const later = await send();
    expect(later.statusCode, later.body).toBe(200);
    expect(later.json()).toMatchObject({ executionId: runId, status: "success", idempotency: { key: "k-late", reused: true } });
    expect((await send()).json()).toEqual(later.json());
    expect(await runCount(context, "wf-late")).toBe(1);
  });
});
