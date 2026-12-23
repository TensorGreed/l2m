/**
 * The Output Parser's json_schema mode checks parsed JSON with a real JSON Schema validator. Before it did, `null`
 * passed any field whose `type` was a single type (`"type": "string"`), and workflows rely on that: a model asked
 * for `null` when a field is unknown. `withLegacyNullableProperties` keeps it: each property whose `type` is one
 * type other than `null` also accepts `null`, at any depth. An `enum` still applies (list `null` to allow it), and a
 * type list or `anyOf` is used exactly as written.
 */

type SchemaRecord = Record<string, unknown>;

const SINGLE_SCHEMA_KEYS = ["items", "additionalProperties", "not", "if", "then", "else", "contains", "propertyNames", "unevaluatedProperties", "unevaluatedItems", "additionalItems"];
const SCHEMA_LIST_KEYS = ["anyOf", "oneOf", "allOf", "prefixItems", "items"];
const SCHEMA_MAP_KEYS = ["$defs", "definitions", "dependentSchemas", "patternProperties"];
const MAX_DEPTH = 64;

function isRecord(value: unknown): value is SchemaRecord {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function visit(schema: unknown, depth: number): unknown {
  if (!isRecord(schema) || depth > MAX_DEPTH) return schema;
  const out: SchemaRecord = { ...schema };
  if (isRecord(schema.properties)) {
    const properties: SchemaRecord = {};
    for (const [name, child] of Object.entries(schema.properties)) {
      const visited = visit(child, depth + 1);
      properties[name] = isRecord(visited) && typeof visited.type === "string" && visited.type !== "null" ? { ...visited, type: [visited.type, "null"] } : visited;
    }
    out.properties = properties;
  }
  for (const key of SINGLE_SCHEMA_KEYS) if (isRecord(schema[key])) out[key] = visit(schema[key], depth + 1);
  for (const key of SCHEMA_LIST_KEYS) {
    const list = schema[key];
    if (Array.isArray(list)) out[key] = list.map((entry) => visit(entry, depth + 1));
  }
  for (const key of SCHEMA_MAP_KEYS) {
    const map = schema[key];
    if (isRecord(map)) out[key] = Object.fromEntries(Object.entries(map).map(([name, entry]) => [name, visit(entry, depth + 1)]));
  }
  return out;
}

/** The schema the Output Parser checks with: a copy where single-typed properties also accept `null`. */
export function withLegacyNullableProperties(schema: SchemaRecord): SchemaRecord {
  return visit(schema, 0) as SchemaRecord;
}
