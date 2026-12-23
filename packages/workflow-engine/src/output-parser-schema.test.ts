import { describe, expect, it } from "vitest";
import { DefaultAgentRuntime } from "@ai-orchestrator/agent-runtime";
import { createDefaultConnectorRegistry } from "@ai-orchestrator/connector-sdk";
import { createDefaultMCPRegistry } from "@ai-orchestrator/mcp-sdk";
import { ProviderRegistry, type LLMProviderAdapter, type ProviderCallRequest } from "@ai-orchestrator/provider-sdk";
import type { Workflow, WorkflowExecutionResult } from "@ai-orchestrator/shared";
import { executeWorkflow, type WorkflowExecutionDependencies } from "./executor";
import { IN_PROCESS_CODE_SANDBOX } from "./code-sandbox";

/**
 * The Output Parser's json_schema mode checks the parsed JSON against the whole schema (nested objects and arrays,
 * integer, type lists and anyOf, string lengths, bounds, additionalProperties), and the retry prompt lists every
 * error, not only the first. It used to check top-level required fields, enum and a single string `type` only.
 */

/** A model that answers with the scripted replies in turn (the last one repeats), and keeps the prompts it got. */
class ScriptedModel implements LLMProviderAdapter {
  readonly definition = { id: "scripted", label: "Scripted", supportsTools: false, configSchema: {} };
  prompts: string[] = [];
  constructor(private readonly replies: string[]) {}
  async generate(request: ProviderCallRequest) {
    this.prompts.push(String(request.messages[request.messages.length - 1]?.content ?? ""));
    const reply = this.replies[Math.min(this.prompts.length - 1, this.replies.length - 1)]!;
    return { content: reply, toolCalls: [] };
  }
}

const SCHEMA = {
  type: "object",
  required: ["name", "age", "tags", "address"],
  additionalProperties: false,
  properties: {
    name: { type: "string", minLength: 1, maxLength: 20 },
    age: { type: "integer", minimum: 0, maximum: 150 },
    nickname: { anyOf: [{ type: "string" }, { type: "null" }] },
    middle: { type: ["string", "null"] },
    tags: { type: "array", items: { type: "string" }, maxItems: 3 },
    address: { type: "object", required: ["city"], properties: { city: { type: "string" } } }
  }
};

const VALID = { name: "Ada", age: 36, nickname: null, middle: null, tags: ["math"], address: { city: "London" } };

function run(model: ScriptedModel, parserConfig: Record<string, unknown> = {}): Promise<WorkflowExecutionResult> {
  const workflow: Workflow = {
    id: "wf-parser-schema",
    name: "Parser schema",
    schemaVersion: "1.0.0",
    workflowVersion: 1,
    nodes: [
      { id: "in", type: "webhook_input", name: "In", position: { x: 0, y: 0 }, config: {} },
      { id: "llm", type: "llm_call", name: "LLM", position: { x: 100, y: 0 }, config: { provider: { providerId: "scripted", model: "m" } } },
      {
        id: "parse",
        type: "output_parser",
        name: "Parse",
        position: { x: 200, y: 0 },
        config: { mode: "json_schema", inputKey: "answer", jsonSchema: JSON.stringify(SCHEMA), maxRetries: 1, ...parserConfig }
      }
    ],
    edges: [
      { id: "e1", source: "in", target: "llm" },
      { id: "e2", source: "llm", target: "parse" }
    ]
  };
  const providerRegistry = new ProviderRegistry();
  providerRegistry.register(model);
  const deps: WorkflowExecutionDependencies = {
    providerRegistry,
    connectorRegistry: createDefaultConnectorRegistry(),
    mcpRegistry: createDefaultMCPRegistry(),
    agentRuntime: new DefaultAgentRuntime(),
    resolveSecret: async () => undefined,
    codeSandbox: IN_PROCESS_CODE_SANDBOX
  };
  return executeWorkflow({ workflow, webhookPayload: { user_prompt: "hello" } }, deps);
}

const parser = (result: WorkflowExecutionResult) => result.nodeResults.find((entry) => entry.nodeId === "parse")!;

describe("Output Parser json_schema check", () => {
  it("accepts an answer that matches, nullable fields included", async () => {
    const model = new ScriptedModel([JSON.stringify(VALID)]);
    const result = await run(model);
    expect(result.status).toBe("success");
    expect((parser(result).output as Record<string, unknown>).parsed).toEqual(VALID);
    expect(model.prompts).toHaveLength(1);
  });

  it.each([
    ["an integer field holding text", { ...VALID, age: "36" }, "/age must be integer"],
    ["an integer field holding a fraction", { ...VALID, age: 36.5 }, "/age must be integer"],
    ["a number over its maximum", { ...VALID, age: 200 }, "/age must be <= 150"],
    ["a string over its maxLength", { ...VALID, name: "x".repeat(21) }, "/name must NOT have more than 20 characters"],
    ["a wrong type in a type list", { ...VALID, middle: 3 }, "/middle must be string or null"],
    ["a wrong type in anyOf", { ...VALID, nickname: 3 }, "/nickname must match a schema in anyOf"],
    ["a wrong item in an array", { ...VALID, tags: [1] }, "/tags/0 must be string"],
    ["too many array items", { ...VALID, tags: ["a", "b", "c", "d"] }, "/tags must NOT have more than 3 items"],
    ["a missing nested field", { ...VALID, address: {} }, "/address must have required property 'city'"],
    ["an extra property", { ...VALID, extra: true }, "(root) must not have property 'extra'"],
    ["a list instead of an object", [VALID], "(root) must be object"]
  ])("fails %s", async (_label, answer, message) => {
    const model = new ScriptedModel([JSON.stringify(answer)]);
    const result = await run(model, { maxRetries: 0 });
    expect(result.status).toBe("error");
    expect(parser(result).error).toContain(message);
  });

  it("sends every error in one retry prompt, and succeeds when the retry matches", async () => {
    const model = new ScriptedModel([JSON.stringify({ name: "", age: "36", tags: ["a"], address: {} }), JSON.stringify(VALID)]);
    const result = await run(model);
    expect(result.status).toBe("success");
    expect(model.prompts).toHaveLength(2);
    const retryPrompt = model.prompts[1]!;
    for (const message of ["/name must NOT have fewer than 1 characters", "/age must be integer", "/address must have required property 'city'"]) {
      expect(retryPrompt).toContain(message);
    }
    expect((parser(result).output as Record<string, unknown>).retries).toBe(1);
  });

  it("still checks enum and required on a simple schema", async () => {
    const schema = { type: "object", required: ["status"], properties: { status: { type: "string", enum: ["open", "closed"] } } };
    const model = new ScriptedModel([JSON.stringify({ status: "pending" })]);
    const result = await run(model, { jsonSchema: JSON.stringify(schema), maxRetries: 0 });
    expect(parser(result).error).toContain('/status must be one of "open", "closed"');
    const missing = await run(new ScriptedModel(["{}"]), { jsonSchema: JSON.stringify(schema), maxRetries: 0 });
    expect(parser(missing).error).toContain("must have required property 'status'");
  });

  it("with anything_goes, a mismatch returns parsed null and a warning that lists the errors", async () => {
    const model = new ScriptedModel([JSON.stringify({ ...VALID, age: "36" })]);
    const result = await run(model, { maxRetries: 0, parsingMode: "anything_goes" });
    expect(result.status).toBe("success");
    const output = parser(result).output as Record<string, unknown>;
    expect(output.parsed).toBeNull();
    expect(output.warning).toContain("/age must be integer");
  });

  it("lets null pass a property with a single type, as before, at any depth; enum and type lists still apply", async () => {
    const schema = {
      type: "object",
      properties: {
        date: { type: "string" },
        currency: { type: "string", enum: ["EUR", "USD", null] },
        size: { type: "string", enum: ["S", "M"] },
        strict: { type: ["string"] },
        address: { type: "object", properties: { city: { type: "string" } } }
      }
    };
    const ok = await run(new ScriptedModel([JSON.stringify({ date: null, currency: null, address: { city: null } })]), { jsonSchema: JSON.stringify(schema), maxRetries: 0 });
    expect(ok.status).toBe("success");
    const bad = await run(new ScriptedModel([JSON.stringify({ size: null, strict: null })]), { jsonSchema: JSON.stringify(schema), maxRetries: 0 });
    expect(parser(bad).error).toContain('/size must be one of "S", "M"');
    expect(parser(bad).error).toContain("/strict must be string");
  });

  it("keeps the old top-level check, with a warning, for a schema the validator cannot use", async () => {
    const schema = { type: "not-a-type", required: ["name"], properties: { name: { type: "string" } } };
    const ok = await run(new ScriptedModel([JSON.stringify({ name: "Ada", extra: [1] })]), { jsonSchema: JSON.stringify(schema), maxRetries: 0 });
    expect(ok.status).toBe("success");
    const output = parser(ok).output as Record<string, unknown>;
    expect(output.schemaWarnings).toEqual([expect.stringContaining("cannot be fully checked")]);
    expect(parser(ok).warnings).toEqual([expect.stringContaining("cannot be fully checked")]);
    const missing = await run(new ScriptedModel(["{}"]), { jsonSchema: JSON.stringify(schema), maxRetries: 0 });
    expect(parser(missing).error).toContain("Missing required field: name");
  });

  it.each([
    ["^\\d{3}\\-\\d{4}$", "555-1234", "5551234"],
    ["^\\#[0-9a-f]{6}$", "#00ff00", "00ff00"]
  ])("checks the pattern %s, which needs plain JavaScript regex rules", async (pattern, good, bad) => {
    const schema = { type: "object", properties: { v: { type: "string", pattern } } };
    const ok = await run(new ScriptedModel([JSON.stringify({ v: good })]), { jsonSchema: JSON.stringify(schema), maxRetries: 0 });
    expect(ok.status).toBe("success");
    expect((parser(ok).output as Record<string, unknown>).schemaWarnings).toBeUndefined();
    const failed = await run(new ScriptedModel([JSON.stringify({ v: bad })]), { jsonSchema: JSON.stringify(schema), maxRetries: 0 });
    expect(parser(failed).error).toContain("/v must match pattern");
  });

  it.each(["^[a-z0-9]+(?:-[a-z0-9]+)*$", "^(\\w+\\s?)+$", "^([A-Z][a-z]+ ?)+$", "([a-z"])(
    "leaves out the pattern %s it cannot check safely, with a warning naming it, and checks the rest",
    async (pattern) => {
      const schema = { type: "object", required: ["slug", "n"], properties: { slug: { type: "string", pattern }, n: { type: "integer" } } };
      const ok = await run(new ScriptedModel([JSON.stringify({ slug: "Not A Slug!", n: 1 })]), { jsonSchema: JSON.stringify(schema), maxRetries: 0 });
      expect(ok.status).toBe("success");
      const warnings = (parser(ok).output as Record<string, unknown>).schemaWarnings as string[];
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(JSON.stringify(pattern));
      expect(warnings[0]).toContain("#/properties/slug");
      expect(parser(ok).warnings).toEqual(warnings);
      const failed = await run(new ScriptedModel([JSON.stringify({ slug: "x", n: "1" })]), { jsonSchema: JSON.stringify(schema), maxRetries: 0 });
      expect(parser(failed).error).toContain("/n must be integer");
    }
  );

  it("leaves out a reference to another document, with a warning", async () => {
    const schema = { type: "object", required: ["a"], properties: { a: { $ref: "https://example.com/s.json" }, b: { type: "integer" } } };
    const ok = await run(new ScriptedModel([JSON.stringify({ a: { anything: true } })]), { jsonSchema: JSON.stringify(schema), maxRetries: 0 });
    expect(ok.status).toBe("success");
    expect((parser(ok).output as Record<string, unknown>).schemaWarnings).toEqual([expect.stringContaining("https://example.com/s.json")]);
    const failed = await run(new ScriptedModel([JSON.stringify({ a: 1, b: "x" })]), { jsonSchema: JSON.stringify(schema), maxRetries: 0 });
    expect(parser(failed).error).toContain("/b must be integer");
  });

  it("lets null pass a property that is only a local $ref, as before", async () => {
    const schema = { type: "object", $defs: { s: { type: "object", required: ["x"] } }, properties: { a: { $ref: "#/$defs/s" } } };
    const ok = await run(new ScriptedModel([JSON.stringify({ a: null })]), { jsonSchema: JSON.stringify(schema), maxRetries: 0 });
    expect(ok.status).toBe("success");
    const failed = await run(new ScriptedModel([JSON.stringify({ a: {} })]), { jsonSchema: JSON.stringify(schema), maxRetries: 0 });
    expect(parser(failed).error).toContain("/a must have required property 'x'");
  });

  it("keeps the error and the retry prompt short with a large enum", async () => {
    const values = Array.from({ length: 300 }, (_, index) => `category-number-${index}`);
    const properties = Object.fromEntries(Array.from({ length: 10 }, (_, index) => [`f${index}`, { type: "string", enum: values }]));
    const schema = { type: "object", properties };
    const answer = Object.fromEntries(Array.from({ length: 10 }, (_, index) => [`f${index}`, "nope"]));
    const model = new ScriptedModel([JSON.stringify(answer)]);
    const result = await run(model, { jsonSchema: JSON.stringify(schema), maxRetries: 1 });
    const error = parser(result).error ?? "";
    expect(error).toMatch(/and \d+ more/);
    expect(error.length).toBeLessThan(3_300);
    const errorPart = model.prompts[1]!.split(". Required schema:")[0]!;
    expect(errorPart.length).toBeLessThan(3_300);
  });

  it("splits an item list on escapes typed in Item Separator", async () => {
    const model = new ScriptedModel(["alpha\nbeta\ngamma"]);
    const result = await run(model, { mode: "item_list", itemSeparator: "\\n" });
    expect((parser(result).output as Record<string, unknown>).items).toEqual(["alpha", "beta", "gamma"]);
    const tabs = await run(new ScriptedModel(["a\tb"]), { mode: "item_list", itemSeparator: "\\t" });
    expect((parser(tabs).output as Record<string, unknown>).items).toEqual(["a", "b"]);
  });

  it.each([
    ["^\\p{L}+$", "José"],
    ["^[\\p{L} '-]+$", "Anne-Marie"],
    ["^\\u{1F600}$", "😀"],
    ["^.$", "😀"]
  ])("accepts a valid answer for the Unicode pattern %s", async (pattern, value) => {
    const schema = { type: "object", properties: { n: { type: "string", pattern } } };
    const result = await run(new ScriptedModel([JSON.stringify({ n: value })]), { jsonSchema: JSON.stringify(schema), maxRetries: 0 });
    expect(result.status).toBe("success");
    expect((parser(result).output as Record<string, unknown>).schemaWarnings).toBeUndefined();
  });

  it("checks \\p{L} and \\- patterns side by side", async () => {
    const schema = { type: "object", properties: { name: { type: "string", pattern: "^\\p{L}+$" }, phone: { type: "string", pattern: "^\\d{3}\\-\\d{4}$" } } };
    const ok = await run(new ScriptedModel([JSON.stringify({ name: "José", phone: "555-1234" })]), { jsonSchema: JSON.stringify(schema), maxRetries: 0 });
    expect(ok.status).toBe("success");
    const failed = await run(new ScriptedModel([JSON.stringify({ name: "J0sé", phone: "5551234" })]), { jsonSchema: JSON.stringify(schema), maxRetries: 0 });
    expect(parser(failed).error).toContain("/name must match pattern");
    expect(parser(failed).error).toContain("/phone must match pattern");
  });

  it("names what was not checked when the parser fails after its retries", async () => {
    const schema = { type: "object", required: ["n"], properties: { slug: { type: "string", pattern: "^(\\w+\\s?)+$" }, n: { type: "integer" } } };
    const result = await run(new ScriptedModel([JSON.stringify({ n: "x" })]), { jsonSchema: JSON.stringify(schema), maxRetries: 0 });
    expect(result.status).toBe("error");
    const failed = parser(result);
    expect(failed.error).toContain("/n must be integer");
    expect(failed.error).toContain("Not checked:");
    expect(failed.error).toContain("#/properties/slug");
    expect(failed.warnings).toEqual([expect.stringContaining("#/properties/slug")]);
  });
});
