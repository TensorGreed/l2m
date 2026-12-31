import { describe, expect, it } from "vitest";
import { ProviderRegistry, type LLMProviderAdapter, type ProviderCallRequest } from "@ai-orchestrator/provider-sdk";
import { DefaultAgentRuntime } from "./default-agent-runtime";

/**
 * The tool schemas the model sees are shortened (descriptions, enums, nesting), but stay valid: an array keeps its
 * `items` (OpenAI rejects "array schema missing items"), and a type list such as ["string", "null"] stays a type list
 * instead of turning into an object.
 */
class Capturing implements LLMProviderAdapter {
  readonly definition = { id: "capture", label: "Capture", supportsTools: true, configSchema: {} };
  tools: ProviderCallRequest["tools"] = [];
  async generate(request: ProviderCallRequest) {
    this.tools = request.tools;
    return { content: "Done.", toolCalls: [], finishReason: "stop" as const };
  }
}

async function schemaSent(inputSchema: Record<string, unknown>) {
  const tool = { name: "items__tag", description: "Tag items", inputSchema };
  const provider = new Capturing();
  const registry = new ProviderRegistry();
  registry.register(provider);
  await new DefaultAgentRuntime().run(
    { provider: { providerId: "capture", model: "m" }, systemPrompt: "sys", userPrompt: "tag items", tools: [{ serverId: "items", ...tool }], maxIterations: 1, toolCallingEnabled: true },
    { tools: [tool], invokeTool: async () => ({ text: "" }) },
    { providerRegistry: registry, resolveSecret: async () => undefined }
  );
  return provider.tools?.find((entry) => entry.name === "items__tag")?.inputSchema as { properties: Record<string, Record<string, unknown>> };
}

describe("simplified tool schemas", () => {
  it("keep items on a top-level array property, with its item type", async () => {
    const schema = await schemaSent({
      type: "object",
      properties: {
        tags: { type: "array", items: { type: "string", description: "A tag" } },
        rows: { type: "array", items: { type: "object", properties: { id: { type: "string" } } } }
      },
      required: ["tags"]
    });
    expect(schema.properties.tags).toEqual({ type: "array", items: { type: "string", description: "A tag" } });
    expect(schema.properties.rows!.items).toMatchObject({ type: "object" });
  });

  it("keep a type list such as [\"string\", \"null\"]", async () => {
    const schema = await schemaSent({
      type: "object",
      properties: { note: { type: ["string", "null"], description: "Optional note" }, ids: { type: ["array", "null"], items: { type: "integer" } } }
    });
    expect(schema.properties.note).toEqual({ type: ["string", "null"], description: "Optional note" });
    expect(schema.properties.ids).toEqual({ type: ["array", "null"], items: { type: "integer" } });
  });
});
