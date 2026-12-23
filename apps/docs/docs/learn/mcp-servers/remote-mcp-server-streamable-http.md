---
title: "Run an MCP server over Streamable HTTP"
sidebarTitle: "Streamable HTTP (part 3)"
description: "Part 3 of the MCP server series: serve the library server over HTTP on localhost, check Host and Origin, test it on a real socket, put nginx in front."
level: intermediate
about: streamable-http
related: [streamable-http, mcp-server, mcp-session, json-rpc, stdio-transport]
---

# Run an MCP server over Streamable HTTP

Part 3 of the MCP server series. [Part 1 in TypeScript](/learn/mcp-servers/build-mcp-server-typescript) (or [in Python](/learn/mcp-servers/build-mcp-server-python)) built a library server with three tools, and [part 2](/learn/mcp-servers/mcp-server-resources-and-prompts) added resources and prompts. Both ran over stdio. This part serves the same server to remote clients.

To serve an MCP server over <Term id="streamable-http">Streamable HTTP</Term> with the TypeScript SDK v2, pass the same server factory to `createMcpHandler`, wrap the handler with `toNodeHandler`, and put a `Host` check and an `Origin` check in front of it. Listen on `127.0.0.1` and refuse anything else unless you name the host names you serve. The one endpoint, `/mcp`, then answers clients of the current revision, 2026-07-28, and 2025-era clients that open with `initialize`, with no sessions to keep.

[MCP transports](/learn/mcp/transports) explains the transport itself, and [Move an MCP server from SSE to Streamable HTTP](/learn/mcp/migrate-mcp-sse-to-streamable-http) covers servers still on the old one. This page is the code.

## What you will add

| File | What it does |
|---|---|
| `src/http.ts` | The HTTP entry point: one `/mcp` endpoint, Host and Origin checks, loopback by default |
| `scripts/curl-session.sh` | Seven requests by hand, to see the wire format |
| `test/http.test.ts` | Five tests against a real socket on a port the OS picks |
| `mcp.conf` | nginx in front of the server |
| `serve_http.py`, `test_http.py` | The same for the Python server |

The versions are part 1's: `@modelcontextprotocol/server` and `@modelcontextprotocol/client` 2.4.0 with `zod` 4.6.7 on Node.js 24.14.0, and `mcp` 2.3.0 for Python. This part adds `@modelcontextprotocol/node` 2.1.2, the Node adapter released with 2.4.0. Newer releases exist: on npm, `server` and `client` 2.5.0 (8 December 2026) and 2.6.0 (17 December), and `node` 2.1.3 (17 December); on PyPI, `mcp` 2.4.0 (18 December) and 2.4.1 (22 December; 00:59 UTC on 23 December). Everything on this page was run with the versions above.

```bash
npm install @modelcontextprotocol/node@2.1.2
```

## The HTTP entry point: src/http.ts

The stdio entry point from part 1 stays. HTTP gets its own file next to it:

```ts
// http.ts: part 3. The same library server, served over Streamable HTTP.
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
import { Catalog } from './catalog.ts';
import { createServer } from './server.ts';

export interface HttpOptions {
  host?: string; // the interface to listen on: loopback unless you say otherwise
  port?: number; // 0 lets the OS pick a free port (the tests use that)
  allowedHosts?: string[]; // Host header names to accept, required off loopback
  allowedOrigins?: string[]; // browser Origin hostnames to accept
}

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

export async function startHttp({ host = '127.0.0.1', port = 3000, allowedHosts = [], allowedOrigins = [] }: HttpOptions = {}) {
  if (!LOOPBACK.has(host) && allowedHosts.length === 0) {
    throw new Error(`Refusing to listen on ${host} without allowedHosts`);
  }
  const catalog = new Catalog(); // one catalogue for every request, as on stdio
  const mcp = createMcpHandler(() => createServer(catalog)); // a fresh McpServer per request
  const handle = toNodeHandler(mcp);
  const checkHost = allowedHosts.length ? hostHeaderValidation(allowedHosts) : localhostHostValidation();
  const checkOrigin = allowedOrigins.length ? originValidation(allowedOrigins) : localhostOriginValidation();

  const server = createHttpServer((req, res) => {
    if (!checkHost(req, res) || !checkOrigin(req, res)) return; // already answered 403
    if (new URL(req.url ?? '/', 'http://localhost').pathname !== '/mcp') {
      res.writeHead(404).end();
      return;
    }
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
    allowedOrigins: list(process.env.ALLOWED_ORIGINS)
  });
  console.error(`library MCP server on ${running.url}`);
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => void running.close());
}
```

```bash
node src/http.ts
```

```text
library MCP server on http://127.0.0.1:3000/mcp
```

What each part does:

- **One factory, called per request.** `createServer` from part 1 is unchanged. The SDK's Serve over HTTP guide says "The factory runs once per HTTP request: a fresh instance serves every request, and the handler holds nothing between requests." The `Catalog` sits outside the factory, as it did on stdio, so a book borrowed in one request is on loan in the next. The guide's advice is the same: "create connection pools and caches once at module scope and close over them."
- **Host and Origin checks first.** The same guide says the handler "trusts its caller: it validates no `Host` header, no `Origin` header, and no token", so the checks run before it. A request that fails either gets `403` with a JSON-RPC error, and the handler never sees it.
- **Loopback unless you say otherwise.** `startHttp` listens on `127.0.0.1` by default and refuses to start on any other interface without a list of allowed host names.
- **One path.** Only `/mcp` reaches the handler; anything else is `404`.
- **A clean stop.** `close()` calls `handler.close()`, which per the guide "aborts in-flight exchanges and closes their per-request instances", then closes the socket.

`import.meta.main`, which tells the file it was started directly, was added in Node.js 24.2.0 and is still marked "Early development".

## What the spec asks of an HTTP server

The 2026-07-28 Streamable HTTP page puts three rules under "Security & Endpoint":

1. "Servers **MUST** validate the `Origin` header on all incoming connections to prevent DNS rebinding attacks", and "If the `Origin` header is present and invalid, servers **MUST** respond with HTTP 403 Forbidden."
2. "When running locally, servers **SHOULD** bind only to localhost (127.0.0.1) rather than all network interfaces (0.0.0.0)."
3. "Servers **SHOULD** implement proper authentication for all connections."

`localhostOriginValidation()` covers the first rule for a local server. It "Allows only origins whose hostname is `localhost`, `127.0.0.1`, or `[::1]`", and the documentation of the function it calls, `originValidation`, says the check is "(port-agnostic)" and that "Requests without an `Origin` header pass (non-browser MCP clients do not send one)". Two consequences, both visible in the tests below: a page served from `http://localhost:5555` passes the check, and so does a request with no `Origin` at all (the raw requests there send none and reach the handler). To admit only named browser origins, pass `ALLOWED_ORIGINS`.

On loopback, the `Host` check is the one that stops DNS rebinding: the SDK guide describes the attack as "a malicious page resolving its own domain to `127.0.0.1` so the browser treats your local server as same-origin". The request then arrives with the attacker's host name in `Host`, and `localhostHostValidation()` refuses it.

The third rule is not met yet: this server has no authentication. [Part 4](/learn/mcp-servers/add-oauth-to-mcp-server) puts OAuth in front of it. Until then, keep it on loopback.

## Which protocol versions it answers

`createMcpHandler` serves both protocol eras from one endpoint. The SDK's Support legacy clients guide says the default, `legacy: 'stateless'`, "serves each legacy request from a fresh instance out of your factory, with no sessions", and that "`legacy: 'reject'` makes the endpoint modern-only".

| Client | How it talks | What this server does |
|---|---|---|
| 2026-07-28 | Every request carries its version in `_meta` and in the `MCP-Protocol-Version` header | Answers; `server/discover` lists `["2026-07-28"]` |
| 2025-11-25, 2025-06-18, 2025-03-26, 2024-11-05, 2024-10-07 | `initialize` first, then requests | Answers each request statelessly: no `Mcp-Session-Id`, `GET` and `DELETE` get `405` |
| An unknown version in `MCP-Protocol-Version` | | `400` with `-32022 Unsupported protocol version` and the supported list |

The 2025-era list is `SUPPORTED_PROTOCOL_VERSIONS` in `@modelcontextprotocol/core` 2.4.0 (the SDK accepts 2024-10-07, but the specification site publishes no revision under that date). An `initialize` that asks for a version outside it gets `2025-11-25` offered back, as the 2025-era handshake allows. A request with no version header and no `_meta` is served as a legacy request; the spec says a server that supports clients older than 2025-06-18 "**MAY** treat a request that omits the header as protocol version `2025-03-26`". [MCP lifecycle](/learn/mcp/mcp-lifecycle-and-capabilities) compares the two eras.

## A curl session

`scripts/curl-session.sh` sends seven requests by hand, with the server from above running:

```bash
#!/usr/bin/env bash
# curl-session.sh: talk to the HTTP server by hand. Start it first with `node src/http.ts`.
URL=http://127.0.0.1:3000/mcp
META='"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientInfo":{"name":"curl","version":"1.0.0"},"io.modelcontextprotocol/clientCapabilities":{}}'
mcp() { curl -s -w ' [HTTP %{http_code}]\n' "$URL" -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' "$@"; }

echo '1. server/discover'
mcp -H 'mcp-protocol-version: 2026-07-28' -H 'mcp-method: server/discover' \
  -d '{"jsonrpc":"2.0","id":1,"method":"server/discover","params":{'"$META"'}}'

echo '2. tools/call, with the headers that mirror the body'
mcp -H 'mcp-protocol-version: 2026-07-28' -H 'mcp-method: tools/call' -H 'mcp-name: search_books' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"search_books","arguments":{"query":"salt"},'"$META"'}}'

echo '3. the same call without Mcp-Name'
mcp -H 'mcp-protocol-version: 2026-07-28' -H 'mcp-method: tools/call' \
  -d '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"search_books","arguments":{"query":"salt"},'"$META"'}}'

echo '4. a version the server does not speak'
mcp -H 'mcp-protocol-version: 2099-01-01' -H 'mcp-method: tools/list' \
  -d '{"jsonrpc":"2.0","id":4,"method":"tools/list","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2099-01-01","io.modelcontextprotocol/clientInfo":{"name":"curl","version":"1.0.0"},"io.modelcontextprotocol/clientCapabilities":{}}}}'

echo '5. a 2025-era client: initialize'
mcp -d '{"jsonrpc":"2.0","id":5,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"curl","version":"1.0.0"}}}'

echo '6. a web page on another origin'
mcp -H 'origin: https://evil.example' -d '{}'

echo '7. GET, the old standalone stream'
curl -s -w ' [HTTP %{http_code}]\n' "$URL"
```

```text
1. server/discover
{"result":{"supportedVersions":["2026-07-28"],"capabilities":{"tools":{"listChanged":true},"resources":{"listChanged":true},"completions":{},"prompts":{"listChanged":true}},"resultType":"complete","ttlMs":0,"cacheScope":"private","_meta":{"io.modelcontextprotocol/serverInfo":{"name":"library","version":"1.0.0"}}},"jsonrpc":"2.0","id":1} [HTTP 200]
2. tools/call, with the headers that mirror the body
{"result":{"content":[{"type":"text","text":"{\"books\":[{\"id\":\"bk-002\",\"title\":\"The Salt Road\",\"author\":\"Mara Quist\",\"available\":true}]}"}],"structuredContent":{"books":[{"id":"bk-002","title":"The Salt Road","author":"Mara Quist","available":true}]},"resultType":"complete","_meta":{"io.modelcontextprotocol/serverInfo":{"name":"library","version":"1.0.0"}}},"jsonrpc":"2.0","id":2} [HTTP 200]
3. the same call without Mcp-Name
{"jsonrpc":"2.0","error":{"code":-32020,"message":"Bad Request: the request headers and body disagree: the body carries params.name=\"search_books\" but the required Mcp-Name header is absent","data":{"mismatch":{"header":"(missing)","body":"the body carries params.name=\"search_books\" but the required Mcp-Name header is absent"}}},"id":3} [HTTP 400]
4. a version the server does not speak
{"jsonrpc":"2.0","error":{"code":-32022,"message":"Unsupported protocol version: 2099-01-01","data":{"supported":["2026-07-28"],"requested":"2099-01-01"}},"id":4} [HTTP 400]
5. a 2025-era client: initialize
event: message
data: {"result":{"protocolVersion":"2025-11-25","capabilities":{"tools":{"listChanged":true},"resources":{"listChanged":true},"completions":{},"prompts":{"listChanged":true}},"serverInfo":{"name":"library","version":"1.0.0"}},"jsonrpc":"2.0","id":5}

 [HTTP 200]
6. a web page on another origin
{"jsonrpc":"2.0","error":{"code":-32000,"message":"Invalid Origin: evil.example"},"id":null} [HTTP 403]
7. GET, the old standalone stream
{"jsonrpc":"2.0","error":{"code":-32000,"message":"Method not allowed."},"id":null} [HTTP 405]
```

What the session shows:

- **The headers mirror the body.** In 2026-07-28, every POST carries `MCP-Protocol-Version` and `Mcp-Method`, and `tools/call`, `resources/read` and `prompts/get` also carry `Mcp-Name`. The spec says they exist "so that intermediaries (load balancers, gateways, observability tooling) can route and inspect requests without parsing the body", and that a server MUST reject a mismatch, or a missing required header, with `400` and `-32020` (`HeaderMismatch`). Request 3 is that rejection.
- **A modern answer is JSON, a legacy one here is an SSE event.** With the defaults on v2.4.0, the handler answered the 2026-07-28 requests with `application/json` and the `initialize` with a one-event `text/event-stream` (both observed). The SDK guide documents `responseMode: 'json'` or `'sse'` to pin one shape. Clients MUST handle both.
- **No session, ever.** Request 5 got no `Mcp-Session-Id`, and request 7 got `405`. The spec says a server that supports only 2026-07-28 SHOULD answer `GET` or `DELETE` to the MCP endpoint with `405`; this one does so for 2025 clients too, because it keeps no sessions.

## Test it over a real socket

The tests in parts 1 and 2 drove `handler.fetch` in process. This one starts `startHttp` on port 0, so the OS picks a free port, and talks to it over TCP: the SDK client in both eras, and raw `node:http` requests for the headers a client library will not let you set.

```ts
// http.test.ts: the HTTP entry point on a real socket, on a port the OS picks.
import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { startHttp } from '../src/http.ts';

let running: Awaited<ReturnType<typeof startHttp>>;

beforeEach(async () => {
  running = await startHttp({ port: 0 }); // 127.0.0.1, a free port
});

afterEach(async () => {
  await running.close();
});

async function connect(mode: 'auto' | 'legacy'): Promise<Client> {
  const client = new Client({ name: `http-test-${mode}`, version: '1.0.0' }, { versionNegotiation: { mode } });
  await client.connect(new StreamableHTTPClientTransport(new URL(running.url)));
  return client;
}

// A raw request, so the test can set any Host or Origin it likes.
function raw(method: string, headers: Record<string, string> = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request(running.url, { method, headers: { 'content-type': 'application/json', ...headers } }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', reject);
    req.end(method === 'POST' ? '{}' : undefined);
  });
}

test('one endpoint serves both protocol eras', async () => {
  const modern = await connect('auto');
  const legacy = await connect('legacy');
  assert.equal(modern.getNegotiatedProtocolVersion(), '2026-07-28');
  assert.equal(legacy.getNegotiatedProtocolVersion(), '2025-11-25');
  await modern.close();
  await legacy.close();
});

test('requests share the catalogue, not a session', async () => {
  const first = await connect('auto');
  const second = await connect('legacy');
  await first.callTool({ name: 'borrow_book', arguments: { book_id: 'bk-002', member: 'li' } });
  const result = await second.callTool({ name: 'search_books', arguments: { query: 'salt' } });
  assert.deepEqual(result.structuredContent, {
    books: [{ id: 'bk-002', title: 'The Salt Road', author: 'Mara Quist', available: false }]
  });
  await first.close();
  await second.close();
});

test('a foreign Origin or Host is refused before MCP runs', async () => {
  assert.equal(await raw('POST', { origin: 'https://evil.example' }), 403);
  assert.equal(await raw('POST', { host: 'evil.example' }), 403);
  assert.equal(await raw('POST', { origin: 'http://localhost:5555' }), 400); // passes the check, then fails as MCP
});

test('GET and DELETE are 405, other paths 404', async () => {
  assert.equal(await raw('GET'), 405);
  assert.equal(await raw('DELETE'), 405);
  const other = await fetch(new URL('/admin', running.url));
  assert.equal(other.status, 404);
});

test('it will not listen on every interface without a Host allow-list', async () => {
  await assert.rejects(startHttp({ host: '0.0.0.0', port: 0 }), /without allowedHosts/);
});
```

```bash
node --test test/http.test.ts
```

```text
✔ one endpoint serves both protocol eras (55.013578ms)
✔ requests share the catalogue, not a session (19.242788ms)
✔ a foreign Origin or Host is refused before MCP runs (3.771288ms)
✔ GET and DELETE are 405, other paths 404 (2.330792ms)
✔ it will not listen on every interface without a Host allow-list (0.426892ms)
ℹ tests 5
ℹ suites 0
ℹ pass 5
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 228.471104
```

Your timings will differ. `npm test` now runs 16 tests: part 1's five, part 2's six and these five. `npm run typecheck` covers the new files too.

The second test is the one to keep in mind when you scale out. The protocol keeps no session, but the catalogue is still one process's memory: two instances behind a load balancer would each lend their own copy of `bk-002`. Shared state belongs in a database, not in the MCP layer.

## Behind a reverse proxy

To serve other machines, leave the server on `127.0.0.1` and put a reverse proxy in front: it terminates TLS, owns the public port, and passes `/mcp` through. This nginx configuration was run with the `nginx:1.30.9-alpine` image:

```nginx
# mcp.conf: nginx in front of the library server. TLS would terminate here too.
server {
    listen 127.0.0.1:58080 default_server;
    return 404; # any other Host name stops at the proxy
}

server {
    listen 127.0.0.1:58080;
    server_name mcp.example.test;

    location = /mcp {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;          # the default since nginx 1.29.7; older versions used 1.0
        proxy_set_header Host $host;     # the public name: list it in ALLOWED_HOSTS
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_buffering off;             # pass SSE events on as they arrive
        proxy_read_timeout 300s;         # longest silence allowed between two reads
        client_max_body_size 4m;
    }
}
```

The run used port 58080 on loopback and a test name, `mcp.example.test`, that curl resolves with `--resolve` (`--network host` works on Linux):

```bash
docker run -d --name mcp-proxy --network host -v "$PWD/mcp.conf:/etc/nginx/conf.d/default.conf:ro" nginx:1.30.9-alpine
ALLOWED_HOSTS=mcp.example.test node src/http.ts
```

Through the proxy, `server/discover` returns the same JSON as request 1 above, with `200`. A request for any other host name gets `404` from nginx, and a foreign `Origin` still gets `403` from the server, since nginx passes the header on. Two things in the configuration matter for MCP:

- **The Host name.** nginx's default is `proxy_set_header Host $proxy_host`, the upstream address (`127.0.0.1:3000`), which would pass the localhost check whatever name the client used. Passing `$host` instead lets the server check the public name. Started without `ALLOWED_HOSTS`, the server refused it: `{"jsonrpc":"2.0","error":{"code":-32000,"message":"Invalid Host: mcp.example.test"},"id":null}` with `403`. With `ALLOWED_HOSTS=mcp.example.test`, direct requests to `127.0.0.1:3000` get `403` instead, because the list replaces the localhost names.
- **Streams.** The spec says "When initiating an SSE stream, servers **SHOULD** include the `X-Accel-Buffering: no` header", so that proxies such as nginx pass events on at once. SDK 2.4.0 sends it on its SSE responses (it is on the direct `initialize` answer). The nginx docs say buffering "can also be enabled or disabled by passing “yes” or “no” in the “X-Accel-Buffering” response header field"; `proxy_buffering off` turns it off for every response, whatever the server sends. `proxy_read_timeout` (60 seconds by default) is set "only between two successive read operations, not for the transmission of the whole response", so set it above your slowest tool call, and above the gap between events on long-lived `subscriptions/listen` streams.

Remove the container with `docker rm -f mcp-proxy` when you are done.

## The same in Python

The Python SDK's `MCPServer.run` serves Streamable HTTP through uvicorn, which the `mcp` package already depends on. `serve_http.py` sits next to part 1's `server.py`:

```python
"""serve_http.py: part 3. The library server over Streamable HTTP."""

import os

from mcp.server.transport_security import TransportSecuritySettings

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
    create_server(Catalog()).run(
        "streamable-http", host=host, port=port, stateless_http=True, transport_security=security
    )
```

`test_http.py` starts it in its own process on a free port and talks to it over TCP:

```python
"""test_http.py: serve_http.py in its own process, on a real socket and a free port."""

import os
import socket
import subprocess
import sys
import time
import unittest
import urllib.error
import urllib.request

from mcp import Client


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class HttpServerTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        port = free_port()
        self.url = f"http://127.0.0.1:{port}/mcp"
        env = {**os.environ, "PORT": str(port)}
        self.proc = subprocess.Popen(
            [sys.executable, "serve_http.py"], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL
        )
        for _ in range(100):  # wait until the port accepts connections
            try:
                socket.create_connection(("127.0.0.1", port), timeout=0.1).close()
                break
            except OSError:
                time.sleep(0.05)

    def tearDown(self) -> None:
        self.proc.terminate()
        self.proc.wait()

    def status(self, headers: dict[str, str]) -> int:
        req = urllib.request.Request(self.url, data=b"{}", headers={"content-type": "application/json", **headers})
        try:
            with urllib.request.urlopen(req) as res:
                return res.status
        except urllib.error.HTTPError as err:
            return err.code

    async def test_one_endpoint_serves_both_eras(self) -> None:
        async with Client(self.url) as modern, Client(self.url, mode="legacy") as legacy:
            self.assertEqual(modern.protocol_version, "2026-07-28")
            self.assertEqual(legacy.protocol_version, "2025-11-25")
            await modern.call_tool("borrow_book", {"book_id": "bk-002", "member": "li"})
            result = await legacy.call_tool("search_books", {"query": "salt"})
            self.assertFalse(result.structured_content["books"][0]["available"])

    def test_foreign_origin_and_host_are_refused(self) -> None:
        self.assertEqual(self.status({"origin": "https://evil.example"}), 403)
        self.assertEqual(self.status({"host": "evil.example"}), 421)


if __name__ == "__main__":
    unittest.main()
```

```bash
.venv/bin/python -m unittest test_http -v
```

```text
test_foreign_origin_and_host_are_refused (test_http.HttpServerTest.test_foreign_origin_and_host_are_refused) ... ok
test_one_endpoint_serves_both_eras (test_http.HttpServerTest.test_one_endpoint_serves_both_eras) ... ok

----------------------------------------------------------------------
Ran 2 tests in 0.907s

OK
```

With `URL` changed to port 8000, requests 1 to 6 of the curl session get the same status codes and error codes as from the TypeScript server (200, 200, 400 with `-32020`, 400 with `-32022`, 200 as one SSE event, 403); the messages differ. Request 7 opens a stream and waits (see below); stop it with Ctrl-C. Other differences in `mcp` 2.3.0, observed or from the SDK's Deploy & scale guide:

- **A wrong Host is `421 Misdirected Request`**, as plain text (`Invalid Host header`), not `403`. A wrong Origin is `403`.
- **The localhost defaults apply only to a localhost `host`.** The guide warns that a non-localhost `host=` "does **not** allowlist that hostname. It only stops the localhost default from arming the protection, which leaves every Host and Origin accepted." That is why `serve_http.py` refuses to start off loopback without `ALLOWED_HOSTS`.
- **Allow-list entries are exact strings**, with `:*` for any port: the guide says `"mcp.example.com"` matches a bare `Host` header and `"mcp.example.com:*"` any port. Origins are full origins such as `https://app.example.com`, where the TypeScript checks take host names.
- **`stateless_http=True` only affects 2025-era clients.** The guide says it "is a legacy-only knob because a modern request is routed and answered before that flag is ever read." Without it, 2025 clients get an `Mcp-Session-Id`.
- **`GET /mcp` opens a stream.** With `stateless_http=True`, a 2025-style `GET` got `200` and an open SSE stream, where the TypeScript server answers `405`.
- **`initialize` accepts 2024-11-05 to 2025-11-25.** Asked for 2024-10-07, it offered 2025-11-25.

Behind a TLS-terminating proxy, the guide adds one more step for uvicorn: trust the proxy's `X-Forwarded-*` headers, or redirects it issues point at `http://`. With `run()`, uvicorn (0.57.0 here) already trusts a proxy on 127.0.0.1 or ::1; for a proxy elsewhere, set `FORWARDED_ALLOW_IPS`, or serve `streamable_http_app()` with `uvicorn --proxy-headers --forwarded-allow-ips=...`.

## Use it from L2M

L2M is a self-hosted workflow builder and agent runtime that acts as an MCP client. As an admin, open **MCP → Servers** and choose **+ Register server**, with **Server type: Remote server (HTTP)** (the `http_mcp` adapter) and the **Endpoint URL** `http://127.0.0.1:3000/mcp`; optionally, under **Protocol version**, set **MCP protocol** to **Auto (try 2026-07-28 first)**. Its connection is:

```json
{ "endpoint": "http://127.0.0.1:3000/mcp", "transport": "http_streamable", "authType": "none", "protocolMode": "auto" }
```

Against `node src/http.ts`, L2M's adapter listed the three tools and called `search_books` with and without `protocolMode`. Without it, the adapter opens with `initialize`, the deployment's default; with `"auto"` it settled on 2026-07-28. L2M sends no `Origin` header, so the Origin check passes. If the L2M API runs in a container, `127.0.0.1` is the container itself: put the server behind a name the API can reach and list that name in `ALLOWED_HOSTS`. [MCP 2026-07-28 support](/product/mcp-2026-07-28) and the [MCP server registry](/product/mcp-server-registry) cover the rest.

## What comes next

[Part 4](/learn/mcp-servers/add-oauth-to-mcp-server) puts OAuth in front of the server, so it can leave loopback with authentication.

## Further reading

- [Streamable HTTP, 2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http) (MCP specification): security rules, request headers, header validation, backward compatibility
- [Transports, 2025-11-25](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports) (MCP specification): sessions, the GET stream and resumability in the earlier revision
- [Discovery](https://modelcontextprotocol.io/specification/2026-07-28/server/discover) (MCP specification): `server/discover`
- TypeScript SDK guides [Serve over HTTP](https://github.com/modelcontextprotocol/typescript-sdk/blob/v2.4.0/docs/serving/http.md), [Support legacy clients](https://github.com/modelcontextprotocol/typescript-sdk/blob/v2.4.0/docs/serving/legacy-clients.md) and [Protocol versions](https://github.com/modelcontextprotocol/typescript-sdk/blob/v2.4.0/docs/protocol-versions.md) (GitHub, modelcontextprotocol)
- Python SDK guides [Deploy & scale](https://github.com/modelcontextprotocol/python-sdk/blob/v2.3.0/docs/run/deploy.md) and [Serving legacy clients](https://github.com/modelcontextprotocol/python-sdk/blob/v2.3.0/docs/run/legacy-clients.md) (GitHub, modelcontextprotocol)
- [ngx_http_proxy_module](https://nginx.org/en/docs/http/ngx_http_proxy_module.html) (nginx documentation): `proxy_buffering`, `proxy_read_timeout`, `proxy_set_header`
- Related guides: [MCP transports](/learn/mcp/transports), [Move an MCP server from SSE to Streamable HTTP](/learn/mcp/migrate-mcp-sse-to-streamable-http), [Test an MCP server with the Inspector](/learn/mcp-servers/test-mcp-server-with-inspector), [Unsupported protocol version](/learn/troubleshooting/mcp-unsupported-protocol-version)
