/**
 * The "RAG via Pinecone" template is an unfinished draft until Pinecone has a key: a secret on the RAG Retrieve node or
 * PINECONE_API_KEY on the server. Without one the run used to call Pinecone with no key and fail on Pinecone's 401.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDefaultAgentRuntime } from "@ai-orchestrator/agent-runtime";
import { createDefaultConnectorRegistry } from "@ai-orchestrator/connector-sdk";
import { createDefaultMCPRegistry } from "@ai-orchestrator/mcp-sdk";
import { createDefaultProviderRegistry } from "@ai-orchestrator/provider-sdk";
import { workflowSchema, type Workflow } from "@ai-orchestrator/shared";
import { executeWorkflow } from "./executor";
import { unfinishedDraftIssues, validateWorkflowGraph } from "./validation";

const template = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../samples/workflows/rag-pinecone-flow.json");

function templateWorkflow(): Workflow {
  const raw = JSON.parse(fs.readFileSync(template, "utf8")) as Workflow | { workflow: Workflow };
  return workflowSchema.parse("workflow" in raw ? raw.workflow : raw);
}

const dependencies = () => ({
  providerRegistry: createDefaultProviderRegistry(),
  connectorRegistry: createDefaultConnectorRegistry(),
  mcpRegistry: createDefaultMCPRegistry(),
  agentRuntime: createDefaultAgentRuntime(),
  resolveSecret: async () => undefined
});

describe("RAG Retrieve on Pinecone", () => {
  let savedKey: string | undefined;
  beforeEach(() => {
    savedKey = process.env.PINECONE_API_KEY;
    delete process.env.PINECONE_API_KEY;
  });
  afterEach(() => {
    if (savedKey === undefined) delete process.env.PINECONE_API_KEY;
    else process.env.PINECONE_API_KEY = savedKey;
    vi.unstubAllGlobals();
  });

  it("is an unfinished draft while Pinecone has no key, and a run is refused before anything calls Pinecone", async () => {
    const validation = validateWorkflowGraph(templateWorkflow());
    const unfinished = unfinishedDraftIssues(validation);
    expect(unfinished.map((issue) => issue.code)).toEqual(["missing_pinecone_api_key"]);
    expect(unfinished[0]?.message).toBe(
      "Pinecone Retriever needs a Pinecone API key: pick a secret on the node, or set PINECONE_API_KEY on the server."
    );

    const fetchSpy = vi.fn(async () => new Response("{}", { status: 401 }));
    vi.stubGlobal("fetch", fetchSpy);
    const result = await executeWorkflow({ workflow: templateWorkflow() }, dependencies());
    expect(result.status).toBe("error");
    expect(result.error).toContain("needs a Pinecone API key");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("is finished once the node has a secret or the server has PINECONE_API_KEY", () => {
    const withSecret = templateWorkflow();
    const rag = withSecret.nodes.find((node) => node.type === "rag_retrieve")!;
    rag.config = { ...(rag.config as Record<string, unknown>), embeddingSecretRef: { secretId: "sec-pinecone" } };
    expect(validateWorkflowGraph(withSecret).issues.map((issue) => issue.code)).not.toContain("missing_pinecone_api_key");

    process.env.PINECONE_API_KEY = "pc-test";
    expect(validateWorkflowGraph(templateWorkflow()).issues.map((issue) => issue.code)).not.toContain("missing_pinecone_api_key");
  });
});
