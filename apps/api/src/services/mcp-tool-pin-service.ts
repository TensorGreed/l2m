/**
 * Tool pinning — the approved definition of each tool of a registered MCP server, applied the same way to workflow
 * runs and to the MCP gateway.
 *
 * - The probe is the only writer of pending definitions, audit rows and notifications (`prepareProbe` /
 *   `afterProbe`). Runs and the gateway only read pins; when a run sees a definition the pins do not know, it asks for
 *   a probe (at most once per server every few minutes) instead of writing.
 * - Pinning starts once per server (`tool_pins_started_at`): from its accepted snapshot (the newest one not waiting
 *   behind an unaccepted breaking change) as `baseline`, so an upgrade changes nothing; or, for a server never probed,
 *   at its first probe, which approves the tools it lists. An empty list is recorded too: tools that appear later wait
 *   for review. After that, a tool without an approved definition (new, renamed, or never seen by a probe) is not
 *   served in `pin` or `hold` until an admin approves it.
 * - A server pinning has not recorded yet serves nothing ("not verified"): a run asks for its first probe and waits
 *   for it.
 * - Inline (unregistered) servers, built-in tools, workflow tools and the content tools are not pinned: only a server
 *   found in the registry is.
 *
 * Pins are cached per instance for a few seconds; every local write drops the entry and tells the other instances.
 */
import { createHash } from "node:crypto";
import {
  canonicalJson,
  decideToolPins,
  diffToolDefinitions,
  duplicateToolNames,
  precomputeToolPins,
  diffToolSnapshots,
  heldToolMessage,
  PIN_NORMALIZATION_VERSION,
  toolDefinitionHash,
  toolPinEntry,
  withServedDefinition,
  type McpDefinitionGate,
  type McpToolSnapshotEntry,
  type ToolPinDecision,
  type ToolPinHoldReason,
  type ToolPinPrecomputed
} from "@ai-orchestrator/mcp-sdk";
import {
  findSuspiciousInDefinition,
  type McpHiddenTool,
  type McpToolAnnotations,
  type McpToolPinChange,
  type McpToolPinning,
  type McpToolPinStatus,
  type McpToolPinView,
  type MCPServerConfig,
  type MCPToolDefinition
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
/** A run asks for a probe of the same server at most this often (per instance) when it sees an unrecorded definition. */
export const RUN_PROBE_BACKOFF_MS = 5 * 60_000;
/** How long after a failed verification probe runs wait before trying again (per instance). */
const VERIFY_RETRY_MS = 60_000;
/** Snapshots whose per-tool hashes are kept (snapshots never change). */
const SNAPSHOT_HASH_CACHE = 256;

export interface McpToolPinAuditEvent {
  eventType: "mcp_server.tool_definition_changed" | "mcp_server.tools_pinned";
  serverId: string;
  metadata: Record<string, unknown>;
}

export interface McpToolPinNotice {
  server: McpServerRecord;
  /** Tools whose definition changed and now waits for review. */
  changed: string[];
  /** New tools (no approved definition) that wait for review and are not used until approved. */
  added: string[];
}

export interface McpToolPinServiceDeps {
  /** MCP_TOOL_PINNING: the mode of servers without their own. */
  defaultMode: McpToolPinning;
  /** Asks for a debounced probe of a registry server (a run saw a definition the pins do not know). */
  requestProbe?: (serverId: string) => void;
  /** Probes a server now and waits (a run needs a server pinning has not recorded yet). */
  /** `pinsOnly`: record pins only (one user's view of a per-user server must not become the shared snapshot). */
  probeNow?: (serverId: string, requestedBy?: string | null, options?: { pinsOnly?: boolean }) => Promise<void>;
  audit?: (event: McpToolPinAuditEvent) => Promise<void>;
  notify?: (notice: McpToolPinNotice) => Promise<void>;
  /** Tells the other instances that a server's pins changed. */
  announce?: (serverId: string) => void;
  warn?: (message: string, fields: Record<string, unknown>) => void;
  now?: () => number;
}

interface CachedPins {
  pins: McpToolPinRecord[];
  started: boolean;
  loadedAt: number;
}

interface CachedCatalog {
  snapshotId: string;
  loadedAt: number;
  mode: McpToolPinning;
  result: { tools: McpToolSnapshotEntry[]; held: Array<{ name: string; message: string }>; substituted: number };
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
  const fieldChanges = pin.pending ? diffToolDefinitions(pin.approved, pin.pending) : [];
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
    fieldChanges,
    suspicious: findSuspiciousInDefinition(pin.pending ?? pin.approved)
  };
}

export class McpToolPinService {
  private readonly cache = new Map<string, CachedPins>();
  private readonly snapshotHashes = new Map<string, ToolPinPrecomputed>();
  private readonly snapshots = new Map<string, McpToolSnapshotRecord>();
  /** Per server: the last live tool list a run saw (one sha256 of its JSON) and its per-tool hashes. */
  private readonly liveHashes = new Map<string, { key: string; hashes: ToolPinPrecomputed }>();
  private readonly catalogCache = new Map<string, CachedCatalog>();
  private readonly lastRunProbe = new Map<string, number>();
  private readonly lastVerifyFailure = new Map<string, number>();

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
    if (serverId) {
      this.cache.delete(serverId);
      this.catalogCache.delete(serverId);
    } else {
      this.cache.clear();
      this.catalogCache.clear();
    }
    if (serverId && options.announce) this.deps.announce?.(serverId);
  }

  /** A cluster message: another instance changed a server's pins. */
  onClusterMessage(message: { t?: unknown; serverId?: unknown }): void {
    if (message.t !== TOOL_PINS_CHANGED_MESSAGE) return;
    this.invalidate(typeof message.serverId === "string" ? message.serverId : undefined);
  }

  /** The server's pins and whether pinning has recorded it, baselined first when it can be. Cached briefly. */
  async pinsFor(server: McpServerRecord): Promise<CachedPins> {
    const cached = this.cache.get(server.id);
    if (cached && this.now() - cached.loadedAt < CACHE_TTL_MS) return cached;
    const started = this.effectiveMode(server) === "off" ? Boolean(server.toolPinsStartedAt) : await this.ensureBaseline(server);
    const entry: CachedPins = { pins: await this.store.listMcpToolPins(server.id), started, loadedAt: this.now() };
    this.cache.set(server.id, entry);
    return entry;
  }

  /**
   * Starts pinning a server from its accepted snapshot, once. Returns whether the server is recorded (now or before).
   * A server without any snapshot stays unrecorded until its first probe. An empty accepted snapshot is recorded with
   * no pins, so tools that appear later wait for review.
   */
  async ensureBaseline(server: McpServerRecord): Promise<boolean> {
    if (server.toolPinsStartedAt) return true;
    const fresh = await this.store.getMcpServer(server.id);
    if (!fresh) return false;
    if (fresh.toolPinsStartedAt) return true;
    const snapshot = await acceptedSnapshotFor(this.store, fresh);
    if (!snapshot) return false;
    const now = new Date(this.now()).toISOString();
    if (!(await this.store.startMcpToolPins(server.id, now))) return true;
    const inserted =
      snapshot.tools.length === 0
        ? 0
        : await this.store.ensureMcpToolPins(
            server.id,
            snapshot.tools.map((tool) => ({ toolName: tool.name, hash: toolDefinitionHash(tool), entry: toolPinEntry(tool) })),
            { source: "baseline", approvedBy: PIN_BASELINE_APPROVER, normalization: PIN_NORMALIZATION_VERSION, now }
          );
    this.invalidate(server.id, { announce: true });
    await this.audit({
      eventType: "mcp_server.tools_pinned",
      serverId: server.id,
      metadata: { source: "baseline", snapshotId: snapshot.id, tools: inserted }
    });
    return true;
  }

  private async audit(event: McpToolPinAuditEvent): Promise<void> {
    try {
      await this.deps.audit?.(event);
    } catch (error) {
      this.deps.warn?.("Could not audit a tool pinning event", { serverId: event.serverId, error: error instanceof Error ? error.message : String(error) });
    }
  }

  /** A snapshot by id, cached with its hashes (snapshots are immutable). */
  private async snapshotFor(snapshotId: string): Promise<McpToolSnapshotRecord | null> {
    const known = this.snapshots.get(snapshotId);
    if (known) return known;
    const snapshot = await this.store.getMcpToolSnapshot(snapshotId);
    if (snapshot) {
      if (this.snapshots.size >= SNAPSHOT_HASH_CACHE) this.snapshots.delete(this.snapshots.keys().next().value!);
      this.snapshots.set(snapshotId, snapshot);
    }
    return snapshot;
  }

  /** Per-tool hashes of a snapshot, computed once (snapshots are immutable). */
  private hashesFor(snapshot: McpToolSnapshotRecord): ToolPinPrecomputed {
    const known = this.snapshotHashes.get(snapshot.id);
    if (known) return known;
    const computed = precomputeToolPins(snapshot.tools);
    if (this.snapshotHashes.size >= SNAPSHOT_HASH_CACHE) this.snapshotHashes.delete(this.snapshotHashes.keys().next().value!);
    this.snapshotHashes.set(snapshot.id, computed);
    return computed;
  }

  /**
   * Per-tool hashes of a live tool list. A server usually sends the same list run after run: one hash of the raw
   * list finds the per-tool hashes computed for it last time.
   */
  private liveHashesFor(serverId: string, tools: readonly MCPToolDefinition[]): ToolPinPrecomputed {
    const key = createHash("sha256").update(JSON.stringify(tools)).digest("hex");
    const known = this.liveHashes.get(serverId);
    if (known?.key === key) return known.hashes;
    const hashes = precomputeToolPins(tools);
    if (this.liveHashes.size >= SNAPSHOT_HASH_CACHE && !this.liveHashes.has(serverId)) this.liveHashes.delete(this.liveHashes.keys().next().value!);
    this.liveHashes.set(serverId, { key, hashes });
    return hashes;
  }

  /** Decides what a run or the gateway serves for these tools of a registered server. */
  async decide<T extends { name: string; description?: string; inputSchema?: unknown; annotations?: unknown; outputSchema?: unknown }>(
    server: McpServerRecord,
    live: readonly T[],
    options: { precomputed?: ToolPinPrecomputed } = {}
  ): Promise<ToolPinDecision<T> & { mode: McpToolPinning }> {
    const mode = this.effectiveMode(server);
    if (mode === "off") return { ...decideToolPins("off", live, [], options), mode };
    const { pins, started } = await this.pinsFor(server);
    // Each user's own account: users can see different definitions, so the approved one (maybe another user's) is
    // never put in place of what this user's server sends.
    const exact = server.credentialMode === "delegated";
    return { ...decideToolPins(mode, live, pins.map(toPinState), { ...options, started, exact }), mode };
  }

  /** The decision for a snapshot's tools (the gateway, the catalog, the playground): hashes and result cached. */
  async decideSnapshot(server: McpServerRecord, snapshot: McpToolSnapshotRecord): Promise<ToolPinDecision<McpToolSnapshotEntry> & { mode: McpToolPinning }> {
    return await this.decide(server, snapshot.tools, { precomputed: this.hashesFor(snapshot) });
  }

  /**
   * A run needs a server pinning has not recorded: probe it now (shared with concurrent callers) and wait, unless a
   * verification probe failed in the last minute. Returns whether the server is recorded afterwards.
   */
  private async verify(server: McpServerRecord, requestedBy?: string | null): Promise<McpServerRecord | null> {
    if (!this.deps.probeNow) return null;
    const failedAt = this.lastVerifyFailure.get(server.id);
    if (failedAt !== undefined && this.now() - failedAt < VERIFY_RETRY_MS) return null;
    try {
      await this.deps.probeNow(server.id, requestedBy ?? null, { pinsOnly: server.credentialMode === "delegated" });
    } catch (error) {
      this.deps.warn?.("Could not probe an MCP server to verify its tools", { serverId: server.id, error: error instanceof Error ? error.message : String(error) });
    }
    this.invalidate(server.id);
    const fresh = await this.store.getMcpServer(server.id);
    if (!fresh?.toolPinsStartedAt) {
      this.lastVerifyFailure.set(server.id, this.now());
      return null;
    }
    this.lastVerifyFailure.delete(server.id);
    return fresh;
  }

  /**
   * Asks for a probe when a run saw a definition the pins do not know, at most once per server (per user, on a server
   * using each user's own account) per back-off. On such a server the probe uses the run's user's connection, so what
   * that user sees is recorded for an admin to review.
   */
  private requestRunProbe(server: McpServerRecord, userId?: string | null): void {
    if (!server.probeEnabled) return;
    const delegated = server.credentialMode === "delegated" && userId;
    const key = delegated ? `${server.id}\u0000${userId}` : server.id;
    const last = this.lastRunProbe.get(key);
    if (last !== undefined && this.now() - last < RUN_PROBE_BACKOFF_MS) return;
    this.lastRunProbe.set(key, this.now());
    if (delegated && this.deps.probeNow) {
      void this.deps.probeNow(server.id, userId, { pinsOnly: true }).catch((error: unknown) => {
        this.deps.warn?.("Could not probe an MCP server for a user's tool definitions", { serverId: server.id, error: error instanceof Error ? error.message : String(error) });
      });
      return;
    }
    this.deps.requestProbe?.(server.id);
  }

  /**
   * The definition gate for workflow runs. Registered servers only; `requestProbe` false (replays) never asks for a
   * probe. `userId` is who the run acts for: a server using each user's own account is verified with theirs.
   */
  gate(options: { requestProbe?: boolean; userId?: string | null } = {}): McpDefinitionGate {
    return async (serverConfig: MCPServerConfig, tools) => {
      const registryServerId = serverConfig.registryServerId;
      if (!registryServerId) return { tools, held: [] };
      let server = await this.store.getMcpServer(registryServerId);
      if (!server) return { tools, held: [] };
      const precomputed = this.liveHashesFor(server.id, tools);
      let decision = await this.decide(server, tools, { precomputed });
      if (options.requestProbe !== false && decision.held.some((entry) => entry.reason === "unverified")) {
        const verified = await this.verify(server, options.userId);
        if (verified) {
          server = verified;
          decision = await this.decide(server, tools, { precomputed });
        }
      }
      if (decision.unrecorded.length > 0 && options.requestProbe !== false && server.toolPinsStartedAt) this.requestRunProbe(server, options.userId);
      return {
        tools: decision.served.map((entry) => (entry.substituted ? withServedDefinition(entry.tool, entry.entry) : entry.tool)),
        held: decision.held.map((entry) => ({
          hidden: heldHidden(entry.tool.name, serverConfig.serverId, server!.id),
          message: heldToolMessage(entry.tool.name, server!.name, entry.reason)
        }))
      };
    };
  }

  /**
   * A direct MCP Tool node calling one tool (no discovery): the pinned annotations, or the refusal when the tool has
   * no approved definition (new, or the server is not verified yet) or is held. Undefined when pinning does not apply
   * (inline server, off).
   */
  async directTool(
    serverConfig: MCPServerConfig,
    toolName: string,
    options: { requestProbe?: boolean; userId?: string | null } = {}
  ): Promise<{ annotations?: McpToolAnnotations } | { held: string; hidden: McpHiddenTool } | undefined> {
    const registryServerId = serverConfig.registryServerId;
    if (!registryServerId) return undefined;
    let server = await this.store.getMcpServer(registryServerId);
    if (!server) return undefined;
    const mode = this.effectiveMode(server);
    if (mode === "off") return undefined;
    let { pins, started } = await this.pinsFor(server);
    if (!started && options.requestProbe !== false) {
      const verified = await this.verify(server, options.userId);
      if (verified) {
        server = verified;
        ({ pins, started } = await this.pinsFor(server));
      }
    }
    const pin = pins.find((entry) => entry.toolName === toolName);
    // The node calls by name: when the server's latest list has the name twice, which copy runs is not known.
    const snapshot = started && server.currentSnapshotId ? await this.snapshotFor(server.currentSnapshotId) : null;
    const heldReason: ToolPinHoldReason | null = !started
      ? "unverified"
      : snapshot && duplicateToolNames(snapshot.tools).has(toolName)
        ? "duplicate"
        : !pin || pin.approvedHash === null || !pin.approved
          ? "new"
          : // On a per-user server a pending definition is one user's view: it must not stop the node for the others.
            mode === "hold" && pin.pendingHash !== null && server.credentialMode !== "delegated"
            ? "changed"
            : null;
    if (heldReason) return { held: heldToolMessage(toolName, server.name, heldReason), hidden: heldHidden(toolName, serverConfig.serverId, server.id) };
    return pin!.approved!.annotations ? { annotations: pin!.approved!.annotations } : {};
  }

  /** One tool of a snapshot as runs see it (the playground): its served definition, or the refusal. Null: off. */
  /**
   * What a recording keeps of a registered server's tool list: the list the run is served (approved definitions,
   * held tools left out), so a replay offers what the recorded run saw.
   */
  async servedToolList(
    serverConfig: MCPServerConfig,
    tools: MCPToolDefinition[],
    userId: string | null,
    options: { requestProbe?: boolean } = {}
  ): Promise<MCPToolDefinition[]> {
    return (await this.gate({ userId, ...(options.requestProbe === false ? { requestProbe: false } : {}) })(serverConfig, tools)).tools;
  }

  /**
   * A replay's call that leaves the recording for the live server: refused when runs are not served the tool, or when
   * the annotations the recording listed (which the replay's rules used) are not the approved ones.
   */
  async liveReplayCallRefusal(
    serverConfig: MCPServerConfig,
    toolName: string,
    recordedAnnotations: Record<string, unknown> | undefined,
    userId: string | null
  ): Promise<string | null> {
    const decision = await this.directTool(serverConfig, toolName, { userId, requestProbe: false });
    if (decision === undefined) return null;
    if ("held" in decision) return decision.held;
    if (recordedAnnotations !== undefined && JSON.stringify(canonicalJson(recordedAnnotations)) !== JSON.stringify(canonicalJson(decision.annotations ?? {}))) {
      const server = serverConfig.registryServerId ? await this.store.getMcpServer(serverConfig.registryServerId) : null;
      return `MCP tool '${toolName}' on server '${server?.name ?? serverConfig.serverId}' was recorded with annotations that are not the approved ones, so the replay does not call it live. Record the run again.`;
    }
    return null;
  }

  async snapshotTool(server: McpServerRecord, snapshot: McpToolSnapshotRecord, toolName: string): Promise<{ entry: McpToolSnapshotEntry } | { held: string } | null> {
    if (this.effectiveMode(server) === "off") return null;
    const decision = await this.decideSnapshot(server, snapshot);
    const served = decision.served.find((entry) => entry.tool.name === toolName);
    if (served) return { entry: served.entry };
    const held = decision.held.find((entry) => entry.tool.name === toolName);
    return held ? { held: heldToolMessage(toolName, server.name, held.reason) } : null;
  }

  /** The gateway's served tools of a server member, from its newest snapshot. Cached per snapshot and pin version. */
  async catalogTools(
    server: McpServerRecord,
    snapshot: McpToolSnapshotRecord
  ): Promise<{ tools: McpToolSnapshotEntry[]; held: Array<{ name: string; message: string }>; substituted: number }> {
    const mode = this.effectiveMode(server);
    const pins = mode === "off" ? null : await this.pinsFor(server);
    const cached = this.catalogCache.get(server.id);
    if (cached && cached.snapshotId === snapshot.id && cached.mode === mode && cached.loadedAt === (pins?.loadedAt ?? -1)) return cached.result;
    const decision = await this.decideSnapshot(server, snapshot);
    const result = {
      tools: decision.served.map((entry) => entry.entry),
      held: decision.held.map((entry) => ({ name: entry.tool.name, message: heldToolMessage(entry.tool.name, server.name, entry.reason) })),
      substituted: decision.served.filter((entry) => entry.substituted).length
    };
    this.catalogCache.set(server.id, { snapshotId: snapshot.id, mode, loadedAt: pins?.loadedAt ?? -1, result });
    return result;
  }

  /**
   * The probe's pin changes for the tools it saw, or undefined when pinning is off. Baselines first, so the accepted
   * snapshot from before this probe is what the new definitions are compared with.
   */
  async prepareProbe(server: McpServerRecord, entries: readonly McpToolSnapshotEntry[], snapshotId: string | null): Promise<McpToolPinProbeWrites | undefined> {
    const mode = this.effectiveMode(server);
    if (mode === "off") return undefined;
    const now = new Date(this.now()).toISOString();
    // A server pinning has not recorded (never probed): this probe records it and approves what it lists. Only the
    // instance that marks the server first does; a concurrent probe elsewhere then sees new tools as waiting. On a
    // server using each user's own account the probe sees one user's tools, so it approves nothing: an admin does.
    const started = !(await this.ensureBaseline(server)) && (await this.store.startMcpToolPins(server.id, now));
    const firstProbe = started && server.credentialMode !== "delegated";
    const pins = new Map((await this.store.listMcpToolPins(server.id)).map((pin) => [pin.toolName, pin]));
    const writes: McpToolPinProbeWrites = {
      added: [],
      drifted: [],
      reverted: [],
      snapshotId,
      normalization: PIN_NORMALIZATION_VERSION,
      now,
      firstProbe
    };
    // A name listed more than once: runs use none of its copies. The first copy that is not the approved definition is
    // recorded for review, and nothing is cleared for it (another copy matching the approved one is no reason to).
    const duplicates = duplicateToolNames(entries);
    const handled = new Set<string>();
    for (const entry of entries) {
      const write = { toolName: entry.name, hash: toolDefinitionHash(entry), entry: toolPinEntry(entry) };
      const pin = pins.get(entry.name);
      if (duplicates.has(entry.name)) {
        if (handled.has(entry.name) || (pin && pin.approvedHash === write.hash)) continue;
        handled.add(entry.name);
        if (!pin) {
          writes.added.push({ ...write, held: true, flagged: false, source: "first_seen", approvedBy: PIN_FIRST_SEEN_APPROVER });
        } else if (pin.pendingHash !== write.hash) {
          writes.drifted.push(write);
        }
        continue;
      }
      if (!pin) {
        // A server's first probe approves what it finds; later, a new tool waits for review in both modes.
        writes.added.push({
          ...write,
          held: !firstProbe,
          flagged: false,
          source: "first_seen",
          approvedBy: firstProbe ? PIN_FIRST_PROBE_APPROVER : PIN_FIRST_SEEN_APPROVER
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
    const firstProbe = writes.firstProbe === true;
    if (!firstProbe && result.pending.length === 0 && result.added.length === 0 && writes.reverted.length === 0) return;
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
    const isNew = (name: string) => pins.get(name)?.approvedHash == null;
    const changed = result.pending.filter((name) => !isNew(name));
    const added = [...result.pending.filter(isNew), ...result.added];
    await this.audit({
      eventType: "mcp_server.tool_definition_changed",
      serverId: server.id,
      metadata: {
        mode: this.effectiveMode(server),
        snapshotId: writes.snapshotId,
        pending: changed.map(describe),
        added: added.map(describe)
      }
    });
    try {
      await this.deps.notify?.({ server, changed, added });
    } catch (error) {
      this.deps.warn?.("Could not send the tool definition notification", { serverId: server.id, error: error instanceof Error ? error.message : String(error) });
    }
  }

  /**
   * The review: every pin of the server with diffs and hidden-character marks, and whether pinning has recorded the
   * server (false: runs use none of its tools until a probe does). Baselines first.
   */
  async review(server: McpServerRecord): Promise<{ mode: McpToolPinning; verified: boolean; pins: McpToolPinView[] }> {
    const mode = this.effectiveMode(server);
    const verified = mode === "off" ? Boolean(server.toolPinsStartedAt) : await this.ensureBaseline(server);
    const pins = await this.store.listMcpToolPins(server.id);
    return { mode, verified, pins: pins.map(toPinView) };
  }
}

function heldHidden(toolName: string, adapterId: string, registryServerId: string): McpHiddenTool {
  return { tool: toolName, server: adapterId, registryServerId, reason: "definition_pending" };
}
