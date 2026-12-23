import { Ajv, type ValidateFunction } from "ajv";
import { Ajv2019 } from "ajv/dist/2019.js";
import { Ajv2020 } from "ajv/dist/2020.js";
import { JSON_SCHEMA_SCORER_MAX_BYTES, jsonSchemaRegexProblem, SENSITIVE_VALUES_META_KEY, type MCPToolResult } from "@ai-orchestrator/shared";

/**
 * Phase 10.5 — structured tool output (`outputSchema` / `structuredContent`).
 *
 * Per the MCP spec, a tool that declares an `outputSchema` must return
 * `structuredContent` that conforms to it, and clients should validate it.
 * L2M treats a missing or non-conforming result as a tool error with a clear
 * message, so a downstream node never reads data of the wrong shape.
 */

/*
 * MCP 2025-11-25 and later ("JSON Schema Usage"): a schema without `$schema` is JSON Schema 2020-12, an explicit
 * `$schema` picks the dialect, and an unsupported dialect is an error. One Ajv instance per supported dialect.
 */
const AJV_OPTIONS = { allErrors: true, strict: false, validateSchema: false, allowUnionTypes: true } as const;
const ajv2020 = new Ajv2020(AJV_OPTIONS);
const ajv2019 = new Ajv2019(AJV_OPTIONS);
const ajvDraft07 = new Ajv(AJV_OPTIONS);
type ToolSchemaDialect = "2020-12" | "2019-09" | "draft-07";
const DIALECT_VALIDATORS: Record<ToolSchemaDialect, Ajv | Ajv2019 | Ajv2020> = { "2020-12": ajv2020, "2019-09": ajv2019, "draft-07": ajvDraft07 };

/** The dialects an outputSchema may name in `$schema` (draft-06 schemas are checked with draft-07 rules). */
export const SUPPORTED_OUTPUT_SCHEMA_DIALECTS = [
  "https://json-schema.org/draft/2020-12/schema",
  "https://json-schema.org/draft/2019-09/schema",
  "http://json-schema.org/draft-07/schema#",
  "http://json-schema.org/draft-06/schema#"
] as const;

/** The dialect of a tool schema: 2020-12 without `$schema`, undefined when `$schema` names one L2M does not support. */
export function toolSchemaDialect(schema: Record<string, unknown>): ToolSchemaDialect | undefined {
  const declared = schema.$schema;
  if (declared === undefined) return "2020-12";
  if (typeof declared !== "string") return undefined;
  const uri = declared.trim().replace(/#$/, "").replace(/^https?:\/\//, "");
  if (uri === "json-schema.org/draft/2020-12/schema") return "2020-12";
  if (uri === "json-schema.org/draft/2019-09/schema") return "2019-09";
  if (uri === "json-schema.org/draft-07/schema" || uri === "json-schema.org/draft-06/schema") return "draft-07";
  return undefined;
}

type CompiledToolSchema = { validate: ValidateFunction } | { problem: string };
const validatorCache = new Map<string, CompiledToolSchema>();
const MAX_CACHED_VALIDATORS = 500;

/** MCP 2026-07-28 lets `structuredContent` be any JSON value; earlier revisions require a JSON object. */
const ANY_JSON_STRUCTURED_CONTENT_FROM = "2026-07-28";

/** Whether a negotiated protocol version allows `structuredContent` that is not an object (dated versions compare as text). */
export function structuredContentMayBeAnyJson(protocolVersion: string | undefined): boolean {
  return typeof protocolVersion === "string" && /^\d{4}-\d{2}-\d{2}$/.test(protocolVersion) && protocolVersion >= ANY_JSON_STRUCTURED_CONTENT_FROM;
}

/** What the tool call was made with: the protocol version the session negotiated, when known. */
export interface StructuredContentOptions {
  protocolVersion?: string;
}

function toRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** The `outputSchema` from a `tools/list` entry, when it is a JSON object. */
export function normalizeOutputSchema(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  return raw as Record<string, unknown>;
}

/** Spread helper for adapters: `{ outputSchema }` when the server declared one, else `{}`. */
export function withOutputSchema(raw: unknown): { outputSchema?: Record<string, unknown> } {
  const outputSchema = normalizeOutputSchema(raw);
  return outputSchema ? { outputSchema } : {};
}

function compile(schema: Record<string, unknown>): CompiledToolSchema {
  const key = JSON.stringify(schema);
  const hit = validatorCache.get(key);
  if (hit) return hit;
  let entry: CompiledToolSchema;
  const dialect = toolSchemaDialect(schema);
  if (!dialect) {
    entry = {
      problem: `names a JSON Schema dialect L2M does not support (${String(schema.$schema).slice(0, 120)}); supported: ${SUPPORTED_OUTPUT_SCHEMA_DIALECTS.join(", ")}`
    };
  } else {
    try {
      // `$schema` / `$id` would make Ajv look up meta-schemas or register ids
      // globally; neither is needed to check one result. Remote `$ref`s are
      // never fetched: one that does not resolve inside the schema fails here.
      const { $schema: _schema, $id: _id, ...rest } = schema;
      entry = { validate: DIALECT_VALIDATORS[dialect].compile(rest) };
    } catch (error) {
      const reason = error instanceof Error && error.message ? `: ${error.message.slice(0, 200)}` : "";
      entry = { problem: `could not be compiled${reason}` };
    }
  }
  if (validatorCache.size >= MAX_CACHED_VALIDATORS) {
    const oldest = validatorCache.keys().next().value;
    if (oldest !== undefined) validatorCache.delete(oldest);
  }
  validatorCache.set(key, entry);
  return entry;
}

export type StructuredContentCheck = { ok: true; structured?: unknown } | { ok: false; error: string };

/**
 * Check a `tools/call` result's `structuredContent` against the tool's
 * `outputSchema`. Without a schema any object is accepted (any JSON value on
 * MCP 2026-07-28 or later). With one, a missing or non-conforming value is an
 * error, and so is a schema that cannot be used: an unsupported dialect, or
 * one that does not compile (an unresolved `$ref`, for example). MCP asks
 * clients to reject such schemas rather than treat them as permissive.
 */
export function checkStructuredContent(
  toolName: string,
  outputSchema: Record<string, unknown> | undefined,
  structured: unknown,
  options: StructuredContentOptions = {}
): StructuredContentCheck {
  const anyJson = structuredContentMayBeAnyJson(options.protocolVersion);
  // `null` is a JSON value a 2026-07-28 schema may describe; with no schema it means "none", as it always has.
  const present = structured !== undefined && (structured !== null || (anyJson && outputSchema !== undefined));
  if (present && !anyJson && (typeof structured !== "object" || structured === null || Array.isArray(structured))) {
    return { ok: false, error: `MCP tool '${toolName}' returned structuredContent that is not a JSON object.` };
  }
  if (!outputSchema) {
    return present ? { ok: true, structured } : { ok: true };
  }
  if (!present) {
    return {
      ok: false,
      error: `MCP tool '${toolName}' declares an outputSchema but returned no structuredContent.`
    };
  }
  const compiled = compile(outputSchema);
  if ("problem" in compiled) {
    return { ok: false, error: `The outputSchema of MCP tool '${toolName}' ${compiled.problem}, so its structuredContent cannot be checked.` };
  }
  const validate = compiled.validate;
  if (validate(structured)) {
    return { ok: true, structured };
  }
  const details = (validate.errors ?? [])
    .slice(0, 5)
    .map((entry) => `${entry.instancePath || "(root)"} ${entry.message ?? "is invalid"}`)
    .join("; ");
  return {
    ok: false,
    error: `MCP tool '${toolName}' returned structuredContent that does not match its outputSchema: ${details || "validation failed"}.`
  };
}

export type JsonSchemaCheck = { ok: true } | { ok: false; invalidSchema: true; errors: string[] } | { ok: false; invalidSchema: false; errors: string[] };

/*
 * Phase 15.2 — eval scorer schemas are written by builders, so they get their
 * own Ajv instance: an `$id` in a scorer schema can never collide with (and
 * so switch off) an MCP tool's outputSchema, and the scorer cache can free
 * what it compiled. `allErrors: false` stops at the first error, which also
 * limits the work done on invalid data.
 */
const scorerAjv = new Ajv({ allErrors: false, strict: false, validateSchema: false, allowUnionTypes: true, addUsedSchema: false });
const scorerCache = new Map<string, { validate: ValidateFunction | null; compiled: Record<string, unknown> | null; problem: string | null }>();
const MAX_CACHED_SCORER_SCHEMAS = 200;
const MAX_SCORER_SCHEMA_DEPTH = 32;
/** Keywords that name a schema globally or point at a meta-schema; a scorer schema never needs them. */
const SCORER_SCHEMA_ID_KEYS = new Set(["$id", "$schema", "$anchor", "$dynamicAnchor"]);

class SchemaTooDeep extends Error {}

/** A deep copy without `$id`, `$schema` and anchors (string values only, so a property named "$id" survives). */
function stripSchemaIds(value: unknown, depth: number): unknown {
  if (depth > MAX_SCORER_SCHEMA_DEPTH) throw new SchemaTooDeep();
  if (Array.isArray(value)) return value.map((item) => stripSchemaIds(item, depth + 1));
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (SCORER_SCHEMA_ID_KEYS.has(key) && typeof entry === "string") continue;
    out[key] = stripSchemaIds(entry, depth + 1);
  }
  return out;
}

function compileScorer(schema: Record<string, unknown>): { validate: ValidateFunction | null; problem: string | null } {
  const key = JSON.stringify(schema);
  const hit = scorerCache.get(key);
  if (hit) {
    // Least recently used goes first: a hit moves to the end.
    scorerCache.delete(key);
    scorerCache.set(key, hit);
    return hit;
  }
  let entry: { validate: ValidateFunction | null; compiled: Record<string, unknown> | null; problem: string | null };
  if (key.length > JSON_SCHEMA_SCORER_MAX_BYTES) {
    entry = { validate: null, compiled: null, problem: `The schema is over ${JSON_SCHEMA_SCORER_MAX_BYTES} bytes of JSON.` };
  } else {
    const regexProblem = jsonSchemaRegexProblem(schema);
    if (regexProblem) {
      entry = { validate: null, compiled: null, problem: `${regexProblem.charAt(0).toUpperCase()}${regexProblem.slice(1)}.` };
    } else {
      try {
        const compiled = stripSchemaIds(schema, 0) as Record<string, unknown>;
        entry = { validate: scorerAjv.compile(compiled), compiled, problem: null };
      } catch (error) {
        entry = { validate: null, compiled: null, problem: error instanceof SchemaTooDeep ? `The schema is nested deeper than ${MAX_SCORER_SCHEMA_DEPTH} levels.` : "The schema could not be compiled." };
      }
    }
  }
  if (scorerCache.size >= MAX_CACHED_SCORER_SCHEMAS) {
    const oldest = scorerCache.keys().next().value;
    if (oldest !== undefined) {
      const evicted = scorerCache.get(oldest);
      scorerCache.delete(oldest);
      // Ajv keeps every compiled schema object; free it with the cache entry.
      if (evicted?.compiled) scorerAjv.removeSchema(evicted.compiled);
    }
  }
  scorerCache.set(key, entry);
  return entry;
}

/**
 * Phase 15.2 — validate any JSON value against a JSON Schema (the eval
 * `json_schema` scorer). Uses the scorer Ajv instance and cache, never the
 * one MCP tool output checks use; remote `$ref`s are never fetched. A schema
 * that cannot compile, is too large or too deep, or holds a pattern that can
 * backtrack exponentially is reported as such instead of passing.
 */
export function validateJsonSchema(schema: Record<string, unknown>, value: unknown, maxErrors = 5): JsonSchemaCheck {
  const { validate, problem } = compileScorer(schema);
  if (!validate) return { ok: false, invalidSchema: true, errors: [problem ?? "The schema could not be compiled."] };
  if (validate(value)) return { ok: true };
  const errors = (validate.errors ?? []).slice(0, maxErrors).map((entry) => `${entry.instancePath || "(root)"} ${entry.message ?? "is invalid"}`);
  return { ok: false, invalidSchema: false, errors: errors.length > 0 ? errors : ["validation failed"] };
}

/** Test hook: how many scorer schemas are cached, and how many compiled schemas the scorer Ajv still holds. */
export function __scorerSchemaCacheStats(): { cached: number; ajvSchemas: number } {
  const internal = scorerAjv as unknown as { _cache?: Map<unknown, unknown> };
  return { cached: scorerCache.size, ajvSchemas: internal._cache?.size ?? -1 };
}

/** Text of the content blocks: one string for a single block, an array for several. */
export function normalizeToolContent(rawContent: unknown): unknown {
  if (!Array.isArray(rawContent)) return undefined;
  const normalized = rawContent.map((entry) => {
    const row = toRecord(entry);
    if (typeof row.text === "string") return row.text;
    if (row.json !== undefined) return row.json;
    return row;
  });
  return normalized.length === 1 ? normalized[0] : normalized;
}

/**
 * Turn a raw `tools/call` result into an MCPToolResult: `isError`,
 * structured content (validated when the tool has an outputSchema) and the
 * text content. `output` keeps the shape callers have always seen:
 * structured content when present, otherwise the text.
 */
export function buildToolCallResult(
  toolName: string,
  rawResult: unknown,
  outputSchema?: Record<string, unknown>,
  options: StructuredContentOptions = {}
): MCPToolResult {
  const result = toRecord(rawResult);
  const content = normalizeToolContent(result.content);
  const rawStructured = result.structuredContent !== undefined ? result.structuredContent : result.structured_content;
  const fallbackOutput = content !== undefined ? content : rawResult;
  // A marker of sensitive values in the result's `_meta` (L2M's gateway restore): the engine keeps them out of what
  // the run stores and streams. Kept as sent; the engine decides what it is worth.
  const meta = toRecord(result._meta);
  const marked = meta[SENSITIVE_VALUES_META_KEY] !== undefined ? { sensitiveValues: meta[SENSITIVE_VALUES_META_KEY] } : {};
  if (result.isError === true) {
    // Error results are not held to the outputSchema (the spec only requires conforming success results).
    const output = rawStructured !== undefined ? rawStructured : fallbackOutput;
    return {
      ok: false,
      output,
      ...(content !== undefined ? { content } : {}),
      error: typeof content === "string" && content.trim() ? content : `MCP tool '${toolName}' reported an error.`,
      errorKind: "tool",
      ...marked
    };
  }
  const check = checkStructuredContent(toolName, outputSchema, rawStructured, options);
  if (!check.ok) {
    return { ok: false, output: fallbackOutput, ...(content !== undefined ? { content } : {}), error: check.error, errorKind: "output_validation", ...marked };
  }
  return {
    ok: true,
    output: check.structured !== undefined ? check.structured : fallbackOutput,
    ...(check.structured !== undefined ? { structured: check.structured } : {}),
    ...(content !== undefined ? { content } : {}),
    ...marked
  };
}

function sameJson(text: string, structured: unknown): boolean {
  try {
    return JSON.stringify(JSON.parse(text)) === JSON.stringify(structured);
  } catch {
    return false;
  }
}

/**
 * What an agent's model sees for a tool result. The spec recommends that a
 * tool with structured output also returns it serialized as JSON in a text
 * block; models read that text. When the text is just that serialization,
 * the structured object is passed once. When the server sent other text as
 * well, both are kept: `{ content, structuredContent }`.
 */
export function toAgentToolOutput(result: MCPToolResult): unknown {
  if (result.structured === undefined) return result.output;
  const content = result.content;
  if (content === undefined || content === null || content === "") return result.structured;
  if (typeof content === "string" && sameJson(content, result.structured)) return result.structured;
  return { content, structuredContent: result.structured };
}
