import { afterEach, describe, expect, it, vi } from "vitest";
import { GeminiProviderAdapter, extractGeminiUsage } from "./gemini";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Gemini usage", () => {
  it("bills thinking as output and a built-in tool's prompt as input", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            candidates: [{ finishReason: "STOP", content: { parts: [{ text: "hi" }] } }],
            usageMetadata: {
              promptTokenCount: 100,
              cachedContentTokenCount: 60,
              toolUsePromptTokenCount: 10,
              candidatesTokenCount: 5,
              thoughtsTokenCount: 300,
              totalTokenCount: 415
            }
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        )
      )
    );
    const response = await new GeminiProviderAdapter().generate(
      { provider: { providerId: "gemini", model: "gemini-2.5-flash" }, messages: [{ role: "user", content: "hello" }] },
      { resolveSecret: async () => "key" }
    );
    expect(response.usage).toEqual({ inputTokens: 110, outputTokens: 305, totalTokens: 415, cachedInputTokens: 60 });
  });

  it("keeps a plain response as it was and answers undefined for no usage", () => {
    expect(extractGeminiUsage({ promptTokenCount: 15, candidatesTokenCount: 6, totalTokenCount: 21 })).toEqual({ inputTokens: 15, outputTokens: 6, totalTokens: 21 });
    expect(extractGeminiUsage(undefined)).toBeUndefined();
    expect(extractGeminiUsage({})).toBeUndefined();
  });
});

/** A fetch that records each request and answers `body`; the global fetch fails the test if anything skips it. */
function localGemini(body: unknown = { candidates: [{ finishReason: "STOP", content: { parts: [{ text: "ok" }] } }] }) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      throw new Error("the global fetch must not be used here");
    })
  );
  const seen: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = [];
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    seen.push({ url, headers: new Headers(init.headers), body: init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {} });
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  });
  return { fetch, seen };
}

describe("Gemini base URL", () => {
  it("sends the call to the node's base URL, with the key in x-goog-api-key and not in the URL", async () => {
    const stub = localGemini();
    await new GeminiProviderAdapter().generate(
      { provider: { providerId: "gemini", model: "gemini-2.5-flash", baseUrl: "http://127.0.0.1:9/gateway/v1beta/" }, messages: [{ role: "user", content: "hi" }] },
      { resolveSecret: async () => "node-key", fetch: stub.fetch }
    );
    expect(stub.seen[0]!.url).toBe("http://127.0.0.1:9/gateway/v1beta/models/gemini-2.5-flash:generateContent");
    expect(stub.seen[0]!.headers.get("x-goog-api-key")).toBe("node-key");
    expect(stub.seen[0]!.url).not.toContain("node-key");
  });

  it("adds the API version to Google's own host given without a path", async () => {
    const stub = localGemini();
    await new GeminiProviderAdapter().generate(
      { provider: { providerId: "gemini", model: "gemini-2.5-flash", baseUrl: "https://generativelanguage.googleapis.com/" }, messages: [{ role: "user", content: "hi" }] },
      { resolveSecret: async () => "node-key", fetch: stub.fetch }
    );
    expect(stub.seen[0]!.url).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent");
  });

  it("keeps Google's endpoint when no base URL is set", async () => {
    const stub = localGemini();
    await new GeminiProviderAdapter().generate(
      { provider: { providerId: "gemini", model: "models/gemini-2.5-flash" }, messages: [{ role: "user", content: "hi" }] },
      { resolveSecret: async () => "node-key", fetch: stub.fetch }
    );
    expect(stub.seen[0]!.url).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent");
  });

  it("never sends GEMINI_API_KEY to a base URL a node chose", async () => {
    const stub = localGemini();
    vi.stubEnv("GEMINI_API_KEY", "deployment-key");
    try {
      await expect(
        new GeminiProviderAdapter().generate(
          { provider: { providerId: "gemini", model: "gemini-2.5-flash", baseUrl: "http://127.0.0.1:9/v1beta" }, messages: [{ role: "user", content: "hi" }] },
          { resolveSecret: async () => undefined, fetch: stub.fetch }
        )
      ).rejects.toThrow(/API key secret for a custom base URL/);
      expect(stub.fetch).not.toHaveBeenCalled();
      const result = await new GeminiProviderAdapter().testConnection(
        { providerId: "gemini", model: "gemini-2.5-flash", baseUrl: "http://127.0.0.1:9/v1beta" },
        { resolveSecret: async () => undefined, fetch: stub.fetch }
      );
      expect(result.ok).toBe(false);
      expect(stub.fetch).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("the connection test uses the base URL and the context's fetch too", async () => {
    const stub = localGemini({ name: "models/gemini-2.5-flash", displayName: "Gemini 2.5 Flash" });
    const result = await new GeminiProviderAdapter().testConnection(
      { providerId: "gemini", model: "gemini-2.5-flash", baseUrl: "http://127.0.0.1:9/v1beta" },
      { resolveSecret: async () => "node-key", fetch: stub.fetch }
    );
    expect(result.ok).toBe(true);
    expect(stub.seen[0]!.url).toBe("http://127.0.0.1:9/v1beta/models/gemini-2.5-flash");
    expect(stub.seen[0]!.headers.get("x-goog-api-key")).toBe("node-key");
  });
});

describe("Gemini replies cut off at the output limit", () => {
  it("a MAX_TOKENS reply that holds a function call says length, not tool_calls", async () => {
    const stub = localGemini({
      candidates: [{ finishReason: "MAX_TOKENS", content: { parts: [{ functionCall: { name: "files__write", args: { path: "a" } } }] } }]
    });
    const response = await new GeminiProviderAdapter().generate(
      { provider: { providerId: "gemini", model: "gemini-2.5-flash", baseUrl: "http://127.0.0.1:9/v1beta" }, messages: [{ role: "user", content: "hi" }] },
      { resolveSecret: async () => "k", fetch: stub.fetch }
    );
    expect(response.toolCalls).toHaveLength(1);
    expect(response.finishReason).toBe("length");
  });
});

describe("Gemini parallel function calls", () => {
  it("sends every result of one model turn back in a single user turn, in the order of the calls", async () => {
    const stub = localGemini();
    await new GeminiProviderAdapter().generate(
      {
        provider: { providerId: "gemini", model: "gemini-2.5-flash", baseUrl: "http://127.0.0.1:9/v1beta" },
        messages: [
          { role: "user", content: "weather in two cities" },
          { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "weather", arguments: { city: "Paris" } }, { id: "c2", name: "weather", arguments: { city: "Rome" } }] },
          { role: "tool", toolCallId: "c1", name: "weather", content: "20C" },
          { role: "tool", toolCallId: "c2", name: "weather", content: "25C" },
          { role: "assistant", content: "", toolCalls: [{ id: "c3", name: "time", arguments: {} }] },
          { role: "tool", toolCallId: "c3", name: "time", content: "noon" }
        ]
      },
      { resolveSecret: async () => "k", fetch: stub.fetch }
    );
    const contents = stub.seen[0]!.body.contents as Array<{ role: string; parts: Array<Record<string, { response?: { content?: unknown } }>> }>;
    expect(contents.map((content) => [content.role, content.parts.length])).toEqual([
      ["user", 1],
      ["model", 2],
      ["user", 2],
      ["model", 1],
      ["user", 1]
    ]);
    expect(contents[2]!.parts.map((part) => part.functionResponse?.response?.content)).toEqual(["20C", "25C"]);
  });
});

describe("Gemini tool schemas", () => {
  it("turns a type list into one type plus nullable, and gives an array without item schema string items", async () => {
    const stub = localGemini();
    await new GeminiProviderAdapter().generate(
      {
        provider: { providerId: "gemini", model: "gemini-2.5-flash", baseUrl: "http://127.0.0.1:9/v1beta" },
        messages: [{ role: "user", content: "hi" }],
        tools: [{ name: "t", description: "", inputSchema: { type: "object", properties: { note: { type: ["string", "null"] }, tags: { type: "array", items: {} } } } }]
      },
      { resolveSecret: async () => "k", fetch: stub.fetch }
    );
    const declarations = (stub.seen[0]!.body.tools as Array<{ functionDeclarations: Array<{ parameters: { properties: Record<string, unknown> } }> }>)[0]!.functionDeclarations;
    expect(declarations[0]!.parameters.properties.note).toEqual({ type: "string", nullable: true });
    expect(declarations[0]!.parameters.properties.tags).toEqual({ type: "array", items: { type: "string" } });
  });
});
