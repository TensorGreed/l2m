import { Ajv, type ErrorObject, type ValidateFunction } from "ajv";
import { JSON_SCHEMA_SCORER_MAX_BYTES, jsonSchemaRegexProblem, SENSITIVE_VALUES_META_KEY, type MCPToolResult } from "@ai-orchestrator/shared";

/**
 * Phase 10.5 — structured tool output (`outputSchema` / `structuredContent`).
 *
 * Per the MCP spec, a tool that declares an `outputSchema` must return
 * `structuredContent` that conforms to it, and clients should validate it.
 * L2M treats a missing or non-conforming result as a tool error with a clear
 * message, so a downstream node never reads data of the wrong shape.
 */

const ajv = new Ajv({ allErrors: true, strict: false, validateSchema: false, allowUnionTypes: true });
const validatorCache = new Map<string, ValidateFunction | null>();
const MAX_CACHED_VALIDATORS = 500;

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

function compile(schema: Record<string, unknown>): ValidateFunction | null {
  const key = JSON.stringify(schema);
  if (validatorCache.has(key)) return validatorCache.get(key) ?? null;
  let validate: ValidateFunction | null = null;
  try {
    // `$schema` / `$id` would make Ajv look up meta-schemas or register ids
    // globally; neither is needed to check one result.
    const { $schema: _schema, $id: _id, ...rest } = schema;
    validate = ajv.compile(rest);
  } catch {
    validate = null;
  }
  if (validatorCache.size >= MAX_CACHED_VALIDATORS) {
    const oldest = validatorCache.keys().next().value;
    if (oldest !== undefined) validatorCache.delete(oldest);
  }
  validatorCache.set(key, validate);
  return validate;
}

export type StructuredContentCheck =
  | { ok: true; structured?: Record<string, unknown>; warning?: string }
  | { ok: false; error: string };

/**
 * Check a `tools/call` result's `structuredContent` against the tool's
 * `outputSchema`. Without a schema any object is accepted. With one, a
 * missing or non-conforming object is an error. A schema Ajv cannot compile
 * is skipped with a warning rather than failing every call.
 */
export function checkStructuredContent(
  toolName: string,
  outputSchema: Record<string, unknown> | undefined,
  structured: unknown
): StructuredContentCheck {
  const present = structured !== undefined && structured !== null;
  if (present && (typeof structured !== "object" || Array.isArray(structured))) {
    return { ok: false, error: `MCP tool '${toolName}' returned structuredContent that is not a JSON object.` };
  }
  if (!outputSchema) {
    return present ? { ok: true, structured: structured as Record<string, unknown> } : { ok: true };
  }
  if (!present) {
    return {
      ok: false,
      error: `MCP tool '${toolName}' declares an outputSchema but returned no structuredContent.`
    };
  }
  const validate = compile(outputSchema);
  if (!validate) {
    return {
      ok: true,
      structured: structured as Record<string, unknown>,
      warning: `outputSchema of MCP tool '${toolName}' could not be compiled; structuredContent was not validated.`
    };
  }
  if (validate(structured)) {
    return { ok: true, structured: structured as Record<string, unknown> };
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
type ScorerCacheEntry = { validate: ValidateFunction | null; compiled: Record<string, unknown> | null; problem: string | null };
const scorerCache = new Map<string, ScorerCacheEntry>();
/*
 * The Output Parser's schema check reports every error (capped) so one retry can fix them all: its own Ajv instance
 * with `allErrors`, and its own cache, with the same limits as the scorer's.
 */
/**
 * A schema `pattern` as a regex: in Unicode mode (`\p{L}`, `\u{1F600}`, `.` matching a whole emoji) when it compiles
 * there, else without the `u` flag, where identity escapes such as `\-` and `\#` are valid. Throws only when the
 * pattern is invalid both ways. The Output Parser's schema check uses the same rule.
 */
export function compileSchemaPattern(pattern: string, flags = "u"): RegExp {
  try {
    return new RegExp(pattern, flags);
  } catch (error) {
    if (!flags.includes("u")) throw error;
    return new RegExp(pattern, flags.replace("u", ""));
  }
}

const unicodeFirstRegExp = Object.assign((pattern: string, flags: string) => compileSchemaPattern(pattern, flags), {
  // Ajv needs a name for generated standalone code, which is never generated here; "new RegExp" would bypass the fallback.
  code: "compileSchemaPattern"
});

// Patterns compile Unicode first (compileSchemaPattern); `validateFormats: false` leaves `format` unchecked, without a
// console warning per unknown format on each compile.
const allErrorsAjv = new Ajv({
  allErrors: true,
  strict: false,
  validateSchema: false,
  allowUnionTypes: true,
  addUsedSchema: false,
  validateFormats: false,
  code: { regExp: unicodeFirstRegExp }
});
const allErrorsCache = new Map<string, ScorerCacheEntry>();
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

function compileScorer(schema: Record<string, unknown>, allErrors = false, depthAllowance = 0): { validate: ValidateFunction | null; problem: string | null } {
  const ajvInstance = allErrors ? allErrorsAjv : scorerAjv;
  const cache = allErrors ? allErrorsCache : scorerCache;
  const key = `${depthAllowance}:${JSON.stringify(schema)}`;
  const hit = cache.get(key);
  if (hit) {
    // Least recently used goes first: a hit moves to the end.
    cache.delete(key);
    cache.set(key, hit);
    return hit;
  }
  let entry: { validate: ValidateFunction | null; compiled: Record<string, unknown> | null; problem: string | null };
  if (key.length - String(depthAllowance).length - 1 > JSON_SCHEMA_SCORER_MAX_BYTES) {
    entry = { validate: null, compiled: null, problem: `The schema is over ${JSON_SCHEMA_SCORER_MAX_BYTES} bytes of JSON.` };
  } else {
    const regexProblem = jsonSchemaRegexProblem(schema);
    if (regexProblem) {
      entry = { validate: null, compiled: null, problem: `${regexProblem.charAt(0).toUpperCase()}${regexProblem.slice(1)}.` };
    } else {
      try {
        const compiled = stripSchemaIds(schema, -depthAllowance) as Record<string, unknown>;
        entry = { validate: ajvInstance.compile(compiled), compiled, problem: null };
      } catch (error) {
        const detail = allErrors && error instanceof Error && error.message ? ` ${error.message.slice(0, 200)}` : "";
        entry = {
          validate: null,
          compiled: null,
          problem: error instanceof SchemaTooDeep ? `The schema is nested deeper than ${MAX_SCORER_SCHEMA_DEPTH} levels.` : `The schema could not be compiled.${detail}`
        };
      }
    }
  }
  if (cache.size >= MAX_CACHED_SCORER_SCHEMAS) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) {
      const evicted = cache.get(oldest);
      cache.delete(oldest);
      // Ajv keeps every compiled schema object; free it with the cache entry.
      if (evicted?.compiled) ajvInstance.removeSchema(evicted.compiled);
    }
  }
  cache.set(key, entry);
  return entry;
}

/**
 * Phase 15.2 — validate any JSON value against a JSON Schema (the eval
 * `json_schema` scorer). Uses the scorer Ajv instance and cache, never the
 * one MCP tool output checks use; remote `$ref`s are never fetched. A schema
 * that cannot compile, is too large or too deep, or holds a pattern that can
 * backtrack exponentially is reported as such instead of passing. With `allErrors`, it collects every error (up
 * to `maxErrors`) instead of stopping at the first, on an instance and cache of its own.
 */
export function validateJsonSchema(
  schema: Record<string, unknown>,
  value: unknown,
  maxErrors = 5,
  options: {
    allErrors?: boolean;
    /** Extra nesting levels allowed past the depth limit (a caller that widens a schema it was given). */
    depthAllowance?: number;
  } = {}
): JsonSchemaCheck {
  const allowance = options.allErrors === true && typeof options.depthAllowance === "number" ? Math.max(0, Math.min(4, Math.floor(options.depthAllowance))) : 0;
  const { validate, problem } = compileScorer(schema, options.allErrors === true, allowance);
  if (!validate) return { ok: false, invalidSchema: true, errors: [problem ?? "The schema could not be compiled."] };
  if (validate(value)) return { ok: true };
  if (options.allErrors === true) {
    const all = validate.errors ?? [];
    const errors = all.slice(0, maxErrors).map(describeSchemaError);
    if (all.length > maxErrors) errors.push(`and ${all.length - maxErrors} more`);
    return { ok: false, invalidSchema: false, errors: errors.length > 0 ? errors : ["validation failed"] };
  }
  const errors = (validate.errors ?? []).slice(0, maxErrors).map((entry) => `${entry.instancePath || "(root)"} ${entry.message ?? "is invalid"}`);
  return { ok: false, invalidSchema: false, errors: errors.length > 0 ? errors : ["validation failed"] };
}

/** One Ajv error as text, with the allowed values or the extra property named (a model can act on these). */
function describeSchemaError(entry: ErrorObject): string {
  const where = entry.instancePath || "(root)";
  const params = toRecord(entry.params);
  if (entry.keyword === "enum" && Array.isArray(params.allowedValues)) {
    // Up to 20 values, and fewer when they are long, so the count of the rest always fits.
    const shown: string[] = [];
    let length = where.length + 20;
    for (const allowed of params.allowedValues.slice(0, MAX_ENUM_VALUES_SHOWN)) {
      const text = JSON.stringify(allowed) ?? String(allowed);
      if (shown.length > 0 && length + text.length + 2 > MAX_ERROR_CHARS - 20) break;
      shown.push(text.length > 80 ? `${text.slice(0, 79)}…` : text);
      length += text.length + 2;
    }
    const more = params.allowedValues.length - shown.length;
    return capErrorText(`${where} must be one of ${shown.join(", ")}${more > 0 ? ` and ${more} more` : ""}`);
  }
  if (entry.keyword === "type" && Array.isArray(params.type)) {
    return capErrorText(`${where} must be ${params.type.map(String).join(" or ")}`);
  }
  if (entry.keyword === "additionalProperties" && typeof params.additionalProperty === "string") {
    return capErrorText(`${where} must not have property '${params.additionalProperty}'`);
  }
  return capErrorText(`${where} ${entry.message ?? "is invalid"}`);
}

/** At most this many allowed values are listed in one enum error. */
const MAX_ENUM_VALUES_SHOWN = 20;
/** At most this many characters per error (long property paths, long values). */
const MAX_ERROR_CHARS = 300;

function capErrorText(text: string): string {
  return text.length > MAX_ERROR_CHARS ? `${text.slice(0, MAX_ERROR_CHARS - 1)}…` : text;
}

/** Test hook: how many scorer schemas are cached, and how many compiled schemas the scorer Ajv still holds. */
export function __scorerSchemaCacheStats(options: { allErrors?: boolean } = {}): { cached: number; ajvSchemas: number } {
  const instance = options.allErrors === true ? allErrorsAjv : scorerAjv;
  const internal = instance as unknown as { _cache?: Map<unknown, unknown> };
  return { cached: (options.allErrors === true ? allErrorsCache : scorerCache).size, ajvSchemas: internal._cache?.size ?? -1 };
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
  outputSchema?: Record<string, unknown>
): MCPToolResult {
  const result = toRecord(rawResult);
  const content = normalizeToolContent(result.content);
  const rawStructured = result.structuredContent ?? result.structured_content;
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
  const check = checkStructuredContent(toolName, outputSchema, rawStructured);
  if (!check.ok) {
    return { ok: false, output: fallbackOutput, ...(content !== undefined ? { content } : {}), error: check.error, errorKind: "output_validation", ...marked };
  }
  return {
    ok: true,
    output: check.structured ?? fallbackOutput,
    ...(check.structured ? { structured: check.structured } : {}),
    ...(content !== undefined ? { content } : {}),
    ...marked
  };
}

function sameJson(text: string, structured: Record<string, unknown>): boolean {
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
  if (!result.structured) return result.output;
  const content = result.content;
  if (content === undefined || content === null || content === "") return result.structured;
  if (typeof content === "string" && sameJson(content, result.structured)) return result.structured;
  return { content, structuredContent: result.structured };
}
