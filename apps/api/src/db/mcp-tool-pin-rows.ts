/**
 * v83 — tool pinning: the mcp_tool_pins row shape, its mapping and the write shapes, shared by the SQLite and Postgres
 * stores.
 */
import type { McpToolPinSource } from "@ai-orchestrator/shared";
import type { McpToolSnapshotEntry } from "@ai-orchestrator/mcp-sdk";

export interface McpToolPinRecord {
  serverId: string;
  toolName: string;
  /** Null only for a new tool held for review. */
  approvedHash: string | null;
  approved: McpToolSnapshotEntry | null;
  pendingHash: string | null;
  pending: McpToolSnapshotEntry | null;
  pendingSnapshotId: string | null;
  pendingSince: string | null;
  dismissedHash: string | null;
  /** A new tool admitted on first sight (`pin` mode) that nobody has reviewed yet. */
  flaggedAt: string | null;
  source: McpToolPinSource;
  normalization: number;
  approvedBy: string | null;
  approvedAt: string | null;
  updatedAt: string;
}

/** One tool's definition as a probe or a baseline saw it. */
export interface McpToolPinEntryWrite {
  toolName: string;
  hash: string;
  entry: McpToolSnapshotEntry;
}

/**
 * What one probe changes in the pins (written in the probe's transaction). Every statement is conditional on the
 * state it expects, so a concurrent approval or a second probe never loses a write.
 */
export interface McpToolPinProbeWrites {
  /** Tools without a pin: inserted approved (admitted), or held with the definition pending (`hold`). */
  added: Array<McpToolPinEntryWrite & { held: boolean; flagged: boolean; source: McpToolPinSource; approvedBy: string | null }>;
  /** Tools whose definition differs from the approved, pending and kept ones: the definition becomes pending. */
  drifted: McpToolPinEntryWrite[];
  /** Tools the server took back to their approved definition: the pending change is dropped. */
  reverted: McpToolPinEntryWrite[];
  /** The snapshot the definitions were seen in. */
  snapshotId: string | null;
  normalization: number;
  now: string;
  /** This probe recorded the server for the first time (its tools were approved as listed). */
  firstProbe?: boolean;
}

export interface McpToolPinProbeResult {
  /** Tools whose definition became pending with this probe (changed, or new and held). */
  pending: string[];
  /** Tools admitted on first sight with this probe. */
  added: string[];
}

export interface McpToolPinDecisionInput {
  toolName: string;
  /** The pending hash the reviewer saw (approve and keep act only while it is still the pending one). */
  hash: string;
}

export interface McpToolPinDecisionResult {
  /** Tools the decision changed. */
  changed: string[];
  /** Tools whose pending hash is no longer the one given (nothing was written when any is stale, unless skipped). */
  stale: string[];
}

export interface McpToolPinRow {
  server_id: string;
  tool_name: string;
  approved_hash: string | null;
  approved_json: string | null;
  pending_hash: string | null;
  pending_json: string | null;
  pending_snapshot_id: string | null;
  pending_since: string | Date | null;
  dismissed_hash: string | null;
  flagged_at: string | Date | null;
  source: string;
  normalization: number | string;
  approved_by: string | null;
  approved_at: string | Date | null;
  updated_at: string | Date;
}

function isoOrNull(value: string | Date | null | undefined): string | null {
  if (value === null || value === undefined || value === "") return null;
  return value instanceof Date ? value.toISOString() : String(value);
}

function parseEntry(raw: string | null): McpToolSnapshotEntry | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) && typeof (parsed as { name?: unknown }).name === "string"
      ? (parsed as McpToolSnapshotEntry)
      : null;
  } catch {
    return null;
  }
}

const SOURCES = new Set<McpToolPinSource>(["baseline", "first_seen", "review"]);

export function mapMcpToolPinRow(row: McpToolPinRow): McpToolPinRecord {
  return {
    serverId: String(row.server_id),
    toolName: String(row.tool_name),
    approvedHash: row.approved_hash ? String(row.approved_hash) : null,
    approved: parseEntry(row.approved_json),
    pendingHash: row.pending_hash ? String(row.pending_hash) : null,
    pending: parseEntry(row.pending_json),
    pendingSnapshotId: row.pending_snapshot_id ? String(row.pending_snapshot_id) : null,
    pendingSince: isoOrNull(row.pending_since),
    dismissedHash: row.dismissed_hash ? String(row.dismissed_hash) : null,
    flaggedAt: isoOrNull(row.flagged_at),
    source: SOURCES.has(row.source as McpToolPinSource) ? (row.source as McpToolPinSource) : "baseline",
    normalization: Number(row.normalization) || 1,
    approvedBy: row.approved_by ? String(row.approved_by) : null,
    approvedAt: isoOrNull(row.approved_at),
    updatedAt: isoOrNull(row.updated_at) ?? ""
  };
}

export const MCP_TOOL_PIN_COLUMNS =
  "server_id, tool_name, approved_hash, approved_json, pending_hash, pending_json, pending_snapshot_id, pending_since, dismissed_hash, flagged_at, source, normalization, approved_by, approved_at, updated_at";
