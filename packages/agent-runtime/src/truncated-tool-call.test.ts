import { describe, expect, it } from "vitest";
import { ProviderRegistry, type LLMProviderAdapter } from "@ai-orchestrator/provider-sdk";
import type { LLMCallResponse } from "@ai-orchestrator/shared";
import { DefaultAgentRuntime } from "./default-agent-runtime";

/**
 * A reply cut off at the model's output limit (finish reason `length`: OpenAI's length, Anthropic's max_tokens,
 * Gemini's MAX_TOKENS) may hold a tool call whose arguments are incomplete. It is never run: the agent stops with an
 * error that says to raise Max Tokens.
 */
const TOOL = { name: "files__write", description: "Write a file", inputSchema: { type: "object", properties: { path: { type: "string" } } } };

class Scripted implements LLMProviderAdapter {
  readonly definition = { id: "scripted", label: "Scripted", supportsTools: true, configSchema: {} };
  calls = 0;
  constructor(private readonly answers: LLMCallResponse[]) {}
  async generate() {
    this.calls += 1;
    return this.answers.shift() ?? { content: "Done.", toolCalls: [], finishReason: "stop" as const };
  }
}

function run(answers: LLMCallResponse[], maxTokens?: number) {
  const provider = new Scripted(answers);
  const registry = new ProviderRegistry();
  registry.register(provider);
  const invoked: string[] = [];
  const state = new DefaultAgentRuntime().run(
    {
      provider: { providerId: "scripted", model: "m", ...(maxTokens ? { maxTokens } : {}) },
      systemPrompt: "sys",
      userPrompt: "Write the report",
      tools: [{ serverId: "files", ...TOOL }],
      maxIterations: 4,
      toolCallingEnabled: true
    },
    {
      tools: [TOOL],
      invokeTool: async (name: string) => {
        invoked.push(name);
        return { text: "written" };
      }
    },
    { providerRegistry: registry, resolveSecret: async () => undefined }
  );
  return { provider, invoked, state };
}

describe("tool calls cut off at Max Tokens", () => {
  it("are not run: the agent stops with an error that says to raise Max Tokens", async () => {
    const harness = run([{ content: "", toolCalls: [{ id: "c1", name: "files__write", arguments: { path: "rep" } }], finishReason: "length" }], 256);
    const state = await harness.state;
    expect(harness.invoked).toEqual([]);
    expect(harness.provider.calls).toBe(1);
    expect(state.stopReason).toBe("error");
    expect(state.finalAnswer).toMatch(/Max Tokens/);
    expect(state.finalAnswer).toMatch(/256/);
    expect(state.finalAnswer).toMatch(/files__write/);
    expect(state.failure?.message).toBe(state.finalAnswer);
    expect((state.failure as Error & { code?: string }).code).toBe("MODEL_OUTPUT_TRUNCATED");
  });

  it("complete tool calls still run", async () => {
    const harness = run([{ content: "", toolCalls: [{ id: "c1", name: "files__write", arguments: { path: "rep" } }], finishReason: "tool_calls" }]);
    const state = await harness.state;
    expect(harness.invoked).toEqual(["files__write"]);
    expect(state.stopReason).toBe("final_answer");
  });

  it("a text answer cut off at the limit is still returned as the answer (no tool call to protect)", async () => {
    const harness = run([{ content: "Partial report", toolCalls: [], finishReason: "length" }]);
    const state = await harness.state;
    expect(state.stopReason).toBe("final_answer");
    expect(state.finalAnswer).toContain("Partial report");
  });
});
