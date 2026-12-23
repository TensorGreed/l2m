import { describe, expect, it } from "vitest";
import { __scorerSchemaCacheStats, buildToolCallResult, checkStructuredContent, validateJsonSchema } from "./structured-output";

describe("validateJsonSchema", () => {
  const schema = { type: "object", required: ["answer"], properties: { answer: { type: "string" }, score: { type: "number", minimum: 0 } } };

  it("accepts a conforming value", () => {
    expect(validateJsonSchema(schema, { answer: "hi", score: 1 })).toEqual({ ok: true });
  });

  it("says what does not conform (the first error: scorer schemas stop there)", () => {
    const result = validateJsonSchema(schema, { score: -1 });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.invalidSchema).toBe(false);
    expect(result.errors).toHaveLength(1);
    expect(result.errors.join(" ")).toContain("answer");
    const second = validateJsonSchema(schema, { answer: "a", score: -1 });
    expect(!second.ok && second.errors.join(" ")).toContain("/score");
  });

  it("reports a schema that cannot be compiled instead of passing", () => {
    const result = validateJsonSchema({ type: "not-a-type" }, {});
    expect(result).toMatchObject({ ok: false, invalidSchema: true });
  });

  it("never registers a scorer's $id where MCP tool output checks can see it", () => {
    const nested = { type: "object", properties: { item: { $id: "https://example.test/item", type: "object", required: ["id"], properties: { id: { type: "string" } } } } };
    expect(validateJsonSchema(nested, { item: { id: "x" } })).toEqual({ ok: true });
    expect(validateJsonSchema(nested, { item: {} }).ok).toBe(false);
    // An MCP outputSchema cannot reach the scorer's schema by its id: the reference stays unresolved there.
    const outputSchema = { type: "object", properties: { item: { $ref: "https://example.test/item" } } };
    const checked = checkStructuredContent("tool", outputSchema, { item: {} });
    expect(checked).toMatchObject({ ok: false, error: expect.stringContaining("could not be compiled") });
    // And a tool schema that declares the same nested $id still compiles and validates on its own.
    const own = { type: "object", required: ["item"], properties: { item: { $id: "https://example.test/item", type: "object", required: ["name"] } } };
    expect(checkStructuredContent("tool", own, { item: { name: "n" } })).toEqual({ ok: true, structured: { item: { name: "n" } } });
    expect(checkStructuredContent("tool", own, { item: { id: "x" } }).ok).toBe(false);
    // A property literally named "$id" is data, not an id, and survives.
    expect(validateJsonSchema({ type: "object", required: ["$id"], properties: { $id: { type: "string" } } }, {}).ok).toBe(false);
  });

  it("refuses schemas that are too deep or hold an exponential pattern", () => {
    let deep: Record<string, unknown> = { type: "string" };
    for (let index = 0; index < 40; index += 1) deep = { type: "object", properties: { a: deep } };
    expect(validateJsonSchema(deep, {})).toMatchObject({ ok: false, invalidSchema: true, errors: [expect.stringContaining("deeper than 32")] });
    expect(validateJsonSchema({ type: "string", pattern: "^(a+)+$" }, "a".repeat(40) + "!")).toMatchObject({ ok: false, invalidSchema: true, errors: [expect.stringContaining("nested quantifiers")] });
  });

  it("keeps at most 200 compiled scorer schemas and frees what it evicts", () => {
    for (let index = 0; index < 260; index += 1) validateJsonSchema({ type: "object", properties: { [`k${index}`]: { type: "number" } } }, {});
    const stats = __scorerSchemaCacheStats();
    expect(stats.cached).toBeLessThanOrEqual(200);
    expect(stats.ajvSchemas).toBeLessThanOrEqual(stats.cached + 5);
  });
});

describe("checkStructuredContent: JSON Schema dialects (MCP 2025-11-25 and later)", () => {
  it("validates a schema without $schema as JSON Schema 2020-12", () => {
    const tuple = { type: "array", prefixItems: [{ type: "string" }, { type: "number" }], items: false };
    expect(checkStructuredContent("t", { type: "object", properties: { pair: tuple } }, { pair: ["a", 1] }).ok).toBe(true);
    expect(checkStructuredContent("t", { type: "object", properties: { pair: tuple } }, { pair: [1, "a"] }).ok).toBe(false);
    expect(checkStructuredContent("t", { type: "object", properties: { pair: tuple } }, { pair: ["a", 1, true] }).ok).toBe(false);
    const closed = { type: "object", properties: { a: { type: "string" } }, unevaluatedProperties: false };
    expect(checkStructuredContent("t", closed, { a: "x" }).ok).toBe(true);
    expect(checkStructuredContent("t", closed, { a: "x", extra: 1 }).ok).toBe(false);
  });

  it("honours an explicit $schema", () => {
    const draft7 = { $schema: "http://json-schema.org/draft-07/schema#", type: "object", properties: { pair: { type: "array", items: [{ type: "string" }, { type: "number" }] } } };
    expect(checkStructuredContent("t", draft7, { pair: ["a", 1] }).ok).toBe(true);
    expect(checkStructuredContent("t", draft7, { pair: [1, "a"] }).ok).toBe(false);
    const explicit2020 = { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", unevaluatedProperties: false };
    expect(checkStructuredContent("t", explicit2020, { a: 1 }).ok).toBe(false);
    const draft2019 = { $schema: "https://json-schema.org/draft/2019-09/schema", type: "object", unevaluatedProperties: false };
    expect(checkStructuredContent("t", draft2019, { a: 1 }).ok).toBe(false);
  });

  it("fails a call whose schema names a dialect L2M does not support", () => {
    const check = checkStructuredContent("t", { $schema: "http://json-schema.org/draft-04/schema#", type: "object" }, {});
    expect(check).toMatchObject({ ok: false, error: expect.stringContaining("JSON Schema dialect") });
  });

  it("fails a call whose schema cannot be compiled, including an unresolved $ref, instead of passing it", () => {
    const unresolved = checkStructuredContent("t", { type: "object", properties: { item: { $ref: "https://example.test/item" } } }, { item: {} });
    expect(unresolved).toMatchObject({ ok: false, error: expect.stringContaining("could not be compiled") });
    const broken = buildToolCallResult("t", { structuredContent: { a: 1 } }, { type: "not-a-type" });
    expect(broken).toMatchObject({ ok: false, errorKind: "output_validation", error: expect.stringContaining("could not be compiled") });
  });
});

describe("checkStructuredContent: non-object structuredContent", () => {
  const listSchema = { type: "array", items: { type: "object", required: ["id"], properties: { id: { type: "string" } } } };

  it("accepts any JSON value from a server on MCP 2026-07-28 or later", () => {
    expect(checkStructuredContent("t", listSchema, [{ id: "1" }], { protocolVersion: "2026-07-28" })).toEqual({ ok: true, structured: [{ id: "1" }] });
    expect(checkStructuredContent("t", listSchema, [{ id: 1 }], { protocolVersion: "2026-07-28" }).ok).toBe(false);
    expect(checkStructuredContent("t", undefined, "plain", { protocolVersion: "2026-07-28" })).toEqual({ ok: true, structured: "plain" });
    expect(checkStructuredContent("t", { type: "number" }, 0, { protocolVersion: "2026-07-28" })).toEqual({ ok: true, structured: 0 });
    const result = buildToolCallResult("t", { structuredContent: [{ id: "1" }], content: [{ type: "text", text: "1 user" }] }, listSchema, { protocolVersion: "2026-07-28" });
    expect(result).toEqual({ ok: true, output: [{ id: "1" }], structured: [{ id: "1" }], content: "1 user" });
    const falsy = buildToolCallResult("t", { structuredContent: false }, { type: "boolean" }, { protocolVersion: "2026-07-28" });
    expect(falsy).toMatchObject({ ok: true, output: false, structured: false });
  });

  it("keeps the object-only rule for servers on earlier versions", () => {
    expect(checkStructuredContent("t", listSchema, [{ id: "1" }])).toMatchObject({ ok: false, error: expect.stringContaining("not a JSON object") });
    expect(checkStructuredContent("t", listSchema, [{ id: "1" }], { protocolVersion: "2025-11-25" }).ok).toBe(false);
  });
});
