import type { LLMCallResponse, LLMFinishReason, LLMProviderConfig, LLMUsage, ProviderDefinition, ToolCall } from "@ai-orchestrator/shared";
import type { LLMProviderAdapter, ProviderCallOptions, ProviderCallRequest, ProviderExecutionContext, ProviderTestResult } from "../types";
import { PROVIDER_DEFAULT_BASE_URLS, envKeyMayGoTo } from "../default-base-urls";
import { providerHttpError, readResponseJson, readResponseText, resilientFetch } from "../resilient-fetch";

interface GeminiPart {
  text?: string;
  functionCall?: {
    name: string;
    args: Record<string, unknown>;
  };
  functionResponse?: {
    name: string;
    response: { name: string; content: unknown };
  };
  inlineData?: { mimeType: string; data: string };
  thoughtSignature?: string;
}

interface GeminiContent {
  role: "user" | "model";
  parts: GeminiPart[];
}

interface GeminiResponse {
  candidates?: Array<{
    finishReason?: string;
    content?: {
      parts?: GeminiPart[];
    };
  }>;
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    totalTokenCount?: number;
    cachedContentTokenCount?: number;
    thoughtsTokenCount?: number;
    toolUsePromptTokenCount?: number;
  };
}

/**
 * Gemini's usage in L2M's terms. `promptTokenCount` already includes `cachedContentTokenCount`; the prompt of a
 * built-in tool (`toolUsePromptTokenCount`) is billed as input, and thinking (`thoughtsTokenCount`) is billed as
 * output but is not in `candidatesTokenCount`, so both are added in.
 */
export function extractGeminiUsage(um: GeminiResponse["usageMetadata"]): LLMUsage | undefined {
  if (!um || typeof um !== "object") return undefined;
  const count = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined);
  const prompt = count(um.promptTokenCount);
  const toolPrompt = count(um.toolUsePromptTokenCount);
  const candidates = count(um.candidatesTokenCount);
  const thoughts = count(um.thoughtsTokenCount);
  const usage: LLMUsage = {};
  if (prompt !== undefined || toolPrompt !== undefined) usage.inputTokens = (prompt ?? 0) + (toolPrompt ?? 0);
  if (candidates !== undefined || thoughts !== undefined) usage.outputTokens = (candidates ?? 0) + (thoughts ?? 0);
  const total = count(um.totalTokenCount);
  if (total !== undefined) usage.totalTokens = total;
  const cached = count(um.cachedContentTokenCount);
  if (cached !== undefined) usage.cachedInputTokens = cached;
  return Object.keys(usage).length > 0 ? usage : undefined;
}

function sanitizeSchemaForGemini(schema: unknown): unknown {
  if (!schema || typeof schema !== "object") return schema;
  const s = schema as Record<string, unknown>;
  const result: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(s)) {
    if (key === "default" || key === "examples" || key === "$schema" || key === "additionalProperties") {
      continue;
    }
    result[key] = value;
  }

  // Gemini's schema takes one type: a type list such as ["string", "null"] becomes the type plus `nullable`.
  if (Array.isArray(result.type)) {
    const types = (result.type as unknown[]).filter((entry): entry is string => typeof entry === "string");
    const concrete = types.filter((entry) => entry !== "null");
    if (concrete.length > 0) result.type = concrete[0];
    else delete result.type;
    if (types.includes("null")) result.nullable = true;
  }

  if (result.type === "array" && (!result.items || typeof result.items !== "object" || Object.keys(result.items as object).length === 0)) {
    result.items = { type: "string" };
  }

  if (result.items && typeof result.items === "object") {
    result.items = sanitizeSchemaForGemini(result.items);
  }

  if (result.properties && typeof result.properties === "object") {
    const cleaned: Record<string, unknown> = {};
    for (const [propKey, propValue] of Object.entries(result.properties as Record<string, unknown>)) {
      cleaned[propKey] = sanitizeSchemaForGemini(propValue);
    }
    result.properties = cleaned;
  }

  return result;
}

/**
 * 12.6b — Gemini's finish reason in the OpenAI vocabulary (a call that asked for tools says `tool_calls`). A reply cut
 * off at the output limit says `length` even when it holds a function call: the call may be incomplete.
 */
function geminiFinishReason(value: string | undefined, toolCalls: ToolCall[]): LLMFinishReason {
  if (value === "MAX_TOKENS") return "length";
  if (toolCalls.length > 0) return "tool_calls";
  if (value === "SAFETY" || value === "RECITATION" || value === "BLOCKLIST" || value === "PROHIBITED_CONTENT" || value === "SPII" || value === "IMAGE_SAFETY") {
    return "content_filter";
  }
  return "stop";
}

/** 12.6b — the generation config: the adapter's defaults (temperature 0.2, 1024 tokens) unless `providerDefaults`. */
function geminiGenerationConfig(provider: LLMProviderConfig, options: ProviderCallOptions | undefined): Record<string, unknown> {
  const config: Record<string, unknown> = {};
  if (typeof provider.temperature === "number") config.temperature = provider.temperature;
  else if (!options?.providerDefaults) config.temperature = 0.2;
  if (provider.maxTokens) config.maxOutputTokens = provider.maxTokens;
  else if (!options?.providerDefaults) config.maxOutputTokens = 1024;
  if (!options) return config;
  if (typeof options.topP === "number") config.topP = options.topP;
  if (options.stop?.length) config.stopSequences = options.stop;
  if (typeof options.seed === "number") config.seed = options.seed;
  if (typeof options.presencePenalty === "number") config.presencePenalty = options.presencePenalty;
  if (typeof options.frequencyPenalty === "number") config.frequencyPenalty = options.frequencyPenalty;
  const format = options.responseFormat;
  if (format && format.type !== "text") {
    config.responseMimeType = "application/json";
    if (format.type === "json_schema" && format.jsonSchema.schema) config.responseSchema = sanitizeSchemaForGemini(format.jsonSchema.schema);
  }
  return config;
}

/** 12.6b — `toolConfig` for a tool choice other than the default `auto`. */
function geminiToolConfig(choice: ProviderCallOptions["toolChoice"]): Record<string, unknown> | undefined {
  if (!choice || choice === "auto") return undefined;
  if (choice === "none") return { functionCallingConfig: { mode: "NONE" } };
  if (choice === "required") return { functionCallingConfig: { mode: "ANY" } };
  return { functionCallingConfig: { mode: "ANY", allowedFunctionNames: [choice.name] } };
}

/**
 * The base URL calls go to: the node's (a proxy, a gateway, a test stub), else Google's. A base URL may end in the API
 * version (`.../v1beta`) or not, as with the other adapters; the paths below are appended to it as given.
 */
function geminiBaseUrl(provider: LLMProviderConfig): string {
  const configured = (typeof provider.baseUrl === "string" ? provider.baseUrl.trim() : "").replace(/\/+$/, "");
  const fallback = PROVIDER_DEFAULT_BASE_URLS.gemini!;
  if (!configured) return fallback;
  // Google's own host without a path: the API version is added, as the default has it.
  try {
    const url = new URL(configured);
    if (url.origin === new URL(fallback).origin && (url.pathname === "" || url.pathname === "/") && !url.search) return fallback;
  } catch {
    // Not a URL: used as given (the request then fails with the fetch's error).
  }
  return configured;
}

/**
 * The API key: the node's secret, else GEMINI_API_KEY, which only goes to Google's own endpoint (or one the operator
 * allows in PROVIDER_ENV_KEY_BASE_URLS), never to a base URL a node chose.
 */
async function geminiApiKey(provider: LLMProviderConfig, context: ProviderExecutionContext): Promise<{ key: string | undefined; envKeyAllowed: boolean }> {
  const envKeyAllowed = envKeyMayGoTo("gemini", provider.baseUrl);
  const key = (await context.resolveSecret(provider.secretRef)) || (envKeyAllowed ? process.env.GEMINI_API_KEY : undefined);
  return { key, envKeyAllowed };
}

function missingKeyMessage(envKeyAllowed: boolean): string {
  return envKeyAllowed
    ? "Gemini requires API key via secretRef or GEMINI_API_KEY env var"
    : "Gemini requires an API key secret for a custom base URL: GEMINI_API_KEY is only sent to Google's own endpoint";
}

/** Request headers: the key goes in `x-goog-api-key`, never in the URL (where logs and error messages could show it). */
function geminiHeaders(apiKey: string): Record<string, string> {
  return { "content-type": "application/json", "x-goog-api-key": apiKey };
}

export class GeminiProviderAdapter implements LLMProviderAdapter {
  readonly definition: ProviderDefinition = {
    id: "gemini",
    label: "Gemini",
    supportsTools: true,
    configSchema: {
      type: "object",
      properties: {
        baseUrl: { type: "string", format: "uri" },
        model: { type: "string", default: "gemini-2.5-flash" },
        secretRef: { type: "object", properties: { secretId: { type: "string" } } }
      },
      required: ["model"]
    }
  };

  async generate(request: ProviderCallRequest, context: ProviderExecutionContext): Promise<LLMCallResponse> {
    const { key: apiKey, envKeyAllowed } = await geminiApiKey(request.provider, context);
    if (!apiKey) {
      throw new Error(missingKeyMessage(envKeyAllowed));
    }

    const rawModel = request.provider.model || "gemini-2.5-flash";
    const model = rawModel.replace(/^models\//, "");
    const endpoint = `${geminiBaseUrl(request.provider)}/models/${model}:generateContent`;

    let systemInstruction: { parts: GeminiPart[] } | undefined;
    const contents: GeminiContent[] = [];
    const callNames = new Map<string, string>();

    for (const msg of request.messages) {
      if (msg.role === "system") {
        systemInstruction = {
          parts: [{ text: msg.content }]
        };
      } else if (msg.role === "assistant") {
         if (msg.toolCalls && msg.toolCalls.length > 0) {
           for (const tc of msg.toolCalls) callNames.set(tc.id, tc.name);
           contents.push({
             role: "model",
             parts: msg.toolCalls.map(tc => {
               const part: Record<string, unknown> = {
                 functionCall: { name: tc.name, args: typeof tc.arguments === "string" ? JSON.parse(tc.arguments) : tc.arguments }
               };
               const sig = tc.meta?.thoughtSignature;
               if (typeof sig === "string" && sig) {
                 part.thoughtSignature = sig;
               }
               return part as GeminiPart;
             })
           });
         } else {
           contents.push({
             role: "model",
             parts: [{ text: msg.content }]
           });
         }
      } else if (msg.role === "tool") {
         // /v1 only (`providerDefaults` is its marker): a result takes the name of the call it answers. Runs keep "tool".
         const answered = request.options?.providerDefaults && msg.toolCallId ? callNames.get(msg.toolCallId) : undefined;
         const functionName = msg.name || answered || "tool";
         const part: GeminiPart = {
           functionResponse: {
             name: functionName,
             response: { name: functionName, content: msg.content }
           }
         };
         // The results of parallel function calls go back together, in one turn, in the order of the calls.
         const previous = contents[contents.length - 1];
         if (previous?.role === "user" && previous.parts.length > 0 && previous.parts.every((entry) => entry.functionResponse)) {
           previous.parts.push(part);
         } else {
           contents.push({ role: "user", parts: [part] });
         }
      } else {
        const parts: GeminiPart[] = [{ text: msg.content }];
        if (msg.images && msg.images.length > 0) {
          for (const img of msg.images) {
            if (img.data && img.mimeType && img.mimeType.startsWith("image/")) {
              (parts as Array<Record<string, unknown>>).push({
                inlineData: {
                  mimeType: img.mimeType,
                  data: img.data
                }
              });
            }
          }
        }
        contents.push({
          role: "user",
          parts
        });
      }
    }

    // Tools
    let toolsObj: unknown = undefined;
    if (request.tools && request.tools.length > 0) {
      toolsObj = [{
        functionDeclarations: request.tools.map(t => ({
          name: t.name,
          description: t.description || "",
          parameters: sanitizeSchemaForGemini(t.inputSchema || { type: "object", properties: {} })
        }))
      }];
    }

    const toolConfig = toolsObj ? geminiToolConfig(request.options?.toolChoice) : undefined;
    const requestBody = {
      systemInstruction,
      contents,
      tools: toolsObj,
      ...(toolConfig ? { toolConfig } : {}),
      generationConfig: geminiGenerationConfig(request.provider, request.options)
    };

    console.warn(`[Gemini] POST models/${model}:generateContent | messages=${contents.length} tools=${request.tools?.length ?? 0}`);

    const startedAt = Date.now();
    const response = await resilientFetch(endpoint, {
      method: "POST",
      headers: geminiHeaders(apiKey),
      body: JSON.stringify(requestBody),
      signal: context.signal
    }, { timeoutMs: 60_000, maxRetries: 3, provider: "gemini", onRetry: context.onRetry, traceHeaders: context.traceHeaders, fetch: context.fetch });
    const bodyRead = { timeoutMs: 60_000, signal: context.signal, provider: "gemini" };

    if (!response.ok) {
      const body = await readResponseText(response, bodyRead);
      console.warn(`[Gemini] ERROR ${response.status} for model=${model}:`, body.slice(0, 500));
      let message = body;
      try {
        const parsed = JSON.parse(body);
        if (parsed?.error?.message) {
          message = parsed.error.message.split("\n")[0];
        }
      } catch { /* use raw body */ }
      throw providerHttpError("gemini", response.status, `Gemini request failed (${response.status}): ${message}`, { body, headers: response.headers });
    }

    const json = await readResponseJson<GeminiResponse>(response, bodyRead);
    const parts = json.candidates?.[0]?.content?.parts || [];
    
    let content = "";
    const toolCalls: ToolCall[] = [];

    for (const part of parts) {
      if (part.text) {
        content += part.text;
      }
      if (part.functionCall) {
        const rawPart = part as Record<string, unknown>;
        const thoughtSig = typeof rawPart.thoughtSignature === "string" ? rawPart.thoughtSignature
          : typeof (rawPart as Record<string, unknown>).thought_signature === "string" ? (rawPart as Record<string, unknown>).thought_signature as string
          : undefined;
        toolCalls.push({
           id: "call_" + Math.random().toString(36).substring(2, 9),
           name: part.functionCall.name,
           arguments: part.functionCall.args,
           ...(thoughtSig ? { meta: { thoughtSignature: thoughtSig } } : {})
        });
      }
    }

    const usage = extractGeminiUsage(json.usageMetadata);

    return {
      content,
      toolCalls,
      raw: json,
      finishReason: geminiFinishReason(json.candidates?.[0]?.finishReason, toolCalls),
      usage,
      latencyMs: Date.now() - startedAt
    };
  }

  async testConnection(provider: LLMProviderConfig, context: ProviderExecutionContext): Promise<ProviderTestResult> {
    const { key: apiKey, envKeyAllowed } = await geminiApiKey(provider, context);
    if (!apiKey) {
      return { ok: false, message: `${missingKeyMessage(envKeyAllowed)}.` };
    }

    const rawModel = provider.model || "gemini-2.5-flash";
    const model = rawModel.replace(/^models\//, "");
    const endpoint = `${geminiBaseUrl(provider)}/models/${model}`;
    const startedAt = Date.now();
    const response = await resilientFetch(endpoint, {
      method: "GET",
      headers: geminiHeaders(apiKey),
      signal: context.signal
    }, { timeoutMs: 15_000, maxRetries: 1, provider: "gemini", traceHeaders: context.traceHeaders, fetch: context.fetch });
    const bodyRead = { timeoutMs: 15_000, signal: context.signal, provider: "gemini" };

    const latencyMs = Date.now() - startedAt;

    if (!response.ok) {
      const body = await readResponseText(response, bodyRead);
      let message = body;
      try {
        const parsed = JSON.parse(body);
        if (parsed?.error?.message) {
          message = parsed.error.message.split("\n")[0];
        }
      } catch { /* use raw body */ }
      return { ok: false, message: `Gemini connection failed (${response.status}): ${message}` };
    }

    const json = await readResponseJson<{ displayName?: string; name?: string }>(response, bodyRead);
    return {
      ok: true,
      message: `Connection successful — model: ${json.displayName || json.name || model}`,
      latencyMs
    };
  }
}
