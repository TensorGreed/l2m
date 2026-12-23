---
title: "Add OAuth to a remote MCP server"
sidebarTitle: "OAuth (part 4)"
description: "Part 4 of the MCP server series: make the library server an OAuth resource server, with resource metadata, a 401 challenge, token checks and scopes."
level: advanced
about: protected-resource-metadata
related: [protected-resource-metadata, resource-indicator, token-passthrough, oauth-2-1, streamable-http, mcp-server]
---

# Add OAuth to a remote MCP server

Part 4 of the MCP server series. [Part 1](/learn/mcp-servers/build-mcp-server-typescript) (or [in Python](/learn/mcp-servers/build-mcp-server-python)) built a library server with three tools, [part 2](/learn/mcp-servers/mcp-server-resources-and-prompts) added resources and prompts, and [part 3](/learn/mcp-servers/remote-mcp-server-streamable-http) served it over Streamable HTTP on loopback, with no authentication. This part adds OAuth, so the server can accept requests from other machines.

To add OAuth to an MCP server, make it an OAuth resource server: it checks tokens and never issues them. It publishes <Term id="protected-resource-metadata">protected resource metadata</Term> (RFC 9728) that names its authorization server, answers a request without a token with `401` and a `WWW-Authenticate` header that points to that document, and checks every token's signature, issuer, audience, expiry and scope. A token for another server gets `401`; a token without the scope a tool needs gets `403 insufficient_scope`. The server never forwards the token it received.

[MCP authorization](/learn/mcp/authorization) explains the whole flow from the client's side. This page is the server's half, as code, tested offline against a stand-in authorization server.

## What you will add

| File | What it does |
|---|---|
| `src/auth.ts` | Finds the authorization server, checks JWT access tokens, serves the metadata, answers `401` and `403` |
| `src/http.ts` | Part 3's entry point, with an optional `auth` setting |
| `src/server.ts` | Two lines per write tool: `borrow_book` and `return_book` need a second scope |
| `scripts/auth-server-stub.ts` | A stand-in authorization server, for tests only |
| `scripts/auth-session.ts` | Five requests, to see the wire format |
| `test/auth.test.ts` | Seven tests on real sockets |
| `auth.py`, `auth_server_stub.py`, `test_auth.py` | The same for the Python server |

The versions are part 3's: `@modelcontextprotocol/server` and `@modelcontextprotocol/client` 2.4.0, `@modelcontextprotocol/node` 2.1.2 and `zod` 4.6.7 on Node.js 24.14.0, and `mcp` 2.3.0 on Python 3.12.3. Nothing new is installed: the TypeScript token check uses `node:crypto`, and the Python one uses PyJWT, which `mcp` 2.3.0 already depends on (`pyjwt[crypto]`). As of 23 December 2026, newer releases exist: `server` and `client` 2.6.0 and `node` 2.1.3 (17 December 2026) on npm, and `mcp` 2.4.1 on PyPI (uploaded 00:59 UTC on 23 December). Everything on this page was run with the versions above.

## What the specification asks of the server

As of December 2026, the current revision is 2026-07-28. Its Authorization page says "A protected *MCP server* acts as an OAuth 2.1 resource server, capable of accepting and responding to protected resource requests using access tokens." The server's duties, and where the earlier revisions differ:

| Duty | 2026-07-28 | Earlier revisions |
|---|---|---|
| Publish protected resource metadata (RFC 9728) | "MCP servers **MUST** implement OAuth 2.0 Protected Resource Metadata", with at least one entry in `authorization_servers` | The same in 2025-06-18 and 2025-11-25 |
| Tell the client where the metadata is | **MUST** implement one of two mechanisms: `resource_metadata` in the `WWW-Authenticate` header of a `401`, or a well-known URI | Same in 2025-11-25. 2025-06-18 has only the header: servers "**MUST** use the HTTP header `WWW-Authenticate` when returning a *401 Unauthorized*" |
| Say which scope to ask for | **SHOULD** include a `scope` parameter in the `WWW-Authenticate` header | Same in 2025-11-25; 2025-06-18 has no such rule |
| Check every token | **MUST** validate access tokens as OAuth 2.1 section 5.2 describes, and **MUST** validate that they "were issued specifically for them as the intended audience". "Invalid or expired tokens **MUST** receive an HTTP 401 response." | The same in both |
| Refuse missing scope | **SHOULD** answer `403 Forbidden` with `error="insufficient_scope"`, the `scope` the operation needs and `resource_metadata` | Same in 2025-11-25; 2025-06-18 only lists `403` for "Invalid scopes or insufficient permissions" |
| Forward nothing | "MCP servers **MUST NOT** accept or transit any other tokens." | The same in both |

Two rules on scopes are new in 2026-07-28. A scope challenge describes what the current operation needs, and "servers are not required to include the client's previously granted scopes" ([MCP authorization](/learn/mcp/authorization#scopes-and-step-up) covers the client's side of step-up). And "Servers **MUST** account for scope hierarchies, where a broader scope implies narrower ones, when deciding whether a token is sufficient for an operation." The revision also says servers **SHOULD NOT** put `offline_access` in the challenge or in `scopes_supported`, "as refresh tokens are not a resource requirement".

The specification cites OAuth 2.1 draft 13 in all three revisions. As of 23 December 2026, the latest is draft 18 (11 December 2026); it is still an Internet-Draft, not an RFC.

## What the SDK gives you, and what you write

The TypeScript SDK's Require authorization guide puts it this way: your server "verifies access tokens that an authorization server issued, and it never issues them." Version 2.4.0 has the pieces of a resource server in `@modelcontextprotocol/server`; the token check is yours.

| Piece | Who | In 2.4.0 |
|---|---|---|
| The metadata URL from the server's URL | SDK | `getOAuthProtectedResourceMetadataUrl` |
| The metadata document | SDK | `buildOAuthProtectedResourceMetadata`, which also throws on a non-HTTPS issuer outside `localhost` and `127.0.0.1` unless `dangerouslyAllowInsecureIssuerUrl` is set |
| Parse `Authorization: Bearer`, then refuse a token for another resource, without an expiry, past its expiry, or without the required scopes | SDK | `verifyBearerToken` (`requireBearerAuth` wraps it for `fetch`-style hosts) |
| `401` or `403` with the `WWW-Authenticate` challenge and an OAuth error body | SDK | `bearerAuthChallengeResponse` |
| `403 insufficient_scope` for one tool, resource or prompt | SDK | `scopeChallenge: requireScopes(...)` on the registration |
| Pass the verified token to handlers | SDK | `toNodeHandler` forwards `req.auth`; handlers read `ctx.http.authInfo` |
| Find the authorization server and its keys | You | `discoverAuthorizationServer` below |
| Check the token's signature, type, issuer and audience | You | `jwtVerifier` below, which returns the `verifyAccessToken` the guide calls "the one function you supply" |
| Route the metadata path, answer a request with no token | You | `createAuthGate` below |

## The token check: src/auth.ts

```ts
// auth.ts: part 4. The server as an OAuth resource server: it checks tokens, it never issues them.
import { createPublicKey, verify, type JsonWebKey, type KeyObject } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  bearerAuthChallengeResponse,
  buildOAuthProtectedResourceMetadata,
  getOAuthProtectedResourceMetadataUrl,
  OAuthError,
  OAuthErrorCode,
  verifyBearerToken
} from '@modelcontextprotocol/server';
import type { AuthInfo, OAuthMetadata, OAuthTokenVerifier } from '@modelcontextprotocol/server';

type AuthServerMetadata = OAuthMetadata & { jwks_uri: string };

export const READ = 'library:read'; // every request needs it
export const WRITE = 'library:write'; // borrow_book and return_book also need it

// RFC 8414: fetch the authorization server's metadata, and use it only if `issuer` is identical (section 3.3).
export async function discoverAuthorizationServer(issuer: string): Promise<AuthServerMetadata> {
  const url = new URL(issuer);
  url.pathname = `/.well-known/oauth-authorization-server${url.pathname === '/' ? '' : url.pathname}`;
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  const metadata = (await response.json()) as AuthServerMetadata;
  if (metadata.issuer !== issuer) throw new Error(`metadata names issuer ${metadata.issuer}, expected ${issuer}`);
  if (!metadata.jwks_uri) throw new Error('the authorization server publishes no jwks_uri');
  return metadata;
}

function reject(message: string): never {
  throw new OAuthError(OAuthErrorCode.InvalidToken, message); // becomes 401 invalid_token
}

function decode(part: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
  } catch {
    reject('malformed token');
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) reject('malformed token');
  return value as Record<string, unknown>;
}

const ALGORITHMS = { RS256: 'rsa', ES256: 'ec' } as const; // RFC 9068, section 2.1: RS256 is mandatory to support

// RFC 9068, section 4: what a resource server checks on a JWT access token.
export function jwtVerifier(metadata: AuthServerMetadata, resource: URL): OAuthTokenVerifier {
  let keys = new Map<string, KeyObject>();
  let fetchedAt = 0;
  async function signingKey(kid: unknown): Promise<KeyObject> {
    if (typeof kid === 'string' && !keys.has(kid) && Date.now() - fetchedAt > 60_000) {
      fetchedAt = Date.now(); // refetch at most once a minute, so new keys are found after a rotation
      const jwks = (await (await fetch(metadata.jwks_uri)).json()) as { keys: (JsonWebKey & { kid: string })[] };
      keys = new Map(jwks.keys.map((jwk) => [jwk.kid, createPublicKey({ key: jwk, format: 'jwk' })]));
    }
    return keys.get(String(kid)) ?? reject('unknown signing key');
  }

  return {
    async verifyAccessToken(token: string): Promise<AuthInfo> {
      const [header, payload, signature, ...rest] = token.split('.');
      if (!header || !payload || !signature || rest.length) reject('not a JWT');
      const head = decode(header);
      const alg = head.alg as keyof typeof ALGORITHMS;
      if (typeof alg !== 'string' || !Object.hasOwn(ALGORITHMS, alg)) reject(`alg ${String(head.alg)} not accepted`); // an allow-list: "none" never passes
      const typ = typeof head.typ === 'string' ? head.typ.toLowerCase() : ''; // media types are case-insensitive
      if (typ !== 'at+jwt' && typ !== 'application/at+jwt') reject('not a JWT access token');
      if (head.crit !== undefined) reject('unsupported crit header'); // RFC 7515, section 4.1.11: this verifier supports no extensions
      const key = await signingKey(head.kid);
      if (key.asymmetricKeyType !== ALGORITHMS[alg]) reject('key does not match alg');
      const signed = Buffer.from(`${header}.${payload}`);
      const options = alg === 'ES256' ? { key, dsaEncoding: 'ieee-p1363' as const } : key;
      if (!verify('sha256', signed, options, Buffer.from(signature, 'base64url'))) reject('bad signature');
      const claims = decode(payload);
      if (claims.iss !== metadata.issuer) reject('wrong issuer');
      if (claims.nbf !== undefined && !(typeof claims.nbf === 'number' && claims.nbf <= Date.now() / 1000)) reject('token not yet valid');
      if (typeof claims.exp !== 'number') reject('Token has no expiration time');
      if (claims.exp < Date.now() / 1000) reject('Token has expired'); // here, not only in the SDK, which checks scopes first
      const audiences = [claims.aud].flat();
      return {
        token,
        clientId: String(claims.client_id),
        scopes: typeof claims.scope === 'string' ? claims.scope.split(' ') : [],
        expiresAt: claims.exp, // checked above; the SDK checks it again
        resource: audiences.includes(resource.href) ? resource : undefined, // the SDK compares it with expectedResource
        extra: { subject: claims.sub }
      };
    }
  };
}

export interface AuthGate {
  metadataPath: string;
  serveMetadata(res: ServerResponse): void;
  check(req: IncomingMessage & { auth?: AuthInfo }, res: ServerResponse): Promise<boolean>;
}

export async function createAuthGate(issuer: string, resource: URL): Promise<AuthGate> {
  const authServer = await discoverAuthorizationServer(issuer);
  const resourceMetadataUrl = getOAuthProtectedResourceMetadataUrl(resource);
  const document = buildOAuthProtectedResourceMetadata({
    oauthMetadata: authServer,
    resourceServerUrl: resource,
    scopesSupported: [READ], // the minimal set; library:write comes later, by step-up
    resourceName: 'Library'
  });
  const options = {
    verifier: jwtVerifier(authServer, resource),
    requiredScopes: [READ],
    resourceMetadataUrl,
    expectedResource: resource
  };

  return {
    metadataPath: new URL(resourceMetadataUrl).pathname,
    serveMetadata(res) {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(document));
    },
    async check(req, res) {
      const authorization = req.headers.authorization ?? '';
      if (!/^bearer /i.test(authorization)) {
        // No bearer token at all: RFC 6750, section 3.1, says to send no error code.
        const challenge = `Bearer resource_metadata="${resourceMetadataUrl}", scope="${READ}"`;
        res.writeHead(401, { 'www-authenticate': challenge }).end();
        return false;
      }
      try {
        req.auth = await verifyBearerToken(authorization, options); // toNodeHandler passes it on
        return true;
      } catch (error) {
        const answer = bearerAuthChallengeResponse(error, options); // 401, 403 or 500, with the challenge
        res.writeHead(answer.status, Object.fromEntries(answer.headers)).end(await answer.text());
        return false;
      }
    }
  };
}
```

What each part does:

- **Discovery at start-up.** `discoverAuthorizationServer` builds the RFC 8414 well-known URL, with the issuer's path inserted after `/.well-known/oauth-authorization-server`, and refuses the document unless its `issuer` is identical to the one configured. RFC 8414, section 3.3, says: "If these values are not identical, the data contained in the response MUST NOT be used." The `jwks_uri` in that document is where the signing keys are.
- **The JWT checks.** RFC 9068, section 4, lists what a resource server checks on a JWT access token: the `typ` header "is "at+jwt" or "application/at+jwt""; the issuer "MUST exactly match the value of the "iss" claim"; "aud" must contain "a resource indicator of the current resource server"; the signature must verify with the authorization server's keys, rejecting "any JWT in which the value of "alg" is "none""; and "The current time MUST be before the time represented by the "exp" claim." `jwtVerifier` checks the type, the signature, the issuer and the expiry, and reports the audience for the SDK to check. `verifyBearerToken` in 2.4.0 checks scopes before expiry, so an expired token without the scope would get `403`; that is why `jwtVerifier` checks `exp` itself. It accepts RS256, which RFC 9068, section 2.1, says resource servers "MUST include ... among their supported signature algorithms", and ES256, which the stub signs with by default, so `none` and every other algorithm fail. Each algorithm must match its key's type. It compares `typ` without regard to case, since RFC 7515 says "all media type values, subtype values, and parameter names are case insensitive" (RFC 9068's own example header has `"typ":"at+JWT"`), and it refuses a token whose `nbf` is still in the future or not a number (RFC 7519, section 4.1.5). It also refuses an `alg` that is not a string and any `crit` header, since RFC 7515, section 4.1.11, says a JWS whose listed extensions the recipient does not support "is invalid". A header or payload that is not a JSON object is `401`, not a crash.
- **What the SDK checks next.** `verifyBearerToken` compares `AuthInfo.resource` with `expectedResource` (a fragment and one trailing slash aside), refuses a token with no `expiresAt` or one in the past, and refuses a token without every scope in `requiredScopes`. A verifier that throws `OAuthError` with `InvalidToken` becomes a `401`; any other exception becomes `500 server_error`.
- **The audience is this server's URL.** `resource` is the server's canonical URI, the same string a client sends as the RFC 8707 `resource` parameter (see <Term id="resource-indicator">resource indicators</Term>). Behind a proxy it is the public URL, not `127.0.0.1`.
- **Two scopes.** `library:read` gates the whole endpoint, and `scopes_supported` lists only it: the specification calls that field "the minimal set of scopes necessary for basic functionality", with more requested "incrementally through the step-up authorization flow". `library:write` is asked for only when a write tool is refused.
- **No token, no error code.** When a request carries no bearer token, `check` answers `401` with only `resource_metadata` and `scope`. RFC 6750, section 3.1, says that when "the request lacks any authentication information", the server "SHOULD NOT include an error code or other error information". `verifyBearerToken` in 2.4.0 throws `invalid_token` with "Missing Authorization header" for that case, so the SDK's answer would carry an error code, which is why `check` handles it first.
- **Key rotation.** An unknown `kid` refetches the JWKS, at most once a minute, so a new signing key is found without a restart. The time is recorded before the fetch, so made-up `kid` values cannot flood the authorization server even when a fetch fails.

## Wire it in: src/http.ts

The new `auth` option takes the issuer and the server's public URL. Without it, the server is part 3's:

```ts
// http.ts: parts 3 and 4. The library server over Streamable HTTP, with OAuth when you ask for it.
import { createServer as createHttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createMcpHandler } from '@modelcontextprotocol/server';
import {
  hostHeaderValidation,
  localhostHostValidation,
  localhostOriginValidation,
  originValidation,
  toNodeHandler
} from '@modelcontextprotocol/node';
import { createAuthGate } from './auth.ts';
import { Catalog } from './catalog.ts';
import { createServer } from './server.ts';

export interface HttpOptions {
  host?: string; // the interface to listen on: loopback unless you say otherwise
  port?: number; // 0 lets the OS pick a free port (the tests use that)
  allowedHosts?: string[]; // Host header names to accept, required off loopback
  allowedOrigins?: string[]; // browser Origin hostnames to accept
  auth?: { issuer: string; resource: string }; // part 4: the authorization server, and this server's public URL
}

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

export async function startHttp({ host = '127.0.0.1', port = 3000, allowedHosts = [], allowedOrigins = [], auth }: HttpOptions = {}) {
  if (!LOOPBACK.has(host) && allowedHosts.length === 0) {
    throw new Error(`Refusing to listen on ${host} without allowedHosts`);
  }
  const catalog = new Catalog(); // one catalogue for every request, as on stdio
  const mcp = createMcpHandler(() => createServer(catalog)); // a fresh McpServer per request
  const handle = toNodeHandler(mcp);
  const checkHost = allowedHosts.length ? hostHeaderValidation(allowedHosts) : localhostHostValidation();
  const checkOrigin = allowedOrigins.length ? originValidation(allowedOrigins) : localhostOriginValidation();
  const gate = auth ? await createAuthGate(auth.issuer, new URL(auth.resource)) : undefined;

  const server = createHttpServer(async (req, res) => {
    if (!checkHost(req, res) || !checkOrigin(req, res)) return; // already answered 403
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    if (gate && path === gate.metadataPath && req.method === 'GET') return gate.serveMetadata(res);
    if (path !== '/mcp') {
      res.writeHead(404).end();
      return;
    }
    if (gate && !(await gate.check(req, res))) return; // already answered 401 or 403
    void handle(req, res);
  });
  await new Promise<void>((resolve) => server.listen(port, host, resolve));
  const { port: actual } = server.address() as AddressInfo;
  return {
    url: `http://${host.includes(':') ? `[${host}]` : host}:${actual}/mcp`,
    async close() {
      await mcp.close(); // abort in-flight requests
      await new Promise((resolve) => server.close(resolve));
    }
  };
}

if (import.meta.main) {
  const list = (value?: string) => (value ? value.split(',').map((s) => s.trim()) : []);
  const running = await startHttp({
    host: process.env.HOST,
    port: process.env.PORT ? Number(process.env.PORT) : undefined,
    allowedHosts: list(process.env.ALLOWED_HOSTS),
    allowedOrigins: list(process.env.ALLOWED_ORIGINS),
    auth: process.env.ISSUER ? { issuer: process.env.ISSUER, resource: process.env.RESOURCE ?? `http://127.0.0.1:${process.env.PORT ?? 3000}/mcp` } : undefined
  });
  console.error(`library MCP server on ${running.url}`);
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => void running.close());
}
```

The order matters. The Host and Origin checks from part 3 run first, then the metadata path (public, `GET` only), then `/mcp`, where the token check runs before the MCP handler sees the request. `createAuthGate` runs before the socket opens, so the server never answers a request without its token check in place, and a wrong `ISSUER` stops it at start-up.

## Per-tool scopes: src/server.ts

`borrow_book` and `return_book` change the catalogue, so they need `library:write` as well. Each registration gets one line:

```diff
-import { McpServer } from '@modelcontextprotocol/server';
+import { McpServer, requireScopes } from '@modelcontextprotocol/server';
 import type { CallToolResult } from '@modelcontextprotocol/server';
 import * as z from 'zod/v4';
+import { READ, WRITE } from './auth.ts';
 import { Catalog, LoanError } from './catalog.ts';
@@ borrow_book
-      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
+      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
+      scopeChallenge: requireScopes(READ, WRITE) // part 4: 403 insufficient_scope without library:write
@@ return_book
-      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }
+      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
+      scopeChallenge: requireScopes(READ, WRITE)
```

The SDK's guide says the callback can "return the exact, complete scope set to send `403 insufficient_scope` before invocation", and that "the SDK does not infer hierarchies, alternatives, or missing scopes". So the challenge names both scopes: `library:write` alone would be enough for a 2026-07-28 client, which adds the scopes it already has, and naming both also follows the "Recommended approach" that 2025-11-25 gives servers: existing and newly required scopes together. The two scopes are independent here: neither implies the other. If yours form a hierarchy, the specification says the server must account for it, so write a callback that knows it instead of using `requireScopes`.

`requireScopes` does nothing when there is no token, so the stdio entry point from part 1 is unchanged, and the challenged tools still appear in `tools/list` ("Challenged primitives remain visible in their list operations").

## A stand-in authorization server, for tests only

The tests need something that signs tokens. This stub serves RFC 8414 metadata and a JWKS on a loopback port and signs whatever token a test asks for. It has no sign-in, no consent and no token endpoint, and it lists its authorization and token endpoints only because RFC 8414 requires them. It is test scaffolding: a real deployment uses a real authorization server.

```ts
// auth-server-stub.ts: a stand-in authorization server, for tests only.
// It serves RFC 8414 metadata and a JWKS, and signs whatever token a test asks for.
// No sign-in, no consent, no clients, no token endpoint: never deploy it.
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';

export interface Claims {
  aud: string | string[];
  scope: string;
  exp?: number; // seconds since the epoch; default: 5 minutes from now
  iss?: string; // default: this stub's issuer
  alg?: 'ES256' | 'RS256'; // default: ES256
}

const b64 = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');

export async function startAuthServerStub(port = 0) {
  const signers = {
    ES256: { kid: randomUUID(), ...generateKeyPairSync('ec', { namedCurve: 'P-256' }) },
    RS256: { kid: randomUUID(), ...generateKeyPairSync('rsa', { modulusLength: 2048 }) }
  };
  const jwks = {
    keys: Object.entries(signers).map(([alg, { kid, publicKey }]) => ({ ...publicKey.export({ format: 'jwk' }), kid, alg, use: 'sig' }))
  };
  let issuer = '';

  const server = createServer((req, res) => {
    const documents: Record<string, object> = {
      '/.well-known/oauth-authorization-server': {
        issuer,
        authorization_endpoint: `${issuer}/authorize`, // listed because RFC 8414 requires them;
        token_endpoint: `${issuer}/token`, // the stub does not serve either
        jwks_uri: `${issuer}/jwks.json`,
        response_types_supported: ['code'],
        code_challenge_methods_supported: ['S256'],
        scopes_supported: ['library:read', 'library:write']
      },
      '/jwks.json': jwks
    };
    const body = documents[req.url ?? ''];
    if (!body) return void res.writeHead(404).end();
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  return {
    issuer,
    // Sign an RFC 9068 JWT access token with the stub's key.
    token({ aud, scope, exp, iss = issuer, alg = 'ES256' }: Claims): string {
      const now = Math.floor(Date.now() / 1000);
      const { kid, privateKey } = signers[alg];
      const header = b64({ alg, typ: 'at+jwt', kid });
      const payload = b64({
        iss, aud, scope, sub: 'li', client_id: 'test-client', iat: now, exp: exp ?? now + 300, jti: randomUUID()
      });
      const key = alg === 'ES256' ? { key: privateKey, dsaEncoding: 'ieee-p1363' as const } : privateKey;
      const signature = sign('sha256', Buffer.from(`${header}.${payload}`), key);
      return `${header}.${payload}.${signature.toString('base64url')}`;
    },
    close: () => new Promise((resolve) => server.close(resolve))
  };
}
```

It has two keys, a P-256 key for ES256 (the default) and an RSA key for RS256, both new on every start, and the tokens are RFC 9068 JWTs: `typ: at+jwt`, with `iss`, `aud`, `scope`, `sub`, `client_id`, `iat`, `exp` and `jti`. It lives in `scripts/`, not `test/`, so `node --test` does not count it as a test file.

## See it on the wire

`scripts/auth-session.ts` starts the stub on port 56541 and the server on port 56540, both on loopback, and sends five requests:

```ts
// auth-session.ts: the stub authorization server and the library server on loopback, and five requests to show the wire.
import { startHttp } from '../src/http.ts';
import { startAuthServerStub } from './auth-server-stub.ts';

const stub = await startAuthServerStub(56541);
const resource = 'http://127.0.0.1:56540/mcp';
const running = await startHttp({ port: 56540, auth: { issuer: stub.issuer, resource } });
const meta = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientInfo': { name: 'session', version: '1.0.0' },
  'io.modelcontextprotocol/clientCapabilities': {}
};

async function show(label: string, res: Response) {
  console.log(`${label}\n  HTTP ${res.status}`);
  const challenge = res.headers.get('www-authenticate');
  if (challenge) console.log(`  WWW-Authenticate: ${challenge}`);
  const body = await res.text();
  if (body) console.log(`  ${body.length > 160 ? `${body.slice(0, 160)}...` : body}`);
}

function call(name: string, args: object, token?: string) {
  return fetch(resource, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2026-07-28',
      'mcp-method': 'tools/call',
      'mcp-name': name,
      ...(token && { authorization: `Bearer ${token}` })
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args, _meta: meta } })
  });
}

const read = stub.token({ aud: resource, scope: 'library:read' });
await show('1. no token', await call('search_books', { query: 'salt' }));
await show('2. the metadata the challenge points to', await fetch('http://127.0.0.1:56540/.well-known/oauth-protected-resource/mcp'));
await show('3. a token for this server', await call('search_books', { query: 'salt' }, read));
await show('4. a token for another server', await call('search_books', { query: 'salt' }, stub.token({ aud: 'https://other.example/mcp', scope: 'library:read' })));
await show('5. borrow_book with library:read only', await call('borrow_book', { book_id: 'bk-002', member: 'li' }, read));

await running.close();
await stub.close();
```

```bash
node scripts/auth-session.ts
```

```text
1. no token
  HTTP 401
  WWW-Authenticate: Bearer resource_metadata="http://127.0.0.1:56540/.well-known/oauth-protected-resource/mcp", scope="library:read"
2. the metadata the challenge points to
  HTTP 200
  {"resource":"http://127.0.0.1:56540/mcp","authorization_servers":["http://127.0.0.1:56541"],"scopes_supported":["library:read"],"resource_name":"Library"}
3. a token for this server
  HTTP 200
  {"result":{"content":[{"type":"text","text":"{\"books\":[{\"id\":\"bk-002\",\"title\":\"The Salt Road\",\"author\":\"Mara Quist\",\"available\":true}]}"}],"stru...
4. a token for another server
  HTTP 401
  WWW-Authenticate: Bearer error="invalid_token", error_description="Token was not issued for this resource", scope="library:read", resource_metadata="http://127.0.0.1:56540/.well-known/oauth-protected-resource/mcp"
  {"error":"invalid_token","error_description":"Token was not issued for this resource"}
5. borrow_book with library:read only
  HTTP 403
  WWW-Authenticate: Bearer error="insufficient_scope", error_description="Insufficient scope", scope="library:read library:write", resource_metadata="http://127.0.0.1:56540/.well-known/oauth-protected-resource/mcp"
  {"error":"insufficient_scope","error_description":"Insufficient scope"}
```

What the session shows:

- **The challenge leads to the authorization server.** Request 1 gets the metadata URL; request 2 fetches it and finds the issuer in `authorization_servers`. A client then reads the issuer's own metadata, as [Failed to fetch authorization server metadata](/learn/troubleshooting/failed-to-fetch-authorization-server-metadata) describes. The path is the RFC 9728 well-known prefix with the endpoint's path, `/mcp`, after it.
- **A token is for one server.** Requests 3 and 4 carry tokens from the same authorization server with the same scope. Only the `aud` differs, and the token for `https://other.example/mcp` gets `401 invalid_token`.
- **Missing scope is `403`, not `401`.** The token in request 5 is valid, so signing in again with the same scope would not help. The challenge names the scopes `borrow_book` needs, which is what [MCP 403 insufficient_scope](/learn/troubleshooting/mcp-403-insufficient-scope) covers from the client's side. The SDK client turned this answer into an `InsufficientScopeError` in both protocol eras when we ran it.

## Test it over real sockets

The resource URL goes into every token, so the test picks a free port first, then starts the stub and the server on loopback:

```ts
// auth.test.ts: the OAuth checks, over real sockets, against the stub authorization server.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { startHttp } from '../src/http.ts';
import { startAuthServerStub } from '../scripts/auth-server-stub.ts';

let stub: Awaited<ReturnType<typeof startAuthServerStub>>;
let running: Awaited<ReturnType<typeof startHttp>>;
let resource: string;

// The resource URL goes into every token, so the test picks the port before the server starts.
function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const probe = createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}

before(async () => {
  stub = await startAuthServerStub();
  const port = await freePort();
  resource = `http://127.0.0.1:${port}/mcp`;
  running = await startHttp({ port, auth: { issuer: stub.issuer, resource } });
});

after(async () => {
  await running.close();
  await stub.close();
});

// One 2026-07-28 tools/call, by hand, so the test sees the status and the challenge.
function callTool(name: string, args: object, token?: string): Promise<Response> {
  const meta = {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientInfo': { name: 'auth-test', version: '1.0.0' },
    'io.modelcontextprotocol/clientCapabilities': {}
  };
  return fetch(resource, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2026-07-28',
      'mcp-method': 'tools/call',
      'mcp-name': name,
      ...(token && { authorization: `Bearer ${token}` })
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args, _meta: meta } })
  });
}

async function connect(token: string, mode: 'auto' | 'legacy'): Promise<Client> {
  const client = new Client({ name: `auth-test-${mode}`, version: '1.0.0' }, { versionNegotiation: { mode } });
  const authProvider = { token: async () => token };
  await client.connect(new StreamableHTTPClientTransport(new URL(resource), { authProvider }));
  return client;
}

test('no token: 401 and a challenge that points to the metadata', async () => {
  const res = await callTool('search_books', { query: 'salt' });
  assert.equal(res.status, 401);
  assert.equal(
    res.headers.get('www-authenticate'),
    `Bearer resource_metadata="http://127.0.0.1:${new URL(resource).port}/.well-known/oauth-protected-resource/mcp", scope="library:read"`
  );
});

test('the protected resource metadata names the authorization server', async () => {
  const res = await fetch(new URL('/.well-known/oauth-protected-resource/mcp', resource));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    resource,
    authorization_servers: [stub.issuer],
    scopes_supported: ['library:read'],
    resource_name: 'Library'
  });
});

test('a valid token for this server works in both protocol eras', async () => {
  const token = stub.token({ aud: resource, scope: 'library:read' });
  for (const mode of ['auto', 'legacy'] as const) {
    const client = await connect(token, mode);
    const result = await client.callTool({ name: 'search_books', arguments: { query: 'salt' } });
    assert.equal(result.isError, undefined);
    await client.close();
  }
});

test('an RS256 token works too: RFC 9068 makes RS256 mandatory to support', async () => {
  const client = await connect(stub.token({ aud: resource, scope: 'library:read', alg: 'RS256' }), 'auto');
  const result = await client.callTool({ name: 'search_books', arguments: { query: 'salt' } });
  assert.equal(result.isError, undefined);
  await client.close();
});

test('a token for another server, or an expired one, is refused with 401', async () => {
  const elsewhere = stub.token({ aud: 'https://other.example/mcp', scope: 'library:read' });
  const expired = stub.token({ aud: resource, scope: 'library:read', exp: Math.floor(Date.now() / 1000) - 60 });
  for (const [token, reason] of [[elsewhere, 'Token was not issued for this resource'], [expired, 'Token has expired']]) {
    const res = await callTool('search_books', { query: 'salt' }, token);
    assert.equal(res.status, 401);
    assert.match(res.headers.get('www-authenticate') ?? '', /^Bearer error="invalid_token"/);
    assert.equal((await res.json()).error_description, reason);
  }
});

test('an expired token without the scope is 401, not 403: there is nothing to step up', async () => {
  const token = stub.token({ aud: resource, scope: 'other', exp: Math.floor(Date.now() / 1000) - 60 });
  const res = await callTool('search_books', { query: 'salt' }, token);
  assert.equal(res.status, 401);
  assert.equal((await res.json()).error_description, 'Token has expired');
});

test('borrowing without library:write is 403 insufficient_scope', async () => {
  const readOnly = stub.token({ aud: resource, scope: 'library:read' });
  const res = await callTool('borrow_book', { book_id: 'bk-002', member: 'li' }, readOnly);
  assert.equal(res.status, 403);
  assert.match(res.headers.get('www-authenticate') ?? '', /error="insufficient_scope".*scope="library:read library:write"/);

  const readWrite = stub.token({ aud: resource, scope: 'library:read library:write' });
  const ok = await callTool('borrow_book', { book_id: 'bk-002', member: 'li' }, readWrite);
  assert.equal(ok.status, 200);
});
```

```bash
node --test test/auth.test.ts
```

```text
✔ no token: 401 and a challenge that points to the metadata (18.304078ms)
✔ the protected resource metadata names the authorization server (1.512476ms)
✔ a valid token for this server works in both protocol eras (54.749146ms)
✔ an RS256 token works too: RFC 9068 makes RS256 mandatory to support (5.334882ms)
✔ a token for another server, or an expired one, is refused with 401 (2.930407ms)
✔ an expired token without the scope is 401, not 403: there is nothing to step up (1.081229ms)
✔ borrowing without library:write is 403 insufficient_scope (3.531111ms)
ℹ tests 7
ℹ suites 0
ℹ pass 7
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 248.243033
```

Your timings will differ. `npm test` now runs 23 tests: part 1's five, part 2's six, part 3's five and these seven. The test client sends its token through the transport's `authProvider` option, whose `token()` the SDK calls "before every request". A real client gets the token through the sign-in flow instead.

## Behind a reverse proxy

Two things change when the server sits behind the proxy from part 3.

**`RESOURCE` is the public URL.** RFC 9728, section 3.3, makes the client compare the metadata's `resource` with the URL it called: if they are not identical, "the data contained in the response MUST NOT be used". The token's audience is that same URL, so `aud` and `resource` must both be the address clients use, such as `https://mcp.example.test/mcp`, never `http://127.0.0.1:3000/mcp`.

**The metadata path must pass through.** Part 3's configuration forwards only `/mcp`. Add the well-known path to the same `server` block:

```nginx
    location = /.well-known/oauth-protected-resource/mcp {
        proxy_pass http://127.0.0.1:3000;
        proxy_set_header Host $host;
    }
```

We ran it with `nginx:1.30.9-alpine` on loopback: nginx on port 56580 with `proxy_pass` to the server on 56540, curl with `--resolve`, and a small driver that started the stub and called `startHttp` with `resource` set to `http://mcp.example.test:56580/mcp` and `allowedHosts` to `mcp.example.test`. Through the proxy, the metadata and the `401` challenge both named `http://mcp.example.test:56580`, a token for that URL called `search_books`, and a token for `http://127.0.0.1:56540/mcp` got `401` with "Token was not issued for this resource". A public deployment uses HTTPS for both: RFC 9728 defines the resource identifier as "a URL that uses the https scheme and has no fragment component", and the MCP specification says "All authorization server endpoints **MUST** be served over HTTPS."

## Never forward the token

The library server calls no other service, so it has nothing to forward. A server that does call one must get its own token for it. The 2026-07-28 security considerations say: "The access token used at the upstream API is a separate token, issued by the upstream authorization server. The MCP server **MUST NOT** pass through the token it received from the MCP client." <Term id="token-passthrough">Token passthrough</Term> explains why.

In code, `ctx.http.authInfo.token` (TypeScript) and `get_access_token().token` (Python) hold the raw bearer token, so a handler can reach it. Use the verified fields (`clientId`, `scopes`, the subject in `extra`) to decide what a caller may do, and keep the raw token out of outgoing requests and logs.

## The same in Python

The Python SDK has the same split. Its Authorization guide says the server is a resource server that "never signs anyone in and it never issues a token", and that `TokenVerifier` is "a protocol with one async method". `auth.py` is that verifier, with PyJWT doing the signature, audience, issuer, expiry, `nbf` and `iat` checks, for RS256 and ES256:

```python
"""auth.py: part 4. Check the JWT access tokens one authorization server signs (RFC 9068, section 4)."""

import asyncio
import json
import urllib.request
from urllib.parse import urlsplit

import jwt  # PyJWT, installed with mcp (it depends on pyjwt[crypto])

from mcp.server.auth.provider import AccessToken, TokenVerifier

READ, WRITE = "library:read", "library:write"


def discover_authorization_server(issuer: str) -> dict:
    """RFC 8414: fetch the metadata, and use it only if `issuer` is identical (section 3.3)."""
    parts = urlsplit(issuer)
    path = "" if parts.path in ("", "/") else parts.path
    url = f"{parts.scheme}://{parts.netloc}/.well-known/oauth-authorization-server{path}"
    with urllib.request.urlopen(url, timeout=10) as response:
        metadata = json.load(response)
    if metadata.get("issuer") != issuer:
        raise RuntimeError(f"metadata names issuer {metadata.get('issuer')}, expected {issuer}")
    if not metadata.get("jwks_uri"):
        raise RuntimeError("the authorization server publishes no jwks_uri")
    return metadata


class JwtVerifier(TokenVerifier):
    def __init__(self, metadata: dict, resource: str) -> None:
        self.issuer = metadata["issuer"]
        self.resource = resource
        self.keys = jwt.PyJWKClient(metadata["jwks_uri"], cache_keys=True)  # refetches on an unknown kid

    async def verify_token(self, token: str) -> AccessToken | None:
        try:
            typ = str(jwt.get_unverified_header(token).get("typ", "")).lower()  # media types are case-insensitive
            if typ not in ("at+jwt", "application/at+jwt"):
                return None
            key = await asyncio.to_thread(self.keys.get_signing_key_from_jwt, token)
            claims = jwt.decode(
                token,
                key,
                algorithms=["RS256", "ES256"],  # an allow-list; RFC 9068 makes RS256 mandatory to support
                audience=self.resource,  # aud must contain this server's resource URL
                issuer=self.issuer,
                options={"require": ["exp", "iss", "aud"]},  # and exp is checked against the clock
            )
        except jwt.PyJWTError:
            return None  # the SDK answers 401 invalid_token
        return AccessToken(
            token=token,
            client_id=str(claims.get("client_id")),
            scopes=str(claims.get("scope", "")).split(),
            expires_at=claims["exp"],
            resource=self.resource,
            subject=claims.get("sub"),
            claims=claims,
        )
```

`create_server` from part 1 takes the two settings and passes them to `MCPServer`, and the write tools check the scope themselves:

```diff
 from mcp.server import MCPServer
+from mcp.server.auth.middleware.auth_context import get_access_token
+from mcp.server.auth.provider import TokenVerifier
+from mcp.server.auth.settings import AuthSettings
 from mcp.server.mcpserver.exceptions import ToolError
@@
+from auth import WRITE
 from catalog import Catalog, LoanError
@@
-def create_server(catalog: Catalog) -> MCPServer:
-    mcp = MCPServer("library", version="1.0.0")
+def require_write() -> None:
+    """Part 4: over HTTP with OAuth, lending needs library:write. On stdio there is no token to check."""
+    token = get_access_token()
+    if token is not None and WRITE not in token.scopes:
+        raise ToolError(f"This tool needs the {WRITE} scope; sign in again and grant it.")
+
+
+def create_server(catalog: Catalog, auth: AuthSettings | None = None, verifier: TokenVerifier | None = None) -> MCPServer:
+    mcp = MCPServer("library", version="1.0.0", auth=auth, token_verifier=verifier)
@@ borrow_book
         """Lend one book to a member. Fails if the book is already on loan."""
+        require_write()
         try:
@@ return_book
         """Mark a book as returned. Returning a book that is not on loan changes nothing."""
+        require_write()
         try:
```

`serve_http.py` from part 3 turns OAuth on when `ISSUER` is set:

```python
"""serve_http.py: parts 3 and 4. The library server over Streamable HTTP, with OAuth when ISSUER is set."""

import os

from mcp.server.auth.settings import AuthSettings
from mcp.server.transport_security import TransportSecuritySettings

from auth import READ, JwtVerifier, discover_authorization_server
from catalog import Catalog
from server import create_server

LOOPBACK = {"127.0.0.1", "::1", "localhost"}


def env_list(name: str) -> list[str]:
    return [item.strip() for item in os.environ.get(name, "").split(",") if item.strip()]


if __name__ == "__main__":
    host = os.environ.get("HOST", "127.0.0.1")
    port = int(os.environ.get("PORT", "8000"))
    allowed_hosts, allowed_origins = env_list("ALLOWED_HOSTS"), env_list("ALLOWED_ORIGINS")
    if host not in LOOPBACK and not allowed_hosts:
        raise SystemExit(f"Refusing to listen on {host} without ALLOWED_HOSTS")
    # None keeps the SDK's localhost checks; a list replaces them.
    security = (
        TransportSecuritySettings(allowed_hosts=allowed_hosts, allowed_origins=allowed_origins)
        if allowed_hosts
        else None
    )
    auth, verifier = None, None
    if issuer := os.environ.get("ISSUER"):  # part 4
        resource = os.environ.get("RESOURCE", f"http://127.0.0.1:{port}/mcp")
        verifier = JwtVerifier(discover_authorization_server(issuer), resource)
        auth = AuthSettings(
            issuer_url=issuer,  # strings, so a path-less URL gets no trailing slash
            resource_server_url=resource,
            required_scopes=[READ],
            validate_token_resource=True,
        )
    create_server(Catalog(), auth, verifier).run(
        "streamable-http", host=host, port=port, stateless_http=True, transport_security=security
    )
```

The stub and the test mirror the TypeScript ones:

```python
"""auth_server_stub.py: a stand-in authorization server, for tests only.

It serves RFC 8414 metadata and a JWKS, and signs whatever token a test asks for.
No sign-in, no consent, no clients, no token endpoint: never deploy it.
"""

import json
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import jwt
from cryptography.hazmat.primitives.asymmetric import ec, rsa


class AuthServerStub:
    def __init__(self) -> None:
        self._keys = {
            "ES256": (str(uuid.uuid4()), ec.generate_private_key(ec.SECP256R1())),
            "RS256": (str(uuid.uuid4()), rsa.generate_private_key(public_exponent=65537, key_size=2048)),
        }
        jwks = [
            {**json.loads(jwt.get_algorithm_by_name(alg).to_jwk(key.public_key())), "kid": kid, "alg": alg, "use": "sig"}
            for alg, (kid, key) in self._keys.items()
        ]
        stub = self

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self) -> None:
                body = stub.documents.get(self.path)
                self.send_response(200 if body else 404)
                self.send_header("content-type", "application/json")
                self.end_headers()
                if body:
                    self.wfile.write(json.dumps(body).encode())

            def log_message(self, *args: object) -> None:  # keep test output quiet
                pass

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.issuer = f"http://127.0.0.1:{self._server.server_address[1]}"
        self.documents = {
            "/.well-known/oauth-authorization-server": {
                "issuer": self.issuer,
                "authorization_endpoint": f"{self.issuer}/authorize",  # required by RFC 8414; not served here
                "token_endpoint": f"{self.issuer}/token",
                "jwks_uri": f"{self.issuer}/jwks.json",
                "response_types_supported": ["code"],
                "code_challenge_methods_supported": ["S256"],
            },
            "/jwks.json": {"keys": jwks},
        }
        threading.Thread(target=self._server.serve_forever, daemon=True).start()

    def token(self, aud: str, scope: str, exp: int | None = None, alg: str = "ES256") -> str:
        """Sign an RFC 9068 JWT access token with the stub's key."""
        now = int(time.time())
        claims = {"iss": self.issuer, "aud": aud, "scope": scope, "sub": "li", "client_id": "test-client",
                  "iat": now, "exp": exp or now + 300, "jti": str(uuid.uuid4())}
        kid, key = self._keys[alg]
        return jwt.encode(claims, key, algorithm=alg, headers={"kid": kid, "typ": "at+jwt"})

    def close(self) -> None:
        self._server.shutdown()
        self._server.server_close()
```

```python
"""test_auth.py: serve_http.py with OAuth, in its own process, against the stub authorization server."""

import json
import os
import socket
import subprocess
import sys
import time
import unittest
import urllib.error
import urllib.request

import httpx2

from mcp import Client
from mcp.client.streamable_http import streamable_http_client

from auth_server_stub import AuthServerStub


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class AuthTest(unittest.IsolatedAsyncioTestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.stub = AuthServerStub()
        port = free_port()
        cls.url = f"http://127.0.0.1:{port}/mcp"
        env = {**os.environ, "PORT": str(port), "ISSUER": cls.stub.issuer, "RESOURCE": cls.url}
        cls.proc = subprocess.Popen(
            [sys.executable, "serve_http.py"], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL
        )
        for _ in range(100):  # wait until the port accepts connections
            try:
                socket.create_connection(("127.0.0.1", port), timeout=0.1).close()
                break
            except OSError:
                time.sleep(0.05)

    @classmethod
    def tearDownClass(cls) -> None:
        cls.proc.terminate()
        cls.proc.wait()
        cls.stub.close()

    def post(self, token: str | None = None) -> tuple[int, str]:
        headers = {"content-type": "application/json", "accept": "application/json, text/event-stream"}
        if token:
            headers["authorization"] = f"Bearer {token}"
        req = urllib.request.Request(self.url, data=b"{}", headers=headers)
        try:
            with urllib.request.urlopen(req) as res:
                return res.status, res.headers.get("www-authenticate", "")
        except urllib.error.HTTPError as err:
            return err.code, err.headers.get("www-authenticate", "")

    def test_no_token_gets_401_with_the_metadata_url(self) -> None:
        status, challenge = self.post()
        self.assertEqual(status, 401)
        self.assertIn('resource_metadata="http://127.0.0.1:', challenge)
        self.assertIn('/.well-known/oauth-protected-resource/mcp"', challenge)

    def test_metadata_names_the_authorization_server(self) -> None:
        metadata_url = self.url.replace("/mcp", "/.well-known/oauth-protected-resource/mcp")
        with urllib.request.urlopen(metadata_url) as res:
            metadata = json.load(res)
        self.assertEqual(metadata["resource"], self.url)
        self.assertEqual(metadata["authorization_servers"], [self.stub.issuer])

    def test_a_token_for_another_server_is_refused(self) -> None:
        status, _ = self.post(self.stub.token(aud="https://other.example/mcp", scope="library:read"))
        self.assertEqual(status, 401)

    def test_an_expired_token_without_the_scope_is_401(self) -> None:
        expired = int(time.time()) - 60
        status, _ = self.post(self.stub.token(aud=self.url, scope="other", exp=expired))
        self.assertEqual(status, 401)  # not 403: there is nothing to step up

    async def test_an_rs256_token_works_too(self) -> None:
        token = self.stub.token(aud=self.url, scope="library:read", alg="RS256")  # RFC 9068: RS256 is mandatory
        http = httpx2.AsyncClient(headers={"authorization": f"Bearer {token}"})
        async with http, Client(streamable_http_client(self.url, http_client=http)) as client:
            found = await client.call_tool("search_books", {"query": "salt"})
            self.assertFalse(found.is_error)

    async def test_read_token_searches_but_cannot_borrow(self) -> None:
        token = self.stub.token(aud=self.url, scope="library:read")
        http = httpx2.AsyncClient(headers={"authorization": f"Bearer {token}"})
        async with http, Client(streamable_http_client(self.url, http_client=http)) as client:
            found = await client.call_tool("search_books", {"query": "salt"})
            self.assertEqual(found.structured_content["books"][0]["id"], "bk-002")
            refused = await client.call_tool("borrow_book", {"book_id": "bk-002", "member": "li"})
            self.assertTrue(refused.is_error)
            self.assertIn("library:write", refused.content[0].text)


if __name__ == "__main__":
    unittest.main()
```

```bash
.venv/bin/python -m unittest test_auth -v
```

```text
test_a_token_for_another_server_is_refused (test_auth.AuthTest.test_a_token_for_another_server_is_refused) ... ok
test_an_expired_token_without_the_scope_is_401 (test_auth.AuthTest.test_an_expired_token_without_the_scope_is_401) ... ok
test_an_rs256_token_works_too (test_auth.AuthTest.test_an_rs256_token_works_too) ... ok
test_metadata_names_the_authorization_server (test_auth.AuthTest.test_metadata_names_the_authorization_server) ... ok
test_no_token_gets_401_with_the_metadata_url (test_auth.AuthTest.test_no_token_gets_401_with_the_metadata_url) ... ok
test_read_token_searches_but_cannot_borrow (test_auth.AuthTest.test_read_token_searches_but_cannot_borrow) ... ok

----------------------------------------------------------------------
Ran 6 tests in 0.870s

OK
```

What differs in `mcp` 2.3.0, observed or from its source:

- **The SDK serves the metadata.** With `resource_server_url` set, `GET /.well-known/oauth-protected-resource/mcp` answered with `resource`, `authorization_servers` (the issuer), `scopes_supported` (which is `required_scopes`, here `["library:read"]`) and `bearer_methods_supported: ["header"]`, a field the TypeScript document leaves out.
- **Every `401` carries an error code and no scope.** With no token, a token for another server or an expired one, the challenge was `Bearer error="invalid_token", error_description="Authentication required", resource_metadata="..."`.
- **The `403` names no scope.** A token without `library:read` got `error_description="Required scope: library:read"` but no `scope` parameter. The 2.4.0 release notes list "403 `WWW-Authenticate` headers include `required_scopes`" among its changes.
- **No per-tool `403`.** We found no per-tool scope challenge in 2.3.0; the guide's advice for per-tool rules is "read the scopes and refuse", so `require_write` returns a tool error. A client sees an `isError` result, not an HTTP challenge, so it will not start step-up on its own.
- **Pass URLs as strings.** `AnyHttpUrl("http://127.0.0.1:1")` becomes `http://127.0.0.1:1/`, and that slash would appear in `authorization_servers`. `AuthSettings` keeps a path-less string as it is.
- **`validate_token_resource`.** Set to `True`, the SDK refuses a token whose `AccessToken.resource` is not `resource_server_url`. Left unset, the guide says it "warns (`MCPDeprecationWarning`) and behaves as `False`; 3.0 makes `True` the default for resource servers." The verifier here also checks `aud` through PyJWT, so both layers agree.

The test client sends the token through an `httpx2.AsyncClient` with an `authorization` header, because `Client` in 2.3.0 takes no `auth=` option. The 2.4.0 release notes add one, with `BearerAuth` for "existing tokens".

## Before you deploy it

- **A real authorization server**, on HTTPS, that puts the `resource` a client asks for into `aud`. RFC 8707 says it "SHOULD audience-restrict issued access tokens to the resource(s) indicated by the "resource" parameter". If yours uses its own audience values, check that value in the verifier instead.
- **Opaque tokens.** If the authorization server does not issue JWTs, the verifier calls its RFC 7662 introspection endpoint instead. Both SDK guides name introspection as an alternative to checking a JWT locally.
- **Clock skew.** RFC 9068 says implementers "MAY provide for some small leeway, usually no more than a few minutes, to account for clock skew". `verifyBearerToken` in 2.4.0 compares `expiresAt` with the current time and allows none, and so does `jwtVerifier`. In Python, PyJWT checks `exp`, `nbf` and a future `iat` with no leeway unless you pass `leeway=` to `jwt.decode`.
- **Short-lived tokens.** The specification says authorization servers "**SHOULD** issue short-lived access tokens to reduce the impact of leaked tokens".
- **Logs without tokens.** The same section lists "tokens cached or logged on the server" among the ways tokens are stolen.

## What comes next

[Test an MCP server with the Inspector](/learn/mcp-servers/test-mcp-server-with-inspector) drives the server from the MCP Inspector. [OAuth vs API keys for MCP](/learn/security/oauth-vs-api-keys-for-mcp) covers when a static key is still enough.

## Further reading

- [Authorization, 2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization), with its pages [Authorization Server Discovery](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/authorization-server-discovery) and [Security Considerations](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/security-considerations) (MCP specification)
- [Authorization, 2025-11-25](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization) and [2025-06-18](https://modelcontextprotocol.io/specification/2025-06-18/basic/authorization) (MCP specification)
- [Security Best Practices: token passthrough](https://modelcontextprotocol.io/docs/2026-07-28/tutorials/security/security_best_practices#token-passthrough) (modelcontextprotocol.io)
- [RFC 9728: OAuth 2.0 Protected Resource Metadata](https://www.rfc-editor.org/rfc/rfc9728.html), [RFC 8707: Resource Indicators](https://www.rfc-editor.org/rfc/rfc8707.html), [RFC 9068: JWT Profile for OAuth 2.0 Access Tokens](https://www.rfc-editor.org/rfc/rfc9068.html), [RFC 6750: Bearer Token Usage](https://www.rfc-editor.org/rfc/rfc6750.html) and [RFC 8414: Authorization Server Metadata](https://www.rfc-editor.org/rfc/rfc8414.html) (IETF)
- [The OAuth 2.1 Authorization Framework, draft 13](https://datatracker.ietf.org/doc/html/draft-ietf-oauth-v2-1-13), section 5 (IETF)
- TypeScript SDK guide [Require authorization](https://github.com/modelcontextprotocol/typescript-sdk/blob/v2.4.0/docs/serving/authorization.md) (GitHub, modelcontextprotocol)
- Python SDK guide [Authorization](https://github.com/modelcontextprotocol/python-sdk/blob/v2.3.0/docs/run/authorization.md) (GitHub, modelcontextprotocol)
- Related guides: [MCP authorization](/learn/mcp/authorization), [OAuth vs API keys for MCP](/learn/security/oauth-vs-api-keys-for-mcp), [OAuth invalid_client](/learn/troubleshooting/mcp-oauth-invalid-client), [Failed to fetch authorization server metadata](/learn/troubleshooting/failed-to-fetch-authorization-server-metadata), [MCP 403 insufficient_scope](/learn/troubleshooting/mcp-403-insufficient-scope)
