---
title: "MCP structuredContent and outputSchema explained"
sidebarTitle: "MCP structured tool output"
description: "MCP structured tool output in depth: outputSchema and structuredContent per revision, the MUST and SHOULD rules, errors, and SDK 2.4.0 code that validates."
level: advanced
about: structured-tool-output
related: [structured-tool-output, mcp-tool, mcp-client, mcp-server, breaking-change, tool-calling]
---

# MCP structuredContent and outputSchema explained

An <Term id="mcp-tool">MCP tool</Term> can return its result as data, not only as text. The result carries a JSON value in `structuredContent`, and the tool can declare the shape of that value in advance with an `outputSchema` in `tools/list`. When a tool declares one, servers "**MUST** provide structured results that conform to this schema" and clients "**SHOULD** validate structured results against this schema". Structured output arrived in the 2025-06-18 revision; the current revision, 2026-07-28, lets the schema use any JSON Schema 2020-12 keyword and lets `structuredContent` be any JSON value, arrays included.

The [glossary entry](/glossary/structured-tool-output) gives the short version, and [tools, resources and prompts](/learn/mcp/tools-resources-prompts#structured-output-and-output-schemas) shows where it sits among the other primitives. This guide covers the rules per revision, errors, what the official TypeScript SDK checks on each side, and runnable code.

## What changed, revision by revision

| | 2025-06-18 | 2025-11-25 | 2026-07-28 |
|---|---|---|---|
| `structuredContent` type | A JSON object | A JSON object | Any JSON value: object, array, string, number, boolean or null |
| `outputSchema` type | `type: "object"` with `properties` and `required` | The same, plus an optional `$schema`; the schema comment says "Currently restricted to type: "object" at the root level." | Any JSON Schema 2020-12; `$schema` optional |
| Default schema dialect | Not stated | JSON Schema 2020-12 (Minor change 10, SEP-1613) | JSON Schema 2020-12 |
| `$ref` and composition rules | None | None | No automatic fetch of network `$ref`s; bounds on composition keywords |
| Result wrapper | `content`, `structuredContent`, `isError` | Same | Same, plus the required `resultType: "complete"` |

The 2025-06-18 changelog lists it as Major change 2: "Add support for structured tool output". The 2026-07-28 changelog lists the widening as Minor change 10: "Loosen `inputSchema` and `outputSchema` to allow any JSON Schema 2020-12 keywords, and `structuredContent` to allow any JSON value" (SEP-2106). The two rules above, the text-copy recommendation and the note on model structured outputs read the same in all three revisions.

## The rules in full

**Conform and validate.** The pair of rules applies only "If an output schema is provided". A tool without one may still return `structuredContent`; a client then has nothing to check it against.

**Keep a text copy.** "For backwards compatibility, a tool that returns structured content SHOULD also return the serialized JSON in a TextContent block." A client that ignores `structuredContent`, or a model that only reads text, still sees the data. This is a SHOULD in the specification. SEP-2106, which widened the types, goes further in its Backward Compatibility section: "servers using array or primitive `structuredContent` MUST also emit a `TextContent` block containing the serialized JSON", because older clients "may reject `structuredContent` that is not a JSON object". The 2026-07-28 Tools page's own array example puts a sentence in its text block instead ("Found 2 users: ..."), so do not assume the text is always the JSON.

**It is not a model feature.** The Tools page has a note: `structuredContent` "is server-produced result data and is unrelated to LLM "structured outputs" (schema-constrained model generation)". An output schema is a promise a server makes about its own result. It does not constrain what any model writes. For that feature, see [JSON mode vs structured outputs](/learn/effective-ai/json-mode-vs-structured-outputs).

**Validate before the model reads it.** Separately, the security considerations say clients SHOULD "Validate tool results before passing to LLM", in all three revisions.

**Schema hygiene in 2026-07-28.** Output schemas follow the JSON Schema usage section of the basic protocol page. A schema without `$schema` is 2020-12, and implementations "**MUST NOT** automatically dereference `$ref` values that resolve to a network URI". Schemas that fail because of an unresolved external `$ref` "**SHOULD** be rejected rather than silently treated as permissive". Composition keywords "can be expensive to validate", so implementations SHOULD apply bounds such as "a maximum schema depth, a cap on the total number of subschemas, or a per-validation time budget".

## Errors and structured content

A tool reports a failure the model can fix as a normal result with `isError: true`, and a failure of the request itself as a JSON-RPC error ([two kinds of errors](/learn/mcp/tools-resources-prompts#two-kinds-of-errors)). The specification does not say whether an error result must match the output schema. Its error example carries only text. The TypeScript SDK skips the output check for results with `isError: true`, on both the server and the client side (SDK source; the run below shows the client side). L2M does the same (see [In L2M](#in-l2m)).

That leaves a practical rule for server authors: return errors as `isError: true` with a text message, and keep `structuredContent` for the success shape.

## Arrays on a 2025-era connection

A 2026-07-28 tool can declare an array schema and return an array. A 2025-11-25 client cannot receive that: its `structuredContent` must be an object. The specification leaves the bridge to implementations. The TypeScript SDK 2.4.0 handles it in its wire codec. For a 2025-era connection it advertises a non-object schema as `{type:'object', properties:{result:<schema>}, required:['result']}` and wraps the value as `{ "result": [...] }`. On every connection, if a non-object `structuredContent` has no text block, it appends one with `JSON.stringify(value)`. The run below shows both.

## Structured output in code

The file below uses the official TypeScript SDK, `@modelcontextprotocol/server` and `@modelcontextprotocol/client` 2.4.0 with zod 4.6.7, the versions the [TypeScript server tutorial](/learn/mcp-servers/build-mcp-server-typescript) pins. Version 2.6.0 of both packages was published on 17 December 2026; this page stays on 2.4.0. Requests go through `handler.fetch` in the same process, so nothing listens on a port.

It has two servers:

- `weather`, built with `McpServer`, with three tools: an object result, an array result, and one with a bug that returns a string where its schema says number.
- `weather-legacy`, built with the low-level `Server`, which does not check its own outputs. Its schema promises `tempC`, but its handler returns `tempF`, as a server whose code drifted from its schema might.

Install and run it:

```bash
npm install @modelcontextprotocol/server@2.4.0 @modelcontextprotocol/client@2.4.0 zod@4.6.7
node structured.mjs
```

```js
// structured.mjs: outputSchema and structuredContent with the official TypeScript SDK 2.4.0.
// Servers and client run in one process; requests go through handler.fetch, never the network.
import { McpServer, Server, createMcpHandler } from '@modelcontextprotocol/server';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import * as z from 'zod/v4';

// ---------- a server built with McpServer ----------
function weatherServer() {
  const server = new McpServer({ name: 'weather', version: '1.0.0' });
  server.registerTool('get_forecast', {
    description: 'Current weather for a city',
    inputSchema: z.object({ city: z.string() }),
    outputSchema: z.object({ city: z.string(), tempC: z.number(), conditions: z.string() })
  }, async ({ city }) => {
    const data = { city, tempC: 21.5, conditions: 'Partly cloudy' };
    return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data };
  });
  server.registerTool('hourly_forecast', {
    description: 'Temperature for the next hours',
    inputSchema: z.object({ city: z.string() }),
    outputSchema: z.array(z.object({ hour: z.string(), tempC: z.number() })) // an array root
  }, async () => ({ content: [], structuredContent: [{ hour: '09:00', tempC: 18 }, { hour: '10:00', tempC: 19.5 }] }));
  server.registerTool('get_uv_index', {
    description: 'UV index for a city',
    inputSchema: z.object({ city: z.string() }),
    outputSchema: z.object({ city: z.string(), uv: z.number() })
  }, async ({ city }) => ({ content: [{ type: 'text', text: 'UV is high' }], structuredContent: { city, uv: 'high' } })); // a bug
  return server;
}

// ---------- a server whose output drifted from its schema ----------
// The low-level Server does not check outputs, so this one can break its own contract.
function driftedServer() {
  const server = new Server({ name: 'weather-legacy', version: '0.9.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler('tools/list', async () => ({ tools: [{
    name: 'get_forecast',
    inputSchema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
    outputSchema: { type: 'object', properties: { city: { type: 'string' }, tempC: { type: 'number' } },
                    required: ['city', 'tempC'] } }] }));
  server.setRequestHandler('tools/call', async () => {
    const data = { city: 'Oslo', tempF: 70.7 }; // renamed field: tempC is gone
    return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data };
  });
  return server;
}

// ---------- client ----------
async function connect(factory, era) {
  const handler = createMcpHandler(factory);
  const transport = new StreamableHTTPClientTransport(new URL('http://weather.test/mcp'), {
    fetch: (url, init) => handler.fetch(new Request(url, init)) // in process, no socket
  });
  // 'auto' lets the client pick 2026-07-28; the default opens with a 2025-11-25 initialize.
  const options = era === '2026-07-28' ? { versionNegotiation: { mode: 'auto' } } : undefined;
  const client = new Client({ name: 'demo', version: '1.0.0' }, options);
  await client.connect(transport);
  return { client, close: async () => { await client.close(); await handler.close(); } };
}

async function call(client, name) {
  try {
    const r = await client.callTool({ name, arguments: { city: 'Oslo' } });
    const flag = r.isError ? ' isError' : '';
    console.log(`  ${name}${flag}: structuredContent=${JSON.stringify(r.structuredContent)} text=${r.content[0]?.text}`);
  } catch (error) {
    console.log(`  ${name} threw ${error.code}: ${error.message}`);
  }
}

for (const era of ['2026-07-28', '2025-11-25']) {
  const { client, close } = await connect(weatherServer, era);
  console.log(`weather, ${client.getNegotiatedProtocolVersion()}`);
  const { tools } = await client.listTools();
  console.log(`  hourly_forecast outputSchema type: ${tools.find((t) => t.name === 'hourly_forecast').outputSchema.type}`);
  for (const name of ['get_forecast', 'hourly_forecast', 'get_uv_index']) await call(client, name);
  await close();
}

const { client, close } = await connect(driftedServer, '2026-07-28');
console.log('weather-legacy, before tools/list');
await call(client, 'get_forecast');   // the client has no schema yet, so nothing is checked
await client.listTools();
console.log('weather-legacy, after tools/list');
await call(client, 'get_forecast');   // now the client validates against the cached schema
await close();
```

It prints:

```text
weather, 2026-07-28
  hourly_forecast outputSchema type: array
  get_forecast: structuredContent={"city":"Oslo","tempC":21.5,"conditions":"Partly cloudy"} text={"city":"Oslo","tempC":21.5,"conditions":"Partly cloudy"}
  hourly_forecast: structuredContent=[{"hour":"09:00","tempC":18},{"hour":"10:00","tempC":19.5}] text=[{"hour":"09:00","tempC":18},{"hour":"10:00","tempC":19.5}]
  get_uv_index isError: structuredContent=undefined text=Output validation error: Invalid structured content for tool get_uv_index: uv: Invalid input: expected number, received string
weather, 2025-11-25
  hourly_forecast outputSchema type: object
  get_forecast: structuredContent={"city":"Oslo","tempC":21.5,"conditions":"Partly cloudy"} text={"city":"Oslo","tempC":21.5,"conditions":"Partly cloudy"}
  hourly_forecast: structuredContent={"result":[{"hour":"09:00","tempC":18},{"hour":"10:00","tempC":19.5}]} text=[{"hour":"09:00","tempC":18},{"hour":"10:00","tempC":19.5}]
  get_uv_index isError: structuredContent=undefined text=Output validation error: Invalid structured content for tool get_uv_index: uv: Invalid input: expected number, received string
weather-legacy, before tools/list
  get_forecast: structuredContent={"city":"Oslo","tempF":70.7} text={"city":"Oslo","tempF":70.7}
weather-legacy, after tools/list
  get_forecast threw -32602: Structured content does not match the tool's output schema: data must have required property 'tempC'
```

What to notice:

- **The server checks its own output.** `McpServer` validates each success result against the tool's schema. `get_uv_index` broke its schema, so the SDK replaced the result with a tool execution error, `isError: true`, and dropped the bad data. A model reading that error learns the tool failed, not that the UV index is "high".
- **Arrays work on 2026-07-28 and are wrapped on 2025-11-25.** The same `hourly_forecast` advertises an `array` schema to the 2026-07-28 client and an `object` schema to the 2025-11-25 client, and its result arrives as `{"result": [...]}` there. The handler returned no text, so the SDK added the JSON as text on both connections.
- **The client checks only what it knows.** The SDK's `callTool` validates against the schema from a cached `tools/list`. Before the first `tools/list`, the drifted server's `tempF` went through unchecked. After it, the same call threw a `ProtocolError` with code `-32602`. If your client must never pass unchecked data on, list tools first, or pass the tool definition to `callTool` as its `toolDefinition` option.
- **The text copy is not checked.** Validation covers `structuredContent` only. In the drifted case the text block carried the same wrong data.

The `McpServer` check comes from zod, the client check from the JSON Schema validator the client bundles (Ajv in Node.js), which is why the two messages read differently.

## Designing an output schema

An output schema is a contract with every client that reads the result, so treat it like a public API.

- **Declare only what you will always return.** Under the MUST, every success result has to match. Put fields that are sometimes missing outside `required`.
- **Compatibility runs the other way from inputs.** For a tool's input, adding a required argument breaks callers. For its output, removing a property or making a required one optional breaks consumers, while adding a property or making an optional one required does not. The glossary entry on [structured tool output](/glossary/structured-tool-output) has the reasoning; [testing MCP tools](/learn/testing/testing-mcp-tools) shows how to catch such changes before release.
- **Prefer objects if 2025-era clients matter.** An array root forces the `result` wrapper or a fallback on older clients. An object such as `{ "hours": [...] }` looks the same everywhere.
- **Keep schemas local.** Use `$defs` and same-document `$ref`s, not network URLs, which 2026-07-28 clients must not fetch on their own.
- **Keep the text copy.** It costs little and keeps clients that ignore `structuredContent` working.

## In L2M

When a tool declares an output schema, L2M checks `structuredContent` against it, on both the stdio and HTTP adapters. A result without `structuredContent`, or one that does not match, fails the call with a message that names the problem. Results flagged `isError` are not checked. The schema rules follow the protocol version the server negotiated. From 2025-11-25 on, a schema without `$schema` is read as JSON Schema 2020-12, and a schema L2M cannot use (a `$schema` naming a dialect other than 2020-12, 2019-09, draft-07 or draft-06, or a schema that cannot be compiled, such as one with a `$ref` that points outside it) fails the call with a message saying why. On earlier versions, L2M uses draft-07 rules, and a schema it cannot compile leaves the result unchecked, with a warning on the node's output. On 2026-07-28 connections `structuredContent` may be any JSON value; on earlier ones it must be an object. Later nodes read fields from the MCP Tool node's `structured` output, and agents get the object once when the text is just its serialization ([structured output](/product/mcp-server-registry#structured-output)).

## Further reading

- [MCP specification 2026-07-28: Tools](https://modelcontextprotocol.io/specification/2026-07-28/server/tools) and [JSON Schema usage](https://modelcontextprotocol.io/specification/2026-07-28/basic) (modelcontextprotocol.io)
- [MCP specification 2025-11-25: Tools](https://modelcontextprotocol.io/specification/2025-11-25/server/tools) and [2025-06-18: Tools](https://modelcontextprotocol.io/specification/2025-06-18/server/tools) (modelcontextprotocol.io)
- [MCP 2026-07-28 Key changes](https://modelcontextprotocol.io/specification/2026-07-28/changelog) and [2025-06-18 Key changes](https://modelcontextprotocol.io/specification/2025-06-18/changelog) (modelcontextprotocol.io)
- [SEP-2106: JSON Schema 2020-12 for tool schemas](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/seps/2106-json-schema-2020-12.md) (github.com)
- [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk) (github.com)
- Related guides: [Tools, resources and prompts](/learn/mcp/tools-resources-prompts), [Build an MCP server in TypeScript](/learn/mcp-servers/build-mcp-server-typescript), [Testing MCP tools](/learn/testing/testing-mcp-tools), [Tool annotations](/learn/mcp/tool-annotations)
