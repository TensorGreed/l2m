---
title: "MCP nodes: config fields and defaults"
description: "Reference for the 1 node in the L2M MCP category, with every config field and default."
---

<!--
  Generated from packages/shared/src/definitions.ts.
  DO NOT EDIT BY HAND — run `pnpm --filter @ai-orchestrator/docs gen:nodes`
  (or `pnpm docs:build`) to regenerate.
-->

# MCP nodes

Model Context Protocol clients and the workflow-as-MCP-tool exposure node.

1 node.

Fields that take <span v-pre>`{{ }}`</span> templates (prompts, URLs, bodies, values) read the steps connected straight into the node; [Templates and expressions](/runtime/templates-and-expressions) covers reading earlier steps with `results`.

---
### `mcp_tool` — MCP Tool

Uses an MCP server's tools: on an agent's tool port the agent picks which to call; as a step it calls one tool directly.

**Config fields**

| Field | Type | Required | Values |
|---|---|---|---|
| `serverId` | `string` | no | — |
| `registryServerId` | `string` | no | — |
| `operation` | `string` | no | `call_tool` \| `read_resource` |
| `resourceUri` | `string` | no | — |
| `toolName` | `string` | yes | — |
| `argsTemplate` | `string` | no | — |
| `argValues` | `object` | no | — |
| `connection` | `object` | no | — |

**Outputs**

| Field | What it holds |
|---|---|
| `tool_output` | What the tool returned. |
| `structured` | The tool's structured result, when it has an output schema. |
| `content` | The tool's content blocks. |
| `tool_name` | The tool that was called. |
| `output_schema_warning` | Servers before MCP 2025-11-25: why the output schema could not be used, so the result was not checked. |

**Example config**

```json
{
  "serverId": "mock-mcp",
  "toolName": "get_current_time",
  "argsTemplate": "{\"tz\":\"UTC\"}",
  "connection": {
    "endpoint": "http://127.0.0.1:7001/mcp",
    "transport": "http_streamable",
    "timeoutMs": 120000,
    "authType": "none"
  }
}
```
