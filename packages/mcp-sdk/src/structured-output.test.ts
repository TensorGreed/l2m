import { describe, expect, it, vi } from "vitest";
import { __scorerSchemaCacheStats, checkStructuredContent, compileSchemaPattern, validateJsonSchema } from "./structured-output";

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
    expect(checked).toMatchObject({ ok: true, warning: expect.stringContaining("could not be compiled") });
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

describe("validateJsonSchema with allErrors", () => {
  const schema = {
    type: "object",
    required: ["name", "age", "status"],
    additionalProperties: false,
    properties: {
      name: { type: "string", minLength: 2 },
      age: { type: "integer", minimum: 0 },
      status: { enum: ["open", "closed"] },
      note: { type: ["string", "null"] }
    }
  };

  it("reports every error, naming allowed values and extra properties", () => {
    const result = validateJsonSchema(schema, { name: "x", age: "2", status: "pending", extra: 1 }, 10, { allErrors: true });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.invalidSchema).toBe(false);
    expect(result.errors).toEqual(
      expect.arrayContaining([
        "(root) must not have property 'extra'",
        "/name must NOT have fewer than 2 characters",
        "/age must be integer",
        '/status must be one of "open", "closed"'
      ])
    );
    const listed = validateJsonSchema(schema, { name: "xy", age: 1, status: "open", note: 3 }, 10, { allErrors: true });
    expect(listed).toMatchObject({ ok: false, errors: expect.arrayContaining(["/note must be string or null"]) }
    );
  });

  it("caps the errors and says how many more there were", () => {
    const result = validateJsonSchema(schema, { name: 1, age: "x", status: 3, note: 4 }, 2, { allErrors: true });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors).toHaveLength(3);
    expect(result.errors[2]).toMatch(/^and \d+ more$/);
  });

  it("accepts a nullable field and leaves the first-error mode as it was", () => {
    expect(validateJsonSchema(schema, { name: "xy", age: 3, status: "open", note: null }, 10, { allErrors: true })).toEqual({ ok: true });
    const first = validateJsonSchema(schema, { name: 1, age: "x", status: 3 });
    expect(first.ok).toBe(false);
    if (!first.ok) expect(first.errors).toHaveLength(1);
  });
});

describe("validateJsonSchema with allErrors: limits and patterns", () => {
  it("keeps at most 200 compiled schemas and frees what it evicts", () => {
    for (let index = 0; index < 260; index += 1) validateJsonSchema({ type: "object", properties: { [`p${index}`]: { type: "number" } } }, {}, 10, { allErrors: true });
    const stats = __scorerSchemaCacheStats({ allErrors: true });
    expect(stats.cached).toBeLessThanOrEqual(200);
    expect(stats.ajvSchemas).toBeLessThanOrEqual(stats.cached + 5);
  });

  it("lists at most 20 enum values and caps each error", () => {
    const values = Array.from({ length: 300 }, (_, index) => `value-${index}`);
    const result = validateJsonSchema({ enum: values }, "nope", 10, { allErrors: true });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors[0]).toContain('"value-19" and 280 more');
    expect(result.errors[0]).not.toContain('"value-20"');
    expect(result.errors[0]!.length).toBeLessThanOrEqual(300);
  });

  it.each([
    ["^\\p{L}+$", "José", "Jos3"],
    ["^[\\p{L} '-]+$", "Anne-Marie", "Anne_Marie"],
    ["^\\u{1F600}$", "😀", "😁"],
    ["^.$", "😀", "ab"]
  ])("reads the pattern %s in Unicode mode", (pattern, good, bad) => {
    expect(validateJsonSchema({ type: "string", pattern }, good, 10, { allErrors: true })).toEqual({ ok: true });
    expect(validateJsonSchema({ type: "string", pattern }, bad, 10, { allErrors: true }).ok).toBe(false);
  });

  it("checks a Unicode pattern and an identity-escape pattern in one schema", () => {
    const schema = { type: "object", properties: { name: { type: "string", pattern: "^\\p{L}+$" }, phone: { type: "string", pattern: "^\\d{3}\\-\\d{4}$" } } };
    expect(validateJsonSchema(schema, { name: "José", phone: "555-1234" }, 10, { allErrors: true })).toEqual({ ok: true });
    const bad = validateJsonSchema(schema, { name: "J0sé", phone: "5551234" }, 10, { allErrors: true });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.errors).toHaveLength(2);
  });

  it("compileSchemaPattern tries Unicode mode first and falls back without it", () => {
    expect(compileSchemaPattern("^\\p{L}$").test("é")).toBe(true);
    expect(compileSchemaPattern("^\\-$").test("-")).toBe(true);
    expect(() => compileSchemaPattern("([a-z")).toThrow();
  });

  it("compiles identity escapes such as \\- and \\# as plain JavaScript regexes", () => {
    expect(validateJsonSchema({ type: "string", pattern: "^\\d{3}\\-\\d{4}$" }, "555-1234", 10, { allErrors: true })).toEqual({ ok: true });
    expect(validateJsonSchema({ type: "string", pattern: "^\\#[0-9a-f]{6}$" }, "#00ff00", 10, { allErrors: true })).toEqual({ ok: true });
    expect(validateJsonSchema({ type: "string", pattern: "^\\#[0-9a-f]{6}$" }, "00ff00", 10, { allErrors: true }).ok).toBe(false);
  });

  it("leaves format unchecked without writing to the console", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      expect(validateJsonSchema({ type: "string", format: "email-custom-format" }, "not an email", 10, { allErrors: true })).toEqual({ ok: true });
      expect(warn).not.toHaveBeenCalled();
      expect(log).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      log.mockRestore();
    }
  });

  it("names Ajv's reason when a schema cannot be compiled", () => {
    const result = validateJsonSchema({ type: "not-a-type" }, {}, 10, { allErrors: true });
    expect(result).toMatchObject({ ok: false, invalidSchema: true });
    if (!result.ok) expect(result.errors[0]).toMatch(/could not be compiled\. \S/);
  });

  it("allows a few extra levels of nesting when asked", () => {
    let deep: Record<string, unknown> = { type: "string" };
    for (let index = 0; index < 16; index += 1) deep = { type: "object", properties: { a: deep } };
    expect(validateJsonSchema(deep, {}, 10, { allErrors: true }).ok).toBe(false);
    expect(validateJsonSchema(deep, {}, 10, { allErrors: true, depthAllowance: 4 })).toEqual({ ok: true });
  });
});
