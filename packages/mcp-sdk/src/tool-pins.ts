import { createHash } from "node:crypto";
import type { McpHiddenTool, McpToolPinning, MCPServerConfig, MCPToolDefinition } from "@ai-orchestrator/shared";
import { normalizeToolSnapshot, type McpToolSnapshotEntry } from "./schema-diff";

/**
 * Tool pinning — one fingerprint per tool, and the rule that decides what a run or the gateway serves.
 *
 * The fingerprint covers the whole normalized snapshot entry: name, description, input schema, annotations (with
 * `title`) and output schema. Before hashing, the description gets a light normalization (NFC, CRLF → LF, trimmed,
 * runs of spaces and tabs collapsed), so a server that reflows whitespace does not look changed. Everything else
 * counts, hidden characters included (the review flags them). Texts inside the schemas are not normalized beyond the
 * canonical key order: they reach the model too.
 */

/** Stored with each pin: a later change to the normalization re-flags every pin once, on purpose. */
export const PIN_NORMALIZATION_VERSION = 1;

/** NFC, CRLF and lone CR → LF, trimmed, runs of spaces and tabs collapsed to one space. */
export function normalizePinText(text: string): string {
  return text.normalize("NFC").replace(/\r\n?/g, "\n").replace(/[ \t]+/g, " ").trim();
}

/** The normalized snapshot entry of one tool (what pins store and serve). */
export function toolPinEntry(tool: { name: string; description?: string; inputSchema?: unknown; annotations?: unknown; outputSchema?: unknown }): McpToolSnapshotEntry {
  return normalizeToolSnapshot([tool])[0]!;
}

/** sha256 over the normalized entry with the description text normalized. Equal hashes: same definition. */
export function toolDefinitionHash(tool: { name: string; description?: string; inputSchema?: unknown; annotations?: unknown; outputSchema?: unknown }): string {
  const entry = toolPinEntry(tool);
  return createHash("sha256")
    .update(JSON.stringify({ ...entry, description: normalizePinText(entry.description ?? "") }))
    .digest("hex");
}

/** What the decision rule needs to know about one pin. */
export interface ToolPinState {
  toolName: string;
  /** Null only for a new tool held for review (`hold`). */
  approvedHash: string | null;
  approved: McpToolSnapshotEntry | null;
  pendingHash: string | null;
  /** "Keep approved" was chosen for this hash: it is not reported again. */
  dismissedHash: string | null;
}

export type ToolPinHoldReason = "changed" | "new";

export interface ToolPinDecision<T> {
  /** The tools to serve, with the approved definition put in place of a changed one. */
  served: Array<{ tool: T; entry: McpToolSnapshotEntry; substituted: boolean }>;
  /** Tools left out until an admin approves them (`hold` only). */
  held: Array<{ tool: T; reason: ToolPinHoldReason }>;
  /** A tool's live definition is not one the pins know (neither approved, pending nor kept): a probe should record it. */
  unrecorded: string[];
}

/**
 * The one rule for runs and the gateway. `live` is what the server sends now (live discovery or the newest
 * snapshot). With no pins at all (nothing recorded yet) every tool is served as it is.
 *
 * - The live definition is the approved one: served.
 * - It differs: `pin` serves the approved definition (calls still go to the live tool); `hold` leaves the tool out.
 * - A tool without a pin, or held without an approved definition: `pin` admits it as it is; `hold` leaves it out.
 */
export function decideToolPins<T extends { name: string; description?: string; inputSchema?: unknown; annotations?: unknown; outputSchema?: unknown }>(
  mode: McpToolPinning,
  live: readonly T[],
  pins: readonly ToolPinState[]
): ToolPinDecision<T> {
  const decision: ToolPinDecision<T> = { served: [], held: [], unrecorded: [] };
  if (mode === "off" || pins.length === 0) {
    for (const tool of live) decision.served.push({ tool, entry: toolPinEntry(tool), substituted: false });
    if (mode !== "off" && live.length > 0) decision.unrecorded.push(...live.map((tool) => tool.name));
    return decision;
  }
  const byName = new Map(pins.map((pin) => [pin.toolName, pin]));
  for (const tool of live) {
    const hash = toolDefinitionHash(tool);
    const pin = byName.get(tool.name);
    if (!pin || pin.approvedHash === null || !pin.approved) {
      if (!pin || (pin.pendingHash !== hash && pin.dismissedHash !== hash)) decision.unrecorded.push(tool.name);
      if (mode === "hold") decision.held.push({ tool, reason: "new" });
      else decision.served.push({ tool, entry: toolPinEntry(tool), substituted: false });
      continue;
    }
    if (pin.approvedHash === hash) {
      // A pending change the server took back is cleared by the next probe.
      if (pin.pendingHash !== null) decision.unrecorded.push(tool.name);
      decision.served.push({ tool, entry: toolPinEntry(tool), substituted: false });
      continue;
    }
    if (pin.pendingHash !== hash && pin.dismissedHash !== hash) decision.unrecorded.push(tool.name);
    if (mode === "hold" && pin.dismissedHash !== hash) {
      decision.held.push({ tool, reason: "changed" });
      continue;
    }
    decision.served.push({ tool, entry: { ...pin.approved, name: tool.name }, substituted: true });
  }
  return decision;
}

/** The refusal text for a held tool. */
export function heldToolMessage(toolName: string, serverName: string, reason: ToolPinHoldReason): string {
  return reason === "new"
    ? `MCP tool '${toolName}' on server '${serverName}' is new and waits for an admin's review. An admin can approve it on the MCP servers page.`
    : `MCP tool '${toolName}' on server '${serverName}' changed its definition and waits for an admin's review. An admin can approve the change on the MCP servers page.`;
}

/**
 * Applies tool pinning to one server's discovered tools before the model or the rules see them: changed tools get
 * their approved definition, held tools are returned apart with the message a call to one gets.
 */
export type McpDefinitionGate = (
  server: MCPServerConfig,
  tools: MCPToolDefinition[]
) => Promise<{ tools: MCPToolDefinition[]; held: Array<{ hidden: McpHiddenTool; message: string }> }>;

/** An MCP tool definition with the served entry's description, schemas and annotations. */
export function withServedDefinition(tool: MCPToolDefinition, entry: McpToolSnapshotEntry): MCPToolDefinition {
  const { annotations: _a, outputSchema: _o, ...rest } = tool;
  return {
    ...rest,
    description: entry.description ?? "",
    inputSchema: entry.inputSchema,
    ...(entry.annotations ? { annotations: entry.annotations } : {}),
    ...(entry.outputSchema ? { outputSchema: entry.outputSchema } : {})
  };
}
