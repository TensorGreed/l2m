/**
 * Which provider errors are retried, and for how long the request waits: Anthropic's 529 (overloaded) and Gemini's
 * per-minute 429 (RESOURCE_EXHAUSTED) are transient; a Gemini quota with no requests left for the day is not. Every
 * request goes to an injected fetch: nothing leaves the process.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LLMProviderError, resilientFetch, type ResilientFetchRetryInfo } from "./resilient-fetch";
import { AnthropicProviderAdapter } from "./providers/anthropic";
import { GeminiProviderAdapter } from "./providers/gemini";

beforeEach(() => {
  // Any request that skips the injected fetch fails the test instead of reaching a real provider.
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      throw new Error("the global fetch must not be used in these tests");
    })
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

function sequence(...responses: Response[]) {
  const urls: string[] = [];
  const inits: RequestInit[] = [];
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    urls.push(url);
    inits.push(init);
    const next = responses.shift();
    if (!next) throw new Error("unexpected extra request");
    return next;
  });
  return { fetch, urls, inits };
}

const overloaded = { type: "error", error: { type: "overloaded_error", message: "Overloaded" } };

/** Gemini's per-minute limit: QuotaFailure names a per-minute quota, RetryInfo says when to come back. */
function geminiPerMinute(retryDelay = "1s") {
  return {
    error: {
      code: 429,
      message:
        "You exceeded your current quota, please check your plan and billing details. * Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 10",
      status: "RESOURCE_EXHAUSTED",
      details: [
        {
          "@type": "type.googleapis.com/google.rpc.QuotaFailure",
          violations: [
            {
              quotaMetric: "generativelanguage.googleapis.com/generate_content_free_tier_requests",
              quotaId: "GenerateRequestsPerMinutePerProjectPerModel-FreeTier",
              quotaValue: "10"
            }
          ]
        },
        { "@type": "type.googleapis.com/google.rpc.Help", links: [{ description: "Learn more", url: "https://ai.google.dev/gemini-api/docs/rate-limits" }] },
        { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay }
      ]
    }
  };
}

const geminiPerDay = {
  error: {
    code: 429,
    message: "You exceeded your current quota, please check your plan and billing details.",
    status: "RESOURCE_EXHAUSTED",
    details: [
      {
        "@type": "type.googleapis.com/google.rpc.QuotaFailure",
        violations: [{ quotaMetric: "generativelanguage.googleapis.com/generate_content_free_tier_requests", quotaId: "GenerateRequestsPerDayPerProjectPerModel-FreeTier", quotaValue: "250" }]
      },
      { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "20s" }
    ]
  }
};

/** A model with no quota at all on this tier (limit 0): waiting does not help. */
const geminiNoQuota = {
  error: {
    code: 429,
    message: "You exceeded your current quota. * Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_input_token_count, limit: 0",
    status: "RESOURCE_EXHAUSTED",
    details: [
      {
        "@type": "type.googleapis.com/google.rpc.QuotaFailure",
        violations: [{ quotaMetric: "generativelanguage.googleapis.com/generate_content_free_tier_input_token_count", quotaId: "GenerateContentInputTokensPerModelPerMinute-FreeTier", quotaValue: "0" }]
      },
      { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "5s" }
    ]
  }
};

/** Gemini's 429 with no details at all. */
const geminiGeneric = { error: { code: 429, message: "Resource has been exhausted (e.g. check quota).", status: "RESOURCE_EXHAUSTED" } };

const okGemini = { candidates: [{ finishReason: "STOP", content: { parts: [{ text: "hi" }] } }] };

describe("Anthropic 529 overloaded_error", () => {
  it("is retried like a 503", async () => {
    const stub = sequence(json(529, overloaded), json(200, { ok: true }));
    const retries: ResilientFetchRetryInfo[] = [];
    const response = await resilientFetch("http://127.0.0.1:9/v1/messages", { method: "POST" }, { provider: "anthropic", baseDelayMs: 1, fetch: stub.fetch, onRetry: (info) => retries.push(info) });
    expect(response.status).toBe(200);
    expect(stub.fetch).toHaveBeenCalledTimes(2);
    expect(retries[0]).toMatchObject({ status: 529, reason: "status" });
  });

  it("waits as long as retry-after says, on a 529 and a 503", async () => {
    for (const status of [529, 503]) {
      const stub = sequence(json(status, overloaded, { "retry-after": "1" }), json(200, { ok: true }));
      const retries: ResilientFetchRetryInfo[] = [];
      await resilientFetch("http://127.0.0.1:9/v1/messages", { method: "POST" }, { provider: "anthropic", baseDelayMs: 1, fetch: stub.fetch, onRetry: (info) => retries.push(info) });
      expect(retries[0]!.delayMs, String(status)).toBe(1000);
    }
  });

  it("is reported as transient and retryable once the retries are spent", async () => {
    const stub = sequence(...[1, 2, 3, 4].map(() => json(529, overloaded, { "retry-after": "1" })));
    const error = await new AnthropicProviderAdapter()
      .generate(
        { provider: { providerId: "anthropic", model: "claude-sonnet-4-5", baseUrl: "http://127.0.0.1:9/v1", extra: {} }, messages: [{ role: "user", content: "hi" }] },
        { resolveSecret: async () => "k", fetch: stub.fetch }
      )
      .then(() => undefined, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(LLMProviderError);
    expect((error as LLMProviderError).statusCode).toBe(529);
    expect((error as LLMProviderError).retryable).toBe(true);
    expect((error as LLMProviderError).category).toBe("provider_transient");
  }, 30_000);
});

describe("Gemini 429 RESOURCE_EXHAUSTED", () => {
  it("retries a per-minute limit, waiting RetryInfo.retryDelay, although the message mentions quota and billing", async () => {
    const stub = sequence(json(429, geminiPerMinute("1.5s")), json(200, okGemini));
    const retries: ResilientFetchRetryInfo[] = [];
    const response = await resilientFetch("http://127.0.0.1:9/v1beta/models/m:generateContent", { method: "POST" }, { provider: "gemini", baseDelayMs: 1, fetch: stub.fetch, onRetry: (info) => retries.push(info) });
    expect(response.status).toBe(200);
    expect(retries).toHaveLength(1);
    expect(retries[0]!.delayMs).toBe(1500);
  });

  it("retries a 429 with no details (the generic '(e.g. check quota)' text) with backoff", async () => {
    const stub = sequence(json(429, geminiGeneric), json(200, okGemini));
    const response = await resilientFetch("http://127.0.0.1:9/x", { method: "POST" }, { provider: "gemini", baseDelayMs: 1, fetch: stub.fetch });
    expect(response.status).toBe(200);
    expect(stub.fetch).toHaveBeenCalledTimes(2);
  });

  it("does not retry a per-day quota or a quota of 0", async () => {
    for (const body of [geminiPerDay, geminiNoQuota]) {
      const stub = sequence(json(429, body), json(200, okGemini));
      const response = await resilientFetch("http://127.0.0.1:9/x", { method: "POST" }, { provider: "gemini", baseDelayMs: 1, fetch: stub.fetch });
      expect(response.status).toBe(429);
      expect(stub.fetch).toHaveBeenCalledTimes(1);
    }
  });

  it("keeps the OpenAI insufficient_quota 429 unretried (no structured details: the message decides, as before)", async () => {
    const body = { error: { message: "You exceeded your current quota, please check your plan and billing details.", type: "insufficient_quota", code: "insufficient_quota" } };
    const stub = sequence(json(429, body), json(200, {}));
    const response = await resilientFetch("http://127.0.0.1:9/x", { method: "POST" }, { provider: "openai", baseDelayMs: 1, fetch: stub.fetch });
    expect(response.status).toBe(429);
    expect(stub.fetch).toHaveBeenCalledTimes(1);
  });

  const geminiCall = (fetch: ReturnType<typeof sequence>["fetch"]) =>
    new GeminiProviderAdapter()
      .generate(
        { provider: { providerId: "gemini", model: "gemini-2.5-flash", baseUrl: "http://127.0.0.1:9/v1beta" }, messages: [{ role: "user", content: "hi" }] },
        { resolveSecret: async () => "k", fetch }
      )
      .then(() => undefined, (caught: unknown) => caught as LLMProviderError);

  it("the adapter's error says whether the quota is spent, so the agent and the node can decide without reading the text", async () => {
    const spent = await geminiCall(sequence(json(429, geminiPerDay)).fetch);
    expect(spent).toBeInstanceOf(LLMProviderError);
    expect(spent!.quotaExhausted).toBe(true);
    expect(spent!.retryable).toBe(false);

    const perMinute = await geminiCall(sequence(json(429, geminiPerMinute("0.01s")), json(429, geminiPerMinute("0.01s")), json(429, geminiPerMinute("0.01s")), json(429, geminiPerMinute("0.01s"))).fetch);
    expect(perMinute!.quotaExhausted).toBe(false);
    expect(perMinute!.retryable).toBe(true);
    expect(perMinute!.retryAfterMs).toBe(10);
  });
});

describe("Gemini 429: bounded waits and edge bodies", () => {
  it("does not wait out a RetryInfo delay longer than the request's share, and the error keeps the delay", async () => {
    const stub = sequence(json(429, geminiPerMinute("3600s")), json(200, okGemini));
    const response = await resilientFetch("http://127.0.0.1:9/x", { method: "POST" }, { provider: "gemini", baseDelayMs: 1, fetch: stub.fetch });
    expect(response.status).toBe(429);
    expect(stub.fetch).toHaveBeenCalledTimes(1);
    const error = await new GeminiProviderAdapter()
      .generate(
        { provider: { providerId: "gemini", model: "gemini-2.5-flash", baseUrl: "http://127.0.0.1:9/v1beta" }, messages: [{ role: "user", content: "hi" }] },
        { resolveSecret: async () => "k", fetch: sequence(json(429, geminiPerMinute("3600s"))).fetch }
      )
      .then(() => undefined, (caught: unknown) => caught as LLMProviderError);
    expect(error!.quotaExhausted).toBe(false);
    expect(error!.retryAfterMs).toBe(3_600_000);
  });

  it("stops once the RetryInfo waits add up past the share", async () => {
    const stub = sequence(...[1, 2, 3, 4].map(() => json(429, geminiPerMinute("0.02s"))));
    const retries: ResilientFetchRetryInfo[] = [];
    const response = await resilientFetch("http://127.0.0.1:9/x", { method: "POST" }, { provider: "gemini", maxRetryInfoWaitMs: 45, fetch: stub.fetch, onRetry: (info) => retries.push(info) });
    expect(response.status).toBe(429);
    expect(retries).toHaveLength(2);
    expect(stub.fetch).toHaveBeenCalledTimes(3);
  });

  it("a 429 with no details but 'limit: 0' in the message is spent", async () => {
    const body = { error: { code: 429, message: "Quota exceeded for metric: generate_content_free_tier_requests, limit: 0, model: gemini-2.5-pro", status: "RESOURCE_EXHAUSTED" } };
    const stub = sequence(json(429, body), json(200, okGemini));
    const response = await resilientFetch("http://127.0.0.1:9/x", { method: "POST" }, { provider: "gemini", baseDelayMs: 1, fetch: stub.fetch });
    expect(response.status).toBe(429);
    expect(stub.fetch).toHaveBeenCalledTimes(1);
  });

  it("reads a Google body wrapped in a one-element array", async () => {
    const stub = sequence(json(429, [geminiPerMinute("0.01s")]), json(200, okGemini));
    const response = await resilientFetch("http://127.0.0.1:9/x", { method: "POST" }, { provider: "gemini", baseDelayMs: 1, fetch: stub.fetch });
    expect(response.status).toBe(200);
  });

  it("leaves a non-Google body with an empty details list to the text check", async () => {
    const body = { error: { code: "429", message: "You exceeded your quota. Visit https://aka.ms/oai/quotaincrease", details: [] } };
    const stub = sequence(json(429, body), json(200, {}));
    const response = await resilientFetch("http://127.0.0.1:9/x", { method: "POST" }, { provider: "azure_openai", baseDelayMs: 1, fetch: stub.fetch });
    expect(response.status).toBe(429);
    expect(stub.fetch).toHaveBeenCalledTimes(1);
  });

  it("a 503 or 529 retry-after past the request's share of waiting returns the response at once", async () => {
    for (const status of [503, 529]) {
      const stub = sequence(json(status, overloaded, { "retry-after": "1" }), json(200, { ok: true }));
      const response = await resilientFetch("http://127.0.0.1:9/x", { method: "POST" }, { provider: "anthropic", baseDelayMs: 1, maxRetryInfoWaitMs: 500, fetch: stub.fetch });
      expect(response.status, String(status)).toBe(status);
      expect(stub.fetch).toHaveBeenCalledTimes(1);
    }
  });
});
