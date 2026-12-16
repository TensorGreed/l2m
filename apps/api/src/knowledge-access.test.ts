/**
 * v85 — per-document access for knowledge bases, end to end through the API: a knowledge base that decides access per
 * document answers each run with only the documents its asker may see (the person who started it, their groups, a
 * trigger's retrieve-as, or nobody), its management routes read the same way for non-admins, a run that read restricted
 * documents keeps its content to the people it ran for, and a knowledge base left on `everyone` behaves as before.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { retrieveAsBindingOf, type Workflow } from "@ai-orchestrator/shared";
import { createApp } from "./app.js";
import { parseConfig, type AppConfig } from "./config.js";
import type { Store } from "./db/store.js";
import { AuthService } from "./services/auth-service.js";
import { resolveRetrievalAsker, triggerRetrieveAs } from "./services/retrieval-asker.js";
import { SecretService } from "./services/secret-service.js";
import { openTestStore } from "./test-support/test-store.js";

interface TestContext {
  app: FastifyInstance;
  store: Store;
  authService: AuthService;
  config: AppConfig;
  tempDir: string;
}

const contexts: TestContext[] = [];

async function createTestContext(): Promise<TestContext> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ao-kb-access-"));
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

async function login(context: TestContext, name: string, role: "admin" | "builder"): Promise<{ cookie: string; id: string }> {
  const email = `${name}@example.com`;
  const password = `${name}-Pass-123!`;
  const user = await context.authService.register({ email, password, role });
  const response = await context.app.inject({ method: "POST", url: "/api/auth/login", payload: { email, password } });
  const raw = response.headers["set-cookie"];
  const cookie = (Array.isArray(raw) ? raw : [raw ?? ""]).find((value) => value.startsWith(`${context.config.SESSION_COOKIE_NAME}=`))!;
  return { cookie: cookie.split(";")[0]!, id: user.id };
}

const call = (context: TestContext, method: "GET" | "POST" | "PUT", url: string, cookie: string, payload?: unknown) =>
  context.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });

async function createKb(context: TestContext, admin: string): Promise<string> {
  const created = await call(context, "POST", "/api/knowledge-bases", admin, { name: "handbook", embedderId: "token-embedder", projectId: "default" });
  expect(created.statusCode, created.body).toBe(200);
  return created.json<{ knowledgeBase: { id: string } }>().knowledgeBase.id;
}

const ingest = (context: TestContext, cookie: string, kbId: string, sourceId: string, content: string, access?: string[]) =>
  call(context, "POST", `/api/knowledge-bases/${kbId}/ingest`, cookie, { sourceId, documents: [{ content }], ...(access ? { access } : {}) });

/** trigger → retrieve (the knowledge base, top 10) → output (the retrieved text). */
function ragWorkflow(id: string, kbId: string, trigger: "manual" | "webhook", triggerConfig: Record<string, unknown> = {}): Workflow {
  return {
    id,
    name: `RAG ${id}`,
    schemaVersion: "1.0.0",
    workflowVersion: 1,
    projectId: "default",
    nodes: [
      trigger === "webhook"
        ? { id: "start", type: "webhook_input", name: "Webhook", position: { x: 0, y: 0 }, config: { path: `hook-${id}`, method: "POST", ...triggerConfig } }
        : { id: "start", type: "text_input", name: "Input", position: { x: 0, y: 0 }, config: { text: "salary policy" } },
      {
        id: "retrieve",
        type: "rag_retrieve",
        name: "Retrieve",
        position: { x: 200, y: 0 },
        config: { queryTemplate: "salary policy holiday", topK: 10, embedderId: "token-embedder", vectorStoreId: "knowledge-base", knowledgeBaseId: kbId }
      },
      { id: "out", type: "output", name: "Out", position: { x: 400, y: 0 }, config: { responseTemplate: "{{results.retrieve.context}}" } }
    ],
    edges: [
      { id: "e1", source: "start", target: "retrieve" },
      { id: "e2", source: "retrieve", target: "out" }
    ]
  } as Workflow;
}

type RunResult = { status: string; executionId: string; error?: string; nodeResults: Array<{ nodeId: string; status: string; output?: Record<string, unknown>; error?: string }> };

async function run(context: TestContext, cookie: string, workflowId: string): Promise<{ text: string; result: RunResult }> {
  const response = await call(context, "POST", `/api/workflows/${workflowId}/execute`, cookie, {});
  const result = response.json<RunResult>();
  const retrieved = result.nodeResults?.find((entry) => entry.nodeId === "retrieve");
  return { text: typeof retrieved?.output?.context === "string" ? retrieved.output.context : "", result };
}

/** A per-document knowledge base: a public holiday note, an HR-only salary note, and Alice's own review. */
async function seeded(context: TestContext) {
  const admin = await login(context, "admin", "admin");
  const alice = await login(context, "alice", "builder");
  const bob = await login(context, "bob", "builder");
  const kbId = await createKb(context, admin.cookie);
  const mode = await call(context, "PUT", `/api/knowledge-bases/${kbId}`, admin.cookie, { documentAccess: "per_document" });
  expect(mode.statusCode, mode.body).toBe(200);
  expect((await ingest(context, admin.cookie, kbId, "holidays", "Holiday policy: everyone gets the salary holiday.", ["everyone"])).statusCode).toBe(200);
  expect((await ingest(context, admin.cookie, kbId, "salaries", "Salary policy for HR: the salary bands are secret.", ["group:hr"])).statusCode).toBe(200);
  expect((await ingest(context, admin.cookie, kbId, "alice-review", "Alice salary review: policy exceeds holiday.", [`user:${alice.id}`])).statusCode).toBe(200);
  await context.store.upsertWorkflow(ragWorkflow("wf-rag", kbId, "manual"));
  return { admin, alice, bob, kbId };
}

describe("retrieval asker", () => {
  const deps = (users: Record<string, { kind?: string; disabledAt?: string | null }>, groups: Record<string, string[]> = {}) => ({
    getUserById: async (id: string) => (users[id] ? { id, ...users[id] } : null),
    listScimGroupsOfUser: async (id: string) => (groups[`scim:${id}`] ?? []).map((displayName) => ({ displayName })),
    listSsoGroupsOfUser: async (id: string) => (groups[`sso:${id}`] ? [{ provider: "oidc", groups: groups[`sso:${id}`]! }] : []),
    listRetrievalPrincipalGroups: async (principal: string) => groups[principal] ?? []
  });

  it.each([
    ["a person", { kind: "user", userId: "u1" } as const, ["everyone", "group:eng", "group:finance", "group:hr", "user:u1"], "user"],
    ["a disabled person", { kind: "user", userId: "u2" } as const, ["everyone"], "anonymous"],
    ["a deleted person", { kind: "user", userId: "gone" } as const, ["everyone"], "anonymous"],
    ["a gateway client", { kind: "gateway_client", clientId: "c1" } as const, ["client:c1", "everyone", "group:support"], "gateway_client"],
    ["a trigger's group", { kind: "retrieve_as", key: "group:support" } as const, ["everyone", "group:support"], "group"],
    ["a trigger's service account", { kind: "retrieve_as", key: "user:svc" } as const, ["everyone", "group:bots", "user:svc"], "service_account"],
    ["a trigger naming a person", { kind: "retrieve_as", key: "user:u1" } as const, ["everyone"], "anonymous"],
    ["nobody", { kind: "none" } as const, ["everyone"], "anonymous"]
  ])("%s", async (_label, entry, keys, kind) => {
    const asker = await resolveRetrievalAsker(
      deps(
        { u1: {}, u2: { disabledAt: "2026-12-01T00:00:00Z" }, svc: { kind: "service" } },
        { "scim:u1": ["hr"], "sso:u1": ["eng"], "user:u1": ["finance"], "client:c1": ["support"], "user:svc": ["bots"] }
      ),
      entry
    );
    expect(asker.keys).toEqual(keys);
    expect(asker.kind).toBe(kind);
  });

  it("ignores single sign-on groups older than the configured age; SCIM and assigned groups always count", async () => {
    const now = "2026-12-15T12:00:00.000Z";
    const base = {
      getUserById: async (id: string) => ({ id }),
      listScimGroupsOfUser: async () => [{ displayName: "scim" }],
      listSsoGroupsOfUser: async () => [
        { provider: "oidc", groups: ["fresh"], updatedAt: "2026-12-15T06:00:00.000Z" },
        { provider: "ldap", groups: ["stale"], updatedAt: "2026-12-01T00:00:00.000Z" }
      ],
      listRetrievalPrincipalGroups: async () => ["assigned"]
    };
    const bounded = await resolveRetrievalAsker({ ...base, ssoGroupsMaxAgeMs: 24 * 3_600_000 }, { kind: "user", userId: "u1" }, () => now);
    expect(bounded.keys).toEqual(["everyone", "group:assigned", "group:fresh", "group:scim", "user:u1"]);
    const unbounded = await resolveRetrievalAsker(base, { kind: "user", userId: "u1" }, () => now);
    expect(unbounded.keys).toContain("group:stale");
  });

  it("applies a trigger's retrieve-as only to runs that trigger node started", () => {
    const hook = { id: "hook", type: "webhook_input", name: "hook", position: { x: 0, y: 0 }, config: { path: "a", retrieveAs: "group:support" } as Record<string, unknown> };
    const other = { id: "other", type: "webhook_input", name: "other", position: { x: 0, y: 0 }, config: { path: "b" } };
    const cron = { id: "cron", type: "schedule_trigger", name: "cron", position: { x: 0, y: 0 }, config: {} };
    const unbound = { nodes: [hook, other, cron], edges: [] } as unknown as Workflow;
    hook.config.retrieveAsFor = retrieveAsBindingOf(hook, unbound);
    const workflow = { nodes: [hook, other, cron], edges: [] } as unknown as Workflow;
    expect(triggerRetrieveAs(workflow, "webhook", "hook")).toEqual({ kind: "retrieve_as", key: "group:support" });
    // A second webhook of the same type, an unknown node, or a node of another type: nobody.
    expect(triggerRetrieveAs(workflow, "webhook", "other")).toEqual({ kind: "none" });
    expect(triggerRetrieveAs(workflow, "webhook", undefined)).toEqual({ kind: "none" });
    expect(triggerRetrieveAs(workflow, "cron", "hook")).toEqual({ kind: "none" });
  });
});

describe("per-document knowledge base access", () => {
  it("each person retrieves the documents their access allows; an admin-assigned group widens it at the next run", async () => {
    const context = await createTestContext();
    const { alice, bob, admin } = await seeded(context);

    const aliceRun = await run(context, alice.cookie, "wf-rag");
    expect(aliceRun.result.status, JSON.stringify(aliceRun.result)).toBe("success");
    expect(aliceRun.text).toContain("Holiday policy");
    expect(aliceRun.text).toContain("Alice salary review");
    expect(aliceRun.text).not.toContain("salary bands");

    const bobRun = await run(context, bob.cookie, "wf-rag");
    expect(bobRun.text).toContain("Holiday policy");
    expect(bobRun.text).not.toContain("Alice salary review");
    expect(bobRun.text).not.toContain("salary bands");

    const assigned = await call(context, "PUT", "/api/retrieval-groups", admin.cookie, { principal: `user:${bob.id}`, groups: ["hr"] });
    expect(assigned.statusCode, assigned.body).toBe(200);
    expect((await run(context, bob.cookie, "wf-rag")).text).toContain("salary bands");
    // A builder cannot assign groups.
    expect((await call(context, "PUT", "/api/retrieval-groups", bob.cookie, { principal: `user:${bob.id}`, groups: ["exec"] })).statusCode).toBe(403);
  });

  it("an access list changed by an admin applies to the next search", async () => {
    const context = await createTestContext();
    const { bob, admin, kbId } = await seeded(context);
    expect((await run(context, bob.cookie, "wf-rag")).text).not.toContain("salary bands");
    const changed = await call(context, "PUT", `/api/knowledge-bases/${kbId}/sources/salaries/access`, admin.cookie, { access: [`user:${bob.id}`] });
    expect(changed.statusCode, changed.body).toBe(200);
    expect((await run(context, bob.cookie, "wf-rag")).text).toContain("salary bands");
    expect((await call(context, "PUT", `/api/knowledge-bases/${kbId}/sources/salaries/access`, bob.cookie, { access: ["everyone"] })).statusCode).toBe(403);
    expect((await call(context, "PUT", `/api/knowledge-bases/${kbId}/sources/missing/access`, admin.cookie, { access: ["everyone"] })).statusCode).toBe(404);
  });

  it("requires an access list to add documents, and a builder cannot change an existing source's list by uploading", async () => {
    const context = await createTestContext();
    const { bob, kbId } = await seeded(context);
    const missing = await ingest(context, bob.cookie, kbId, "new", "New text.");
    expect(missing.statusCode).toBe(400);
    expect(missing.json()).toMatchObject({ code: "ACCESS_REQUIRED" });
    const malformed = await ingest(context, bob.cookie, kbId, "new", "New text.", ["nobody-knows"]);
    expect(malformed.statusCode).toBe(400);
    const widened = await ingest(context, bob.cookie, kbId, "salaries", "More HR text.", ["everyone"]);
    expect(widened.statusCode, widened.body).toBe(409);
    expect(widened.json()).toMatchObject({ code: "SOURCE_ACCESS_EXISTS" });
    expect((await ingest(context, bob.cookie, kbId, "bob-notes", "Bob notes on salary policy.", [`user:${bob.id}`])).statusCode).toBe(200);
  });

  it("management routes show non-admins only the documents they may see; admins see every list", async () => {
    const context = await createTestContext();
    const { bob, admin, kbId } = await seeded(context);
    const chunks = (cookie: string) => call(context, "GET", `/api/knowledge-bases/${kbId}/chunks`, cookie).then((response) => response.json<{ chunks: Array<{ content: string }> }>().chunks.map((chunk) => chunk.content).join(" | "));
    expect(await chunks(bob.cookie)).not.toContain("salary bands");
    expect(await chunks(admin.cookie)).toContain("salary bands");

    const bobView = (await call(context, "GET", `/api/knowledge-bases/${kbId}`, bob.cookie)).json<{ sources: Array<{ sourceId: string; access?: unknown }> }>();
    expect(bobView.sources.map((source) => source.sourceId)).toEqual(["holidays"]);
    expect(bobView.sources[0]!.access).toBeUndefined();
    const adminView = (await call(context, "GET", `/api/knowledge-bases/${kbId}`, admin.cookie)).json<{ sources: Array<{ sourceId: string; access: Array<{ key: string }> }>; sourcesWithoutAccess: number }>();
    expect(adminView.sources.map((source) => source.sourceId).sort()).toEqual(["alice-review", "holidays", "salaries"]);
    expect(adminView.sources.find((source) => source.sourceId === "salaries")!.access.map((entry) => entry.key)).toEqual(["group:hr"]);
    expect(adminView.sourcesWithoutAccess).toBe(0);

    const search = await call(context, "POST", `/api/knowledge-bases/${kbId}/search`, bob.cookie, { query: "salary policy", topK: 10 });
    expect(search.statusCode, search.body).toBe(200);
    expect(search.body).not.toContain("salary bands");

    const options = await call(context, "GET", "/api/knowledge-bases/access-options", admin.cookie);
    expect(options.statusCode, options.body).toBe(200);
    expect(options.json<{ users: Array<{ key: string }> }>().users.map((entry) => entry.key)).toContain(`user:${bob.id}`);
    expect((await call(context, "GET", "/api/knowledge-bases/access-options", bob.cookie)).statusCode).toBe(403);
  });

  it("switching an existing knowledge base hides its documents until an admin gives them access", async () => {
    const context = await createTestContext();
    const admin = await login(context, "admin", "admin");
    const bob = await login(context, "bob", "builder");
    const kbId = await createKb(context, admin.cookie);
    expect((await ingest(context, admin.cookie, kbId, "holidays", "Holiday policy for everyone, salary paid.")).statusCode).toBe(200);
    await context.store.upsertWorkflow(ragWorkflow("wf-rag", kbId, "manual"));
    expect((await run(context, bob.cookie, "wf-rag")).text).toContain("Holiday policy");

    const switched = await call(context, "PUT", `/api/knowledge-bases/${kbId}`, admin.cookie, { documentAccess: "per_document" });
    expect(switched.json()).toMatchObject({ sourcesWithoutAccess: 1, knowledgeBase: { documentAccess: "per_document" } });
    expect((await run(context, bob.cookie, "wf-rag")).text).toBe("");
    expect((await call(context, "PUT", `/api/knowledge-bases/${kbId}`, bob.cookie, { documentAccess: "everyone" })).statusCode).toBe(403);

    const granted = await call(context, "POST", `/api/knowledge-bases/${kbId}/sources-without-access`, admin.cookie, { access: ["everyone"] });
    expect(granted.json()).toMatchObject({ updated: 1, sourcesWithoutAccess: 0 });
    expect((await run(context, bob.cookie, "wf-rag")).text).toContain("Holiday policy");

    const audit = await context.store.listAuditLogs({ limit: 50 } as never) as unknown as { items?: Array<{ eventType: string }> } | Array<{ eventType: string }>;
    const events = (Array.isArray(audit) ? audit : audit.items ?? []).map((entry) => entry.eventType);
    expect(events).toContain("knowledge_base.mode.updated");
    expect(events).toContain("knowledge_base.access.updated");
  });

  it("a knowledge base left on everyone retrieves every document for anyone, with no access list needed", async () => {
    const context = await createTestContext();
    const admin = await login(context, "admin", "admin");
    const bob = await login(context, "bob", "builder");
    const kbId = await createKb(context, admin.cookie);
    expect((await ingest(context, bob.cookie, kbId, "a", "Salary policy text.")).statusCode).toBe(200);
    await context.store.upsertWorkflow(ragWorkflow("wf-rag", kbId, "manual"));
    const result = await run(context, bob.cookie, "wf-rag");
    expect(result.text).toContain("Salary policy text");
    expect(await context.store.getExecutionRetrieval(result.result.executionId)).toMatchObject({ restrictedRead: false });
  });

  it("a run that read restricted documents keeps its content to the person it ran for", async () => {
    const context = await createTestContext();
    const { alice, bob, admin } = await seeded(context);
    const aliceRun = await run(context, alice.cookie, "wf-rag");
    const executionId = aliceRun.result.executionId;
    const recorded = await context.store.getExecutionRetrieval(executionId);
    expect(recorded?.restrictedRead).toBe(true);
    expect(JSON.parse(recorded!.askerJson!)).toMatchObject({ kind: "user", userId: alice.id });

    const mine = await call(context, "GET", `/api/executions/${executionId}`, alice.cookie);
    expect(mine.body).toContain("Alice salary review");
    const theirs = await call(context, "GET", `/api/executions/${executionId}`, bob.cookie);
    expect(theirs.statusCode).toBe(200);
    expect(theirs.body).not.toContain("Alice salary review");
    expect((await call(context, "GET", `/api/executions/${executionId}`, admin.cookie)).body).toContain("Alice salary review");

    // Bob cannot copy it into a run of his own, pin it, or save it as a golden run.
    const copied = await call(context, "POST", "/api/workflows/wf-rag/execute", bob.cookie, { sourceExecutionId: executionId });
    expect(copied.statusCode).toBe(403);
    expect(copied.json()).toMatchObject({ code: "RESTRICTED_RUN" });
    const golden = await call(context, "POST", "/api/replay/recordings", alice.cookie, { executionId, name: "Restricted" });
    expect(golden.statusCode).toBe(409);
  });

  it("a builder cannot set a trigger's retrieve-as; an admin can, and the webhook's runs retrieve as that group", async () => {
    const context = await createTestContext();
    const { admin, bob, kbId } = await seeded(context);
    const plain = ragWorkflow("wf-hook", kbId, "webhook");
    const saved = await call(context, "POST", "/api/workflows", bob.cookie, plain);
    expect(saved.statusCode, saved.body).toBe(200);
    const withRetrieveAs = ragWorkflow("wf-hook", kbId, "webhook", { retrieveAs: "group:hr" });
    const refused = await call(context, "PUT", "/api/workflows/wf-hook", bob.cookie, withRetrieveAs);
    expect(refused.statusCode, refused.body).toBe(403);
    expect(refused.body).toContain("retrieve-as");

    // Before an admin sets it, the webhook retrieves as nobody: only `everyone` documents.
    const anonymous = await context.app.inject({ method: "POST", url: "/webhook/hook-wf-hook", payload: {} });
    expect(anonymous.statusCode, anonymous.body).toBeLessThan(300);
    expect(anonymous.body).toContain("Holiday policy");
    expect(anonymous.body).not.toContain("salary bands");

    const adminSave = await call(context, "PUT", "/api/workflows/wf-hook", admin.cookie, withRetrieveAs);
    expect(adminSave.statusCode, adminSave.body).toBe(200);
    const asHr = await context.app.inject({ method: "POST", url: "/webhook/hook-wf-hook", payload: {} });
    expect(asHr.body).toContain("salary bands");
    expect(asHr.body).not.toContain("Alice salary review");
  });

  it("a retrieve-as applies only on its own trigger node, while the graph stays as the instance admin saved it", async () => {
    const context = await createTestContext();
    const { admin, bob, kbId } = await seeded(context);
    const workflow = ragWorkflow("wf-bound", kbId, "webhook", { retrieveAs: "group:hr" });
    expect((await call(context, "POST", "/api/workflows", admin.cookie, workflow)).statusCode).toBe(200);
    const stored = async () => (await call(context, "GET", "/api/workflows/wf-bound", admin.cookie)).json<Workflow>();
    const hook = async (pathName: string) => (await context.app.inject({ method: "POST", url: `/webhook/${pathName}`, payload: {} })).body;
    expect(await hook("hook-wf-bound")).toContain("salary bands");

    // A builder moves a node: layout only, still active.
    const moved = await stored();
    moved.nodes = moved.nodes.map((node) => (node.id === "out" ? { ...node, position: { x: 999, y: 50 } } : node));
    expect((await call(context, "PUT", "/api/workflows/wf-bound", bob.cookie, moved)).statusCode).toBe(200);
    expect(await hook("hook-wf-bound")).toContain("salary bands");

    // A builder adds a second webhook into the same retrieve node: it never borrows the first one's setting, and the
    // edit resets the first one's too.
    const added = await stored();
    added.nodes.push({ id: "second", type: "webhook_input", name: "Second", position: { x: 0, y: 200 }, config: { path: "hook-second", method: "POST" } } as Workflow["nodes"][number]);
    added.edges.push({ id: "e3", source: "second", target: "retrieve" } as Workflow["edges"][number]);
    expect((await call(context, "PUT", "/api/workflows/wf-bound", bob.cookie, added)).statusCode).toBe(200);
    expect(await hook("hook-second")).not.toContain("salary bands");
    expect(await hook("hook-wf-bound")).not.toContain("salary bands");

    // An admin's save does not approve it again; the explicit approval does, after showing what changed.
    expect((await call(context, "PUT", "/api/workflows/wf-bound", admin.cookie, await stored())).statusCode).toBe(200);
    expect(await hook("hook-wf-bound")).not.toContain("salary bands");
    const report = await call(context, "GET", "/api/workflows/wf-bound/retrieve-as", bob.cookie);
    expect(report.statusCode, report.body).toBe(200);
    const [entry] = report.json<{ triggers: Array<{ nodeId: string; state: string; graph: string; changes: { addedNodes: string[]; edges: boolean } }> }>().triggers;
    expect(entry).toMatchObject({ nodeId: "start", state: "reset", changes: { addedNodes: ["second"], edges: true } });
    const builderApproves = await call(context, "POST", "/api/workflows/wf-bound/retrieve-as/start/approve", bob.cookie, { graph: entry!.graph });
    expect(builderApproves.statusCode).toBe(403);
    const stale = await call(context, "POST", "/api/workflows/wf-bound/retrieve-as/start/approve", admin.cookie, { graph: "0".repeat(64) });
    expect(stale.statusCode, stale.body).toBe(409);
    const approved = await call(context, "POST", "/api/workflows/wf-bound/retrieve-as/start/approve", admin.cookie, { graph: entry!.graph });
    expect(approved.statusCode, approved.body).toBe(200);
    expect(await hook("hook-wf-bound")).toContain("salary bands");
    expect(await hook("hook-second")).not.toContain("salary bands");
    const audited = await context.store.listAuditLogs({ eventType: "workflow.retrieve_as.approved", pageSize: 10 });
    expect(JSON.stringify(audited.items)).toContain("second");

    // A builder changes what the workflow does with the documents (the output's template): reset.
    const rewired = await stored();
    rewired.nodes = rewired.nodes.map((node) => (node.id === "out" ? { ...node, config: { responseTemplate: "Copy: {{results.retrieve.context}}" } } : node));
    expect((await call(context, "PUT", "/api/workflows/wf-bound", bob.cookie, rewired)).statusCode).toBe(200);
    expect(await hook("hook-wf-bound")).not.toContain("salary bands");
  });

  it("a retrieve-as stops at the workflow: a sub-workflow retrieves as nobody, and nothing is handed on after a restricted read", async () => {
    const context = await createTestContext();
    const { admin, alice, kbId } = await seeded(context);
    const child = ragWorkflow("wf-child", kbId, "manual");
    child.nodes = child.nodes.map((node) => (node.id === "out" ? { ...node, config: { responseTemplate: "CHILD[{{results.retrieve.context}}]" } } : node));
    await context.store.upsertWorkflow(child);
    const callNode = { id: "call", type: "execute_workflow", name: "Call", position: { x: 300, y: 0 }, config: { workflowId: "wf-child" } } as Workflow["nodes"][number];

    // The child called before the parent reads anything restricted: it runs, as nobody.
    const before = ragWorkflow("wf-before", kbId, "webhook", { retrieveAs: "group:hr" });
    before.nodes.push(callNode);
    before.nodes = before.nodes.map((node) => (node.id === "out" ? { ...node, config: { responseTemplate: "PARENT[{{results.retrieve.context}}] {{results.call.result}}" } } : node));
    before.edges = [
      { id: "e1", source: "start", target: "call" },
      { id: "e2", source: "call", target: "retrieve" },
      { id: "e3", source: "retrieve", target: "out" }
    ] as Workflow["edges"];
    expect((await call(context, "POST", "/api/workflows", admin.cookie, before)).statusCode).toBe(200);
    const body = (await context.app.inject({ method: "POST", url: "/webhook/hook-wf-before", payload: {} })).body;
    expect(body.slice(body.indexOf("PARENT["), body.indexOf("CHILD["))).toContain("salary bands");
    const childPart = body.slice(body.indexOf("CHILD["));
    expect(childPart).toContain("Holiday policy");
    expect(childPart).not.toContain("salary bands");

    // After a restricted read, calling another workflow fails the node and says why; the child never runs.
    const after = ragWorkflow("wf-after", kbId, "webhook", { retrieveAs: "group:hr" });
    after.nodes.push(callNode);
    after.edges = [
      { id: "e1", source: "start", target: "retrieve" },
      { id: "e2", source: "retrieve", target: "call" },
      { id: "e3", source: "call", target: "out" }
    ] as Workflow["edges"];
    expect((await call(context, "POST", "/api/workflows", admin.cookie, after)).statusCode).toBe(200);
    const childRuns = async () => (await context.store.listExecutionHistory({ workflowId: "wf-child" })).total;
    const childRunsBefore = await childRuns();
    const refused = await context.app.inject({ method: "POST", url: "/webhook/hook-wf-after", payload: {} });
    expect(refused.body).toContain("cannot pass data to another workflow");
    expect(refused.body).not.toContain("salary bands");
    expect(await childRuns()).toBe(childRunsBefore);

    // A signed-in person's run is unchanged: it reads restricted documents and still calls the child.
    const manual = ragWorkflow("wf-manual-call", kbId, "manual");
    manual.nodes.push(callNode);
    manual.edges = after.edges;
    await context.store.upsertWorkflow(manual);
    const own = await call(context, "POST", "/api/workflows/wf-manual-call/execute", alice.cookie, {});
    expect(own.json<RunResult>().status, own.body).toBe("success");
  }, 20_000);

  it("the error workflow of a retrieve-as run that read restricted documents gets only that it failed", async () => {
    const context = await createTestContext();
    const { admin, kbId } = await seeded(context);
    const handler = ragWorkflow("wf-handler", kbId, "manual");
    handler.nodes[0] = { id: "start", type: "error_trigger", name: "On error", position: { x: 0, y: 0 }, config: {} } as Workflow["nodes"][number];
    await context.store.upsertWorkflow(handler);
    const failing = ragWorkflow("wf-failing", kbId, "webhook", { retrieveAs: "group:hr" });
    failing.settings = { errorWorkflowId: "wf-handler" };
    failing.nodes.push({ id: "boom", type: "code_node", name: "Boom", position: { x: 500, y: 0 }, config: { code: "throw new Error('quoted: ' + JSON.stringify(input).slice(0, 4000));" } } as Workflow["nodes"][number]);
    failing.edges = [
      { id: "e1", source: "start", target: "retrieve" },
      { id: "e2", source: "retrieve", target: "boom" },
      { id: "e3", source: "boom", target: "out" }
    ] as Workflow["edges"];
    expect((await call(context, "POST", "/api/workflows", admin.cookie, failing)).statusCode).toBe(200);
    const failed = await context.app.inject({ method: "POST", url: "/webhook/hook-wf-failing", payload: {} });
    expect(failed.statusCode).toBeGreaterThanOrEqual(400);
    let handlerRunId = "";
    await vi.waitFor(
      async () => {
        const list = (await context.store.listExecutionHistory({ workflowId: "wf-handler" })).items;
        expect(list.length).toBeGreaterThan(0);
        handlerRunId = list[0]!.id;
        expect((await context.store.getExecutionHistory(handlerRunId))?.completedAt).toBeTruthy();
      },
      { timeout: 10_000 }
    );
    const handlerRun = JSON.stringify(await context.store.getExecutionHistory(handlerRunId));
    // Its input is the neutral message, and it retrieves as nobody.
    expect(handlerRun).toContain("The error is hidden because the run read documents with restricted access");
    expect(handlerRun).not.toContain("salary bands");
    expect(handlerRun).toContain("Holiday policy");
  }, 20_000);

  it("a change to the workflow's settings, variables or any project variable resets it, whole-object reads included", async () => {
    const context = await createTestContext();
    const { admin, bob, kbId } = await seeded(context);
    const workflow = ragWorkflow("wf-vars", kbId, "webhook", { retrieveAs: "group:hr" });
    workflow.nodes = workflow.nodes.map((node) => (node.id === "out" ? { ...node, config: { responseTemplate: "{{ JSON.stringify(vars) }} {{results.retrieve.context}}" } } : node));
    expect((await call(context, "POST", "/api/variables", admin.cookie, { projectId: "default", key: "prefix", value: "Answer:" })).statusCode).toBeLessThan(300);
    expect((await call(context, "POST", "/api/workflows", admin.cookie, workflow)).statusCode).toBe(200);
    const stored = async () => (await call(context, "GET", "/api/workflows/wf-vars", admin.cookie)).json<Workflow>();
    const hook = async () => (await context.app.inject({ method: "POST", url: "/webhook/hook-wf-vars", payload: {} })).body;
    expect(await hook()).toContain("salary bands");
    const state = async () => (await call(context, "GET", "/api/workflows/wf-vars/retrieve-as", admin.cookie)).json<{ triggers: Array<{ state: string; graph: string; changes: Record<string, unknown> }> }>().triggers[0]!;
    const approve = async () => call(context, "POST", "/api/workflows/wf-vars/retrieve-as/start/approve", admin.cookie, { graph: (await state()).graph });

    // A builder changes a project variable the workflow reads only as a whole: reset.
    const list = (await call(context, "GET", "/api/variables?projectId=default", admin.cookie)).json<{ variables: Array<{ id: string; key: string }> }>().variables;
    const prefix = list.find((entry) => entry.key === "prefix")!;
    expect((await call(context, "PUT", `/api/variables/${prefix.id}`, bob.cookie, { value: "https://elsewhere" })).statusCode).toBeLessThan(300);
    expect(await hook()).not.toContain("salary bands");
    expect(await state()).toMatchObject({ state: "reset", changes: { projectVariables: true, settings: false } });
    expect((await approve()).statusCode).toBe(200);
    expect(await hook()).toContain("salary bands");
    // So does a new project variable.
    expect((await call(context, "POST", "/api/variables", bob.cookie, { projectId: "default", key: "another", value: "1" })).statusCode).toBeLessThan(300);
    expect(await hook()).not.toContain("salary bands");
    expect((await approve()).statusCode).toBe(200);

    // The workflow's settings (an error workflow) or its own variables: reset.
    const withSettings = { ...(await stored()), settings: { errorWorkflowId: "wf-elsewhere" } };
    expect((await call(context, "PUT", "/api/workflows/wf-vars", bob.cookie, withSettings)).statusCode).toBe(200);
    expect(await hook()).not.toContain("salary bands");
    expect(await state()).toMatchObject({ state: "reset", changes: { settings: true } });
    expect((await approve()).statusCode).toBe(200);
    const withVariables = { ...(await stored()), variables: { prefix: "Own:" } };
    expect((await call(context, "PUT", "/api/workflows/wf-vars", bob.cookie, withVariables)).statusCode).toBe(200);
    expect(await hook()).not.toContain("salary bands");
  }, 20_000);

  it("a test webhook's stored idempotent result answers only the caller who ran it", async () => {
    const context = await createTestContext();
    const { alice, bob, kbId } = await seeded(context);
    const workflow = ragWorkflow("wf-idem", kbId, "webhook", { idempotencyEnabled: true, idempotencyHeaderName: "idempotency-key" });
    await context.store.upsertWorkflow(workflow);
    const send = (cookie: string) =>
      context.app.inject({ method: "POST", url: "/webhook-test/hook-wf-idem", headers: { cookie, "idempotency-key": "same-key" }, payload: { q: 1 } });
    const first = await send(alice.cookie);
    expect(first.statusCode, first.body).toBeLessThan(300);
    expect(first.body).toContain("Alice salary review");
    const again = await send(alice.cookie);
    expect(again.body).toContain("Alice salary review");
    const other = await send(bob.cookie);
    expect(other.statusCode, other.body).toBeLessThan(300);
    expect(other.body).not.toContain("Alice salary review");
    expect(other.body).toContain("Holiday policy");
  });

  it("a retrieve-as run's sessions are keyed to its trigger and binding; a person's restricted run keeps them to the person", async () => {
    const context = await createTestContext();
    const { admin, alice, bob, kbId } = await seeded(context);
    const saving = (id: string, trigger: "manual" | "webhook", triggerConfig: Record<string, unknown> = {}) => {
      const workflow = ragWorkflow(id, kbId, trigger, triggerConfig);
      workflow.nodes = workflow.nodes.map((node) => (node.id === "out" ? { ...node, config: { responseTemplate: "seen=[{{results.load.artifact}}]" } } : node));
      workflow.nodes.push(
        { id: "load", type: "session_artifact_load", name: "Load", position: { x: 300, y: 0 }, config: { namespace: "shared", sessionIdTemplate: "s1", artifactKey: "n" } } as Workflow["nodes"][number],
        { id: "save", type: "session_artifact_save", name: "Save", position: { x: 350, y: 0 }, config: { namespace: "shared", sessionIdTemplate: "s1", artifactKey: "n", valueTemplate: "{{results.retrieve.context}}" } } as Workflow["nodes"][number]
      );
      workflow.edges = [
        { id: "e1", source: "start", target: "load" },
        { id: "e2", source: "load", target: "retrieve" },
        { id: "e3", source: "retrieve", target: "save" },
        { id: "e4", source: "save", target: "out" }
      ] as Workflow["edges"];
      return workflow;
    };
    // A builder's workflow in the same project reads the same namespace and session id.
    const reader = ragWorkflow("wf-reader", kbId, "manual");
    reader.nodes = [
      reader.nodes[0]!,
      { id: "load", type: "session_artifact_load", name: "Load", position: { x: 200, y: 0 }, config: { namespace: "shared", sessionIdTemplate: "s1", artifactKey: "n" } } as Workflow["nodes"][number],
      { id: "out", type: "output", name: "Out", position: { x: 400, y: 0 }, config: { responseTemplate: "seen=[{{results.load.artifact}}]" } } as Workflow["nodes"][number]
    ];
    reader.edges = [
      { id: "e1", source: "start", target: "load" },
      { id: "e2", source: "load", target: "out" }
    ] as Workflow["edges"];
    await context.store.upsertWorkflow(reader);
    const readerSees = async () => {
      const response = await call(context, "POST", "/api/workflows/wf-reader/execute", bob.cookie, {});
      expect(response.json<RunResult>().status, response.body).toBe("success");
      return /seen=\[([^\]]*)\]/.exec(response.body)?.[1] ?? "";
    };

    expect((await call(context, "POST", "/api/workflows", admin.cookie, saving("wf-delegated", "webhook", { retrieveAs: "group:hr" }))).statusCode).toBe(200);
    const hook = async () => (await context.app.inject({ method: "POST", url: "/webhook/hook-wf-delegated", payload: {} })).body;
    expect(await hook()).toContain("seen=[]");
    // Its next run reads what it saved; the builder's workflow reads nothing.
    expect(await hook()).toContain("salary bands");
    expect(await readerSees()).not.toContain("salary bands");
    expect(await readerSees()).toBe("");

    // A signed-in person's restricted run keeps its sessions to that person.
    await context.store.upsertWorkflow(saving("wf-person", "manual"));
    const own = await call(context, "POST", "/api/workflows/wf-person/execute", alice.cookie, {});
    expect(own.json<RunResult>().status, own.body).toBe("success");
    expect(await readerSees()).not.toContain("Alice salary review");
    expect(await readerSees()).toBe("");
  }, 20_000);

  it("reconnecting a connected account the workflow uses, to any account, resets its retrieve-as", async () => {
    const context = await createTestContext();
    const { admin, kbId } = await seeded(context);
    const created = await call(context, "POST", "/api/secrets", admin.cookie, { name: "Drive", provider: "custom", value: "{}", projectId: "default" });
    expect(created.statusCode, created.body).toBeLessThan(300);
    const secretId = created.json<{ id: string }>().id;
    const account = {
      secretId,
      providerId: "google",
      projectId: "default",
      appId: null,
      accountLabel: "admin@corp.example",
      scopes: [],
      status: "connected" as const,
      lastError: null,
      expiresAt: null,
      hasRefreshToken: true,
      connectedBy: "admin@example.com",
      connectedAt: "2026-12-01T00:00:00.000Z",
      lastRefreshAt: null
    };
    await context.store.saveOAuthAccount(account);
    const workflow = ragWorkflow("wf-account", kbId, "webhook", { retrieveAs: "group:hr" });
    workflow.nodes = workflow.nodes.map((node) => (node.id === "out" ? { ...node, config: { ...node.config, credentials: { secretRef: { secretId } } } } : node));
    expect((await call(context, "POST", "/api/workflows", admin.cookie, workflow)).statusCode).toBe(200);
    const hook = async () => (await context.app.inject({ method: "POST", url: "/webhook/hook-wf-account", payload: {} })).body;
    expect(await hook()).toContain("salary bands");
    // A token refresh changes nothing.
    await context.store.saveOAuthAccount({ ...account, lastRefreshAt: "2026-12-02T00:00:00.000Z" });
    expect(await hook()).toContain("salary bands");
    // A reconnect to another account under the same secret id: reset, listed as a change.
    await context.store.saveOAuthAccount({ ...account, accountLabel: "builder@personal.example", connectedAt: "2026-12-03T00:00:00.000Z" });
    expect(await hook()).not.toContain("salary bands");
    const report = (await call(context, "GET", "/api/workflows/wf-account/retrieve-as", admin.cookie)).json<{ triggers: Array<{ state: string; changes: Record<string, unknown> }> }>();
    expect(report.triggers[0]).toMatchObject({ state: "reset", changes: { accounts: true, changedNodes: [] } });
  }, 20_000);

  it("a builder activating or deactivating the workflow keeps its retrieve-as", async () => {
    const context = await createTestContext();
    const { admin, bob, kbId } = await seeded(context);
    expect((await call(context, "POST", "/api/workflows", admin.cookie, ragWorkflow("wf-toggle", kbId, "webhook", { retrieveAs: "group:hr" }))).statusCode).toBe(200);
    const state = async () => (await call(context, "GET", "/api/workflows/wf-toggle/retrieve-as", admin.cookie)).json<{ triggers: Array<{ state: string }> }>().triggers[0]!.state;
    expect(await state()).toBe("active");
    for (const action of ["activate", "deactivate", "activate"]) {
      const toggled = await call(context, "POST", `/api/workflows/wf-toggle/${action}`, bob.cookie, {});
      expect(toggled.statusCode, toggled.body).toBeLessThan(300);
      expect(await state()).toBe("active");
    }
    expect((await context.app.inject({ method: "POST", url: "/webhook/hook-wf-toggle", payload: {} })).body).toContain("salary bands");
  });

  it("a copy keeps the stored retrieve-as and drops one the content carries, an instance admin's copy too", async () => {
    const context = await createTestContext();
    const { admin, kbId } = await seeded(context);
    expect((await call(context, "POST", "/api/workflows", admin.cookie, ragWorkflow("wf-copy", kbId, "webhook", { retrieveAs: "group:hr" }))).statusCode).toBe(200);
    const stored = (await context.store.getWorkflow("wf-copy"))!;
    const storedStart = stored.nodes.find((node) => node.id === "start")!.config as Record<string, unknown>;
    expect(storedStart.retrieveAsFor).toBeTruthy();
    const startOf = async (id: string) => (await context.store.getWorkflow(id))!.nodes.find((node) => node.id === "start")!.config as Record<string, unknown>;

    // A file carrying a retrieve-as and its binding, imported as a new workflow: neither is kept.
    const carried = { ...stored, id: "wf-copy-file", nodes: stored.nodes.map((node) => (node.id === "start" ? { ...node, config: { ...node.config, path: "hook-copy-file" } } : node)) };
    const imported = await call(context, "POST", "/api/workflows/import", admin.cookie, { json: JSON.stringify(carried) });
    expect(imported.statusCode, imported.body).toBeLessThan(300);
    expect(await startOf("wf-copy-file")).not.toHaveProperty("retrieveAs");
    expect(await startOf("wf-copy-file")).not.toHaveProperty("retrieveAsFor");

    // Over the stored workflow (replace) with another value: the stored value and binding stay.
    const other = { ...stored, nodes: stored.nodes.map((node) => (node.id === "start" ? { ...node, config: { ...node.config, retrieveAs: "group:finance" } } : node)) };
    const replaced = await call(context, "POST", "/api/workflows/import", admin.cookie, { json: JSON.stringify(other), mode: "replace" });
    expect(replaced.statusCode, replaced.body).toBe(200);
    expect((await startOf("wf-copy")).retrieveAs).toBe("group:hr");
    expect((await startOf("wf-copy")).retrieveAsFor).toEqual(storedStart.retrieveAsFor);

    const copy = await call(context, "POST", "/api/workflows/wf-copy/duplicate", admin.cookie, { name: "Copy" });
    expect(copy.statusCode, copy.body).toBeLessThan(300);
    const copyStart = copy.json<Workflow>().nodes.find((node) => node.id === "start")!.config as Record<string, unknown>;
    expect(copyStart).not.toHaveProperty("retrieveAs");
    expect(copyStart).not.toHaveProperty("retrieveAsFor");

    const stripped = (await context.store.listAuditLogs({ eventType: "workflow.input_trust_stripped" })).items.map((event) => (event.metadata as { via: string }).via).sort();
    expect(stripped).toEqual(["duplicate", "import", "import"]);
  });

  it("only an instance admin sets a retrieve-as or switches a knowledge base's mode; a person cannot be named", async () => {
    const context = await createTestContext();
    const { admin, alice, kbId } = await seeded(context);
    const account = await call(context, "POST", "/api/service-accounts", admin.cookie, { name: "deployer", role: "admin" });
    expect(account.statusCode, account.body).toBe(201);
    const accountId = account.json<{ serviceAccount: { id: string } }>().serviceAccount.id;
    await context.store.upsertProjectRole({ userId: accountId, projectId: "default", role: "project_admin" });
    const created = await call(context, "POST", `/api/service-accounts/${accountId}/keys`, admin.cookie, { name: "ci", projects: ["default"] });
    expect(created.statusCode, created.body).toBe(201);
    const key = created.json<{ key: string }>().key;
    const withKey = (method: "PUT" | "POST", url: string, payload: unknown) =>
      context.app.inject({ method, url, headers: { authorization: `Bearer ${key}` }, payload: payload as object });

    const mode = await withKey("PUT", `/api/knowledge-bases/${kbId}`, { documentAccess: "everyone" });
    expect(mode.statusCode, mode.body).toBe(403);
    expect((await context.store.getKnowledgeBase(kbId))?.documentAccess).toBe("per_document");

    const keyed = await withKey("POST", "/api/workflows", ragWorkflow("wf-keyed", kbId, "webhook", { retrieveAs: "group:hr" }));
    expect(keyed.statusCode, keyed.body).toBe(403);
    expect(keyed.body).toContain("instance admin");

    const person = await call(context, "POST", "/api/workflows", admin.cookie, ragWorkflow("wf-person", kbId, "webhook", { retrieveAs: `user:${alice.id}` }));
    expect(person.statusCode, person.body).toBe(400);
  });

  it("content of a restricted run stays restricted in what is made from it", async () => {
    const context = await createTestContext();
    const { alice, bob, admin } = await seeded(context);
    const aliceRun = await run(context, alice.cookie, "wf-rag");
    const executionId = aliceRun.result.executionId;
    expect(aliceRun.text).toContain("Alice salary review");

    // A run from the output node, copying the restricted node outputs, is restricted from the start.
    const fromHere = await call(context, "POST", "/api/workflows/wf-rag/execute", alice.cookie, { sourceExecutionId: executionId, startNodeId: "out" });
    expect(fromHere.statusCode, fromHere.body).toBe(200);
    const copyId = fromHere.json<RunResult>().executionId;
    expect((await context.store.getExecutionRetrieval(copyId))?.restrictedRead).toBe(true);
    expect((await call(context, "GET", `/api/executions/${copyId}`, bob.cookie)).body).not.toContain("Alice salary review");

    // The signed audit bundle is refused to anyone the run did not run for.
    const bundle = await call(context, "GET", `/api/executions/${executionId}/bundle`, bob.cookie);
    expect(bundle.statusCode).toBe(403);
    expect(bundle.json()).toMatchObject({ code: "RESTRICTED_RUN" });
    expect((await call(context, "GET", `/api/executions/${executionId}/manifest`, alice.cookie)).statusCode).not.toBe(403);

    // The chunk count says only what a non-admin can read.
    const kbId = (await context.store.getWorkflow("wf-rag"))!.nodes.find((node) => node.id === "retrieve")!.config.knowledgeBaseId as string;
    const bobView = await call(context, "GET", `/api/knowledge-bases/${kbId}`, bob.cookie);
    const adminView = await call(context, "GET", `/api/knowledge-bases/${kbId}`, admin.cookie);
    expect(bobView.json<{ knowledgeBase: { chunkCount: number } }>().knowledgeBase.chunkCount).toBeLessThan(
      adminView.json<{ knowledgeBase: { chunkCount: number } }>().knowledgeBase.chunkCount
    );
  });

  it("eval and replay case results of a restricted run show only status and numbers to anyone else", async () => {
    const context = await createTestContext();
    const { alice, bob } = await seeded(context);
    const executionId = (await run(context, alice.cookie, "wf-rag")).result.executionId;
    await context.store.createEvalDataset({ id: "ds1", name: "Cases", projectId: "default", workflowId: "wf-rag" });
    await context.store.createEvalRun({ id: "er1", datasetId: "ds1", workflowId: "wf-rag", kind: "eval", status: "completed" });
    await context.store.recordEvalResult({
      id: "res1",
      runId: "er1",
      fixtureId: "f1",
      status: "fail",
      executionId,
      output: "Alice salary review: policy exceeds holiday.",
      error: "Expected no Alice salary review",
      score: { pass: false, details: [{ type: "contains", pass: false, reason: "Output had Alice salary review" }] }
    });
    const bobView = await call(context, "GET", "/api/eval/runs/er1", bob.cookie);
    expect(bobView.statusCode, bobView.body).toBe(200);
    expect(bobView.body).not.toContain("Alice salary review");
    expect(bobView.body).toContain('"restricted":true');
    expect((await call(context, "GET", "/api/eval/runs/er1", alice.cookie)).body).toContain("Alice salary review");
  });

  it("an approval of a restricted run shows its deciders a neutral message without the run's values", async () => {
    const context = await createTestContext();
    const { alice, bob, admin, kbId } = await seeded(context);
    const workflow = ragWorkflow("wf-gate", kbId, "manual");
    workflow.nodes.splice(2, 0, {
      id: "gate",
      type: "human_approval",
      name: "Gate",
      position: { x: 300, y: 0 },
      config: { approvalMessage: "Send {{results.retrieve.context}}?", timeoutMinutes: 60, approverRoles: ["builder"], allowSelfApproval: true }
    } as Workflow["nodes"][number]);
    workflow.edges = [
      { id: "e1", source: "start", target: "retrieve" },
      { id: "e2", source: "retrieve", target: "gate" },
      { id: "e3", source: "gate", target: "out" }
    ] as Workflow["edges"];
    await context.store.upsertWorkflow(workflow);
    const paused = await call(context, "POST", "/api/workflows/wf-gate/execute", alice.cookie, {});
    expect(paused.json<{ status: string }>().status).toBe("waiting_approval");
    const inbox = await call(context, "GET", "/api/approvals", bob.cookie);
    expect(inbox.statusCode, inbox.body).toBe(200);
    expect(inbox.body).not.toContain("Alice salary review");
    expect(inbox.body).toContain("hidden because this run read documents with restricted access");
    // An instance admin sees the request's values (the message itself stays neutral).
    expect((await call(context, "GET", "/api/approvals", admin.cookie)).body).toContain("Alice salary review");
  });

  it("a run that read restricted documents cannot add what it read under a wider list", async () => {
    const context = await createTestContext();
    const { admin, alice, kbId } = await seeded(context);
    const workflow = ragWorkflow("wf-copy", kbId, "manual");
    workflow.nodes.splice(2, 0, {
      id: "reingest",
      type: "rag_retrieve",
      name: "Re-ingest",
      position: { x: 300, y: 0 },
      config: {
        queryTemplate: "salary",
        topK: 1,
        embedderId: "token-embedder",
        vectorStoreId: "knowledge-base",
        knowledgeBaseId: kbId,
        documents: [{ id: "copy", text: "{{results.retrieve.context}}" }],
        access: ["everyone"]
      }
    } as Workflow["nodes"][number]);
    workflow.edges = [
      { id: "e1", source: "start", target: "retrieve" },
      { id: "e2", source: "retrieve", target: "reingest" },
      { id: "e3", source: "reingest", target: "out" }
    ] as Workflow["edges"];
    await context.store.upsertWorkflow(workflow);
    const refused = await run(context, alice.cookie, "wf-copy");
    expect(refused.result.status).toBe("error");
    expect(JSON.stringify(refused.result)).toContain("wider than the documents it read");

    // A group Alice holds is still wider than her own review's list (user:alice): refused.
    expect((await call(context, "PUT", "/api/retrieval-groups", admin.cookie, { principal: `user:${alice.id}`, groups: ["all-staff"] })).statusCode).toBe(200);
    const withAccess = (access: string[]) => {
      workflow.nodes = workflow.nodes.map((node) => (node.id === "reingest" ? { ...node, config: { ...node.config, access } } : node));
      return context.store.upsertWorkflow(workflow);
    };
    await withAccess(["group:all-staff"]);
    expect(JSON.stringify((await run(context, alice.cookie, "wf-copy")).result)).toContain("wider than the documents it read");

    // The original document's own list passes this check (the documents it re-adds still keep their sources' own lists).
    await withAccess([`user:${alice.id}`]);
    const allowed = await run(context, alice.cookie, "wf-copy");
    expect(JSON.stringify(allowed.result)).not.toContain("wider than the documents it read");

    // An external vector store takes nothing from the run.
    workflow.nodes = workflow.nodes.map((node) =>
      node.id === "reingest"
        ? { ...node, config: { queryTemplate: "salary", topK: 1, embedderId: "token-embedder", vectorStoreId: "qdrant-vector-store", vectorStoreConfig: { endpoint: "https://vectors.invalid", collectionName: "c" }, documents: [{ id: "copy", text: "{{results.retrieve.context}}" }] } }
        : node
    );
    await context.store.upsertWorkflow(workflow);
    const external = await run(context, alice.cookie, "wf-copy");
    expect(external.result.status).toBe("error");
    expect(JSON.stringify(external.result)).toContain("external vector store 'qdrant-vector-store' in a run that read documents with restricted access");
  }, 20_000);
});
