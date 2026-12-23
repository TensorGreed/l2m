import { describe, expect, it, vi } from "vitest";
import { __scorerSchemaCacheStats, __toolSchemaCacheSize, buildToolCallResult, checkStructuredContent, compileSchemaPattern, compileToolSchema, validateJsonSchema } from "./structured-output";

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

const CURRENT = { protocolVersion: "2025-11-25" };
const MODERN = { protocolVersion: "2026-07-28" };
const LEGACY = { protocolVersion: "2025-06-18" };

describe("checkStructuredContent: JSON Schema dialects (MCP 2025-11-25 and later)", () => {
  it("validates a schema without $schema as JSON Schema 2020-12", () => {
    const tuple = { type: "array", prefixItems: [{ type: "string" }, { type: "number" }], items: false };
    for (const options of [CURRENT, MODERN]) {
      expect(checkStructuredContent("t", { type: "object", properties: { pair: tuple } }, { pair: ["a", 1] }, options).ok).toBe(true);
      expect(checkStructuredContent("t", { type: "object", properties: { pair: tuple } }, { pair: [1, "a"] }, options).ok).toBe(false);
      expect(checkStructuredContent("t", { type: "object", properties: { pair: tuple } }, { pair: ["a", 1, true] }, options).ok).toBe(false);
      const closed = { type: "object", properties: { a: { type: "string" } }, unevaluatedProperties: false };
      expect(checkStructuredContent("t", closed, { a: "x" }, options).ok).toBe(true);
      expect(checkStructuredContent("t", closed, { a: "x", extra: 1 }, options).ok).toBe(false);
    }
  });

  it("honours an explicit $schema", () => {
    const draft7 = { $schema: "http://json-schema.org/draft-07/schema#", type: "object", properties: { pair: { type: "array", items: [{ type: "string" }, { type: "number" }] } } };
    expect(checkStructuredContent("t", draft7, { pair: ["a", 1] }, CURRENT).ok).toBe(true);
    expect(checkStructuredContent("t", draft7, { pair: [1, "a"] }, CURRENT).ok).toBe(false);
    const explicit2020 = { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", unevaluatedProperties: false };
    expect(checkStructuredContent("t", explicit2020, { a: 1 }, CURRENT).ok).toBe(false);
    const draft2019 = { $schema: "https://json-schema.org/draft/2019-09/schema", type: "object", unevaluatedProperties: false };
    expect(checkStructuredContent("t", draft2019, { a: 1 }, MODERN).ok).toBe(false);
  });

  it("fails a call whose schema names an unsupported dialect, or cannot be compiled, instead of passing it", () => {
    const draft4 = { $schema: "http://json-schema.org/draft-04/schema#", type: "object" };
    const tupleWithout$schema = { type: "object", properties: { p: { type: "array", items: [{ type: "string" }, { type: "number" }] } } };
    const unresolved = { type: "object", properties: { item: { $ref: "https://example.test/item" } } };
    for (const options of [CURRENT, MODERN]) {
      expect(checkStructuredContent("t", draft4, {}, options)).toMatchObject({ ok: false, error: expect.stringContaining("JSON Schema dialect") });
      expect(checkStructuredContent("t", tupleWithout$schema, { p: ["a", 1] }, options)).toMatchObject({ ok: false, error: expect.stringContaining("could not be compiled") });
      expect(checkStructuredContent("t", unresolved, { item: {} }, options)).toMatchObject({ ok: false, error: expect.stringContaining("could not be compiled") });
    }
    const broken = buildToolCallResult("t", { structuredContent: { a: 1 } }, { type: "not-a-type" }, MODERN);
    expect(broken).toMatchObject({ ok: false, errorKind: "output_validation", error: expect.stringContaining("could not be compiled") });
  });

  it("compiles a schema that refers to its own absolute $id", () => {
    const schema = { $id: "https://ex.com/s.json", type: "object", $defs: { a: { type: "string" } }, properties: { x: { $ref: "https://ex.com/s.json#/$defs/a" } } };
    expect(checkStructuredContent("t", schema, { x: "s" }, CURRENT)).toEqual({ ok: true, structured: { x: "s" } });
    expect(checkStructuredContent("t", schema, { x: 1 }, CURRENT).ok).toBe(false);
    // The id is not registered: another tool's schema cannot reach it.
    expect(checkStructuredContent("t", { type: "object", properties: { y: { $ref: "https://ex.com/s.json#/$defs/a" } } }, { y: 1 }, CURRENT).ok).toBe(false);
  });
});

describe("checkStructuredContent: servers older than MCP 2025-11-25 keep the earlier rules", () => {
  const draft4 = { $schema: "http://json-schema.org/draft-04/schema#", type: "object", required: ["a"] };
  const tuple = { type: "object", properties: { p: { type: "array", items: [{ type: "string" }, { type: "number" }] } } };

  it("checks with draft-07 rules, as before", () => {
    for (const options of [LEGACY, {}]) {
      expect(checkStructuredContent("t", tuple, { p: ["a", 1] }, options)).toEqual({ ok: true, structured: { p: ["a", 1] } });
      expect(checkStructuredContent("t", tuple, { p: [1, "a"] }, options).ok).toBe(false);
      expect(checkStructuredContent("t", draft4, {}, options).ok).toBe(false);
      expect(checkStructuredContent("t", draft4, { a: 1 }, options)).toEqual({ ok: true, structured: { a: 1 } });
    }
  });

  it("passes a result whose schema does not compile, with a warning on the tool result", () => {
    const unresolved = { type: "object", properties: { item: { $ref: "https://example.test/item" } } };
    expect(checkStructuredContent("t", unresolved, { item: {} }, LEGACY)).toMatchObject({ ok: true, structured: { item: {} }, warning: expect.stringContaining("could not be compiled") });
    const result = buildToolCallResult("t", { structuredContent: { a: 1 } }, { type: "not-a-type" }, LEGACY);
    expect(result).toMatchObject({ ok: true, structured: { a: 1 }, outputSchemaWarning: expect.stringContaining("could not be compiled") });
  });
});

describe("checkStructuredContent: non-object structuredContent", () => {
  const listSchema = { type: "array", items: { type: "object", required: ["id"], properties: { id: { type: "string" } } } };

  it("accepts any JSON value from a server on MCP 2026-07-28 or later", () => {
    expect(checkStructuredContent("t", listSchema, [{ id: "1" }], MODERN)).toEqual({ ok: true, structured: [{ id: "1" }] });
    expect(checkStructuredContent("t", listSchema, [{ id: 1 }], MODERN).ok).toBe(false);
    expect(checkStructuredContent("t", undefined, "plain", MODERN)).toEqual({ ok: true, structured: "plain" });
    expect(checkStructuredContent("t", { type: "number" }, 0, MODERN)).toEqual({ ok: true, structured: 0 });
    const result = buildToolCallResult("t", { structuredContent: [{ id: "1" }], content: [{ type: "text", text: "1 user" }] }, listSchema, MODERN);
    expect(result).toEqual({ ok: true, output: [{ id: "1" }], structured: [{ id: "1" }], content: "1 user" });
    const falsy = buildToolCallResult("t", { structuredContent: false }, { type: "boolean" }, MODERN);
    expect(falsy).toMatchObject({ ok: true, output: false, structured: false });
  });

  it("keeps the object-only rule for servers on earlier versions", () => {
    expect(checkStructuredContent("t", listSchema, [{ id: "1" }])).toMatchObject({ ok: false, error: expect.stringContaining("not a JSON object") });
    expect(checkStructuredContent("t", listSchema, [{ id: "1" }], CURRENT).ok).toBe(false);
  });

  it("reads null: a snake_case value wins over it, else it is a value on 2026-07-28 and absent before", () => {
    expect(buildToolCallResult("t", { structuredContent: null, structured_content: { a: 1 } })).toMatchObject({ ok: true, structured: { a: 1 } });
    expect(buildToolCallResult("t", { structuredContent: null }, { type: "null" }, MODERN)).toMatchObject({ ok: true, structured: null });
    expect(buildToolCallResult("t", { structuredContent: null }, { type: "object" }, MODERN)).toMatchObject({ ok: false, error: expect.stringContaining("does not match") });
    expect(buildToolCallResult("t", { structuredContent: null }, { type: "object" }, LEGACY)).toMatchObject({ ok: false, error: expect.stringContaining("returned no structuredContent") });
    expect(buildToolCallResult("t", { structuredContent: null, content: [{ type: "text", text: "x" }] })).toEqual({ ok: true, output: "x", content: "x" });
  });
});

describe("compileToolSchema cache", () => {
  it("keeps at most 500 compiled tool schemas", () => {
    for (let index = 0; index < 560; index += 1) compileToolSchema({ type: "object", properties: { [`k${index}`]: { type: "number" } } }, index % 2 ? "2025-11-25" : undefined);
    expect(__toolSchemaCacheSize()).toBeLessThanOrEqual(500);
  });
});

describe("tool schemas are isolated from each other", () => {
  it("a nested $id in one tool's schema never resolves a $ref in another's, whatever was compiled before", () => {
    for (const [index, options] of [CURRENT, MODERN, LEGACY, {}].entries()) {
      const id = `https://ex.com/nested-${index}.json`;
      // Another server's tool declares the id on a nested schema (and one more that refers to itself through it).
      checkStructuredContent("a", { type: "object", properties: { i: { $id: id, type: "string" } } }, { i: "s" }, options);
      checkStructuredContent("a2", { type: "object", properties: { k: { $id: `${id}#k`, type: "object", properties: { d: { $ref: id } } } } }, { k: {} }, options);
      const consumer = { type: "object", properties: { i: { type: "number" }, j: { $ref: id } } };
      const result = checkStructuredContent("b", consumer, { i: 1, j: 2 }, options);
      if (options === CURRENT || options === MODERN) {
        // A clean failure: the reference does not resolve (never a pass, never a stack overflow).
        expect(result).toMatchObject({ ok: false, error: expect.stringContaining("can't resolve reference") });
      } else {
        // Older servers: not checked, with a warning, as for any schema that does not compile.
        expect(result).toMatchObject({ ok: true, warning: expect.stringContaining("can't resolve reference") });
      }
    }
  });
});

describe("tool schema patterns follow the Output Parser's pattern rule", () => {
  const phone = { type: "object", properties: { phone: { type: "string", pattern: "^\\d{3}\\-\\d{4}$" } } };
  const letters = { type: "object", properties: { name: { type: "string", pattern: "^\\p{L}+$" } } };

  it("checks a pattern with an identity escape on MCP 2025-11-25 and later instead of failing the call", () => {
    for (const options of [CURRENT, MODERN]) {
      expect(checkStructuredContent("t", phone, { phone: "555-1234" }, options)).toEqual({ ok: true, structured: { phone: "555-1234" } });
      expect(checkStructuredContent("t", phone, { phone: "5551234" }, options)).toMatchObject({ ok: false, error: expect.stringContaining("does not match") });
      expect(checkStructuredContent("t", letters, { name: "José" }, options).ok).toBe(true);
      expect(checkStructuredContent("t", letters, { name: "123" }, options).ok).toBe(false);
    }
  });

  it("keeps the earlier rules unchanged for older servers", () => {
    expect(checkStructuredContent("t", phone, { phone: "5551234" }, LEGACY)).toMatchObject({ ok: true, warning: expect.stringContaining("could not be compiled") });
  });
});
