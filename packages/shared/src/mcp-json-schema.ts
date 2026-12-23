/**
 * Which JSON Schema dialect an MCP tool schema (`inputSchema` / `outputSchema`) is checked with, by the protocol
 * version the connection negotiated.
 *
 * MCP 2025-11-25 and later ("JSON Schema Usage"): a schema without `$schema` is JSON Schema 2020-12, an explicit
 * `$schema` picks the dialect, and an unsupported dialect is an error. Earlier revisions say nothing about the dialect;
 * L2M keeps what it always did for them (draft-07 rules, `$schema` and the root `$id` ignored, a schema that does not
 * compile is not checked), so connections on those versions behave exactly as before.
 */

/** The first protocol version whose JSON Schema rules L2M applies. */
export const MCP_JSON_SCHEMA_RULES_FROM = "2025-11-25";

export type McpToolSchemaDialect = "2020-12" | "2019-09" | "draft-07";

/** The `$schema` values L2M supports under the 2025-11-25 rules (draft-06 schemas are checked with draft-07 rules). */
export const MCP_SUPPORTED_SCHEMA_DIALECTS = [
  "https://json-schema.org/draft/2020-12/schema",
  "https://json-schema.org/draft/2019-09/schema",
  "http://json-schema.org/draft-07/schema#",
  "http://json-schema.org/draft-06/schema#"
] as const;

export type McpToolSchemaRules =
  /** 2025-11-25 or later: the dialect is honoured and a schema that cannot be used is an error. */
  | { rules: "current"; dialect: McpToolSchemaDialect }
  | { rules: "current"; unsupported: string }
  /** Earlier or unknown versions: draft-07, as before. */
  | { rules: "legacy"; dialect: "draft-07" };

/** Whether a dated MCP protocol version is `floor` or later (dated versions compare as text). */
export function mcpProtocolVersionAtLeast(version: string | undefined, floor: string): boolean {
  return typeof version === "string" && /^\d{4}-\d{2}-\d{2}$/.test(version) && version >= floor;
}

/** The dialect a `$schema` value names, or undefined when L2M does not support it. */
export function mcpSchemaDialectOf(declared: unknown): McpToolSchemaDialect | undefined {
  if (declared === undefined) return "2020-12";
  if (typeof declared !== "string") return undefined;
  const uri = declared.trim().replace(/#$/, "").replace(/^https?:\/\//, "");
  if (uri === "json-schema.org/draft/2020-12/schema") return "2020-12";
  if (uri === "json-schema.org/draft/2019-09/schema") return "2019-09";
  if (uri === "json-schema.org/draft-07/schema" || uri === "json-schema.org/draft-06/schema") return "draft-07";
  return undefined;
}

/** How to check a tool schema on a connection that negotiated `protocolVersion` (undefined: not known). */
export function mcpToolSchemaRules(schema: Record<string, unknown>, protocolVersion: string | undefined): McpToolSchemaRules {
  if (!mcpProtocolVersionAtLeast(protocolVersion, MCP_JSON_SCHEMA_RULES_FROM)) return { rules: "legacy", dialect: "draft-07" };
  const dialect = mcpSchemaDialectOf(schema.$schema);
  return dialect ? { rules: "current", dialect } : { rules: "current", unsupported: String(schema.$schema).slice(0, 120) };
}
