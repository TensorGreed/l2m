/**
 * v84 — workload identity on the MCP gateway, end to end: trusted issuers (a local JWKS server with test keys; no real
 * identity provider is ever contacted), audience rules (the toolset URL, the gateway URL, an issuer audience; never the
 * SSO client id; never taken from Host or X-Forwarded-Host), expiry and lifetime, issuer + subject mapping,
 * certificate-bound tokens (RFC 8705), CA-anchored client certificates, the token switch, protected resource metadata,
 * the admin API and the token maximum age. Client tokens keep working throughout. Runs against the store TEST_STORE
 * names (SQLite by default; the Postgres suite runs it again).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance, InjectOptions } from "fastify";
import { SignJWT, exportJWK, generateKeyPair, type CryptoKey, type JWTPayload } from "jose";
import type { McpClient, McpTrustedIssuer } from "@ai-orchestrator/shared";
import { createApp } from "./app.js";
import { parseConfig, type AppConfig } from "./config.js";
import type { Store } from "./db/store.js";
import { openTestStore } from "./test-support/test-store.js";
import { AuthService } from "./services/auth-service.js";
import { SecretService } from "./services/secret-service.js";
import { CLIENT_CERT_A_PEM, CLIENT_CERT_B_PEM } from "./test-support/client-certs.js";
import {
  AGENTS_CA_PEM,
  AGENT_LEAF_A_PEM,
  AGENT_LEAF_B_PEM,
  EXPIRED_LEAF_PEM,
  OTHER_CA_LEAF_PEM,
  OTHER_CA_PEM,
  WRONG_SUBJECT_LEAF_PEM
} from "./test-support/client-ca-certs.js";
import { GatewayIdentity, certificateThumbprint, looksLikeJwt } from "./mcp-gateway-identity.js";
import { describeCertificate } from "./client-certificate.js";

const PUBLIC_URL = "https://gw.example.test";
const SSO_CLIENT_ID = "l2m-sso-client";
const PROXY = "10.0.0.5";
const INSIDE = "10.0.0.2";
const CERT_ENV = { MCP_GATEWAY_CLIENT_CERT_HEADER: "x-ssl-client-cert", MCP_GATEWAY_CLIENT_CERT_PROXIES: PROXY };
const certHeader = (pem: string) => ({ "x-ssl-client-cert": encodeURIComponent(pem) });

// ---------------------------------------------------------------------------
// A local identity provider: discovery and a key set on 127.0.0.1, signing with test keys.
// ---------------------------------------------------------------------------

interface LocalIdp {
  issuer: string;
  jwksFetches: () => number;
  sign: (claims: JWTPayload, options?: { typ?: string | null; key?: CryptoKey; kid?: string; alg?: string }) => Promise<string>;
  close: () => Promise<void>;
}

async function startIdp(): Promise<LocalIdp> {
  const { privateKey, publicKey } = await generateKeyPair("ES256", { extractable: true });
  const kid = `k_${crypto.randomBytes(4).toString("hex")}`;
  const jwk = { ...(await exportJWK(publicKey)), kid, alg: "ES256", use: "sig" };
  let fetches = 0;
  let issuer = "";
  const server = http.createServer((request, response) => {
    response.setHeader("content-type", "application/json");
    if (request.url === "/.well-known/openid-configuration") {
      response.end(JSON.stringify({ issuer, jwks_uri: `${issuer}/keys`, token_endpoint: `${issuer}/token` }));
      return;
    }
    if (request.url === "/keys") {
      fetches += 1;
      response.end(JSON.stringify({ keys: [jwk] }));
      return;
    }
    response.statusCode = 404;
    response.end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    issuer,
    jwksFetches: () => fetches,
    sign: async (claims, options = {}) => {
      const header: Record<string, unknown> = { alg: options.alg ?? "ES256", kid: options.kid ?? kid };
      if (options.typ !== null) header.typ = options.typ ?? "at+jwt";
      return await new SignJWT(claims).setProtectedHeader(header as { alg: string }).sign(options.key ?? privateKey);
    },
    close: async () => await new Promise<void>((resolve) => server.close(() => resolve()))
  };
}

let idp: LocalIdp;
let otherIdp: LocalIdp;

beforeAll(async () => {
  idp = await startIdp();
  otherIdp = await startIdp();
});

afterAll(async () => {
  await idp.close();
  await otherIdp.close();
});

// ---------------------------------------------------------------------------
// App harness
// ---------------------------------------------------------------------------

interface TestContext {
  app: FastifyInstance;
  store: Store;
  authService: AuthService;
  config: AppConfig;
  tempDir: string;
}

const contexts: TestContext[] = [];

async function createTestContext(env: Record<string, string> = {}): Promise<TestContext> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ao-gw-identity-"));
  const store = await openTestStore(path.join(tempDir, "orchestrator.db"));
  await store.ensureDefaultProject();
  const config = parseConfig({
    LOG_LEVEL: "fatal",
    SEED_SAMPLE_WORKFLOWS: "false",
    SECRET_MASTER_KEY_BASE64: crypto.randomBytes(32).toString("base64"),
    COOKIE_SECURE: "false",
    RATE_LIMIT_ENABLED: "false",
    MCP_PROBE_INTERVAL_MS: "0",
    GIT_SYNC_WORKDIR: path.join(tempDir, "sync"),
    MCP_GATEWAY_PUBLIC_URL: PUBLIC_URL,
    OIDC_CLIENT_ID: SSO_CLIENT_ID,
    ...env
  });
  const secretService = new SecretService(store, config.SECRET_MASTER_KEY_BASE64);
  const authService = new AuthService(store, config.SESSION_TTL_HOURS);
  const app = await createApp(config, store, secretService, authService);
  await app.ready();
  const context: TestContext = { app, store, authService, config, tempDir };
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

function send(context: TestContext, options: InjectOptions & { from?: string }) {
  const { from, ...rest } = options;
  return context.app.inject({ ...rest, remoteAddress: from ?? INSIDE } as InjectOptions);
}

async function login(context: TestContext, role: "admin" | "viewer" = "admin"): Promise<string> {
  const email = `${role}-${crypto.randomUUID().slice(0, 6)}@example.com`;
  const password = `${role}-Pass-123!`;
  await context.authService.register({ email, password, role });
  const response = await send(context, { method: "POST", url: "/api/auth/login", payload: { email, password } });
  if (response.statusCode !== 200) throw new Error(`Login failed: ${response.statusCode} ${response.body}`);
  const header = response.headers["set-cookie"];
  const values = Array.isArray(header) ? header : [header ?? ""];
  const cookie = values.find((value) => value.startsWith(`${context.config.SESSION_COOKIE_NAME}=`));
  if (!cookie) throw new Error("No session cookie");
  return cookie.split(";")[0]!;
}

async function gatewayClient(context: TestContext, cookie: string, payload: Record<string, unknown> = {}): Promise<{ client: McpClient; token: string; slug: string }> {
  const toolset = await send(context, {
    method: "POST",
    url: "/api/mcp/toolsets",
    headers: { cookie },
    payload: { name: `Agents ${crypto.randomUUID().slice(0, 6)}`, projectId: "default" }
  });
  expect(toolset.statusCode, toolset.body).toBe(201);
  const { id, slug } = toolset.json<{ toolset: { id: string; slug: string } }>().toolset;
  const created = await send(context, { method: "POST", url: "/api/mcp/clients", headers: { cookie }, payload: { name: "Indexer", toolsetIds: [id], role: "builder", ...payload } });
  expect(created.statusCode, created.body).toBe(201);
  return { ...created.json<{ client: McpClient; token: string }>(), slug };
}

function initialize(context: TestContext, slug: string, authorization: string | null, options: { from?: string; headers?: Record<string, string> } = {}) {
  return send(context, {
    method: "POST",
    url: `/mcp/${slug}`,
    from: options.from ?? INSIDE,
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(authorization ? { authorization } : {}),
      ...options.headers
    },
    payload: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "1" } } })
  });
}

async function addIssuer(context: TestContext, cookie: string, payload: Record<string, unknown> = {}): Promise<McpTrustedIssuer> {
  const response = await send(context, { method: "POST", url: "/api/mcp/trusted-issuers", headers: { cookie }, payload: { name: "Cluster", issuer: idp.issuer, ...payload } });
  expect(response.statusCode, response.body).toBe(201);
  return response.json<{ issuer: McpTrustedIssuer }>().issuer;
}

async function mapIdentity(context: TestContext, cookie: string, clientId: string, identities: Array<{ issuerId: string; subject: string }>) {
  return await send(context, { method: "PUT", url: `/api/mcp/clients/${clientId}/identities`, headers: { cookie }, payload: { identities } });
}

function setNetwork(context: TestContext, cookie: string, clientId: string, payload: Record<string, unknown>) {
  return send(context, { method: "PUT", url: `/api/mcp/clients/${clientId}/network`, headers: { cookie }, payload });
}

const SUBJECT = "system:serviceaccount:agents:indexer";
const nowSeconds = () => Math.floor(Date.now() / 1000);

/** A valid workload token for `slug`, with overrides. */
function claims(slug: string, overrides: JWTPayload = {}): JWTPayload {
  return { iss: idp.issuer, sub: SUBJECT, aud: `${PUBLIC_URL}/mcp/${slug}`, iat: nowSeconds(), exp: nowSeconds() + 600, ...overrides };
}

const bearer = (token: string) => `Bearer ${token}`;

async function auditEvents(store: Store, eventType: string) {
  return (await store.listAuditLogs({ eventType, pageSize: 200 })).items;
}

/** A context with one client, a trusted issuer and the client's identity on it. */
async function federated(env: Record<string, string> = {}, issuerPayload: Record<string, unknown> = {}) {
  const context = await createTestContext(env);
  const cookie = await login(context);
  const { client, token, slug } = await gatewayClient(context, cookie);
  const issuer = await addIssuer(context, cookie, issuerPayload);
  const mapped = await mapIdentity(context, cookie, client.id, [{ issuerId: issuer.id, subject: SUBJECT }]);
  expect(mapped.statusCode, mapped.body).toBe(200);
  return { context, cookie, client, token, slug, issuer };
}

// ---------------------------------------------------------------------------

describe("zero config", () => {
  it("changes nothing: the same 401 challenge, no metadata, a JWT is just an invalid client token, and client tokens work", async () => {
    const context = await createTestContext();
    const cookie = await login(context);
    const { token, slug } = await gatewayClient(context, cookie);
    const fetchesBefore = idp.jwksFetches();
    const missing = await initialize(context, slug, null);
    expect(missing.statusCode).toBe(401);
    expect(missing.headers["www-authenticate"]).toBe('Bearer realm="l2m-mcp"');
    const jwt = await initialize(context, slug, bearer(await idp.sign(claims(slug))));
    expect(jwt.statusCode).toBe(401);
    expect(jwt.headers["www-authenticate"]).toBe('Bearer realm="l2m-mcp"');
    expect(jwt.json<{ error: { message: string } }>().error.message).toBe("Invalid client token.");
    expect((await send(context, { method: "GET", url: `/mcp/${slug}/.well-known/oauth-protected-resource` })).statusCode).toBe(404);
    expect((await send(context, { method: "GET", url: `/.well-known/oauth-protected-resource/mcp/${slug}` })).statusCode).toBe(404);
    expect((await initialize(context, slug, bearer(token))).statusCode).toBe(200);
    // Nothing was fetched from any issuer.
    expect(idp.jwksFetches()).toBe(fetchesBefore);
  });

  it("an enabled issuer without MCP_GATEWAY_PUBLIC_URL is refused, so tokens are never checked against a guessed URL", async () => {
    const context = await createTestContext({ MCP_GATEWAY_PUBLIC_URL: "" });
    const cookie = await login(context);
    const refused = await send(context, { method: "POST", url: "/api/mcp/trusted-issuers", headers: { cookie }, payload: { name: "Cluster", issuer: idp.issuer } });
    expect(refused.statusCode).toBe(400);
    expect(refused.json<{ error: string }>().error).toContain("MCP_GATEWAY_PUBLIC_URL");
    // Added switched off, it is kept; switching it on is refused for the same reason.
    const off = await send(context, { method: "POST", url: "/api/mcp/trusted-issuers", headers: { cookie }, payload: { name: "Cluster", issuer: idp.issuer, enabled: false } });
    expect(off.statusCode).toBe(201);
    const id = off.json<{ issuer: McpTrustedIssuer }>().issuer.id;
    expect((await send(context, { method: "PATCH", url: `/api/mcp/trusted-issuers/${id}`, headers: { cookie }, payload: { enabled: true } })).statusCode).toBe(400);
  });
});

describe("tokens from a trusted issuer", () => {
  it("authenticate as the mapped client with the toolset URL, the gateway URL or the issuer's audience, and are audited as such", async () => {
    const { context, client, slug } = await federated({}, { audiences: ["api://l2m-gateway"] });
    for (const aud of [`${PUBLIC_URL}/mcp/${slug}`, `${PUBLIC_URL}/mcp`, "api://l2m-gateway", ["other-api", `${PUBLIC_URL}/mcp`]]) {
      const response = await initialize(context, slug, bearer(await idp.sign(claims(slug, { aud }))));
      expect(response.statusCode, `${JSON.stringify(aud)}: ${response.body}`).toBe(200);
    }
    // typ JWT and no typ are access tokens too, unless the issuer requires at+jwt.
    expect((await initialize(context, slug, bearer(await idp.sign(claims(slug), { typ: "JWT" })))).statusCode).toBe(200);
    expect((await initialize(context, slug, bearer(await idp.sign(claims(slug), { typ: null })))).statusCode).toBe(200);
    const started = await auditEvents(context.store, "mcp_gateway.session_started");
    expect(started[0]!.metadata).toMatchObject({ clientId: client.id, authMethod: "jwt", federatedSubject: SUBJECT });
    // The client's last use is recorded.
    expect((await context.store.getMcpClient(client.id))?.lastUsedAt).not.toBeNull();
  });

  it("refuse a wrong audience, the SSO client id, a wrong issuer, a bad signature, HS256 and a type the issuer does not accept", async () => {
    const { context, cookie, slug, issuer } = await federated();
    const refusedWith = async (token: string, message: string) => {
      const response = await initialize(context, slug, bearer(token));
      expect(response.statusCode, response.body).toBe(401);
      expect(response.json<{ error: { message: string } }>().error.message).toBe(message);
      expect(response.headers["www-authenticate"]).toBe(
        `Bearer realm="l2m-mcp", resource_metadata="${PUBLIC_URL}/mcp/${slug}/.well-known/oauth-protected-resource", error="invalid_token"`
      );
    };
    const notThisGateway = "The token's audience is not this gateway.";
    await refusedWith(await idp.sign(claims(slug, { aud: `${PUBLIC_URL}/v1` })), notThisGateway);
    await refusedWith(await idp.sign(claims(slug, { aud: `${PUBLIC_URL}/mcp/another-toolset` })), notThisGateway);
    await refusedWith(await idp.sign(claims(slug, { aud: "https://other-app.example.test" })), notThisGateway);
    // An ID token for signing in to L2M, even when it also names the gateway.
    await refusedWith(await idp.sign(claims(slug, { aud: SSO_CLIENT_ID })), notThisGateway);
    await refusedWith(await idp.sign(claims(slug, { aud: [`${PUBLIC_URL}/mcp/${slug}`, SSO_CLIENT_ID] })), notThisGateway);
    // The admin cannot add the SSO client id as an audience either.
    const ssoAudience = await send(context, { method: "PATCH", url: `/api/mcp/trusted-issuers/${issuer.id}`, headers: { cookie }, payload: { audiences: [SSO_CLIENT_ID] } });
    expect(ssoAudience.statusCode).toBe(400);
    expect(ssoAudience.json<{ error: string }>().error).toContain("OIDC_CLIENT_ID");

    const untrusted = "The token's issuer is not trusted by this gateway.";
    await refusedWith(await otherIdp.sign(claims(slug, { iss: otherIdp.issuer })), untrusted);
    await refusedWith(await idp.sign(claims(slug, { iss: `${idp.issuer}/` })), untrusted);
    // Signed by another key under the trusted issuer's name.
    await refusedWith(await otherIdp.sign(claims(slug)), "The token's signature does not verify with the issuer's keys.");
    await refusedWith(await idp.sign(claims(slug), { alg: "HS256", key: new Uint8Array(32) as unknown as CryptoKey }), "The token's signature algorithm is not accepted.");
    await refusedWith(await idp.sign(claims(slug), { typ: "id+jwt" }), "The token's type is not an access token.");
    await send(context, { method: "PATCH", url: `/api/mcp/trusted-issuers/${issuer.id}`, headers: { cookie }, payload: { requireAtJwt: true } });
    await refusedWith(await idp.sign(claims(slug), { typ: "JWT" }), "The token must be an access token (typ at+jwt).");
    expect((await initialize(context, slug, bearer(await idp.sign(claims(slug))))).statusCode).toBe(200);

    const refused = await auditEvents(context.store, "mcp_gateway.jwt_refused");
    expect(refused.length).toBeGreaterThan(0);
    expect(JSON.stringify(refused)).not.toContain("eyJ");
    expect(new Set(refused.map((event) => (event.metadata as { reason: string }).reason))).toEqual(
      new Set(["audience", "sso_audience", "unknown_issuer", "bad_signature", "algorithm", "type"])
    );
  });

  it("refuse expired, not-yet-valid, too long-lived and exp-less tokens, with the configured clock skew", async () => {
    const { context, slug } = await federated({ MCP_GATEWAY_JWT_CLOCK_SKEW_SECONDS: "30" });
    const refusedWith = async (token: string, message: string) => {
      const response = await initialize(context, slug, bearer(token));
      expect(response.statusCode).toBe(401);
      expect(response.json<{ error: { message: string } }>().error.message).toBe(message);
    };
    await refusedWith(await idp.sign(claims(slug, { iat: nowSeconds() - 700, exp: nowSeconds() - 60 })), "The token has expired.");
    await refusedWith(await idp.sign(claims(slug, { nbf: nowSeconds() + 300 })), "The token is not valid yet.");
    await refusedWith(await idp.sign(claims(slug, { iat: nowSeconds() + 300, exp: nowSeconds() + 900 })), "The token was issued in the future.");
    await refusedWith(await idp.sign(claims(slug, { exp: nowSeconds() + 25 * 3600 })), "The token lives longer than 24 hours; use a short-lived token from the issuer.");
    await refusedWith(await idp.sign(claims(slug, { iat: undefined, exp: nowSeconds() + 25 * 3600 })), "The token lives longer than 24 hours; use a short-lived token from the issuer.");
    await refusedWith(await idp.sign(claims(slug, { exp: undefined })), "The token has no expiry (exp).");
    // Within the skew.
    expect((await initialize(context, slug, bearer(await idp.sign(claims(slug, { iat: nowSeconds() - 600, exp: nowSeconds() - 10 }))))).statusCode).toBe(200);
  });

  it("never take the audience from Host or X-Forwarded-Host", async () => {
    const { context, slug } = await federated({ TRUST_PROXY: "true" });
    const spoofed = { host: "evil.example", "x-forwarded-host": "evil.example", "x-forwarded-proto": "https" };
    const forEvil = await idp.sign(claims(slug, { aud: `https://evil.example/mcp/${slug}` }));
    const response = await initialize(context, slug, bearer(forEvil), { headers: spoofed });
    expect(response.statusCode).toBe(401);
    expect(String(response.headers["www-authenticate"])).toContain(`resource_metadata="${PUBLIC_URL}/mcp/${slug}/`);
    const metadata = await send(context, { method: "GET", url: `/mcp/${slug}/.well-known/oauth-protected-resource`, headers: spoofed });
    expect(metadata.json<{ resource: string }>().resource).toBe(`${PUBLIC_URL}/mcp/${slug}`);
    // The real audience still works whatever Host says.
    expect((await initialize(context, slug, bearer(await idp.sign(claims(slug))), { headers: spoofed })).statusCode).toBe(200);
  });

  it("refuse an unmapped subject, a revoked client, a disabled or deleted issuer, and a toolset the client is not scoped to", async () => {
    const { context, cookie, client, slug, issuer } = await federated();
    const message = async (token: string) => (await initialize(context, slug, bearer(token))).json<{ error: { message: string } }>().error.message;
    expect(await message(await idp.sign(claims(slug, { sub: "system:serviceaccount:agents:someone-else" })))).toBe("No client is set up for this token's subject.");
    // Another toolset the client is not scoped to: authenticated, then refused by scope.
    const other = await send(context, { method: "POST", url: "/api/mcp/toolsets", headers: { cookie }, payload: { name: "Other", projectId: "default" } });
    const otherSlug = other.json<{ toolset: { slug: string } }>().toolset.slug;
    const outOfScope = await initialize(context, otherSlug, bearer(await idp.sign(claims(otherSlug))));
    expect(outOfScope.statusCode).toBe(403);

    expect((await send(context, { method: "PATCH", url: `/api/mcp/trusted-issuers/${issuer.id}`, headers: { cookie }, payload: { enabled: false } })).statusCode).toBe(200);
    // With no issuer enabled the gateway is back to client tokens only.
    const disabled = await initialize(context, slug, bearer(await idp.sign(claims(slug))));
    expect(disabled.statusCode).toBe(401);
    expect(disabled.headers["www-authenticate"]).toBe('Bearer realm="l2m-mcp"');
    await send(context, { method: "PATCH", url: `/api/mcp/trusted-issuers/${issuer.id}`, headers: { cookie }, payload: { enabled: true } });

    expect((await send(context, { method: "POST", url: `/api/mcp/clients/${client.id}/revoke`, headers: { cookie } })).statusCode).toBe(200);
    expect(await message(await idp.sign(claims(slug)))).toBe("This client has been revoked.");

    const inUse = await send(context, { method: "DELETE", url: `/api/mcp/trusted-issuers/${issuer.id}`, headers: { cookie } });
    expect(inUse.statusCode).toBe(409);
    expect(inUse.json<{ code: string }>().code).toBe("issuer_in_use");
    expect((await send(context, { method: "DELETE", url: `/api/mcp/trusted-issuers/${issuer.id}?force=true`, headers: { cookie } })).statusCode).toBe(204);
    expect((await auditEvents(context.store, "mcp_trusted_issuer.deleted"))[0]!.metadata).toMatchObject({ removedIdentities: 1 });
  });

  it("bound to a certificate (cnf x5t#S256) need that certificate from the trusted proxy", async () => {
    const { context, slug } = await federated(CERT_ENV);
    const thumbprint = certificateThumbprint({ fingerprint256: new crypto.X509Certificate(CLIENT_CERT_A_PEM).fingerprint256.replace(/:/g, "").toLowerCase() });
    const bound = await idp.sign(claims(slug, { cnf: { "x5t#S256": thumbprint } }));
    const status = async (from: string, headers: Record<string, string> = {}) => (await initialize(context, slug, bearer(bound), { from, headers })).statusCode;
    expect(await status(PROXY)).toBe(401);
    expect(await status(PROXY, certHeader(CLIENT_CERT_B_PEM))).toBe(401);
    expect(await status(INSIDE, certHeader(CLIENT_CERT_A_PEM))).toBe(401);
    expect(await status(PROXY, certHeader(CLIENT_CERT_A_PEM))).toBe(200);
    const mismatch = await initialize(context, slug, bearer(bound), { from: PROXY, headers: certHeader(CLIENT_CERT_B_PEM) });
    expect(mismatch.json<{ error: { message: string } }>().error.message).toBe("The client certificate is not the one the token is bound to.");
    // Without cnf, no certificate is needed.
    expect((await initialize(context, slug, bearer(await idp.sign(claims(slug))))).statusCode).toBe(200);
    // Without the certificate header configured, a bound token is refused.
    const plain = await federated();
    const boundPlain = await idp.sign(claims(plain.slug, { cnf: { "x5t#S256": thumbprint } }));
    expect((await initialize(plain.context, plain.slug, bearer(boundPlain), { from: PROXY, headers: certHeader(CLIENT_CERT_A_PEM) })).statusCode).toBe(401);
  });
});

describe("client tokens alongside trusted issuers", () => {
  it("keep working, and stop only when an admin turns the client's token off (on /mcp and /v1)", async () => {
    const { context, cookie, client, token, slug } = await federated();
    expect((await initialize(context, slug, bearer(token))).statusCode).toBe(200);
    expect((await initialize(context, slug, bearer("l2m_mcp_wrong.secret"))).statusCode).toBe(401);
    const off = await setNetwork(context, cookie, client.id, { tokenEnabled: false });
    expect(off.statusCode, off.body).toBe(200);
    expect(off.json<{ client: McpClient }>().client.tokenEnabled).toBe(false);
    const refused = await initialize(context, slug, bearer(token));
    expect(refused.statusCode).toBe(401);
    expect(refused.json<{ error: { message: string } }>().error.message).toBe("This client's token is turned off; it signs in with its workload identity.");
    expect((await send(context, { method: "GET", url: "/v1/models", headers: { authorization: bearer(token) } })).statusCode).toBe(401);
    expect((await initialize(context, slug, bearer(await idp.sign(claims(slug))))).statusCode).toBe(200);
    // Its last way in cannot be taken away while the token is off.
    const last = await mapIdentity(context, cookie, client.id, []);
    expect(last.statusCode).toBe(400);
    expect((await setNetwork(context, cookie, client.id, { tokenEnabled: true })).statusCode).toBe(200);
    expect((await initialize(context, slug, bearer(token))).statusCode).toBe(200);
    expect((await auditEvents(context.store, "mcp_client.network_updated"))[0]!.metadata).toMatchObject({ before: { tokenEnabled: false }, after: { tokenEnabled: true } });
  });

  it("a client's token can be turned off only when it has another way in", async () => {
    const context = await createTestContext();
    const cookie = await login(context);
    const { client } = await gatewayClient(context, cookie);
    const refused = await setNetwork(context, cookie, client.id, { tokenEnabled: false });
    expect(refused.statusCode).toBe(400);
    expect(refused.json<{ error: string }>().error).toContain("signs in otherwise");
  });
});

describe("protected resource metadata", () => {
  it("is served per toolset on both paths while an issuer is enabled; unknown and disabled toolsets look the same", async () => {
    const { context, cookie, slug } = await federated(CERT_ENV);
    const expected = {
      resource: `${PUBLIC_URL}/mcp/${slug}`,
      authorization_servers: [idp.issuer],
      bearer_methods_supported: ["header"],
      scopes_supported: [],
      resource_name: "L2M MCP gateway",
      tls_client_certificate_bound_access_tokens: true
    };
    for (const url of [`/mcp/${slug}/.well-known/oauth-protected-resource`, `/.well-known/oauth-protected-resource/mcp/${slug}`]) {
      const response = await send(context, { method: "GET", url });
      expect(response.statusCode, url).toBe(200);
      expect(response.json()).toEqual(expected);
    }
    const unknown = await send(context, { method: "GET", url: "/mcp/no-such-toolset/.well-known/oauth-protected-resource" });
    expect(unknown.statusCode).toBe(404);
    const toolsets = (await send(context, { method: "GET", url: "/api/mcp/toolsets", headers: { cookie } })).json<{ toolsets: Array<{ id: string; slug: string }> }>().toolsets;
    const id = toolsets.find((toolset) => toolset.slug === slug)!.id;
    await send(context, { method: "PUT", url: `/api/mcp/toolsets/${id}`, headers: { cookie }, payload: { enabled: false } });
    const disabled = await send(context, { method: "GET", url: `/.well-known/oauth-protected-resource/mcp/${slug}` });
    expect(disabled.statusCode).toBe(404);
    expect(disabled.body).toBe(unknown.body);
    // The 401 without a token names the metadata, without error="invalid_token".
    expect((await initialize(context, "no-such-toolset", null)).headers["www-authenticate"]).toBe(
      `Bearer realm="l2m-mcp", resource_metadata="${PUBLIC_URL}/mcp/no-such-toolset/.well-known/oauth-protected-resource"`
    );
  });
});

describe("CA-anchored client certificates", () => {
  it("accept a leaf the pinned CA issued with the pinned subject, so a rotated leaf needs no change", async () => {
    const context = await createTestContext(CERT_ENV);
    const cookie = await login(context);
    const { client, token, slug } = await gatewayClient(context, cookie);
    // A CA pin needs an exact subject; a leaf certificate is not a CA.
    expect((await setNetwork(context, cookie, client.id, { certIssuerCas: [AGENTS_CA_PEM] })).statusCode).toBe(400);
    expect((await setNetwork(context, cookie, client.id, { certIssuerCas: [AGENTS_CA_PEM], certSubject: "spiffe://l2m.test/*" })).statusCode).toBe(400);
    const leafAsCa = await setNetwork(context, cookie, client.id, { certIssuerCas: [AGENT_LEAF_A_PEM], certSubject: "spiffe://l2m.test/agent-ci" });
    expect(leafAsCa.statusCode).toBe(400);
    expect(leafAsCa.json<{ error: string }>().error).toContain("not a CA certificate");
    const pinned = await setNetwork(context, cookie, client.id, { certIssuerCas: [AGENTS_CA_PEM], certSubject: "spiffe://l2m.test/agent-ci" });
    expect(pinned.statusCode, pinned.body).toBe(200);
    expect(pinned.json<{ client: McpClient }>().client.certIssuerCas).toMatchObject([{ subject: "CN=L2M Test Agents CA, O=L2M Test" }]);

    const status = async (pem: string | null, from = PROXY) => (await initialize(context, slug, bearer(token), { from, headers: pem ? certHeader(pem) : {} })).statusCode;
    expect(await status(AGENT_LEAF_A_PEM)).toBe(200);
    expect(await status(AGENT_LEAF_B_PEM)).toBe(200);
    expect(await status(OTHER_CA_LEAF_PEM)).toBe(401);
    expect(await status(WRONG_SUBJECT_LEAF_PEM)).toBe(401);
    expect(await status(EXPIRED_LEAF_PEM)).toBe(401);
    expect(await status(null)).toBe(401);
    expect(await status(AGENT_LEAF_A_PEM, INSIDE)).toBe(401);
  });

  it("let a client with its token off sign in with its certificate alone", async () => {
    const context = await createTestContext(CERT_ENV);
    const cookie = await login(context);
    const { client, token, slug } = await gatewayClient(context, cookie);
    const pinned = await setNetwork(context, cookie, client.id, { certIssuerCas: [AGENTS_CA_PEM, OTHER_CA_PEM], certSubject: "spiffe://l2m.test/agent-ci", tokenEnabled: false });
    expect(pinned.statusCode, pinned.body).toBe(200);
    expect((await initialize(context, slug, null, { from: PROXY, headers: certHeader(AGENT_LEAF_A_PEM) })).statusCode).toBe(200);
    expect((await initialize(context, slug, null, { from: PROXY, headers: certHeader(OTHER_CA_LEAF_PEM) })).statusCode).toBe(200);
    expect((await initialize(context, slug, null, { from: PROXY, headers: certHeader(WRONG_SUBJECT_LEAF_PEM) })).statusCode).toBe(401);
    expect((await initialize(context, slug, null, { from: INSIDE, headers: certHeader(AGENT_LEAF_A_PEM) })).statusCode).toBe(401);
    expect((await initialize(context, slug, bearer(token), { from: PROXY, headers: certHeader(AGENT_LEAF_A_PEM) })).statusCode).toBe(401);
    const started = await auditEvents(context.store, "mcp_gateway.session_started");
    expect(started[0]!.metadata).toMatchObject({ clientId: client.id, authMethod: "certificate" });
    // Two such clients with the same CA and subject: neither can be told apart, so neither signs in by certificate.
    const second = await gatewayClient(context, cookie);
    await setNetwork(context, cookie, second.client.id, { certIssuerCas: [AGENTS_CA_PEM], certSubject: "spiffe://l2m.test/agent-ci", tokenEnabled: false });
    expect((await initialize(context, slug, null, { from: PROXY, headers: certHeader(AGENT_LEAF_A_PEM) })).statusCode).toBe(401);
  });
});

describe("admin API", () => {
  it("lists issuers with their identity counts and the gateway audience; tests keys; refuses duplicates, taken identities and viewers", async () => {
    const { context, cookie, client, issuer } = await federated();
    const listed = await send(context, { method: "GET", url: "/api/mcp/trusted-issuers", headers: { cookie } });
    expect(listed.json()).toMatchObject({ issuers: [{ id: issuer.id, identityCount: 1, subjectClaim: "sub" }], gatewayBaseUrl: PUBLIC_URL, gatewayAudience: `${PUBLIC_URL}/mcp`, problem: null });
    expect((await send(context, { method: "POST", url: "/api/mcp/trusted-issuers", headers: { cookie }, payload: { name: "Again", issuer: idp.issuer } })).statusCode).toBe(409);
    expect((await send(context, { method: "POST", url: "/api/mcp/trusted-issuers", headers: { cookie }, payload: { name: "Plain", issuer: "http://idp.example.test" } })).statusCode).toBe(400);
    expect((await send(context, { method: "POST", url: "/api/mcp/trusted-issuers", headers: { cookie }, payload: { name: "Frag", issuer: "https://idp.example.test#x" } })).statusCode).toBe(400);
    const tested = await send(context, { method: "POST", url: `/api/mcp/trusted-issuers/${issuer.id}/test`, headers: { cookie } });
    expect(tested.json()).toEqual({ ok: true, jwksUri: `${idp.issuer}/keys`, keyCount: 1 });

    const { client: other } = await gatewayClient(context, cookie);
    const taken = await mapIdentity(context, cookie, other.id, [{ issuerId: issuer.id, subject: SUBJECT }]);
    expect(taken.statusCode).toBe(409);
    expect(taken.json<{ code: string }>().code).toBe("identity_taken");
    expect((await mapIdentity(context, cookie, other.id, [{ issuerId: "mti_missing", subject: "x" }])).statusCode).toBe(400);
    const view = (await send(context, { method: "GET", url: "/api/mcp/clients", headers: { cookie } })).json<{ clients: Array<McpClient & { federatedIdentities: unknown[] }> }>();
    expect(view.clients.find((entry) => entry.id === client.id)!.federatedIdentities).toEqual([{ issuerId: issuer.id, subject: SUBJECT }]);
    expect((await auditEvents(context.store, "mcp_client.identities_updated"))[0]!.metadata).toMatchObject({ after: [{ issuerId: issuer.id, subject: SUBJECT }] });
    expect((await auditEvents(context.store, "mcp_trusted_issuer.created"))[0]!.metadata).toMatchObject({ issuer: idp.issuer });

    const viewer = await login(context, "viewer");
    expect((await send(context, { method: "GET", url: "/api/mcp/trusted-issuers", headers: { cookie: viewer } })).statusCode).toBe(403);
    expect((await send(context, { method: "POST", url: "/api/mcp/trusted-issuers", headers: { cookie: viewer }, payload: { name: "x", issuer: otherIdp.issuer } })).statusCode).toBe(403);
    expect((await mapIdentity(context, viewer, client.id, [])).statusCode).toBe(403);
  });
});

describe("client token maximum age", () => {
  it("caps a new token's expiry and sets one on rotation; unset leaves tokens without expiry", async () => {
    const context = await createTestContext({ MCP_CLIENT_TOKEN_MAX_AGE_DAYS: "30" });
    const cookie = await login(context);
    const { client } = await gatewayClient(context, cookie);
    const days = (iso: string | null) => (iso ? (Date.parse(iso) - Date.now()) / 86_400_000 : null);
    expect(days(client.expiresAt)).toBeGreaterThan(29.9);
    expect(days(client.expiresAt)).toBeLessThanOrEqual(30);
    const sooner = new Date(Date.now() + 5 * 86_400_000).toISOString();
    expect(days((await gatewayClient(context, cookie, { expiresAt: sooner })).client.expiresAt)).toBeLessThan(5.01);
    const later = new Date(Date.now() + 90 * 86_400_000).toISOString();
    expect(days((await gatewayClient(context, cookie, { expiresAt: later })).client.expiresAt)).toBeLessThanOrEqual(30);
    const rotated = await send(context, { method: "POST", url: `/api/mcp/clients/${client.id}/rotate`, headers: { cookie }, payload: { graceHours: 1 } });
    expect(rotated.statusCode, rotated.body).toBe(200);
    expect(days(rotated.json<{ client: McpClient }>().client.expiresAt)).toBeGreaterThan(29.9);

    const unlimited = await createTestContext();
    const unlimitedCookie = await login(unlimited);
    expect((await gatewayClient(unlimited, unlimitedCookie)).client.expiresAt).toBeNull();
  });
});

describe("GatewayIdentity", () => {
  const store = (issuers: McpTrustedIssuer[]) => ({
    listMcpTrustedIssuers: async () => issuers,
    findMcpClientIdByFederatedIdentity: async () => null,
    getMcpClient: async () => null,
    listMcpClients: async () => []
  });
  const config = { MCP_GATEWAY_PUBLIC_URL: `${PUBLIC_URL}/`, OIDC_CLIENT_ID: SSO_CLIENT_ID, MCP_GATEWAY_JWT_CLOCK_SKEW_SECONDS: undefined, MCP_OAUTH_BLOCK_PRIVATE_HOSTS: false, MCP_OAUTH_PRIVATE_HOST_ALLOWLIST: [] };
  const issuer: McpTrustedIssuer = {
    id: "mti_1",
    name: "Cluster",
    issuer: "https://k8s.example.test",
    jwksUri: null,
    audiences: ["api://l2m", SSO_CLIENT_ID],
    subjectClaim: "sub",
    requireAtJwt: false,
    enabled: true,
    createdBy: null,
    createdAt: "",
    updatedAt: ""
  };

  it("accepts only the server-computed audiences, never the SSO client id even when stored", () => {
    const identity = new GatewayIdentity({ store: store([issuer]), config });
    expect(identity.acceptedAudiences(issuer, "agents")).toEqual([`${PUBLIC_URL}/mcp/agents`, `${PUBLIC_URL}/mcp`, "api://l2m"]);
  });

  it("caches the enabled issuers briefly and forgets them when told", async () => {
    let now = 0;
    const issuers: McpTrustedIssuer[] = [];
    const identity = new GatewayIdentity({ store: store(issuers), config, now: () => now });
    expect(await identity.active()).toBe(false);
    issuers.push(issuer);
    expect(await identity.active()).toBe(false);
    now += 16_000;
    expect(await identity.active()).toBe(true);
    issuers.pop();
    identity.invalidate();
    expect(await identity.active()).toBe(false);
  });

  it("tells a JWT from a client token, and a certificate's RFC 8705 thumbprint from its fingerprint", () => {
    expect(looksLikeJwt("l2m_mcp_abc.def")).toBe(false);
    expect(looksLikeJwt("eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJ4In0.c2ln")).toBe(true);
    const certificate = describeCertificate(new crypto.X509Certificate(CLIENT_CERT_A_PEM));
    const expected = crypto.createHash("sha256").update(new crypto.X509Certificate(CLIENT_CERT_A_PEM).raw).digest("base64url");
    expect(certificateThumbprint(certificate)).toBe(expected);
    expect(JSON.stringify(certificate)).not.toContain("x509");
  });
});
