/**
 * The Document Chunker node and knowledge-base uploads share one chunker, so the Recursive strategy applies
 * Chunk Overlap in both places. It used to ignore the overlap.
 */
import { describe, expect, it } from "vitest";
import { DefaultAgentRuntime } from "@ai-orchestrator/agent-runtime";
import { createDefaultConnectorRegistry } from "@ai-orchestrator/connector-sdk";
import { createDefaultMCPRegistry } from "@ai-orchestrator/mcp-sdk";
import { ProviderRegistry } from "@ai-orchestrator/provider-sdk";
import type { Workflow } from "@ai-orchestrator/shared";
import { executeWorkflow, type WorkflowExecutionDependencies } from "./executor";
import { chunkDocuments } from "./chunker";

function deps(): WorkflowExecutionDependencies {
  return {
    providerRegistry: new ProviderRegistry(),
    connectorRegistry: createDefaultConnectorRegistry(),
    mcpRegistry: createDefaultMCPRegistry(),
    agentRuntime: new DefaultAgentRuntime(),
    resolveSecret: async () => undefined
  };
}

const text = Array.from({ length: 20 }, (_, i) => `Line ${i} says the refund window is thirty days.`).join(" ");

describe("Document Chunker, Recursive strategy", () => {
  it("applies Chunk Overlap the same way a knowledge-base upload does", async () => {
    const workflow: Workflow = {
      id: "wf-chunk-overlap",
      name: "Chunk overlap",
      schemaVersion: "1.0.0",
      workflowVersion: 1,
      nodes: [
        { id: "in", type: "text_input", name: "In", position: { x: 0, y: 0 }, config: { text: "x" } },
        { id: "chunk", type: "document_chunker", name: "Chunk", position: { x: 100, y: 0 }, config: { strategy: "recursive", chunkSize: 160, chunkOverlap: 40 } }
      ],
      edges: [{ id: "e1", source: "in", target: "chunk" }]
    };
    const documents = [{ id: "doc", text, metadata: {} }];
    const result = await executeWorkflow({ workflow, variables: { documents } }, deps());
    expect(result.status).toBe("success");
    const output = result.nodeResults.find((entry) => entry.nodeId === "chunk")?.output as { documents: Array<{ text: string }> };
    const expected = chunkDocuments(documents, { strategy: "recursive", chunkSize: 160, chunkOverlap: 40 });
    expect(output.documents).toEqual(expected);
    expect(expected.length).toBeGreaterThan(2);
    // The second chunk starts inside the first one.
    const firstEnd = text.indexOf(expected[0]!.text) + expected[0]!.text.length;
    expect(text.indexOf(expected[1]!.text)).toBeLessThan(firstEnd);
  });
});
