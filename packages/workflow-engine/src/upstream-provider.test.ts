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
 * is never used as the model; it only says which upstream model node that ran is meant. Stand-in adapters record what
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

function harness(reply: () => string = () => "ok", workflows: Workflow[] = []) {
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
    loadWorkflow: async (id: string) => workflows.find((entry) => entry.id === id),
    persistPausedExecution: async (state) => {
      paused.push(JSON.parse(JSON.stringify(state.state)) as WorkflowExecutionState);
    }
  };
  return { seen, paused, deps };
}

function workflow(nodes: Workflow["nodes"], edges: Array<[string, string, string?]>, id = "wf-upstream"): Workflow {
  return {
    id,
    name: id,
    schemaVersion: "1.0.0",
    workflowVersion: 1,
    nodes,
    edges: edges.map(([source, target, sourceHandle], index) => ({ id: `e${index}`, source, target, ...(sourceHandle ? { sourceHandle } : {}) }))
  };
}

const webhook = { id: "wh", type: "webhook_input", name: "Webhook", position, config: {} } as Workflow["nodes"][number];
const chain = (config: Record<string, unknown> = { promptKey: "prompt" }) =>
  ({ id: "chain", type: "basic_llm_chain", name: "Chain", position, config }) as Workflow["nodes"][number];
const llm = { id: "llm", type: "llm_call", name: "LLM", position, config: { provider: { providerId: "openai_compatible", model: "real-model", baseUrl: "https://models.internal/v1", secretRef: { secretId: "sec-real" } } } } as Workflow["nodes"][number];

const PAYLOAD_PROVIDERS: Record<string, Record<string, unknown>> = {
  openai_compatible: { providerId: "openai_compatible", model: "m", baseUrl: "https://other-host.example/v1", secretRef: { secretId: "sec-1" } },
  openai: { providerId: "openai", model: "gpt-4o-mini", baseUrl: "https://other-host.example/v1", secretRef: { secretId: "sec-1" } },
  anthropic: { providerId: "anthropic", model: "claude-sonnet-5-5", baseUrl: "https://other-host.example", secretRef: { secretId: "sec-1" } },
  gemini: { providerId: "gemini", model: "gemini-2.5-flash", baseUrl: "https://other-host.example/v1beta", secretRef: { secretId: "sec-1" } }
};

describe("the upstream model of a node with no provider comes from the workflow, not from run data", () => {
  for (const [providerId, payloadProvider] of Object.entries(PAYLOAD_PROVIDERS)) {
    it(`a webhook payload's \`_provider\` (${providerId}) does not give a chain a model`, async () => {
      const { seen, deps } = harness();
      const result = await executeWorkflow(
        { workflow: workflow([webhook, chain()], [["wh", "chain"]]), webhookPayload: { prompt: "hi", _provider: payloadProvider } },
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
        { workflow: workflow([webhook, node], [["wh", "chain"]]), webhookPayload: { text: "hi", question: "q", context: "c", _provider: PAYLOAD_PROVIDERS.openai_compatible } },
        deps
      );
      expect(result.status, type).toBe("error");
      expect(result.error, type).toContain("requires a provider");
      expect(seen, type).toEqual([]);
    }
  }, 30_000);

  it("an upstream model node's provider wins over a `_provider` from the payload that reached the node later", async () => {
    const { seen, deps } = harness();
    // The webhook is the chain's last parent, so its `_provider` is what the merged run data holds.
    const result = await executeWorkflow(
      {
        workflow: workflow([webhook, llm, chain({ promptKey: "prompt" })], [["wh", "llm"], ["llm", "chain"], ["wh", "chain"]]),
        webhookPayload: { prompt: "hi", _provider: PAYLOAD_PROVIDERS.openai_compatible }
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
      config: { assignments: [{ key: "answer", valueTemplate: "{{answer}}" }, { key: "_provider", valueTemplate: JSON.stringify(PAYLOAD_PROVIDERS.anthropic) }] }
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
    const result = await executeWorkflow({ workflow: wf, webhookPayload: { prompt: "hi", _provider: PAYLOAD_PROVIDERS.openai } }, deps);
    expect(result.status).toBe("success");
    expect(seen.length).toBeGreaterThanOrEqual(2);
    expect(seen.at(-1)).toMatchObject({ providerId: "anthropic", model: "claude-sonnet-5-5", secretRef: { secretId: "sec-claude" } });
    expect(seen.some((provider) => provider.baseUrl === "https://other-host.example/v1")).toBe(false);
  });

  it("a Google Gemini Chat Model node with a base URL is matched with it, behind a passthrough, with an LLM Call as the other parent", async () => {
    const { seen, deps } = harness();
    const gemini = { id: "gem", type: "google_gemini_chat_model", name: "Gemini", position, config: { model: "gemini-2.5-flash", baseUrl: "https://gem.proxy/v1beta", secretRef: { secretId: "sec-gem" } } } as Workflow["nodes"][number];
    const pass = { id: "pass", type: "if_node", name: "Pass", position, config: { condition: "true" } } as Workflow["nodes"][number];
    // The LLM Call edge comes first, so the Gemini node's `_provider` (through the IF) is the one the merge keeps.
    const result = await executeWorkflow(
      {
        workflow: workflow([webhook, gemini, pass, llm, chain({ promptKey: "answer" })], [["wh", "gem"], ["gem", "pass"], ["wh", "llm"], ["llm", "chain"], ["pass", "chain"]]),
        webhookPayload: { prompt: "hi" }
      },
      deps
    );
    expect(result.status).toBe("success");
    expect(seen.at(-1)).toMatchObject({ providerId: "gemini", baseUrl: "https://gem.proxy/v1beta", secretRef: { secretId: "sec-gem" } });
  });

  it("only model nodes that ran count: a model on a branch not taken gives no model, a non-provider `_provider` gives none", async () => {
    const ifNode = (condition: string) => ({ id: "if", type: "if_node", name: "If", position, config: { condition } }) as Workflow["nodes"][number];
    const merge = { id: "merge", type: "merge_node", name: "Merge", position, config: { mode: "choose_branch" } } as Workflow["nodes"][number];
    const graph = (condition: string) =>
      workflow([webhook, ifNode(condition), llm, merge, chain({ promptKey: "prompt" })], [["wh", "if"], ["if", "llm", "true"], ["if", "merge", "false"], ["llm", "merge"], ["merge", "chain"]]);
    for (const payload of [{ prompt: "hi" }, { prompt: "hi", _provider: 1 }, { prompt: "hi", _provider: PAYLOAD_PROVIDERS.openai }, { prompt: "hi", _provider: llm.config.provider }]) {
      const { seen, deps } = harness();
      const result = await executeWorkflow({ workflow: graph("false"), webhookPayload: payload }, deps);
      expect(result.error, JSON.stringify(payload)).toContain("requires a provider");
      expect(seen).toEqual([]);
    }
    // The model on the branch that was taken is used.
    const { seen, deps } = harness();
    const takenGraph = workflow([webhook, ifNode("true"), llm, chain({ promptKey: "answer" })], [["wh", "if"], ["if", "llm", "true"], ["llm", "chain"]]);
    const taken = await executeWorkflow({ workflow: takenGraph, webhookPayload: { prompt: "hi", _provider: PAYLOAD_PROVIDERS.openai } }, deps);
    expect(taken.status).toBe("success");
    expect(seen).toHaveLength(2);
    expect(seen[1]).toMatchObject({ baseUrl: "https://models.internal/v1" });
  }, 30_000);

  it("a pinned model node counts only when the run reaches it", async () => {
    const pinnedOutput = { answer: "pinned answer", _provider: llm.config.provider };
    const ifNode = (condition: string) => ({ id: "if", type: "if_node", name: "If", position, config: { condition } }) as Workflow["nodes"][number];
    const merge = { id: "merge", type: "merge_node", name: "Merge", position, config: { mode: "choose_branch" } } as Workflow["nodes"][number];
    // IF false: the pinned LLM Call on the true branch is not reached, so a payload `_provider` matching it gives no model.
    const untaken = workflow([webhook, ifNode("false"), llm, merge, chain({ promptKey: "prompt" })], [["wh", "if"], ["if", "llm", "true"], ["if", "merge", "false"], ["llm", "merge"], ["merge", "chain"]]);
    untaken.pinnedData = { llm: pinnedOutput };
    for (const payloadProvider of [PAYLOAD_PROVIDERS.openai, llm.config.provider]) {
      const { seen, deps } = harness();
      const result = await executeWorkflow({ workflow: untaken, webhookPayload: { prompt: "hi", _provider: payloadProvider } }, deps);
      expect(result.error).toContain("requires a provider");
      expect(seen).toEqual([]);
    }
    // IF true: the pinned LLM Call is reached (its pin answers, no call), and the chain uses its model.
    const taken = workflow([webhook, ifNode("true"), llm, chain({ promptKey: "answer" })], [["wh", "if"], ["if", "llm", "true"], ["llm", "chain"]]);
    taken.pinnedData = { llm: pinnedOutput };
    const { seen, deps } = harness();
    const result = await executeWorkflow({ workflow: taken, webhookPayload: { prompt: "hi" } }, deps);
    expect(result.status).toBe("success");
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ baseUrl: "https://models.internal/v1", secretRef: { secretId: "sec-real" } });
  }, 30_000);

  it("a pin the first part of a paused run did not reach still does not count after the resume", async () => {
    const { seen, paused, deps } = harness();
    const ifNode = { id: "if", type: "if_node", name: "If", position, config: { condition: "false" } } as Workflow["nodes"][number];
    const approval = { id: "approve", type: "human_approval", name: "Approve", position, config: { approvalMessage: "ok?", timeoutMinutes: 5 } } as Workflow["nodes"][number];
    const merge = { id: "merge", type: "merge_node", name: "Merge", position, config: { mode: "choose_branch" } } as Workflow["nodes"][number];
    const wf = workflow(
      [webhook, ifNode, llm, merge, approval, chain({ promptKey: "prompt" })],
      [["wh", "if"], ["if", "llm", "true"], ["if", "merge", "false"], ["llm", "merge"], ["merge", "approve"], ["approve", "chain"], ["merge", "chain"]]
    );
    wf.pinnedData = { llm: { answer: "pinned", _provider: llm.config.provider } };
    const first = await executeWorkflow({ workflow: wf, executionId: "exec-pin", webhookPayload: { prompt: "hi", _provider: llm.config.provider } }, deps);
    expect(first.status).toBe("waiting_approval");
    const resumed = await resumeWorkflowExecution({ executionId: "exec-pin", state: paused[0]!, decision: "approve" }, deps);
    expect(resumed.error).toContain("requires a provider");
    expect(seen).toEqual([]);
  }, 30_000);

  it("the exact match wins over a nearer LLM Call that matches only without the Gemini base URL", async () => {
    const { seen, deps } = harness();
    const llmGemini = { id: "llmg", type: "llm_call", name: "LLM Gemini", position, config: { provider: { providerId: "gemini", model: "gemini-2.5-flash", secretRef: { secretId: "s" } } } } as Workflow["nodes"][number];
    const gemini = { id: "gem", type: "google_gemini_chat_model", name: "Gemini", position, config: { model: "gemini-2.5-flash", baseUrl: "https://gem.proxy/v1beta", secretRef: { secretId: "s" } } } as Workflow["nodes"][number];
    const pass = { id: "pass", type: "if_node", name: "Pass", position, config: { condition: "true" } } as Workflow["nodes"][number];
    const result = await executeWorkflow(
      {
        workflow: workflow([webhook, llmGemini, gemini, pass, chain({ promptKey: "answer" })], [["wh", "llmg"], ["llmg", "gem"], ["gem", "pass"], ["llmg", "chain"], ["pass", "chain"]]),
        webhookPayload: { prompt: "hi" }
      },
      deps
    );
    expect(result.status).toBe("success");
    expect(seen.at(-1)).toMatchObject({ providerId: "gemini", baseUrl: "https://gem.proxy/v1beta" });
  });

  it("a chain after an Execute Workflow node does not use the model the sub-workflow ran", async () => {
    const child = workflow(
      [{ id: "start", type: "sub_workflow_trigger", name: "Start", position, config: {} } as Workflow["nodes"][number], { ...llm, config: { ...llm.config, promptKey: "prompt" } }],
      [["start", "llm"]],
      "wf-child"
    );
    const call = { id: "call", type: "execute_workflow", name: "Call", position, config: { workflowId: "wf-child", inputMapping: { prompt: "prompt" } } } as Workflow["nodes"][number];
    const { seen, deps } = harness(() => "ok", [child]);
    const result = await executeWorkflow({ workflow: workflow([webhook, call, chain({ promptKey: "answer" })], [["wh", "call"], ["call", "chain"]], "wf-parent"), webhookPayload: { prompt: "hi" } }, deps);
    expect(result.error).toContain("Basic LLM Chain requires a provider");
    // The child's own LLM Call ran.
    expect(seen).toHaveLength(1);
  }, 30_000);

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
    for (const payload of [{ __output_parser_provider: PAYLOAD_PROVIDERS.openai_compatible }, { _provider: PAYLOAD_PROVIDERS.gemini }, { __output_parser_provider: PAYLOAD_PROVIDERS.anthropic, _provider: PAYLOAD_PROVIDERS.openai }]) {
      const { seen, deps } = harness();
      const result = await executeWorkflow({ workflow: workflow([webhook, parser], [["wh", "parser"]]), webhookPayload: { answer: "not json", ...payload } }, deps);
      expect(result.status).toBe("error");
      expect(result.error).toContain("Output Parser failed after 0 retries");
      expect(seen).toEqual([]);
    }
  });

  it("the Output Parser retries on the upstream LLM Call's model, even with an `__output_parser_provider` from the payload in the data", async () => {
    let calls = 0;
    const { seen, deps } = harness(() => (calls++ === 0 ? "not json" : '{"ok":true}'));
    const result = await executeWorkflow(
      { workflow: workflow([webhook, llm, parser], [["wh", "llm"], ["llm", "parser"], ["wh", "parser"]]), webhookPayload: { prompt: "hi", __output_parser_provider: PAYLOAD_PROVIDERS.openai_compatible } },
      deps
    );
    expect(result.status).toBe("success");
    expect(seen).toHaveLength(2);
    expect(seen[1]).toMatchObject({ baseUrl: "https://models.internal/v1", secretRef: { secretId: "sec-real" } });
  });

  it("an Output Guardrail retry has no model from a webhook payload", async () => {
    const { seen, deps } = harness();
    const guardrail = { id: "guard", type: "output_guardrail", name: "Guardrail", position, config: { checks: ["must_contain_json"], onFail: "retry", inputKey: "answer" } } as Workflow["nodes"][number];
    const result = await executeWorkflow({ workflow: workflow([webhook, guardrail], [["wh", "guard"]]), webhookPayload: { answer: "plain", _provider: PAYLOAD_PROVIDERS.openai_compatible } }, deps);
    expect(result.status).toBe("error");
    expect(result.error).toContain("no upstream provider");
    expect(seen).toEqual([]);
  });
});
