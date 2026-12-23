import { describe, expect, it } from "vitest";
import { compileSchemaPattern, schemaPatternRegExp } from "./json-schema-pattern.js";

describe("compileSchemaPattern", () => {
  it("uses Unicode mode when the pattern compiles there", () => {
    expect(compileSchemaPattern("^\\p{L}+$").test("José")).toBe(true);
    expect(compileSchemaPattern("^.$").test("😀")).toBe(true);
  });

  it("falls back to no u flag for identity escapes, and throws when invalid both ways", () => {
    const phone = compileSchemaPattern("^\\d{3}\\-\\d{4}$");
    expect(phone.flags).not.toContain("u");
    expect(phone.test("555-1234")).toBe(true);
    expect(phone.test("5551234")).toBe(false);
    expect(() => compileSchemaPattern("([a-z")).toThrow();
    expect(() => compileSchemaPattern("\\-", "")).not.toThrow();
  });

  it("has the shape Ajv's code.regExp option takes", () => {
    expect(schemaPatternRegExp.code).toBe("compileSchemaPattern");
    expect(schemaPatternRegExp("^\\#[0-9a-f]{6}$", "u").test("#a0b1c2")).toBe(true);
  });
});
