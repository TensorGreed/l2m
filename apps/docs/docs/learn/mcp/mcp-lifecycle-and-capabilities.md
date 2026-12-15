---
title: "MCP lifecycle: from initialize to server/discover"
sidebarTitle: "Lifecycle and capabilities"
description: "How MCP clients and servers agree a version and capabilities: the 2025-11-25 initialize handshake, and per-request _meta and server/discover in 2026-07-28."
level: intermediate
about: capability-negotiation
related: [capability-negotiation, model-context-protocol, mcp-client, mcp-server, mcp-session, json-rpc, stdio-transport]
---

# MCP lifecycle: from initialize to server/discover

Up to the 2025-11-25 revision, an MCP connection opens with a handshake: the client sends `initialize` with its protocol version and capabilities, the server answers with the version it will use and its own capabilities, and the client confirms with `notifications/initialized`. The current revision, 2026-07-28, removes that handshake. Every request now carries its protocol version and the client's capabilities in `_meta`, servers must answer `server/discover` with their versions and capabilities, and a server that does not speak the requested version answers with error `-32022` and a list of the versions it does.

## The two eras at a glance

The spec's versioning page calls 2025-11-25 and earlier **legacy** ("establish a session with an `initialize` handshake") and 2026-07-28 and later **modern** ("convey version, identity, and capabilities as per-request metadata"). An implementation that supports both is **dual-era**.

| | 2025-11-25 (legacy) | 2026-07-28 (modern) |
|---|---|---|
| How the version is chosen | Once, in `initialize`; the server answers with the same or another version | On every request, in `_meta`; no handshake |
| Client capabilities | Sent once, in `initialize` | Sent on every request, in `_meta` |
| Server capabilities | In the `initialize` result | In the `server/discover` result |
| Version mismatch | Server offers another version; client SHOULD disconnect if it cannot use it | `UnsupportedProtocolVersionError`, code `-32022`, with a `supported` list |
| State between requests | A session for the life of the connection | None at protocol level; the Overview: "a server must not treat connection or process identity as a proxy for conversation or session continuity" |

## 2025-11-25: the initialize handshake

The 2025-11-25 Lifecycle page splits a connection into three phases: initialization, operation and shutdown. "The initialization phase **MUST** be the first interaction between client and server."

**1. `initialize` (client to server).** The request carries the protocol version the client supports (it SHOULD be the latest it supports), the client's capabilities and `clientInfo`.

**2. The result (server to client).** The server answers with a `protocolVersion`, its own `capabilities`, `serverInfo` and optional `instructions`. Version negotiation follows three rules: if the server supports the requested version it MUST answer with the same one; otherwise it MUST answer with another version it supports (SHOULD be its latest); and if the client cannot use that version, it SHOULD disconnect.

**3. `notifications/initialized` (client to server).** A notification, so it has no id and gets no reply. The client SHOULD NOT send requests other than pings before the server has answered `initialize`, and the server SHOULD NOT send requests other than pings and logging before it receives `notifications/initialized`.

Over HTTP, the client MUST then send an `MCP-Protocol-Version` header with the agreed version on every later request. The spec's example of a failed initialization is a JSON-RPC error with code `-32602`, message `"Unsupported protocol version"` and `supported` and `requested` in `data`.

## What the capabilities gate

<Term id="capability-negotiation">Capability negotiation</Term> tells each side which optional features the other has. In the 2025-11-25 operation phase, both parties MUST "only use capabilities that were successfully negotiated". In 2025-11-25 the capability objects are:

| Side | Capability | What it allows |
|---|---|---|
| Client | `roots` (with `listChanged`) | The server may ask for the client's <Term id="mcp-roots">roots</Term> |
| Client | `sampling` (with `context`, `tools`) | The server may ask the client's model for a completion (<Term id="sampling">sampling</Term>) |
| Client | `elicitation` (with `form`, `url`) | The server may ask the user a question (<Term id="elicitation">elicitation</Term>) |
| Client | `tasks` | Task-augmented requests from the server |
| Both | `experimental` | Non-standard features |
| Server | `tools` (with `listChanged`) | The client may call `tools/list` and `tools/call` |
| Server | `resources` (with `subscribe`, `listChanged`) | The client may list and read resources, and subscribe if `subscribe` is set |
| Server | `prompts` (with `listChanged`) | The client may list and get prompts |
| Server | `logging` | The server sends log messages |
| Server | `completions` | Argument autocompletion |
| Server | `tasks` | Task-augmented requests from the client |

`listChanged` promises a notification when that list changes; `subscribe` allows resource subscriptions. A server that declares only `{"tools": {}}` offers nothing else, so sending it `prompts/list` is outside what was agreed.

The 2026-07-28 schema keeps most of these objects, with changes: client `roots` and `sampling` and server `logging` are deprecated; `roots` loses `listChanged`; `tasks` moves out of the core into an extension, `io.modelcontextprotocol/tasks`; and both sides gain an `extensions` map for optional extensions such as that one.

## 2026-07-28: no handshake

The 2026-07-28 versioning page opens with: "There is no negotiation handshake. Every request carries its protocol version, and the server accepts or rejects each request independently." The revision also removes protocol-level sessions.

Each request carries these reserved `_meta` keys:

| Key | Required | Holds |
|---|---|---|
| `io.modelcontextprotocol/protocolVersion` | Yes | The version for this request, such as `"2026-07-28"` |
| `io.modelcontextprotocol/clientCapabilities` | Yes | The client capabilities relevant to this request |
| `io.modelcontextprotocol/clientInfo` | No (SHOULD) | Client name and version |
| `io.modelcontextprotocol/logLevel` | No | Minimum log level for this request |

Three rules follow from that table:

- **A missing required key is a malformed request.** The server MUST reject it with `-32602` (Invalid params), and over HTTP with `400 Bad Request`.
- **A server MUST NOT rely on capabilities the client has not declared.** If a request needs one the client left out, the server MUST return `MissingRequiredClientCapabilityError`, code `-32021`, whose `data.requiredCapabilities` lists what was missing. Capabilities are declared per request, so a client can declare elicitation on one call and not on the next.
- **An unsupported version is answered, not guessed.** If the server does not implement the requested version, it MUST respond with `UnsupportedProtocolVersionError`, code `-32022`, listing its versions in `data.supported`. The client SHOULD pick a version from that list and retry, or tell the user if there is none.

### server/discover

Servers MUST implement `server/discover`. The request has no parameters besides `_meta`. The result lists `supportedVersions`, the server's `capabilities`, its `serverInfo` in `_meta` (SHOULD), optional `instructions`, and the cache hints `ttlMs` and `cacheScope`, which 2026-07-28 requires on this result, the list results and `resources/read`.

Clients MAY call it first but need not; they can send any request and handle `-32022`. It shows a server's capabilities in one round trip, and serves as the stdio probe.

## When the eras meet

A server MAY support both eras. A dual-era server picks the era from how the client opens: a request with modern `_meta` is served statelessly, and an `initialize` request selects legacy semantics for that stdio process or HTTP session.

A dual-era client finds the server's era per transport:

- **stdio.** Send `server/discover` with the preferred modern version first. A `DiscoverResult`, or a recognised modern error such as `-32022`, means modern: do not fall back. Any other error, or no answer within a reasonable timeout, means legacy: fall back to `initialize`. The fallback MUST NOT be keyed to one specific error code.
- **Streamable HTTP.** Send a modern request. On `400 Bad Request`, read the body: a recognised modern error means modern; an empty or unrecognised body means fall back to `initialize`.

Clients SHOULD cache the verdict for the life of the server process (stdio) or origin (HTTP). A legacy-only client cannot reach a modern-only server at all; the spec says "Legacy clients have no fall-forward mechanism", so a modern-only server SHOULD name its supported versions in any error it returns to `initialize`.

## Shutdown

Neither era defines a shutdown message. One side, usually the client, closes the transport.

- **stdio.** The client SHOULD close the server's input stream, wait for it to exit, and then terminate it if it does not exit in a reasonable time. On POSIX that escalates from `SIGTERM` to `SIGKILL`. The 2026-07-28 stdio page adds that servers SHOULD exit promptly when stdin is closed, since that is "the primary graceful-shutdown signal and the only portable one". The server MAY end things itself by closing its output and exiting.
- **HTTP in 2025-11-25.** Shutdown is closing the HTTP connections. If the server issued an <Term id="mcp-session">MCP session</Term> id, a client that no longer needs the session SHOULD send `DELETE` with that id; the server MAY refuse with `405`.
- **HTTP in 2026-07-28.** There is no session to end. A server that supports only 2026-07-28 SHOULD answer a `GET` or `DELETE` from an older client with `405 Method Not Allowed` and ignore an `Mcp-Session-Id` header.

## See both eras in code

This offline sample links one server to two clients in memory and prints every message, using the official TypeScript SDK v2. `serveStdio` normally reads stdin; its `transport` option points it at an in-memory pipe, and it picks the era from the first message, so one server answers both clients.

```bash
npm init -y && npm pkg set type=module
npm install @modelcontextprotocol/server@2.4.0 @modelcontextprotocol/client@2.4.0 zod@4.6.7
```

Save as `lifecycle.mjs` and run `node lifecycle.mjs` (Node 20 or later):

```js
// lifecycle.mjs: one dual-era server, linked in memory to clients of each era.
// Prints every JSON-RPC message: → client to server, ← server to client.
import { McpServer, InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { Client } from '@modelcontextprotocol/client';
import * as z from 'zod/v4';

function createServer() {
  const server = new McpServer({ name: 'echo', version: '1.0.0' });
  server.registerTool('echo', { inputSchema: z.object({ text: z.string() }) }, async ({ text }) => ({
    content: [{ type: 'text', text }]
  }));
  return server;
}

function link() {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  for (const [arrow, transport] of [['→', clientSide], ['←', serverSide]]) {
    const send = transport.send.bind(transport);
    transport.send = (msg, opts) => (console.log(arrow, JSON.stringify(msg)), send(msg, opts));
  }
  // serveStdio picks the era from the first message; here it reads an in-memory pipe.
  const server = serveStdio(createServer, { transport: serverSide });
  return { clientSide, server };
}

async function session(title, mode) {
  console.log(`\n# ${title}`);
  const { clientSide, server } = link();
  const client = new Client(
    { name: 'demo', version: '1.0.0' },
    { capabilities: { elicitation: { form: {} } }, versionNegotiation: { mode }, enforceStrictCapabilities: true }
  );
  await client.connect(clientSide);
  await client.callTool({ name: 'echo', arguments: { text: 'hi' } });
  console.log('version:', client.getNegotiatedProtocolVersion());
  console.log('server capabilities:', JSON.stringify(client.getServerCapabilities()));
  await client.listPrompts().catch((error) => console.log('listPrompts:', error.message));
  await client.close(); // shutdown: close the transport, no message
  await server.close();
}

await session('2025-11-25: initialize, then operation', 'legacy');
await session('2026-07-28: server/discover, then _meta on every request', 'auto');

console.log('\n# 2026-07-28: a version the server does not speak');
const { clientSide, server } = link();
const answered = new Promise((resolve) => (clientSide.onmessage = resolve));
await clientSide.start();
await clientSide.send({
  jsonrpc: '2.0', id: 1, method: 'tools/list',
  params: { _meta: { 'io.modelcontextprotocol/protocolVersion': '1900-01-01', 'io.modelcontextprotocol/clientCapabilities': {} } }
});
await answered;
await server.close();
```

The output:

```text

# 2025-11-25: initialize, then operation
→ {"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{"elicitation":{"form":{}}},"clientInfo":{"name":"demo","version":"1.0.0"}},"jsonrpc":"2.0","id":0}
← {"result":{"protocolVersion":"2025-11-25","capabilities":{"tools":{"listChanged":true}},"serverInfo":{"name":"echo","version":"1.0.0"}},"jsonrpc":"2.0","id":0}
→ {"jsonrpc":"2.0","method":"notifications/initialized"}
→ {"method":"tools/call","params":{"name":"echo","arguments":{"text":"hi"}},"jsonrpc":"2.0","id":1}
← {"result":{"content":[{"type":"text","text":"hi"}]},"jsonrpc":"2.0","id":1}
version: 2025-11-25
server capabilities: {"tools":{"listChanged":true}}
listPrompts: Server does not support prompts (required for prompts/list)

# 2026-07-28: server/discover, then _meta on every request
→ {"jsonrpc":"2.0","id":"server-discover-probe-1","method":"server/discover","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientInfo":{"name":"demo","version":"1.0.0"},"io.modelcontextprotocol/clientCapabilities":{"elicitation":{"form":{}}}}}}
← {"result":{"supportedVersions":["2026-07-28"],"capabilities":{"tools":{"listChanged":true}},"resultType":"complete","ttlMs":0,"cacheScope":"private","_meta":{"io.modelcontextprotocol/serverInfo":{"name":"echo","version":"1.0.0"}}},"jsonrpc":"2.0","id":"server-discover-probe-1"}
→ {"method":"tools/call","params":{"name":"echo","arguments":{"text":"hi"},"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientInfo":{"name":"demo","version":"1.0.0"},"io.modelcontextprotocol/clientCapabilities":{"elicitation":{"form":{}}}}},"jsonrpc":"2.0","id":0}
← {"result":{"content":[{"type":"text","text":"hi"}],"resultType":"complete","_meta":{"io.modelcontextprotocol/serverInfo":{"name":"echo","version":"1.0.0"}}},"jsonrpc":"2.0","id":0}
version: 2026-07-28
server capabilities: {"tools":{"listChanged":true}}
listPrompts: Server does not support prompts (required for prompts/list)

# 2026-07-28: a version the server does not speak
→ {"jsonrpc":"2.0","id":1,"method":"tools/list","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"1900-01-01","io.modelcontextprotocol/clientCapabilities":{}}}}
← {"jsonrpc":"2.0","id":1,"error":{"code":-32022,"message":"Unsupported protocol version: 1900-01-01","data":{"supported":["2026-07-28"],"requested":"1900-01-01"}}}
```

What to read in it:

- **The first client** uses `versionNegotiation` mode `legacy`, the SDK default: three-message handshake, then a `tools/call` with no version and no capabilities. Its `elicitation` capability travelled once, in `initialize`.
- **The second client** opts into mode `auto`. It probes with `server/discover`, gets a modern answer and never sends `initialize`. Every later request repeats version, client info and capabilities in `_meta`.
- **The server declared only `tools`**, so with `enforceStrictCapabilities` on, the client refuses `listPrompts()` locally and sends nothing. With the option off, the default in this SDK version, it returns an empty list, also without sending.
- **The last request** names a version the server does not speak, and gets `-32022` with the list to retry from.

## In L2M

L2M is an MCP client toward the servers its agents use. By default (`MCP_CLIENT_PROTOCOL_DEFAULT=legacy`) it opens each server with `initialize`, asking for protocol version `2025-06-18`. Its client capabilities are `elicitation`, plus `sampling` only when the call can answer sampling requests. If a server rejects that `initialize` because it speaks only 2026-07-28, L2M switches to 2026-07-28 for it. A server's `protocolMode` of `auto` probes with `server/discover` first and falls back to `initialize`; `modern` requires 2026-07-28. Before listing a server's resources or prompts, L2M checks that the server declared that capability, and shows an empty list if it did not. [MCP 2026-07-28 support](/product/mcp-2026-07-28) has the settings.

## Further reading

- [Lifecycle, 2025-11-25](https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle) (MCP specification)
- [Versioning and Compatibility, 2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning) (MCP specification): `-32022` and the compatibility matrix
- [Overview, 2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28/basic) (MCP specification): `_meta` keys and error codes
- [Discovery](https://modelcontextprotocol.io/specification/2026-07-28/server/discover) (MCP specification): `server/discover`
- [stdio, 2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/stdio) (MCP specification): shutdown and the era probe
- [Key changes in 2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28/changelog) (MCP specification)
- [TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk) (GitHub, modelcontextprotocol)
- Related guides: [MCP hosts, clients and servers](/learn/mcp/hosts-clients-servers), [MCP transports](/learn/mcp/transports), [MCP interview questions](/learn/mcp/mcp-interview-questions), [MCP unsupported protocol version](/learn/troubleshooting/mcp-unsupported-protocol-version)
