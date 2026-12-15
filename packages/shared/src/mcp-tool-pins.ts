/**
 * Tool pinning — the approved definition of each tool of a registered MCP server.
 *
 * Every tool of a registered server has a pin: the definition (description, input and output schema, annotations)
 * an admin approved, or that was in place when pinning started. When the server later sends a different definition,
 * the pin keeps the approved one and records the new one as pending until an admin approves it or keeps the
 * approved one.
 *
 * Modes, per server (`mcp_servers.tool_pinning`, unset = MCP_TOOL_PINNING, default `pin`):
 * - `off`  — live definitions are used, as before pinning existed.
 * - `pin`  — changed tools keep working with their approved definition; new tools are admitted and flagged.
 * - `hold` — changed and new tools are left out until an admin approves them.
 */

import type { McpToolAnnotations } from "./types";

export const MCP_TOOL_PINNING_MODES = ["off", "pin", "hold"] as const;
export type McpToolPinning = (typeof MCP_TOOL_PINNING_MODES)[number];

export function isMcpToolPinning(value: unknown): value is McpToolPinning {
  return typeof value === "string" && (MCP_TOOL_PINNING_MODES as readonly string[]).includes(value);
}

/** Where a pin's approved definition came from. */
export type McpToolPinSource = "baseline" | "first_seen" | "review";

/**
 * - `approved` — the server sends the approved definition.
 * - `pending`  — the server sends a different definition; the approved one is served (`pin`) or the tool is held (`hold`).
 * - `held`     — a new tool without an approved definition, left out until approved (`hold`).
 * - `new`      — a new tool admitted on first sight (`pin`) that nobody has reviewed yet.
 */
export type McpToolPinStatus = "approved" | "pending" | "held" | "new";

/** One character that can hide text from a reader: zero-width, bidirectional controls, tag characters. */
export interface McpSuspiciousCharacter {
  /** `U+200B` style. */
  codePoint: string;
  /** Short name of the character class. */
  name: string;
  /** Index in the text, counted in UTF-16 code units. */
  index: number;
}

/** What the review shows for a tool whose definition changed (the change kinds come from the schema diff). */
export interface McpToolPinChange {
  kind: string;
  path?: string;
  schema?: "output";
  breaking: boolean;
  detail: string;
}

/** The definition part of a tool, as approved or as last seen. */
export interface McpToolPinDefinition {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  annotations?: McpToolAnnotations;
  outputSchema?: Record<string, unknown>;
}

/** One field of a tool definition that differs: a JSON pointer and its text before and after (null: absent). */
export interface McpToolPinFieldChange {
  path: string;
  before: string | null;
  after: string | null;
  /** Both sides are strings: before and after are the raw texts; otherwise JSON. */
  text: boolean;
}

export interface McpToolPinView {
  toolName: string;
  status: McpToolPinStatus;
  approvedHash: string | null;
  pendingHash: string | null;
  approvedAt: string | null;
  approvedBy: string | null;
  source: McpToolPinSource;
  pendingSince: string | null;
  /** The snapshot the pending definition was first seen in. */
  pendingSnapshotId: string | null;
  approved: McpToolPinDefinition | null;
  pending: McpToolPinDefinition | null;
  /** What differs between the approved and the pending definition (schema change kinds, as in the snapshot diff). */
  changes: McpToolPinChange[];
  /**
   * Every field that differs, over exactly what the hash covers: a different hash always lists at least one. For a
   * held new tool, every field of its definition.
   */
  fieldChanges: McpToolPinFieldChange[];
  /** Hidden characters in the pending (else approved) definition's text. */
  suspicious: McpSuspiciousCharacter[];
}

const SUSPICIOUS_RANGES: ReadonlyArray<{ from: number; to: number; name: string }> = [
  { from: 0x00ad, to: 0x00ad, name: "soft hyphen" },
  { from: 0x034f, to: 0x034f, name: "combining grapheme joiner" },
  { from: 0x061c, to: 0x061c, name: "arabic letter mark" },
  { from: 0x115f, to: 0x1160, name: "hangul filler" },
  { from: 0x17b4, to: 0x17b5, name: "khmer inherent vowel" },
  { from: 0x180b, to: 0x180d, name: "mongolian variation selector" },
  { from: 0x180e, to: 0x180e, name: "mongolian vowel separator" },
  { from: 0x200b, to: 0x200d, name: "zero-width character" },
  { from: 0x200e, to: 0x200f, name: "direction mark" },
  { from: 0x2028, to: 0x2029, name: "line or paragraph separator" },
  { from: 0x202a, to: 0x202e, name: "bidirectional control" },
  { from: 0x2060, to: 0x2064, name: "invisible operator" },
  { from: 0x2066, to: 0x2069, name: "bidirectional isolate" },
  { from: 0x206a, to: 0x206f, name: "deprecated format character" },
  { from: 0x3164, to: 0x3164, name: "hangul filler" },
  { from: 0xfe00, to: 0xfe0f, name: "variation selector" },
  { from: 0xfeff, to: 0xfeff, name: "zero-width no-break space" },
  { from: 0xffa0, to: 0xffa0, name: "halfwidth hangul filler" },
  { from: 0xfff9, to: 0xfffb, name: "interlinear annotation" },
  { from: 0xfffc, to: 0xfffc, name: "object replacement character" },
  { from: 0x1bca0, to: 0x1bca3, name: "shorthand format control" },
  { from: 0x1d173, to: 0x1d17a, name: "musical format character" },
  { from: 0xe0000, to: 0xe007f, name: "tag character" },
  { from: 0xe0100, to: 0xe01ef, name: "variation selector" }
];

function suspiciousName(codePoint: number): string | undefined {
  for (const range of SUSPICIOUS_RANGES) {
    if (codePoint >= range.from && codePoint <= range.to) return range.name;
  }
  return undefined;
}

export function formatCodePoint(codePoint: number): string {
  return `U+${codePoint.toString(16).toUpperCase().padStart(4, "0")}`;
}

/** Characters a reader cannot see that can hide or reorder text. Returns them in order, at most `limit`. */
export function findSuspiciousCharacters(text: string, limit = 50): McpSuspiciousCharacter[] {
  const found: McpSuspiciousCharacter[] = [];
  let index = 0;
  for (const char of text) {
    const codePoint = char.codePointAt(0)!;
    const name = suspiciousName(codePoint);
    if (name) {
      found.push({ codePoint: formatCodePoint(codePoint), name, index });
      if (found.length >= limit) break;
    }
    index += char.length;
  }
  return found;
}

/** Every string inside a value (object keys included), for scanning a schema's text. */
export function collectStrings(value: unknown, into: string[] = []): string[] {
  if (typeof value === "string") into.push(value);
  else if (Array.isArray(value)) for (const entry of value) collectStrings(entry, into);
  else if (value && typeof value === "object") {
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      into.push(key);
      collectStrings(entry, into);
    }
  }
  return into;
}

/** Hidden characters anywhere in a tool definition's text: description, schema texts, annotation title. */
export function findSuspiciousInDefinition(definition: McpToolPinDefinition | null | undefined, limit = 50): McpSuspiciousCharacter[] {
  if (!definition) return [];
  const texts = collectStrings([definition.name, definition.description ?? "", definition.inputSchema, definition.annotations ?? {}, definition.outputSchema ?? {}]);
  const found: McpSuspiciousCharacter[] = [];
  let offset = 0;
  for (const text of texts) {
    for (const hit of findSuspiciousCharacters(text, limit - found.length)) found.push({ ...hit, index: offset + hit.index });
    if (found.length >= limit) break;
    offset += text.length + 1;
  }
  return found;
}
