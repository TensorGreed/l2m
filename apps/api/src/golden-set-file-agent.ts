/**
 * v86 (CI for any agent, Phase 1) — golden-set files of external agents (format version 2, packages/shared
 * golden-set-file.ts): an agent's golden run in the form a file carries it, and one case of a file checked and
 * scrubbed into a golden-run row of an agent. The routes are in golden-set-file-routes.ts.
 *
 * An agent's golden run has no workflow: what a replay needs is its input, its run facts (status, output, the tool
 * calls in order), and the MCP cassette the gateway answers from. The file carries those, the run's build label and
 * exit code when known, and the model tape when there is one.
 *
 * The file is never trusted. On import every field gets the generic deep scrub of golden-set files first (in the
 * route), then the recording-time scrub of a golden run: credential key names, token shapes and this deployment's
 * secret values, with secret references removed. The cassette is checked against the cassette format before and after
 * its scrub, and its argument hashes are taken again over the scrubbed arguments. Labels in the facts are marked as
 * read from a file. Export runs the same scrub on the way out.
 */
import { randomUUID } from "node:crypto";
import {
  canonicalJson,
  modelTapeSchema,
  stripSecretReferences,
  type GoldenSetFileAgentRecording,
  type McpCassette,
  type ModelTape,
  type ReplayRecordingCapabilities,
  type RunFacts
} from "@ai-orchestrator/shared";
import { parseCassette } from "@ai-orchestrator/mcp-sdk";
import type { AgentRun } from "@ai-orchestrator/shared";
import type { ReplayRecordingRecord } from "./db/database.js";
import type { SecretScrubber } from "./services/audit-scrub.js";
import { MIN_RECORDED_AT_MS, ReplayRecordingError, ReplayRecordingService, untrustedFileLabels, type PreparedImport } from "./services/replay-recording-service.js";
import { toolCallsFromCassette } from "./services/agent-ci-service.js";

type Recordings = Pick<ReplayRecordingService, "scrubValue" | "scrubFacts" | "scrubCassette" | "scrubFileValue">;

const bytesOf = (text: string): number => Buffer.byteLength(text, "utf8");

/** The full recording-time scrub of a value from outside (or about to leave), secret references removed first. */
function scrubForFile<T>(recordings: Recordings, value: T, scrubber: SecretScrubber): T {
  return recordings.scrubValue(stripSecretReferences(value), scrubber);
}

/**
 * An agent's golden run as a version 2 file carries it. Every field is scrubbed again on the way out (the deployment
 * may hold new secrets since it was stored). The label and exit code come from the golden run, else from its source
 * run while that still exists.
 */
export function toAgentFileRecording(
  recordings: Recordings,
  record: ReplayRecordingRecord,
  scrubber: SecretScrubber,
  sourceRun: Pick<AgentRun, "label" | "exitCode"> | null
): GoldenSetFileAgentRecording {
  const imported = record.capabilities.origin === "imported";
  const label = record.capabilities.agentRun?.label ?? sourceRun?.label ?? null;
  const exitCode = record.capabilities.agentRun?.exitCode ?? sourceRun?.exitCode ?? null;
  return {
    subject: "agent",
    name: record.name,
    notes: record.notes,
    sourceStatus: record.sourceStatus,
    recordedAt: record.capabilities.recordedAt ?? record.createdAt,
    origin: imported ? "imported" : "recorded",
    ...(imported ? { sourceAgentId: record.capabilities.sourceAgentId ?? null } : {}),
    label: label === null ? null : scrubber.text(label),
    exitCode,
    input: record.input === undefined || record.input === null ? null : scrubForFile(recordings, record.input, scrubber),
    facts: recordings.scrubFacts(stripSecretReferences(record.facts), scrubber),
    cassette: record.mcpCassette ? recordings.scrubCassette(record.mcpCassette, scrubber) : null,
    ...(record.modelTape ? { modelTape: ReplayRecordingService.keepTapeHashes(record.modelTape, scrubForFile(recordings, record.modelTape, scrubber)) } : {}),
    truncated: record.truncated
  };
}

/** The generic deep scrub of a file over one agent recording, with the model tape's request hashes kept. */
export function scrubAgentFileRecording(recordings: Recordings, recording: GoldenSetFileAgentRecording, scrubber: SecretScrubber, keys: Map<string, string>): GoldenSetFileAgentRecording {
  const scrubbed = recordings.scrubFileValue(recording, scrubber, keys);
  if (recording.modelTape !== undefined && recording.modelTape !== null) scrubbed.modelTape = ReplayRecordingService.keepTapeHashes(recording.modelTape, scrubbed.modelTape);
  return scrubbed;
}

/**
 * What the importing deployment can serve in the agent's project: the registry servers and the workflows (as tools)
 * on its toolsets, by id, with their names. A file's cassette is remapped onto these (`remapCassetteServers`).
 */
export interface AgentImportTargets {
  servers: Map<string, string>;
  workflows: Map<string, string>;
}

/** What remapping did across a file: servers moved to a server of this deployment, and the ones left as they were. */
export interface AgentRemapNotes {
  /** `<name>`: the file's server id was replaced by the one server of this project with that name. */
  remapped: Set<string>;
  /** Servers of the file no server or workflow of the project matches by id or name. */
  unmatched: Set<string>;
  /** Servers of the file several servers or workflows of the project match by name. */
  ambiguous: Set<string>;
}

export const newRemapNotes = (): AgentRemapNotes => ({ remapped: new Set(), unmatched: new Set(), ambiguous: new Set() });

const WORKFLOW_KEY_PREFIX = "workflow:";

/**
 * A cassette whose registry servers point at this deployment. A server already on a toolset of the agent's project
 * stays as it is. Any other `registry:<id>` (a server or a workflow tool of the deployment the file came from) moves to
 * the one server, or workflow, of the project whose name equals the file's label; with none or several it stays, and
 * is noted. The replay answers a call by the live server's id, so a server that stays unmatched answers no call.
 * Only the cassette changes: its entries keep their arguments, hashes and answers.
 */
export function remapCassetteServers(cassette: McpCassette, targets: AgentImportTargets, notes: AgentRemapNotes): McpCassette {
  const moved = new Map<string, McpCassette["servers"][number]>();
  const taken = new Set(cassette.servers.map((server) => server.key));
  const servers = cassette.servers.map((recorded) => {
    let server = recorded;
    const rid = server.registryServerId;
    if (!rid || !server.key.startsWith("registry:")) return server;
    // The snapshot hash came from the file: it describes no server of this deployment.
    const { snapshotHash: _fileHash, ...unhashed } = server;
    server = unhashed;
    const isWorkflow = rid.startsWith(WORKFLOW_KEY_PREFIX);
    const pool = isWorkflow ? targets.workflows : targets.servers;
    const id = isWorkflow ? rid.slice(WORKFLOW_KEY_PREFIX.length) : rid;
    const label = server.label?.trim() ?? "";
    if (pool.has(id)) return { ...server, label: pool.get(id)! };
    const what = label || rid;
    const matches = label ? [...pool].filter(([, name]) => name.trim() === label).map(([candidate]) => candidate) : [];
    if (matches.length === 0) {
      notes.unmatched.add(what);
      return server;
    }
    const newRid = isWorkflow ? `${WORKFLOW_KEY_PREFIX}${matches[0]}` : matches[0]!;
    const newKey = `registry:${newRid}`;
    // Several servers of the project with the name, or another server of the file already filed there.
    if (matches.length > 1 || taken.has(newKey)) {
      notes.ambiguous.add(what);
      return server;
    }
    taken.add(newKey);
    notes.remapped.add(what);
    const remapped = { ...server, key: newKey, registryServerId: newRid, label: pool.get(matches[0]!)! };
    moved.set(server.key, remapped);
    return remapped;
  });
  if (moved.size === 0) return { ...cassette, servers };
  return { ...cassette, servers, entries: cassette.entries.map((entry) => (moved.has(entry.server) ? { ...entry, server: moved.get(entry.server)!.key } : entry)) };
}

/**
 * Refuses (`invalid`) a cassette a recording never produces: a registry server filed under a key other than
 * `registry:<its id>` (its calls would never be answered, while its facts would name the id), a key listed twice, or an
 * entry filed under a server the cassette does not list.
 */
export function checkCassetteServers(cassette: McpCassette): void {
  const keys = new Set<string>();
  for (const server of cassette.servers) {
    if (server.registryServerId && server.key !== `registry:${server.registryServerId}`) {
      throw new ReplayRecordingError(`The MCP cassette files server ${JSON.stringify(server.registryServerId.slice(0, 200))} under another key (${JSON.stringify(server.key.slice(0, 200))}).`, "invalid");
    }
    if (keys.has(server.key)) throw new ReplayRecordingError(`The MCP cassette lists server ${JSON.stringify(server.key.slice(0, 200))} twice.`, "invalid");
    keys.add(server.key);
  }
  const stray = cassette.entries.find((entry) => !keys.has(entry.server));
  if (stray) throw new ReplayRecordingError(`MCP cassette entry ${stray.seq} is filed under server ${JSON.stringify(stray.server.slice(0, 200))}, which the cassette does not list.`, "invalid");
}

/** The warnings an import gives for what remapping did. */
export function remapWarnings(notes: AgentRemapNotes): string[] {
  const list = (values: Set<string>) => [...values].slice(0, 20).join(", ") + (values.size > 20 ? ", ..." : "");
  const warnings: string[] = [];
  if (notes.remapped.size > 0) {
    warnings.push(`${notes.remapped.size} server${notes.remapped.size === 1 ? " was" : "s were"} matched by name to this deployment's server in the agent's project: ${list(notes.remapped)}.`);
  }
  if (notes.unmatched.size > 0) {
    warnings.push(
      `${notes.unmatched.size} server${notes.unmatched.size === 1 ? " in the file matches" : "s in the file match"} no server or workflow on the toolsets of the agent's project, by id or name: ${list(notes.unmatched)}. Replays miss the calls to ${notes.unmatched.size === 1 ? "it" : "them"} until one with the same name is added to a toolset of the project and the file is imported again.`
    );
  }
  if (notes.ambiguous.size > 0) {
    warnings.push(`${notes.ambiguous.size} server${notes.ambiguous.size === 1 ? " in the file matches" : "s in the file match"} several servers or workflows of the agent's project by name, so ${notes.ambiguous.size === 1 ? "it was" : "they were"} left as recorded: ${list(notes.ambiguous)}.`);
  }
  return warnings;
}

export interface AgentImportTarget {
  agentId: string;
  projectId: string;
  /** The golden run's name (scrubbed). */
  name: string;
  /** The agent id the file names. */
  sourceAgentId: string;
  /** REPLAY_RECORDING_MAX_BYTES: the largest golden run. */
  maxBytes: number;
  now: Date;
  /** The case as the file sent it, before any scrub: what tells whether scrubbing changed the input or output. */
  original?: GoldenSetFileAgentRecording;
  /** The servers and workflows of the agent's project, to remap the cassette onto; absent: no remapping. */
  targets?: AgentImportTargets;
  notes?: AgentRemapNotes;
}

export interface PreparedAgentImport extends PreparedImport {
  /** The golden run expects the agent to fail: importing it needs `allowFailed`, as saving such a run does. */
  expectsFailure: boolean;
}

const nonNegative = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null);

/**
 * One case of an agent's file, checked and scrubbed into a golden-run row of the target agent, without touching the
 * store (the route saves every case in one transaction). The file's facts are not trusted: the golden run's facts are
 * built as saving a run builds them, the tool calls from the cassette and the status from the exit code. Refuses
 * (`invalid`) a case with no cassette or an invalid one, an invalid model tape, a bad recording time, or a status that
 * its exit code, `sourceStatus` and facts do not agree on; and (`too_large`) one over `maxBytes` once scrubbed.
 */
export function prepareAgentImport(recordings: Recordings, target: AgentImportTarget, file: GoldenSetFileAgentRecording, scrubber: SecretScrubber): PreparedAgentImport {
  // An agent's golden run is replayed from its cassette: without one no tool call can be answered (saving one needs it too).
  if (file.cassette === null || file.cassette === undefined) {
    throw new ReplayRecordingError("The case has no MCP cassette: an agent's golden run needs its recorded tool calls.", "invalid");
  }
  let cassette: McpCassette;
  try {
    cassette = parseCassette(recordings.scrubCassette(parseCassette(file.cassette), scrubber));
  } catch (error) {
    throw new ReplayRecordingError(`The MCP cassette is not valid: ${error instanceof Error ? error.message : String(error)}`, "invalid");
  }
  checkCassetteServers(cassette);
  if (target.targets) cassette = remapCassetteServers(cassette, target.targets, target.notes ?? newRemapNotes());
  let modelTape: ModelTape | null = null;
  if (file.modelTape !== undefined && file.modelTape !== null) {
    const parsed = modelTapeSchema.safeParse(file.modelTape);
    if (!parsed.success) throw new ReplayRecordingError(`The model tape is not valid: ${parsed.error.issues[0]?.message ?? "invalid"} (${parsed.error.issues[0]?.path.join(".") ?? ""}).`, "invalid");
    modelTape = ReplayRecordingService.keepTapeHashes(parsed.data, scrubForFile(recordings, parsed.data as ModelTape, scrubber)) as ModelTape;
  }
  const claimed = Date.parse(file.recordedAt);
  if (!Number.isFinite(claimed) || claimed < MIN_RECORDED_AT_MS) {
    throw new ReplayRecordingError("recordedAt must be a valid ISO timestamp not before 2000-01-01.", "invalid");
  }

  // The status: the one the file states everywhere, checked against the exit code as a run's end decides it (exit 0 and
  // no error is success; exit 0 with an error, or any other exit code, is an error).
  const status = file.sourceStatus;
  if (status !== "success" && status !== "error") {
    throw new ReplayRecordingError(`sourceStatus must be "success" or "error" for an agent's golden run, not ${JSON.stringify(status.slice(0, 40))}.`, "invalid");
  }
  const fileFacts = recordings.scrubFacts(stripSecretReferences(file.facts as RunFacts), scrubber);
  if (fileFacts.status !== status) {
    throw new ReplayRecordingError(`The case's facts say ${JSON.stringify(fileFacts.status.slice(0, 40))} but its sourceStatus says "${status}".`, "invalid");
  }
  const exitCode = typeof file.exitCode === "number" ? file.exitCode : null;
  const fileError = typeof fileFacts.error === "string" && fileFacts.error.trim() ? fileFacts.error : null;
  if (exitCode !== null && exitCode !== 0 && status === "success") {
    throw new ReplayRecordingError(`The case exited with code ${exitCode} but says it succeeded.`, "invalid");
  }
  if (status === "error" && exitCode === 0 && !fileError) {
    throw new ReplayRecordingError("The case exited with code 0 and no error but says it failed.", "invalid");
  }
  // Facts as saving a run builds them: the tool calls are the cassette's, in order; model calls and totals of a file
  // are not kept beyond what a replay reads.
  const toolCalls = toolCallsFromCassette(cassette);
  const totals = fileFacts.totals;
  const facts: RunFacts = untrustedFileLabels({
    status,
    error: status === "error" ? (fileError ?? (exitCode !== null ? `exit code ${exitCode}` : "The run failed")) : null,
    output: fileFacts.output ?? null,
    nodes: [],
    toolCalls,
    modelCalls: [],
    guard: [],
    totals: {
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      costUsd: nonNegative(totals?.costUsd),
      durationMs: nonNegative(totals?.durationMs),
      modelCalls: Math.floor(nonNegative(totals?.modelCalls) ?? 0),
      toolCalls: toolCalls.length
    }
  });
  const input = file.input === undefined || file.input === null ? null : scrubForFile(recordings, file.input, scrubber);
  const serialise = (value: unknown) => scrubber.text(JSON.stringify(value) ?? "null");
  const inputJson = serialise(input);
  const factsJson = serialise(facts);
  // The cassette's and the tape's `bytes` (the size of their entries) are measured here, never taken from the file:
  // the golden cassette cache bounds its memory by them.
  cassette = { ...cassette, bytes: bytesOf(serialise(cassette.entries)) };
  if (modelTape) modelTape = { ...modelTape, bytes: bytesOf(serialise(modelTape.entries)) };
  const cassetteJson = serialise(cassette);
  const modelTapeJson = modelTape ? serialise(modelTape) : null;
  const bytes = bytesOf(inputJson) + bytesOf(factsJson) + bytesOf(cassetteJson) + (modelTapeJson ? bytesOf(modelTapeJson) : 0);
  if (bytes > target.maxBytes) {
    throw new ReplayRecordingError(`The golden run would be ${bytes} bytes, more than REPLAY_RECORDING_MAX_BYTES (${target.maxBytes}).`, "too_large");
  }
  const altered = (before: unknown, after: unknown) => canonicalJson(before ?? null) !== canonicalJson(after ?? null);
  // The claimed recording time, never later than now: an old golden run stays old.
  const recordedAt = new Date(Math.min(claimed, target.now.getTime())).toISOString();
  const label = typeof file.label === "string" ? scrubber.text(file.label) : null;
  const capabilities: ReplayRecordingCapabilities = {
    mcp: "cassette",
    models: modelTape ? "tape" : "live",
    memory: "empty",
    workflowSource: "captured",
    scrubbed: {
      input: input !== null && altered((target.original ?? file).input, input),
      output: altered(((target.original ?? file).facts as RunFacts).output, facts.output),
      nodes: []
    },
    origin: "imported",
    recordedAt,
    importedAt: target.now.toISOString(),
    sourceWorkflowId: null,
    sourceAgentId: target.sourceAgentId,
    agentRun: { label, exitCode }
  };
  return {
    row: {
      id: `rec_${randomUUID()}`,
      workflowId: "",
      projectId: target.projectId,
      name: target.name,
      notes: file.notes?.trim() ? file.notes.trim() : null,
      sourceExecutionId: null,
      sourceTriggerType: "agent",
      sourceStatus: status,
      workflowHash: "",
      workflowSavedVersion: null,
      capturedWorkflowJson: "{}",
      inputJson,
      nodeOutputsJson: "{}",
      factsJson,
      mcpCassetteJson: cassetteJson,
      modelTapeJson,
      memorySeedJson: null,
      capabilities,
      bytes,
      truncated: Boolean(file.truncated) || cassette.truncated,
      createdAt: recordedAt,
      agentId: target.agentId
    },
    input: input === null ? null : (JSON.parse(inputJson) as unknown),
    droppedNodes: [],
    droppedTapeEntries: 0,
    expectsFailure: status === "error"
  };
}
