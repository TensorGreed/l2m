/**
 * `l2m golden export|import|verify`: golden-set files (`l2m.golden-set`,
 * packages/shared golden-set-file.ts): version 1 for a workflow's golden set,
 * version 2 for an external agent's. Signing is the same for both.
 *
 * Agents: `export <setId> --agent <agentId>` exports an agent's set (without
 * `--agent`, a set id the workflow export does not know is tried as an
 * agent's set). `import <file>` reads the version from the file: a version 2
 * file goes into `--agent <id>`, by default the agent the file names; a
 * version 1 file needs `--workflow <id>`. A file of one kind is never imported
 * into the other (exit 2). `--allow-failed` imports agent cases that expect
 * the agent to fail (refused with 409 otherwise, as saving such a run is).
 *
 * Exit codes: 0 ok, 1 a request failed or a signature did not verify (also
 * an import of another workflow's or agent's file without
 * --allow-other-workflow / --allow-other-agent, 409), 2 usage (also a file or
 * flags the API rejects with 400), 3 `verify` found a consistent signature
 * but no trusted public key was given.
 *
 * Exported files are written with mode 0600 and never through a symlink.
 * Export and import give up after 300 s.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import {
  goldenSetFileAnySchema,
  goldenSetSignedBytes,
  isAgentGoldenSetFile,
  type GoldenSetFileAny
} from "@ai-orchestrator/shared";
import { apiCall, apiTarget, cleanServerText, isObject, readJsonFile, replyError, RequestError, write, writePrivateFile, type CliIo } from "./api";
import { oneFlag, UsageError, type ParsedArgs } from "./args";
import { keyIdForPublicKey, parsePublicKeyInput, PublicKeyInputError } from "./audit-verify";

const EXIT_OK = 0;
const EXIT_FAILED = 1;
const EXIT_USAGE = 2;
const EXIT_SIGNER_UNVERIFIED = 3;

/** Export and import move whole files and the server scrubs every case: they get longer than other requests. */
const GOLDEN_REQUEST_TIMEOUT_MS = 300_000;

/** Refuse to read files larger than this into memory. */
const MAX_FILE_BYTES = 1024 * 1024 * 1024;

const SPKI_ED25519_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

export interface GoldenVerifyCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface GoldenVerifyResult {
  ok: boolean;
  status: "pass" | "fail" | "signer_unverified";
  keyId: string | null;
  signedAt: string | null;
  keySource: "provided" | "file" | null;
  /** What the file is a golden set of (null when it is not a valid file). */
  subject: "workflow" | "agent" | null;
  cases: number;
  checks: GoldenVerifyCheck[];
  warnings: string[];
}

export const GOLDEN_EMBEDDED_KEY_WARNING =
  "SIGNER NOT VERIFIED: no --public-key was given, so the signature was checked against the key inside the file. " +
  "That only shows the file is internally consistent: anyone who edits a file can re-sign it with their own key. Pass the deployment's public key.";

/** Checks the signature of a golden-set file against a public key obtained from the deployment, or only for consistency. */
export function verifyGoldenSetFile(raw: unknown, options: { publicKey?: Uint8Array; trustEmbeddedKey?: boolean } = {}): GoldenVerifyResult {
  const checks: GoldenVerifyCheck[] = [];
  const warnings: string[] = [];
  const result = (status: GoldenVerifyResult["status"], extra: Partial<GoldenVerifyResult> = {}): GoldenVerifyResult => ({
    ok: status === "pass",
    status,
    keyId: null,
    signedAt: null,
    keySource: null,
    subject: null,
    cases: 0,
    checks,
    warnings,
    ...extra
  });
  const parsed = parseGoldenFile(raw);
  if (!parsed.ok) {
    checks.push({ name: "format", ok: false, detail: `not a valid l2m.golden-set file (${parsed.problem})` });
    return result("fail");
  }
  const file = parsed.file;
  const subject: GoldenVerifyResult["subject"] = isAgentGoldenSetFile(file) ? "agent" : "workflow";
  const of = isAgentGoldenSetFile(file) ? `agent ${file.agent.id}` : `workflow ${file.workflow.id}`;
  checks.push({ name: "format", ok: true, detail: `l2m.golden-set v${file.version} (${of}), ${file.cases.length} case${file.cases.length === 1 ? "" : "s"}` });
  const signature = file.signature;
  if (!signature) {
    checks.push({ name: "signature", ok: false, detail: "the file is not signed" });
    return result("fail", { subject, cases: file.cases.length });
  }
  const base = { keyId: signature.keyId, signedAt: signature.signedAt, subject, cases: file.cases.length };
  let embedded: Buffer;
  try {
    embedded = Buffer.from(signature.publicKey, "base64");
    if (embedded.length !== 32) throw new Error("not 32 bytes");
  } catch {
    checks.push({ name: "signature", ok: false, detail: "the embedded public key is not a 32-byte Ed25519 key" });
    return result("fail", base);
  }
  const idMatches = keyIdForPublicKey(embedded) === signature.keyId;
  checks.push({ name: "key id", ok: idMatches, detail: idMatches ? `key ${signature.keyId} matches the embedded public key` : "the key id does not match the embedded public key" });
  if (!idMatches) return result("fail", base);
  const key = options.publicKey ?? embedded;
  if (options.publicKey && keyIdForPublicKey(options.publicKey) !== signature.keyId) {
    checks.push({ name: "signer", ok: false, detail: `the file was signed with key ${signature.keyId}, not the key given (${keyIdForPublicKey(options.publicKey)})` });
    return result("fail", { ...base, keySource: "provided" });
  }
  let valid = false;
  try {
    valid = crypto.verify(
      null,
      Buffer.from(goldenSetSignedBytes(raw as Record<string, unknown>, signature.keyId, signature.signedAt)),
      crypto.createPublicKey({ key: Buffer.concat([SPKI_ED25519_PREFIX, Buffer.from(key)]), format: "der", type: "spki" }),
      Buffer.from(signature.signature, "base64")
    );
  } catch {
    valid = false;
  }
  checks.push({ name: "signature", ok: valid, detail: valid ? "the Ed25519 signature covers the file as it is" : "the signature does not match the file: it was changed after signing" });
  if (!valid) return result("fail", { ...base, keySource: options.publicKey ? "provided" : "file" });
  if (options.publicKey) return result("pass", { ...base, keySource: "provided" });
  if (options.trustEmbeddedKey) return result("pass", { ...base, keySource: "file" });
  warnings.push(GOLDEN_EMBEDDED_KEY_WARNING);
  return result("signer_unverified", { ...base, keySource: "file" });
}

/**
 * A golden-set file of either version. The version picks the schema, so a
 * problem is reported against the file's own version (a union would report
 * the first version's problems for a version 2 file).
 */
export function parseGoldenFile(raw: unknown): { ok: true; file: GoldenSetFileAny } | { ok: false; problem: string } {
  const parsed = goldenSetFileAnySchema.safeParse(raw);
  if (parsed.success) return { ok: true, file: parsed.data };
  const version = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>).version : undefined;
  // Each union member's own issues: report those of the member the file's version names, else the first.
  const branches = parsed.error.issues.flatMap((issue) => ("errors" in issue && Array.isArray(issue.errors) ? (issue.errors as Array<Array<{ path?: PropertyKey[]; message: string }>>) : []));
  const issues = (version === 2 ? branches[1] : branches[0]) ?? parsed.error.issues;
  const issue = issues[0];
  return { ok: false, problem: `${(issue?.path ?? []).map(String).join(".") || "root"}: ${issue?.message ?? "invalid"}` };
}

function formatVerify(result: GoldenVerifyResult, file: string): string {
  const lines = [`${result.status === "pass" ? "PASS" : result.status === "fail" ? "FAIL" : "SIGNER NOT VERIFIED"}  ${file}`];
  for (const check of result.checks) lines.push(`  ${check.ok ? "ok  " : "FAIL"} ${check.name}: ${check.detail}`);
  for (const warning of result.warnings) lines.push(`  ${warning}`);
  return lines.join("\n");
}

function publicKeyFlag(args: ParsedArgs): Buffer | undefined {
  const flag = oneFlag(args, "public-key");
  if (flag === undefined) return undefined;
  try {
    return parsePublicKeyInput(flag);
  } catch (error) {
    if (error instanceof PublicKeyInputError) throw new UsageError(error.message);
    throw error;
  }
}

/** A file read as JSON, refusing one too large to read into memory. */
function readFileJson(file: string): unknown {
  try {
    if (fs.statSync(file).size > MAX_FILE_BYTES) throw new UsageError(`${file} is larger than ${MAX_FILE_BYTES} bytes`);
  } catch (error) {
    if (error instanceof UsageError) throw error;
    throw new UsageError(`Cannot read ${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
  return readJsonFile(file);
}

// --- verify ------------------------------------------------------------------

export function runGoldenVerify(args: ParsedArgs, io: CliIo): number {
  const [, , file, extra] = args.positionals;
  if (!file || extra) throw new UsageError("l2m golden verify needs exactly one golden-set file");
  const publicKey = publicKeyFlag(args);
  const trustEmbeddedKey = args.booleans.has("trust-embedded-key");
  if (trustEmbeddedKey && publicKey) throw new UsageError("--trust-embedded-key and --public-key cannot be combined");
  const result = verifyGoldenSetFile(readFileJson(file), { ...(publicKey ? { publicKey } : {}), trustEmbeddedKey });
  if (args.booleans.has("json")) io.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  else write(io.stdout, formatVerify(result, file));
  if (result.status === "fail") return EXIT_FAILED;
  if (result.status === "signer_unverified") return EXIT_SIGNER_UNVERIFIED;
  return EXIT_OK;
}

// --- export ------------------------------------------------------------------

type ExportAttempt = { ok: true; reply: Awaited<ReturnType<typeof apiCall>> } | { ok: false; code: number };

async function exportRequest(target: ReturnType<typeof apiTarget>, path: string, io: CliIo): Promise<ExportAttempt> {
  try {
    return { ok: true, reply: await apiCall(target, "GET", path, undefined, { timeoutMs: GOLDEN_REQUEST_TIMEOUT_MS }) };
  } catch (error) {
    if (error instanceof RequestError) {
      write(io.stderr, `l2m: export failed: ${cleanServerText(error.message)}`);
      return { ok: false, code: EXIT_FAILED };
    }
    throw error;
  }
}

export async function runGoldenExport(args: ParsedArgs, io: CliIo): Promise<number> {
  const [, , datasetId, extra] = args.positionals;
  if (!datasetId || extra) throw new UsageError("l2m golden export needs exactly one golden set id");
  const out = oneFlag(args, "out");
  const sign = args.booleans.has("sign");
  const agentId = oneFlag(args, "agent");
  const target = apiTarget(args, io);
  const query = sign ? "?sign=true" : "";
  const agentPath = `/api/agent-golden-sets/${encodeURIComponent(datasetId)}/export${query}`;
  // --agent: an agent's set. Without it, a workflow's set, else (404) an agent's set with that id.
  let attempt = await exportRequest(target, agentId ? agentPath : `/api/eval/datasets/${encodeURIComponent(datasetId)}/export${query}`, io);
  if (!attempt.ok) return attempt.code;
  if (!agentId && attempt.reply.status === 404) {
    const second = await exportRequest(target, agentPath, io);
    if (!second.ok) return second.code;
    if (second.reply.status !== 404) attempt = second;
  }
  const reply = attempt.reply;
  if (!reply.ok) {
    write(io.stderr, `l2m: export failed with ${reply.status}: ${cleanServerText(replyError(reply))}`);
    return EXIT_FAILED;
  }
  const parsed = goldenSetFileAnySchema.safeParse(reply.body);
  if (!parsed.success) {
    write(io.stderr, "l2m: export failed: the API's answer is not a golden-set file (is the CLI the same version as the API?)");
    return EXIT_FAILED;
  }
  const file = parsed.data;
  if (agentId && (!isAgentGoldenSetFile(file) || file.agent.id !== agentId)) {
    write(io.stderr, `l2m: export failed: golden set ${cleanServerText(datasetId)} is not a golden set of agent ${cleanServerText(agentId)}`);
    return EXIT_FAILED;
  }
  if (sign && !file.signature) {
    write(io.stderr, "l2m: export failed: --sign was asked for but the file came back unsigned");
    return EXIT_FAILED;
  }
  const text = `${JSON.stringify(reply.body, null, 2)}\n`;
  if (out) {
    try {
      writePrivateFile(out, text);
    } catch (error) {
      write(io.stderr, `l2m: cannot write ${out}: ${error instanceof Error ? error.message : String(error)}`);
      return EXIT_FAILED;
    }
  } else {
    io.stdout.write(text);
  }
  const skipped = Number(reply.headers.get("x-l2m-skipped-cases") ?? 0);
  const of = isAgentGoldenSetFile(file) ? ` (agent ${cleanServerText(file.agent.id)})` : "";
  write(
    io.stderr,
    `Exported ${file.cases.length} case${file.cases.length === 1 ? "" : "s"} of '${cleanServerText(file.name)}'${of}${file.signature ? ` (signed, key ${cleanServerText(file.signature.keyId)})` : ""}${out ? ` to ${out}` : ""}` +
      `${skipped > 0 ? `; ${skipped} case${skipped === 1 ? "" : "s"} without a golden run were left out` : ""}`
  );
  return EXIT_OK;
}

// --- import ------------------------------------------------------------------

export async function runGoldenImport(args: ParsedArgs, io: CliIo): Promise<number> {
  const [, , file, extra] = args.positionals;
  if (!file || extra) throw new UsageError("l2m golden import needs exactly one golden-set file");
  const workflowId = oneFlag(args, "workflow");
  const agentFlag = oneFlag(args, "agent");
  if (workflowId && agentFlag) throw new UsageError("--workflow and --agent cannot be combined: a golden set belongs to a workflow or to an agent");
  const raw = readFileJson(file);
  const parsed = parseGoldenFile(raw);
  if (!parsed.ok) throw new UsageError(`${file} is not a valid l2m.golden-set file (${parsed.problem})`);
  const golden = parsed.file;
  const project = oneFlag(args, "project");
  const name = oneFlag(args, "name");
  let path: string;
  let body: Record<string, unknown>;
  let into: string;
  if (isAgentGoldenSetFile(golden)) {
    if (workflowId) throw new UsageError(`${file} is an agent's golden set (version 2): import it with --agent <id>, not --workflow`);
    if (project) throw new UsageError("--project applies to workflow golden sets only: an agent's golden set goes into the agent's project");
    if (args.booleans.has("allow-other-workflow")) throw new UsageError("--allow-other-workflow applies to workflow golden sets; use --allow-other-agent");
    const agentId = agentFlag ?? golden.agent.id;
    path = `/api/agents/${encodeURIComponent(agentId)}/golden-sets/import`;
    body = {
      file: raw,
      ...(name ? { name } : {}),
      ...(args.booleans.has("allow-other-agent") ? { allowAgentMismatch: true } : {}),
      ...(args.booleans.has("allow-failed") ? { allowFailed: true } : {})
    };
    into = `agent ${agentId}`;
  } else {
    if (agentFlag) throw new UsageError(`${file} is a workflow's golden set (version 1): import it with --workflow <id>, not --agent`);
    if (!workflowId) throw new UsageError("l2m golden import needs --workflow <id>, the workflow the cases are imported into");
    if (args.booleans.has("allow-other-agent")) throw new UsageError("--allow-other-agent applies to agent golden sets; use --allow-other-workflow");
    if (args.booleans.has("allow-failed")) throw new UsageError("--allow-failed applies to agent golden sets only");
    path = "/api/eval/datasets/import";
    body = { file: raw, workflowId, ...(project ? { projectId: project } : {}), ...(name ? { name } : {}), ...(args.booleans.has("allow-other-workflow") ? { allowWorkflowMismatch: true } : {}) };
    into = `workflow ${workflowId}`;
  }
  const publicKey = publicKeyFlag(args);
  if (publicKey) {
    const verified = verifyGoldenSetFile(raw, { publicKey });
    if (!verified.ok) {
      write(io.stderr, `l2m: ${file} was not imported: ${formatVerify(verified, file)}`);
      return EXIT_FAILED;
    }
  }
  const target = apiTarget(args, io);
  let reply;
  try {
    reply = await apiCall(target, "POST", path, body, { timeoutMs: GOLDEN_REQUEST_TIMEOUT_MS });
  } catch (error) {
    if (error instanceof RequestError) {
      write(io.stderr, `l2m: import failed: ${cleanServerText(error.message)}`);
      return EXIT_FAILED;
    }
    throw error;
  }
  if (!reply.ok) {
    write(io.stderr, `l2m: import failed with ${reply.status}: ${cleanServerText(replyError(reply))}`);
    // The API rejecting the file or the flags is a usage error; anything else is a failed request.
    return reply.status === 400 ? EXIT_USAGE : EXIT_FAILED;
  }
  const answer = isObject(reply.body) ? reply.body : {};
  const dataset = isObject(answer.dataset) ? answer.dataset : {};
  if (args.booleans.has("json")) io.stdout.write(`${JSON.stringify(answer, null, 2)}\n`);
  else {
    const count = Number(answer.imported ?? 0);
    write(io.stdout, `Imported ${count} case${count === 1 ? "" : "s"} as golden set ${cleanServerText(dataset.id)} (${cleanServerText(dataset.name)}) of ${cleanServerText(into)}.`);
    for (const warning of Array.isArray(answer.warnings) ? answer.warnings : []) write(io.stdout, `  warning: ${cleanServerText(warning)}`);
  }
  return EXIT_OK;
}
