import { describe, expect, it } from "vitest";
import { createDefaultAgentRuntime } from "@ai-orchestrator/agent-runtime";
import { createDefaultConnectorRegistry } from "@ai-orchestrator/connector-sdk";
import { createDefaultMCPRegistry } from "@ai-orchestrator/mcp-sdk";
import { ErrorCategory as ProviderErrorCategory, LLMProviderError, ProviderRegistry, type LLMProviderAdapter } from "@ai-orchestrator/provider-sdk";
import type { Workflow } from "@ai-orchestrator/shared";
import { executeWorkflow } from "./executor";

/**
 * A node's retries and model rate limits: a provider error that says its quota is not spent (Gemini's per-minute
 * 429, whose text mentions quota and billing) is retried like any other failure; one that says it is spent fails at
 * once. An error that does not say keeps the text check.
 */
const position = { x: 0, y: 0 };

class Failing implements LLMProviderAdapter {
  readonly definition = { id: "failing", label: "Failing", supportsTools: false, configSchema: {} };
  calls = 0;
  constructor(private readonly failures: Error[]) {}
  async generate() {
    this.calls += 1;
    const next = this.failures.shift();
    if (next) throw next;
    return { content: "Answer.", toolCalls: [], finishReason: "stop" as const };
  }
}

const quotaError = (quotaExhausted: boolean, retryAfterMs?: number) =>
  new LLMProviderError({
    message: "Gemini request failed (429): You exceeded your current quota, please check your plan and billing details.",
    provider: "gemini",
    category: ProviderErrorCategory.PROVIDER_QUOTA,
    statusCode: 429,
    retryAttempts: 4,
    retryable: !quotaExhausted,
    quotaExhausted,
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {})
  });

async function run(failures: Error[]) {
  const adapter = new Failing(failures);
  const providerRegistry = new ProviderRegistry();
  providerRegistry.register(adapter);
  const workflow: Workflow = {
    id: "wf-quota",
    name: "Quota",
    schemaVersion: "1.0.0",
    workflowVersion: 1,
    nodes: [
      { id: "input", type: "text_input", name: "Input", position, config: { text: "hello" } },
      { id: "llm", type: "llm_call", name: "LLM", position, config: { provider: { providerId: "failing", model: "m" }, retry: { enabled: true, maxAttempts: 2, delayMs: 1 } } },
      { id: "output", type: "output", name: "Output", position, config: { responseTemplate: "{{answer}}" } }
    ],
    edges: [
      { id: "e1", source: "input", target: "llm" },
      { id: "e2", source: "llm", target: "output" }
    ]
  };
  const result = await executeWorkflow(
    { workflow },
    { providerRegistry, connectorRegistry: createDefaultConnectorRegistry(), mcpRegistry: createDefaultMCPRegistry(), agentRuntime: createDefaultAgentRuntime(), resolveSecret: async () => undefined }
  );
  return { adapter, node: result.nodeResults.find((entry) => entry.nodeId === "llm")! };
}

describe("node retries of model rate limits", () => {
  it("retries a rate limit whose quota is not spent", async () => {
    const { adapter, node } = await run([quotaError(false)]);
    expect(adapter.calls).toBe(2);
    expect(node.status).toBe("success");
  });

  it("fails a spent quota at once", async () => {
    const { adapter, node } = await run([quotaError(true), quotaError(true)]);
    expect(adapter.calls).toBe(1);
    expect(node.status).toBe("error");
  });

  it("keeps the text check for an error that does not say", async () => {
    const { adapter, node } = await run([new Error("insufficient_quota"), new Error("insufficient_quota")]);
    expect(adapter.calls).toBe(1);
    expect(node.status).toBe("error");
  });

  it("fails at once when the provider asks to wait longer than the node's max retry delay", async () => {
    const { adapter, node } = await run([quotaError(false, 3_600_000), quotaError(false)]);
    expect(adapter.calls).toBe(1);
    expect(node.status).toBe("error");
  });

  it("does not retry a tool call cut off at Max Tokens", async () => {
    const truncated = Object.assign(new Error("The model hit its Max Tokens limit"), { code: "MODEL_OUTPUT_TRUNCATED" });
    const { adapter, node } = await run([truncated, truncated]);
    expect(adapter.calls).toBe(1);
    expect(node.status).toBe("error");
  });
});
