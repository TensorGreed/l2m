/**
 * Tool pinning — the approved definition of each tool of a registered MCP server, applied the same way to workflow
 * runs and to the MCP gateway.
 *
 * - The probe is the only writer of pending definitions, audit rows and notifications (`prepareProbe` /
 *   `afterProbe`). Runs and the gateway only read pins; when a run sees a definition the pins do not know, it asks for
 *   a (debounced) probe instead of writing.
 * - Pins start lazily: the first probe, run or gateway read of a server with none pins the tools of its accepted
 *   snapshot (the newest one not waiting behind an unaccepted breaking change) as `baseline`, so an upgrade changes
 *   nothing. A server's very first probe pins what it finds as `first_seen`.
 * - Inline (unregistered) servers, built-in tools, workflow tools and the content tools are not pinned: only a server
 *   found in the registry is.
 *
 * Pins are cached per instance for a few seconds; every local write drops the entry and tells the other instances.
 */
import {
  decideToolPins,
  diffToolSnapshots,
  heldToolMessage,
  PIN_NORMALIZATION_VERSION,
  toolDefinitionHash,
  toolPinEntry,
  withServedDefinition,
  type McpDefinitionGate,
  type McpToolSnapshotEntry,
  type ToolPinDecision,
  type ToolPinHoldReason
} from "@ai-orchestrator/mcp-sdk";
import {
  findSuspiciousInDefinition,
  type McpHiddenTool,
  type McpToolAnnotations,
  type McpToolPinChange,
  type McpToolPinning,
  type McpToolPinStatus,
  type McpToolPinView,
  type MCPServerConfig
} from "@ai-orchestrator/shared";
import type { McpServerRecord, McpToolSnapshotRecord } from "../db/database.js";
import type { McpToolPinProbeResult, McpToolPinProbeWrites, McpToolPinRecord } from "../db/mcp-tool-pin-rows.js";
import type { Store } from "../db/store.js";
import { acceptedSnapshotFor } from "./mcp-cassette-service.js";

/** Who a pin written by L2M itself names as its approver. */
export const PIN_BASELINE_APPROVER = "system:baseline";
export const PIN_FIRST_PROBE_APPROVER = "system:first_probe";
export const PIN_FIRST_SEEN_APPROVER = "system:first_seen";

/** The cluster message that drops cached pins of a server on every instance. */
export const TOOL_PINS_CHANGED_MESSAGE = "mcp_tool_pins_changed";

const CACHE_TTL_MS = 5_000;

export interface McpToolPinAuditEvent {
  eventType: "mcp_server.tool_definition_changed" | "mcp_server.tools_pinned";
  serverId: string;
  metadata: Record<string, unknown>;
}

export interface McpToolPinNotice {
  server: McpServerRecord;
  /** Tools that now wait for review (changed, or new and held). */
  pending: string[];
  /** New tools admitted on first sight (`pin` mode). */
  admitted: string[];
}

export interface McpToolPinServiceDeps {
  /** MCP_TOOL_PINNING: the mode of servers without their own. */
  defaultMode: McpToolPinning;
  /** Asks for a debounced probe of a registry server (a run saw a definition the pins do not know). */
  requestProbe?: (serverId: string) => void;
  audit?: (event: McpToolPinAuditEvent) => Promise<void>;
  notify?: (notice: McpToolPinNotice) => Promise<void>;
  /** Tells the other instances that a server's pins changed. */
  announce?: (serverId: string) => void;
  warn?: (message: string, fields: Record<string, unknown>) => void;
  now?: () => number;
}

interface CachedPins {
  pins: McpToolPinRecord[];
  loadedAt: number;
}

function toPinState(pin: McpToolPinRecord) {
  return { toolName: pin.toolName, approvedHash: pin.approvedHash, approved: pin.approved, pendingHash: pin.pendingHash, dismissedHash: pin.dismissedHash };
}

/** What status a pin shows in the review. */
export function pinStatus(pin: McpToolPinRecord): McpToolPinStatus {
  if (pin.approvedHash === null) return "held";
  if (pin.pendingHash !== null) return "pending";
  if (pin.flaggedAt !== null) return "new";
  return "approved";
}

/** The change kinds between two definitions of one tool (a held new tool: everything is new). */
export function pinChanges(approved: McpToolSnapshotEntry | null, next: McpToolSnapshotEntry | null): McpToolPinChange[] {
  if (!next) return [];
  if (!approved) return [{ kind: "tool_added", breaking: false, detail: `tool ${next.name} added` }];
  return diffToolSnapshots([approved], [next]).changes.map(({ tool: _tool, ...change }) => change);
}

export function toPinView(pin: McpToolPinRecord): McpToolPinView {
  return {
    toolName: pin.toolName,
    status: pinStatus(pin),
    approvedHash: pin.approvedHash,
    pendingHash: pin.pendingHash,
    approvedAt: pin.approvedAt,
    approvedBy: pin.approvedBy,
    source: pin.source,
    pendingSince: pin.pendingSince,
    pendingSnapshotId: pin.pendingSnapshotId,
    approved: pin.approved,
    pending: pin.pending,
    changes: pinChanges(pin.approved, pin.pending),
    suspicious: findSuspiciousInDefinition(pin.pending ?? pin.approved)
  };
}

export class McpToolPinService {
  private readonly cache = new Map<string, CachedPins>();

  constructor(
    private readonly store: Store,
    private readonly deps: McpToolPinServiceDeps
  ) {}

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  effectiveMode(server: Pick<McpServerRecord, "toolPinning">): McpToolPinning {
    return server.toolPinning ?? this.deps.defaultMode;
  }

  /** Drops cached pins (one server, or all); `announce` also tells the other instances. */
  invalidate(serverId?: string, options: { announce?: boolean } = {}): void {
    if (serverId) this.cache.delete(serverId);
    else this.cache.clear();
    if (serverId && options.announce) this.deps.announce?.(serverId);
  }

  /** A cluster message: another instance changed a server's pins. */
  onClusterMessage(message: { t?: unknown; serverId?: unknown }): void {
    if (message.t !== TOOL_PINS_CHANGED_MESSAGE) return;
    this.invalidate(typeof message.serverId === "string" ? message.serverId : undefined);
  }

  /** The server's pins, baselined first when it has none (and pinning is on). Cached briefly. */
  async pinsFor(server: McpServerRecord): Promise<McpToolPinRecord[]> {
    const cached = this.cache.get(server.id);
    if (cached && this.now() - cached.loadedAt < CACHE_TTL_MS) return cached.pins;
    let pins = await this.store.listMcpToolPins(server.id);
    if (pins.length === 0 && this.effectiveMode(server) !== "off" && (await this.ensureBaseline(server)) > 0) {
      pins = await this.store.listMcpToolPins(server.id);
    }
    this.cache.set(server.id, { pins, loadedAt: this.now() });
    return pins;
  }

  /**
   * Pins the tools of the server's accepted snapshot when it has no pins yet. Idempotent (two instances racing insert
   * each tool once); returns how many were pinned.
   */
  async ensureBaseline(server: McpServerRecord): Promise<number> {
    if ((await this.store.listMcpToolPins(server.id)).length > 0) return 0;
    const snapshot = await acceptedSnapshotFor(this.store, server);
    if (!snapshot || snapshot.tools.length === 0) return 0;
    const inserted = await this.store.ensureMcpToolPins(
      server.id,
      snapshot.tools.map((tool) => ({ toolName: tool.name, hash: toolDefinitionHash(tool), entry: toolPinEntry(tool) })),
      { source: "baseline", approvedBy: PIN_BASELINE_APPROVER, normalization: PIN_NORMALIZATION_VERSION, now: new Date(this.now()).toISOString() }
    );
    if (inserted > 0) {
      this.invalidate(server.id, { announce: true });
      await this.audit({
        eventType: "mcp_server.tools_pinned",
        serverId: server.id,
        metadata: { source: "baseline", snapshotId: snapshot.id, tools: inserted }
      });
    }
    return inserted;
  }

  private async audit(event: McpToolPinAuditEvent): Promise<void> {
    try {
      await this.deps.audit?.(event);
    } catch (error) {
      this.deps.warn?.("Could not audit a tool pinning event", { serverId: event.serverId, error: error instanceof Error ? error.message : String(error) });
    }
  }

  /** Decides what a run or the gateway serves for these tools of a registered server. */
  async decide<T extends { name: string; description?: string; inputSchema?: unknown; annotations?: unknown; outputSchema?: unknown }>(
    server: McpServerRecord,
    live: readonly T[]
  ): Promise<ToolPinDecision<T> & { mode: McpToolPinning }> {
    const mode = this.effectiveMode(server);
    if (mode === "off") return { ...decideToolPins("off", live, []), mode };
    const pins = await this.pinsFor(server);
    return { ...decideToolPins(mode, live, pins.map(toPinState)), mode };
  }

  /**
   * The definition gate for workflow runs. Registered servers only; `requestProbe` false (replays) never asks for a
   * probe.
   */
  gate(options: { requestProbe?: boolean } = {}): McpDefinitionGate {
    return async (serverConfig: MCPServerConfig, tools) => {
      const registryServerId = serverConfig.registryServerId;
      if (!registryServerId) return { tools, held: [] };
      const server = await this.store.getMcpServer(registryServerId);
      if (!server) return { tools, held: [] };
      const decision = await this.decide(server, tools);
      // A server with probing turned off is never probed on a run's behalf; "Probe now" records its changes.
      if (decision.unrecorded.length > 0 && options.requestProbe !== false && server.probeEnabled) this.deps.requestProbe?.(server.id);
      return {
        tools: decision.served.map((entry) => (entry.substituted ? withServedDefinition(entry.tool, entry.entry) : entry.tool)),
        held: decision.held.map((entry) => ({
          hidden: heldHidden(entry.tool.name, serverConfig.serverId, server.id),
          message: heldToolMessage(entry.tool.name, server.name, entry.reason)
        }))
      };
    };
  }

  /**
   * A direct MCP Tool node calling one tool (no discovery): the pinned annotations, or the refusal when the tool is
   * held. Undefined when pinning does not apply (inline server, off, nothing pinned yet).
   */
  async directTool(serverConfig: MCPServerConfig, toolName: string): Promise<{ annotations?: McpToolAnnotations } | { held: string; hidden: McpHiddenTool } | undefined> {
    const registryServerId = serverConfig.registryServerId;
    if (!registryServerId) return undefined;
    const server = await this.store.getMcpServer(registryServerId);
    if (!server) return undefined;
    const mode = this.effectiveMode(server);
    if (mode === "off") return undefined;
    const pins = await this.pinsFor(server);
    if (pins.length === 0) return undefined;
    const pin = pins.find((entry) => entry.toolName === toolName);
    const heldReason: ToolPinHoldReason | null =
      mode !== "hold"
        ? null
        : !pin || pin.approvedHash === null
          ? "new"
          : pin.pendingHash !== null
            ? "changed"
            : null;
    if (heldReason) return { held: heldToolMessage(toolName, server.name, heldReason), hidden: heldHidden(toolName, serverConfig.serverId, server.id) };
    if (!pin?.approved) return undefined;
    return pin.approved.annotations ? { annotations: pin.approved.annotations } : {};
  }

  /** The gateway's served tools of a server member, from its newest snapshot. */
  async catalogTools(
    server: McpServerRecord,
    snapshot: McpToolSnapshotRecord
  ): Promise<{ tools: McpToolSnapshotEntry[]; held: Array<{ name: string; message: string }>; substituted: number }> {
    const decision = await this.decide(server, snapshot.tools);
    return {
      tools: decision.served.map((entry) => entry.entry),
      held: decision.held.map((entry) => ({ name: entry.tool.name, message: heldToolMessage(entry.tool.name, server.name, entry.reason) })),
      substituted: decision.served.filter((entry) => entry.substituted).length
    };
  }

  /**
   * The probe's pin changes for the tools it saw, or undefined when pinning is off. Baselines first, so the accepted
   * snapshot from before this probe is what the new definitions are compared with.
   */
  async prepareProbe(server: McpServerRecord, entries: readonly McpToolSnapshotEntry[], snapshotId: string | null): Promise<McpToolPinProbeWrites | undefined> {
    const mode = this.effectiveMode(server);
    if (mode === "off") return undefined;
    await this.ensureBaseline(server);
    const pins = new Map((await this.store.listMcpToolPins(server.id)).map((pin) => [pin.toolName, pin]));
    const hadPins = pins.size > 0;
    const writes: McpToolPinProbeWrites = {
      added: [],
      drifted: [],
      reverted: [],
      snapshotId,
      normalization: PIN_NORMALIZATION_VERSION,
      now: new Date(this.now()).toISOString()
    };
    for (const entry of entries) {
      const write = { toolName: entry.name, hash: toolDefinitionHash(entry), entry: toolPinEntry(entry) };
      const pin = pins.get(entry.name);
      if (!pin) {
        // A server's first probe pins what it finds; later, a new tool is held (`hold`) or admitted and flagged (`pin`).
        writes.added.push({
          ...write,
          held: hadPins && mode === "hold",
          flagged: hadPins && mode === "pin",
          source: "first_seen",
          approvedBy: hadPins ? PIN_FIRST_SEEN_APPROVER : PIN_FIRST_PROBE_APPROVER
        });
      } else if (pin.approvedHash === write.hash) {
        if (pin.pendingHash !== null) writes.reverted.push(write);
      } else if (pin.pendingHash !== write.hash && pin.dismissedHash !== write.hash) {
        writes.drifted.push(write);
      }
    }
    return writes;
  }

  /** After the probe's transaction: drop caches, then audit and notify what became pending or was admitted. */
  async afterProbe(server: McpServerRecord, writes: McpToolPinProbeWrites, result: McpToolPinProbeResult): Promise<void> {
    const firstProbe = writes.added.length > 0 && writes.added.every((entry) => entry.approvedBy === PIN_FIRST_PROBE_APPROVER);
    if (result.pending.length === 0 && result.added.length === 0 && writes.reverted.length === 0) return;
    this.invalidate(server.id, { announce: true });
    if (firstProbe) {
      await this.audit({ eventType: "mcp_server.tools_pinned", serverId: server.id, metadata: { source: "first_seen", snapshotId: writes.snapshotId, tools: result.added.length } });
      return;
    }
    if (result.pending.length === 0 && result.added.length === 0) return;
    const pins = new Map((await this.store.listMcpToolPins(server.id)).map((pin) => [pin.toolName, pin]));
    const describe = (name: string) => {
      const pin = pins.get(name);
      const next = pin?.pending ?? pin?.approved ?? null;
      const changes = pin?.pending ? pinChanges(pin.approved, pin.pending) : [{ kind: "tool_added", breaking: false, detail: "" }];
      // Names, change kinds, hashes and counts only: never the description text.
      return {
        name,
        changes: [...new Set(changes.map((change) => change.kind))],
        breaking: changes.some((change) => change.breaking),
        suspiciousCharacters: findSuspiciousInDefinition(next).length,
        approvedHash: pin?.approvedHash ?? null,
        newHash: pin?.pendingHash ?? pin?.approvedHash ?? null
      };
    };
    await this.audit({
      eventType: "mcp_server.tool_definition_changed",
      serverId: server.id,
      metadata: {
        mode: this.effectiveMode(server),
        snapshotId: writes.snapshotId,
        pending: result.pending.map(describe),
        admitted: result.added.map(describe)
      }
    });
    try {
      await this.deps.notify?.({ server, pending: result.pending, admitted: result.added });
    } catch (error) {
      this.deps.warn?.("Could not send the tool definition notification", { serverId: server.id, error: error instanceof Error ? error.message : String(error) });
    }
  }

  /** The review: every pin of the server with diffs and hidden-character marks. Baselines first. */
  async review(server: McpServerRecord): Promise<{ mode: McpToolPinning; pins: McpToolPinView[] }> {
    const mode = this.effectiveMode(server);
    if (mode !== "off") await this.ensureBaseline(server);
    const pins = await this.store.listMcpToolPins(server.id);
    return { mode, pins: pins.map(toPinView) };
  }
}

function heldHidden(toolName: string, adapterId: string, registryServerId: string): McpHiddenTool {
  return { tool: toolName, server: adapterId, registryServerId, reason: "definition_pending" };
}
