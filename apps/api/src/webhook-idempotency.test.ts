/**
 * Webhook Input idempotency (SQLite, and Postgres under TEST_STORE=postgres):
 * - a retry after a failed run gets the first answer's status (400), not 200;
 * - a retry under a Response Status Code other than 200 says `reused: true`;
 * - a held key lasts a short lease that its request renews while it waits, and the full result window once answered;
 * - a key whose holder stopped is free once the lease ran out;
 * - a request that failed after reserving its key gives it back.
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

  it("frees a key whose holder stopped once its lease ran out", async () => {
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

  it("gives the key back when the request fails after reserving it, so a retry runs instead of being refused as in progress", async () => {
    const context = await createTestContext();
    await context.store.upsertWorkflow(hookWorkflow("wf-throws", {}, [node("out", "output", { responseTemplate: "done" })]));
    const saveResult = context.store.saveWebhookIdempotencyResult.bind(context.store);
    const spy = vi.spyOn(context.store, "saveWebhookIdempotencyResult").mockImplementationOnce(async () => {
      throw new Error("disk full");
    });
    const send = () => context.app.inject({ method: "POST", url: "/webhook/wf-throws", headers: { "idempotency-key": "k-throw" }, payload: { order: 5 } });

    const first = await send();
    expect(first.statusCode, first.body).toBe(500);
    expect(await keyRow(context, "wf-throws", "k-throw")).toBeNull();
    spy.mockImplementation(saveResult);
    const retry = await send();
    expect(retry.statusCode, retry.body).toBe(200);
    expect(retry.json<{ idempotency?: { reused?: boolean } }>().idempotency?.reused).toBe(false);
  });
});
