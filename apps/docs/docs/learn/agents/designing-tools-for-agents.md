---
title: "Designing tools for agents: names, schemas, errors"
sidebarTitle: "Designing tools for agents"
description: "A model picks a tool from its name, description and schema alone. How to write tool definitions agents use well: one job each, typed inputs, safe retries."
level: intermediate
about: mcp-tool
related: [mcp-tool, tool-calling, write-tool, tool-annotations, idempotency, structured-tool-output]
---

# Designing tools for agents

Everything a model knows about a tool is its name, its description and its input schema; the implementation is invisible to it. A tool definition is therefore documentation with one reader, the model, and an unclear one gets called at the wrong moment with the wrong arguments. Four habits prevent most of that: one job per tool, reads separate from writes, writes that tolerate repeats, and error messages that explain how to recover.

## What the model sees

When an agent starts, the runtime sends the model a list of definitions. For an <Term id="mcp-tool">MCP tool</Term> that is the `name`, the `description` and the `inputSchema` (a JSON Schema) from the server's `tools/list` answer. The model reads them on every call of the [agent loop](/learn/agents/agent-loop-in-code) and decides whether to call one, which one, and with what arguments.

Nothing else reaches it. Not the tool's source, not its README, not the comment above the function that says "never call this with an empty filter". If the model needs to know it, it goes in the definition.

## A hard tool and a good one

Here is a tool that is hard to use well:

```json
{
  "name": "billing",
  "description": "Billing operations.",
  "inputSchema": {
    "type": "object",
    "properties": {
      "action": { "type": "string" },
      "data": { "type": "string" }
    }
  }
}
```

Nothing here tells the model when to reach for `billing` or what comes back. Both arguments are untyped strings, and the `action` field multiplexes several operations whose names the model has to invent. Is it `get`, `lookup` or `read`? Is `data` an invoice number or a JSON string?

Split out a single operation and describe it properly:

```json
{
  "name": "get_invoice",
  "description": "Fetch one invoice by number. Call it before answering any question about a charge. Returns amount, due date, status and line items.",
  "inputSchema": {
    "type": "object",
    "properties": {
      "invoice_id": {
        "type": "string",
        "pattern": "^INV-[0-9]{6}$",
        "description": "The invoice number, like INV-204518"
      }
    },
    "required": ["invoice_id"],
    "additionalProperties": false
  }
}
```

- **Verb plus object.** `get_invoice` states its effect, and sits unambiguously next to `issue_credit` in a trace.
- **The description covers purpose, trigger and output.** Lead with the purpose; some runtimes truncate long descriptions.
- **The input is constrained.** A single required argument, a pattern, and a human-readable example leave few ways to get the call wrong, and a server that validates the schema can reject a bad call before it touches anything.

## Habit 1: one job per tool

Narrow tools are easier to choose between and easier to govern. `get_invoice`, `list_invoices` and `issue_credit` each do one recognisable thing. A `billing` tool with an `action` field hides three tools behind one name, and everything you do per tool becomes harder:

- You cannot allow the lookup and require approval for the credit, because they are the same tool.
- A trace that says "called `billing`" tells you nothing until you read the arguments.
- Usage counts per tool are meaningless.

Small does not mean tiny. A tool should match one thing a person would ask for. If every task needs `get_customer` followed by `get_customer_address`, one `get_customer` that returns the address is better: fewer steps, fewer tokens, fewer chances to stop halfway.

Fewer, sharper tools also help the model choose. Each definition is sent on every model call, and a long list of overlapping tools leads to wrong picks ([too many tools](/learn/agents/too-many-tools)).

## Habit 2: keep reads apart from writes

A read fetches. A <Term id="write-tool">write tool</Term> changes something: it sends, creates, updates, deletes, pays or deploys. Keep them in separate tools, and say which is which.

Reads are cheap to allow. Writes are where approvals, limits and logging earn their keep. If a tool both reads and writes depending on an argument, every call has to be treated as a write, and the reads get slowed down by approvals they never needed.

MCP lets a server describe this with <Term id="tool-annotations">tool annotations</Term>: `readOnlyHint`, `destructiveHint`, `idempotentHint` and `openWorldHint`. Set them honestly on servers you write. On servers you call, remember the spec's own warning that clients must treat them as untrusted unless the server is trusted, and classify tools yourself ([tool annotations](/learn/mcp/tool-annotations)).

## Habit 3: make writes safe to repeat

Calls get repeated: a model tries again, a connection drops before the reply arrives. A client without an answer cannot tell whether the call took effect. If it sends the call again, a customer can be credited twice.

Design writes so that a repeat is harmless:

- **Accept an idempotency key.** The caller sends a unique key with the request. The tool remembers the keys it has seen, and a repeated key returns the first result instead of acting again. See <Term id="idempotency">idempotency</Term>.
- **Prefer "set" to "add".** `set_status(invoice, "paid")` is safe to repeat; `increment_counter` is not.
- **Check before acting.** A credit tool can refuse a second credit against the same invoice and say so.

Once a write is idempotent, say so: `idempotentHint: true` tells a client it may send the call again after a timeout.

## Habit 4: errors that explain how to recover

Error results go back into the conversation like any other result. "Failed" gives the model nothing to work with. "No invoice INV-20451. Invoice numbers are INV- followed by six digits, like INV-204518." lets it correct the next call.

A useful error says:

- **what was wrong**, naming the argument;
- **what a valid value looks like**, or which tool to call first;
- **whether retrying can help.** "Rate limited, try again in 30 seconds" and "Permission denied" call for different next steps.

MCP separates two kinds of failure. A protocol error (an unknown tool, a malformed request) is a JSON-RPC error for the client. A tool that ran and failed answers a normal result with `isError: true` and a message in its content, so the model sees it. Business errors belong in the second kind.

Keep results small too. A tool that returns a whole table puts all of it into every later model call of the run. Return the fields the task needs, and offer a way to ask for more. When the shape matters, add an `outputSchema` and return <Term id="structured-tool-output">structured output</Term>.

## A checklist for one tool

- The name is verb plus object, unique among the agent's tools.
- The description gives purpose, when to call it and what it returns, purpose first.
- Every argument has a type and a description; required arguments are marked; formats come with an example.
- It does one job. It reads or it writes, not both.
- A write is safe to repeat, and says so.
- Errors name the problem and the fix.
- Results hold what the task needs and no more.

## Designing tools for L2M agents

In L2M, an agent's tools come from MCP Tool nodes (tools from an MCP server) and [Workflow Tool](/runtime/workflow-tool) nodes (another workflow as one tool) on its `tool` port. A few things the runtime does shape how you write definitions:

- **Definitions are compacted before the model sees them.** A tool's description is cut to 280 characters. Each input schema keeps at most 8 top-level arguments, and for each one only its type, a description cut to 120 characters, whether it is required, and up to 10 enum values. Keywords such as `pattern`, `format` and `additionalProperties`, and the inner structure of nested objects, are not sent. So put the format in the argument's description too ("The invoice number, like INV-204518"), keep arguments flat and few, and lead the tool's description with what matters. Your server still receives the call and can check it against the full schema.
- **Missing required arguments come back as an error the model can fix.** Before calling the server, the runtime checks that every required argument is there; if not, the model gets a result naming the missing ones and asking it to call again. A call to a tool that does not exist gets the list of tools that do.
- **Reads and writes are classified per tool.** An admin can mark a tool read-only or write on the MCP server's Tools table, and that mark wins over the server's `readOnlyHint`. A tool with neither counts as a write tool ([read-only classification](/product/mcp-tool-policy#read-only-classification)). Optional features build on it: approval before write tools, and the **No write tools** switch.
- **Only safe tools are sent again.** When a connection breaks before an answer arrives, the MCP client sends the call again only for a tool that is read-only or idempotent, by an admin's mark or the server's `readOnlyHint` or `idempotentHint`. Any other call fails as `outcome_unknown` instead of risking a second write ([the safe re-send rule](/product/mcp-2026-07-28#the-safe-re-send-rule)).
- **Workflow tools take their definition from the child workflow.** An Expose as MCP Tool trigger gives the name, description and input schema; the node's **Tool name** and **Description for the model** override them, and the panel previews what the agent will see.
- **Changes are visible.** The [MCP server registry](/product/mcp-server-registry) keeps a history of each server's tool schemas and flags changes that could break callers, so a rewritten description does not slip in unnoticed.

## Further reading

- [MCP specification 2025-11-25: Tools](https://modelcontextprotocol.io/specification/2025-11-25/server/tools) (modelcontextprotocol.io): tool definitions, annotations, `isError` and output schemas
- [Building effective agents](https://www.anthropic.com/engineering/building-effective-agents) (Anthropic engineering): Appendix 2, "Prompt engineering your tools"
- [Writing tools for agents](https://www.anthropic.com/engineering/writing-tools-for-agents) (Anthropic engineering)
- Related guides: [Too many tools](/learn/agents/too-many-tools), [Tool annotations](/learn/mcp/tool-annotations), [Testing MCP tool calls](/learn/testing/testing-mcp-tools), [Build a minimal MCP server](/learn/mcp-servers/build-a-minimal-mcp-server)
- Errors: [Model won't call tools](/learn/troubleshooting/model-does-not-call-tools), [Invalid params (-32602)](/learn/troubleshooting/json-rpc-32602-invalid-params)
