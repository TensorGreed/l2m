/**
 * The Separator field is a one-line text box, so people type a paragraph break as the four characters `\n\n`.
 * The node's default used to be that literal text too, which matched nothing: a whole document came back as one
 * chunk. Escape sequences in the field now mean their characters, on the node and on knowledge-base uploads.
 */
import { describe, expect, it } from "vitest";
import { DefaultAgentRuntime } from "@ai-orchestrator/agent-runtime";
import { createDefaultConnectorRegistry } from "@ai-orchestrator/connector-sdk";
import { createDefaultMCPRegistry } from "@ai-orchestrator/mcp-sdk";
import { ProviderRegistry } from "@ai-orchestrator/provider-sdk";
import { nodeDefinitions, type Workflow } from "@ai-orchestrator/shared";
import { executeWorkflow, type WorkflowExecutionDependencies } from "./executor";
import { chunkDocuments, decodeSeparatorEscapes } from "./chunker";

function deps(): WorkflowExecutionDependencies {
  return {
    providerRegistry: new ProviderRegistry(),
    connectorRegistry: createDefaultConnectorRegistry(),
    mcpRegistry: createDefaultMCPRegistry(),
    agentRuntime: new DefaultAgentRuntime(),
    resolveSecret: async () => undefined
  };
}

const paragraph = (n: number) => `Paragraph ${n} ${"word ".repeat(30).trim()}.`;
const text = [paragraph(1), paragraph(2), paragraph(3)].join("\n\n");

async function runChunker(config: Record<string, unknown>) {
  const workflow: Workflow = {
    id: "wf-chunk-separator",
    name: "Chunk separator",
    schemaVersion: "1.0.0",
    workflowVersion: 1,
    nodes: [
      { id: "in", type: "text_input", name: "In", position: { x: 0, y: 0 }, config: { text: "x" } },
      { id: "chunk", type: "document_chunker", name: "Chunk", position: { x: 100, y: 0 }, config }
    ],
    edges: [{ id: "e1", source: "in", target: "chunk" }]
  };
  const result = await executeWorkflow({ workflow, variables: { documents: [{ id: "doc", text, metadata: {} }] } }, deps());
  expect(result.status).toBe("success");
  return (result.nodeResults.find((entry) => entry.nodeId === "chunk")?.output as { documents: Array<{ text: string }> }).documents;
}

describe("Document Chunker separator", () => {
  it("decodes \\n, \\r, \\t and \\\\ typed in the field", () => {
    expect(decodeSeparatorEscapes("\\n\\n")).toBe("\n\n");
    expect(decodeSeparatorEscapes("\\r\\n")).toBe("\r\n");
    expect(decodeSeparatorEscapes("a\\tb")).toBe("a\tb");
    expect(decodeSeparatorEscapes("\\\\n")).toBe("\\n");
    expect(decodeSeparatorEscapes("---")).toBe("---");
    expect(decodeSeparatorEscapes("\\x")).toBe("\\x");
    expect(decodeSeparatorEscapes("\n\n")).toBe("\n\n");
  });

  it("the node's sample config splits on a paragraph break", async () => {
    const sample = nodeDefinitions.find((d) => d.type === "document_chunker")!.sampleConfig as Record<string, unknown>;
    expect(sample.separator).toBe("\n\n");
    const chunks = await runChunker({ ...sample, chunkSize: 200, chunkOverlap: 0 });
    expect(chunks).toHaveLength(3);
  });

  it("a saved workflow with the literal text \\n\\n splits on paragraph breaks", async () => {
    const chunks = await runChunker({ strategy: "separator", separator: "\\n\\n", chunkSize: 200, chunkOverlap: 0 });
    expect(chunks.map((c) => c.text)).toEqual([paragraph(1), paragraph(2), paragraph(3)]);
  });

  it("knowledge-base chunking decodes the separator the same way", () => {
    const chunks = chunkDocuments([{ id: "doc", text, metadata: {} }], { strategy: "separator", separator: "\\n\\n", chunkSize: 200, chunkOverlap: 0 });
    expect(chunks).toHaveLength(3);
  });
});

describe("Document Chunker separator strategy, Chunk Overlap 0", () => {
  it("starts each chunk at its own piece instead of repeating the chunk before", () => {
    const chunks = chunkDocuments([{ id: "doc", text: "aaaa\n\nbbbb\n\ncccc", metadata: {} }], { strategy: "separator", chunkSize: 6, chunkOverlap: 0 });
    expect(chunks.map((c) => c.text)).toEqual(["aaaa", "bbbb", "cccc"]);
  });

  it("with an overlap, the next chunk starts with the end of the one before", () => {
    const chunks = chunkDocuments([{ id: "doc", text: "aaaa\n\nbbbb", metadata: {} }], { strategy: "separator", chunkSize: 6, chunkOverlap: 2 });
    expect(chunks.map((c) => c.text)).toEqual(["aaaa", "aa\n\nbbbb"]);
  });
});

describe("Document Chunker, overlap at or above the chunk size", () => {
  it("separator strategy: chunks do not grow from one to the next", () => {
    const text = ["aaaa", "bbbb", "cccc", "dddd", "eeee"].join("\n\n");
    const chunks = chunkDocuments([{ id: "doc", text, metadata: {} }], { strategy: "separator", chunkSize: 6, chunkOverlap: 50 });
    expect(chunks.map((c) => c.text)).toEqual(["aaaa", "bbbb", "cccc", "dddd", "eeee"]);
  });

  it.each(["character", "token"])("the node's %s strategy ends and moves forward", async (strategy) => {
    const chunks = await runChunker({ strategy, chunkSize: 10, chunkOverlap: 10 });
    expect(chunks.length).toBeGreaterThan(0);
    expect(chunks.length).toBeLessThanOrEqual(text.length);
    expect(chunks).toEqual(chunkDocuments([{ id: "doc", text, metadata: {} }], { strategy: strategy as "character" | "token", chunkSize: 10, chunkOverlap: 10 }));
  });

  it("the node's character strategy matches knowledge-base chunking for an ordinary overlap", async () => {
    const chunks = await runChunker({ strategy: "character", chunkSize: 40, chunkOverlap: 5 });
    expect(chunks).toEqual(chunkDocuments([{ id: "doc", text, metadata: {} }], { strategy: "character", chunkSize: 40, chunkOverlap: 5 }));
  });
});
