/**
 * The gateway never passes a client's own credentials on to upstream MCP servers. A client authenticates to L2M with
 * its client token (and may send cookies, API keys or other credentials along); the upstream server sees only the
 * credential configured on its registry entry: the secret for bearer auth, nothing for a server without auth. Covered
 * for session-based clients and for MCP 2026-07-28 callers without sessions, on both stores (TEST_STORE).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { createApp } from "./app.js";
import { parseConfig, type AppConfig } from "./config.js";
import type { Store } from "./db/store.js";
import { AuthService } from "./services/auth-service.js";
import { SecretService } from "./services/secret-service.js";
import { openTestStore } from "./test-support/test-store.js";

/** The upstream MCP server: answers initialize, tools/list and tools/call, and records the headers of every request. */
const upstream = { base: "", requests: [] as IncomingHttpHeaders[], urls: [] as string[], bodies: [] as string[] };
let upstreamServer: Server;

beforeAll(async () => {
  upstreamServer = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      upstream.requests.push({ ...request.headers });
      upstream.urls.push(request.url ?? "");
      upstream.bodies.push(body);
      const rpc = JSON.parse(body || "{}") as { id?: unknown; method?: string };
      if (rpc.id === undefined) {
        response.writeHead(202);
        response.end();
        return;
      }
      const result =
        rpc.method === "initialize"
          ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "upstream", version: "1" } }
          : rpc.method === "tools/list"
            ? { tools: [{ name: "lookup", description: "Looks something up", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }] }
            : rpc.method === "tools/call"
              ? { content: [{ type: "text", text: "found" }] }
              : {};
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
    });
  });
  await new Promise<void>((resolve) => upstreamServer.listen(0, "127.0.0.1", resolve));
  upstream.base = `http://127.0.0.1:${(upstreamServer.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => upstreamServer.close(() => resolve()));
});

interface TestContext {
  app: FastifyInstance;
  store: Store;
  authService: AuthService;
  secretService: SecretService;
  config: AppConfig;
  tempDir: string;
}

const contexts: TestContext[] = [];

async function createTestContext(): Promise<TestContext> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ao-mcp-passthrough-"));
  const store = await openTestStore(path.join(tempDir, "orchestrator.db"));
  await store.ensureDefaultProject();
  const config = parseConfig({
    LOG_LEVEL: "warn",
    SEED_SAMPLE_WORKFLOWS: "false",
    SECRET_MASTER_KEY_BASE64: crypto.randomBytes(32).toString("base64"),
    COOKIE_SECURE: "false",
    RATE_LIMIT_ENABLED: "false",
    MCP_PROBE_INTERVAL_MS: "0",
    GIT_SYNC_WORKDIR: path.join(tempDir, "sync"),
    WEB_ORIGIN: "http://studio.example.test",
    MCP_GATEWAY_MODERN_PROTOCOL: "on"
  });
  const secretService = new SecretService(store, config.SECRET_MASTER_KEY_BASE64);
  const authService = new AuthService(store, config.SESSION_TTL_HOURS);
  const app = await createApp(config, store, secretService, authService);
  await app.ready();
  const context = { app, store, authService, secretService, config, tempDir };
  contexts.push(context);
  return context;
}

afterEach(async () => {
  upstream.requests = [];
  upstream.urls = [];
  upstream.bodies = [];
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

async function adminCookie(context: TestContext): Promise<string> {
  await context.authService.register({ email: "admin@example.com", password: "admin-Pass-123!", role: "admin" });
  const response = await context.app.inject({ method: "POST", url: "/api/auth/login", payload: { email: "admin@example.com", password: "admin-Pass-123!" } });
  expect(response.statusCode).toBe(200);
  const raw = response.headers["set-cookie"];
  const cookies = Array.isArray(raw) ? raw : [raw ?? ""];
  const cookie = cookies.find((value) => value.startsWith(`${context.config.SESSION_COOKIE_NAME}=`));
  expect(cookie).toBeTruthy();
  return cookie!.split(";")[0];
}

/** One upstream server behind a toolset and a client token; `auth` is how L2M authenticates to the upstream. */
async function setUp(context: TestContext, auth: { kind: "bearer"; secret: string } | { kind: "none" }) {
  const cookie = await adminCookie(context);
  const api = async (method: "POST" | "GET", url: string, payload?: unknown) =>
    await context.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  let secretRef: { secretId: string } | undefined;
  if (auth.kind === "bearer") {
    const created = await context.secretService.createSecret({ name: "Upstream token", provider: "mcp", value: auth.secret });
    secretRef = { secretId: created.secretId };
  }
  const server = await api("POST", "/api/mcp/servers", {
    name: "Upstream",
    adapterId: "http_mcp",
    connection: { endpoint: `${upstream.base}/mcp`, transport: "http_streamable", authType: auth.kind },
    ...(secretRef ? { secretRef } : {}),
    probeEnabled: false
  });
  expect(server.statusCode, server.body).toBe(201);
  const serverId = server.json<{ server: { id: string } }>().server.id;
  // The gateway lists the tools of the server's last probe.
  const probe = await api("POST", `/api/mcp/servers/${serverId}/probe`);
  expect(probe.json<{ probe: { ok: boolean } }>().probe.ok, probe.body).toBe(true);
  upstream.requests = [];
  upstream.urls = [];
  upstream.bodies = [];
  const toolset = await api("POST", "/api/mcp/toolsets", { name: "Lookups", projectId: "default", members: [{ kind: "server", serverId, toolGlob: "*" }] });
  expect(toolset.statusCode, toolset.body).toBe(201);
  const { slug, id: toolsetId } = toolset.json<{ toolset: { slug: string; id: string } }>().toolset;
  const client = await api("POST", "/api/mcp/clients", { name: "IDE", toolsetIds: [toolsetId], role: "builder" });
  expect(client.statusCode, client.body).toBe(201);
  return { slug, token: client.json<{ token: string }>().token, cookie };
}

/** Everything a client sends that could pass for a credential, next to its client token. */
function clientCredentials(token: string, cookie: string): Record<string, string> {
  return {
    authorization: `Bearer ${token}`,
    cookie: `${cookie}; upstream_session=client-cookie-value`,
    "x-api-key": "client-api-key-value",
    "proxy-authorization": "Basic Y2xpZW50OnByb3h5",
    "x-forwarded-access-token": "client-forwarded-token"
  };
}

function rpc(context: TestContext, slug: string, headers: Record<string, string>, body: unknown) {
  return context.app.inject({
    method: "POST",
    // A credential in the query string is not one the gateway reads, and it is not passed on either.
    url: `/mcp/${slug}?access_token=client-query-token`,
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    payload: JSON.stringify(body)
  });
}

/** Calls the upstream tool through a session, then as a 2026-07-28 caller without one. */
async function callBothWays(context: TestContext, slug: string, headers: Record<string, string>) {
  const init = await rpc(context, slug, headers, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "ide", version: "1" } }
  });
  expect(init.statusCode, init.body).toBe(200);
  const session = { ...headers, "mcp-session-id": init.headers["mcp-session-id"] as string };
  const listed = await rpc(context, slug, session, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
  const name = listed.json<{ result: { tools: Array<{ name: string }> } }>().result.tools[0]?.name;
  expect(name, listed.body).toBeTruthy();
  const legacy = await rpc(context, slug, session, {
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name, arguments: {}, _meta: { authorization: "Bearer client-meta-token" } }
  });
  expect(legacy.json<{ result: { isError?: boolean } }>().result.isError, legacy.body).not.toBe(true);
  const before = upstream.requests.length;

  const modern = await rpc(
    context,
    slug,
    { ...headers, "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": name },
    {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name,
        arguments: {},
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": { name: "modern", version: "1" }
        }
      }
    }
  );
  expect(modern.statusCode, modern.body).toBe(200);
  expect(modern.json<{ result: { isError?: boolean } }>().result.isError, modern.body).not.toBe(true);
  expect(upstream.requests.length).toBeGreaterThan(before);
}

const CLIENT_VALUES = ["client-cookie-value", "client-api-key-value", "Y2xpZW50OnByb3h5", "client-forwarded-token", "client-query-token", "client-meta-token"];

function expectNoClientCredential(token: string, cookie: string) {
  expect(upstream.requests.length).toBeGreaterThan(0);
  const cookieValue = cookie.split("=").slice(1).join("=");
  for (const [index, headers] of upstream.requests.entries()) {
    const flat = JSON.stringify(headers) + upstream.urls[index] + upstream.bodies[index];
    expect(flat.includes(token)).toBe(false);
    expect(flat.includes(cookieValue)).toBe(false);
    for (const value of CLIENT_VALUES) expect(flat.includes(value)).toBe(false);
    expect(headers.cookie).toBeUndefined();
    expect(headers["x-api-key"]).toBeUndefined();
    expect(headers["proxy-authorization"]).toBeUndefined();
  }
}

describe("gateway clients' credentials never reach upstream MCP servers", () => {
  it("sends the registry server's own secret upstream, not the client's token, cookies or keys", async () => {
    const context = await createTestContext();
    const registrySecret = `upstream-secret-${crypto.randomBytes(6).toString("hex")}`;
    const { slug, token, cookie } = await setUp(context, { kind: "bearer", secret: registrySecret });
    await callBothWays(context, slug, clientCredentials(token, cookie));

    expectNoClientCredential(token, cookie);
    expect(upstream.requests.every((headers) => headers.authorization === `Bearer ${registrySecret}`)).toBe(true);
  });

  it("sends no Authorization header upstream when the registry server has no auth", async () => {
    const context = await createTestContext();
    const { slug, token, cookie } = await setUp(context, { kind: "none" });
    await callBothWays(context, slug, clientCredentials(token, cookie));

    expectNoClientCredential(token, cookie);
    expect(upstream.requests.every((headers) => headers.authorization === undefined)).toBe(true);
  });
});
