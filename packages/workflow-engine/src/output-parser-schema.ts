/**
 * The Output Parser's json_schema mode checks parsed JSON with a real JSON Schema validator. Before it did, the
 * parser checked only top-level `required`, `enum` and single `string`/`number`/`boolean` types, so any schema
 * worked, whatever its patterns and references. This module keeps saved schemas working:
 *
 * - `null` passed any field whose `type` was a single type, and workflows rely on that (a model asked for `null`
 *   when a field is unknown). Each property whose `type` is one type other than `null` also accepts `null`, at any
 *   depth; a property that is only a `$ref` accepts `null` too. An `enum` still applies (list `null` to allow it),
 *   and a type list or `anyOf` is used exactly as written.
 * - A `pattern` (or `patternProperties` key) that is not a valid regex (in Unicode mode, else without it), or that could take exponential
 *   time, and a `$ref` to another document (never fetched), are left out of the check with a warning naming them.
 * - A schema the validator still cannot use falls back to the old top-level check, with a warning.
 */
import { compileSchemaPattern } from "@ai-orchestrator/mcp-sdk";
import { checkRegexSafety } from "@ai-orchestrator/shared";

type SchemaRecord = Record<string, unknown>;

const SINGLE_SCHEMA_KEYS = ["items", "additionalProperties", "not", "if", "then", "else", "contains", "propertyNames", "unevaluatedProperties", "unevaluatedItems", "additionalItems"];
const SCHEMA_LIST_KEYS = ["anyOf", "oneOf", "allOf", "prefixItems", "items"];
const SCHEMA_MAP_KEYS = ["$defs", "definitions", "dependentSchemas"];
const MAX_DEPTH = 64;
const MAX_WARNINGS = 10;
/** Nesting levels the null widening may add (a type becomes a list; a `$ref` an `anyOf`). */
export const OUTPUT_PARSER_SCHEMA_DEPTH_ALLOWANCE = 2;

function isRecord(value: unknown): value is SchemaRecord {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

const shortPattern = (pattern: string) => JSON.stringify(pattern.length > 60 ? `${pattern.slice(0, 60)}…` : pattern);

/** Why a pattern cannot be checked, or null when it can. */
function patternProblem(pattern: string): string | null {
  try {
    // The same rule the validator compiles with: Unicode mode first, else without the `u` flag.
    compileSchemaPattern(pattern);
  } catch (error) {
    return error instanceof Error ? `it is not a valid regular expression (${error.message})` : "it is not a valid regular expression";
  }
  const safety = checkRegexSafety(pattern);
  return safety.safe ? null : (safety.reason ?? "it could take exponential time");
}

function widenForNull(schema: unknown): unknown {
  if (!isRecord(schema)) return schema;
  if (typeof schema.type === "string" && schema.type !== "null") return { ...schema, type: [schema.type, "null"] };
  // A property that is only a reference: the old check never looked inside it, so null passed.
  if (typeof schema.$ref === "string" && schema.type === undefined && Object.keys(schema).length === 1) {
    return { anyOf: [schema, { type: "null" }] };
  }
  return schema;
}

function visit(schema: unknown, path: string, depth: number, warnings: string[]): unknown {
  if (!isRecord(schema) || depth > MAX_DEPTH) return schema;
  const out: SchemaRecord = { ...schema };
  const warn = (text: string) => {
    if (warnings.length < MAX_WARNINGS) warnings.push(text);
  };
  if (typeof schema.pattern === "string") {
    const problem = patternProblem(schema.pattern);
    if (problem) {
      delete out.pattern;
      warn(`The pattern ${shortPattern(schema.pattern)} at ${path || "#"} is not checked: ${problem}.`);
    }
  }
  if (typeof schema.$ref === "string" && !schema.$ref.startsWith("#")) {
    delete out.$ref;
    warn(`The reference ${shortPattern(schema.$ref)} at ${path || "#"} is not checked: references to other documents are never fetched.`);
  }
  if (isRecord(schema.properties)) {
    const properties: SchemaRecord = {};
    for (const [name, child] of Object.entries(schema.properties)) {
      properties[name] = widenForNull(visit(child, `${path}/properties/${name}`, depth + 1, warnings));
    }
    out.properties = properties;
  }
  if (isRecord(schema.patternProperties)) {
    const kept: SchemaRecord = {};
    let dropped = false;
    for (const [key, child] of Object.entries(schema.patternProperties)) {
      const problem = patternProblem(key);
      if (problem) {
        dropped = true;
        warn(`The property pattern ${shortPattern(key)} at ${path || "#"} is not checked: ${problem}.`);
        continue;
      }
      kept[key] = visit(child, `${path}/patternProperties/${key}`, depth + 1, warnings);
    }
    out.patternProperties = kept;
    // Properties the dropped pattern covered would count as additional ones: leave that rule out here too.
    if (dropped && out.additionalProperties !== undefined) {
      delete out.additionalProperties;
      warn(`additionalProperties at ${path || "#"} is not checked, because a property pattern there is not.`);
    }
  }
  for (const key of SINGLE_SCHEMA_KEYS) if (isRecord(out[key])) out[key] = visit(out[key], `${path}/${key}`, depth + 1, warnings);
  for (const key of SCHEMA_LIST_KEYS) {
    const list = schema[key];
    if (Array.isArray(list)) out[key] = list.map((entry, index) => visit(entry, `${path}/${key}/${index}`, depth + 1, warnings));
  }
  for (const key of SCHEMA_MAP_KEYS) {
    const map = schema[key];
    if (isRecord(map)) out[key] = Object.fromEntries(Object.entries(map).map(([name, entry]) => [name, visit(entry, `${path}/${key}/${name}`, depth + 1, warnings)]));
  }
  return out;
}

/** The schema the Output Parser checks with, and what it leaves out of the check (as warnings). */
export function prepareOutputParserSchema(schema: SchemaRecord): { schema: SchemaRecord; warnings: string[] } {
  const warnings: string[] = [];
  const prepared = visit(schema, "#", 0, warnings) as SchemaRecord;
  return { schema: prepared, warnings };
}

/**
 * The check the Output Parser made before it used a JSON Schema validator: top-level `required`, a single
 * `string`/`number`/`boolean` type (null passes) and `enum`. Used only for a schema the validator cannot use.
 */
export function legacyOutputParserCheck(schema: SchemaRecord, parsed: unknown): string | null {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const required = Array.isArray(schema.required) ? schema.required.map(String) : [];
  for (const field of required) if (!(field in record)) return `Missing required field: ${field}`;
  const properties = isRecord(schema.properties) ? schema.properties : {};
  for (const [key, propSchema] of Object.entries(properties)) {
    if (!(key in record)) continue;
    const prop = isRecord(propSchema) ? propSchema : {};
    const value = record[key];
    if (typeof prop.type === "string" && value !== undefined && value !== null) {
      const actualType = typeof value;
      if ((prop.type === "string" || prop.type === "number" || prop.type === "boolean") && actualType !== prop.type) {
        return `Field '${key}' should be ${prop.type}, got ${actualType}`;
      }
    }
    if (Array.isArray(prop.enum) && value !== undefined && !prop.enum.includes(value)) {
      return `Field '${key}' value '${String(value)}' not in enum: ${prop.enum.slice(0, 20).join(", ")}${prop.enum.length > 20 ? ", ..." : ""}`;
    }
  }
  return null;
}
