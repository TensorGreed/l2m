---
title: "Move an MCP server from SSE to Streamable HTTP"
sidebarTitle: "Migrate SSE to Streamable HTTP"
description: "A hands-on move from the deprecated MCP HTTP+SSE transport to Streamable HTTP: before and after code, a test that proves it, and what old clients see."
level: intermediate
about: streamable-http
related: [streamable-http, mcp-session, mcp-server, mcp-client, json-rpc]
---

# Move an MCP server from SSE to Streamable HTTP

To move an MCP server off the old HTTP+SSE transport, replace its two endpoints (a GET that opens an event stream and a separate POST URL for messages) with one MCP endpoint that takes every message as a POST and answers in the response. With the TypeScript SDK v1, that is a swap from `SSEServerTransport` to `StreamableHTTPServerTransport`; the tools do not change. Keep the old routes beside the new one only while clients still use them.

HTTP+SSE has been deprecated since protocol version 2025-03-26, when <Term id="streamable-http">Streamable HTTP</Term> replaced it. The current revision, 2026-07-28, classifies it as Deprecated under its feature lifecycle policy (SEP-2596): "New implementations **SHOULD NOT** adopt it; existing implementations **SHOULD** migrate". The deprecated features registry gives its earliest removal as "Three months after SEP-2596 reaches Final", not a fixed date. This guide does the move in code and proves it with a test. For how the two transports work, read [MCP transports](/learn/mcp/transports) first.

## What changes on the wire

The old server below, started with `node before.mjs`, answers `GET /sse` with a stream whose first event tells the client where to post:

```text
event: endpoint
data: /messages?sessionId=efe5c4cb-2858-44b3-a334-2a0fc8a22227
```

Every later message from the client is a POST to that URL, and every reply comes back on the open stream. The new server takes a POST at `/mcp` and answers in the same HTTP response. This is the reply to an `initialize` sent with curl to `after.mjs` (the `Date`, `Connection`, `Keep-Alive` and `content-length` headers left out):

```text
HTTP/1.1 200 OK
content-type: application/json

{"result":{"protocolVersion":"2025-11-25","capabilities":{"tools":{"listChanged":true}},"serverInfo":{"name":"word-tools","version":"1.0.0"}},"jsonrpc":"2.0","id":1}
```

| | HTTP+SSE (2024-11-05) | Streamable HTTP |
|---|---|---|
| Endpoints | `GET /sse` and a POST URL the server announces | One MCP endpoint, such as `/mcp` |
| Where replies go | On the long-lived GET stream | In the response to each POST: JSON or a short SSE stream |
| Server state | The open stream is the connection; the server must tie each POST URL to its stream (the SDK uses a `sessionId` query parameter) | None needed in stateless mode |
| Scaling | Each client's POSTs must reach the instance that holds its stream | Any instance can answer any request (stateless mode) |

## Versions this guide targets

- **Steps 1 to 3** use the TypeScript SDK v1, `@modelcontextprotocol/sdk` 1.32.2, with `zod` 4.6.7 on Node.js 24. That is the line that still has both transports. Its README says it "implements the MCP spec up to 2025-11-25", so the migrated server speaks 2025-11-25 Streamable HTTP.
- **Step 4** moves to the SDK v2 package `@modelcontextprotocol/server` 2.4.0 (2.5.0 also exists), which serves 2026-07-28 as well. v2 has no SSE server transport at all.

The v1 README says v1 "continues to receive bug fixes and security updates for at least six months after the v2 release (2026-07-27)".

To follow steps 1 to 3, install the v1 SDK in an empty folder (the files use the `.mjs` extension, so no `package.json` settings are needed):

```bash
npm install --save-exact @modelcontextprotocol/sdk@1.32.2 zod@4.6.7
```

## Step 1: the server before

One file holds the server and its tool. It stays the same through steps 1 to 3:

```js
// server.mjs: the MCP server itself. It does not change during the move.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

export function createServer() {
  const server = new McpServer({ name: 'word-tools', version: '1.0.0' });
  server.registerTool(
    'count_words',
    {
      description: 'Count the words in a text',
      inputSchema: { text: z.string() }
    },
    async ({ text }) => ({
      content: [{ type: 'text', text: String(text.split(/\s+/).filter(Boolean).length) }]
    })
  );
  return server;
}
```

The old transport needs a map from session id to transport, because the POST and the stream it answers on are separate HTTP requests:

```js
// before.mjs: the old HTTP+SSE transport (protocol 2024-11-05).
import http from 'node:http';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { createServer } from './server.mjs';

const transports = new Map(); // sessionId -> transport, in this process's memory

export const app = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (req.method === 'GET' && url.pathname === '/sse') {
    // 1. The client opens a long-lived SSE stream; the first event names the POST URL.
    const transport = new SSEServerTransport('/messages', res);
    transports.set(transport.sessionId, transport);
    res.on('close', () => transports.delete(transport.sessionId));
    await createServer().connect(transport);
    return;
  }
  if (req.method === 'POST' && url.pathname === '/messages') {
    // 2. Every client message is a POST; every reply goes back on the stream from step 1.
    const transport = transports.get(url.searchParams.get('sessionId'));
    if (!transport) return res.writeHead(404).end('Unknown session');
    await transport.handlePostMessage(req, res);
    return;
  }
  res.writeHead(404).end();
});

if (import.meta.main) app.listen(3000, '127.0.0.1');
```

The map lives in one process's memory. With two instances behind a load balancer, a POST that lands on the instance without the stream gets `404 Unknown session`.

## Step 2: the server after

```js
// after.mjs: Streamable HTTP on one endpoint, /mcp. Old routes only if legacySse is true.
import http from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { createServer } from './server.mjs';

const ALLOWED_ORIGINS = new Set(['http://localhost:3000']);

async function handleMcp(req, res) {
  if (req.method !== 'POST') return res.writeHead(405, { Allow: 'POST' }).end();
  // Stateless: a new server and transport per request, no session id.
  const server = createServer();
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true
  });
  res.on('close', () => { transport.close(); server.close(); });
  await server.connect(transport);
  await transport.handleRequest(req, res);
}

export function createApp({ legacySse = false } = {}) {
  const sseTransports = new Map();
  return http.createServer(async (req, res) => {
    const origin = req.headers.origin;
    if (origin && !ALLOWED_ORIGINS.has(origin)) return res.writeHead(403).end();
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/mcp') return handleMcp(req, res);
    if (legacySse && req.method === 'GET' && url.pathname === '/sse') {
      const transport = new SSEServerTransport('/messages', res);
      sseTransports.set(transport.sessionId, transport);
      res.on('close', () => sseTransports.delete(transport.sessionId));
      return createServer().connect(transport);
    }
    if (legacySse && req.method === 'POST' && url.pathname === '/messages') {
      const transport = sseTransports.get(url.searchParams.get('sessionId'));
      if (!transport) return res.writeHead(404).end('Unknown session');
      return transport.handlePostMessage(req, res);
    }
    res.writeHead(404).end();
  });
}

if (import.meta.main) {
  createApp({ legacySse: process.env.LEGACY_SSE === '1' }).listen(3000, '127.0.0.1');
}
```

What changed, and why:

- **One endpoint.** Every message is a POST to `/mcp`. `GET` and anything else get `405` with `Allow: POST`. A 2025-11-25 server that offers no GET stream answers `405`, and the 2026-07-28 transport page says a server that supports only that revision SHOULD answer GET or DELETE with `405`.
- **Stateless.** `sessionIdGenerator: undefined` turns session ids off; the SDK's type documentation says that in stateless mode "No Session ID is included in any responses". A fresh server and transport handle each request, so there is no map to lose. If your tools keep state between calls, pass your own handle as a tool argument instead of relying on a session.
- **JSON responses.** `enableJsonResponse: true` answers with one JSON object instead of an SSE stream. The SDK README describes this mode as "Streamable HTTP with JSON responses only and limited notifications". If your tools send progress notifications during a call, leave it off.
- **Origin check.** Streamable HTTP servers MUST validate the `Origin` header, and since 2025-11-25 the transport page says that when it "is present and invalid, servers **MUST** respond with HTTP 403 Forbidden". The check runs before any route.
- **Localhost.** The server binds to `127.0.0.1`, as the transport page says local servers SHOULD.
- **Legacy routes behind a flag.** `createApp({ legacySse: true })`, or `LEGACY_SSE=1 node after.mjs`, also serves `/sse` and `/messages` for clients that have not moved. This is the specification's backward-compatibility advice for servers that want to support older clients: "Continue to host both the SSE and POST endpoints of the old transport" next to the new MCP endpoint.

## Step 3: prove the move with a test

The test starts each server on a free local port and drives it with the SDK's own clients. Save it next to the three files and run `node --test migrate.test.mjs`:

```js
// migrate.test.mjs: prove the move with real SDK clients on a local port.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { app as before } from './before.mjs';
import { createApp } from './after.mjs';

async function listen(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

async function countWords(transport) {
  const client = new Client({ name: 'migration-test', version: '1.0.0' });
  await client.connect(transport);
  const { tools } = await client.listTools();
  const result = await client.callTool({ name: 'count_words', arguments: { text: 'one two three' } });
  await client.close();
  return { tools: tools.map((t) => t.name), answer: result.content[0].text };
}

test('before: an SSE client works against the old server', async (t) => {
  const base = await listen(before);
  t.after(() => before.close());
  const got = await countWords(new SSEClientTransport(new URL(`${base}/sse`)));
  assert.deepEqual(got, { tools: ['count_words'], answer: '3' });
});

test('after: a Streamable HTTP client gets the same answer from /mcp', async (t) => {
  const server = createApp();
  const base = await listen(server);
  t.after(() => server.close());
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`));
  const got = await countWords(transport);
  assert.deepEqual(got, { tools: ['count_words'], answer: '3' });
  console.log('negotiated protocol version:', transport.protocolVersion);
  console.log('session id:', transport.sessionId);
});

test('after: GET /mcp is 405 and a foreign Origin is 403', async (t) => {
  const server = createApp();
  const base = await listen(server);
  t.after(() => server.close());
  assert.equal((await fetch(`${base}/mcp`)).status, 405);
  const res = await fetch(`${base}/mcp`, { method: 'POST', headers: { Origin: 'https://evil.example' } });
  assert.equal(res.status, 403);
});

test('after, legacy routes off: an SSE-only client fails', async (t) => {
  const server = createApp();
  const base = await listen(server);
  t.after(() => server.close());
  const err = await countWords(new SSEClientTransport(new URL(`${base}/sse`))).catch((e) => e);
  assert.ok(err instanceof Error);
  console.log('old client sees:', err.message);
});

test('after, legacy routes on: the SSE-only client still works', async (t) => {
  const server = createApp({ legacySse: true });
  const base = await listen(server);
  t.after(() => server.close());
  const got = await countWords(new SSEClientTransport(new URL(`${base}/sse`)));
  assert.deepEqual(got, { tools: ['count_words'], answer: '3' });
});

test('a client that falls back: Streamable HTTP first, then SSE', async (t) => {
  const base = await listen(before);
  t.after(() => before.close());
  const url = new URL(`${base}/sse`);
  let used;
  try {
    await countWords(new StreamableHTTPClientTransport(url));
    used = 'streamable-http';
  } catch (err) {
    console.log('Streamable HTTP attempt failed with HTTP', err.code);
    await countWords(new SSEClientTransport(url));
    used = 'sse';
  }
  assert.equal(used, 'sse');
});
```

It prints (timings vary):

```text
✔ before: an SSE client works against the old server (38.005468ms)
negotiated protocol version: 2025-11-25
session id: undefined
✔ after: a Streamable HTTP client gets the same answer from /mcp (15.281621ms)
✔ after: GET /mcp is 405 and a foreign Origin is 403 (2.049804ms)
old client sees: SSE error: Non-200 status code (404)
✔ after, legacy routes off: an SSE-only client fails (1.587533ms)
✔ after, legacy routes on: the SSE-only client still works (4.809111ms)
Streamable HTTP attempt failed with HTTP 404
✔ a client that falls back: Streamable HTTP first, then SSE (7.0749ms)
ℹ tests 6
ℹ suites 0
ℹ pass 6
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 167.857892
```

What each test shows:

- **Same answer, new transport.** The old server over SSE and the new server over Streamable HTTP list the same tool and both count three words. That is the property to keep: clients see the same tools.
- **No session.** The new transport negotiated `2025-11-25` and the server issued no session id.
- **The edges are closed.** `GET /mcp` is `405`, and a POST from a foreign `Origin` is `403`.
- **An SSE-only client fails cleanly** when the legacy routes are off, and works when they are on.
- **A client that falls back** reaches the old server: its Streamable HTTP POST to `/sse` gets `404`, so it opens the SSE stream instead.

## What clients still on SSE see

A client that only speaks the old transport and still has `/sse` in its configuration gets an HTTP `404` on its first GET. In the v1 SDK client that surfaces as `SSE error: Non-200 status code (404)`, as the test shows. Nothing reaches your tools.

Clients written to the specification's backward-compatibility rules do better. The 2026-07-28 transport page tells them to POST to the URL they were given first, and to fall back to a GET only if that fails with `400`, `404` or `405` and the body is not a recognised modern JSON-RPC error. A fallback client works with a new server at `/mcp`, and with an old server at `/sse`, but someone still has to change its configured URL when the old routes go.

A plan that keeps everyone working:

1. Ship the new server with the legacy routes on, and announce the `/mcp` URL.
2. Watch your access logs for `GET /sse`. Each hit is a client that has not moved.
3. Turn the legacy routes off when those requests stop, or at a date you announced.

The v1 SDK marks the client side too: `SSEClientTransport` is `@deprecated` with the note that "clients may need to support both transports during the migration period."

## Step 4: on to 2026-07-28 with SDK v2

In the same folder, add the v2 packages. Keep the v1 SDK installed: the test below uses its client to play a 2025-era caller.

```bash
npm install --save-exact @modelcontextprotocol/server@2.4.0 @modelcontextprotocol/client@2.4.0
```

The v2 migration guide is short on SSE: "`SSEServerTransport` is removed. Migrate to Streamable HTTP." It names `@modelcontextprotocol/server-legacy/sse`, a frozen v1 copy, as "a temporary bridge". The serving entry point in v2 is `createMcpHandler`, which its type documentation says "serves the 2026-07-28 protocol revision from a per-request server factory and, by default, falls back to old-school stateless serving for 2025-era traffic":

```js
// server-v2.mjs: the same tool on SDK v2, behind one handler for both protocol eras.
import { McpServer, createMcpHandler } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';

function createServer() {
  const server = new McpServer({ name: 'word-tools', version: '2.0.0' });
  server.registerTool(
    'count_words',
    { description: 'Count the words in a text', inputSchema: z.object({ text: z.string() }) },
    async ({ text }) => ({
      content: [{ type: 'text', text: String(text.split(/\s+/).filter(Boolean).length) }]
    })
  );
  return server;
}

export const handler = createMcpHandler(createServer);
```

The test below calls the same handler with a v1 client and a v2 client, in process through `handler.fetch`, with no port:

```js
// eras.test.mjs: a v1 client (2025-era) and a v2 client (2026-07-28) call the same handler.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client as ClientV1 } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport as HttpV1 } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { handler } from './server-v2.mjs';

const url = new URL('http://test.local/mcp');
const fetch = (u, init) => handler.fetch(new Request(u, init)); // in process, no port

test('a 2025-era client still works', async () => {
  const transport = new HttpV1(url, { fetch });
  const client = new ClientV1({ name: 'old-client', version: '1.0.0' });
  await client.connect(transport);
  const r = await client.callTool({ name: 'count_words', arguments: { text: 'a b c d' } });
  assert.equal(r.content[0].text, '4');
  console.log('v1 client protocol:', transport.protocolVersion);
  await client.close();
});

test('a 2026-07-28 client gets the same answer', async () => {
  const client = new Client({ name: 'new-client', version: '2.0.0' }, { versionNegotiation: { mode: 'auto' } });
  await client.connect(new StreamableHTTPClientTransport(url, { fetch }));
  const r = await client.callTool({ name: 'count_words', arguments: { text: 'a b c d' } });
  assert.equal(r.content[0].text, '4');
  console.log('v2 client protocol:', client.getNegotiatedProtocolVersion());
  await client.close();
});
```

It prints:

```text
v1 client protocol: 2025-11-25
v2 client protocol: 2026-07-28
✔ a 2025-era client still works (33.969411ms)
✔ a 2026-07-28 client gets the same answer (13.137144ms)
ℹ tests 2
ℹ suites 0
ℹ pass 2
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 154.572588
```

One endpoint now serves both eras. To serve it from `node:http`, Express or Fastify, the type documentation says to wrap it with `toNodeHandler(handler)` from `@modelcontextprotocol/node`, a separately versioned package (2.1.2 at the time of writing). The same documentation says: "When mounting bare on a fetch-native runtime, put Origin/Host validation in front of the handler — the entry itself is deliberately validation-free". Either way the handler does no `Origin` check of its own, so keep one in front of it; for `node:http`, `@modelcontextprotocol/node` exports `originValidation()` and `hostHeaderValidation()` guards. The [TypeScript server tutorial](/learn/mcp-servers/build-mcp-server-typescript) builds a full v2 server.

## In L2M

L2M's **HTTP MCP Server** adapter (`http_mcp`) speaks Streamable HTTP only: it sends every message as a POST and never opens the old GET stream, so it cannot reach a server that has only `/sse`. After the move, point the server's registry entry at the new `/mcp` URL. Leaving the legacy routes on does not affect L2M.

## Further reading

- [MCP specification 2026-07-28: Streamable HTTP, backward compatibility](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http) (modelcontextprotocol.io)
- [MCP specification 2026-07-28: Deprecated features](https://modelcontextprotocol.io/specification/2026-07-28/deprecated) (modelcontextprotocol.io)
- [MCP specification 2025-03-26: Key changes](https://modelcontextprotocol.io/specification/2025-03-26/changelog) and [Transports](https://modelcontextprotocol.io/specification/2025-03-26/basic/transports) (modelcontextprotocol.io)
- [MCP specification 2024-11-05: HTTP with SSE](https://modelcontextprotocol.io/specification/2024-11-05/basic/transports) (modelcontextprotocol.io)
- [MCP TypeScript SDK v1 README](https://github.com/modelcontextprotocol/typescript-sdk/tree/v1.x) (GitHub) and [v2 migration guide](https://ts.sdk.modelcontextprotocol.io/v2/migration/upgrade-to-v2) (ts.sdk.modelcontextprotocol.io)
- Related guides: [MCP transports](/learn/mcp/transports), [Session not found (HTTP 404)](/learn/troubleshooting/mcp-session-not-found-404), [Unsupported protocol version](/learn/troubleshooting/mcp-unsupported-protocol-version), [Build an MCP server in TypeScript](/learn/mcp-servers/build-mcp-server-typescript)
