---
title: "Build an MCP server in Python: tools and tests"
sidebarTitle: "Build an MCP server (Python)"
description: "A three-tool MCP server in Python with MCPServer: type-hint validation, structured output, ToolError, annotations, stdio and in-process tests."
level: intermediate
about: mcp-server
related: [mcp-server, mcp-tool, structured-tool-output, tool-annotations, stdio-transport, json-rpc]
---

# Build an MCP server in Python

Part 1 of the MCP server series (Python). The [TypeScript version](/learn/mcp-servers/build-mcp-server-typescript) builds the same server.

An <Term id="mcp-server">MCP server</Term> in Python is an `MCPServer` from the official `mcp` package and one decorated function per tool. Type hints become the input schema, the return type becomes the output schema, and the docstring becomes the description. This tutorial builds a small library server with three tools: a read-only search that returns structured data, and two write tools that can fail in ways the model can fix. It runs the server over <Term id="stdio-transport">stdio</Term> and tests it through the SDK's own client in process, with no model and no port.

For the quick version, one tool in one file over stdio and Streamable HTTP, see [Build a minimal MCP server](/learn/mcp-servers/build-a-minimal-mcp-server).

## What you will build

A server called `library` over an in-memory catalogue of three books. The tools, their names and their arguments match the TypeScript part, so a client sees the same contract from either server:

| Tool | What it does | Annotations | How it can fail |
|---|---|---|---|
| `search_books` | Finds books by title or author; returns ids and availability as structured content | read-only, closed world | Only on bad input |
| `borrow_book` | Lends a book to a member | write, not destructive, not idempotent | Unknown id; book already on loan |
| `return_book` | Marks a book as returned | write, not destructive, idempotent | Unknown id |

Versions used here: `mcp` 2.3.0, the current release on PyPI on 14 December 2026, which installs `pydantic` 2.14.4 and `anyio` 4.16.0, on Python 3.12.3. The package needs Python 3.10 or later. v2 renamed `FastMCP` to `MCPServer`, imported from `mcp.server`; examples that import `mcp.server.fastmcp` are written for v1.

## Set up the project

```bash
mkdir library-server-py && cd library-server-py
python3 -m venv .venv
.venv/bin/pip install "mcp==2.3.0"
```

The README installs `mcp[cli]`, whose extra adds the `mcp` command-line tool (`mcp dev`, `mcp run`); this tutorial does not need it.

```text
library-server-py/
├── catalog.py      the data and its rules, no MCP code
├── server.py       create_server(): the three tools, and a stdio entry point
├── test_server.py  in-process tests with the SDK client
└── smoke.py        start the server over stdio and call each tool
```

## The catalogue: plain Python

`catalog.py` knows nothing about MCP. It holds the books, and it raises `LoanError` for failures a caller can fix.

```python
"""catalog.py: the library's data and rules. No MCP code here."""

from dataclasses import dataclass


class LoanError(Exception):
    """A failure the caller can fix: a wrong id, a book already on loan."""


@dataclass
class Book:
    id: str
    title: str
    author: str
    borrower: str | None = None


SAMPLE_BOOKS = [
    Book("bk-001", "Rivers of Glass", "Mara Quist"),
    Book("bk-002", "The Salt Road", "Mara Quist"),
    Book("bk-003", "Small Engines", "Tomas Reyes", borrower="ana"),
]


class Catalog:
    def __init__(self, books: list[Book] = SAMPLE_BOOKS) -> None:
        self._books = {book.id: Book(**vars(book)) for book in books}

    def search(self, query: str, limit: int) -> list[dict]:
        needle = query.lower()
        hits = [b for b in self._books.values() if needle in f"{b.title} {b.author}".lower()]
        return [
            {"id": b.id, "title": b.title, "author": b.author, "available": b.borrower is None}
            for b in hits[:limit]
        ]

    def borrow(self, book_id: str, member: str) -> None:
        book = self._get(book_id)
        if book.borrower:
            raise LoanError(f"{book_id} is already on loan. Search again for an available copy.")
        book.borrower = member

    def give_back(self, book_id: str) -> bool:
        """Returns False if the book was not on loan: returning twice changes nothing."""
        book = self._get(book_id)
        was_on_loan = book.borrower is not None
        book.borrower = None
        return was_on_loan

    def _get(self, book_id: str) -> Book:
        if book_id not in self._books:
            raise LoanError(f"No book with id {book_id}. Use search_books to find ids.")
        return self._books[book_id]
```

## The tools: server.py

```python
"""server.py: the MCP surface. Three tools over one Catalog."""

from typing import Annotated

from pydantic import BaseModel, Field

from mcp.server import MCPServer
from mcp.server.mcpserver.exceptions import ToolError
from mcp.types import ToolAnnotations

from catalog import Catalog, LoanError

BookId = Annotated[str, Field(pattern=r"^bk-\d{3}$", description="A book id from search_books, such as bk-001")]


class BookSummary(BaseModel):
    id: str
    title: str
    author: str
    available: bool


class SearchResult(BaseModel):
    books: list[BookSummary]


class Loan(BaseModel):
    book_id: str
    borrower: str | None


def create_server(catalog: Catalog) -> MCPServer:
    mcp = MCPServer("library", version="1.0.0")

    @mcp.tool(
        title="Search the catalogue",
        annotations=ToolAnnotations(read_only_hint=True, open_world_hint=False),
    )
    def search_books(
        query: Annotated[str, Field(min_length=1, max_length=100, description="Words from the title or author")],
        limit: Annotated[int, Field(ge=1, le=20)] = 5,
    ) -> SearchResult:
        """Find books whose title or author contains the query. Returns ids and availability."""
        return SearchResult(books=catalog.search(query, limit))

    @mcp.tool(
        title="Borrow a book",
        annotations=ToolAnnotations(
            read_only_hint=False, destructive_hint=False, idempotent_hint=False, open_world_hint=False
        ),
    )
    def borrow_book(book_id: BookId, member: Annotated[str, Field(min_length=1, max_length=50)]) -> Loan:
        """Lend one book to a member. Fails if the book is already on loan."""
        try:
            catalog.borrow(book_id, member)
        except LoanError as error:
            raise ToolError(str(error)) from error
        return Loan(book_id=book_id, borrower=member)

    @mcp.tool(
        title="Return a book",
        annotations=ToolAnnotations(
            read_only_hint=False, destructive_hint=False, idempotent_hint=True, open_world_hint=False
        ),
    )
    def return_book(book_id: BookId) -> Loan:
        """Mark a book as returned. Returning a book that is not on loan changes nothing."""
        try:
            catalog.give_back(book_id)
        except LoanError as error:
            raise ToolError(str(error)) from error
        return Loan(book_id=book_id, borrower=None)

    return mcp


if __name__ == "__main__":
    create_server(Catalog()).run()  # stdio by default
```

### Input validation from type hints

`@mcp.tool()` reads the function: the name becomes the tool name, the docstring the description, and the type hints the input schema. `Annotated[..., Field(...)]` adds constraints and descriptions, exactly as in pydantic: `pattern` on `book_id`, a length range on `member`, `ge=1, le=20` on `limit`. A default value makes an argument optional. The SDK's Tools page puts it plainly: "Type hints aren't documentation here. They are **the contract**." Arguments that break it are rejected before the function runs.

### Structured output from the return type

The return annotation is the output schema. Because `search_books` returns a `SearchResult` model, its `outputSchema` describes `books`, and each result carries the same data twice: as `structured_content` for code, and as JSON text in `content` for the model. That matches the spec's Tools page, which says a tool that returns structured content "SHOULD also return the serialized JSON in a TextContent block". A plain `str` or `int` return gets wrapped as `{"result": ...}`. More in [structured tool output](/glossary/structured-tool-output).

### Three kinds of failure

The spec's Tools page separates **tool execution errors**, which "contain actionable feedback that language models can use to self-correct and retry with adjusted parameters" and come back as results with `isError: true`, from **protocol errors**, which "indicate issues with the request structure itself that models are less likely to be able to fix" and come back as JSON-RPC errors. The Python SDK's Handling errors page maps that onto exceptions: "Raise `ToolError` and the **model** sees your message. Raise `MCPError` and the **protocol** sees it. Raise anything else and it is a crash".

| In a tool | What the client gets |
|---|---|
| `raise ToolError("...")` | `is_error=True`, text `Error executing tool borrow_book: ...` |
| Arguments that break the type hints | `is_error=True`, with pydantic's validation message; the function never runs |
| `raise MCPError(code, message)` | A JSON-RPC error; no result for the model |
| Any other exception | `is_error=True`, with only `Error executing tool <name>`; the traceback goes to the server log |

The SDK's rule for choosing is one question: "could a smarter model have avoided this?" A wrong id or a book on loan can be fixed by the model, so this server raises `ToolError` and puts the next step in the message. It never returns an error string: the docs warn that "A returned string has `is_error=False`", so the client would take it for success.

### Annotations

<Term id="tool-annotations">Annotations</Term> are hints for the client. Python spells them in snake case on `ToolAnnotations` (`read_only_hint`), and they go on the wire as `readOnlyHint` and so on. Their spec defaults are cautious (`destructiveHint` true, `openWorldHint` true), so the write tools set every hint explicitly: `borrow_book` only adds a loan and fails on a second call; `return_book` is idempotent. In the SDK docs' words, "They are hints, not security. Never rely on a client honouring them." See [MCP tool annotations](/learn/mcp/tool-annotations).

### The entry point

`create_server(Catalog()).run()` serves stdio, the default transport. The function builds a fresh server around whatever catalogue it is given, which is what lets each test start from a clean state. On stdio, stdout carries JSON-RPC; the SDK writes its own log to stderr, and your code should too.

## Run it over stdio

`smoke.py` does what a host does: launches `server.py` as a subprocess, connects, and calls each tool.

```python
"""smoke.py: start the stdio server the way a host does, and call each tool once."""

import asyncio
import sys

from mcp import Client, StdioServerParameters


async def main() -> None:
    params = StdioServerParameters(command=sys.executable, args=["server.py"])
    async with Client(params) as client:
        print("protocol:", client.protocol_version)
        tools = await client.list_tools()
        print("tools:", ", ".join(tool.name for tool in tools.tools))
        for name, args in [
            ("search_books", {"query": "salt"}),
            ("borrow_book", {"book_id": "bk-002", "member": "li"}),
            ("borrow_book", {"book_id": "bk-002", "member": "sam"}),
            ("return_book", {"book_id": "bk-002"}),
        ]:
            result = await client.call_tool(name, args)
            text = result.content[0].text if result.content else ""
            print(f"{name} ->", f"error: {text}" if result.is_error else result.structured_content)


asyncio.run(main())
```

```bash
.venv/bin/python smoke.py 2>server.log
```

```text
protocol: 2026-07-28
tools: search_books, borrow_book, return_book
search_books -> {'books': [{'id': 'bk-002', 'title': 'The Salt Road', 'author': 'Mara Quist', 'available': True}]}
borrow_book -> {'book_id': 'bk-002', 'borrower': 'li'}
borrow_book -> error: Error executing tool borrow_book: bk-002 is already on loan. Search again for an available copy.
return_book -> {'book_id': 'bk-002', 'borrower': None}
```

`server.log` then holds the server's stderr, one line for the expected failure:

```text
Tool 'borrow_book' failed: 'Error executing tool borrow_book: bk-002 is already on loan. Search again for an available copy.'
```

The client negotiated 2026-07-28 on its own. The SDK's Protocol versions page explains why: `Client` defaults to `mode="auto"`, which sends one `server/discover` probe and falls back to the `initialize` handshake only for an older server. [MCP lifecycle](/learn/mcp/mcp-lifecycle-and-capabilities) shows both on the wire.

## Test it in process

`Client` accepts the server object itself and talks to it in memory. The SDK's Testing page calls this connection "**era-neutral** by default: it probes the server and picks the appropriate protocol path", and uses `raise_exceptions=True` so a failure outside a tool shows its real message. The tests below use the standard library's `unittest`, so they need nothing beyond `mcp`; the SDK's own example uses pytest.

```python
"""test_server.py: drive the real server through a real client, in process. No model, no port."""

import unittest

from mcp import Client

from catalog import Catalog
from server import create_server


def connect() -> Client:
    # A fresh catalog per test; Client(server) runs the server in this process.
    return Client(create_server(Catalog()), raise_exceptions=True)


class LibraryServerTest(unittest.IsolatedAsyncioTestCase):
    async def test_lists_three_annotated_tools(self) -> None:
        async with connect() as client:
            self.assertEqual(client.protocol_version, "2026-07-28")
            tools = (await client.list_tools()).tools
            self.assertEqual(
                [(t.name, t.annotations.read_only_hint) for t in tools],
                [("search_books", True), ("borrow_book", False), ("return_book", False)],
            )

    async def test_search_returns_structured_content(self) -> None:
        async with connect() as client:
            result = await client.call_tool("search_books", {"query": "quist", "limit": 1})
            self.assertEqual(
                result.structured_content,
                {"books": [{"id": "bk-001", "title": "Rivers of Glass", "author": "Mara Quist", "available": True}]},
            )

    async def test_book_on_loan_is_a_tool_execution_error(self) -> None:
        async with connect() as client:
            result = await client.call_tool("borrow_book", {"book_id": "bk-003", "member": "li"})
            self.assertTrue(result.is_error)
            self.assertEqual(
                result.content[0].text,
                "Error executing tool borrow_book: bk-003 is already on loan. Search again for an available copy.",
            )

    async def test_bad_arguments_never_reach_the_function(self) -> None:
        async with connect() as client:
            result = await client.call_tool("borrow_book", {"book_id": "3", "member": "li"})
            self.assertTrue(result.is_error)
            self.assertIn("String should match pattern", result.content[0].text)

    async def test_unknown_tool_is_also_a_tool_error_here(self) -> None:
        async with connect() as client:
            result = await client.call_tool("renew_book", {})
            self.assertTrue(result.is_error)
            self.assertEqual(result.content[0].text, "Unknown tool: renew_book")


if __name__ == "__main__":
    unittest.main()
```

```bash
.venv/bin/python -m unittest
```

```text
Tool 'borrow_book' rejected arguments: ['book_id']
.Tool 'borrow_book' failed: 'Error executing tool borrow_book: bk-003 is already on loan. Search again for an available copy.'
...Tool 'renew_book' failed: 'Unknown tool: renew_book'
.
----------------------------------------------------------------------
Ran 5 tests in 0.055s

OK
```

Your timing will differ. The lines before the dots are the server's log on stderr. Open the client inside each test with `async with`, as above. Entering it in `asyncSetUp` and leaving it in cleanup fails with `RuntimeError: Attempted to exit cancel scope in a different task than it was entered in`, because the two run in different tasks.

The last test records a difference from the spec: the Tools page lists an unknown tool under protocol errors, with a JSON-RPC error as its example, but `MCPServer` 2.3.0 answers an unknown tool with an `is_error` result.

## Python and TypeScript side by side

Both servers expose the same tools, argument names and annotations. What differs, as observed with the versions on these two pages:

| | Python (`mcp` 2.3.0) | TypeScript (SDK 2.4.0) |
|---|---|---|
| Input schema from | Type hints and `Field` | zod schemas |
| Output schema from | The return type | An explicit `outputSchema` |
| Tool error text | Prefixed with `Error executing tool <name>: ` | Your message as written |
| Unknown tool | `is_error` result | JSON-RPC error `-32602` |
| Unexpected exception | Generic message; traceback in the server log | The exception's message |
| Capabilities declared | `tools`, `resources` and `prompts`, though only tools are registered | `tools` only |

## Use it from L2M

L2M is a self-hosted workflow builder and agent runtime that acts as an MCP client. Register the server under **MCP servers → + Register server** as a **Local command (stdio)** server (the `stdio_mcp` adapter), pointing at the virtual environment's interpreter, with absolute paths:

```json
{ "command": "/opt/library-server-py/.venv/bin/python", "args": ["/opt/library-server-py/server.py"], "timeoutMs": 30000 }
```

Then attach an **MCP Tool** node with this server to an Agent node's `tool` port. L2M reads the annotations: its [tool policy](/product/mcp-tool-policy#read-only-classification) counts `search_books` as read-only and the other two as write tools unless an admin overrides that, and **Ask before write tools** trusts only an admin's mark ([approvals](/product/approvals#approval-before-write-tools)). If the connection or the server process breaks before an answer arrives, L2M sends a call again only for read-only or idempotent tools (the default), so `return_book` can be retried while `borrow_book` fails as `outcome_unknown`.

## What comes next

[Part 2](/learn/mcp-servers/mcp-server-resources-and-prompts) adds resources and prompts, and [part 3](/learn/mcp-servers/remote-mcp-server-streamable-http) serves the server over Streamable HTTP; both include the Python version. [Part 4](/learn/mcp-servers/add-oauth-to-mcp-server) puts OAuth in front of it.

## Further reading

- [Python SDK](https://github.com/modelcontextprotocol/python-sdk) README and its documentation: [Tools](https://py.sdk.modelcontextprotocol.io/servers/tools/), [Structured Output](https://py.sdk.modelcontextprotocol.io/servers/structured-output/), [Handling errors](https://py.sdk.modelcontextprotocol.io/servers/handling-errors/), [Testing](https://py.sdk.modelcontextprotocol.io/get-started/testing/) (modelcontextprotocol)
- [mcp on PyPI](https://pypi.org/project/mcp/) (Python Package Index)
- [Tools, 2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28/server/tools) (MCP specification): tool definitions, structured content, error handling
- Related guides: [Build a minimal MCP server](/learn/mcp-servers/build-a-minimal-mcp-server), [Build an MCP server in TypeScript](/learn/mcp-servers/build-mcp-server-typescript), [MCP tools, resources and prompts](/learn/mcp/tools-resources-prompts), [MCP transports](/learn/mcp/transports)
