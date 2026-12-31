import { describe, expect, it } from "vitest";
import { ErrorCategory, LLMProviderError, ProviderRegistry, type LLMProviderAdapter } from "@ai-orchestrator/provider-sdk";
import { DefaultAgentRuntime } from "./default-agent-runtime";

/**
 * A model call that fails with a rate limit is retried by the agent; one whose quota is spent is not. The provider's
 * error says which (`quotaExhausted`), so Gemini's per-minute 429, whose text mentions quota and billing, is retried.
 * An error that does not say keeps the text check.
 */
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

const geminiText = "Gemini request failed (429): You exceeded your current quota, please check your plan and billing details.";
const rateLimit = (quotaExhausted: boolean | undefined, retryAfterMs = 10) =>
  new LLMProviderError({
    message: geminiText,
    provider: "gemini",
    category: ErrorCategory.PROVIDER_QUOTA,
    statusCode: 429,
    retryAttempts: 0,
    retryable: quotaExhausted !== true,
    ...(quotaExhausted !== undefined ? { quotaExhausted } : {}),
    retryAfterMs
  });

function run(failures: Error[]) {
  const provider = new Failing(failures);
  const registry = new ProviderRegistry();
  registry.register(provider);
  const state = new DefaultAgentRuntime().run(
    { provider: { providerId: "failing", model: "m" }, systemPrompt: "sys", userPrompt: "Hi", tools: [], maxIterations: 2, toolCallingEnabled: false },
    { tools: [], invokeTool: async () => ({ text: "" }) },
    { providerRegistry: registry, resolveSecret: async () => undefined }
  );
  return { provider, state };
}

describe("agent retries of rate-limited model calls", () => {
  it("retries a rate limit whose quota is not spent, although its text mentions quota", async () => {
    const harness = run([rateLimit(false)]);
    const state = await harness.state;
    expect(harness.provider.calls).toBe(2);
    expect(state.stopReason).toBe("final_answer");
  }, 15_000);

  it("does not retry a spent quota", async () => {
    const harness = run([rateLimit(true)]);
    const state = await harness.state;
    expect(harness.provider.calls).toBe(1);
    expect(state.stopReason).toBe("error");
  });

  it("keeps the text check for an error that does not say", async () => {
    const harness = run([new Error("insufficient_quota: check your plan and billing details")]);
    const state = await harness.state;
    expect(harness.provider.calls).toBe(1);
    expect(state.stopReason).toBe("error");
  });

  it("retries a rate limit once only (the provider call already retried it), and not at all past a minute's wait", async () => {
    const twice = run([rateLimit(false), rateLimit(false), rateLimit(false)]);
    expect((await twice.state).stopReason).toBe("error");
    expect(twice.provider.calls).toBe(2);
    const long = run([rateLimit(false, 3_600_000)]);
    expect((await long.state).stopReason).toBe("error");
    expect(long.provider.calls).toBe(1);
  }, 15_000);
});
