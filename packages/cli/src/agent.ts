/**
 * v86 — `l2m agent record`, `l2m agent replay` and `l2m agent status`: regression checks for an agent that runs
 * outside L2M (any language or framework), which calls its tools through the L2M MCP gateway.
 *
 *   l2m agent record --agent <id> [--input <file>] -- <command...>
 *       Opens a record run, runs the command once and ends the run with its exit code and output. Save the run as a
 *       golden run in the UI (Agents, the run, "Save as golden") or with POST /api/agent-runs/<run>/golden.
 *   l2m agent replay --set <goldenSetId> [--mcp strict|lenient] [--repeats N] [--aggregate all|majority|any]
 *                    [--junit <file>] [--timeout <seconds>] [--max-cost <usd>] -- <command...>
 *       Starts a replay job: the server opens one replay run per case (and repeat), the CLI runs the command once per
 *       run, ends it, then waits for the job's verdict. The gateway answers the agent's tool calls from each case's
 *       golden run, never from the live servers.
 *   l2m agent status <jobId> [--junit <file>]
 *
 * Each run of the command gets, in its environment:
 *   L2M_MCP_URL        the gateway (`<api>/mcp/<toolset>` with --toolset, else `<api>/mcp`)
 *   L2M_MCP_TOKEN      the run's token: use it as the bearer token of the gateway client
 *   L2M_RUN_ID         the run id
 *   L2M_RUN_INPUT_FILE a file holding the run's input as JSON (removed afterwards)
 * and the input on stdin. L2M_API_KEY is not passed on. The command's stdout (at most 1 MiB, parsed as JSON when it is
 * JSON) is the run's output; its stderr goes to the CLI's stderr. Tokens and keys are never printed.
 *
 * Exit codes: replay and status as `l2m replay run --set` (0 every case passed, 1 a case failed, 2 usage or flags the
 * API refuses, 4 inconclusive: a case could not be judged, the job did not complete, or a request failed). record: 0
 * the run was recorded and the command exited 0, 1 the command failed (the run is still recorded) or a request
 * failed, 2 usage.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AGENT_REPLAY_TIMEOUT_MAX_SECONDS, REPLAY_AGGREGATE_RULES, REPLAY_MCP_MODES, REPLAY_REPEATS_MAX, type AgentReplayRunTicket } from "@ai-orchestrator/shared";
import { apiGetWithRetry, apiRequest, apiTarget, cleanServerText, isObject, readJsonFile, RequestError, write, type ApiTarget, type CliIo } from "./api";
import { oneFlag, UsageError, type CommandFlags, type ParsedArgs } from "./args";
import { jobExitCode, rejectedMessage, writeJunit, type JobView } from "./replay-job";

const EXIT_OK = 0;
const EXIT_FAILED = 1;
const EXIT_USAGE = 2;
const EXIT_INCOMPLETE = 4;

/** The most of a command's stdout kept as the run's output. */
export const AGENT_OUTPUT_MAX_BYTES = 1024 * 1024;
/** The exit code a run gets when the command outlived --timeout (as `timeout(1)`). */
export const AGENT_TIMEOUT_EXIT_CODE = 124;
/** The exit code a run gets when the command could not be started (as a shell). */
export const AGENT_SPAWN_EXIT_CODE = 127;

const DEFAULT_RUN_TIMEOUT_S = 600;
const JOB_POLL_MS = 1_000;
/** How long the CLI waits for the verdict once every run has ended (the server scores as runs end). */
const VERDICT_WAIT_MS = 120_000;

const API = ["api-url", "api-key"];

export const AGENT_COMMANDS: Record<string, CommandFlags> = {
  "agent record": { values: [...API, "agent", "input", "label", "client", "toolset", "timeout"], booleans: ["json"] },
  "agent replay": { values: [...API, "set", "mcp", "repeats", "aggregate", "junit", "timeout", "max-cost", "label", "client", "toolset"], booleans: ["json"] },
  "agent status": { values: [...API, "junit"], booleans: ["json"] }
};

export interface AgentRunResult {
  exitCode: number;
  output: unknown;
  error?: string;
  truncated: boolean;
}

const sleeper = (io: CliIo) => io.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

function runTimeoutSeconds(args: ParsedArgs): number {
  const flag = oneFlag(args, "timeout");
  if (flag === undefined) return DEFAULT_RUN_TIMEOUT_S;
  const value = Number(flag);
  if (!Number.isInteger(value) || value <= 0 || value > AGENT_REPLAY_TIMEOUT_MAX_SECONDS) throw new UsageError(`--timeout must be a whole number of seconds from 1 to ${AGENT_REPLAY_TIMEOUT_MAX_SECONDS}`);
  return value;
}

function needCommand(command: string[], name: string): void {
  if (command.length === 0 || !command[0]) throw new UsageError(`l2m ${name} needs the agent's command after --, for example: l2m ${name} ... -- python agent.py`);
}

/** stdout as the run's output: JSON when it parses, else the text (trailing newline dropped); null when empty. */
export function outputOf(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return text.replace(/\r?\n$/, "");
  }
}

/**
 * Runs the agent's command once for a run: the environment carries the gateway URL, the run token and the input
 * file; the input goes on stdin. Never throws for the command's own failures: they become the exit code and error.
 */
export async function runAgentCommand(
  command: string[],
  context: { io: CliIo; mcpUrl: string; token: string; runId: string; input: unknown; timeoutS: number }
): Promise<AgentRunResult> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "l2m-agent-run-"));
  const inputFile = path.join(dir, "input.json");
  const inputText = JSON.stringify(context.input ?? null);
  fs.writeFileSync(inputFile, inputText, { mode: 0o600 });
  // The user's API key stays with the CLI: the agent gets only its run token.
  const { L2M_API_KEY: _key, ...inherited } = context.io.env;
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(inherited)) if (typeof value === "string") env[name] = value;
  Object.assign(env, { L2M_MCP_URL: context.mcpUrl, L2M_MCP_TOKEN: context.token, L2M_RUN_ID: context.runId, L2M_RUN_INPUT_FILE: inputFile });
  try {
    return await new Promise<AgentRunResult>((resolve) => {
      const chunks: Buffer[] = [];
      let kept = 0;
      let truncated = false;
      let timedOut = false;
      let settled = false;
      const finish = (result: AgentRunResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };
      const child = spawn(command[0]!, command.slice(1), { env, stdio: ["pipe", "pipe", "pipe"] });
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGTERM");
        setTimeout(() => child.kill("SIGKILL"), 5_000).unref();
      }, context.timeoutS * 1000);
      child.on("error", (error) => finish({ exitCode: AGENT_SPAWN_EXIT_CODE, output: null, error: `The command could not start: ${error.message}`, truncated: false }));
      child.stdout.on("data", (chunk: Buffer) => {
        const room = AGENT_OUTPUT_MAX_BYTES - kept;
        if (room <= 0) {
          truncated = true;
          return;
        }
        if (chunk.length > room) truncated = true;
        const part = chunk.subarray(0, room);
        chunks.push(part);
        kept += part.length;
      });
      child.stderr.on("data", (chunk: Buffer) => context.io.stderr.write(chunk));
      child.stdin.on("error", () => undefined);
      child.stdin.end(inputText);
      child.on("close", (code, signal) => {
        const text = Buffer.concat(chunks).toString("utf8");
        if (timedOut) {
          finish({ exitCode: AGENT_TIMEOUT_EXIT_CODE, output: outputOf(text), error: `The command ran longer than ${context.timeoutS} s and was stopped.`, truncated });
          return;
        }
        const exitCode = typeof code === "number" ? code : 128 + (signal ? (os.constants.signals[signal] ?? 0) : 0);
        finish({
          exitCode,
          // Cut JSON would not parse: a cut output is kept as text.
          output: truncated ? text : outputOf(text),
          ...(signal ? { error: `The command was stopped by ${signal}.` } : {}),
          truncated
        });
      });
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function mcpUrlOf(target: ApiTarget, args: ParsedArgs): string {
  const toolset = oneFlag(args, "toolset");
  return toolset ? `${target.url}/mcp/${encodeURIComponent(toolset)}` : `${target.url}/mcp`;
}

async function endRun(target: ApiTarget, runId: string, result: AgentRunResult): Promise<unknown> {
  return await apiRequest<unknown>(target, "POST", `/api/agent-runs/${encodeURIComponent(runId)}/end`, {
    exitCode: result.exitCode,
    ...(result.output !== null && result.output !== undefined ? { output: result.output } : {}),
    ...(result.error ? { error: result.error.slice(0, 4000) } : {})
  });
}

// --- record --------------------------------------------------------------------

export async function runAgentRecord(args: ParsedArgs, io: CliIo, command: string[]): Promise<number> {
  const agentId = oneFlag(args, "agent");
  if (!agentId) throw new UsageError("l2m agent record needs --agent <id>");
  needCommand(command, "agent record");
  const timeoutS = runTimeoutSeconds(args);
  const inputFile = oneFlag(args, "input");
  const input = inputFile ? readJsonFile(inputFile) : undefined;
  const label = oneFlag(args, "label");
  const clientId = oneFlag(args, "client");
  const target = apiTarget(args, io);
  let started: { run?: { id?: unknown }; token?: unknown };
  try {
    started = await apiRequest(target, "POST", `/api/agents/${encodeURIComponent(agentId)}/runs`, {
      ...(input !== undefined ? { input } : {}),
      ...(label ? { label } : {}),
      ...(clientId ? { clientId } : {})
    });
  } catch (error) {
    if (error instanceof RequestError) {
      write(io.stderr, `l2m: ${error.status === 400 ? rejectedMessage(error) : cleanServerText(error.message)}`);
      return error.status === 400 ? EXIT_USAGE : EXIT_FAILED;
    }
    throw error;
  }
  const runId = typeof started?.run?.id === "string" ? started.run.id : null;
  const token = typeof started?.token === "string" ? started.token : null;
  if (!runId || !token) {
    write(io.stderr, "l2m: the API's answer is not a run (is the CLI the same version as the API?)");
    return EXIT_FAILED;
  }
  const result = await runAgentCommand(command, { io, mcpUrl: mcpUrlOf(target, args), token, runId, input: input ?? null, timeoutS });
  let ended: unknown;
  try {
    ended = await endRun(target, runId, result);
  } catch (error) {
    if (error instanceof RequestError) {
      write(io.stderr, `l2m: the run ${cleanServerText(runId)} could not be ended: ${cleanServerText(error.message)}`);
      return EXIT_FAILED;
    }
    throw error;
  }
  const detail = isObject(ended) ? ended : {};
  if (args.booleans.has("json")) {
    io.stdout.write(`${JSON.stringify({ runId, status: detail.status ?? null, exitCode: result.exitCode, toolCalls: detail.toolCalls ?? null, truncatedOutput: result.truncated }, null, 2)}\n`);
  } else {
    const lines = [
      `Recorded agent run ${cleanServerText(runId)}: ${cleanServerText(detail.status ?? "ended")} (exit code ${result.exitCode}${typeof detail.toolCalls === "number" ? `, ${detail.toolCalls} tool call${detail.toolCalls === 1 ? "" : "s"}` : ""})`
    ];
    if (result.error) lines.push(`  ${cleanServerText(result.error)}`);
    if (result.truncated) lines.push(`  the output was cut at ${AGENT_OUTPUT_MAX_BYTES} bytes`);
    lines.push(`  Save it as a golden run in Agents > runs > Save as golden, or POST /api/agent-runs/${cleanServerText(runId)}/golden.`);
    write(io.stdout, lines.join("\n"));
  }
  return result.exitCode === 0 ? EXIT_OK : EXIT_FAILED;
}

// --- replay --------------------------------------------------------------------

function enumFlag<T extends string>(args: ParsedArgs, flag: string, allowed: readonly T[]): T | undefined {
  const value = oneFlag(args, flag);
  if (value === undefined) return undefined;
  if (!(allowed as readonly string[]).includes(value)) throw new UsageError(`--${flag} must be one of ${allowed.join(", ")}`);
  return value as T;
}

export function agentJobBody(args: ParsedArgs): Record<string, unknown> {
  const repeatsFlag = oneFlag(args, "repeats");
  let repeats: number | undefined;
  if (repeatsFlag !== undefined) {
    repeats = Number(repeatsFlag);
    if (!Number.isInteger(repeats) || repeats < 1 || repeats > REPLAY_REPEATS_MAX) throw new UsageError(`--repeats must be a whole number from 1 to ${REPLAY_REPEATS_MAX}`);
  }
  const maxCostFlag = oneFlag(args, "max-cost");
  let maxCostUsd: number | undefined;
  if (maxCostFlag !== undefined) {
    maxCostUsd = Number(maxCostFlag);
    if (!Number.isFinite(maxCostUsd) || maxCostUsd < 0) throw new UsageError("--max-cost must be a number of USD, 0 or more");
  }
  const mcpMode = enumFlag(args, "mcp", REPLAY_MCP_MODES);
  const aggregate = enumFlag(args, "aggregate", REPLAY_AGGREGATE_RULES);
  const label = oneFlag(args, "label");
  const clientId = oneFlag(args, "client");
  return {
    ...(mcpMode ? { mcpMode } : {}),
    ...(repeats !== undefined ? { repeats } : {}),
    ...(aggregate ? { aggregate } : {}),
    ...(maxCostUsd !== undefined ? { maxCostUsd } : {}),
    timeoutSeconds: runTimeoutSeconds(args),
    ...(label ? { label } : {}),
    ...(clientId ? { clientId } : {})
  };
}

const isJobView = (value: unknown): value is JobView => isObject(value) && typeof value.id === "string" && typeof value.status === "string";

async function pollAgentJob(target: ApiTarget, io: CliIo, jobId: string): Promise<JobView> {
  const polled = await apiGetWithRetry<{ run?: unknown }>(target, `/api/agent-replay-jobs/${encodeURIComponent(jobId)}`, { sleep: sleeper(io) });
  if (!isJobView(polled?.run)) throw new RequestError("the API's answer is not a replay job");
  return polled.run;
}

export function formatAgentJob(run: JobView, code: number): string {
  const verdict = code === EXIT_OK ? "PASS" : code === EXIT_FAILED ? "FAIL" : "INCONCLUSIVE";
  const lines = [`Agent replay job ${cleanServerText(run.id)}${run.workflowName ? ` for ${cleanServerText(run.workflowName)}` : ""}: ${verdict} (${cleanServerText(run.status)})`];
  const summary = run.summary;
  if (summary) {
    lines.push(`  ${summary.pass} passed, ${summary.fail} failed, ${summary.error} inconclusive${summary.skipped ? `, ${summary.skipped} skipped` : ""} of ${summary.total}${summary.flaky ? `; ${summary.flaky} flaky` : ""}`);
  } else if (run.progress) {
    lines.push(`  ${run.progress.done} of ${run.progress.total} cases done`);
  }
  if (run.error) lines.push(`  ${cleanServerText(run.error)}`);
  for (const result of (run.results ?? []) as Array<NonNullable<JobView["results"]>[number] & { agent?: { goldenToolSequence?: unknown; attempts?: unknown } | null }>) {
    if (result.status === "pass") continue;
    lines.push(`  ${cleanServerText(result.status)} ${cleanServerText(result.fixtureName ?? result.fixtureId)}${result.error ? `: ${cleanServerText(result.error)}` : ""}`);
    for (const detail of (result.score?.details ?? []).filter((entry) => !entry.pass)) lines.push(`    - ${cleanServerText(detail.type)}: ${cleanServerText(detail.reason)}`);
    const golden = Array.isArray(result.agent?.goldenToolSequence) ? result.agent.goldenToolSequence.map(String) : null;
    const attempts = Array.isArray(result.agent?.attempts) ? (result.agent.attempts as Array<{ toolSequence?: unknown }>) : [];
    const last = attempts.length > 0 && Array.isArray(attempts[attempts.length - 1]!.toolSequence) ? (attempts[attempts.length - 1]!.toolSequence as unknown[]).map(String) : null;
    if (golden && last && golden.join(",") !== last.join(",")) {
      lines.push(`    golden:  ${cleanServerText(golden.join(" > ") || "(no tool calls)")}`);
      lines.push(`    this run: ${cleanServerText(last.join(" > ") || "(no tool calls)")}`);
    }
  }
  return lines.join("\n");
}

function conclude(args: ParsedArgs, io: CliIo, run: JobView): number {
  const code = jobExitCode(run);
  if (args.booleans.has("json")) io.stdout.write(`${JSON.stringify({ ...run, exitCode: code }, null, 2)}\n`);
  else write(io.stdout, formatAgentJob(run, code));
  writeJunit(args, io, run, null);
  return code;
}

function failed(args: ParsedArgs, io: CliIo, error: RequestError, run: JobView | null): number {
  if (error.status === 400 && !run) {
    write(io.stderr, `l2m: ${rejectedMessage(error)}`);
    return EXIT_USAGE;
  }
  write(io.stderr, `l2m: agent replay is inconclusive: ${cleanServerText(error.message)}`);
  writeJunit(args, io, run, cleanServerText(error.message));
  return EXIT_INCOMPLETE;
}

export async function runAgentReplay(args: ParsedArgs, io: CliIo, command: string[]): Promise<number> {
  const setId = oneFlag(args, "set");
  if (!setId) throw new UsageError("l2m agent replay needs --set <goldenSetId>");
  needCommand(command, "agent replay");
  const body = agentJobBody(args);
  const timeoutS = runTimeoutSeconds(args);
  const target = apiTarget(args, io);
  const mcpUrl = mcpUrlOf(target, args);
  const sleep = sleeper(io);
  let run: JobView | null = null;
  try {
    const started = await apiRequest<{ job?: unknown; runs?: unknown }>(target, "POST", `/api/agent-golden-sets/${encodeURIComponent(setId)}/replay-jobs`, body);
    if (!isJobView(started?.job) || !Array.isArray(started.runs)) {
      write(io.stderr, "l2m: agent replay is inconclusive: the API's answer is not a replay job (is the CLI the same version as the API?)");
      writeJunit(args, io, null, "the API's answer is not a replay job");
      return EXIT_INCOMPLETE;
    }
    run = started.job;
    const tickets = started.runs as AgentReplayRunTicket[];
    write(io.stderr, `l2m: replay job ${cleanServerText(run.id)}: ${tickets.length} run${tickets.length === 1 ? "" : "s"} of the agent`);
    for (const [index, ticket] of tickets.entries()) {
      // A job canceled or stopped on its budget runs nothing more.
      if (index > 0) {
        run = await pollAgentJob(target, io, run.id);
        if (run.status !== "queued" && run.status !== "running") break;
      }
      write(io.stderr, `l2m: case ${cleanServerText(ticket.caseName)}${ticket.repeatIndex > 0 ? ` (repeat ${ticket.repeatIndex + 1})` : ""}`);
      const result = await runAgentCommand(command, { io, mcpUrl, token: ticket.token, runId: ticket.run.id, input: ticket.input, timeoutS });
      try {
        await endRun(target, ticket.run.id, result);
      } catch (error) {
        // A run the server already ended (the job was canceled meanwhile) is not a failure of the CLI.
        if (!(error instanceof RequestError && error.status === 409)) throw error;
      }
    }
    const deadline = Date.now() + VERDICT_WAIT_MS;
    run = await pollAgentJob(target, io, run.id);
    while (run.status === "queued" || run.status === "running") {
      if (Date.now() >= deadline) {
        const message = `agent replay job ${run.id} is still ${run.status}; follow it with: l2m agent status ${run.id}`;
        write(io.stderr, `l2m: ${cleanServerText(message)}`);
        writeJunit(args, io, run, message);
        return EXIT_INCOMPLETE;
      }
      await sleep(JOB_POLL_MS);
      run = await pollAgentJob(target, io, run.id);
    }
  } catch (error) {
    if (error instanceof RequestError) return failed(args, io, error, run);
    throw error;
  }
  return conclude(args, io, run);
}

// --- status --------------------------------------------------------------------

export async function runAgentStatus(args: ParsedArgs, io: CliIo): Promise<number> {
  const [, , jobId, extra] = args.positionals;
  if (!jobId || extra) throw new UsageError("l2m agent status needs exactly one replay job id");
  const target = apiTarget(args, io);
  let run: JobView;
  try {
    run = await pollAgentJob(target, io, jobId);
  } catch (error) {
    if (error instanceof RequestError) {
      write(io.stderr, `l2m: agent replay job status could not be read: ${cleanServerText(error.message)}`);
      writeJunit(args, io, null, cleanServerText(error.message));
      return EXIT_INCOMPLETE;
    }
    throw error;
  }
  if (run.status === "queued" || run.status === "running") {
    if (args.booleans.has("json")) io.stdout.write(`${JSON.stringify({ ...run, exitCode: EXIT_INCOMPLETE }, null, 2)}\n`);
    else write(io.stdout, formatAgentJob(run, EXIT_INCOMPLETE));
    writeJunit(args, io, run, `the agent replay job is ${run.status}`);
    return EXIT_INCOMPLETE;
  }
  return conclude(args, io, run);
}

export async function runAgentCommandLine(name: string, args: ParsedArgs, io: CliIo, command: string[]): Promise<number> {
  if (name === "agent record") return await runAgentRecord(args, io, command);
  if (name === "agent replay") return await runAgentReplay(args, io, command);
  if (command.length > 0) throw new UsageError("l2m agent status takes no command after --");
  return await runAgentStatus(args, io);
}
