/**
 * The editor's Run input: the prompt (and, optionally, the system prompt) a Run sends as `user_prompt` /
 * `system_prompt`. It is empty until someone types one, it is shown next to Run, and it is remembered per workflow in
 * this browser. Nothing is sent when it is empty: there is no built-in sample prompt.
 */
import { editorRunPrompts, type RunPromptNode } from "@ai-orchestrator/shared";

export interface RunInput {
  prompt: string;
  systemPrompt: string;
}

export const EMPTY_RUN_INPUT: RunInput = Object.freeze({ prompt: "", systemPrompt: "" });

const STORAGE_PREFIX = "l2m.runInput.";
/** Kept short: it is typed input for a test run, not a document. */
export const RUN_INPUT_MAX_CHARS = 20_000;

function storage(): Storage | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

/** The Run input remembered for a workflow, or an empty one. */
export function loadRunInput(workflowId: string): RunInput {
  try {
    const raw = storage()?.getItem(STORAGE_PREFIX + workflowId);
    if (!raw) return { ...EMPTY_RUN_INPUT };
    const parsed = JSON.parse(raw) as Partial<RunInput>;
    return {
      prompt: typeof parsed.prompt === "string" ? parsed.prompt.slice(0, RUN_INPUT_MAX_CHARS) : "",
      systemPrompt: typeof parsed.systemPrompt === "string" ? parsed.systemPrompt.slice(0, RUN_INPUT_MAX_CHARS) : ""
    };
  } catch {
    return { ...EMPTY_RUN_INPUT };
  }
}

/** Remembers a workflow's Run input; an empty one is forgotten. Storage failures are ignored (the input still works). */
export function saveRunInput(workflowId: string, input: RunInput): void {
  try {
    const store = storage();
    if (!store) return;
    if (!input.prompt.trim() && !input.systemPrompt.trim()) {
      store.removeItem(STORAGE_PREFIX + workflowId);
      return;
    }
    store.setItem(
      STORAGE_PREFIX + workflowId,
      JSON.stringify({ prompt: input.prompt.slice(0, RUN_INPUT_MAX_CHARS), systemPrompt: input.systemPrompt.slice(0, RUN_INPUT_MAX_CHARS) })
    );
  } catch {
    // Private windows and full storage: the input is just not remembered.
  }
}

/** Which Run input fields a workflow can read: the Input control shows only these. */
export function runInputFields(nodes: ReadonlyArray<RunPromptNode>): { prompt: boolean; systemPrompt: boolean } {
  const sends = editorRunPrompts(nodes);
  return { prompt: sends.sendUserPrompt, systemPrompt: sends.sendSystemPrompt };
}

function config(node: RunPromptNode): Record<string, unknown> {
  return node.config && typeof node.config === "object" && !Array.isArray(node.config) ? (node.config as Record<string, unknown>) : {};
}

/**
 * Whether Run opens the Run input first when a workflow has nothing to work on. Not in the public demo build: there a
 * Run goes to the in-browser backend, which answers with the demo's own notice and offers the recorded question.
 */
export const RUN_ASKS_FOR_INPUT: boolean = import.meta.env.MODE !== "demo";

/** Triggers whose runs bring their own content even from the editor (a form's fields, a schedule's run). */
const OWN_INPUT_TRIGGERS = new Set(["form_trigger", "schedule_trigger"]);

/**
 * Triggers that bring content only when they are called from outside (a webhook body, an MCP tool call's arguments,
 * an A2A message). A Run from the editor sends them nothing, so a workflow behind one has nothing to work on unless
 * the Run input, or the trigger's own test data, supplies it.
 */
const OUTSIDE_INPUT_TRIGGERS = new Set(["webhook_input", "mcp_server_trigger", "a2a_trigger"]);

/** LLM nodes that read the run's prompt when they have no Prompt of their own and nothing upstream supplies one. */
const PROMPT_READING_LLMS = new Set([
  "llm_call",
  "openai_chat_model",
  "anthropic_chat_model",
  "ollama_chat_model",
  "openai_compatible_chat_model",
  "ai_gateway_chat_model",
  "azure_openai_chat_model",
  "google_gemini_chat_model",
  "basic_llm_chain"
]);

/** Nodes that hand the next node a prompt of their own. */
const PROMPT_SUPPLIERS = new Set(["prompt_template", "text_input", "user_prompt"]);

function testDataRecord(node: RunPromptNode): Record<string, unknown> | undefined {
  let testData = config(node).testData;
  if (typeof testData === "string") {
    try {
      testData = JSON.parse(testData);
    } catch {
      return undefined;
    }
  }
  return testData && typeof testData === "object" && !Array.isArray(testData) ? (testData as Record<string, unknown>) : undefined;
}

/**
 * The prompt a Manual Trigger's own test data supplies (`testData.user_prompt`), which a Run with an empty Input uses:
 * a template ships its sample input this way, so it runs on the first click. Undefined when there is none.
 */
export function triggerSamplePrompt(nodes: ReadonlyArray<RunPromptNode>): string | undefined {
  for (const node of nodes) {
    if (node.type !== "manual_trigger") continue;
    const prompt = testDataRecord(node)?.user_prompt;
    if (typeof prompt === "string" && prompt.trim()) return prompt;
  }
  return undefined;
}

/** The fields an outside trigger hands on: a webhook's pass-through fields, an MCP tool's arguments, a message's text. */
function outsideTriggerFields(nodes: ReadonlyArray<RunPromptNode>): string[] {
  const fields = ["user_prompt", "message", "text"];
  for (const node of nodes) {
    const own = config(node);
    if (node.type === "webhook_input" && Array.isArray(own.passThroughFields)) {
      fields.push(...own.passThroughFields.filter((field): field is string => typeof field === "string" && field.trim().length > 0));
    }
    if (node.type === "mcp_server_trigger") {
      const schema = own.inputSchema && typeof own.inputSchema === "object" ? (own.inputSchema as Record<string, unknown>) : {};
      const properties = schema.properties && typeof schema.properties === "object" ? Object.keys(schema.properties) : [];
      fields.push(...properties);
    }
  }
  return fields;
}

function readsAny(template: string, fields: ReadonlyArray<string>): boolean {
  return fields.some((field) => new RegExp(`\\{\\{\\s*${field.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(template));
}

/**
 * Whether a Run with an empty prompt would leave the workflow with nothing to work on, so Run asks for the input
 * first: the workflow reads the run's prompt as its main input (an agent whose prompt is `{{user_prompt}}`, an empty
 * User Prompt or Text Input node, a Prompt Template on `{{user_prompt}}`, a Chat Trigger) and no trigger brings content
 * of its own (a Manual Trigger's test data counts). A webhook, MCP or A2A trigger brings nothing to an editor Run, so
 * there an agent on what the trigger hands on, an A2A message or an LLM node without a prompt asks too, unless the
 * trigger has test data. A workflow that also works without it runs straight away.
 */
export function runNeedsPrompt(nodes: ReadonlyArray<RunPromptNode>): boolean {
  if (!runInputFields(nodes).prompt) return false;
  if (nodes.some((node) => OWN_INPUT_TRIGGERS.has(node.type))) return false;
  if (triggerSamplePrompt(nodes) !== undefined) return false;
  const outside = nodes.filter((node) => OUTSIDE_INPUT_TRIGGERS.has(node.type));
  if (outside.some((node) => Object.keys(testDataRecord(node) ?? {}).length > 0)) return false;
  const outsideFields = outside.length > 0 ? outsideTriggerFields(nodes) : [];
  const supplied = nodes.some((node) => PROMPT_SUPPLIERS.has(node.type));
  return nodes.some((node) => {
    const own = config(node);
    switch (node.type) {
      case "agent_orchestrator":
      case "supervisor_node":
        return (
          typeof own.userPromptTemplate !== "string" ||
          own.userPromptTemplate.includes("user_prompt") ||
          readsAny(own.userPromptTemplate, outsideFields)
        );
      case "user_prompt":
      case "text_input":
        return typeof own.text !== "string" || !own.text.trim();
      case "prompt_template":
        return typeof own.template !== "string" || own.template.includes("user_prompt");
      case "chat_trigger":
        return true;
      case "a2a_trigger":
        return true;
      default:
        return (
          outside.length > 0 &&
          !supplied &&
          PROMPT_READING_LLMS.has(node.type) &&
          !(typeof own.promptTemplate === "string" && own.promptTemplate.trim())
        );
    }
  });
}

/** What a Run sends from its input: only the fields the workflow reads, and only when they have text. */
export function runInputPayload(input: RunInput, fields: { prompt: boolean; systemPrompt: boolean }): { user_prompt?: string; system_prompt?: string } {
  return {
    ...(fields.prompt && input.prompt.trim() ? { user_prompt: input.prompt } : {}),
    ...(fields.systemPrompt && input.systemPrompt.trim() ? { system_prompt: input.systemPrompt } : {})
  };
}
