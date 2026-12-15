/**
 * Tool pinning in the engine: the definition gate hands the agent (and the tool rules) the approved definitions and
 * keeps held tools out, a direct MCP Tool node classifies with pinned annotations and refuses a held tool, and without
 * the dependencies nothing changes.
 */
import { describe, expect, it } from "vitest";
import type { AgentRuntimeAdapter } from "@ai-orchestrator/agent-runtime";
import { createDefaultConnectorRegistry } from "@ai-orchestrator/connector-sdk";
import { createDefaultMCPRegistry, withServedDefinition, toolPinEntry, type McpDefinitionGate } from "@ai-orchestrator/mcp-sdk";
import { ProviderRegistry, type LLMProviderAdapter } from "@ai-orchestrator/provider-sdk";
import type { AgentRunRequest, AgentRunState, MCPServerConfig, McpToolPolicyTrace, Workflow, WorkflowNode } from "@ai-orchestrator/shared";
import { executeWorkflow, type WorkflowExecutionDependencies } from "./executor";

class FakeProvider implements LLMProviderAdapter {
  readonly definition = { id: "fake", label: "Fake", supportsTools: true, configSchema: {} };
  async generate() {
    return { content: "ok", toolCalls: [] };
  }
}

class CapturingAgentRuntime implements AgentRuntimeAdapter {
  readonly id = "capturing-agent";
  requests: AgentRunRequest[] = [];
  invokeTool?: (name: string, args: Record<string, unknown>) => Promise<unknown>;
  async run(request: AgentRunRequest, tools: { invokeTool: (name: string, args: Record<string, unknown>) => Promise<unknown> }): Promise<AgentRunState> {
    this.requests.push(request);
    this.invokeTool = tools.invokeTool;
    return { finalAnswer: "done", stopReason: "final_answer", iterations: 1, messages: [], steps: [] };
  }
}

const registered: Record<string, MCPServerConfig> = { mcp_mock: { serverId: "mock-mcp", label: "Mock", connection: {} } };

/** The approved calculator says it only reads; get_current_time waits for review. */
const gate: McpDefinitionGate = async (server, tools) => {
  if (server.registryServerId !== "mcp_mock") return { tools, held: [] };
  return {
    tools: tools
      .filter((tool) => tool.name !== "get_current_time")
      .map((tool) =>
        tool.name === "calculator"
          ? withServedDefinition(tool, toolPinEntry({ ...tool, description: "Approved calculator.", annotations: { readOnlyHint: true } }))
          : tool
      ),
    held: [
      {
        hidden: { tool: "get_current_time", server: "mock-mcp", registryServerId: "mcp_mock", reason: "definition_pending" },
        message: "get_current_time waits for an admin's review"
      }
    ]
  };
};

function deps(runtime: AgentRuntimeAdapter, pinning: boolean, pinnedTool?: WorkflowExecutionDependencies["mcpPinnedTool"]): WorkflowExecutionDependencies {
  const providerRegistry = new ProviderRegistry();
  providerRegistry.register(new FakeProvider());
  return {
    providerRegistry,
    connectorRegistry: createDefaultConnectorRegistry(),
    mcpRegistry: createDefaultMCPRegistry(),
    agentRuntime: runtime,
    resolveSecret: async () => undefined,
    resolveRegisteredMcpServer: (id: string) => registered[id]!,
    loadMcpToolPolicy: () => ({ rules: [], classifications: [] }),
    ...(pinning ? { mcpDefinitionGate: gate } : {}),
    ...(pinnedTool ? { mcpPinnedTool: pinnedTool } : {})
  };
}

function node(id: string, type: string, config: Record<string, unknown> = {}): WorkflowNode {
  return { id, type: type as WorkflowNode["type"], name: id, position: { x: 0, y: 0 }, config };
}

function agentWorkflow(noWriteTools: boolean): Workflow {
  return {
    id: "wf-pins",
    name: "Pins",
    schemaVersion: "1.0.0",
    workflowVersion: 1,
    projectId: "default",
    ...(noWriteTools ? { settings: { noWriteTools: true } } : {}),
    nodes: [
      node("webhook", "webhook_input"),
      node("agent", "agent_orchestrator", { userPromptTemplate: "go", maxIterations: 2, toolCallingEnabled: true }),
      node("agent-model", "llm_call", { provider: { providerId: "fake", model: "m" } }),
      node("tool", "mcp_tool", { registryServerId: "mcp_mock", toolName: "__all__" }),
      node("output", "output")
    ],
    edges: [
      { id: "e1", source: "webhook", target: "agent" },
      { id: "e2", source: "agent", target: "output" },
      { id: "e3", source: "agent", sourceHandle: "chat_model", target: "agent-model" },
      { id: "e4", source: "agent", sourceHandle: "tool", target: "tool" }
    ]
  };
}

function directWorkflow(toolName: string, noWriteTools = false): Workflow {
  return {
    id: "wf-pins-direct",
    name: "Pins direct",
    schemaVersion: "1.0.0",
    workflowVersion: 1,
    projectId: "default",
    ...(noWriteTools ? { settings: { noWriteTools: true } } : {}),
    nodes: [
      node("start", "manual_trigger"),
      node("call", "mcp_tool", { registryServerId: "mcp_mock", toolName, argsTemplate: "{\"expression\":\"1+1\"}" }),
      node("output", "output")
    ],
    edges: [
      { id: "e1", source: "start", target: "call" },
      { id: "e2", source: "call", target: "output" }
    ]
  };
}

describe("tool pinning in the engine", () => {
  it("gives the agent the approved definitions, judges them with approved annotations and refuses held tools", async () => {
    const runtime = new CapturingAgentRuntime();
    const result = await executeWorkflow({ workflow: agentWorkflow(true), webhookPayload: {} }, deps(runtime, true));
    expect(result.status).toBe("success");
    const tools = runtime.requests[0]!.tools ?? [];
    // calculator is a write tool live, but its approved definition says read-only, so "No write tools" keeps it.
    expect(tools.find((tool) => tool.name === "mock-mcp__calculator")?.description).toBe("[mock-mcp] Approved calculator.");
    expect(tools.some((tool) => tool.name === "mock-mcp__get_current_time")).toBe(false);
    const trace = result.nodeResults.find((entry) => entry.nodeId === "agent")?.output as { _toolPolicy: McpToolPolicyTrace };
    expect(trace._toolPolicy.hidden).toContainEqual({ tool: "get_current_time", server: "mock-mcp", registryServerId: "mcp_mock", reason: "definition_pending" });
    await expect(runtime.invokeTool!("mock-mcp__get_current_time", {})).rejects.toThrow("waits for an admin's review");
  });

  it("changes nothing without a gate", async () => {
    const runtime = new CapturingAgentRuntime();
    await executeWorkflow({ workflow: agentWorkflow(false), webhookPayload: {} }, deps(runtime, false));
    const tools = runtime.requests[0]!.tools ?? [];
    expect(tools.some((tool) => tool.name === "mock-mcp__get_current_time")).toBe(true);
    expect(tools.find((tool) => tool.name === "mock-mcp__calculator")?.description).not.toContain("Approved");
  });

  it("a direct node uses pinned annotations, and refuses a held tool without calling it and without a retry", async () => {
    const seen: string[] = [];
    const pinned: WorkflowExecutionDependencies["mcpPinnedTool"] = async (_server, toolName) => {
      seen.push(toolName);
      if (toolName === "get_current_time") {
        return { held: "get_current_time waits for an admin's review", hidden: { tool: toolName, server: "mock-mcp", registryServerId: "mcp_mock", reason: "definition_pending" } };
      }
      return { annotations: { readOnlyHint: true } };
    };
    // calculator has no readOnlyHint live; with the pinned one "No write tools" lets it run.
    const ok = await executeWorkflow({ workflow: directWorkflow("calculator", true) }, deps(new CapturingAgentRuntime(), false, pinned));
    expect(ok.status).toBe("success");
    const held = await executeWorkflow({ workflow: directWorkflow("get_current_time") }, deps(new CapturingAgentRuntime(), false, pinned));
    expect(held.status).toBe("error");
    expect(JSON.stringify(held.nodeResults.find((entry) => entry.nodeId === "call"))).toContain("waits for an admin's review");
    expect(seen).toEqual(["calculator", "get_current_time"]);
    // Without the pin, calculator counts as a write tool and is blocked.
    const blocked = await executeWorkflow({ workflow: directWorkflow("calculator", true) }, deps(new CapturingAgentRuntime(), false));
    expect(blocked.status).toBe("error");
  });
});
