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
}

/**
 * One case of an agent's file, checked and scrubbed into a golden-run row of the target agent, without touching the
 * store (the route saves every case in one transaction). Refuses (`invalid`) a case with no cassette or an invalid one,
 * an invalid model tape or a bad recording time, and (`too_large`) one over `maxBytes` once scrubbed.
 */
export function prepareAgentImport(recordings: Recordings, target: AgentImportTarget, file: GoldenSetFileAgentRecording, scrubber: SecretScrubber): PreparedImport {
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
  // An agent run has no nodes: facts of nodes a file may carry are dropped, so only what the agent replay reads is kept.
  const facts: RunFacts = { ...untrustedFileLabels(recordings.scrubFacts(stripSecretReferences(file.facts as RunFacts), scrubber)), nodes: [] };
  const input = file.input === undefined || file.input === null ? null : scrubForFile(recordings, file.input, scrubber);
  const serialise = (value: unknown) => scrubber.text(JSON.stringify(value) ?? "null");
  const inputJson = serialise(input);
  const factsJson = serialise(facts);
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
    agentRun: { label, exitCode: typeof file.exitCode === "number" ? file.exitCode : null }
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
      sourceStatus: file.sourceStatus,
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
    droppedTapeEntries: 0
  };
}
