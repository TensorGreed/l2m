/**
 * v85 — per-document access in RAG Retrieve over the built-in knowledge base. The run's store (bound by the API to
 * the run's asker) filters the documents; the engine labels an output that holds content from a document with
 * restricted access (`restricted_document`), tells the run, notes `access: { mode: "per_document" }` without saying
 * what was hidden, and refuses to add documents to a per-document knowledge base without an access list.
 */
import { describe, expect, it } from "vitest";
import { DefaultAgentRuntime } from "@ai-orchestrator/agent-runtime";
import { createDefaultConnectorRegistry } from "@ai-orchestrator/connector-sdk";
import { createDefaultMCPRegistry } from "@ai-orchestrator/mcp-sdk";
import { ProviderRegistry } from "@ai-orchestrator/provider-sdk";
import { RESTRICTED_DOCUMENT_CLASS, type Workflow, type WorkflowNode } from "@ai-orchestrator/shared";
import { executeWorkflow, outputLabelsOf, type WorkflowExecutionDependencies } from "./executor";
import { KnowledgeBaseVectorStoreAdapter, TokenEmbeddingAdapter, type KnowledgeBaseStore } from "./rag-adapters";
import { validateWorkflowGraph } from "./validation";

const embedder = new TokenEmbeddingAdapter();

type Chunk = { id: string; sourceId: string; content: string; restricted?: boolean };

/** A run-scoped store as the API binds it: rows already filtered for the asker, restricted ones marked. */
async function runStore(mode: "everyone" | "per_document", chunks: Chunk[]) {
  const rows = await Promise.all(chunks.map(async (chunk, index) => ({
    id: chunk.id, sourceId: chunk.sourceId, chunkIndex: index, content: chunk.content, metadata: null,
    vector: await embedder.embed(chunk.content), ...(chunk.restricted ? { restricted: true } : {})
  })));
  const adds: Array<{ access?: string[] }> = [];
  const store: KnowledgeBaseStore = {
    addKnowledgeBaseChunks: (input) => {
      adds.push(input.access ? { access: input.access } : {});
      return { inserted: input.chunks.length, dimensions: 0 };
    },
    listKnowledgeBaseChunks: () => structuredClone(rows),
    bm25SearchKnowledgeBase: ({ query }) =>
      rows.filter((row) => query.split(/\s+/).some((word) => row.content.includes(word))).map((row) => ({ ...row, score: 1 })),
    getKnowledgeBase: (id) => (id === "kb1" ? { id, embedderId: "token-embedder", dimensions: 0, documentAccess: mode } : null)
  };
  return { store, adds };
}

function node(id: string, type: string, config: Record<string, unknown> = {}): WorkflowNode {
  return { id, type: type as WorkflowNode["type"], name: id, position: { x: 0, y: 0 }, config };
}

function retrieve(id: string, extra: Record<string, unknown> = {}): Workflow {
  return {
    id, name: id, schemaVersion: "1.0.0", workflowVersion: 1, projectId: "default",
    nodes: [
      node("start", "manual_trigger"),
      node("rag", "rag_retrieve", { queryTemplate: "salary bands", topK: 2, vectorStoreId: "knowledge-base", vectorStoreConfig: { knowledgeBaseId: "kb1" }, ...extra }),
      node("out", "output")
    ],
    edges: [{ id: "e1", source: "start", target: "rag" }, { id: "e2", source: "rag", target: "out" }]
  };
}

function deps(extra: Partial<WorkflowExecutionDependencies>): WorkflowExecutionDependencies {
  return {
    providerRegistry: new ProviderRegistry(),
    connectorRegistry: createDefaultConnectorRegistry(),
    mcpRegistry: createDefaultMCPRegistry(),
    agentRuntime: new DefaultAgentRuntime(),
    resolveSecret: async () => undefined,
    ...extra
  };
}

const ragOutput = (result: Awaited<ReturnType<typeof executeWorkflow>>) =>
  result.nodeResults.find((entry) => entry.nodeId === "rag")?.output as Record<string, unknown>;

describe("RAG Retrieve over a per-document knowledge base", () => {
  it("labels restricted content, tells the run, and never reports what was hidden", async () => {
    const { store } = await runStore("per_document", [
      { id: "c-hr", sourceId: "hr", content: "salary bands for engineers", restricted: true },
      { id: "c-pub", sourceId: "handbook", content: "salary is paid monthly" }
    ]);
    let told = 0;
    const result = await executeWorkflow({ workflow: retrieve("wf-restricted") }, deps({ knowledgeBaseStore: store, onRestrictedDocumentRead: () => void (told += 1) }));
    expect(result.status, result.error).toBe("success");
    expect(told).toBe(1);
    const output = ragOutput(result);
    expect(output.access).toEqual({ mode: "per_document" });
    expect(JSON.stringify(output)).not.toMatch(/hidden|restricted/i);
    expect(outputLabelsOf(result)?.dataClasses).toContain(RESTRICTED_DOCUMENT_CLASS);
  });

  it("documents open to everyone are not restricted content", async () => {
    const { store } = await runStore("per_document", [{ id: "c-pub", sourceId: "handbook", content: "salary bands are public" }]);
    let told = 0;
    const result = await executeWorkflow({ workflow: retrieve("wf-open") }, deps({ knowledgeBaseStore: store, onRestrictedDocumentRead: () => void (told += 1) }));
    expect(result.status, result.error).toBe("success");
    expect(told).toBe(0);
    expect(ragOutput(result).access).toEqual({ mode: "per_document" });
    expect(outputLabelsOf(result)?.dataClasses ?? []).not.toContain(RESTRICTED_DOCUMENT_CLASS);
  });

  it("an everyone knowledge base answers as before: no access note, no label", async () => {
    const { store } = await runStore("everyone", [{ id: "c1", sourceId: "s", content: "salary bands" }]);
    const result = await executeWorkflow({ workflow: retrieve("wf-everyone") }, deps({ knowledgeBaseStore: store }));
    expect(result.status, result.error).toBe("success");
    expect(ragOutput(result)).not.toHaveProperty("access");
  });

  it("adding documents to a per-document knowledge base needs the node's access list, which reaches the store", async () => {
    const docs = [{ id: "d1", text: "new policy text" }];
    const refused = await runStore("per_document", []);
    const failed = await executeWorkflow({ workflow: retrieve("wf-add-none", { documents: docs }) }, deps({ knowledgeBaseStore: refused.store }));
    expect(failed.status).toBe("error");
    expect(failed.error).toMatch(/sets no access/);
    expect(refused.adds).toEqual([]);

    const allowed = await runStore("per_document", []);
    const added = await executeWorkflow({ workflow: retrieve("wf-add", { documents: docs, access: ["user:u1", "group:hr", "group:hr"] }) }, deps({ knowledgeBaseStore: allowed.store }));
    expect(added.status, added.error).toBe("success");
    expect(allowed.adds).toEqual([{ access: ["group:hr", "user:u1"] }]);

    const malformed = await executeWorkflow({ workflow: retrieve("wf-add-bad", { documents: docs, access: ["admins"] }) }, deps({ knowledgeBaseStore: allowed.store }));
    expect(malformed.status).toBe("error");
    expect(malformed.error).toMatch(/access list/);
  });

  it("validation flags a malformed access list", () => {
    const issues = validateWorkflowGraph(retrieve("wf-v", { access: ["everyone", "nope"] })).issues ?? [];
    expect(JSON.stringify(issues)).toContain("invalid_rag_access");
    expect(JSON.stringify(validateWorkflowGraph(retrieve("wf-ok", { access: ["group:x"] })).issues ?? [])).not.toContain("invalid_rag_access");
  });

  it("the adapter reports restricted chunks only when it returns them", async () => {
    const { store } = await runStore("per_document", [
      { id: "c-hr", sourceId: "hr", content: "salary bands confidential", restricted: true },
      { id: "c-pub", sourceId: "handbook", content: "holiday calendar" }
    ]);
    const seen: Array<boolean | undefined> = [];
    const adapter = new KnowledgeBaseVectorStoreAdapter(store, "kb1", { onRetrieved: (_sensitive, restricted) => void seen.push(restricted) });
    await adapter.similaritySearch("holiday calendar", 1, embedder);
    await adapter.similaritySearch("salary bands confidential", 1, embedder);
    expect(seen).toEqual([false, true]);
  });
});
