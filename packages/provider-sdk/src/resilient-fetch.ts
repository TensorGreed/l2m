/**
 * Resilient fetch wrapper with retry, backoff, timeout, and rate-limit awareness.
 * Drop-in replacement for native fetch with automatic transient error recovery.
 */
import { existsSync } from "node:fs";

export enum ErrorCategory {
  PROVIDER_TRANSIENT = "provider_transient",
  PROVIDER_AUTH = "provider_auth",
  PROVIDER_CONFIG = "provider_config",
  PROVIDER_QUOTA = "provider_quota",
  NETWORK = "network",
  TIMEOUT = "timeout",
  UNKNOWN = "unknown"
}

export class LLMProviderError extends Error {
  readonly category: ErrorCategory;
  readonly statusCode: number | undefined;
  readonly retryAttempts: number;
  readonly retryable: boolean;
  readonly provider: string;
  /**
   * For a 429: true when the quota is spent (billing, a daily quota, a quota of 0), so waiting a minute does not help;
   * false for a rate limit that clears by itself. Undefined when the provider's answer does not say.
   */
  readonly quotaExhausted: boolean | undefined;
  /** How long the provider asked to wait before trying again (retry-after, Gemini's RetryInfo), when it said. */
  readonly retryAfterMs: number | undefined;

  constructor(input: {
    message: string;
    provider: string;
    category: ErrorCategory;
    statusCode?: number;
    retryAttempts: number;
    retryable: boolean;
    cause?: Error;
    quotaExhausted?: boolean;
    retryAfterMs?: number;
  }) {
    super(input.message);
    this.name = "LLMProviderError";
    this.provider = input.provider;
    this.category = input.category;
    this.statusCode = input.statusCode;
    this.retryAttempts = input.retryAttempts;
    this.retryable = input.retryable;
    this.quotaExhausted = input.quotaExhausted;
    this.retryAfterMs = input.retryAfterMs;
    if (input.cause) {
      this.cause = input.cause;
    }
  }
}

export interface ResilientFetchRetryInfo {
  provider: string;
  /** 1-based number of the attempt that just failed. */
  attempt: number;
  maxRetries: number;
  /** How long the request waits before the next attempt. */
  delayMs: number;
  reason: "status" | "timeout" | "network";
  status?: number;
}

export interface ResilientFetchOptions {
  /** Maximum number of retry attempts (default 3) */
  maxRetries?: number;
  /** Base delay in ms for exponential backoff (default 1000) */
  baseDelayMs?: number;
  /** Per-attempt timeout in ms for the response headers (default 60000) */
  timeoutMs?: number;
  /** HTTP status codes that trigger a retry (default [408, 429, 500, 502, 503, 504, 529]) */
  retryableStatuses?: number[];
  /** Provider identifier for error messages */
  provider?: string;
  /**
   * Called before each backoff wait, so callers can show that the request is
   * being retried instead of looking stuck. Never receives request bodies,
   * headers or URLs.
   */
  onRetry?: (info: ResilientFetchRetryInfo) => void;
  /**
   * Trace-context headers (`traceparent`, `tracestate`) to add to the request. Only present when the deployment turned
   * propagation to model providers on; a header the request already sets is left as it is.
   */
  traceHeaders?: Readonly<Record<string, string>>;
  /** The fetch to send with (default: the global fetch). See `ProviderExecutionContext.fetch`. */
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  /** The most the request waits in all on Gemini's RetryInfo and 503/529 retry-after (default `MAX_RETRY_INFO_WAIT_MS`, 60 s). */
  maxRetryInfoWaitMs?: number;
}

export interface BoundedReadOptions {
  /** Upper bound for the read, in ms. */
  timeoutMs: number;
  /** Caller's abort signal (run canceled or timed out). */
  signal?: AbortSignal;
  /** Provider identifier for error messages */
  provider: string;
}

const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_BASE_DELAY_MS = 1000;
const DEFAULT_TIMEOUT_MS = 60_000;
// 529: Anthropic's overloaded_error, a transient "the API is temporarily overloaded".
const DEFAULT_RETRYABLE_STATUSES = new Set([408, 429, 500, 502, 503, 504, 529]);
/** The longest a request waits on a provider's retry-after. */
const MAX_SERVER_DELAY_MS = 120_000;
/**
 * The most a request waits in all on Gemini's RetryInfo before it gives up and fails with the delay the provider
 * asked for. Model calls are retried by the agent and the node too, so the transport keeps its own share short.
 */
export const MAX_RETRY_INFO_WAIT_MS = 60_000;
const MAX_JITTER_MS = 500;
/** Statuses whose retry-after header sets the wait (RFC 9110 defines it for 429 and 503; Anthropic sends it on 529). */
const SERVER_DELAY_STATUSES = new Set([429, 503, 529]);

function categorizeStatus(status: number): ErrorCategory {
  if (status === 401 || status === 403) {
    return ErrorCategory.PROVIDER_AUTH;
  }
  if (status === 429) {
    return ErrorCategory.PROVIDER_QUOTA;
  }
  if (status >= 500) {
    return ErrorCategory.PROVIDER_TRANSIENT;
  }
  return ErrorCategory.UNKNOWN;
}

/** What a 429's body says: whether the quota is spent (no retry helps) and how long to wait, when it says. */
export interface RateLimitVerdict {
  quotaExhausted: boolean;
  /** True when the verdict comes from structured error details (google.rpc), not from the message text. */
  structured: boolean;
  retryAfterMs?: number;
}

const QUOTA_TEXT = /quota|billing|exceeded.*plan|limit: 0/i;

/** A google.protobuf.Duration in JSON ("38s", "1.5s"), in ms; undefined when it cannot be read. */
function durationMs(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const match = /^\s*(\d+(?:\.\d+)?)s\s*$/.exec(value);
  if (!match) return undefined;
  const ms = Math.round(Number(match[1]) * 1000);
  return Number.isFinite(ms) && ms > 0 ? ms : undefined;
}

/** The `error` object of a Google-style body, also when the body is a one-element array (some Google endpoints). */
function errorObjectOf(parsed: unknown): Record<string, unknown> | undefined {
  const root = Array.isArray(parsed) && parsed.length === 1 ? parsed[0] : parsed;
  const error = root && typeof root === "object" ? (root as { error?: unknown }).error : undefined;
  return error && typeof error === "object" && !Array.isArray(error) ? (error as Record<string, unknown>) : undefined;
}

/**
 * Reads a 429 body. Google APIs (Gemini) put structured details in `error.details` (AIP-193): a
 * `google.rpc.QuotaFailure` naming the quota that ran out and a `google.rpc.RetryInfo` with the delay to wait. Their
 * message text says "check quota" or "check your plan and billing details" for a per-minute limit too, so for those
 * bodies only the details decide: a per-day quota or a quota of 0 is spent, anything else clears by itself. Other
 * bodies keep the message-text check (OpenAI's insufficient_quota says "quota" and "billing").
 */
export function readRateLimitBody(body: string): RateLimitVerdict {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return { quotaExhausted: QUOTA_TEXT.test(body), structured: false };
  }
  const googleError = errorObjectOf(parsed);
  const details = Array.isArray(googleError?.details) ? (googleError!.details as unknown[]) : [];
  const typeOf = (detail: unknown) => (detail && typeof detail === "object" ? String((detail as { "@type"?: unknown })["@type"] ?? "") : "");
  // Only Google's error model (google.rpc status RESOURCE_EXHAUSTED, or google.rpc details) is read this way.
  if (!googleError || (googleError.status !== "RESOURCE_EXHAUSTED" && !details.some((detail) => typeOf(detail).includes("google.rpc.")))) {
    return { quotaExhausted: QUOTA_TEXT.test(body), structured: false };
  }
  let quotaExhausted = false;
  let sawQuotaFailure = false;
  let retryAfterMs: number | undefined;
  for (const detail of details) {
    if (!detail || typeof detail !== "object") continue;
    const type = String((detail as { "@type"?: unknown })["@type"] ?? "");
    if (type.endsWith("google.rpc.RetryInfo")) {
      retryAfterMs = durationMs((detail as { retryDelay?: unknown }).retryDelay) ?? retryAfterMs;
    } else if (type.endsWith("google.rpc.QuotaFailure")) {
      sawQuotaFailure = true;
      const violations = (detail as { violations?: unknown }).violations;
      for (const violation of Array.isArray(violations) ? violations : []) {
        if (!violation || typeof violation !== "object") continue;
        const { quotaId, quotaValue } = violation as { quotaId?: unknown; quotaValue?: unknown };
        if (typeof quotaId === "string" && /per-?day|daily/i.test(quotaId)) quotaExhausted = true;
        if (quotaValue === "0" || quotaValue === 0) quotaExhausted = true;
      }
    }
  }
  // Without a QuotaFailure, "limit: 0" in the message (a model with no quota on this tier) still means spent.
  if (!sawQuotaFailure && typeof googleError.message === "string" && /limit: 0\b/i.test(googleError.message)) quotaExhausted = true;
  return { quotaExhausted, structured: true, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) };
}

/**
 * The error a provider throws for a non-OK response once retries are done. It keeps the
 * status category (auth, quota, transient) so the node shows the matching fix. With the response `body` (and
 * `headers`), a 429 also says whether its quota is spent (`quotaExhausted`: not retryable) and how long to wait.
 */
export function providerHttpError(
  provider: string,
  status: number,
  message: string,
  response?: { body?: string; headers?: Headers }
): LLMProviderError {
  let quotaExhausted: boolean | undefined;
  let retryAfterMs = response?.headers ? parseRetryAfterMs(response.headers) : undefined;
  if (status === 429 && response?.body !== undefined) {
    const verdict = readRateLimitBody(response.body);
    if (verdict.structured || verdict.quotaExhausted) quotaExhausted = verdict.quotaExhausted;
    retryAfterMs = verdict.retryAfterMs ?? retryAfterMs;
  }
  return new LLMProviderError({
    message,
    provider,
    category: categorizeStatus(status),
    statusCode: status,
    retryAttempts: 0,
    retryable: DEFAULT_RETRYABLE_STATUSES.has(status) && quotaExhausted !== true,
    ...(quotaExhausted !== undefined ? { quotaExhausted } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {})
  });
}

function parseRetryAfterMs(headers: Headers): number | undefined {
  const retryAfter = headers.get("retry-after");
  if (!retryAfter) {
    return undefined;
  }

  // Retry-After can be seconds (integer) or a date string
  const asNumber = Number(retryAfter);
  if (Number.isFinite(asNumber) && asNumber > 0) {
    return Math.min(asNumber * 1000, MAX_SERVER_DELAY_MS); // cap at 2 minutes
  }

  const asDate = new Date(retryAfter).getTime();
  if (Number.isFinite(asDate)) {
    const delayMs = asDate - Date.now();
    if (delayMs > 0) {
      return Math.min(delayMs, MAX_SERVER_DELAY_MS);
    }
  }

  return undefined;
}

function computeBackoffDelay(attempt: number, baseDelayMs: number): number {
  const exponentialDelay = baseDelayMs * Math.pow(2, attempt);
  const jitter = Math.floor(Math.random() * MAX_JITTER_MS);
  return exponentialDelay + jitter;
}

function describeAbortReason(signal: AbortSignal): string {
  const reason: unknown = signal.reason;
  if (reason instanceof Error && reason.message.trim()) {
    return reason.message.trim();
  }
  if (typeof reason === "string" && reason.trim()) {
    return reason.trim();
  }
  return "aborted by caller";
}

function abortedByCaller(provider: string, signal: AbortSignal, retryAttempts: number, cause?: Error): LLMProviderError {
  const reason: unknown = signal.reason;
  return new LLMProviderError({
    message: `Request to ${provider} was aborted: ${describeAbortReason(signal)}`,
    provider,
    category: ErrorCategory.TIMEOUT,
    retryAttempts,
    retryable: false,
    cause: cause ?? (reason instanceof Error ? reason : undefined)
  });
}

/** Backoff wait that ends early, with the caller's abort error, when `signal` aborts. */
function sleep(ms: number, provider: string, retryAttempts: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(abortedByCaller(provider, signal, retryAttempts));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(handle);
      reject(abortedByCaller(provider, signal as AbortSignal, retryAttempts));
    };
    const handle = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function notifyRetry(options: ResilientFetchOptions | undefined, info: ResilientFetchRetryInfo): void {
  if (!options?.onRetry) {
    return;
  }
  try {
    options.onRetry(info);
  } catch {
    // A failing observer never changes the request outcome.
  }
}

/**
 * Reads one chunk from a response body, bounded by `timeoutMs` and the
 * caller's abort signal. On timeout or abort the reader is canceled, which
 * releases the connection, and an `LLMProviderError` is thrown.
 */
export async function readStreamChunk(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  options: BoundedReadOptions & { timeoutMessage?: string }
): Promise<ReadableStreamReadResult<Uint8Array>> {
  const { provider, signal } = options;
  if (signal?.aborted) {
    void reader.cancel().catch(() => undefined);
    throw abortedByCaller(provider, signal, 0);
  }
  const timeoutMs = Math.max(1, Math.floor(options.timeoutMs));
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const interrupted = new Promise<never>((_, reject) => {
    timeoutHandle = setTimeout(() => {
      reject(
        new LLMProviderError({
          message: options.timeoutMessage ?? `${provider} sent no data for ${timeoutMs}ms.`,
          provider,
          category: ErrorCategory.TIMEOUT,
          retryAttempts: 0,
          retryable: false
        })
      );
    }, timeoutMs);
    if (signal) {
      onAbort = () => reject(abortedByCaller(provider, signal, 0));
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
  try {
    return await Promise.race([reader.read(), interrupted]);
  } catch (error) {
    void reader.cancel().catch(() => undefined);
    if (signal?.aborted && !(error instanceof LLMProviderError)) {
      throw abortedByCaller(provider, signal, 0, error instanceof Error ? error : undefined);
    }
    throw error;
  } finally {
    clearTimeout(timeoutHandle);
    if (signal && onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
  }
}

/** The most of a (non-stream) response body read into memory: past it the call fails. */
export const RESPONSE_TEXT_MAX_CHARS = 8 * 1024 * 1024;

/**
 * Reads a whole response body as text within `timeoutMs`. `fetch` resolves
 * once headers arrive, so without a bound a server that stalls mid-body
 * would hang the call forever.
 */
export async function readResponseText(response: Response, options: BoundedReadOptions): Promise<string> {
  if (!response.body) {
    return "";
  }
  const timeoutMs = Math.max(1, Math.floor(options.timeoutMs));
  const deadline = Date.now() + timeoutMs;
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let text = "";
  while (true) {
    const { done, value } = await readStreamChunk(reader, {
      ...options,
      timeoutMs: Math.max(1, deadline - Date.now()),
      timeoutMessage: `${options.provider} response body was not fully received within ${timeoutMs}ms.`
    });
    if (done) {
      break;
    }
    text += decoder.decode(value, { stream: true });
    if (text.length > RESPONSE_TEXT_MAX_CHARS) {
      void reader.cancel().catch(() => undefined);
      throw new Error(`${options.provider} sent a response body larger than 8 MB.`);
    }
  }
  return text + decoder.decode();
}

/**
 * How long a streaming response may go without sending a byte before it is
 * treated as hung: `extra.streamIdleTimeoutMs` when set, else the request's
 * own timeout (so a slow model gets as long between chunks as it gets for
 * its first response).
 */
export function streamIdleTimeoutMs(extra: Record<string, unknown> | undefined, fallbackMs: number): number {
  const configured = extra?.streamIdleTimeoutMs;
  if (typeof configured === "number" && Number.isFinite(configured) && configured > 0) {
    return Math.floor(configured);
  }
  return fallbackMs;
}

/** `readResponseText` followed by `JSON.parse`. */
export async function readResponseJson<T>(response: Response, options: BoundedReadOptions): Promise<T> {
  return JSON.parse(await readResponseText(response, options)) as T;
}

/** True when a failed fetch was refused (ECONNREFUSED): nothing listens at the address, so a retry would not help. */
export function isConnectionRefused(error: unknown): boolean {
  const seen = new Set<unknown>();
  const visit = (value: unknown, depth: number): boolean => {
    if (!value || typeof value !== "object" || depth > 5 || seen.has(value)) return false;
    seen.add(value);
    if ((value as { code?: unknown }).code === "ECONNREFUSED") return true;
    // Happy eyeballs: a host with IPv4 and IPv6 addresses fails with one error per address.
    const errors = (value as { errors?: unknown }).errors;
    if (Array.isArray(errors) && errors.length > 0 && errors.every((entry) => visit(entry, depth + 1))) return true;
    return visit((value as { cause?: unknown }).cause, depth + 1);
  };
  return visit(error, 0);
}

/** Whether this process runs in a container (Docker's /.dockerenv, Podman's /run/.containerenv). */
export function runsInContainer(): boolean {
  try {
    return existsSync("/.dockerenv") || existsSync("/run/.containerenv");
  } catch {
    return false;
  }
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1", "0.0.0.0"]);

/**
 * The error for a refused connection: it names the address (without credentials or query) and, when the address is
 * localhost inside a container (the container itself, not the machine it runs on), says to use host.docker.internal.
 */
export function connectionRefusedError(
  provider: string,
  url: string,
  cause: Error,
  options: { attempts?: number; inContainer?: boolean } = {}
): LLMProviderError {
  const inContainer = options.inContainer ?? runsInContainer();
  let shown = url;
  let hint = "";
  try {
    const parsed = new URL(url);
    shown = `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
    if (inContainer && LOCAL_HOSTS.has(parsed.hostname.toLowerCase())) {
      const suggestion = parsed.port === "11434" ? "http://host.docker.internal:11434/v1" : `${parsed.protocol}//host.docker.internal${parsed.port ? `:${parsed.port}` : ""}`;
      hint =
        ` L2M runs in a container, where ${parsed.hostname} is the container itself. To reach a server on the host machine, use ${suggestion}` +
        (parsed.port === "11434" ? " (set OLLAMA_BASE_URL, or the model's Base URL)." : ".");
    }
  } catch {
    // Not a URL: shown as given.
  }
  return new LLMProviderError({
    message: `${provider} could not connect to ${shown}: connection refused (nothing is listening there).${hint}`,
    provider,
    category: ErrorCategory.NETWORK,
    retryAttempts: options.attempts ?? 1,
    retryable: false,
    cause
  });
}

/** `init` with the trace headers it does not set yet. */
function withTraceHeaders(init: RequestInit | undefined, traceHeaders: Readonly<Record<string, string>>): RequestInit {
  const headers = new Headers(init?.headers);
  for (const [name, value] of Object.entries(traceHeaders)) {
    if (!headers.has(name)) headers.set(name, value);
  }
  return { ...init, headers };
}

/**
 * Fetch wrapper with retry, exponential backoff, per-attempt timeout,
 * and rate-limit header awareness.
 *
 * Retries on: network errors, timeouts, and configurable HTTP statuses.
 * Respects `Retry-After` headers on 429 responses. `init.signal` (the run's
 * abort signal) stops the current attempt and any backoff wait at once.
 */
export async function resilientFetch(
  url: string | URL,
  init?: RequestInit,
  options?: ResilientFetchOptions
): Promise<Response> {
  const maxRetries = options?.maxRetries ?? DEFAULT_MAX_RETRIES;
  const baseDelayMs = options?.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const retryableStatuses = options?.retryableStatuses
    ? new Set(options.retryableStatuses)
    : DEFAULT_RETRYABLE_STATUSES;
  const provider = options?.provider ?? "unknown";
  const existingSignal = init?.signal ?? undefined;
  if (options?.traceHeaders) init = withTraceHeaders(init, options.traceHeaders);

  let lastError: Error | undefined;
  let lastStatus: number | undefined;
  let serverWaitedMs = 0;

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    if (existingSignal?.aborted) {
      throw abortedByCaller(provider, existingSignal, attempt);
    }

    // The per-attempt timeout covers the wait for response headers. The
    // caller's signal stays linked for the life of the response, so aborting
    // it also stops a body or stream read that is still in progress.
    const controller = new AbortController();
    const timeoutHandle = setTimeout(() => controller.abort(), timeoutMs);
    const signal = existingSignal ? AbortSignal.any([controller.signal, existingSignal]) : controller.signal;

    try {
      const response = await (options?.fetch ?? fetch)(String(url), {
        // Model calls never follow redirects: a redirect could lead past the outbound URL checks the base URL passed,
        // and undici only strips Authorization (not api-key or x-api-key) on a cross-origin hop. A 3xx is returned
        // as the (failed) response.
        redirect: "manual",
        ...init,
        signal
      });

      lastStatus = response.status;

      // Non-retryable failure — return immediately for caller to handle
      if (!response.ok && !retryableStatuses.has(response.status)) {
        return response;
      }

      // Success — return
      if (response.ok) {
        return response;
      }

      // Retryable status — check if we have more attempts
      if (attempt < maxRetries) {
        // Read body so the connection is freed for retry
        const errorBody = await readResponseText(response, { timeoutMs, signal: existingSignal, provider }).catch(
          (error: unknown) => {
            if (existingSignal?.aborted) {
              throw error;
            }
            return "";
          }
        );

        // Don't retry 429 quota errors that indicate daily/billing limits (not transient rate limits)
        const rateLimit = response.status === 429 ? readRateLimitBody(errorBody) : undefined;
        if (rateLimit?.quotaExhausted) {
          lastError = new Error(
            `${provider} returned ${response.status}: ${errorBody.slice(0, 500)}`
          );
          // Return the response clone-equivalent so the caller can handle it
          return new Response(errorBody, {
            status: response.status,
            statusText: response.statusText,
            headers: response.headers
          });
        }

        // What the server asked for: Gemini's RetryInfo, or retry-after on a 429, 503 or 529. RetryInfo and a 503/529
        // retry-after are waited out only while the request's share of such waiting lasts; past it, the caller gets
        // the response (and the delay) at once instead of a request held for minutes. A 429's retry-after keeps its
        // own cap (2 minutes per wait), as before.
        const headerDelayMs = SERVER_DELAY_STATUSES.has(response.status) ? parseRetryAfterMs(response.headers) : undefined;
        const serverDelayMs = rateLimit?.retryAfterMs ?? headerDelayMs;
        const sharedWait = rateLimit?.retryAfterMs !== undefined || (response.status !== 429 && headerDelayMs !== undefined);
        if (sharedWait && serverDelayMs !== undefined) {
          if (serverWaitedMs + serverDelayMs > (options?.maxRetryInfoWaitMs ?? MAX_RETRY_INFO_WAIT_MS)) {
            return new Response(errorBody, { status: response.status, statusText: response.statusText, headers: response.headers });
          }
          serverWaitedMs += serverDelayMs;
        }
        const delayMs = serverDelayMs ?? computeBackoffDelay(attempt, baseDelayMs);

        lastError = new Error(
          `${provider} returned ${response.status}: ${errorBody.slice(0, 500)}`
        );

        notifyRetry(options, { provider, attempt: attempt + 1, maxRetries, delayMs, reason: "status", status: response.status });
        await sleep(delayMs, provider, attempt + 1, existingSignal);
        continue;
      }

      // Last attempt, return the response for caller to handle
      return response;
    } catch (error) {
      if (error instanceof LLMProviderError) {
        throw error;
      }
      const isAbort = error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");
      const isNetwork =
        error instanceof TypeError ||
        (error instanceof Error && /fetch|network|ECONNRESET|ECONNREFUSED|EHOSTUNREACH|socket/i.test(error.message));

      lastError = error instanceof Error ? error : new Error(String(error));

      if (existingSignal?.aborted) {
        // External abort (run canceled or timed out) — don't retry. The
        // signal's reason may be any value, so this check does not depend on
        // the error's name.
        throw abortedByCaller(provider, existingSignal, attempt, lastError);
      }

      // Refused: nothing listens there (a model server not started, or localhost inside a container). A retry would
      // only make the run wait longer for the same answer.
      if (!isAbort && isConnectionRefused(error)) {
        throw connectionRefusedError(provider, String(url), lastError, { attempts: attempt + 1 });
      }

      if (attempt < maxRetries && (isAbort || isNetwork)) {
        const delayMs = computeBackoffDelay(attempt, baseDelayMs);
        notifyRetry(options, { provider, attempt: attempt + 1, maxRetries, delayMs, reason: isAbort ? "timeout" : "network" });
        await sleep(delayMs, provider, attempt + 1, existingSignal);
        continue;
      }

      // Exhausted retries or non-retryable network error
      throw new LLMProviderError({
        message: `${provider} request failed after ${attempt + 1} attempt(s): ${isAbort ? `no response within ${timeoutMs}ms` : lastError.message}`,
        provider,
        category: isAbort ? ErrorCategory.TIMEOUT : ErrorCategory.NETWORK,
        retryAttempts: attempt + 1,
        retryable: false,
        cause: lastError
      });
    } finally {
      clearTimeout(timeoutHandle);
    }
  }

  // Should not reach here, but safety net
  throw new LLMProviderError({
    message: `${provider} request failed after ${maxRetries + 1} attempt(s)${lastStatus ? ` (last status: ${lastStatus})` : ""}: ${lastError?.message ?? "unknown error"}`,
    provider,
    category: lastStatus ? categorizeStatus(lastStatus) : ErrorCategory.UNKNOWN,
    statusCode: lastStatus,
    retryAttempts: maxRetries + 1,
    retryable: false,
    cause: lastError
  });
}
