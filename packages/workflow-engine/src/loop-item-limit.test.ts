import { describe, expect, it } from "vitest";
import { DefaultAgentRuntime } from "@ai-orchestrator/agent-runtime";
import { createDefaultConnectorRegistry } from "@ai-orchestrator/connector-sdk";
import { createDefaultMCPRegistry } from "@ai-orchestrator/mcp-sdk";
import { ProviderRegistry } from "@ai-orchestrator/provider-sdk";
import type { Workflow, WorkflowEdge, WorkflowExecutionResult, WorkflowExecutionState, WorkflowNode } from "@ai-orchestrator/shared";
import { executeWorkflow, resumeWorkflowExecution, type WorkflowExecutionDependencies } from "./executor";
import { IN_PROCESS_CODE_SANDBOX } from "./code-sandbox";

/**
 * A Loop runs at most Max Iterations items. It used to drop the rest silently: `count` showed only the passes that
 * ran. Its output now says when items were left out (`truncated`, `totalItems`, `skippedItems`), its run data has a
 * warning, and **When there are more items** can fail the node instead.
 */

function deps(paused: WorkflowExecutionState[] = []): WorkflowExecutionDependencies {
  return {
    providerRegistry: new ProviderRegistry(),
    connectorRegistry: createDefaultConnectorRegistry(),
    mcpRegistry: createDefaultMCPRegistry(),
    agentRuntime: new DefaultAgentRuntime(),
    resolveSecret: async () => undefined,
    codeSandbox: IN_PROCESS_CODE_SANDBOX,
    persistPausedExecution: async (input) => {
      paused.push(JSON.parse(JSON.stringify(input.state)) as WorkflowExecutionState);
    }
  };
}

function node(id: string, type: string, config: Record<string, unknown> = {}): WorkflowNode {
  return { id, type, name: id, position: { x: 0, y: 0 }, config } as WorkflowNode;
}

function edge(source: string, target: string): WorkflowEdge {
  return { id: `${source}-${target}`, source, target };
}

function loopFlow(loopConfig: Record<string, unknown>, xs: string, body: WorkflowNode[] = [node("double", "set_node", { assignments: [{ key: "y", valueTemplate: "{{x}}", type: "auto" }] })]): Workflow {
  return {
    id: "wf-loop-limit",
    name: "Loop limit",
    schemaVersion: "1.0.0",
    workflowVersion: 1,
    nodes: [
      node("src", "set_node", { assignments: [{ key: "xs", valueTemplate: xs, type: "json" }] }),
      node("loop", "loop_node", { inputKey: "xs", itemVariable: "x", ...loopConfig }),
      ...body
    ],
    edges: [edge("src", "loop"), ...body.map((child) => edge("loop", child.id))]
  };
}

function loopResult(result: WorkflowExecutionResult, nodeId = "loop") {
  const entries = result.nodeResults.filter((entry) => entry.nodeId === nodeId);
  return entries[entries.length - 1]!;
}

describe("Loop / ForEach item limit", () => {
  it("says how many items it left out, with a warning, when the list is longer than Max Iterations", async () => {
    const result = await executeWorkflow({ workflow: loopFlow({ maxIterations: 3 }, "[1,2,3,4,5]") }, deps());
    expect(result.status).toBe("success");
    const loop = loopResult(result);
    expect(loop.output).toMatchObject({ count: 3, truncated: true, totalItems: 5, skippedItems: 2 });
    expect(loop.warnings).toEqual([expect.stringContaining("Max Iterations (3)")]);
    expect(loop.warnings![0]).toContain("ran 3 of 5 items");
    expect(result.nodeResults.filter((entry) => entry.nodeId === "double")).toHaveLength(3);
  });

  it("adds nothing when every item runs", async () => {
    const result = await executeWorkflow({ workflow: loopFlow({ maxIterations: 3 }, "[1,2,3]") }, deps());
    const loop = loopResult(result);
    expect(loop.output).not.toHaveProperty("truncated");
    expect(loop.output).not.toHaveProperty("totalItems");
    expect(loop.output).not.toHaveProperty("skippedItems");
    expect(loop.warnings).toBeUndefined();
  });

  it("fails before any pass when set to fail on more items", async () => {
    const result = await executeWorkflow({ workflow: loopFlow({ maxIterations: 3, onItemLimit: "fail" }, "[1,2,3,4,5]") }, deps());
    expect(result.status).toBe("error");
    const loop = loopResult(result);
    expect(loop.status).toBe("error");
    expect(loop.error).toContain("5 items");
    expect(loop.error).toContain("Max Iterations (3)");
    expect(result.nodeResults.filter((entry) => entry.nodeId === "double" && entry.status === "success")).toHaveLength(0);
  });

  it("with fail, a list within the limit runs as usual", async () => {
    const result = await executeWorkflow({ workflow: loopFlow({ maxIterations: 3, onItemLimit: "fail" }, "[1,2,3]") }, deps());
    expect(result.status).toBe("success");
    expect(loopResult(result).output).toMatchObject({ count: 3 });
  });

  it("a Loop inside a Loop body reports its own left-out items", async () => {
    const workflow: Workflow = {
      id: "wf-loop-limit-nested",
      name: "Nested loop limit",
      schemaVersion: "1.0.0",
      workflowVersion: 1,
      nodes: [
        node("src", "set_node", { assignments: [{ key: "xs", valueTemplate: "[[1,2,3],[4,5]]", type: "json" }] }),
        node("outer", "loop_node", { inputKey: "xs", itemVariable: "row" }),
        node("inner", "loop_node", { inputKey: "row", itemVariable: "x", maxIterations: 2 }),
        node("leaf", "set_node", { assignments: [{ key: "y", valueTemplate: "{{x}}", type: "auto" }] })
      ],
      edges: [edge("src", "outer"), edge("outer", "inner"), edge("inner", "leaf")]
    };
    const result = await executeWorkflow({ workflow }, deps());
    expect(result.status).toBe("success");
    const inner = result.nodeResults.filter((entry) => entry.nodeId === "inner");
    expect(inner.map((entry) => (entry.output as Record<string, unknown>).truncated)).toEqual([true, undefined]);
    expect(inner[0]!.warnings).toEqual([expect.stringContaining("ran 2 of 3 items")]);
    expect(inner[1]!.warnings).toBeUndefined();
  });

  it("keeps the full count across an approval pause in the body", async () => {
    const paused: WorkflowExecutionState[] = [];
    const workflow = loopFlow({ maxIterations: 2 }, "[1,2,3,4]", [node("ask", "human_approval", { approvalMessage: "Ok {{x}}?", timeoutMinutes: 30 })]);
    let result = await executeWorkflow({ workflow, executionId: "exec-loop-limit" }, deps(paused));
    for (let i = 0; i < 2 && result.status === "waiting_approval"; i += 1) {
      result = await resumeWorkflowExecution({ executionId: "exec-loop-limit", state: paused[paused.length - 1]!, decision: "approve", actedBy: "lead@example.com" }, deps(paused));
    }
    expect(result.status).toBe("success");
    const loop = loopResult(result);
    expect(loop.output).toMatchObject({ count: 2, truncated: true, totalItems: 4, skippedItems: 2 });
    expect(loop.warnings).toEqual([expect.stringContaining("ran 2 of 4 items")]);
  });

  it("with fail, the Loop's Error output runs with the error", async () => {
    const workflow = loopFlow({ maxIterations: 2, onItemLimit: "fail", onError: "branch" }, "[1,2,3]");
    workflow.nodes.push(node("handler", "set_node", { assignments: [{ key: "handled", valueTemplate: "{{error}}", type: "auto" }] }));
    workflow.edges.push({ id: "loop-error-handler", source: "loop", target: "handler", sourceHandle: "error" });
    const result = await executeWorkflow({ workflow }, deps());
    expect(result.status).toBe("success");
    const handler = loopResult(result, "handler");
    expect(handler.status).toBe("success");
    expect(JSON.stringify(handler.output)).toContain("Max Iterations (2)");
    expect(result.nodeResults.filter((entry) => entry.nodeId === "double" && entry.status === "success")).toHaveLength(0);
  });

  it("keeps an inner Loop's full count across an approval pause in its body", async () => {
    const paused: WorkflowExecutionState[] = [];
    const workflow: Workflow = {
      id: "wf-loop-limit-inner-pause",
      name: "Inner loop pause",
      schemaVersion: "1.0.0",
      workflowVersion: 1,
      nodes: [
        node("src", "set_node", { assignments: [{ key: "xs", valueTemplate: "[[1,2,3]]", type: "json" }] }),
        node("outer", "loop_node", { inputKey: "xs", itemVariable: "row" }),
        node("inner", "loop_node", { inputKey: "row", itemVariable: "x", maxIterations: 2 }),
        node("ask", "human_approval", { approvalMessage: "Ok {{x}}?", timeoutMinutes: 30 })
      ],
      edges: [edge("src", "outer"), edge("outer", "inner"), edge("inner", "ask")]
    };
    let result = await executeWorkflow({ workflow, executionId: "exec-loop-limit-inner" }, deps(paused));
    for (let i = 0; i < 3 && result.status === "waiting_approval"; i += 1) {
      result = await resumeWorkflowExecution({ executionId: "exec-loop-limit-inner", state: paused[paused.length - 1]!, decision: "approve", actedBy: "lead@example.com" }, deps(paused));
    }
    expect(result.status).toBe("success");
    const inner = loopResult(result, "inner");
    expect(inner.output).toMatchObject({ count: 2, truncated: true, totalItems: 3, skippedItems: 1 });
    expect(inner.warnings).toEqual([expect.stringContaining("ran 2 of 3 items")]);
  });

  it("a run paused before the counts existed resumes without them", async () => {
    const paused: WorkflowExecutionState[] = [];
    const workflow = loopFlow({ maxIterations: 2 }, "[1,2,3,4]", [node("ask", "human_approval", { approvalMessage: "Ok {{x}}?", timeoutMinutes: 30 })]);
    let result = await executeWorkflow({ workflow, executionId: "exec-loop-limit-old" }, deps(paused));
    expect(result.status).toBe("waiting_approval");
    // A pause stored by an older version has no totalItems on its Loop frames.
    const stripTotals = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(stripTotals);
      if (!value || typeof value !== "object") return value;
      return Object.fromEntries(Object.entries(value as Record<string, unknown>).filter(([key]) => key !== "totalItems").map(([key, entry]) => [key, stripTotals(entry)]));
    };
    expect(JSON.stringify(paused[0])).toContain("totalItems");
    let state = stripTotals(paused[0]) as WorkflowExecutionState;
    for (let i = 0; i < 2 && result.status === "waiting_approval"; i += 1) {
      result = await resumeWorkflowExecution({ executionId: "exec-loop-limit-old", state, decision: "approve", actedBy: "lead@example.com" }, deps(paused));
      state = stripTotals(paused[paused.length - 1]) as WorkflowExecutionState;
    }
    expect(result.status).toBe("success");
    const loop = loopResult(result);
    expect(loop.output).toMatchObject({ count: 2 });
    expect(loop.output).not.toHaveProperty("truncated");
    expect(loop.warnings).toBeUndefined();
  });
});
