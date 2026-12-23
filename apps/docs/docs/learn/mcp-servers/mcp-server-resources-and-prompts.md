---
title: "Add resources and prompts to an MCP server"
sidebarTitle: "Resources and prompts (part 2)"
description: "Part 2 of the MCP server series: a static resource, a resource template, two prompts and argument completion, with cache hints, errors and tests."
level: intermediate
about: mcp-resource
related: [mcp-resource, mcp-prompt, mcp-server, json-rpc, stdio-transport]
---

# Add resources and prompts to an MCP server

Part 2 of the MCP server series. [Part 1 in TypeScript](/learn/mcp-servers/build-mcp-server-typescript) and [part 1 in Python](/learn/mcp-servers/build-mcp-server-python) built a library server with three tools; this part adds the other two server primitives to the same server.

An MCP server adds a <Term id="mcp-resource">resource</Term> with `registerResource`: a URI, some metadata and a read callback that returns the contents. It adds a <Term id="mcp-prompt">prompt</Term> with `registerPrompt`: a name, an argument schema and a callback that returns ready-made messages. Resources are data the host application reads and puts in front of the model; prompts are templates a person picks, for example as a slash command. This tutorial adds a fixed resource, a resource template with one URI per book, two prompts and argument completion, then tests them in process with no model.

[MCP tools, resources and prompts](/learn/mcp/tools-resources-prompts) explains when each primitive is the right one. This page is the code.

## What you will add

| Addition | Kind | URI or name | What it gives the client |
|---|---|---|---|
| Loan rules | Static resource | `library://policy` | The library's lending rules as Markdown, with a one-hour cache hint |
| Book record | Resource template | `library://books/{book_id}` | One JSON record per book, listed and completable |
| `find_a_book` | Prompt | `member`, `topic` | Two messages: the loan rules embedded, then the task |
| `introduce_book` | Prompt | `book_id` (completable) | A link to the book's resource, then the task |

The versions are part 1's: `@modelcontextprotocol/server` and `@modelcontextprotocol/client` 2.4.0 with `zod` 4.6.7 for TypeScript, and `mcp` 2.3.0 for Python. `@modelcontextprotocol/server` 2.5.0 was released on 8 December 2026; everything on this page was run with 2.4.0, on Node.js 24.14.0.

## Two methods on the catalogue

The resources need to list every book and look one up by id. Add two methods to `Catalog` in `src/catalog.ts`, plus a helper above the class:

```ts
function summarise({ id, title, author, borrower }: Book): BookSummary {
  return { id, title, author, available: !borrower };
}

// inside class Catalog:
  /** Every book, for the resource list. */
  list(): BookSummary[] {
    return [...this.#books.values()].map(summarise);
  }

  /** One book, or undefined for an unknown id. */
  find(id: string): BookSummary | undefined {
    const book = this.#books.get(id);
    return book && summarise(book);
  }
```

The catalogue still knows nothing about MCP. The resources read the same `Catalog` the tools change, so a book borrowed through `borrow_book` shows as unavailable in its resource straight away.

## Resources and prompts: src/context.ts

All of part 2 lives in one new file:

```ts
// context.ts: part 2. Resources the application reads, prompts a person picks.
import { completable, McpServer, ProtocolError, ProtocolErrorCode, ResourceNotFoundError, ResourceTemplate } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import type { Catalog } from './catalog.ts';

const POLICY = [
  '# Loan rules',
  '- Search before you borrow: book ids look like bk-001.',
  '- A book on loan cannot be borrowed until it is returned.',
  '- Returning a book that is not on loan changes nothing.'
].join('\n');

const bookUri = (id: string) => `library://books/${id}`;

export function registerContext(server: McpServer, catalog: Catalog): void {
  const ids = (prefix: string) => catalog.list().map((b) => b.id).filter((id) => id.startsWith(prefix));

  // A static resource: one fixed URI, the same text for everyone.
  server.registerResource(
    'loan-policy',
    'library://policy',
    {
      title: 'Loan rules',
      description: 'How the library lends books',
      mimeType: 'text/markdown',
      cacheHint: { ttlMs: 3_600_000, cacheScope: 'public' }
    },
    async (uri) => ({ contents: [{ uri: uri.href, mimeType: 'text/markdown', text: POLICY }] })
  );

  // A resource template: one URI pattern, one resource per book.
  server.registerResource(
    'book',
    new ResourceTemplate('library://books/{book_id}', {
      list: async () => ({
        resources: catalog.list().map((b) => ({ uri: bookUri(b.id), name: b.title, mimeType: 'application/json' }))
      }),
      complete: { book_id: (value) => ids(value) }
    }),
    { title: 'Book record', description: 'One book: title, author and whether it is on the shelf', mimeType: 'application/json' },
    async (uri, { book_id }) => {
      const book = catalog.find(String(book_id));
      if (!book) throw new ResourceNotFoundError(uri.href); // -32602 on the wire
      return { contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify(book) }] };
    }
  );

  // A prompt a person starts on purpose, with the rules embedded so the model reads them.
  server.registerPrompt(
    'find_a_book',
    {
      title: 'Find a book for a member',
      description: 'Search the catalogue for a topic and borrow the best available match',
      argsSchema: z.object({
        member: z.string().min(1).max(50).describe('The member who will borrow the book'),
        topic: z.string().min(1).max(100).describe('What the member wants to read about')
      })
    },
    ({ member, topic }) => ({
      messages: [
        {
          role: 'user' as const,
          content: { type: 'resource' as const, resource: { uri: 'library://policy', mimeType: 'text/markdown', text: POLICY } }
        },
        {
          role: 'user' as const,
          content: {
            type: 'text' as const,
            text: `Find a book about "${topic}" for member ${member}. Use search_books, pick one that is available, ` +
              'and borrow it with borrow_book. Follow the loan rules above. If nothing is available, say so.'
          }
        }
      ]
    })
  );

  // A prompt whose argument the client can autocomplete.
  server.registerPrompt(
    'introduce_book',
    {
      title: 'Introduce a book',
      description: 'Write a two-sentence introduction to one book for the library newsletter',
      argsSchema: z.object({
        book_id: completable(z.string().describe('A book id, such as bk-001'), (value) => ids(value))
      })
    },
    ({ book_id }) => {
      const book = catalog.find(book_id);
      if (!book) throw new ProtocolError(ProtocolErrorCode.InvalidParams, `No book with id ${book_id}`);
      return {
        messages: [
          {
            role: 'user' as const,
            content: { type: 'resource_link' as const, uri: bookUri(book.id), name: book.title, mimeType: 'application/json' }
          },
          {
            role: 'user' as const,
            content: { type: 'text' as const, text: `Write a two-sentence introduction to "${book.title}" by ${book.author}.` }
          }
        ]
      };
    }
  );
}
```

Then call it from `createServer` in `src/server.ts`, after the three tools:

```ts
import { registerContext } from './context.ts';
// ... the three registerTool calls from part 1 ...
  registerContext(server, catalog); // part 2: resources and prompts
  return server;
```

`src/stdio.ts` does not change.

## The static resource

`registerResource(name, uri, config, read)` registers one fixed URI. The SDK's Resources guide says that `resources/list` "advertises" the URI with its metadata, and that `resources/read` on that URI "runs the callback". The callback returns `{ contents: [...] }`; each item repeats the URI it answers for and carries `text` or a base64 `blob`. The `mimeType` in the config describes the resource in the list; the one on each item describes that item.

### Cache hints

The 2026-07-28 revision added two fields to list and read results. The spec's Caching page says servers "MUST include caching hints" on `resources/list`, `resources/read` and the other list results: `ttlMs`, "how long the client MAY consider the result fresh", and `cacheScope`, `"public"` or `"private"`. A `public` result "does not contain user-specific data" and any client or shared cache may reuse it; a `private` one may be reused only for the same authorisation context.

The loan rules are the same for everyone and rarely change, so the config sets `cacheHint: { ttlMs: 3_600_000, cacheScope: 'public' }`: one hour, shareable. The book records change whenever a tool runs, so they set nothing. The SDK then fills in its own defaults; its type declarations call them "the conservative defaults `{ ttlMs: 0, cacheScope: 'private' }`". A server-wide `cacheHints` option on `McpServer` sets defaults per operation, and a per-resource `cacheHint` wins over it.

On a connection that negotiated 2025-11-25, the SDK sends neither field. The tests below check both.

## The resource template

A `ResourceTemplate` registers a URI pattern, `library://books/{book_id}`, instead of one URI. The read callback gets the matched variables as its second argument. Two options on the template matter:

- **`list`** is required; pass `undefined` when the instances cannot be listed. The SDK guide says a template's `list` callback "is what makes its instances appear in `resources/list`". Here there are three books, so the list holds three `library://books/...` entries next to `library://policy`. `resources/templates/list` still advertises the pattern itself, so a client that knows an id can build the URI.
- **`complete`** suggests values for a variable while a person types. The client sends `completion/complete` with the characters typed so far, and the SDK runs your function; here `ids()` returns the ids that start with them.

### A missing book is a protocol error

The read callback throws `ResourceNotFoundError` for an id that is not in the catalogue. In 2.4.0 that class is a `ProtocolError` with code `-32602` and the URI in `data`. That matches the 2026-07-28 Resources page: "If the requested resource does not exist, servers **MUST** return a JSON-RPC error with code `-32602` (Invalid Params)." The same page says servers "**MUST NOT** return an empty `contents` array for a non-existent resource", because an empty array is ambiguous.

The code changed in this revision. The 2025-11-25 Resources page lists `-32002` for "Resource not found", and the 2026-07-28 page says clients "**SHOULD** also accept `-32002`" for backwards compatibility. In our runs, SDK 2.4.0 sent `-32602` on both protocol versions.

The URI comes from the client, so treat it as input. The Resources page's security list starts with "Servers **MUST** validate all resource URIs". The catalogue lookup is the check here: only ids that exist return data. A template that maps a variable onto a file path needs more; the SDK guide resolves the real path and rejects anything outside the root before reading.

## The prompts

`registerPrompt(name, config, callback)` registers a prompt. The zod `argsSchema` does three jobs, in the SDK guide's words: "the advertised argument list, argument validation, and the callback's argument types". `.describe()` becomes the argument's description in `prompts/list`, which is what a client shows next to the input field.

The callback returns `{ messages }`, each with a `role` and one `content` block. The two prompts use the two ways to bring a resource into a message:

- **`find_a_book` embeds the resource.** A `type: 'resource'` block carries the loan rules' URI, MIME type and text inside the message, so the model reads the rules with the task and the client needs no second `resources/read`.
- **`introduce_book` links to it.** A `type: 'resource_link'` block carries only the URI, name and MIME type. The client decides whether to read it.

Prompt text goes straight to a model, so the spec's Prompts page says implementations "**MUST** carefully validate all prompt inputs and outputs to prevent injection attacks or unauthorized access to resources". The schema bounds both strings here, and `introduce_book` refuses an id that is not in the catalogue.

### Argument errors

A `prompts/get` without a required argument never reaches the callback: the SDK rejects it with `-32602`, which the 2026-07-28 Prompts page lists for "Missing required arguments". That is different from tools, where part 1 showed that a bad argument comes back as a result with `isError: true` that the model can read. A prompt has no model in the loop yet: a person filled in a form, and the client shows the error. `introduce_book` throws its own `ProtocolError` with the same code for an id that passes the schema but does not exist.

### Completion

`completable(schema, fn)` wraps an argument so a client can ask for suggestions, as the template's `complete` option does for a URI variable. With these registered, the server's capabilities include `completions`; the Inspector's `initialize` output on the next page shows it.

## Run it over stdio

`scripts/context.ts` starts the server the way a host does and walks through the new primitives:

```ts
// context.ts: list and read the resources, then fetch both prompts, over stdio.
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const client = new Client({ name: 'context-demo', version: '1.0.0' }, { versionNegotiation: { mode: 'auto' } });
await client.connect(new StdioClientTransport({ command: process.execPath, args: ['src/stdio.ts'], stderr: 'ignore' }));

const list = await client.listResources();
console.log('resources:', list.resources.map((r) => r.uri).join(', '));
console.log('templates:', (await client.listResourceTemplates()).resourceTemplates.map((t) => t.uriTemplate).join(', '));

const policy = await client.readResource({ uri: 'library://policy' });
console.log('policy ttlMs/cacheScope:', policy.ttlMs, policy.cacheScope);
const book = await client.readResource({ uri: 'library://books/bk-003' });
const [record] = book.contents;
console.log('bk-003:', record && 'text' in record ? record.text : '', '| ttlMs/cacheScope:', book.ttlMs, book.cacheScope);

const prompts = await client.listPrompts();
console.log('prompts:', prompts.prompts.map((p) => `${p.name}(${p.arguments?.map((a) => a.name).join(', ')})`).join(', '));
const found = await client.complete({ ref: { type: 'ref/prompt', name: 'introduce_book' }, argument: { name: 'book_id', value: 'bk-00' } });
console.log('complete bk-00:', found.completion.values.join(', '));

const prompt = await client.getPrompt({ name: 'find_a_book', arguments: { member: 'li', topic: 'rivers' } });
for (const m of prompt.messages) console.log(`${m.role}/${m.content.type}:`, m.content.type === 'text' ? m.content.text : m.content.type === 'resource' ? m.content.resource.uri : '');
await client.close();
```

```bash
node scripts/context.ts
```

```text
resources: library://policy, library://books/bk-001, library://books/bk-002, library://books/bk-003
templates: library://books/{book_id}
policy ttlMs/cacheScope: 3600000 public
bk-003: {"id":"bk-003","title":"Small Engines","author":"Tomas Reyes","available":false} | ttlMs/cacheScope: 0 private
prompts: find_a_book(member, topic), introduce_book(book_id)
complete bk-00: bk-001, bk-002, bk-003
user/resource: library://policy
user/text: Find a book about "rivers" for member li. Use search_books, pick one that is available, and borrow it with borrow_book. Follow the loan rules above. If nothing is available, say so.
```

The book record carries the SDK's defaults (`0`, `private`) because its registration set no hint. `stderr: 'ignore'` hides the server's banner.

## Test it in process

Part 1's tests drive the server through a real `Client` over `createMcpHandler`'s `fetch`, with no socket. `test/context.test.ts` uses the same wiring, and a `connect()` helper that can open either a 2026-07-28 connection (`mode: 'auto'`) or the client's default 2025-11-25 one:

```ts
// context.test.ts: resources and prompts, through a real client, in process.
import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { Catalog } from '../src/catalog.ts';
import { createServer } from '../src/server.ts';

let handler: ReturnType<typeof createMcpHandler>;
const clients: Client[] = [];

async function connect(mode?: 'auto'): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL('http://test.local/mcp'), {
    fetch: (url, init) => handler.fetch(new Request(url, init))
  });
  const client = new Client({ name: 'context-tests', version: '1.0.0' }, mode ? { versionNegotiation: { mode } } : {});
  await client.connect(transport);
  clients.push(client);
  return client;
}

beforeEach(() => {
  const catalog = new Catalog();
  handler = createMcpHandler(() => createServer(catalog));
});

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  await handler.close();
});

test('the list holds the policy and one resource per book', async () => {
  const client = await connect('auto');
  const { resources } = await client.listResources();
  assert.deepEqual(resources.map((r) => r.uri), [
    'library://policy', 'library://books/bk-001', 'library://books/bk-002', 'library://books/bk-003'
  ]);
});

test('a book resource shows the state the tools changed', async () => {
  const client = await connect('auto');
  await client.callTool({ name: 'borrow_book', arguments: { book_id: 'bk-001', member: 'li' } });
  const [record] = (await client.readResource({ uri: 'library://books/bk-001' })).contents;
  assert.ok(record && 'text' in record);
  assert.equal(JSON.parse(record.text).available, false);
});

test('an unknown book is -32602 on both protocol versions', async () => {
  for (const client of [await connect('auto'), await connect()]) {
    await assert.rejects(client.readResource({ uri: 'library://books/bk-999' }), { code: -32602 });
  }
});

test('cache hints are sent on 2026-07-28 only', async () => {
  const modern = await connect('auto');
  const legacy = await connect();
  assert.equal(legacy.getNegotiatedProtocolVersion(), '2025-11-25');
  const fresh = await modern.readResource({ uri: 'library://policy' });
  const old = await legacy.readResource({ uri: 'library://policy' });
  assert.deepEqual([fresh.ttlMs, fresh.cacheScope], [3_600_000, 'public']);
  assert.deepEqual([old.ttlMs, old.cacheScope], [undefined, undefined]);
});

test('a prompt without its arguments is a protocol error', async () => {
  const client = await connect('auto');
  await assert.rejects(client.getPrompt({ name: 'find_a_book', arguments: { member: 'li' } }), { code: -32602 });
});

test('book ids complete from the catalogue', async () => {
  const client = await connect('auto');
  const { completion } = await client.complete({
    ref: { type: 'ref/prompt', name: 'introduce_book' },
    argument: { name: 'book_id', value: 'bk-00' }
  });
  assert.deepEqual(completion.values, ['bk-001', 'bk-002', 'bk-003']);
});
```

```bash
npm test
```

```text

> library-server@1.0.0 test
> node --test

✔ the list holds the policy and one resource per book (34.205595ms)
✔ a book resource shows the state the tools changed (6.786197ms)
✔ an unknown book is -32602 on both protocol versions (14.254538ms)
✔ cache hints are sent on 2026-07-28 only (4.346377ms)
✔ a prompt without its arguments is a protocol error (1.683069ms)
✔ book ids complete from the catalogue (2.166429ms)
✔ speaks 2026-07-28 and lists three annotated tools (36.010055ms)
✔ search_books returns structured content (4.344649ms)
✔ a book on loan is a tool execution error (2.292173ms)
✔ bad arguments never reach the handler (1.964717ms)
✔ an unknown tool is a protocol error (1.981517ms)
ℹ tests 11
ℹ suites 0
ℹ pass 11
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 201.326055
```

The last five are part 1's tests, unchanged. `npm run typecheck` passes too. To poke at the same server by hand, or script it from a shell, see [Test an MCP server with the Inspector](/learn/mcp-servers/test-mcp-server-with-inspector).

## What changed for resources in 2026-07-28

Three changes in the 2026-07-28 changelog touch this page:

| Change in 2026-07-28 | Before | Now | What this server does |
|---|---|---|---|
| Major change 4 | `resources/subscribe` and `resources/unsubscribe` | `subscriptions/listen`, one stream where the client opts in to `resourceSubscriptions` and list-change notices | Declares no `subscribe` capability; the SDK sends `listChanged` notices when registrations change |
| Minor change 5 | No cache fields | `ttlMs` and `cacheScope` required on list and read results | One-hour public hint on the policy, defaults elsewhere |
| Minor change 6 | `-32002` for a missing resource | `-32602` | Throws `ResourceNotFoundError` |

If you do add per-resource update notices, the SDK guide covers both eras: on a 2025-11-25 connection you track `resources/subscribe` calls yourself, while on 2026-07-28 "the verb does not exist" and the client names the URIs in its `subscriptions/listen` filter.

## The same in Python

The Python server from part 1 gets the same resources and prompts with decorators. `catalog.py` gains `ids()` and `find()`, `server.py` calls `register_context(mcp, catalog)` before `return mcp`, and `context.py` holds the rest:

```python
"""context.py: part 2. Resources the application reads, prompts a person picks."""

from mcp.server import MCPServer
from mcp.server.mcpserver.exceptions import ResourceNotFoundError
from mcp.shared.exceptions import MCPError
from mcp.server.mcpserver.prompts.base import Message, UserMessage
from mcp.types import (
    INVALID_PARAMS, Completion, EmbeddedResource, PromptReference, ResourceLink, ResourceTemplateReference,
    TextResourceContents,
)

from catalog import Catalog

POLICY = "\n".join([
    "# Loan rules",
    "- Search before you borrow: book ids look like bk-001.",
    "- A book on loan cannot be borrowed until it is returned.",
    "- Returning a book that is not on loan changes nothing.",
])


def register_context(mcp: MCPServer, catalog: Catalog) -> None:
    @mcp.resource("library://policy", title="Loan rules", mime_type="text/markdown")
    def loan_policy() -> str:
        """How the library lends books."""
        return POLICY

    @mcp.resource("library://books/{book_id}", title="Book record", mime_type="application/json")
    def book(book_id: str) -> dict:
        """One book: title, author and whether it is on the shelf."""
        found = catalog.find(book_id)
        if found is None:
            raise ResourceNotFoundError(f"Unknown resource: library://books/{book_id}")
        return found  # a dict becomes JSON text

    @mcp.prompt(title="Find a book for a member")
    def find_a_book(member: str, topic: str) -> list[Message]:
        """Search the catalogue for a topic and borrow the best available match."""
        policy = TextResourceContents(uri="library://policy", mime_type="text/markdown", text=POLICY)
        return [
            UserMessage(EmbeddedResource(type="resource", resource=policy)),
            UserMessage(
                f'Find a book about "{topic}" for member {member}. Use search_books, pick one that is available, '
                "and borrow it with borrow_book. Follow the loan rules above. If nothing is available, say so."
            ),
        ]

    @mcp.prompt(title="Introduce a book")
    def introduce_book(book_id: str) -> list[Message]:
        """Write a two-sentence introduction to one book for the library newsletter."""
        found = catalog.find(book_id)
        if found is None:
            raise MCPError(code=INVALID_PARAMS, message=f"No book with id {book_id}")
        link = ResourceLink(type="resource_link", uri=f"library://books/{book_id}", name=found["title"],
                            mime_type="application/json")
        return [
            UserMessage(link),
            UserMessage(f'Write a two-sentence introduction to "{found["title"]}" by {found["author"]}.'),
        ]

    @mcp.completion()
    async def complete(ref, argument, context) -> Completion | None:
        if argument.name != "book_id":
            return None
        if isinstance(ref, (ResourceTemplateReference, PromptReference)):
            return Completion(values=[i for i in catalog.ids() if i.startswith(argument.value)])
        return None
```

The two new catalogue methods:

```python
    def ids(self) -> list[str]:
        return list(self._books)

    def find(self, book_id: str) -> dict | None:
        """One book, or None for an unknown id."""
        b = self._books.get(book_id)
        return b and {"id": b.id, "title": b.title, "author": b.author, "available": b.borrower is None}
```

Differences from the TypeScript version, all seen with `mcp` 2.3.0:

- **A template is not listed.** The Python SDK's Resources guide says a URI with a placeholder "leaves `resources/list` and shows up in `resources/templates/list` instead". So `resources/list` holds only `library://policy`.
- **One completion handler per server.** `@mcp.completion()` receives every request and branches on the reference: a `ResourceTemplateReference` for the URI variable, a `PromptReference` for `introduce_book`'s argument.
- **Prompt errors you raise.** `introduce_book` raises `MCPError` with `INVALID_PARAMS`, which reached the client as `-32602 No book with id bk-999`.
- **Missing prompt arguments.** `prompts/get` without `topic` failed with `-32603` and the message `Internal server error`, where the TypeScript SDK sends `-32602`. The reason, `Missing required arguments: {'topic'}`, went to the server log; the client saw it only when built with `raise_exceptions=True`, as the tests below do. An unknown prompt name also gave `-32603`. The SDK's Prompts guide documents the `-32603`; the Prompts pages of both 2025-11-25 and 2026-07-28 list `-32602` for missing arguments and for an invalid prompt name, under "Servers **SHOULD** return standard JSON-RPC errors".
- **Cache hints are per method.** `MCPServer` takes `cache_hints` keyed by method; we found no per-resource hint in 2.3.0, so this version leaves the defaults, which came back as `0` and `private`.

The Python tests, `test_context.py`, use part 1's in-process `Client(server)`:

```python
"""test_context.py: resources and prompts, through a real client, in process."""

import unittest

from mcp import Client
from mcp.shared.exceptions import MCPError
from mcp.types import PromptReference, ResourceTemplateReference

from catalog import Catalog
from server import create_server


def connect() -> Client:
    return Client(create_server(Catalog()), raise_exceptions=True)


class ContextTest(unittest.IsolatedAsyncioTestCase):
    async def test_static_list_and_template_list(self) -> None:
        async with connect() as client:
            resources = (await client.list_resources()).resources
            templates = (await client.list_resource_templates()).resource_templates
            self.assertEqual([str(r.uri) for r in resources], ["library://policy"])
            self.assertEqual([t.uri_template for t in templates], ["library://books/{book_id}"])

    async def test_book_resource_shows_tool_changes(self) -> None:
        async with connect() as client:
            await client.call_tool("borrow_book", {"book_id": "bk-001", "member": "li"})
            result = await client.read_resource("library://books/bk-001")
            self.assertIn('"available": false', result.contents[0].text)

    async def test_unknown_book_is_invalid_params(self) -> None:
        async with connect() as client:
            with self.assertRaises(MCPError) as caught:
                await client.read_resource("library://books/bk-999")
            self.assertEqual(caught.exception.error.code, -32602)

    async def test_prompt_embeds_the_policy(self) -> None:
        async with connect() as client:
            result = await client.get_prompt("find_a_book", {"member": "li", "topic": "rivers"})
            self.assertEqual([m.content.type for m in result.messages], ["resource", "text"])

    async def test_introduce_book_links_the_resource(self) -> None:
        async with connect() as client:
            result = await client.get_prompt("introduce_book", {"book_id": "bk-002"})
            self.assertEqual(result.messages[0].content.type, "resource_link")
            self.assertEqual(str(result.messages[0].content.uri), "library://books/bk-002")

    async def test_prompt_argument_completes(self) -> None:
        async with connect() as client:
            ref = PromptReference(type="ref/prompt", name="introduce_book")
            result = await client.complete(ref, {"name": "book_id", "value": "bk-00"})
            self.assertEqual(result.completion.values, ["bk-001", "bk-002", "bk-003"])

    async def test_book_ids_complete(self) -> None:
        async with connect() as client:
            ref = ResourceTemplateReference(type="ref/resource", uri="library://books/{book_id}")
            result = await client.complete(ref, {"name": "book_id", "value": "bk-00"})
            self.assertEqual(result.completion.values, ["bk-001", "bk-002", "bk-003"])


if __name__ == "__main__":
    unittest.main()
```

```bash
python -m unittest test_context -v
```

```text
test_book_ids_complete (test_context.ContextTest.test_book_ids_complete) ... ok
test_book_resource_shows_tool_changes (test_context.ContextTest.test_book_resource_shows_tool_changes) ... ok
test_introduce_book_links_the_resource (test_context.ContextTest.test_introduce_book_links_the_resource) ... ok
test_prompt_argument_completes (test_context.ContextTest.test_prompt_argument_completes) ... ok
test_prompt_embeds_the_policy (test_context.ContextTest.test_prompt_embeds_the_policy) ... ok
test_static_list_and_template_list (test_context.ContextTest.test_static_list_and_template_list) ... ok
test_unknown_book_is_invalid_params (test_context.ContextTest.test_unknown_book_is_invalid_params) ... Resource 'library://books/bk-999' failed: 'Unknown resource: library://books/bk-999'
ok

----------------------------------------------------------------------
Ran 7 tests in 0.062s

OK
```

The line before the last `ok` is the server's own log, on stderr.

## In L2M

An MCP Tool node set to **Read a resource** reads one of a registered server's resources in a workflow, such as `library://policy`. The [MCP resource](/glossary/mcp-resource#in-l2m) entry and [resources and prompts](/product/mcp-server-registry#resources-and-prompts) cover the rest.

## What comes next

[Part 3](/learn/mcp-servers/remote-mcp-server-streamable-http) serves the server over Streamable HTTP. [Part 4](/learn/mcp-servers/add-oauth-to-mcp-server) puts OAuth in front of it.

## Further reading

- [Resources](https://modelcontextprotocol.io/specification/2026-07-28/server/resources), [Prompts](https://modelcontextprotocol.io/specification/2026-07-28/server/prompts), [Caching](https://modelcontextprotocol.io/specification/2026-07-28/server/utilities/caching) and the [2026-07-28 changelog](https://modelcontextprotocol.io/specification/2026-07-28/changelog) (MCP specification)
- [Resources, 2025-11-25](https://modelcontextprotocol.io/specification/2025-11-25/server/resources) (MCP specification): the earlier `-32002` code and `resources/subscribe`
- TypeScript SDK guides [Resources](https://github.com/modelcontextprotocol/typescript-sdk/blob/v2.4.0/docs/servers/resources.md) and [Prompts](https://github.com/modelcontextprotocol/typescript-sdk/blob/v2.4.0/docs/servers/prompts.md) (GitHub, modelcontextprotocol)
- Python SDK guides [Resources](https://github.com/modelcontextprotocol/python-sdk/blob/v2.3.0/docs/servers/resources.md), [Prompts](https://github.com/modelcontextprotocol/python-sdk/blob/v2.3.0/docs/servers/prompts.md) and [Completions](https://github.com/modelcontextprotocol/python-sdk/blob/v2.3.0/docs/servers/completions.md) (GitHub, modelcontextprotocol)
- Related guides: [MCP tools, resources and prompts](/learn/mcp/tools-resources-prompts), [MCP lifecycle](/learn/mcp/mcp-lifecycle-and-capabilities), [Test an MCP server with the Inspector](/learn/mcp-servers/test-mcp-server-with-inspector), [JSON-RPC -32602 invalid params](/learn/troubleshooting/json-rpc-32602-invalid-params)
