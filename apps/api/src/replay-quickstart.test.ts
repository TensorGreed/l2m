/**
 * The first replay a new user tries: the unchanged MCP Agent Quickstart (Echo test model, L2M's in-process demo
 * tools), saved as a golden run and replayed as a golden-set job. Recorded, the replay serves the clock tool's
 * answer from the recording and passes. Not recorded, the case is inconclusive with a message that says why,
 * never "unknown adapter".
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import type { EvalCaseResult, EvalRunView, ReplayRecordingSummary, Workflow } from "@ai-orchestrator/shared";
import { createApp } from "./app.js";
import { parseConfig, type AppConfig } from "./config.js";
import type { Store } from "./db/store.js";
import { openTestStore } from "./test-support/test-store.js";
import { AuthService } from "./services/auth-service.js";
import { SecretService } from "./services/secret-service.js";

interface TestContext {
  app: FastifyInstance;
  store: Store;
  authService: AuthService;
  config: AppConfig;
  tempDir: string;
}

const contexts: TestContext[] = [];

async function createTestContext(): Promise<TestContext> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ao-replay-quickstart-"));
  const store = await openTestStore(path.join(tempDir, "orchestrator.db"));
  await store.ensureDefaultProject();
  const config = parseConfig({
    LOG_LEVEL: "warn",
    SEED_SAMPLE_WORKFLOWS: "false",
    SECRET_MASTER_KEY_BASE64: crypto.randomBytes(32).toString("base64"),
    COOKIE_SECURE: "false",
    RATE_LIMIT_ENABLED: "false",
    MCP_PROBE_INTERVAL_MS: "0",
    GIT_SYNC_WORKDIR: path.join(tempDir, "git")
  });
  const secretService = new SecretService(store, config.SECRET_MASTER_KEY_BASE64);
  const authService = new AuthService(store, config.SESSION_TTL_HOURS);
  const app = await createApp(config, store, secretService, authService);
  await app.ready();
  const context = { app, store, authService, config, tempDir };
  contexts.push(context);
  return context;
}

afterEach(async () => {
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

async function login(context: TestContext): Promise<string> {
  const email = "builder@example.com";
  const password = "builder-Pass-123!";
  await context.authService.register({ email, password, role: "builder" });
  const response = await context.app.inject({ method: "POST", url: "/api/auth/login", payload: { email, password } });
  expect(response.statusCode, response.body).toBe(200);
  const raw = response.headers["set-cookie"];
  const values = Array.isArray(raw) ? raw : [raw ?? ""];
  return values.find((value) => value.startsWith(`${context.config.SESSION_COOKIE_NAME}=`))!.split(";")[0]!;
}

const call = (context: TestContext, method: "GET" | "POST", url: string, cookie: string, payload?: unknown) =>
  context.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function quickstart(): Workflow {
  const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../samples/workflows/mcp-agent-quickstart-flow.json");
  const sample = (JSON.parse(fs.readFileSync(file, "utf8")) as { workflow: Workflow }).workflow;
  return { ...sample, projectId: "default" };
}

/** Runs the quickstart as the editor's Run does (its test data as input), saves it as a golden run and replays it in a job. */
async function replayQuickstart(context: TestContext, cookie: string, record: boolean): Promise<{ golden: ReplayRecordingSummary; job: EvalRunView & { results: EvalCaseResult[] } }> {
  const workflow = quickstart();
  await context.store.upsertWorkflow(workflow);
  const run = await call(context, "POST", `/api/workflows/${workflow.id}/execute`, cookie, {
    input: { user_prompt: "What time is it in UTC, and what is 2+2?" },
    ...(record ? { record: true } : {})
  });
  expect(run.statusCode, run.body).toBe(200);
  const executed = run.json<{ status: string; executionId: string; output: { result: string } }>();
  expect(executed.status).toBe("success");
  // The Echo test model's demo call to the clock tool happened in the golden run.
  expect(executed.output.result).toContain("Demo tool call: Echo called");

  const saved = await call(context, "POST", "/api/replay/recordings", cookie, { executionId: executed.executionId, name: "quickstart golden" });
  expect(saved.statusCode, saved.body).toBe(201);
  const golden = saved.json<{ recording: ReplayRecordingSummary }>().recording;

  const created = await call(context, "POST", "/api/eval/datasets", cookie, { name: "Quickstart", workflowId: workflow.id });
  expect(created.statusCode, created.body).toBe(200);
  const setId = created.json<{ dataset: { id: string } }>().dataset.id;
  expect((await call(context, "POST", `/api/eval/datasets/${setId}/recordings`, cookie, { recordingId: golden.id })).statusCode).toBe(201);

  const started = await call(context, "POST", "/api/replay/runs", cookie, { datasetIds: [setId] });
  expect(started.statusCode, started.body).toBe(202);
  const runId = started.json<{ run: EvalRunView }>().run.id;
  const until = Date.now() + 20_000;
  for (;;) {
    const response = await call(context, "GET", `/api/replay/runs/${runId}`, cookie);
    expect(response.statusCode, response.body).toBe(200);
    const job = response.json<{ run: EvalRunView & { results: EvalCaseResult[] } }>().run;
    if (!["queued", "running"].includes(job.status)) return { golden, job };
    if (Date.now() > until) throw new Error(`Job ${runId} still ${job.status}`);
    await sleep(50);
  }
}

describe("replaying the unchanged MCP Agent Quickstart", { timeout: 30_000 }, () => {
  it("passes when the golden run recorded its MCP calls: the clock answer comes from the recording", async () => {
    const context = await createTestContext();
    const cookie = await login(context);
    const { golden, job } = await replayQuickstart(context, cookie, true);
    expect(golden.capabilities).toMatchObject({ mcp: "cassette" });
    expect(job.status).toBe("completed");
    expect(job.summary).toMatchObject({ total: 1, pass: 1, fail: 0, error: 0 });
    const result = job.results[0]!;
    expect(result.status, JSON.stringify(result.score)).toBe("pass");
    expect(result.score!.details.map((detail) => [detail.type, detail.pass])).toEqual([
      ["status", true],
      ["json_equal", true]
    ]);
    expect(job.candidate).toMatchObject({ releaseEligible: true });
  });

  it("is inconclusive, saying the golden run has no recorded MCP calls, when it was saved without recording", async () => {
    const context = await createTestContext();
    const cookie = await login(context);
    const { golden, job } = await replayQuickstart(context, cookie, false);
    expect(golden.capabilities).toMatchObject({ mcp: "none" });
    expect(job.summary).toMatchObject({ total: 1, pass: 0 });
    const text = JSON.stringify(job.results);
    expect(text).not.toContain("Unknown MCP server adapter");
    const detail = await call(context, "GET", `/api/replay/runs/${job.id}/results/${job.results[0]!.id}`, cookie);
    expect(detail.statusCode, detail.body).toBe(200);
    const body = detail.body;
    expect(body).not.toContain("Unknown MCP server adapter");
    expect(body).toContain("had no recorded answer");
    expect(body).toContain("Record MCP calls");
    expect(job.results[0]!.verdict).toBe("error");
  });
});
