/**
 * Phase 15.5 - golden-set files (format in packages/shared/src/golden-set-file.ts).
 *
 *   GET  /api/eval/datasets/:id/export   the golden set as an `l2m.golden-set` file (viewer);
 *                                        `?sign=true` adds a signature by the deployment's audit key
 *                                        (admins only: the same people who manage the signing keys)
 *   POST /api/eval/datasets/import       body { file, workflowId, projectId?, name?, allowWorkflowMismatch? }:
 *                                        creates a golden set and its golden runs in one go (builder)
 *
 * v86 (CI for any agent, Phase 1) — the same for an external agent's golden sets, with version 2 files
 * (golden-set-file-agent.ts):
 *
 *   GET  /api/agent-golden-sets/:id/export     the agent's golden set as a version 2 file; reading it needs
 *                                              `workflow:write` in the agent's project, because the file carries
 *                                              its runs' input and output; `?sign=true` as above (deployment admins)
 *   POST /api/agents/:id/golden-sets/import    body { file, name?, allowAgentMismatch?, allowFailed? }: creates the
 *                                              agent's golden set and golden runs in one transaction, within the
 *                                              agent's golden-run count and the deployment's bytes, as saving a golden
 *                                              run does. Each golden run's facts are built from its cassette and exit
 *                                              code (never taken from the file), its servers are remapped by name onto
 *                                              the agent's project, and a set name the agent already uses gets a suffix
 *
 * Access to those follows the agent's project through the subject helper (subject-access.ts). Each route serves one
 * subject: a workflow's set reads as missing on the agent export, an agent's on the workflow export; a version 2 file
 * is refused (400 `wrong_subject`) by the workflow import and a version 1 file by the agent import. Signing, the size
 * caps, the depth check and the scrub are the same for both versions.
 *
 * Access follows eval-routes.ts and run-access.ts: exporting needs
 * `workflow:read` on the set's workflow (a set the user cannot read answers
 * 404); importing needs `workflow:write` on the target workflow (404 when it
 * cannot be read, 403 when it can be read but not written, so an
 * execute-only user cannot import).
 *
 * The importer never trusts the file. The caller is authenticated in an
 * `onRequest` hook, before the body is read, and the body is capped by
 * `GOLDEN_SET_IMPORT_MAX_BYTES`. A file nested deeper than 64 levels is
 * refused before anything else looks at it. A file exported from another
 * workflow is refused unless the request sets `allowWorkflowMismatch`, and
 * then only recorded outputs of nodes whose id and type match the target are
 * kept. One generic deep scrub runs over the whole file first (every string
 * anywhere, scorers, names and descriptions included; token-shaped or secret
 * object keys become `[REDACTED_KEY_n]`), header and then case by case with a
 * yield between cases; only scrubbed values are stored or echoed. A case's
 * `recordedAt` must be a valid timestamp not before 2000-01-01. Export runs
 * the same scrub and refuses (413) a file over the import limit. Every field
 * of every case also gets the full recording-time scrub
 * (credential key names, token shapes, this deployment's secret values) and
 * loses its secret references (also judge scorers, whose credential the
 * importing user attaches afterwards); each case's workflow hash is
 * recomputed and must match. That work runs case by case, yielding to the
 * event loop between cases, before the transaction; the transaction then
 * only inserts the set and every golden run: any failure leaves nothing
 * behind. Imported golden runs are marked `origin: "imported"` with the
 * claimed recording time and the source workflow id.
 */

import { randomUUID } from "node:crypto";
import { candidateRefusal } from "./services/candidate-policy.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  DEFAULT_PROJECT_ID,
  GOLDEN_SET_CASE_MAX_BYTES,
  GOLDEN_SET_FILE_FORMAT,
  GOLDEN_SET_FILE_MAX_CASES,
  GOLDEN_SET_FILE_MAX_DEPTH,
  GOLDEN_SET_FILE_VERSION,
  GOLDEN_SET_FILE_VERSION_AGENT,
  goldenSetAgentImportRequestSchema,
  goldenSetFileAgentCaseSchema,
  goldenSetFileAgentSchema,
  goldenSetFileCaseSchema,
  goldenSetFileSchema,
  goldenSetFileSubject,
  goldenSetImportRequestSchema,
  goldenSetSignedBytes,
  jsonDepthExceeds,
  type EvalScorerSpec,
  type GoldenSetFile,
  type GoldenSetFileAgent,
  type GoldenSetFileAgentCase,
  type GoldenSetFileCase
} from "@ai-orchestrator/shared";
import { z } from "zod";
import type { RunAccess } from "./run-access.js";
import type { SafeUser, UserRole } from "./services/auth-service.js";
import type { AuditEventInput } from "./services/audit-service.js";
import type { AuditSigningService } from "./services/audit-signing-service.js";
import { MIN_RECORDED_AT_MS, ReplayRecordingError, ReplayRecordingService, type PreparedImport } from "./services/replay-recording-service.js";
import type { Store } from "./db/store.js";
import { createSubjectAccess, workflowSubjectOnly } from "./subject-access.js";
import {
  newRemapNotes,
  prepareAgentImport,
  remapWarnings,
  scrubAgentFileRecording,
  toAgentFileRecording,
  type AgentImportTargets
} from "./golden-set-file-agent.js";

export interface GoldenSetFileRoutesDeps {
  app: FastifyInstance;
  store: Store;
  recordings: ReplayRecordingService;
  signing: AuditSigningService;
  requireRole: (request: FastifyRequest, reply: FastifyReply, roles: UserRole[]) => Promise<SafeUser | null>;
  runAccess: RunAccess;
  audit: (request: FastifyRequest, user: SafeUser, event: Omit<AuditEventInput, "actor">) => void | Promise<void>;
  /** `GOLDEN_SET_IMPORT_MAX_BYTES`: the largest file accepted, and the basis of the import route's request body limit. */
  maxFileBytes: number;
  /** `REPLAY_RECORDING_MAX_BYTES`: the largest single case. */
  maxCaseBytes: number;
  /** `REPLAY_JOB_MAX_CASES`: more cases than a job can run are refused. */
  maxCases: number;
  now?: () => Date;
}

/** A deployment admin: the admin role and no project list (a key limited to projects is never one). */
const deploymentAdmin = (user: SafeUser) => user.role === "admin" && !(user.projectScope && user.projectScope.length > 0);

const WRONG_SUBJECT_AGENT_FILE =
  "This file is an external agent's golden set (version 2): import it into an agent with POST /api/agents/:id/golden-sets/import (CLI: l2m golden import --agent <id>).";
const WRONG_SUBJECT_WORKFLOW_FILE =
  "This file is a workflow's golden set (version 1): import it into a workflow with POST /api/eval/datasets/import (CLI: l2m golden import --workflow <id>).";

const RECORDING_ERROR_STATUS: Record<ReplayRecordingError["code"], number> = {
  not_found: 404,
  in_progress: 409,
  not_allowed: 400,
  duplicate: 409,
  limit: 409,
  too_large: 413,
  invalid: 400
};

function firstIssue(error: { issues: Array<{ path: PropertyKey[]; message: string }> }): string {
  const issue = error.issues[0];
  return issue ? `${issue.path.length > 0 ? `${issue.path.join(".")}: ` : ""}${issue.message}` : "invalid request";
}

/** A judge scorer without its credential reference. */
function withoutJudgeSecret(scorers: EvalScorerSpec[] | undefined): { scorers: EvalScorerSpec[] | undefined; dropped: number } {
  if (!scorers) return { scorers, dropped: 0 };
  let dropped = 0;
  const cleaned = scorers.map((scorer) => {
    if (scorer.type !== "llm_judge" || !scorer.secretRef) return scorer;
    dropped += 1;
    const { secretRef: _secretRef, ...rest } = scorer;
    return rest as EvalScorerSpec;
  });
  return { scorers: cleaned, dropped };
}

/** The file without its cases checked first; each case is checked on its own, yielding between cases. */
const goldenSetFileHeaderSchema = goldenSetFileSchema.extend({ cases: z.array(z.unknown()).max(GOLDEN_SET_FILE_MAX_CASES) });
const goldenSetFileAgentHeaderSchema = goldenSetFileAgentSchema.extend({ cases: z.array(z.unknown()).max(GOLDEN_SET_FILE_MAX_CASES) });

const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value) ?? "null", "utf8");

/** Lets other requests run between two expensive steps. */
const yieldToEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

export function registerGoldenSetFileRoutes(deps: GoldenSetFileRoutesDeps): void {
  const { app, store, recordings, requireRole, runAccess } = deps;
  const subjects = createSubjectAccess({ getExternalAgent: (id) => store.getExternalAgent(id), runAccess });
  /** The user the import routes' onRequest hook authenticated, per request. */
  const importUsers = new WeakMap<FastifyRequest, SafeUser>();
  const authenticateImport = async (request: FastifyRequest, reply: FastifyReply) => {
    const user = await requireRole(request, reply, ["builder"]);
    if (!user) return reply;
    importUsers.set(request, user);
  };

  const deny = (reply: FastifyReply, denial: { status: number; error: string }) => {
    reply.code(denial.status);
    return { error: denial.error };
  };

  app.get<{ Params: { id: string }; Querystring: { sign?: string } }>("/api/eval/datasets/:id/export", async (request, reply) => {
    const user = await requireRole(request, reply, ["viewer"]);
    if (!user) return reply;
    // v86 — an agent's golden set reads as missing here: it is exported by GET /api/agent-golden-sets/:id/export.
    const dataset = workflowSubjectOnly(await store.getEvalDataset(request.params.id));
    if (!dataset) return deny(reply, { status: 404, error: "Golden set not found" });
    // A dataset without a workflow follows its project; either way an unreadable one answers 404 before anything else is said.
    const access = dataset.workflowId
      ? await runAccess.workflow(user, dataset.workflowId, "workflow:read", "Golden set")
      : await runAccess.project(user, dataset.projectId ?? DEFAULT_PROJECT_ID, "workflow:read", "Golden set");
    if (!access.ok) return deny(reply, access);
    // Its cases are other people's runs: none for someone who sees only their own runs of the workflow.
    if (dataset.workflowId) {
      const workflow = await store.getWorkflow(dataset.workflowId);
      if (workflow && !await runAccess.seesAllRuns(user, workflow)) return deny(reply, { status: 404, error: "Golden set not found" });
    }
    if (!dataset.workflowId) {
      reply.code(400);
      return { error: "This dataset is not a golden set: only golden sets made for a workflow can be exported." };
    }
    const signed = request.query.sign === "true" || request.query.sign === "1";
    // Signing uses the deployment's audit key, which only admins manage (GET/POST /api/audit/signing-keys).
    if (signed && user.role !== "admin") {
      return deny(reply, { status: 403, error: "Only admins can sign a golden-set file with the deployment's audit key; export it unsigned." });
    }
    const workflow = await store.getWorkflow(dataset.workflowId);
    const scrubber = await recordings.scrubber();
    // One numbering of redacted object keys across the whole file.
    const redactedKeys = new Map<string, string>();
    const cases: GoldenSetFile["cases"] = [];
    const header = recordings.scrubFileValue(
      { workflow: { id: dataset.workflowId, name: workflow?.name ?? "" }, name: dataset.name, description: dataset.description },
      scrubber,
      redactedKeys
    );
    let total = jsonBytes(header);
    let skipped = 0;
    for (const fixture of await store.listEvalFixtures(dataset.id)) {
      const recording = fixture.recordingId ? await store.getReplayRecording(fixture.recordingId) : null;
      // A hand-written case, or one whose golden run was deleted, has no recording to carry; a captured candidate is not a golden run yet.
      if (!recording || candidateRefusal(recording)) {
        skipped += 1;
        continue;
      }
      // A golden run of another workflow never rides along (it could belong to another project).
      if (recording.workflowId !== dataset.workflowId) {
        reply.code(409);
        return { error: `Case ${JSON.stringify(fixture.name)} uses a golden run of another workflow; remove it from the golden set before exporting.` };
      }
      const { scorers } = withoutJudgeSecret((fixture.scorers as EvalScorerSpec[] | null) ?? undefined);
      // The generic deep scrub over everything the case carries, then the file hash of the scrubbed workflow.
      const entry = recordings.scrubFileValue(
        {
          name: fixture.name,
          ...(scorers && scorers.length > 0 ? { scorers } : {}),
          recording: recordings.scrubFileRecording(recordings.toFileRecording(recording, scrubber), scrubber, redactedKeys, false)
        },
        scrubber,
        redactedKeys
      ) as GoldenSetFile["cases"][number];
      total += jsonBytes(entry);
      if (total > deps.maxFileBytes) {
        reply.code(413);
        return { error: `This golden set is over ${deps.maxFileBytes} bytes (GOLDEN_SET_IMPORT_MAX_BYTES), the largest file that can be imported again. Split it into smaller golden sets.` };
      }
      cases.push(entry);
      await yieldToEventLoop();
    }
    const exportedAt = new Date().toISOString();
    const file: Record<string, unknown> = {
      format: GOLDEN_SET_FILE_FORMAT,
      version: GOLDEN_SET_FILE_VERSION,
      workflow: header.workflow,
      name: header.name,
      description: header.description,
      exportedAt,
      exportedBy: user.email,
      cases
    };
    if (signed) {
      const keyId = await deps.signing.activeKeyId();
      const signature = await deps.signing.sign(goldenSetSignedBytes(file, keyId, exportedAt));
      file.signature = { algorithm: "Ed25519", keyId: signature.keyId, publicKey: signature.publicKey, signedAt: exportedAt, signature: signature.signature };
    }
    await deps.audit(request, user, {
      eventType: "replay.golden_set.exported",
      category: "workflow",
      action: "read",
      resourceType: "golden_set",
      resourceId: dataset.id,
      projectId: workflow?.projectId ?? dataset.projectId ?? null,
      metadata: {
        datasetId: dataset.id,
        workflowId: dataset.workflowId,
        cases: cases.length,
        imported: cases.filter((entry) => entry.recording.origin === "imported").length,
        skipped,
        signed,
        ...(signed ? { keyId: (file.signature as { keyId: string }).keyId } : {})
      }
    });
    reply.header("x-l2m-skipped-cases", String(skipped));
    reply.header("content-disposition", `attachment; filename="golden-set-${dataset.id}.json"`);
    return file;
  });

  app.post<{ Body: unknown }>(
    "/api/eval/datasets/import",
    {
      bodyLimit: deps.maxFileBytes + 64 * 1024,
      // Authenticate before the body is read: an anonymous upload is refused without being parsed.
      onRequest: authenticateImport
    },
    async (request, reply) => {
      const user = importUsers.get(request);
      if (!user) {
        reply.code(401);
        return { error: "Authentication required" };
      }
      // Depth first: every later check walks the value recursively.
      if (jsonDepthExceeds((request.body as { file?: unknown } | null)?.file ?? null, GOLDEN_SET_FILE_MAX_DEPTH)) {
        reply.code(400);
        return { error: `The file is nested deeper than ${GOLDEN_SET_FILE_MAX_DEPTH} levels.` };
      }
      const body = goldenSetImportRequestSchema.safeParse(request.body ?? {});
      if (!body.success) {
        reply.code(400);
        return { error: firstIssue(body.error), details: body.error.issues };
      }
      // The target comes first: someone who cannot write it learns nothing about the file.
      const access = await runAccess.workflow(user, body.data.workflowId, "workflow:write", "Workflow");
      if (!access.ok) return deny(reply, access);
      const target = access.workflow;
      const projectId = target.projectId ?? DEFAULT_PROJECT_ID;
      if (body.data.projectId && body.data.projectId !== projectId) {
        reply.code(400);
        return { error: "projectId does not match the project of the target workflow." };
      }
      if (goldenSetFileSubject(body.data.file) === "agent") {
        reply.code(400);
        return { error: WRONG_SUBJECT_AGENT_FILE, code: "wrong_subject" };
      }
      const header = goldenSetFileHeaderSchema.safeParse(body.data.file);
      if (!header.success) {
        reply.code(400);
        return { error: `Not a valid l2m.golden-set file (${firstIssue(header.error)})`, details: header.error.issues.slice(0, 20) };
      }
      const maxCases = Math.min(deps.maxCases, GOLDEN_SET_FILE_MAX_CASES);
      if (header.data.cases.length > maxCases) {
        reply.code(413);
        return { error: `The file has ${header.data.cases.length} cases; at most ${maxCases} can be imported.` };
      }
      // The generic deep scrub of everything outside the cases (each case follows below, one at a time):
      // from here on only scrubbed values are used, stored or echoed. The signature is verified over the original bytes.
      const scrubber = await recordings.scrubber();
      const redactedKeys = new Map<string, string>();
      const { cases: rawCases, signature: rawSignature, ...headerFields } = header.data;
      const fileHeader = {
        ...recordings.scrubFileValue(headerFields, scrubber, redactedKeys),
        ...(rawSignature ? { signature: rawSignature } : {}),
        cases: rawCases
      };
      const mismatch = fileHeader.workflow.id !== target.id;
      if (mismatch && !body.data.allowWorkflowMismatch) {
        reply.code(409);
        return {
          error: `The file was exported from workflow ${fileHeader.workflow.id}, not ${target.id}. Set allowWorkflowMismatch (CLI: --allow-other-workflow) to import it anyway; only nodes whose id and type match keep their recorded outputs.`,
          code: "workflow_mismatch"
        };
      }

      const warnings: string[] = [];
      let signature: "verified" | "unverified" | "absent" = "absent";
      if (fileHeader.signature) {
        const bytes = goldenSetSignedBytes(body.data.file as Record<string, unknown>, fileHeader.signature.keyId, fileHeader.signature.signedAt);
        signature = await deps.signing.verify(fileHeader.signature.keyId, bytes, fileHeader.signature.signature) ? "verified" : "unverified";
        if (signature === "unverified") {
          warnings.push(
            `The file is signed with key ${fileHeader.signature.keyId.slice(0, 16)}, which this deployment cannot verify. Everything in it was scrubbed and checked on import as for any file; verify the signature with 'l2m golden verify' and the exporting deployment's public key.`
          );
        }
      }

      // Validation, scrub and serialise, case by case, outside the transaction.
      const caseLimit = Math.min(deps.maxCaseBytes, GOLDEN_SET_CASE_MAX_BYTES);
      const keepNodes = mismatch ? new Map(target.nodes.map((node) => [node.id, node.type])) : undefined;
      const prepared: Array<{ entry: GoldenSetFileCase; recording: PreparedImport; scorers: EvalScorerSpec[] | undefined }> = [];
      const droppedNodes = new Set<string>();
      let droppedJudgeSecrets = 0;
      let droppedTapeEntries = 0;
      let total = jsonBytes({ ...fileHeader, cases: [] });
      try {
        for (const [index, rawCase] of fileHeader.cases.entries()) {
          await yieldToEventLoop();
          const parsedCase = goldenSetFileCaseSchema.safeParse(rawCase);
          if (!parsedCase.success) {
            const issue = parsedCase.error.issues[0];
            const where = ["cases", index, ...(issue?.path ?? [])].join(".");
            reply.code(400);
            return { error: `Not a valid l2m.golden-set file (${where}: ${issue?.message ?? "invalid"})`, details: parsedCase.error.issues.slice(0, 20) };
          }
          const original = parsedCase.data;
          const caseName = recordings.scrubFileValue(original.name, scrubber, redactedKeys);
          const size = jsonBytes(original);
          if (size > caseLimit) {
            reply.code(413);
            return { error: `Case ${index + 1} (${caseName}) is ${size} bytes; a case can be at most ${caseLimit} bytes.` };
          }
          total += size;
          if (total > deps.maxFileBytes) {
            reply.code(413);
            return { error: `The file is over ${deps.maxFileBytes} bytes (GOLDEN_SET_IMPORT_MAX_BYTES).` };
          }
          const claimedAt = Date.parse(original.recording.recordedAt);
          if (!Number.isFinite(claimedAt) || claimedAt < MIN_RECORDED_AT_MS) {
            reply.code(400);
            return { error: `Case ${index + 1} (${caseName}): recordedAt must be a valid ISO timestamp not before 2000-01-01.` };
          }
          // Hash check on the file as sent, then the generic deep scrub of the whole case.
          const entry = {
            ...original,
            name: caseName,
            ...(original.scorers ? { scorers: recordings.scrubFileValue(original.scorers, scrubber, redactedKeys) } : {}),
            recording: recordings.scrubFileRecording(original.recording, scrubber, redactedKeys)
          };
          const recording = recordings.prepareImport(
            { workflowId: target.id, projectId, recording: entry.recording, name: entry.recording.name, sourceWorkflowId: fileHeader.workflow.id, ...(keepNodes ? { keepNodes } : {}) },
            scrubber
          );
          for (const nodeId of recording.droppedNodes) droppedNodes.add(nodeId);
          const { scorers, dropped } = withoutJudgeSecret(entry.scorers);
          droppedJudgeSecrets += dropped;
          droppedTapeEntries += recording.droppedTapeEntries;
          prepared.push({ entry, recording, scorers });
        }
      } catch (error) {
        if (error instanceof ReplayRecordingError) {
          reply.code(RECORDING_ERROR_STATUS[error.code]);
          return { error: error.message, code: error.code };
        }
        throw error;
      }

      const name = body.data.name === undefined ? fileHeader.name : recordings.scrubFileValue(body.data.name, scrubber, redactedKeys);
      const datasetId = `ds_${randomUUID()}`;
      try {
        // Inserts only, in one transaction: everything expensive happened above. A refused case leaves nothing behind.
        const outcome = await store.importGoldenSet({
          dataset: {
            id: datasetId,
            name,
            ...(fileHeader.description ? { description: fileHeader.description } : {}),
            projectId,
            workflowId: target.id,
            createdBy: user.email
          },
          cases: prepared.map(({ entry, recording, scorers }) => ({
            recording: { ...recording.row, createdBy: user.email },
            fixture: {
              id: `fix_${randomUUID()}`,
              name: entry.name,
              input: recording.input ?? null,
              ...(scorers && scorers.length > 0 ? { scorers: scorers as unknown as Array<Record<string, unknown>> } : {})
            }
          })),
          limits: recordings.limits
        });
        if ("refused" in outcome) throw recordings.refusalError(outcome, "importing");
      } catch (error) {
        if (error instanceof ReplayRecordingError) {
          reply.code(RECORDING_ERROR_STATUS[error.code]);
          return { error: error.message, code: error.code };
        }
        throw error;
      }
      if (mismatch) {
        warnings.push(`The file was exported from workflow ${fileHeader.workflow.id} (${fileHeader.workflow.name || "unnamed"}); its cases were imported into ${target.id} as asked.`);
      }
      if (droppedNodes.size > 0) {
        const list = [...droppedNodes].slice(0, 20).join(", ");
        warnings.push(
          `Recorded outputs of ${droppedNodes.size} node${droppedNodes.size === 1 ? "" : "s"} were dropped because ${target.id} has no node with the same id and type: ${list}${droppedNodes.size > 20 ? ", ..." : ""}. A replay stubs those nodes without a recording.`
        );
      }
      if (droppedJudgeSecrets > 0) {
        warnings.push(`${droppedJudgeSecrets} judge scorer${droppedJudgeSecrets === 1 ? "" : "s"} lost the credential reference: attach one before running the judge.`);
      }
      if (droppedTapeEntries > 0) {
        warnings.push(`${droppedTapeEntries} recorded model call${droppedTapeEntries === 1 ? "" : "s"} were dropped because ${target.id} has no node with the same id and type; those tapes are marked truncated.`);
      }
      const dataset = await store.getEvalDataset(datasetId);
      await deps.audit(request, user, {
        eventType: "replay.golden_set.imported",
        category: "workflow",
        action: "create",
        resourceType: "golden_set",
        resourceId: datasetId,
        projectId,
        metadata: {
          datasetId,
          workflowId: target.id,
          sourceWorkflowId: fileHeader.workflow.id,
          workflowMismatch: mismatch,
          cases: prepared.length,
          signature,
          ...(fileHeader.signature ? { keyId: fileHeader.signature.keyId } : {}),
          droppedNodes: droppedNodes.size,
          warnings: warnings.length
        }
      });
      reply.code(201);
      return { dataset, imported: prepared.length, skipped: 0, warnings };
    }
  );

  // ---- v86: an external agent's golden sets (version 2 files) ------------------

  /** The registry servers and workflows on the toolsets of a project, by id, with their names. */
  const projectTargets = async (projectId: string): Promise<AgentImportTargets> => {
    const targets: AgentImportTargets = { servers: new Map(), workflows: new Map() };
    for (const toolset of await store.listMcpToolsets()) {
      if ((toolset.projectId ?? DEFAULT_PROJECT_ID) !== projectId) continue;
      for (const member of toolset.members) {
        if (member.kind === "server" && !targets.servers.has(member.serverId)) {
          const server = await store.getMcpServer(member.serverId);
          if (server) targets.servers.set(server.id, server.name);
        } else if (member.kind === "workflow" && !targets.workflows.has(member.workflowId)) {
          const workflow = await store.getWorkflow(member.workflowId);
          if (workflow) targets.workflows.set(workflow.id, workflow.name);
        }
      }
    }
    return targets;
  };

  /** A set name the agent does not use yet: an imported set never takes over the name "Save as golden" adds runs to. */
  const freeSetName = async (agentId: string, wanted: string, now: Date): Promise<string> => {
    const taken = new Set((await store.listEvalDatasets({ agentId })).map((dataset) => dataset.name));
    if (!taken.has(wanted)) return wanted;
    const suffix = ` (imported ${now.toISOString().slice(0, 10)})`;
    const base = wanted.slice(0, 120 - suffix.length - 4);
    let candidate = `${base}${suffix}`;
    for (let index = 2; taken.has(candidate); index += 1) candidate = `${base}${suffix.slice(0, -1)} ${index})`;
    return candidate;
  };

  /** The message of a refused agent import, as saving a golden run words it (agent-ci-service.ts). */
  const agentRefusal = (refused: "count" | "workflow_bytes" | "total_bytes" | "duplicate"): string =>
    refused === "count"
      ? `This agent already has ${recordings.limits.maxPerWorkflow} golden runs (REPLAY_RECORDINGS_MAX_PER_WORKFLOW). Delete some before importing more.`
      : "Golden runs use all the storage this deployment allows (REPLAY_RECORDINGS_MAX_TOTAL_BYTES). Delete some before importing more.";

  app.get<{ Params: { id: string }; Querystring: { sign?: string } }>("/api/agent-golden-sets/:id/export", async (request, reply) => {
    const user = await requireRole(request, reply, ["viewer"]);
    if (!user) return reply;
    const access = await subjects.check(user, await store.getEvalDataset(request.params.id), "workflow:read", { what: "Golden set", expect: "agent" });
    if (!access.ok) return deny(reply, access);
    if (access.subject.kind !== "agent") return deny(reply, { status: 404, error: "Golden set not found" });
    const { agent } = access.subject;
    const dataset = access.row;
    // The file carries the runs' input and output, which only people who can edit in the project see.
    const write = await runAccess.project(user, agent.projectId, "workflow:write", "Golden set");
    if (!write.ok) {
      return deny(reply, { status: 403, error: "Exporting an agent's golden set needs edit access in its project: the file carries its runs' input and output." });
    }
    const signed = request.query.sign === "true" || request.query.sign === "1";
    if (signed && !deploymentAdmin(user)) {
      return deny(reply, { status: 403, error: "Only admins can sign a golden-set file with the deployment's audit key; export it unsigned." });
    }
    const scrubber = await recordings.scrubber();
    const redactedKeys = new Map<string, string>();
    const header = recordings.scrubFileValue({ agent: { id: agent.id, name: agent.name }, name: dataset.name, description: dataset.description }, scrubber, redactedKeys);
    const cases: GoldenSetFileAgent["cases"] = [];
    let total = jsonBytes(header);
    let skipped = 0;
    for (const fixture of await store.listEvalFixtures(dataset.id)) {
      const recording = fixture.recordingId ? await store.getReplayRecording(fixture.recordingId) : null;
      // A case whose golden run was deleted has nothing to carry.
      if (!recording) {
        skipped += 1;
        continue;
      }
      // Only this agent's golden runs ride along.
      if (recording.subjectKind !== "agent" || recording.agentId !== agent.id) {
        reply.code(409);
        return { error: `Case ${JSON.stringify(fixture.name)} uses a golden run of another agent or workflow; remove it from the golden set before exporting.` };
      }
      // Golden runs saved before their label and exit code were kept with them read those from their run while it exists.
      const sourceRun = !recording.capabilities.agentRun && recording.sourceExecutionId ? await store.getAgentRun(recording.sourceExecutionId) : null;
      const { scorers } = withoutJudgeSecret((fixture.scorers as EvalScorerSpec[] | null) ?? undefined);
      const entry = recordings.scrubFileValue(
        {
          name: fixture.name,
          ...(scorers && scorers.length > 0 ? { scorers } : {}),
          recording: toAgentFileRecording(recordings, recording, scrubber, sourceRun)
        },
        scrubber,
        redactedKeys
      ) as GoldenSetFileAgentCase;
      // The token-shape scrub would blank the model tape's request hashes; a replay finds a tape entry by them.
      if (entry.recording.modelTape !== undefined) entry.recording.modelTape = ReplayRecordingService.keepTapeHashes(recording.modelTape, entry.recording.modelTape);
      total += jsonBytes(entry);
      if (total > deps.maxFileBytes) {
        reply.code(413);
        return { error: `This golden set is over ${deps.maxFileBytes} bytes (GOLDEN_SET_IMPORT_MAX_BYTES), the largest file that can be imported again. Split it into smaller golden sets.` };
      }
      cases.push(entry);
      await yieldToEventLoop();
    }
    const exportedAt = (deps.now?.() ?? new Date()).toISOString();
    const file: Record<string, unknown> = {
      format: GOLDEN_SET_FILE_FORMAT,
      version: GOLDEN_SET_FILE_VERSION_AGENT,
      agent: header.agent,
      name: header.name,
      description: header.description,
      exportedAt,
      exportedBy: user.email,
      cases
    };
    if (signed) {
      const keyId = await deps.signing.activeKeyId();
      const signature = await deps.signing.sign(goldenSetSignedBytes(file, keyId, exportedAt));
      file.signature = { algorithm: "Ed25519", keyId: signature.keyId, publicKey: signature.publicKey, signedAt: exportedAt, signature: signature.signature };
    }
    await deps.audit(request, user, {
      eventType: "agent.golden_set.exported",
      category: "workflow",
      action: "read",
      resourceType: "golden_set",
      resourceId: dataset.id,
      projectId: agent.projectId,
      metadata: {
        datasetId: dataset.id,
        agentId: agent.id,
        cases: cases.length,
        imported: cases.filter((entry) => entry.recording.origin === "imported").length,
        skipped,
        signed,
        ...(signed ? { keyId: (file.signature as { keyId: string }).keyId } : {})
      }
    });
    reply.header("x-l2m-skipped-cases", String(skipped));
    reply.header("content-disposition", `attachment; filename="golden-set-${dataset.id}.json"`);
    return file;
  });

  app.post<{ Params: { id: string }; Body: unknown }>(
    "/api/agents/:id/golden-sets/import",
    { bodyLimit: deps.maxFileBytes + 64 * 1024, onRequest: authenticateImport },
    async (request, reply) => {
      const user = importUsers.get(request);
      if (!user) {
        reply.code(401);
        return { error: "Authentication required" };
      }
      if (jsonDepthExceeds((request.body as { file?: unknown } | null)?.file ?? null, GOLDEN_SET_FILE_MAX_DEPTH)) {
        reply.code(400);
        return { error: `The file is nested deeper than ${GOLDEN_SET_FILE_MAX_DEPTH} levels.` };
      }
      const body = goldenSetAgentImportRequestSchema.safeParse(request.body ?? {});
      if (!body.success) {
        reply.code(400);
        return { error: firstIssue(body.error), details: body.error.issues };
      }
      // The target comes first: someone who cannot write it learns nothing about the file.
      const access = await subjects.agent(user, request.params.id, "workflow:write");
      if (!access.ok) return deny(reply, access);
      const agent = access.agent;
      if (goldenSetFileSubject(body.data.file) === "workflow") {
        reply.code(400);
        return { error: WRONG_SUBJECT_WORKFLOW_FILE, code: "wrong_subject" };
      }
      const header = goldenSetFileAgentHeaderSchema.safeParse(body.data.file);
      if (!header.success) {
        reply.code(400);
        return { error: `Not a valid l2m.golden-set file for an agent (${firstIssue(header.error)})`, details: header.error.issues.slice(0, 20) };
      }
      const maxCases = Math.min(deps.maxCases, GOLDEN_SET_FILE_MAX_CASES);
      if (header.data.cases.length > maxCases) {
        reply.code(413);
        return { error: `The file has ${header.data.cases.length} cases; at most ${maxCases} can be imported.` };
      }
      const scrubber = await recordings.scrubber();
      const redactedKeys = new Map<string, string>();
      const { cases: rawCases, signature: rawSignature, ...headerFields } = header.data;
      const fileHeader = recordings.scrubFileValue(headerFields, scrubber, redactedKeys);
      const mismatch = fileHeader.agent.id !== agent.id;
      if (mismatch && !body.data.allowAgentMismatch) {
        reply.code(409);
        return {
          error: `The file was exported from agent ${fileHeader.agent.id}, not ${agent.id}. Set allowAgentMismatch (CLI: --allow-other-agent) to import it anyway.`,
          code: "agent_mismatch"
        };
      }

      const warnings: string[] = [];
      let signature: "verified" | "unverified" | "absent" = "absent";
      if (rawSignature) {
        const bytes = goldenSetSignedBytes(body.data.file as Record<string, unknown>, rawSignature.keyId, rawSignature.signedAt);
        signature = (await deps.signing.verify(rawSignature.keyId, bytes, rawSignature.signature)) ? "verified" : "unverified";
        if (signature === "unverified") {
          warnings.push(
            `The file is signed with key ${rawSignature.keyId.slice(0, 16)}, which this deployment cannot verify. Everything in it was scrubbed and checked on import as for any file; verify the signature with 'l2m golden verify' and the exporting deployment's public key.`
          );
        }
      }

      // Validation, scrub and serialise, case by case, outside the transaction.
      const caseLimit = Math.min(deps.maxCaseBytes, GOLDEN_SET_CASE_MAX_BYTES);
      const now = deps.now?.() ?? new Date();
      const targets = await projectTargets(agent.projectId);
      const remapNotes = newRemapNotes();
      let expectFailure = 0;
      const prepared: Array<{ name: string; recording: PreparedImport; scorers: EvalScorerSpec[] | undefined }> = [];
      let droppedJudgeSecrets = 0;
      let total = jsonBytes({ ...fileHeader, cases: [] });
      try {
        for (const [index, rawCase] of rawCases.entries()) {
          await yieldToEventLoop();
          const parsedCase = goldenSetFileAgentCaseSchema.safeParse(rawCase);
          if (!parsedCase.success) {
            const issue = parsedCase.error.issues[0];
            const where = ["cases", index, ...(issue?.path ?? [])].join(".");
            reply.code(400);
            return { error: `Not a valid l2m.golden-set file for an agent (${where}: ${issue?.message ?? "invalid"})`, details: parsedCase.error.issues.slice(0, 20) };
          }
          const original = parsedCase.data;
          const caseName = recordings.scrubFileValue(original.name, scrubber, redactedKeys);
          const size = jsonBytes(original);
          if (size > caseLimit) {
            reply.code(413);
            return { error: `Case ${index + 1} (${caseName}) is ${size} bytes; a case can be at most ${caseLimit} bytes.` };
          }
          total += size;
          if (total > deps.maxFileBytes) {
            reply.code(413);
            return { error: `The file is over ${deps.maxFileBytes} bytes (GOLDEN_SET_IMPORT_MAX_BYTES).` };
          }
          // The generic deep scrub of the whole case, then the recording-time scrub of each part.
          const scrubbedRecording = scrubAgentFileRecording(recordings, original.recording, scrubber, redactedKeys);
          const recording = prepareAgentImport(
            recordings,
            {
              agentId: agent.id,
              projectId: agent.projectId,
              name: scrubbedRecording.name,
              sourceAgentId: fileHeader.agent.id,
              maxBytes: deps.maxCaseBytes,
              now,
              original: original.recording,
              targets,
              notes: remapNotes
            },
            scrubbedRecording,
            scrubber
          );
          const { scorers, dropped } = withoutJudgeSecret(original.scorers ? recordings.scrubFileValue(original.scorers, scrubber, redactedKeys) : undefined);
          droppedJudgeSecrets += dropped;
          if (recording.expectsFailure) expectFailure += 1;
          prepared.push({ name: caseName, recording, scorers });
        }
      } catch (error) {
        if (error instanceof ReplayRecordingError) {
          reply.code(RECORDING_ERROR_STATUS[error.code]);
          return { error: error.message, code: error.code };
        }
        throw error;
      }

      // A case that expects the agent to fail is imported on purpose only, as saving a failed run is.
      if (expectFailure > 0 && !body.data.allowFailed) {
        reply.code(409);
        return {
          error: `${expectFailure} case${expectFailure === 1 ? " expects" : "s expect"} the agent to fail. Import with allowFailed (CLI: --allow-failed) to keep ${expectFailure === 1 ? "it" : "them"}: replays then expect the same failure.`,
          code: "run_failed"
        };
      }
      const name = await freeSetName(agent.id, body.data.name === undefined ? fileHeader.name : recordings.scrubFileValue(body.data.name, scrubber, redactedKeys), now);
      const datasetId = `ds_${randomUUID()}`;
      // Inserts only, in one transaction: a refused case (the agent's golden-run count, the deployment's bytes) leaves nothing behind.
      const outcome = await store.importGoldenSet({
        dataset: {
          id: datasetId,
          name,
          ...(fileHeader.description ? { description: fileHeader.description } : {}),
          projectId: agent.projectId,
          agentId: agent.id,
          createdBy: user.email
        },
        cases: prepared.map(({ name: caseName, recording, scorers }) => ({
          recording: { ...recording.row, createdBy: user.email },
          fixture: {
            id: `fix_${randomUUID()}`,
            name: caseName,
            input: recording.input ?? null,
            ...(scorers && scorers.length > 0 ? { scorers: scorers as unknown as Array<Record<string, unknown>> } : {})
          }
        })),
        limits: recordings.limits
      });
      if ("refused" in outcome) {
        reply.code(409);
        return { error: agentRefusal(outcome.refused), code: "limit" };
      }
      if (mismatch) {
        warnings.push(`The file was exported from agent ${fileHeader.agent.id} (${fileHeader.agent.name || "unnamed"}); its cases were imported into ${agent.id} as asked.`);
      }
      if (droppedJudgeSecrets > 0) {
        warnings.push(`${droppedJudgeSecrets} judge scorer${droppedJudgeSecrets === 1 ? "" : "s"} lost the credential reference: agent replay jobs use the server's judge settings.`);
      }
      warnings.push(...remapWarnings(remapNotes));
      if (expectFailure > 0) {
        warnings.push(`${expectFailure} case${expectFailure === 1 ? " expects" : "s expect"} the agent to fail: ${expectFailure === 1 ? "its" : "their"} replays pass only when the agent fails the same way.`);
      }
      const dataset = await store.getEvalDataset(datasetId);
      await deps.audit(request, user, {
        eventType: "agent.golden_set.imported",
        category: "workflow",
        action: "create",
        resourceType: "golden_set",
        resourceId: datasetId,
        projectId: agent.projectId,
        metadata: {
          datasetId,
          agentId: agent.id,
          sourceAgentId: fileHeader.agent.id,
          agentMismatch: mismatch,
          cases: prepared.length,
          expectFailure,
          remappedServers: remapNotes.remapped.size,
          unmatchedServers: remapNotes.unmatched.size,
          signature,
          ...(rawSignature ? { keyId: rawSignature.keyId } : {}),
          warnings: warnings.length
        }
      });
      reply.code(201);
      return { dataset, imported: prepared.length, skipped: 0, warnings };
    }
  );
}
