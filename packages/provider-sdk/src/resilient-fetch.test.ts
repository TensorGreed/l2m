import net from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ErrorCategory,
  LLMProviderError,
  connectionRefusedError,
  isConnectionRefused,
  readResponseText,
  resilientFetch,
  type ResilientFetchRetryInfo
} from "./resilient-fetch";
import { OpenAICompatibleProviderAdapter } from "./providers/openai-compatible";
import { OllamaProviderAdapter } from "./providers/ollama";
import type { LLMStreamChunk } from "./types";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** A body that sends `chunks` and then stays open without sending anything else. */
function stallingBody(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
    }
  });
}

describe("resilientFetch", () => {
  it("calls onRetry before each backoff wait and stops retrying when the caller aborts during backoff", async () => {
    const fetchMock = vi.fn(async () => new Response("unavailable", { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();
    const retries: ResilientFetchRetryInfo[] = [];

    const pending = resilientFetch(
      "https://provider.test/v1/chat",
      { method: "POST", signal: controller.signal },
      {
        provider: "test",
        maxRetries: 5,
        baseDelayMs: 10_000,
        onRetry: (info) => {
          retries.push(info);
          // Abort while the request waits out its first backoff.
          setTimeout(() => controller.abort(new Error("Run stopped by the user")), 20);
        }
      }
    );

    const startedAt = Date.now();
    const error = await pending.then(
      () => undefined,
      (caught: unknown) => caught
    );
    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expect(error).toBeInstanceOf(LLMProviderError);
    expect((error as LLMProviderError).message).toContain("Run stopped by the user");
    expect((error as LLMProviderError).retryable).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(retries).toHaveLength(1);
    expect(retries[0]).toMatchObject({ provider: "test", attempt: 1, maxRetries: 5, reason: "status", status: 503 });
    expect(retries[0].delayMs).toBeGreaterThanOrEqual(10_000);
  });

  it("does not send a request when the signal is already aborted", async () => {
    const fetchMock = vi.fn(async () => new Response("{}"));
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();
    controller.abort("canceled");
    await expect(resilientFetch("https://provider.test", { signal: controller.signal }, { provider: "test" })).rejects.toThrow(
      /aborted: canceled/
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("aborts an in-flight request when the caller's signal aborts, whatever the abort reason is", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
          })
      )
    );
    const controller = new AbortController();
    const pending = resilientFetch("https://provider.test", { signal: controller.signal }, { provider: "test", maxRetries: 3 });
    setTimeout(() => controller.abort({ category: "workflow_timeout" }), 10);
    await expect(pending).rejects.toBeInstanceOf(LLMProviderError);
  });
});

describe("bounded body reads", () => {
  it("fails a body larger than 8 MB instead of holding it", async () => {
    const block = new TextEncoder().encode("x".repeat(1024 * 1024));
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent++ < 10) controller.enqueue(block);
        else controller.close();
      }
    });
    await expect(readResponseText(new Response(body), { timeoutMs: 5_000, provider: "test" })).rejects.toThrow(/larger than 8 MB/);
    expect(sent).toBeLessThanOrEqual(10);
  });

  it("model calls ask fetch not to follow redirects", async () => {
    const seen: RequestInit[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      seen.push(init);
      return new Response(null, { status: 307, headers: { location: "http://169.254.169.254/" } });
    }));
    const response = await resilientFetch("https://provider.test", {}, { provider: "test", maxRetries: 0 });
    expect(response.status).toBe(307);
    expect(seen[0]?.redirect).toBe("manual");
  });

  it("fails a body that stalls after the headers instead of waiting forever", async () => {
    const response = new Response(stallingBody(['{"choices":']), { status: 200 });
    await expect(readResponseText(response, { timeoutMs: 50, provider: "test" })).rejects.toMatchObject({
      category: ErrorCategory.TIMEOUT,
      message: expect.stringContaining("not fully received within 50ms")
    });
  });

  it("stops a stalled body read when the caller aborts", async () => {
    const controller = new AbortController();
    const response = new Response(stallingBody(["partial"]), { status: 200 });
    setTimeout(() => controller.abort("Workflow execution canceled."), 10);
    await expect(
      readResponseText(response, { timeoutMs: 60_000, signal: controller.signal, provider: "test" })
    ).rejects.toThrow(/aborted: Workflow execution canceled\./);
  });
});

describe("stream idle timeout", () => {
  it("fails a stream that stops sending chunks", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(stallingBody(['data: {"choices":[{"delta":{"content":"Hel"}}]}\n\n']), {
          status: 200,
          headers: { "content-type": "text/event-stream" }
        })
      )
    );
    const adapter = new OpenAICompatibleProviderAdapter();
    const received: LLMStreamChunk[] = [];
    const consume = async () => {
      for await (const chunk of adapter.generateStream(
        {
          provider: { providerId: "openai_compatible", model: "m", baseUrl: "http://provider.test/v1", extra: { streamIdleTimeoutMs: 60 } },
          messages: [{ role: "user", content: "hi" }]
        },
        { resolveSecret: async () => undefined }
      )) {
        received.push(chunk);
      }
    };

    await expect(consume()).rejects.toThrow(/stream sent no data for 60ms/);
    expect(received).toEqual([{ type: "text_delta", textDelta: "Hel" }]);
  });

  it("passes the run's signal to the request and stops the stream when it aborts", async () => {
    let requestSignal: AbortSignal | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        requestSignal = init?.signal ?? undefined;
        return new Response(stallingBody([]), { status: 200 });
      })
    );
    const controller = new AbortController();
    const adapter = new OpenAICompatibleProviderAdapter();
    const consume = async () => {
      for await (const chunk of adapter.generateStream(
        { provider: { providerId: "openai_compatible", model: "m", baseUrl: "http://provider.test/v1" }, messages: [{ role: "user", content: "hi" }] },
        { resolveSecret: async () => undefined, signal: controller.signal }
      )) {
        void chunk;
      }
    };
    setTimeout(() => controller.abort("Workflow execution canceled."), 20);
    await expect(consume()).rejects.toThrow(/aborted/);
    expect(requestSignal?.aborted).toBe(true);
  });

  it("throws a categorized LLMProviderError for a non-OK model response", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response('{"error":"bad key"}', { status: 401 })));
    const adapter = new OpenAICompatibleProviderAdapter();
    const call = adapter.generate(
      { provider: { providerId: "openai_compatible", model: "m", baseUrl: "http://provider.test/v1" }, messages: [{ role: "user", content: "hi" }] },
      { resolveSecret: async () => undefined }
    );
    await expect(call).rejects.toBeInstanceOf(LLMProviderError);
    await expect(call).rejects.toMatchObject({
      category: ErrorCategory.PROVIDER_AUTH,
      statusCode: 401,
      retryable: false,
      message: expect.stringContaining("request failed (401)")
    });
  });
});

/** A local port nothing listens on: a server is bound to it and closed again. */
async function deadPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

describe("a refused connection", () => {
  it("fails at once, with no retry, naming the address (Ollama and OpenAI-compatible)", async () => {
    const port = await deadPort();
    for (const [adapter, providerId] of [
      [new OllamaProviderAdapter(), "ollama"],
      [new OpenAICompatibleProviderAdapter(), "openai-compatible"]
    ] as const) {
      const retries: ResilientFetchRetryInfo[] = [];
      const started = Date.now();
      const error = await adapter
        .generate(
          { provider: { providerId, model: "m", baseUrl: `http://127.0.0.1:${port}/v1` }, messages: [{ role: "user", content: "hi" }] },
          { resolveSecret: async () => undefined, onRetry: (info) => retries.push(info) }
        )
        .then(
          () => undefined,
          (caught: unknown) => caught
        );
      expect(error).toBeInstanceOf(LLMProviderError);
      const failure = error as LLMProviderError;
      expect(failure.message).toContain(`could not connect to http://127.0.0.1:${port}/v1/chat/completions: connection refused`);
      expect(failure.category).toBe(ErrorCategory.NETWORK);
      expect(failure.retryAttempts).toBe(1);
      expect(retries).toEqual([]);
      // The first backoff alone would be at least a second.
      expect(Date.now() - started).toBeLessThan(1000);
    }
  });

  it("still retries other network failures", async () => {
    const fetchMock = vi.fn(async () => {
      throw new TypeError("fetch failed", { cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) });
    });
    const retries: ResilientFetchRetryInfo[] = [];
    await expect(
      resilientFetch("http://127.0.0.1:9/v1/chat/completions", undefined, { maxRetries: 1, baseDelayMs: 1, provider: "ollama", fetch: fetchMock, onRetry: (info) => retries.push(info) })
    ).rejects.toThrow(/failed after 2 attempt/);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(retries).toHaveLength(1);
  });

  it("recognises a refusal under fetch's cause, and one per address (IPv4 and IPv6)", () => {
    const refused = (address: string) => Object.assign(new Error(`connect ECONNREFUSED ${address}`), { code: "ECONNREFUSED" });
    expect(isConnectionRefused(new TypeError("fetch failed", { cause: refused("127.0.0.1:11434") }))).toBe(true);
    expect(isConnectionRefused(new TypeError("fetch failed", { cause: new AggregateError([refused("::1:11434"), refused("127.0.0.1:11434")]) }))).toBe(true);
    expect(isConnectionRefused(new TypeError("fetch failed", { cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }) }))).toBe(false);
    expect(isConnectionRefused(new TypeError("fetch failed"))).toBe(false);
  });

  it("inside a container, suggests host.docker.internal for localhost, and never shows credentials or the query", () => {
    const cause = new Error("refused");
    const ollama = connectionRefusedError("ollama", "http://localhost:11434/v1/chat/completions", cause, { inContainer: true });
    expect(ollama.message).toContain("could not connect to http://localhost:11434/v1/chat/completions");
    expect(ollama.message).toContain("use http://host.docker.internal:11434/v1 (set OLLAMA_BASE_URL, or the model's Base URL)");
    const other = connectionRefusedError("openai-compatible", "http://user:pw@127.0.0.1:8000/v1/chat/completions?key=abc", cause, { inContainer: true });
    expect(other.message).toContain("could not connect to http://127.0.0.1:8000/v1/chat/completions:");
    expect(other.message).toContain("use http://host.docker.internal:8000.");
    expect(other.message).not.toMatch(/pw|key=abc/);
    expect(connectionRefusedError("ollama", "http://localhost:11434/v1", cause, { inContainer: false }).message).not.toContain("host.docker.internal");
    expect(connectionRefusedError("ollama", "http://ollama.internal:11434/v1", cause, { inContainer: true }).message).not.toContain("host.docker.internal");
  });
});
