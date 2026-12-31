import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage } from "@ai-orchestrator/shared";
import type { LLMStreamChunk } from "../types";
import { LLMProviderError } from "../resilient-fetch";
import { OpenAICompatibleProviderAdapter } from "./openai-compatible";
import { OllamaProviderAdapter } from "./ollama";
import { applyOpenAIParameters, readOpenAIStream, STREAM_BUFFER_MAX_CHARS } from "./openai-wire";

const ctx = { resolveSecret: async () => undefined };
const provider = { providerId: "openai_compatible", model: "local", baseUrl: "http://compat.test/v1" };
const messages: ChatMessage[] = [{ role: "user", content: "hi" }];

function bodyResponse(text: string, contentType: string): Response {
  return new Response(text, { status: 200, headers: { "content-type": contentType } });
}

function sse(events: string[]): string {
  return events.map((event) => `data: ${event}\n\n`).join("");
}

function stubFetch(...responses: Response[]) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      const next = responses.shift();
      if (!next) throw new Error("unexpected extra request");
      return next;
    })
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

async function collect(stream: AsyncGenerator<LLMStreamChunk>): Promise<LLMStreamChunk[]> {
  const out: LLMStreamChunk[] = [];
  for await (const chunk of stream) out.push(chunk);
  return out;
}

async function failureOf(stream: AsyncGenerator<LLMStreamChunk>): Promise<Error | null> {
  return collect(stream).then(
    () => null,
    (error: unknown) => error as Error
  );
}

describe("a server that ignores stream:true", () => {
  it("reads a plain JSON chat completion as the answer", async () => {
    stubFetch(
      bodyResponse(
        JSON.stringify({ choices: [{ message: { content: "billing" }, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 } }),
        "application/json"
      )
    );
    const chunks = await collect(new OpenAICompatibleProviderAdapter().generateStream!({ provider, messages }, ctx));
    expect(chunks).toEqual([
      { type: "text_delta", textDelta: "billing" },
      { type: "finish", reason: "stop" },
      { type: "usage", usage: { inputTokens: 5, outputTokens: 1, totalTokens: 6 } }
    ]);
  });

  it("reads pretty-printed JSON with blank lines and tool calls", async () => {
    const json = JSON.stringify(
      {
        choices: [
          {
            message: { content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "lookup", arguments: "{\"q\":\"x\"}" } }] }
          }
        ]
      },
      null,
      2
    ).replace("\n", "\n\n");
    stubFetch(bodyResponse(json, "application/json"));
    const chunks = await collect(new OpenAICompatibleProviderAdapter().generateStream!({ provider, messages }, ctx));
    expect(chunks).toEqual([
      { type: "tool_call_delta", index: 0, toolCallId: "c1", name: "lookup", argumentsDelta: "{\"q\":\"x\"}" },
      { type: "finish", reason: "tool_calls" }
    ]);
  });

  it("counts as an orderly end under strictStream", async () => {
    stubFetch(bodyResponse(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), "application/json"));
    const chunks = await collect(new OpenAICompatibleProviderAdapter().generateStream!({ provider, messages, options: { strictStream: true } }, ctx));
    expect(chunks[0]).toEqual({ type: "text_delta", textDelta: "ok" });
  });

  it("applies to the Ollama adapter too", async () => {
    stubFetch(bodyResponse(JSON.stringify({ choices: [{ message: { content: "hello" } }] }), "application/json"));
    const chunks = await collect(
      new OllamaProviderAdapter().generateStream!({ provider: { providerId: "ollama", model: "m", baseUrl: "http://ollama.test/v1" }, messages }, ctx)
    );
    expect(chunks[0]).toEqual({ type: "text_delta", textDelta: "hello" });
  });

  it("fails on a JSON error body, without the upstream's text", async () => {
    stubFetch(bodyResponse(JSON.stringify({ error: { message: "secret host down" } }), "application/json"));
    const failure = await failureOf(new OpenAICompatibleProviderAdapter().generateStream!({ provider, messages }, ctx));
    expect(failure).toBeInstanceOf(LLMProviderError);
    expect(failure!.message).toContain("with an error");
    expect(failure!.message).not.toContain("secret host");
  });

  it("fails on a body that is neither a stream nor a completion", async () => {
    stubFetch(bodyResponse("<html>gateway</html>", "text/html"));
    const failure = await failureOf(new OpenAICompatibleProviderAdapter().generateStream!({ provider, messages }, ctx));
    expect(failure).toBeInstanceOf(LLMProviderError);
    expect(failure!.message).toContain("neither a stream nor a chat completion");
  });
});

describe("an empty stream", () => {
  it("fails on an empty body instead of answering with empty text", async () => {
    stubFetch(bodyResponse("", "text/event-stream"));
    const failure = await failureOf(new OpenAICompatibleProviderAdapter().generateStream!({ provider, messages }, ctx));
    expect(failure).toBeInstanceOf(LLMProviderError);
    expect(failure!.message).toContain("empty stream");
  });

  it("fails on events that carry no text, tool call or finish reason", async () => {
    stubFetch(bodyResponse(sse([JSON.stringify({ choices: [{ delta: { role: "assistant" } }] }), "[DONE]"]), "text/event-stream"));
    const failure = await failureOf(new OpenAICompatibleProviderAdapter().generateStream!({ provider, messages }, ctx));
    expect(failure).toBeInstanceOf(LLMProviderError);
    expect(failure!.message).toContain("without any answer");
  });

  it("accepts a finish reason with no text (the model chose to say nothing)", async () => {
    stubFetch(bodyResponse(sse([JSON.stringify({ choices: [{ delta: {}, finish_reason: "length" }] }), "[DONE]"]), "text/event-stream"));
    const chunks = await collect(new OpenAICompatibleProviderAdapter().generateStream!({ provider, messages }, ctx));
    expect(chunks).toEqual([{ type: "finish", reason: "length" }]);
  });

  it("accepts a finish reason outside the OpenAI vocabulary with no text", async () => {
    stubFetch(bodyResponse(sse([JSON.stringify({ choices: [{ delta: {}, finish_reason: "eos" }] }), "[DONE]"]), "text/event-stream"));
    expect(await collect(new OpenAICompatibleProviderAdapter().generateStream!({ provider, messages }, ctx))).toEqual([]);
  });

  it("still reads a normal stream unchanged", async () => {
    stubFetch(
      bodyResponse(
        sse([JSON.stringify({ choices: [{ delta: { content: "a" } }] }), JSON.stringify({ choices: [{ delta: { content: "b" }, finish_reason: "stop" }] }), "[DONE]"]),
        "text/event-stream"
      )
    );
    const chunks = await collect(new OpenAICompatibleProviderAdapter().generateStream!({ provider, messages }, ctx));
    expect(chunks).toEqual([
      { type: "text_delta", textDelta: "a" },
      { type: "text_delta", textDelta: "b" },
      { type: "finish", reason: "stop" }
    ]);
  });

  it("reads a plain body split across many reads", async () => {
    const json = JSON.stringify({ choices: [{ message: { content: "split answer" } }] });
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let at = 0; at < json.length; at += 7) controller.enqueue(encoder.encode(json.slice(at, at + 7)));
        controller.close();
      }
    });
    const chunks = await collect(
      readOpenAIStream(body, { idleTimeoutMs: 5_000, provider: "openai_compatible", timeoutMessage: "stalled" })
    );
    expect(chunks[0]).toEqual({ type: "text_delta", textDelta: "split answer" });
  });
});

describe("memory caps on a response", () => {
  function chunked(parts: string[]): ReadableStream<Uint8Array> {
    const encoder = new TextEncoder();
    return new ReadableStream<Uint8Array>({
      start(controller) {
        for (const part of parts) controller.enqueue(encoder.encode(part));
        controller.close();
      }
    });
  }
  const read = (body: ReadableStream<Uint8Array>) =>
    collect(readOpenAIStream(body, { idleTimeoutMs: 5_000, provider: "openai_compatible", timeoutMessage: "stalled" }));
  const MB = 1024 * 1024;

  it("fails on a plain body larger than the cap instead of holding it", async () => {
    const block = "x".repeat(MB);
    const failure = await read(chunked(['{"choices":[{"message":{"content":"', ...Array.from({ length: 9 }, () => block), '"}}]}'])).then(
      () => null,
      (error: unknown) => error as Error
    );
    expect(failure).toBeInstanceOf(LLMProviderError);
    expect(failure!.message).toContain("larger than 8 MB");
    expect(STREAM_BUFFER_MAX_CHARS).toBe(8 * MB);
  });

  it("fails on one SSE event larger than the cap", async () => {
    const block = "y".repeat(MB);
    const failure = await read(
      chunked([`data: ${JSON.stringify({ choices: [{ delta: { content: "a" } }] })}\n\n`, "data: {\"choices\":[{\"delta\":{\"content\":\"", ...Array.from({ length: 9 }, () => block)])
    ).then(
      () => null,
      (error: unknown) => error as Error
    );
    expect(failure).toBeInstanceOf(LLMProviderError);
    expect(failure!.message).toContain("stream event larger than 8 MB");
  });

  it("finds event boundaries split across chunks, including CRLF ones", async () => {
    const event = `data: ${JSON.stringify({ choices: [{ delta: { content: "a" } }] })}`;
    const stop = `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}`;
    const chunks = await read(chunked([event + "\r\n", "\r", "\n" + event + "\n", "\n" + stop + "\r\n\r", "\n"]));
    expect(chunks.filter((chunk) => chunk.type === "text_delta")).toHaveLength(2);
    expect(chunks.some((chunk) => chunk.type === "finish")).toBe(true);
  });

  it("reads a long stream of small events whose total is past the cap", async () => {
    const event = `data: ${JSON.stringify({ choices: [{ delta: { content: "z".repeat(1000) } }] })}\n\n`;
    const parts = Array.from({ length: 9 * 1024 }, () => event);
    const chunks = await read(chunked(parts));
    expect(chunks.filter((chunk) => chunk.type === "text_delta")).toHaveLength(9 * 1024);
  });
});

describe("SSE line endings and fields (WHATWG HTML 9.2.6)", () => {
  function chunked(parts: string[]): ReadableStream<Uint8Array> {
    const encoder = new TextEncoder();
    return new ReadableStream<Uint8Array>({
      start(controller) {
        for (const part of parts) controller.enqueue(encoder.encode(part));
        controller.close();
      }
    });
  }
  const read = (body: ReadableStream<Uint8Array>, strict = false) =>
    collect(readOpenAIStream(body, { idleTimeoutMs: 5_000, provider: "openai_compatible", timeoutMessage: "stalled", strict }));
  const delta = (content: string) => JSON.stringify({ choices: [{ delta: { content } }] });
  const stop = JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] });

  it("splits events on lone CR line endings", async () => {
    const text = `: keep-alive\rdata: ${delta("a")}\r\rdata: ${delta("b")}\r\rdata: ${stop}\r\rdata: [DONE]\r\r`;
    expect(await read(chunked([text]), true)).toEqual([
      { type: "text_delta", textDelta: "a" },
      { type: "text_delta", textDelta: "b" },
      { type: "finish", reason: "stop" }
    ]);
  });

  it("reads a CRLF split across reads as one line end, and multi-line data joined with LF", async () => {
    const parts = [`data: ${delta("a")}\r`, `\n\r`, `\ndata: {"choices":[{"delta":\r\ndata: {"content":"b"}}]}\r\n\r\n`, `data: ${stop}\n\n`];
    expect(await read(chunked(parts))).toEqual([
      { type: "text_delta", textDelta: "a" },
      { type: "text_delta", textDelta: "b" },
      { type: "finish", reason: "stop" }
    ]);
  });

  it("keeps the spaces of a data value after the one the field separator allows", async () => {
    // `data:` + one space + the value: the value keeps its own leading space, so the text delta is " hi".
    const parts = [`data: {"choices":[{"delta":{"content":`, `"\\u0020hi"}}]}\n\n`, `data:  ${stop}\n\n`, "data:  [DONE]\n\n"];
    expect(await read(chunked(parts), true)).toEqual([
      { type: "text_delta", textDelta: " hi" },
      { type: "finish", reason: "stop" }
    ]);
  });

  it("finds an error event on CR line endings in strict mode", async () => {
    const failure = await read(chunked([`data: ${delta("a")}\r\revent: error\rdata: {"message":"boom"}\r\r`]), true).then(
      () => null,
      (error: unknown) => error as Error
    );
    expect(failure?.message).toContain("error event");
  });
});

describe("max_completion_tokens for OpenAI reasoning models", () => {
  const payloadFor = (providerId: string, model: string, options?: { maxCompletionTokens?: boolean }) => {
    const payload: Record<string, unknown> = {};
    applyOpenAIParameters(payload, { providerId, model, maxTokens: 512 }, undefined, options);
    return payload;
  };

  it("sends max_completion_tokens to o-series and GPT-5 models on OpenAI and Azure OpenAI", () => {
    for (const model of ["o1", "o1-mini", "o3", "o3-mini-2025-01-31", "o4-mini", "gpt-5", "gpt-5-mini", "gpt-5.1", "openai/o3"]) {
      expect(payloadFor("openai", model), model).toEqual(expect.objectContaining({ max_completion_tokens: 512 }));
      expect(payloadFor("openai", model), model).not.toHaveProperty("max_tokens");
    }
    expect(payloadFor("azure_openai", "o3-mini")).toEqual(expect.objectContaining({ max_completion_tokens: 512 }));
  });

  it("sends reasoning models no default temperature, but a temperature the node sets", () => {
    expect(payloadFor("openai", "o3")).not.toHaveProperty("temperature");
    expect(payloadFor("azure_openai", "gpt-5-mini")).not.toHaveProperty("temperature");
    const explicit: Record<string, unknown> = {};
    applyOpenAIParameters(explicit, { providerId: "openai", model: "gpt-5", temperature: 1 }, undefined, undefined);
    expect(explicit.temperature).toBe(1);
    expect(payloadFor("openai", "gpt-4o-mini")).toEqual(expect.objectContaining({ temperature: 0.2 }));
  });

  it("keeps max_tokens for other models and for OpenAI-compatible servers, and the gateway's choice", () => {
    expect(payloadFor("openai", "gpt-4o-mini")).toEqual(expect.objectContaining({ max_tokens: 512 }));
    expect(payloadFor("openai", "gpt-4o-mini", { maxCompletionTokens: true })).toEqual(expect.objectContaining({ max_completion_tokens: 512 }));
    expect(payloadFor("openai", "omni-moderation")).toEqual(expect.objectContaining({ max_tokens: 512 }));
    expect(payloadFor("openai_compatible", "o3")).toEqual(expect.objectContaining({ max_tokens: 512 }));
    expect(payloadFor("ollama", "gpt-5")).toEqual(expect.objectContaining({ max_tokens: 512 }));
    expect(payloadFor("azure_openai", "gpt-4o")).toEqual(expect.objectContaining({ max_tokens: 512 }));
  });
});

describe("a reply cut off at the length limit", () => {
  it("says length even when it holds tool calls", async () => {
    stubFetch(
      new Response(
        JSON.stringify({
          choices: [{ finish_reason: "length", message: { content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "files__write", arguments: '{"path": "a", "body": "unfinish' } }] } }]
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      )
    );
    const response = await new OpenAICompatibleProviderAdapter().generate({ provider, messages }, ctx);
    expect(response.toolCalls).toHaveLength(1);
    expect(response.finishReason).toBe("length");
  });
});
