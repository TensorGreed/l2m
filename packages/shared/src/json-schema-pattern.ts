/**
 * How L2M compiles a JSON Schema `pattern`: in Unicode mode (`\p{L}`, `\u{1F600}`, `.` matching a whole emoji) when
 * it compiles there, else without the `u` flag, where identity escapes such as `\-` and `\#` are valid (ECMA-262
 * allows both). Throws only when the pattern is invalid both ways. Used by the Output Parser's schema check and by
 * MCP tool schemas checked under the MCP 2025-11-25 rules, so a pattern means the same in both.
 */
export function compileSchemaPattern(pattern: string, flags = "u"): RegExp {
  try {
    return new RegExp(pattern, flags);
  } catch (error) {
    if (!flags.includes("u")) throw error;
    return new RegExp(pattern, flags.replace("u", ""));
  }
}

/**
 * `compileSchemaPattern` in the shape Ajv's `code.regExp` option takes. Ajv needs a `code` name only for generated
 * standalone code, which L2M never generates; "new RegExp" there would bypass the fallback.
 */
export const schemaPatternRegExp = Object.assign((pattern: string, flags: string) => compileSchemaPattern(pattern, flags), {
  code: "compileSchemaPattern"
});
