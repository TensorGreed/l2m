---
title: "Test an MCP server with the Inspector"
sidebarTitle: "Test with the Inspector"
description: "Use the MCP Inspector 2.19.0 on a local stdio server: the web UI for exploring, the CLI for scripted checks with jq, exit codes and protocol eras."
level: intermediate
about: mcp-server
related: [mcp-server, mcp-client, stdio-transport, json-rpc, mcp-resource, mcp-prompt]
---

# Test an MCP server with the Inspector

The MCP Inspector is the reference developer tool for MCP servers. It is one npm package, `@modelcontextprotocol/inspector`, that starts as a web UI by default, as a scriptable CLI with `--cli`, or as a terminal UI with `--tui`, and acts as the MCP client for the server you point it at. Use the web UI to explore a server by hand, and the CLI to turn the same checks into a shell script that fails when the server breaks. This guide runs version 2.19.0 against the library server from the [server series](/learn/mcp-servers/build-mcp-server-typescript), over <Term id="stdio-transport">stdio</Term>, on one machine.

The Inspector tests what a server says on the wire. It does not test what a model does with it; for that, see [testing agents that call MCP tools](/learn/testing/testing-mcp-tools).

## Install a pinned version

The Inspector's README says it "provides four ways to inspect a server": web, CLI, TUI and an experimental `mcpdo` connection client. The first three share one `mcp-inspector` binary. Its docs run it with `npx @modelcontextprotocol/inspector`, which resolves the latest release each time it runs. The Inspector's own smoke-testing guide says that is "fine while you are working at a terminal, wrong for CI", and asks you to pin an exact version there.

Add it to the server project as a pinned development dependency instead:

```bash
npm install --save-dev --save-exact @modelcontextprotocol/inspector@2.19.0
npx --no-install mcp-inspector --version
```

```text
2.19.0
```

`npx --no-install` refuses to download anything, so the run uses the copy in `node_modules`. Version 2.19.0 was published to npm on 11 December 2026. It is the v2 line; the README says the older v1 line gets "security fixes only" and is published under the `v1-latest` tag.

**Node version.** 2.19.0 requires Node `^22.23.4 || ^24.22.1 || >=26.12.1`; the v1-to-v2 migration guide says this floor applies since v2.14. Node 24.14.0, which parts 1 and 2 of the series used, is below it. The guide warns that npm "only _warns_ about an `engines` mismatch", so check `node -v` first. The runs on this page used Node 26.13.0 for the Inspector (24.22.1 or later on the 24 line also qualifies). The library server is started with whatever `node` is on the path.

## The web UI

Start the Inspector with the command that starts your server:

```bash
npx --no-install mcp-inspector node src/stdio.ts
```

```text
Starting MCP inspector...

MCP Inspector Web is up and running at:
   http://127.0.0.1:6274?MCP_INSPECTOR_API_TOKEN=<token>

   Sandbox (MCP Apps): http://127.0.0.1:6275/sandbox

   Webhook receiver (Events): http://127.0.0.1:6274/webhooks/events

   Auth token: <token>

   Secrets: OS keychain
```

The token is random for each launch (shown here as `<token>`). It opens the printed URL in your browser unless you set `MCP_AUTO_OPEN_ENABLED=false`. Two security details from its docs:

- **A token guards the backend.** The web client's docs say the Node server behind the page "guards every `/api/*` route with a per-launch token, because it can spawn processes on your machine". Open the printed URL rather than typing `localhost:6274`.
- **It listens on loopback only.** The web README says it binds `127.0.0.1` by default and "refuses an all-interfaces host" unless `DANGEROUSLY_BIND_ALL_INTERFACES=true` is set.

The tabs you see depend on the server's capabilities. The ones that matter for the library server, from the docs' tab table:

| Tab | What you do there |
|---|---|
| **Tools** | Browse schemas, fill arguments, call, inspect results |
| **Resources** | Browse, read, and subscribe to resources |
| **Prompts** | List prompts, supply arguments, preview generated messages |
| **Protocol** | Read the JSON-RPC transcript: requests, responses, notifications |
| **Console** | Read the stdio server process's stderr |

The Tools tab renders a tool's input schema as a form, so it is a quick way to see whether your argument descriptions make sense to a reader. The Prompts tab, in the docs' words, "renders the generated messages for the arguments you supply, which is the fastest way to confirm a prompt produces what you intended". The Protocol tab shows what a client would see, including errors.

The web UI is for looking. For a check you run on every commit, use the CLI.

## The CLI: one call per run

The CLI connects, runs one `--method`, prints the result and disconnects. Put the server command first and the Inspector's options after it:

```bash
npx --no-install mcp-inspector --cli node src/stdio.ts \
  --method tools/call --tool-name search_books --tool-arg query=quist --tool-arg limit=1
```

```text
library MCP server on stdio
{
  "content": [
    {
      "type": "text",
      "text": "{\"books\":[{\"id\":\"bk-001\",\"title\":\"Rivers of Glass\",\"author\":\"Mara Quist\",\"available\":true}]}"
    }
  ],
  "structuredContent": {
    "books": [
      {
        "id": "bk-001",
        "title": "Rivers of Glass",
        "author": "Mara Quist",
        "available": true
      }
    ]
  }
}
```

The first line is the server's own banner on stderr. The methods you will use most:

| Method | Extra options |
|---|---|
| `initialize` | None: a connect-only probe |
| `tools/list`, `resources/list`, `resources/templates/list`, `prompts/list` | None |
| `tools/call` | `--tool-name`, then `--tool-arg key=value` (repeatable) or `--tool-args-json '{...}'` |
| `resources/read` | `--uri` |
| `prompts/get` | `--prompt-name`, then `--prompt-args key=value` (repeatable) |

`--tool-arg` values are typed by the tool's input schema: the CLI README says a property declared as a string "gets the text as typed", and number or boolean properties are parsed as JSON. `limit=1` above arrived as the number 1. Prompt arguments are always sent as strings.

Two options make the output fit for scripts. `--format json` prints one JSON object, `{"result": ...}`, with "no banners". `--quiet` drops status lines and, in the README's words, "a stdio server's own stderr".

**Each run is a fresh server.** For a stdio target the CLI starts the server, makes one call and closes the connection. Our server keeps its catalogue in memory, so state does not carry over between runs:

```bash
npx --no-install mcp-inspector --cli node src/stdio.ts --method tools/call --tool-name borrow_book \
  --tool-arg book_id=bk-001 --tool-arg member=li --format json --quiet | jq -c .result.structuredContent
npx --no-install mcp-inspector --cli node src/stdio.ts --method resources/read \
  --uri library://books/bk-001 --format json --quiet | jq -r '.result.contents[0].text'
```

```text
{"book_id":"bk-001","borrower":"li"}
{"id":"bk-001","title":"Rivers of Glass","author":"Mara Quist","available":true}
```

The book shows as available again because the second run started a new process. Test a sequence of calls in process instead, as the series' test files do.

## Pick the protocol era

The 2026-07-28 revision of MCP replaced the `initialize` handshake with per-request metadata and `server/discover` ([MCP lifecycle](/learn/mcp/mcp-lifecycle-and-capabilities) shows both). The Inspector calls this the protocol era, and its default is `legacy`: "Plain `initialize`, no probing at all." The other values are `auto` (probe `server/discover` first, then fall back) and `modern`: "Pin exactly `2026-07-28`. No fallback, so a non-modern server fails loudly."

```bash
npx --no-install mcp-inspector --cli node src/stdio.ts --method initialize --format json --quiet
npx --no-install mcp-inspector --cli node src/stdio.ts --protocol-era modern --method initialize --format json --quiet
```

```text
{"result":{"serverInfo":{"name":"library","version":"1.0.0"},"protocolVersion":"2025-11-25","capabilities":{"completions":{},"prompts":{"listChanged":true},"resources":{"listChanged":true},"tools":{"listChanged":true}}}}
{"result":{"serverInfo":{"name":"library","version":"1.0.0"},"protocolVersion":"2026-07-28","capabilities":{"completions":{},"prompts":{"listChanged":true},"resources":{"listChanged":true},"tools":{"listChanged":true}}}}
```

The library server speaks both. A server that should support 2026-07-28 is worth checking with `--protocol-era modern`, since the default would never exercise that path. On a modern connection, 2026-07-28 fields show up in results, such as the cache hints part 2 added:

```bash
npx --no-install mcp-inspector --cli node src/stdio.ts --protocol-era modern \
  --method resources/read --uri library://books/bk-002 --format json --quiet
```

```text
{"result":{"_meta":{"io.modelcontextprotocol/serverInfo":{"name":"library","version":"1.0.0"}},"contents":[{"uri":"library://books/bk-002","mimeType":"application/json","text":"{\"id\":\"bk-002\",\"title\":\"The Salt Road\",\"author\":\"Mara Quist\",\"available\":true}"}],"ttlMs":0,"cacheScope":"private"}}
```

## Exit codes tell you what failed

Each kind of failure has its own exit code, and the CLI writes a one-line error envelope to stderr. Three failures from the library server:

```bash
npx --no-install mcp-inspector --cli node src/stdio.ts --protocol-era modern --method tools/call \
  --tool-name borrow_book --tool-arg book_id=bk-003 --tool-arg member=li --format json --quiet; echo "exit=$?"
npx --no-install mcp-inspector --cli node src/stdio.ts --protocol-era modern --method resources/read \
  --uri library://books/bk-999 --format json --quiet; echo "exit=$?"
npx --no-install mcp-inspector --cli node src/missing.ts --method initialize --format json --quiet; echo "exit=$?"
```

```text
{"result":{"_meta":{"io.modelcontextprotocol/serverInfo":{"name":"library","version":"1.0.0"}},"content":[{"type":"text","text":"bk-003 is already on loan. Search again for an available copy."}],"isError":true}}
{"error":{"code":"tool_is_error","message":"Tool 'borrow_book' returned isError:true."}}
exit=5
{"error":{"code":"server_error","message":"Resource not found: library://books/bk-999","jsonRpcCode":-32602,"jsonRpcData":{"uri":"library://books/bk-999"}}}
exit=5
{"error":{"code":"server_exited","message":"Connection closed"}}
exit=14
```

A tool result with `isError: true` still prints its payload but exits 5, so it cannot pass a shell `&&` chain by accident. The codes you will meet on a local stdio server, from the smoke-testing guide's table (the CLI README has the full list):

| Code | Meaning |
|---|---|
| `0` | Success |
| `1` | The command line was refused, or an unexpected error |
| `5` | The server said no: a tool error (`isError:true`, or the tool was not found), or a JSON-RPC error response |
| `6` | `--strict` found an error-severity schema portability problem |
| `14` | A stdio server never came up: its command could not be spawned, or it exited before answering |

Codes 3 and 4 (authentication, unreachable server) and the rest belong to HTTP servers and other features.

## A smoke test script

The Inspector's guide on smoke-testing describes the pattern: "connect to a server, prove it speaks MCP, prove the one or two things you actually depend on still work, and fail the job when they don't". `scripts/inspect.sh` does that for the library server, with `jq -e` for the assertions. `jq -e` exits non-zero when its result is `false` or `null`, so a failed check stops the script.

```bash
#!/usr/bin/env bash
# inspect.sh: smoke-test the library server with the Inspector CLI. Local stdio server, nothing downloaded.
set -euo pipefail
mcp() { npx --no-install mcp-inspector --cli node src/stdio.ts --protocol-era modern "$@" --format json --quiet; }
expect_exit() { # expect_exit <code> <label> <inspector args...>: the call must fail with this exit code
  local want=$1 label=$2 status=0; shift 2
  mcp "$@" > /dev/null 2>&1 || status=$?
  [ "$status" -eq "$want" ] || { echo "FAIL $label: exit $status, want $want"; exit 1; }
  echo "ok   $label (exit $status)"
}

mcp --method initialize | jq -e '.result.protocolVersion == "2026-07-28"' > /dev/null
echo "ok   speaks 2026-07-28"

mcp --method tools/list \
  | jq -e '[.result.tools[].name] == ["search_books","borrow_book","return_book"]' > /dev/null
echo "ok   three tools"

mcp --method tools/call --tool-name search_books --tool-arg query=salt \
  | jq -e '.result.structuredContent.books[0].id == "bk-002"' > /dev/null
echo "ok   search_books finds bk-002"

mcp --method resources/read --uri library://policy \
  | jq -e '.result.cacheScope == "public" and (.result.contents[0].text | startswith("# Loan rules"))' > /dev/null
echo "ok   policy resource, public cache hint"

mcp --method prompts/get --prompt-name find_a_book --prompt-args member=li --prompt-args topic=rivers \
  | jq -e '[.result.messages[].content.type] == ["resource","text"]' > /dev/null
echo "ok   find_a_book embeds the policy"

expect_exit 5 "book on loan is a tool error" --method tools/call --tool-name borrow_book \
  --tool-arg book_id=bk-003 --tool-arg member=li
expect_exit 5 "unknown resource is refused" --method resources/read --uri library://books/bk-999
```

```bash
export MCP_STORAGE_DIR="$(mktemp -d)"
export MCP_INSPECTOR_OAUTH_STATE_PATH="$MCP_STORAGE_DIR/oauth.json"
./scripts/inspect.sh
```

```text
ok   speaks 2026-07-28
ok   three tools
ok   search_books finds bk-002
ok   policy resource, public cache hint
ok   find_a_book embeds the policy
ok   book on loan is a tool error (exit 5)
ok   unknown resource is refused (exit 5)
```

Notes on the script:

- **Only safe calls.** The guide advises a tool "safe to call repeatedly: read-only, idempotent, and cheap". `borrow_book` is called here only on a book already on loan, so it changes nothing, and every run starts a fresh in-memory catalogue anyway. Against a server with real data, keep write tools out of the smoke test.
- **Failures are checked too.** The last two lines require exit 5. The guide puts it as "assert the *failure*, not the success" for requests a server must refuse.
- **`pipefail` is on.** Without it, a failing CLI on the left of `| jq` would be ignored.
- **A scratch storage directory.** The CLI looks for OAuth state in `<MCP_STORAGE_DIR>/oauth.json`, by default `~/.mcp-inspector/storage/oauth.json`. A stdio server with no OAuth needs none of it, and a temporary directory keeps the run from touching a developer's real state. The guide warns that "`MCP_STORAGE_DIR` alone is not isolation": `MCP_INSPECTOR_OAUTH_STATE_PATH` is checked first, and an inherited value "silently wins", so the run block sets both.

## Check schema portability

`--strict` with `tools/list` reports tool schemas that are valid JSON Schema but may be refused by some clients:

```bash
npx --no-install mcp-inspector --cli node src/stdio.ts --method tools/list --strict --format json --quiet > /dev/null
```

On the library server it printed two warnings and ended with:

```text
0 errors, 2 warnings across 2 tools.
```

Both warnings were about `borrower` in the output schemas of `borrow_book` and `return_book`: zod's `.nullable()` became `"type": ["string", "null"]`. The report calls an array `type` "legal JSON Schema" that is "less portable", and suggests `anyOf` branches with one `type` each. Warnings exit 0; only error-severity findings exit 6.

## Other things the CLI can do

These exist in 2.19.0; see the CLI README before relying on them:

- **`--tui`** opens an interactive terminal UI, for when there is no browser.
- **`--config ./mcp.json --server name`** reads a server from a config file, so scripts carry no command lines.
- **`--load`** calls one tool repeatedly and concurrently and prints a latency and error-rate summary.
- **HTTP servers** take `--transport http --server-url <url>`. For CI against a server that needs OAuth, the guide says to use `--stored-auth-only` so the CLI never waits for a browser login.

## Further reading

- [MCP Inspector](https://modelcontextprotocol.io/docs/tools/inspector), with its [web client](https://modelcontextprotocol.io/docs/2026-07-28/tools/inspector/web) and [protocol eras](https://modelcontextprotocol.io/docs/2026-07-28/tools/inspector/protocol-eras) pages (MCP documentation)
- [Inspector README](https://github.com/modelcontextprotocol/inspector/blob/2.19.0/README.md), [CLI README](https://github.com/modelcontextprotocol/inspector/blob/2.19.0/clients/cli/README.md) and [Smoke-testing an MCP server from the shell](https://github.com/modelcontextprotocol/inspector/blob/2.19.0/docs/cli-smoke-testing.md) (GitHub, modelcontextprotocol, tag 2.19.0)
- [v1 to v2 migration guide](https://github.com/modelcontextprotocol/inspector/blob/2.19.0/docs/v1-to-v2-migration.md) (GitHub, modelcontextprotocol): flags and exit codes that changed
- Related guides: [Add resources and prompts to an MCP server](/learn/mcp-servers/mcp-server-resources-and-prompts), [Build an MCP server in TypeScript](/learn/mcp-servers/build-mcp-server-typescript), [MCP server shows no tools](/learn/troubleshooting/mcp-server-shows-no-tools), [MCP error -32000: connection closed](/learn/troubleshooting/mcp-error-32000-connection-closed)
