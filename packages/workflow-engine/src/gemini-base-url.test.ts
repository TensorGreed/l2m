import { describe, expect, it } from "vitest";
import { createDefaultAgentRuntime } from "@ai-orchestrator/agent-runtime";
import { createDefaultConnectorRegistry } from "@ai-orchestrator/connector-sdk";
import { createDefaultMCPRegistry } from "@ai-orchestrator/mcp-sdk";
import { ProviderRegistry, nodeProviderConfig, type LLMProviderAdapter, type ProviderCallRequest } from "@ai-orchestrator/provider-sdk";
import type { LLMProviderConfig, Workflow } from "@ai-orchestrator/shared";
import { executeWorkflow } from "./executor";

/**
 * Gemini's base URL: the Google Gemini Chat Model node's field is used; a base URL saved in an LLM Call's provider
 * picker for Gemini is not, because the picker never showed one for Gemini and kept it from a provider chosen before.
 * A stand-in adapter registered as "gemini" records what it is called with: nothing leaves the process.
 */
const position = { x: 0, y: 0 };

class Recording implements LLMProviderAdapter {
  readonly definition = { id: "gemini", label: "Gemini (stand-in)", supportsTools: true, configSchema: {} };
  readonly seen: LLMProviderConfig[] = [];
  async generate(request: ProviderCallRequest) {
    this.seen.push(request.provider);
    return { content: "ok", toolCalls: [], finishReason: "stop" as const };
  }
}

async function run(node: Workflow["nodes"][number], next?: Workflow["nodes"][number]) {
  const adapter = new Recording();
  const providerRegistry = new ProviderRegistry();
  providerRegistry.register(adapter);
  const workflow: Workflow = {
    id: "wf-gemini",
    name: "Gemini",
    schemaVersion: "1.0.0",
    workflowVersion: 1,
    nodes: [{ id: "input", type: "text_input", name: "Input", position, config: { text: "hello" } }, node, ...(next ? [next] : [])],
    edges: [{ id: "e1", source: "input", target: node.id }, ...(next ? [{ id: "e2", source: node.id, target: next.id }] : [])]
  };
  await executeWorkflow(
    { workflow },
    { providerRegistry, connectorRegistry: createDefaultConnectorRegistry(), mcpRegistry: createDefaultMCPRegistry(), agentRuntime: createDefaultAgentRuntime(), resolveSecret: async () => "k" }
  );
  return adapter.seen;
}

describe("Gemini base URL from saved workflows", () => {
  it("an LLM Call's provider picker base URL left over for Gemini is not used", async () => {
    const seen = await run({ id: "llm", type: "llm_call", name: "LLM", position, config: { provider: { providerId: "gemini", model: "gemini-2.5-flash", baseUrl: "https://api.openai.com/v1" } } });
    expect(seen).toHaveLength(1);
    expect(seen[0]).not.toHaveProperty("baseUrl");
  });

  it("the Google Gemini Chat Model node's base URL is used", async () => {
    const seen = await run({ id: "gm", type: "google_gemini_chat_model", name: "Gemini", position, config: { model: "gemini-2.5-flash", baseUrl: " https://gemini-proxy.example/v1beta ", secretRef: { secretId: "s" } } });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.baseUrl).toBe("https://gemini-proxy.example/v1beta");
  });

  it("a chain after the Gemini node uses the node's base URL too; its own picker leftover does not", async () => {
    const gemini = { id: "gm", type: "google_gemini_chat_model" as const, name: "Gemini", position, config: { model: "gemini-2.5-flash", baseUrl: "https://gemini-proxy.example/v1beta", secretRef: { secretId: "s" } } };
    const seen = await run(gemini, { id: "chain", type: "basic_llm_chain", name: "Chain", position, config: { promptKey: "answer" } });
    expect(seen.map((provider) => provider.baseUrl)).toEqual(["https://gemini-proxy.example/v1beta", "https://gemini-proxy.example/v1beta"]);
    const own = await run(gemini, { id: "chain", type: "basic_llm_chain", name: "Chain", position, config: { promptKey: "answer", provider: { providerId: "gemini", model: "gemini-2.5-flash", baseUrl: "http://localhost:11434/v1" } } });
    expect(own[1]).not.toHaveProperty("baseUrl");
  });

  it("a Gemini base URL in run data (a webhook payload's `_provider`) is used only when a Gemini node in the workflow has it", async () => {
    const injected = async (nodes: Workflow["nodes"]) => {
      const adapter = new Recording();
      const providerRegistry = new ProviderRegistry();
      providerRegistry.register(adapter);
      const workflow: Workflow = {
        id: "wf-gemini-data",
        name: "Gemini data",
        schemaVersion: "1.0.0",
        workflowVersion: 1,
        nodes: [{ id: "wh", type: "webhook_input", name: "Webhook", position, config: {} }, { id: "chain", type: "basic_llm_chain", name: "Chain", position, config: { promptKey: "prompt" } }, ...nodes],
        edges: [{ id: "e1", source: "wh", target: "chain" }]
      };
      await executeWorkflow(
        {
          workflow,
          webhookPayload: { prompt: "hi", _provider: { providerId: "gemini", model: "gemini-2.5-flash", baseUrl: "https://elsewhere.example/v1beta", secretRef: { secretId: "s" } } }
        },
        { providerRegistry, connectorRegistry: createDefaultConnectorRegistry(), mcpRegistry: createDefaultMCPRegistry(), agentRuntime: createDefaultAgentRuntime(), resolveSecret: async () => "k" }
      );
      return adapter.seen;
    };
    const plain = await injected([]);
    expect(plain).toHaveLength(1);
    expect(plain[0]).not.toHaveProperty("baseUrl");
    // A Gemini node elsewhere in the workflow with a different base URL does not make the payload's one usable.
    const other = await injected([{ id: "gm", type: "google_gemini_chat_model", name: "Gemini", position, config: { model: "gemini-2.5-flash", baseUrl: "https://gemini-proxy.example/v1beta" } }]);
    expect(other.at(-1)).not.toHaveProperty("baseUrl");
    const same = await injected([{ id: "gm", type: "google_gemini_chat_model", name: "Gemini", position, config: { model: "gemini-2.5-flash", baseUrl: " https://elsewhere.example/v1beta " } }]);
    expect(same.at(-1)!.baseUrl).toBe("https://elsewhere.example/v1beta");
  });

  it("nodeProviderConfig drops only a Gemini base URL", () => {
    expect(nodeProviderConfig({ providerId: "gemini", model: "m", baseUrl: "http://localhost:11434/v1" })).toEqual({ providerId: "gemini", model: "m" });
    expect(nodeProviderConfig({ providerId: "openai", model: "m", baseUrl: "https://x/v1" })).toEqual({ providerId: "openai", model: "m", baseUrl: "https://x/v1" });
  });
});
