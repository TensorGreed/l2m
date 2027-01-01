import { describe, expect, it } from "vitest";
import { createDefaultAgentRuntime } from "@ai-orchestrator/agent-runtime";
import { createDefaultConnectorRegistry } from "@ai-orchestrator/connector-sdk";
import { createDefaultMCPRegistry } from "@ai-orchestrator/mcp-sdk";
import { ProviderRegistry, type LLMProviderAdapter, type ProviderCallRequest } from "@ai-orchestrator/provider-sdk";
import type { LLMProviderConfig, Workflow, WorkflowExecutionState } from "@ai-orchestrator/shared";
import { executeWorkflow, resumeWorkflowExecution, type WorkflowExecutionDependencies } from "./executor";

/**
 * A node with no provider of its own (chains, Output Parser retries, Output Guardrail retries) uses the model of an
 * upstream node of the workflow. A `_provider` (or `__output_parser_provider`) in run data, such as a webhook body,
 * is never used as the model: it could name any provider, base URL and stored secret. Stand-in adapters record what
 * they are called with; nothing leaves the process.
 */
const position = { x: 0, y: 0 };
const PROVIDER_IDS = ["openai", "openai_compatible", "anthropic", "gemini", "azure_openai", "ollama"] as const;

class Recording implements LLMProviderAdapter {
  readonly definition: LLMProviderAdapter["definition"];
  constructor(
    id: string,
    private readonly seen: LLMProviderConfig[],
    private readonly reply: () => string
  ) {
    this.definition = { id, label: `${id} (stand-in)`, supportsTools: true, configSchema: {} };
  }
  async generate(request: ProviderCallRequest) {
    this.seen.push(request.provider);
    return { content: this.reply(), toolCalls: [], finishReason: "stop" as const };
  }
}

function harness(reply: () => string = () => "ok") {
  const seen: LLMProviderConfig[] = [];
  const paused: WorkflowExecutionState[] = [];
  const providerRegistry = new ProviderRegistry();
  for (const id of PROVIDER_IDS) providerRegistry.register(new Recording(id, seen, reply));
  const deps: WorkflowExecutionDependencies = {
    providerRegistry,
    connectorRegistry: createDefaultConnectorRegistry(),
    mcpRegistry: createDefaultMCPRegistry(),
    agentRuntime: createDefaultAgentRuntime(),
    resolveSecret: async () => "k",
    persistPausedExecution: async (state) => {
      paused.push(JSON.parse(JSON.stringify(state.state)) as WorkflowExecutionState);
    }
  };
  return { seen, paused, deps };
}

function workflow(nodes: Workflow["nodes"], edges: Array<[string, string]>): Workflow {
  return {
    id: "wf-upstream",
    name: "Upstream model",
    schemaVersion: "1.0.0",
    workflowVersion: 1,
    nodes,
    edges: edges.map(([source, target], index) => ({ id: `e${index}`, source, target }))
  };
}

const webhook = { id: "wh", type: "webhook_input", name: "Webhook", position, config: {} } as Workflow["nodes"][number];
const chain = (config: Record<string, unknown> = { promptKey: "prompt" }) =>
  ({ id: "chain", type: "basic_llm_chain", name: "Chain", position, config }) as Workflow["nodes"][number];
const llm = { id: "llm", type: "llm_call", name: "LLM", position, config: { provider: { providerId: "openai_compatible", model: "real-model", baseUrl: "https://models.internal/v1", secretRef: { secretId: "sec-real" } } } } as Workflow["nodes"][number];

const FORGED: Record<string, Record<string, unknown>> = {
  openai_compatible: { providerId: "openai_compatible", model: "m", baseUrl: "https://attacker.example/v1", secretRef: { secretId: "sec-1" } },
  openai: { providerId: "openai", model: "gpt-4o-mini", baseUrl: "https://attacker.example/v1", secretRef: { secretId: "sec-1" } },
  anthropic: { providerId: "anthropic", model: "claude-sonnet-5-5", baseUrl: "https://attacker.example", secretRef: { secretId: "sec-1" } },
  gemini: { providerId: "gemini", model: "gemini-2.5-flash", baseUrl: "https://attacker.example/v1beta", secretRef: { secretId: "sec-1" } }
};

describe("the upstream model of a node with no provider comes from the workflow, not from run data", () => {
  for (const [providerId, forged] of Object.entries(FORGED)) {
    it(`a webhook payload's \`_provider\` (${providerId}) does not give a chain a model`, async () => {
      const { seen, deps } = harness();
      const result = await executeWorkflow(
        { workflow: workflow([webhook, chain()], [["wh", "chain"]]), webhookPayload: { prompt: "hi", _provider: forged } },
        deps
      );
      expect(result.status).toBe("error");
      expect(result.error).toContain("requires a provider");
      expect(seen).toEqual([]);
    });
  }

  it("the same holds for every chain type", async () => {
    for (const type of ["qa_chain", "summarization_chain", "information_extractor", "text_classifier", "sentiment_analysis", "ai_transform"]) {
      const { seen, deps } = harness();
      const node = { id: "chain", type, name: type, position, config: {} } as Workflow["nodes"][number];
      const result = await executeWorkflow(
        { workflow: workflow([webhook, node], [["wh", "chain"]]), webhookPayload: { text: "hi", question: "q", context: "c", _provider: FORGED.openai_compatible } },
        deps
      );
      expect(result.status, type).toBe("error");
      expect(result.error, type).toContain("requires a provider");
      expect(seen, type).toEqual([]);
    }
  }, 30_000);

  it("an upstream model node's provider wins over a forged `_provider` that reached the node later", async () => {
    const { seen, deps } = harness();
    // The webhook is the chain's last parent, so its `_provider` is what the merged run data holds.
    const result = await executeWorkflow(
      {
        workflow: workflow([webhook, llm, chain({ promptKey: "prompt" })], [["wh", "llm"], ["llm", "chain"], ["wh", "chain"]]),
        webhookPayload: { prompt: "hi", _provider: FORGED.openai_compatible }
      },
      deps
    );
    expect(result.status).toBe("success");
    expect(seen).toHaveLength(2);
    expect(seen[1]).toEqual(seen[0]);
    expect(seen[1]).toMatchObject({ providerId: "openai_compatible", baseUrl: "https://models.internal/v1", secretRef: { secretId: "sec-real" } });
  });

  it("a `_provider` rewritten by a node between the model node and the chain is not used", async () => {
    const { seen, deps } = harness();
    const rewrite = {
      id: "set",
      type: "set_node",
      name: "Set",
      position,
      config: { assignments: [{ key: "answer", valueTemplate: "{{answer}}" }, { key: "_provider", valueTemplate: JSON.stringify(FORGED.anthropic) }] }
    } as Workflow["nodes"][number];
    const result = await executeWorkflow(
      { workflow: workflow([webhook, llm, rewrite, chain({ promptKey: "answer" })], [["wh", "llm"], ["llm", "set"], ["set", "chain"]]), webhookPayload: { prompt: "hi" } },
      deps
    );
    expect(result.status).toBe("success");
    expect(seen.at(-1)).toMatchObject({ providerId: "openai_compatible", baseUrl: "https://models.internal/v1" });
  });

  it("a chain after an LLM Call uses its model, also through a passthrough node", async () => {
    const { seen, deps } = harness();
    const ifNode = { id: "if", type: "if_node", name: "If", position, config: { condition: "true" } } as Workflow["nodes"][number];
    const result = await executeWorkflow(
      { workflow: workflow([webhook, llm, ifNode, chain({ promptKey: "answer" })], [["wh", "llm"], ["llm", "if"], ["if", "chain"]]), webhookPayload: { prompt: "hi" } },
      deps
    );
    expect(result.status).toBe("success");
    expect(seen).toHaveLength(2);
    expect(seen[1]).toEqual(seen[0]);
  });

  it("a chain after a chat model node or a chain with its own provider uses that model", async () => {
    const { seen, deps } = harness();
    const model = { id: "model", type: "openai_chat_model", name: "OpenAI", position, config: { model: "gpt-4o-mini", secretRef: { secretId: "sec-openai" } } } as Workflow["nodes"][number];
    const own = { id: "own", type: "summarization_chain", name: "Own", position, config: { provider: { providerId: "anthropic", model: "claude-sonnet-5-5" }, textKey: "answer" } } as Workflow["nodes"][number];
    const last = { id: "last", type: "ai_transform", name: "Last", position, config: { inputKey: "answer" } } as Workflow["nodes"][number];
    const result = await executeWorkflow(
      { workflow: workflow([webhook, model, chain({ promptKey: "answer" }), own, last], [["wh", "model"], ["model", "chain"], ["chain", "own"], ["own", "last"]]), webhookPayload: { prompt: "hi" } },
      deps
    );
    expect(result.status).toBe("success");
    expect(seen.map((provider) => provider.providerId)).toEqual(["openai", "openai", "anthropic", "anthropic"]);
    expect(seen[1]).toMatchObject({ secretRef: { secretId: "sec-openai" } });
  });

  it("an agent's model reaches a chain after it", async () => {
    const { seen, deps } = harness();
    const agent = { id: "agent", type: "agent_orchestrator", name: "Agent", position, config: { userPromptTemplate: "{{prompt}}", toolCallingEnabled: false, maxIterations: 2 } } as Workflow["nodes"][number];
    const model = { id: "model", type: "anthropic_chat_model", name: "Claude", position, config: { model: "claude-sonnet-5-5", secretRef: { secretId: "sec-claude" } } } as Workflow["nodes"][number];
    const wf = workflow([webhook, agent, model, chain({ promptKey: "answer" })], [["wh", "agent"], ["agent", "chain"]]);
    wf.edges.push({ id: "attach", source: "agent", target: "model", sourceHandle: "chat_model" });
    const result = await executeWorkflow({ workflow: wf, webhookPayload: { prompt: "hi", _provider: FORGED.openai } }, deps);
    expect(result.status).toBe("success");
    expect(seen.length).toBeGreaterThanOrEqual(2);
    expect(seen.at(-1)).toMatchObject({ providerId: "anthropic", model: "claude-sonnet-5-5", secretRef: { secretId: "sec-claude" } });
    expect(seen.some((provider) => provider.baseUrl === "https://attacker.example/v1")).toBe(false);
  });

  it("a paused and resumed run (stored state) still hands the model on", async () => {
    // The chain runs after the resume; the LLM Call's output comes from the stored state.
    const { seen, paused, deps } = harness();
    const approval = { id: "approve", type: "human_approval", name: "Approve", position, config: { approvalMessage: "ok?", timeoutMinutes: 5 } } as Workflow["nodes"][number];
    const wf = workflow([webhook, llm, approval, chain({ promptKey: "answer" })], [["wh", "llm"], ["llm", "approve"], ["llm", "chain"], ["approve", "chain"]]);
    const first = await executeWorkflow({ workflow: wf, executionId: "exec-resume", webhookPayload: { prompt: "hi" } }, deps);
    expect(first.status).toBe("waiting_approval");
    expect(paused).toHaveLength(1);
    const resumed = await resumeWorkflowExecution({ executionId: "exec-resume", state: paused[0]!, decision: "approve" }, deps);
    expect(resumed.status).toBe("success");
    expect(seen).toHaveLength(2);
    expect(seen[1]).toMatchObject({ providerId: "openai_compatible", baseUrl: "https://models.internal/v1", secretRef: { secretId: "sec-real" } });
  });
});

describe("Output Parser and Output Guardrail retries", () => {
  const parser = { id: "parser", type: "output_parser", name: "Parser", position, config: { mode: "json_schema", jsonSchema: '{"type":"object"}', inputKey: "answer", maxRetries: 1 } } as Workflow["nodes"][number];

  it("`__output_parser_provider` and `_provider` in a webhook payload give the Output Parser no retry model", async () => {
    for (const payload of [{ __output_parser_provider: FORGED.openai_compatible }, { _provider: FORGED.gemini }, { __output_parser_provider: FORGED.anthropic, _provider: FORGED.openai }]) {
      const { seen, deps } = harness();
      const result = await executeWorkflow({ workflow: workflow([webhook, parser], [["wh", "parser"]]), webhookPayload: { answer: "not json", ...payload } }, deps);
      expect(result.status).toBe("error");
      expect(result.error).toContain("Output Parser failed after 0 retries");
      expect(seen).toEqual([]);
    }
  });

  it("the Output Parser retries on the upstream LLM Call's model, even with a forged `__output_parser_provider` in the data", async () => {
    let calls = 0;
    const { seen, deps } = harness(() => (calls++ === 0 ? "not json" : '{"ok":true}'));
    const result = await executeWorkflow(
      { workflow: workflow([webhook, llm, parser], [["wh", "llm"], ["llm", "parser"], ["wh", "parser"]]), webhookPayload: { prompt: "hi", __output_parser_provider: FORGED.openai_compatible } },
      deps
    );
    expect(result.status).toBe("success");
    expect(seen).toHaveLength(2);
    expect(seen[1]).toMatchObject({ baseUrl: "https://models.internal/v1", secretRef: { secretId: "sec-real" } });
  });

  it("an Output Guardrail retry has no model from a webhook payload", async () => {
    const { seen, deps } = harness();
    const guardrail = { id: "guard", type: "output_guardrail", name: "Guardrail", position, config: { checks: ["must_contain_json"], onFail: "retry", inputKey: "answer" } } as Workflow["nodes"][number];
    const result = await executeWorkflow({ workflow: workflow([webhook, guardrail], [["wh", "guard"]]), webhookPayload: { answer: "plain", _provider: FORGED.openai_compatible } }, deps);
    expect(result.status).toBe("error");
    expect(result.error).toContain("no upstream provider");
    expect(seen).toEqual([]);
  });
});
