---
title: "Build an MCP server in TypeScript: tools and tests"
sidebarTitle: "Build an MCP server (TypeScript)"
description: "A three-tool MCP server in TypeScript with zod validation, structured output, tool errors and annotations, run over stdio and tested in process."
level: intermediate
about: mcp-server
related: [mcp-server, mcp-tool, structured-tool-output, tool-annotations, stdio-transport, json-rpc]
---

# Build an MCP server in TypeScript

Part 1 of the MCP server series (TypeScript). The [Python version](/learn/mcp-servers/build-mcp-server-python) builds the same server.

An <Term id="mcp-server">MCP server</Term> in TypeScript is an `McpServer` from the official SDK, one `registerTool` call per tool, and an entry point that serves it. This tutorial builds a small library server with three tools: a read-only search that returns structured data, and two write tools that can fail in ways the model can fix. Arguments are checked by zod schemas, each tool carries annotations, the server runs over <Term id="stdio-transport">stdio</Term>, and a test suite drives it through the SDK's own client in process, with no model and no port.

For the quick version, one tool in one file over stdio and Streamable HTTP, see [Build a minimal MCP server](/learn/mcp-servers/build-a-minimal-mcp-server).

## What you will build

A server called `library` over an in-memory catalogue of three books:

| Tool | What it does | Annotations | How it can fail |
|---|---|---|---|
| `search_books` | Finds books by title or author; returns ids and availability as structured content | read-only, closed world | Only on bad input |
| `borrow_book` | Lends a book to a member | write, not destructive, not idempotent | Unknown id; book already on loan |
| `return_book` | Marks a book as returned | write, not destructive, idempotent | Unknown id |

The versions used here:

| Package | Version | Role |
|---|---|---|
| `@modelcontextprotocol/server` | 2.4.0 | The server SDK |
| `zod` | 4.6.7 | Input and output schemas |
| `@modelcontextprotocol/client` | 2.4.0 | Tests and the smoke script only |
| `typescript`, `@types/node` | 5.9.3, 24.12.0 | Type checking only |
| Node.js | 24 (24.14.0 used) | Runs the `.ts` files directly |

The SDK README calls `@modelcontextprotocol/server` and `@modelcontextprotocol/client` "v2 of the SDK" and "the stable release line"; v1 is the single `@modelcontextprotocol/sdk` package. Version 2.5.0 was released on 8 December 2026; everything on this page was run with 2.4.0.

Node.js runs TypeScript files by stripping the types (on by default since 22.18.0 and 23.6.0), so there is no build step. In the Node.js docs' words, "no type checking is performed"; `tsc` does that.

## Set up the project

```bash
mkdir library-server && cd library-server
npm init -y && npm pkg set type=module
npm install @modelcontextprotocol/server@2.4.0 zod@4.6.7
npm install -D @modelcontextprotocol/client@2.4.0 typescript@5.9.3 @types/node@24.12.0
npm pkg set scripts.start="node src/stdio.ts" scripts.test="node --test" scripts.typecheck="tsc"
mkdir src test scripts
```

The layout keeps the business logic apart from the protocol:

```text
library-server/
├── package.json
├── tsconfig.json
├── src/
│   ├── catalog.ts     the data and its rules, no MCP code
│   ├── server.ts      createServer(): the three tools
│   └── stdio.ts       the entry point a host launches
├── test/
│   └── server.test.ts in-process tests with the SDK client
└── scripts/
    └── smoke.ts       start the server over stdio and call each tool
```

`tsconfig.json`, for type checking only:

```json
{
  "compilerOptions": {
    "target": "es2024",
    "module": "nodenext",
    "strict": true,
    "noEmit": true,
    "allowImportingTsExtensions": true,
    "erasableSyntaxOnly": true,
    "verbatimModuleSyntax": true,
    "skipLibCheck": true
  },
  "include": ["src", "test", "scripts"]
}
```

Node needs the file extension in every import (`./catalog.ts`); `allowImportingTsExtensions` lets `tsc` accept that. `erasableSyntaxOnly` makes `tsc` reject syntax that type stripping cannot run, such as `enum`.

## The catalogue: plain TypeScript

`src/catalog.ts` knows nothing about MCP. It holds the books, and it throws a `LoanError` for failures a caller can fix.

```ts
// catalog.ts: the library's data and rules. No MCP code here.
export interface Book {
  id: string;
  title: string;
  author: string;
  borrower?: string;
}

export interface BookSummary {
  id: string;
  title: string;
  author: string;
  available: boolean;
}

/** A failure the caller can fix: a wrong id, a book already on loan. */
export class LoanError extends Error {}

const SAMPLE_BOOKS: Book[] = [
  { id: 'bk-001', title: 'Rivers of Glass', author: 'Mara Quist' },
  { id: 'bk-002', title: 'The Salt Road', author: 'Mara Quist' },
  { id: 'bk-003', title: 'Small Engines', author: 'Tomas Reyes', borrower: 'ana' }
];

export class Catalog {
  #books: Map<string, Book>;

  constructor(books: Book[] = SAMPLE_BOOKS) {
    this.#books = new Map(books.map((book) => [book.id, { ...book }]));
  }

  search(query: string, limit: number): BookSummary[] {
    const needle = query.toLowerCase();
    return [...this.#books.values()]
      .filter((book) => `${book.title} ${book.author}`.toLowerCase().includes(needle))
      .slice(0, limit)
      .map(({ id, title, author, borrower }) => ({ id, title, author, available: !borrower }));
  }

  borrow(id: string, member: string): void {
    const book = this.#get(id);
    if (book.borrower) throw new LoanError(`${id} is already on loan. Search again for an available copy.`);
    book.borrower = member;
  }

  /** Returns false if the book was not on loan: returning twice changes nothing. */
  giveBack(id: string): boolean {
    const book = this.#get(id);
    const wasOnLoan = book.borrower !== undefined;
    delete book.borrower;
    return wasOnLoan;
  }

  #get(id: string): Book {
    const book = this.#books.get(id);
    if (!book) throw new LoanError(`No book with id ${id}. Use search_books to find ids.`);
    return book;
  }
}
```

Keeping this layer separate pays off twice: you can unit-test it without the SDK, and the MCP layer stays a thin mapping from tool calls to methods.

## The tools: src/server.ts

```ts
// server.ts: the MCP surface. Three tools over one Catalog.
import { McpServer } from '@modelcontextprotocol/server';
import type { CallToolResult } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { Catalog, LoanError } from './catalog.ts';

const BookId = z.string().regex(/^bk-\d{3}$/).describe('A book id from search_books, such as bk-001');

const Loan = z.object({ book_id: z.string(), borrower: z.string().nullable() });

// A tool execution error: a normal result the model reads and can act on.
function toolError(message: string): CallToolResult {
  return { content: [{ type: 'text', text: message }], isError: true };
}

function ok<T extends Record<string, unknown>>(data: T): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data };
}

export function createServer(catalog: Catalog): McpServer {
  const server = new McpServer({ name: 'library', version: '1.0.0' });

  server.registerTool(
    'search_books',
    {
      title: 'Search the catalogue',
      description: 'Find books whose title or author contains the query. Returns ids and availability.',
      inputSchema: z.object({
        query: z.string().min(1).max(100).describe('Words from the title or author'),
        limit: z.number().int().min(1).max(20).default(5)
      }),
      outputSchema: z.object({
        books: z.array(z.object({ id: z.string(), title: z.string(), author: z.string(), available: z.boolean() }))
      }),
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async ({ query, limit }) => ok({ books: catalog.search(query, limit) })
  );

  server.registerTool(
    'borrow_book',
    {
      title: 'Borrow a book',
      description: 'Lend one book to a member. Fails if the book is already on loan.',
      inputSchema: z.object({ book_id: BookId, member: z.string().min(1).max(50) }),
      outputSchema: Loan,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
    },
    async ({ book_id, member }) => {
      try {
        catalog.borrow(book_id, member);
      } catch (error) {
        if (error instanceof LoanError) return toolError(error.message);
        throw error;
      }
      return ok({ book_id, borrower: member });
    }
  );

  server.registerTool(
    'return_book',
    {
      title: 'Return a book',
      description: 'Mark a book as returned. Returning a book that is not on loan changes nothing.',
      inputSchema: z.object({ book_id: BookId }),
      outputSchema: Loan,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }
    },
    async ({ book_id }) => {
      try {
        catalog.giveBack(book_id);
      } catch (error) {
        if (error instanceof LoanError) return toolError(error.message);
        throw error;
      }
      return ok({ book_id, borrower: null });
    }
  );

  return server;
}
```

### Input validation with zod

`registerTool` takes a name, a config and a handler. The SDK's Tools guide says that from the zod `inputSchema` it "derives the JSON Schema the model sees, validates arguments before your handler runs, and infers the handler's argument types". So `book_id` reaches the handler already matching `^bk-\d{3}$`, `limit` is an integer from 1 to 20 that defaults to 5, and TypeScript knows both types. `.describe()` puts a description on the property: often the only hint a model gets about an argument.

In `tools/list`, `borrow_book`'s input schema comes out as JSON Schema 2020-12 (reformatted here):

```json
"inputSchema": {
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "properties": {
    "book_id": { "type": "string", "pattern": "^bk-\\d{3}$", "description": "A book id from search_books, such as bk-001" },
    "member": { "type": "string", "minLength": 1, "maxLength": 50 }
  },
  "required": ["book_id", "member"]
}
```

### Structured output

`search_books` declares an `outputSchema` and returns the same data twice: as `structuredContent` for code, and as JSON text in `content`. The spec's Tools page says a tool that returns structured content "SHOULD also return the serialized JSON in a TextContent block" for backwards compatibility, and that with an output schema, "Servers **MUST** provide structured results that conform to this schema". The SDK checks `structuredContent` against `outputSchema` before the result leaves the server, and skips that check on an `isError` result. The `ok()` helper keeps the two copies in step. More on the idea in [structured tool output](/glossary/structured-tool-output).

### Two kinds of error

The spec's Tools page separates two mechanisms:

- **Tool execution errors** "contain actionable feedback that language models can use to self-correct and retry with adjusted parameters". They are ordinary results with `isError: true`. The spec lists API failures, input validation errors and business logic errors here.
- **Protocol errors** "indicate issues with the request structure itself that models are less likely to be able to fix": an unknown tool, a malformed request, a server error. They are JSON-RPC error responses.

In this server:

| Case | What happens | Kind |
|---|---|---|
| `borrow_book` on a book already on loan | The handler returns `toolError(...)` | Tool execution error |
| `book_id: "3"` | The SDK rejects it before the handler runs | Tool execution error |
| A tool name that does not exist | The SDK answers `-32602`, "Tool renew_book not found" | Protocol error |
| Any other exception in a handler | The SDK catches it and returns `isError: true` with the exception's message | Tool execution error |

Put the fix in the message: "Search again for an available copy" tells the model what to do next. The last row is why the handlers rethrow anything that is not a `LoanError` rather than hiding it, and why exception messages should never carry secrets: the SDK's Errors guide says the exception's `message` "becomes the result's `content` text". Do not return an error as a normal result without `isError`; to the client it would look like success.

### Annotations

<Term id="tool-annotations">Annotations</Term> are hints for the client about what a tool does. Their spec defaults are cautious: `readOnlyHint` false, `destructiveHint` true, `idempotentHint` false, `openWorldHint` true. So a write tool without annotations is presumed destructive and talking to the outside world. Set them explicitly:

- `search_books`: `readOnlyHint: true`, `openWorldHint: false` (it only reads this catalogue).
- `borrow_book`: a write, but `destructiveHint: false` (it only adds a loan) and `idempotentHint: false` (a second call fails).
- `return_book`: `idempotentHint: true`, since returning twice leaves the same state.

The spec says clients "**MUST** consider tool annotations to be untrusted unless they come from trusted servers", so they are a promise for reviewers and well-behaved clients, not a control. See [MCP tool annotations](/learn/mcp/tool-annotations).

## The entry point: src/stdio.ts

```ts
// stdio.ts: the entry point a host launches. One Catalog for the process.
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { Catalog } from './catalog.ts';
import { createServer } from './server.ts';

const catalog = new Catalog();
serveStdio(() => createServer(catalog));
console.error('library MCP server on stdio'); // stderr: stdout carries JSON-RPC
```

`serveStdio` takes a factory, not a server. It builds an `McpServer` for the connection and picks the protocol era from the first message: a 2026-07-28 client gets `_meta` on every request, a 2025-11-25 client gets the `initialize` handshake ([MCP lifecycle](/learn/mcp/mcp-lifecycle-and-capabilities) shows both). The `Catalog` sits outside the factory so every server instance shares one state. Log with `console.error`: on stdio, stdout carries JSON-RPC and any stray `console.log` corrupts it.

## Run it over stdio

A stdio server is started by its client. `scripts/smoke.ts` does what a host does: spawns the server, connects, and calls each tool.

```ts
// smoke.ts: start the stdio server the way a host does, and call each tool once.
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const client = new Client({ name: 'smoke', version: '1.0.0' }, { versionNegotiation: { mode: 'auto' } });
await client.connect(new StdioClientTransport({ command: process.execPath, args: ['src/stdio.ts'] }));
console.log('protocol:', client.getNegotiatedProtocolVersion());

const { tools } = await client.listTools();
console.log('tools:', tools.map((tool) => tool.name).join(', '));

for (const [name, args] of [
  ['search_books', { query: 'salt' }],
  ['borrow_book', { book_id: 'bk-002', member: 'li' }],
  ['borrow_book', { book_id: 'bk-002', member: 'sam' }],
  ['return_book', { book_id: 'bk-002' }]
] as const) {
  const result = await client.callTool({ name, arguments: args });
  const text = result.content[0]?.type === 'text' ? result.content[0].text : '';
  console.log(`${name} ->`, result.isError ? `error: ${text}` : JSON.stringify(result.structuredContent));
}
await client.close();
```

```bash
node scripts/smoke.ts
```

```text
protocol: 2026-07-28
library MCP server on stdio
tools: search_books, borrow_book, return_book
search_books -> {"books":[{"id":"bk-002","title":"The Salt Road","author":"Mara Quist","available":true}]}
borrow_book -> {"book_id":"bk-002","borrower":"li"}
borrow_book -> error: bk-002 is already on loan. Search again for an available copy.
return_book -> {"book_id":"bk-002","borrower":null}
```

The client asked for 2026-07-28 with `versionNegotiation: { mode: 'auto' }`; the SDK client's default is still the 2025-11-25 handshake. The second line is the server's banner on stderr, which the SDK client passes through. The second `borrow_book` is the tool execution error from the table above.

## Test it in process

The SDK's testing guide drives a server through a real `Client` with no socket: `createMcpHandler` serves your factory, and its `fetch` is handed to the client transport. The guide notes that `InMemoryTransport.createLinkedPair()` "connects 2025-era instances only" when a server and client are connected directly, while `handler.fetch` covers 2026-07-28. No model is involved: the tests call tools the way a client would, which is all a server can see.

```ts
// server.test.ts: drive the real server through a real client, in process. No model, no port.
import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { Catalog } from '../src/catalog.ts';
import { createServer } from '../src/server.ts';

let client: Client;
let handler: ReturnType<typeof createMcpHandler>;

beforeEach(async () => {
  const catalog = new Catalog(); // fresh state for every test
  handler = createMcpHandler(() => createServer(catalog));
  const transport = new StreamableHTTPClientTransport(new URL('http://test.local/mcp'), {
    fetch: (url, init) => handler.fetch(new Request(url, init)) // never touches the network
  });
  client = new Client({ name: 'library-tests', version: '1.0.0' }, { versionNegotiation: { mode: 'auto' } });
  await client.connect(transport);
});

afterEach(async () => {
  await client.close();
  await handler.close();
});

test('speaks 2026-07-28 and lists three annotated tools', async () => {
  assert.equal(client.getNegotiatedProtocolVersion(), '2026-07-28');
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => [t.name, t.annotations?.readOnlyHint]), [
    ['search_books', true],
    ['borrow_book', false],
    ['return_book', false]
  ]);
});

test('search_books returns structured content', async () => {
  const result = await client.callTool({ name: 'search_books', arguments: { query: 'quist', limit: 1 } });
  assert.deepEqual(result.structuredContent, {
    books: [{ id: 'bk-001', title: 'Rivers of Glass', author: 'Mara Quist', available: true }]
  });
});

test('a book on loan is a tool execution error', async () => {
  const result = await client.callTool({ name: 'borrow_book', arguments: { book_id: 'bk-003', member: 'li' } });
  assert.equal(result.isError, true);
  assert.deepEqual(result.content, [
    { type: 'text', text: 'bk-003 is already on loan. Search again for an available copy.' }
  ]);
});

test('bad arguments never reach the handler', async () => {
  const result = await client.callTool({ name: 'borrow_book', arguments: { book_id: '3', member: 'li' } });
  assert.equal(result.isError, true);
  assert.match(JSON.stringify(result.content), /Input validation error/);
});

test('an unknown tool is a protocol error', async () => {
  await assert.rejects(client.callTool({ name: 'renew_book', arguments: {} }), { code: -32602 });
});
```

```bash
npm test
```

```text

> library-server@1.0.0 test
> node --test

✔ speaks 2026-07-28 and lists three annotated tools (52.135164ms)
✔ search_books returns structured content (5.977685ms)
✔ a book on loan is a tool execution error (3.680526ms)
✔ bad arguments never reach the handler (3.29567ms)
✔ an unknown tool is a protocol error (2.684176ms)
ℹ tests 5
ℹ suites 0
ℹ pass 5
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 266.89552
```

Your timings will differ. A fresh `Catalog` per test keeps the tests independent. `npm run typecheck` runs `tsc` over `src`, `test` and `scripts`, and prints nothing when the types are right.

These tests check the server's contract. To check what an agent does with it, record its calls and replay them; [testing agents that call MCP tools](/learn/testing/testing-mcp-tools) compares the options.

## Use it from L2M

L2M is a self-hosted workflow builder and agent runtime that acts as an MCP client. To give the server to an agent:

1. Open **MCP servers → + Register server**, choose **Local command (stdio)** (the `stdio_mcp` adapter) and give the command, with an absolute path. The API host's Node must run `.ts` files directly, as Node 24 does:

   ```json
   { "command": "node", "args": ["/opt/library-server/src/stdio.ts"], "timeoutMs": 30000 }
   ```

2. Attach an **MCP Tool** node with this server to an Agent node's `tool` port.

L2M keeps the annotations the server sends. Its [tool policy](/product/mcp-tool-policy#read-only-classification) counts `search_books` as read-only and the other two as write tools, unless an admin overrides that on the server's Tools table. The **Ask before write tools** setting trusts only an admin's mark, never the server's `readOnlyHint` ([approvals](/product/approvals#approval-before-write-tools)). If the connection or the server process breaks before an answer arrives, L2M sends a call again only for read-only or idempotent tools (the default; see the tool policy page), so `return_book` can be retried while `borrow_book` fails as `outcome_unknown` rather than risk lending a book twice.

## What comes next

[Part 2](/learn/mcp-servers/mcp-server-resources-and-prompts) adds resources and prompts, and [part 3](/learn/mcp-servers/remote-mcp-server-streamable-http) serves the server over Streamable HTTP. [Part 4](/learn/mcp-servers/add-oauth-to-mcp-server) puts OAuth in front of it.

## Further reading

- [TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk) README, and its guides [Tools](https://github.com/modelcontextprotocol/typescript-sdk/blob/v2.4.0/docs/servers/tools.md), [Errors](https://github.com/modelcontextprotocol/typescript-sdk/blob/v2.4.0/docs/servers/errors.md) and [Test a server](https://github.com/modelcontextprotocol/typescript-sdk/blob/v2.4.0/docs/testing.md) (GitHub, modelcontextprotocol)
- [Tools, 2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28/server/tools) (MCP specification): tool definitions, structured content, output schemas, error handling
- [Node.js: Running TypeScript natively](https://nodejs.org/api/typescript.html) (Node.js documentation)
- Related guides: [Build a minimal MCP server](/learn/mcp-servers/build-a-minimal-mcp-server), [Build an MCP server in Python](/learn/mcp-servers/build-mcp-server-python), [MCP tools, resources and prompts](/learn/mcp/tools-resources-prompts), [MCP transports](/learn/mcp/transports)
