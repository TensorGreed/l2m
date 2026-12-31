import type { LLMCallResponse, LLMFinishReason, LLMUsage, ProviderDefinition, ToolCall, ChatMessage } from "@ai-orchestrator/shared";
import type { LLMProviderAdapter, ProviderCallOptions, ProviderCallRequest, ProviderExecutionContext } from "../types";
import { PROVIDER_DEFAULT_BASE_URLS, envKeyMayGoTo } from "../default-base-urls";
import { providerHttpError, readResponseJson, readResponseText, resilientFetch } from "../resilient-fetch";

const ANTHROPIC_TIMEOUT_MS = 60_000;

/** Model used when an Anthropic provider config names none. */
export const DEFAULT_ANTHROPIC_MODEL = "claude-sonnet-5-5";

/**
 * Anthropic's usage in L2M's terms. Anthropic reports the prompt in three parts: `input_tokens` (after the last cache
 * breakpoint), `cache_read_input_tokens` and `cache_creation_input_tokens`. L2M's `inputTokens` is the whole prompt,
 * as OpenAI's `prompt_tokens` and Gemini's `promptTokenCount` are, with the cache reads also in `cachedInputTokens`,
 * so cost estimates bill the reads at the cached rate and the rest at the input rate. Cache writes are billed at the
 * input rate (Anthropic charges more for them; L2M never asks Anthropic to cache, so it sends none).
 */
export function extractAnthropicUsage(raw: unknown): LLMUsage | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const fields = raw as Record<string, unknown>;
  const count = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined);
  const uncached = count(fields.input_tokens);
  const cacheRead = count(fields.cache_read_input_tokens);
  const cacheWrite = count(fields.cache_creation_input_tokens);
  const usage: LLMUsage = {};
  if (uncached !== undefined || cacheRead !== undefined || cacheWrite !== undefined) {
    usage.inputTokens = (uncached ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0);
  }
  const output = count(fields.output_tokens);
  if (output !== undefined) usage.outputTokens = output;
  if (cacheRead !== undefined) usage.cachedInputTokens = cacheRead;
  if (usage.inputTokens !== undefined && usage.outputTokens !== undefined) usage.totalTokens = usage.inputTokens + usage.outputTokens;
  return Object.keys(usage).length > 0 ? usage : undefined;
}

const SAMPLING_PARAMS = ["temperature", "top_p", "top_k"] as const;

/**
 * True for Claude models that reject the sampling parameters (temperature,
 * top_p, top_k) and budget-based extended thinking: the Fable / Mythos
 * families, every 5-generation model, and Opus 4.7 / 4.8. Older models
 * (Claude 3.x, 4.0 - 4.6) still accept them.
 */
export function anthropicModelRejectsSampling(model: string): boolean {
  const parsed = parseClaudeModel(model);
  if (!parsed) {
    return false;
  }
  if (parsed.family === "fable" || parsed.family === "mythos") {
    return true;
  }
  if (parsed.major >= 5) {
    return true;
  }
  return parsed.major === 4 && parsed.minor >= 7;
}

interface ClaudeModelVersion {
  family: "opus" | "sonnet" | "haiku" | "fable" | "mythos";
  major: number;
  minor: number;
}

/** Family and version of a Claude model id (`claude-opus-5-5`, `claude-opus-5-5-20261101`, `us.anthropic.claude-...`). */
function parseClaudeModel(model: string): ClaudeModelVersion | undefined {
  const match = /claude-(opus|sonnet|haiku|fable|mythos)-(\d+)(?:-(\d{1,2}))?(?!\d)/.exec(model.trim().toLowerCase());
  if (!match) return undefined;
  return { family: match[1] as ClaudeModelVersion["family"], major: Number(match[2]), minor: match[3] ? Number(match[3]) : 0 };
}

/**
 * Claude models that answer forced tool use (`tool_choice` of type `any` or `tool`) with a 400 error whatever the
 * thinking settings, as Anthropic's "Define tools" page lists them under "Forcing tool use". Every other model
 * accepts forced tool use, except with budget-based extended thinking (see `anthropicThinkingMode`).
 */
export const ANTHROPIC_MODELS_WITHOUT_FORCED_TOOL_USE: ReadonlyArray<Readonly<ClaudeModelVersion>> = Object.freeze([
  { family: "fable", major: 5, minor: 2 },
  { family: "fable", major: 5, minor: 1 },
  { family: "mythos", major: 5, minor: 2 },
  { family: "mythos", major: 5, minor: 1 },
  { family: "opus", major: 5, minor: 6 },
  { family: "opus", major: 5, minor: 5 },
  { family: "sonnet", major: 5, minor: 6 },
  { family: "sonnet", major: 5, minor: 5 }
]);

/**
 * The `thinking` the adapter sends for a provider config's `extra`: `adaptive` on models that reject budget-based
 * thinking, `enabled` (with `budget_tokens`) on earlier ones, none unless `enableThinking` is true.
 */
export function anthropicThinkingMode(model: string, extra: Record<string, unknown> | undefined): "adaptive" | "enabled" | undefined {
  if (extra?.enableThinking !== true) return undefined;
  return anthropicModelRejectsSampling(model) ? "adaptive" : "enabled";
}

/**
 * Whether a request may force a tool call (`tool_choice` `any` / `tool`) on this model with these settings. Anthropic
 * returns 400 for it on the models in `ANTHROPIC_MODELS_WITHOUT_FORCED_TOOL_USE`, and on any model together with
 * budget-based extended thinking (`thinking: {type: "enabled"}`): with extended thinking only `auto` and `none` are
 * accepted.
 */
export function anthropicModelAcceptsForcedToolChoice(model: string, extra?: Record<string, unknown>): boolean {
  const parsed = parseClaudeModel(model);
  if (
    parsed &&
    ANTHROPIC_MODELS_WITHOUT_FORCED_TOOL_USE.some((entry) => entry.family === parsed.family && entry.major === parsed.major && entry.minor === parsed.minor)
  ) {
    return false;
  }
  return anthropicThinkingMode(model, extra) !== "enabled";
}

interface AnthropicErrorBody {
  type?: string;
  message?: string;
}

function parseAnthropicError(body: string): AnthropicErrorBody {
  try {
    const parsed = JSON.parse(body) as { error?: AnthropicErrorBody };
    return parsed && typeof parsed.error === "object" && parsed.error ? parsed.error : {};
  } catch {
    return {};
  }
}

/** Names the sampling parameter a 400 response says the model rejects, if any. */
function rejectedSamplingParam(body: Record<string, unknown>, error: AnthropicErrorBody): (typeof SAMPLING_PARAMS)[number] | undefined {
  if (error.type !== "invalid_request_error" || typeof error.message !== "string") {
    return undefined;
  }
  const message = error.message;
  return SAMPLING_PARAMS.find((param) => param in body && message.includes(param));
}

/** Builds the error thrown for a failed Anthropic request, with guidance for known cases. */
export function describeAnthropicFailure(status: number, body: string, model: string): string {
  const error = parseAnthropicError(body);
  if (status === 404 && error.type === "not_found_error" && /model/i.test(error.message ?? "")) {
    return (
      `Anthropic model "${model}" is not available (404 not_found_error). It may be retired or misspelled. ` +
      `Pick a current model, for example ${DEFAULT_ANTHROPIC_MODEL}, in the chat model node's Model field and save the node.`
    );
  }
  return `Anthropic request failed (${status}): ${body}`;
}

/** 12.6b — the Messages API `tool_choice` for a tool choice (and parallel tool calls turned off), when not the default. */
function anthropicToolChoice(choice: ProviderCallOptions["toolChoice"], parallel: boolean | undefined): Record<string, unknown> | undefined {
  const noParallel = parallel === false ? { disable_parallel_tool_use: true } : {};
  if (!choice || choice === "auto") return parallel === false ? { type: "auto", ...noParallel } : undefined;
  if (choice === "none") return { type: "none" };
  if (choice === "required") return { type: "any", ...noParallel };
  return { type: "tool", name: choice.name, ...noParallel };
}

/**
 * 12.6b — `stop_reason` in the OpenAI vocabulary. A reply cut off at max_tokens says `length` even when it holds a
 * tool_use block: the block may be incomplete.
 */
function anthropicFinishReason(value: unknown, toolCalls: ToolCall[]): LLMFinishReason {
  if (value === "max_tokens" || value === "model_context_window_exceeded") return "length";
  if (value === "tool_use" || toolCalls.length > 0) return "tool_calls";
  if (value === "refusal") return "content_filter";
  return "stop";
}

export class AnthropicProviderAdapter implements LLMProviderAdapter {
  readonly definition: ProviderDefinition = {
    id: "anthropic",
    label: "Anthropic Claude",
    supportsTools: true,
    configSchema: {
      type: "object",
      properties: {
        baseUrl: { type: "string", format: "uri" },
        model: { type: "string", default: DEFAULT_ANTHROPIC_MODEL },
        secretRef: { type: "object", properties: { secretId: { type: "string" } } }
      },
      required: ["model"]
    }
  };

  async generate(request: ProviderCallRequest, context: ProviderExecutionContext): Promise<LLMCallResponse> {
    // ANTHROPIC_API_KEY only goes to Anthropic's own endpoint (or one the operator allows), never to a base URL a node
    // or a request chose.
    const envKeyAllowed = envKeyMayGoTo("anthropic", request.provider.baseUrl);
    const apiKey = (await context.resolveSecret(request.provider.secretRef)) || (envKeyAllowed ? process.env.ANTHROPIC_API_KEY : undefined);
    if (!apiKey) {
      throw new Error(
        envKeyAllowed
          ? "Anthropic requires API key via secretRef or ANTHROPIC_API_KEY env var"
          : "Anthropic requires an API key secret for a custom base URL: ANTHROPIC_API_KEY is only sent to Anthropic's own endpoint"
      );
    }

    const model = request.provider.model || DEFAULT_ANTHROPIC_MODEL;
    const rejectsSampling = anthropicModelRejectsSampling(model);
    const rawBaseUrl = request.provider.baseUrl || PROVIDER_DEFAULT_BASE_URLS.anthropic;
    const normalizedBaseUrl = rawBaseUrl.replace(/\/+$/, "");
    const endpoint = normalizedBaseUrl.endsWith("/messages") ? normalizedBaseUrl : `${normalizedBaseUrl}/messages`;

    // Extract system prompt
    let system = "";
    const anthropicMessages: any[] = [];
    
    for (const msg of request.messages) {
      if (msg.role === "system") {
         system += msg.content + "\n";
      } else if (msg.role === "assistant" && msg.toolCalls && msg.toolCalls.length > 0) {
         const contentParts = [];
         if (msg.content) contentParts.push({ type: "text", text: msg.content });
         for (const tc of msg.toolCalls) {
            contentParts.push({
               type: "tool_use",
               id: tc.id,
               name: tc.name,
               input: typeof tc.arguments === "string" ? JSON.parse(tc.arguments) : tc.arguments
            });
         }
         anthropicMessages.push({ role: "assistant", content: contentParts });
      } else if (msg.role === "tool") {
         anthropicMessages.push({
            role: "user",
            content: [{
               type: "tool_result",
               tool_use_id: msg.toolCallId || msg.name || "unknown",
               content: msg.content
            }]
         });
      } else {
         anthropicMessages.push({
            role: msg.role === "assistant" ? "assistant" : "user",
            content: msg.content
         });
      }
    }

    const tools = request.tools?.map(t => ({
       name: t.name,
       description: t.description || "",
       input_schema: t.inputSchema || { type: "object", properties: {} }
    }));

    const body: any = {
      model,
      system: system.trim() || undefined,
      messages: anthropicMessages,
      max_tokens: request.provider.maxTokens || 4096
    };

    // Newer models reject sampling parameters outright, so they are only sent to
    // models that accept them, and only when the config sets one.
    if (!rejectsSampling && typeof request.provider.temperature === "number" && Number.isFinite(request.provider.temperature)) {
      body.temperature = request.provider.temperature;
    }

    const thinkingMode = anthropicThinkingMode(model, request.provider.extra);
    if (thinkingMode === "adaptive") {
      body.thinking = { type: "adaptive" };
    } else if (thinkingMode === "enabled") {
      const requestedTokens = request.provider.extra?.thinkingTokens;
      const thinkingTokens = typeof requestedTokens === "number" && Number.isFinite(requestedTokens) ? Math.max(1, Math.floor(requestedTokens)) : 1024;
      body.thinking = {
        type: "enabled",
        budget_tokens: thinkingTokens
      };
    }

    if (tools && tools.length > 0) {
      body.tools = tools;
      const toolChoice = anthropicToolChoice(request.options?.toolChoice, request.options?.parallelToolCalls);
      if (toolChoice) body.tool_choice = toolChoice;
    }
    const options = request.options;
    if (options?.stop?.length) body.stop_sequences = options.stop;
    if (!rejectsSampling && typeof options?.topP === "number") body.top_p = options.topP;
    if (options?.user) body.metadata = { user_id: options.user };

    const startedAt = Date.now();
    const send = () =>
      resilientFetch(endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01"
        },
        body: JSON.stringify(body),
        signal: context.signal
      }, { timeoutMs: ANTHROPIC_TIMEOUT_MS, maxRetries: 3, provider: "anthropic", onRetry: context.onRetry, traceHeaders: context.traceHeaders, fetch: context.fetch });
    const bodyRead = { timeoutMs: ANTHROPIC_TIMEOUT_MS, signal: context.signal, provider: "anthropic" };

    let response = await send();

    if (!response.ok && response.status === 400) {
      // A model the capability check does not know yet may still reject a
      // sampling parameter; drop the one it names and retry once.
      const respBody = await readResponseText(response, bodyRead);
      const rejected = rejectedSamplingParam(body, parseAnthropicError(respBody));
      if (!rejected) {
        throw providerHttpError("anthropic", response.status, describeAnthropicFailure(response.status, respBody, model));
      }
      delete body[rejected];
      response = await send();
    }

    if (!response.ok) {
      const respBody = await readResponseText(response, bodyRead);
      throw providerHttpError("anthropic", response.status, describeAnthropicFailure(response.status, respBody, model));
    }

    const json = await readResponseJson<any>(response, bodyRead);
    
    let content = "";
    const toolCalls: ToolCall[] = [];

    if (Array.isArray(json.content)) {
      for (const block of json.content) {
         if (block.type === "text") {
            content += block.text;
         } else if (block.type === "tool_use") {
            toolCalls.push({
               id: block.id,
               name: block.name,
               arguments: block.input
            });
         }
      }
    }

    const usage = extractAnthropicUsage(json.usage);

    return {
      content,
      toolCalls,
      raw: json,
      finishReason: anthropicFinishReason(json.stop_reason, toolCalls),
      usage,
      latencyMs: Date.now() - startedAt
    };
  }
}
