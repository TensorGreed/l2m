/**
 * v84 — trusted issuer changes across replicas (HA_ENABLED on one Postgres database): each replica caches the enabled
 * issuers, and an admin change on one replica reaches the others over the cluster bus. The cache is stretched to an
 * hour here, so a replica that picks a change up within the test's wait can only have been told by the bus. Uses a local key set and test keys; no identity provider is contacted. Postgres only (skipped without
 * TEST_POSTGRES_URL).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { SignJWT, exportJWK, generateKeyPair, type CryptoKey } from "jose";
import type { McpClient, McpTrustedIssuer } from "@ai-orchestrator/shared";
import { createApp } from "./app.js";
import { parseConfig } from "./config.js";
import type { PostgresStore } from "./db/postgres-store.js";
import { GatewayIdentity } from "./mcp-gateway-identity.js";
import { AppLifecycle } from "./services/app-lifecycle.js";
import { AuthService } from "./services/auth-service.js";
import { SecretService } from "./services/secret-service.js";
import { createTestStore, noticePostgresSkipped, openTestStoreTwin, testPostgresUrl, type TestStore } from "./test-support/test-store.js";

const run = testPostgresUrl() ? describe : describe.skip;
if (!testPostgresUrl()) noticePostgresSkipped("trusted issuer changes across replicas");

const PUBLIC_URL = "https://gw.example.test";
/** How long a replica may take to pick a change up; the stretched cache lasts far longer. */
const WITHIN_CACHE_MS = 10_000;
const STRETCHED_CACHE_MS = 60 * 60 * 1000;

interface Replica {
  app: FastifyInstance;
  store: PostgresStore;
}

async function until<T>(read: () => T | Promise<T>, what: string, timeoutMs: number): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value) return value as NonNullable<T>;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

run("trusted issuer changes across replicas", () => {
  let primary: TestStore | undefined;
  const replicas: Replica[] = [];
  const tempDirs: string[] = [];
  const masterKey = crypto.randomBytes(32).toString("base64");
  let server: http.Server;
  let issuerUrl = "";
  let privateKey: CryptoKey;

  const defaultCacheMs = GatewayIdentity.issuerCacheMs;

  beforeAll(async () => {
    GatewayIdentity.issuerCacheMs = STRETCHED_CACHE_MS;
    const pair = await generateKeyPair("ES256", { extractable: true });
    privateKey = pair.privateKey;
    const jwk = { ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "ES256", use: "sig" };
    server = http.createServer((request, response) => {
      response.setHeader("content-type", "application/json");
      if (request.url === "/.well-known/openid-configuration") response.end(JSON.stringify({ issuer: issuerUrl, jwks_uri: `${issuerUrl}/keys` }));
      else if (request.url === "/keys") response.end(JSON.stringify({ keys: [jwk] }));
      else {
        response.statusCode = 404;
        response.end("{}");
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    issuerUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    GatewayIdentity.issuerCacheMs = defaultCacheMs;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  afterEach(async () => {
    for (const replica of replicas.splice(0)) {
      await replica.app.close();
      await replica.store.close();
    }
    await primary?.cleanup();
    primary = undefined;
    for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  }, 60_000);

  async function addReplica(name: string): Promise<Replica> {
    primary ??= await createTestStore({ kind: "postgres" });
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "l2m-identity-cluster-"));
    tempDirs.push(tempDir);
    const store = await openTestStoreTwin(primary, { maxConnections: 8 });
    await store.ensureDefaultProject();
    const config = parseConfig({
      LOG_LEVEL: "error",
      SEED_SAMPLE_WORKFLOWS: "false",
      SECRET_MASTER_KEY_BASE64: masterKey,
      COOKIE_SECURE: "false",
      RATE_LIMIT_ENABLED: "false",
      MCP_PROBE_INTERVAL_MS: "0",
      GIT_SYNC_WORKDIR: path.join(tempDir, "sync"),
      DB_TYPE: "postgres",
      DB_POSTGRESDB_HOST: "unused-the-store-is-passed-in",
      HA_ENABLED: "true",
      HA_INSTANCE_ID: name,
      HA_RENEW_INTERVAL_MS: "100",
      CLUSTER_HEARTBEAT_MS: "200",
      CLUSTER_INSTANCE_TIMEOUT_MS: "5000",
      WORKER_MODE: "api",
      MCP_GATEWAY_PUBLIC_URL: PUBLIC_URL
    });
    const app = await createApp(
      config,
      store,
      new SecretService(store, config.SECRET_MASTER_KEY_BASE64),
      new AuthService(store, config.SESSION_TTL_HOURS),
      undefined,
      undefined,
      undefined,
      { lifecycle: new AppLifecycle() }
    );
    await app.ready();
    const replica = { app, store };
    replicas.push(replica);
    return replica;
  }

  async function adminCookie(replica: Replica): Promise<string> {
    const email = "admin@example.com";
    const password = "admin-Pass-123!";
    if (!(await replica.store.getUserByEmail(email))) await new AuthService(replica.store, 24).register({ email, password, role: "admin" });
    const login = await replica.app.inject({ method: "POST", url: "/api/auth/login", payload: { email, password } });
    return String([login.headers["set-cookie"]].flat()[0]).split(";")[0]!;
  }

  async function initialize(replica: Replica, slug: string, token: string): Promise<number> {
    const response = await replica.app.inject({
      method: "POST",
      url: `/mcp/${slug}`,
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}` },
      payload: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "1" } } })
    });
    return response.statusCode;
  }

  it("turning an issuer off on one replica stops its tokens on the other within the cache window, and on again", async () => {
    const a = await addReplica("identity-a");
    const b = await addReplica("identity-b");
    const cookieA = await adminCookie(a);
    const cookieB = await adminCookie(b);
    const toolset = await a.app.inject({ method: "POST", url: "/api/mcp/toolsets", headers: { cookie: cookieA }, payload: { name: "Agents", projectId: "default" } });
    expect(toolset.statusCode, toolset.body).toBe(201);
    const { id: toolsetId, slug } = toolset.json<{ toolset: { id: string; slug: string } }>().toolset;
    const created = await a.app.inject({ method: "POST", url: "/api/mcp/clients", headers: { cookie: cookieA }, payload: { name: "Indexer", toolsetIds: [toolsetId], role: "builder" } });
    expect(created.statusCode, created.body).toBe(201);
    const client = created.json<{ client: McpClient }>().client;
    const sign = async () => {
      const now = Math.floor(Date.now() / 1000);
      return await new SignJWT({ iss: issuerUrl, sub: "agent", aud: `${PUBLIC_URL}/mcp/${slug}`, iat: now, exp: now + 600 })
        .setProtectedHeader({ alg: "ES256", kid: "k1", typ: "at+jwt" })
        .sign(privateKey);
    };

    // B looks first, with no issuer: it caches "none".
    expect(await initialize(b, slug, await sign())).toBe(401);
    const added = await a.app.inject({ method: "POST", url: "/api/mcp/trusted-issuers", headers: { cookie: cookieA }, payload: { name: "Cluster", issuer: issuerUrl } });
    expect(added.statusCode, added.body).toBe(201);
    const issuer = added.json<{ issuer: McpTrustedIssuer }>().issuer;
    const mapped = await a.app.inject({ method: "PUT", url: `/api/mcp/clients/${client.id}/identities`, headers: { cookie: cookieA }, payload: { identities: [{ issuerId: issuer.id, subject: "agent" }] } });
    expect(mapped.statusCode, mapped.body).toBe(200);
    await until(async () => (await initialize(b, slug, await sign())) === 200, "replica B to accept the new issuer", WITHIN_CACHE_MS);

    // Turned off on B: A stops accepting.
    expect(await initialize(a, slug, await sign())).toBe(200);
    const off = await b.app.inject({ method: "PATCH", url: `/api/mcp/trusted-issuers/${issuer.id}`, headers: { cookie: cookieB }, payload: { enabled: false } });
    expect(off.statusCode, off.body).toBe(200);
    await until(async () => (await initialize(a, slug, await sign())) === 401, "replica A to refuse the turned-off issuer", WITHIN_CACHE_MS);
    expect(await initialize(b, slug, await sign())).toBe(401);

    // Back on through A: B accepts again.
    expect((await a.app.inject({ method: "PATCH", url: `/api/mcp/trusted-issuers/${issuer.id}`, headers: { cookie: cookieA }, payload: { enabled: true } })).statusCode).toBe(200);
    await until(async () => (await initialize(b, slug, await sign())) === 200, "replica B to accept the issuer again", WITHIN_CACHE_MS);
  }, 60_000);
});
