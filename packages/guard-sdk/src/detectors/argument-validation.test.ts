import { describe, expect, it } from "vitest";
import type { GuardFinding } from "../types";
import { createArgumentValidationDetector, strictSchema, validateToolArguments } from "./argument-validation";

const schema = {
  type: "object",
  properties: {
    query: { type: "string", maxLength: 100 },
    limit: { type: "integer", minimum: 1 },
    filter: { type: "object", properties: { tag: { type: "string" } } }
  },
  required: ["query"]
};

describe("argument validation", () => {
  it("accepts valid arguments and rejects type, required and additional-property violations", () => {
    expect(validateToolArguments({ query: "x", limit: 2 }, schema)).toEqual([]);
    expect(validateToolArguments({ limit: 2 }, schema).map((i) => i.code)).toEqual(["schema"]);
    expect(validateToolArguments({ query: "x", limit: "2" }, schema)[0]!.path).toBe("limit");
    const extra = validateToolArguments({ query: "x", bogus: 1 }, schema);
    expect(extra[0]!.message).toContain("bogus");
    expect(validateToolArguments({ query: "x", bogus: 1 }, schema, { rejectAdditional: false })).toEqual([]);
    expect(validateToolArguments({ query: "x", filter: { tag: "a", other: 1 } }, schema)[0]!.path).toBe("filter");
  });

  it("applies size, depth, string, array and property limits before validation", () => {
    expect(validateToolArguments({ query: "x".repeat(50) }, schema, { maxBytes: 20 })[0]!.code).toBe("too_large");
    let deep: Record<string, unknown> = { v: 1 };
    for (let i = 0; i < 40; i += 1) deep = { d: deep };
    expect(validateToolArguments(deep, undefined)[0]!.code).toBe("too_deep");
    expect(validateToolArguments({ query: "x".repeat(10) }, schema, { maxStringLength: 5 })[0]!.code).toBe("string_too_long");
    expect(validateToolArguments({ items: [1, 2, 3] }, undefined, { maxArrayLength: 2 })[0]!.code).toBe("array_too_long");
    expect(validateToolArguments({ a: 1, b: 2, c: 3 }, undefined, { maxProperties: 2 })[0]!.code).toBe("too_many_properties");
  });

  it("rejects non-object arguments for object schemas and uncompilable schemas", () => {
    expect(validateToolArguments("text", schema)[0]!.code).toBe("not_an_object");
    expect(validateToolArguments({ a: 1 }, { type: "object", properties: { a: { type: "nope" } } })[0]!.code).toBe("schema_invalid");
  });

  it("tightens object schemas without touching explicit additionalProperties", () => {
    const strict = strictSchema({ type: "object", properties: { a: { type: "object", additionalProperties: true } } }) as { additionalProperties: unknown; properties: { a: { additionalProperties: unknown } } };
    expect(strict.additionalProperties).toBe(false);
    expect(strict.properties.a.additionalProperties).toBe(true);
  });

  it("detector uses the tool's input schema and reports each issue", () => {
    const detector = createArgumentValidationDetector();
    const content = { query: 5, bogus: "x" };
    const text = JSON.stringify(content);
    const findings = detector.detect({ channel: "tool_arguments", content, tool: { toolName: "search", inputSchema: schema } }, { text, options: {}, now: () => 0 }) as GuardFinding[];
    expect(findings).toHaveLength(2);
    expect(findings.every((f) => f.category === "schema_violation" && f.score === 1)).toBe(true);
    expect(detector.detect({ channel: "tool_arguments", content: { query: "ok" }, tool: { toolName: "search", inputSchema: schema } }, { text: "", options: {}, now: () => 0 })).toEqual([]);
    expect(detector.detect({ channel: "tool_arguments", content: { anything: 1 }, tool: { toolName: "search" } }, { text: "", options: {}, now: () => 0 })).toEqual([]);
  });
});

describe("input schema dialect by the server's protocol version", () => {
  const tuple = { type: "object", properties: { p: { type: "array", prefixItems: [{ type: "string" }, { type: "number" }] } } };
  const draft7Tuple = { type: "object", properties: { p: { type: "array", items: [{ type: "string" }, { type: "number" }] } } };
  const loose = { rejectAdditional: false };

  it("uses JSON Schema 2020-12 from MCP 2025-11-25", () => {
    expect(validateToolArguments({ p: ["a", 1] }, tuple, loose, { protocolVersion: "2025-11-25" })).toEqual([]);
    expect(validateToolArguments({ p: [1, "a"] }, tuple, loose, { protocolVersion: "2026-07-28" }).map((issue) => issue.code)).toEqual(["schema", "schema"]);
    expect(validateToolArguments({ p: ["a", 1] }, { $schema: "http://json-schema.org/draft-04/schema#", type: "object" }, loose, { protocolVersion: "2025-11-25" })).toMatchObject([
      { code: "schema_invalid", message: expect.stringContaining("dialect") }
    ]);
    const selfRef = { $id: "https://ex.com/args.json", type: "object", $defs: { s: { type: "string" } }, properties: { q: { $ref: "https://ex.com/args.json#/$defs/s" } } };
    expect(validateToolArguments({ q: "x" }, selfRef, loose, { protocolVersion: "2025-11-25" })).toEqual([]);
    expect(validateToolArguments({ q: 1 }, selfRef, loose, { protocolVersion: "2025-11-25" })[0]?.code).toBe("schema");
  });

  it("keeps draft-07 for older or unknown versions, as before", () => {
    for (const options of [{}, { protocolVersion: "2025-06-18" }]) {
      expect(validateToolArguments({ p: [1, "a"] }, tuple, loose, options)).toEqual([]);
      expect(validateToolArguments({ p: ["a", 1] }, draft7Tuple, loose, options)).toEqual([]);
      expect(validateToolArguments({ p: [1, "a"] }, draft7Tuple, loose, options)[0]?.code).toBe("schema");
      expect(validateToolArguments({}, { $schema: "http://json-schema.org/draft-04/schema#", type: "object" }, loose, options)).toEqual([]);
    }
  });

  it("takes the version from the tool context", () => {
    const detector = createArgumentValidationDetector();
    const findings = detector.detect(
      { channel: "tool_arguments", content: { p: [1, "a"] }, tool: { toolName: "t", inputSchema: tuple, protocolVersion: "2025-11-25" } } as never,
      { text: JSON.stringify({ p: [1, "a"] }), options: { rejectAdditional: false } } as never
    ) as GuardFinding[];
    expect(findings.length).toBeGreaterThan(0);
  });
});

describe("input schemas are isolated from each other", () => {
  it("a nested $id in one tool's schema never resolves a $ref in another's", () => {
    for (const [index, options] of [{ protocolVersion: "2025-11-25" }, {}].entries()) {
      const id = `https://ex.com/args-nested-${index}.json`;
      validateToolArguments({ i: "s" }, { type: "object", properties: { i: { $id: id, type: "string" } } }, { rejectAdditional: false }, options);
      // On a shared Ajv the leaked id points at "#/properties/i" and resolves against this schema's own `i`.
      const after = validateToolArguments({ i: 1, j: 2 }, { type: "object", properties: { i: { type: "number" }, j: { $ref: id } } }, { rejectAdditional: false }, options);
      expect(after.map((issue) => issue.code), JSON.stringify(options)).toEqual(["schema_invalid"]);
    }
  });
});

describe("input schema patterns on MCP 2025-11-25 and later", () => {
  const loose = { rejectAdditional: false };
  const phone = { type: "object", properties: { phone: { type: "string", pattern: "^\\d{3}\\-\\d{4}$" } } };
  const letters = { type: "object", properties: { name: { type: "string", pattern: "^\\p{L}+$" } } };

  it("checks a pattern with an identity escape, Unicode mode first, as the Output Parser does", () => {
    expect(validateToolArguments({ phone: "555-1234" }, phone, loose, { protocolVersion: "2025-11-25" })).toEqual([]);
    expect(validateToolArguments({ phone: "5551234" }, phone, loose, { protocolVersion: "2025-11-25" })[0]?.code).toBe("schema");
    expect(validateToolArguments({ name: "José" }, letters, loose, { protocolVersion: "2026-07-28" })).toEqual([]);
    expect(validateToolArguments({ name: "123" }, letters, loose, { protocolVersion: "2026-07-28" })[0]?.code).toBe("schema");
  });
});
