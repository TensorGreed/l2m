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

type PinnableTool = { name: string; description?: string; inputSchema?: unknown; annotations?: unknown; outputSchema?: unknown };

/** `required` lists are sets: their order does not change a definition. */
/** Schema keywords whose values are data, not schemas: nothing inside them is a `required` list. */
const SCHEMA_VALUE_KEYWORDS = new Set(["default", "const", "enum", "examples", "example"]);

function sortRequired(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortRequired);
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    out[key] = SCHEMA_VALUE_KEYWORDS.has(key)
      ? entry
      : key === "required" && Array.isArray(entry) && entry.every((item) => typeof item === "string")
        ? [...(entry as string[])].sort()
        : sortRequired(entry);
  }
  return out;
}

/**
 * The exact value a definition's hash covers: the normalized entry with the description normalized and `required`
 * lists sorted. The review diff is computed over this same value, so a different hash always shows a difference.
 */
export function toolPinCanonical(tool: PinnableTool): Record<string, unknown> {
  const entry = toolPinEntry(tool);
  return {
    ...entry,
    description: normalizePinText(entry.description ?? ""),
    inputSchema: sortRequired(entry.inputSchema),
    ...(entry.outputSchema ? { outputSchema: sortRequired(entry.outputSchema) } : {})
  };
}

/** sha256 over the canonical definition. Equal hashes: same definition. */
export function toolDefinitionHash(tool: PinnableTool): string {
  return createHash("sha256").update(JSON.stringify(toolPinCanonical(tool))).digest("hex");
}

/** One field of a definition that differs: a JSON pointer, and its text before and after (null: absent). */
export interface ToolDefinitionFieldChange {
  path: string;
  before: string | null;
  after: string | null;
  /** Both sides are strings: `before`/`after` are the raw texts (else JSON). */
  text: boolean;
}

/** An object key as a path token: `~` → `~0`, `/` → `~1`, and a leading `[` → `~2` (array items are `[n]`). */
function pointerToken(key: string): string {
  return key.replace(/~/g, "~0").replace(/\//g, "~1").replace(/^\[/, "~2");
}

/** Every leaf of a JSON value by JSON pointer; empty objects and arrays are leaves too, so the map is one-to-one. */
function flattenJson(value: unknown, path: string, into: Map<string, unknown>): void {
  if (Array.isArray(value)) {
    if (value.length === 0) into.set(path, []);
    // `[n]`, never `n`: an array and an object keyed "0", "1" ... must not share paths, or their diff would be empty.
    value.forEach((entry, index) => flattenJson(entry, `${path}/[${index}]`, into));
    return;
  }
  if (value && typeof value === "object") {
    const keys = Object.keys(value as Record<string, unknown>);
    if (keys.length === 0) into.set(path, {});
    for (const key of keys) flattenJson((value as Record<string, unknown>)[key], `${path}/${pointerToken(key)}`, into);
    return;
  }
  into.set(path, value === undefined ? null : value);
}

/**
 * Every field that differs between two definitions (either may be null: a new or removed tool), over the canonical
 * value the hash covers. Different hashes always give at least one entry; equal hashes give none.
 */
export function diffToolDefinitions(before: PinnableTool | null, after: PinnableTool | null): ToolDefinitionFieldChange[] {
  const a = new Map<string, unknown>();
  const b = new Map<string, unknown>();
  if (before) flattenJson(toolPinCanonical(before), "", a);
  if (after) flattenJson(toolPinCanonical(after), "", b);
  const paths = [...new Set([...a.keys(), ...b.keys()])].sort();
  const changes: ToolDefinitionFieldChange[] = [];
  for (const path of paths) {
    const left = a.has(path) ? JSON.stringify(a.get(path)) : null;
    const right = b.has(path) ? JSON.stringify(b.get(path)) : null;
    if (left === right) continue;
    const leftRaw = a.get(path);
    const rightRaw = b.get(path);
    const text = (leftRaw === undefined || typeof leftRaw === "string") && (rightRaw === undefined || typeof rightRaw === "string");
    changes.push({
      path,
      before: left === null ? null : text ? (leftRaw as string) : left,
      after: right === null ? null : text ? (rightRaw as string) : right,
      text
    });
  }
  return changes;
}

/** Per-tool hash and entry, computed once per immutable snapshot by the caller. */
export type ToolPinPrecomputed = ReadonlyMap<string, { hash: string; entry: McpToolSnapshotEntry }>;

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

/** `unverified`: the server's tools were never recorded (no probe yet), so nothing about them is approved. */
/** `differs`: on a server using each user's own account, this user's definition is not the approved one. */
export type ToolPinHoldReason = "changed" | "new" | "unverified" | "differs";

export interface ToolPinDecision<T> {
  /** The tools to serve, with the approved definition put in place of a changed one. */
  served: Array<{ tool: T; entry: McpToolSnapshotEntry; substituted: boolean }>;
  /** Tools left out until an admin approves them (or, `unverified`, until a probe records the server). */
  held: Array<{ tool: T; reason: ToolPinHoldReason }>;
  /** A tool's live definition is not one the pins know (neither approved, pending nor kept): a probe should record it. */
  unrecorded: string[];
}

/**
 * The one rule for runs and the gateway. `live` is what the server sends now (live discovery or the newest
 * snapshot). `started` says whether pinning has recorded this server (its first probe or its accepted snapshot).
 *
 * - `off`: everything is served as it is.
 * - Not started: nothing is approved yet, so every tool is held as `unverified` until a probe records the server.
 * - The live definition is the approved one: served.
 * - It differs: `pin` serves the approved definition (calls still go to the live tool); `hold` leaves the tool out
 *   unless an admin chose to keep the approved definition for exactly this change.
 * - A tool without an approved definition (new since pinning started, renamed, or never seen by a probe): held in
 *   both modes until an admin approves it.
 * - `exact` (servers using each user's own account, where users can see different definitions): a differing tool is
 *   never given the approved definition, which may be another user's; it is held as `differs` in both modes.
 */
export function decideToolPins<T extends PinnableTool>(
  mode: McpToolPinning,
  live: readonly T[],
  pins: readonly ToolPinState[],
  options: { started?: boolean; precomputed?: ToolPinPrecomputed; exact?: boolean } = {}
): ToolPinDecision<T> {
  const decision: ToolPinDecision<T> = { served: [], held: [], unrecorded: [] };
  const lookup = (tool: T) => options.precomputed?.get(tool.name) ?? { hash: toolDefinitionHash(tool), entry: toolPinEntry(tool) };
  if (mode === "off") {
    for (const tool of live) decision.served.push({ tool, entry: lookup(tool).entry, substituted: false });
    return decision;
  }
  const started = options.started ?? pins.length > 0;
  if (!started) {
    for (const tool of live) decision.held.push({ tool, reason: "unverified" });
    decision.unrecorded.push(...live.map((tool) => tool.name));
    return decision;
  }
  const byName = new Map(pins.map((pin) => [pin.toolName, pin]));
  for (const tool of live) {
    const { hash, entry } = lookup(tool);
    const pin = byName.get(tool.name);
    if (!pin || pin.approvedHash === null || !pin.approved) {
      if (!pin || pin.pendingHash !== hash) decision.unrecorded.push(tool.name);
      decision.held.push({ tool, reason: "new" });
      continue;
    }
    if (pin.approvedHash === hash) {
      // A pending change the server took back is cleared by the next probe.
      if (pin.pendingHash !== null) decision.unrecorded.push(tool.name);
      decision.served.push({ tool, entry, substituted: false });
      continue;
    }
    if (options.exact) {
      if (pin.pendingHash !== hash) decision.unrecorded.push(tool.name);
      decision.held.push({ tool, reason: "differs" });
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
  if (reason === "unverified") {
    return `MCP server '${serverName}' has not been verified yet, so its tools are not used. Probe the server on the MCP servers page to record its tools.`;
  }
  if (reason === "differs") {
    return `MCP tool '${toolName}' on server '${serverName}' has a different definition for this user than the approved one, so it is not used. An admin can review it on the MCP servers page.`;
  }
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
