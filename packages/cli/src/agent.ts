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
 *   L2M_MCP_URL        the gateway, `<api>/mcp/<toolset>`: the toolset named with --toolset, else the one toolset of the
 *                      agent's gateway client (a client with none or several needs --toolset: exit 2)
 *   L2M_MCP_TOKEN      the run's token: use it as the bearer token of the gateway client
 *   L2M_RUN_ID         the run id
 *   L2M_RUN_INPUT_FILE a file holding the run's input as JSON (removed afterwards)
 * and the input on stdin. L2M_API_KEY is not passed on. The command's stdout (at most 1 MiB, parsed as JSON when it is
 * JSON) is the run's output; its stderr goes to the CLI's stderr. Tokens and keys are never printed.
 *
 * The command runs in its own process group (POSIX) or process tree (Windows): a timeout, SIGINT or SIGTERM stops
 * it and the processes in its group or tree. On POSIX its own exit stops what it left running in its group; a process
 * that leaves the group (setsid, a daemon) is not stopped. On Windows nothing is stopped after the command exited. A
 * second SIGINT or SIGTERM during cleanup kills the command and exits at once. If the CLI itself is killed, the run
 * ends when its token expires or it goes idle. The command is run without a shell: on Windows name the interpreter
 * (`node agent.js`, `python agent.py`) or run a .cmd/.bat file as `cmd /c agent.cmd`.
 *
 * Exit codes: replay and status as `l2m replay run --set` (0 every case passed, 1 a case failed, 2 usage, flags the
 * API refuses, a command that cannot start or no single toolset to call, 4 inconclusive: a case could not be judged,
 * the job did not complete, or a request failed). record: 0 the run was recorded and the command exited 0, 1 the
 * command failed (the run is still recorded) or a request failed, 2 usage (as replay). Both: 130 on SIGINT, 143 on
 * SIGTERM (the current run is ended as failed and a replay job is canceled).
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { agentToolLabel, AGENT_REPLAY_TIMEOUT_MAX_SECONDS, REPLAY_AGGREGATE_RULES, REPLAY_MCP_MODES, REPLAY_REPEATS_MAX, type AgentReplayRunTicket } from "@ai-orchestrator/shared";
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
/** The exit code a run gets when the CLI was interrupted and stopped the command. */
export const AGENT_INTERRUPTED_EXIT_CODE = 130;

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
  /** The command could not be started (not found, not executable). */
  spawnFailed?: boolean;
  /** The CLI was interrupted (SIGINT, SIGTERM) and stopped the command. */
  interrupted?: boolean;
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
 * Stops a command and the processes in its group. On POSIX the command leads its own process group (it is spawned
 * detached), so the signal goes to the whole group; on Windows `taskkill /T /F` ends the process tree, which it can
 * find only while the command itself is running (callers do not call it after the command exited: Windows soon gives
 * the exited command's pid to another process).
 */
export function killProcessTree(pid: number | undefined, signal: NodeJS.Signals): void {
  if (!pid) return;
  if (process.platform === "win32") {
    try {
      spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    } catch {
      // The tree is already gone.
    }
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    // The group is already gone.
  }
}

/**
 * Whether the CLI may still signal a command's group: on Windows only while the command itself runs (taskkill /T
 * finds a tree from its live root only, and Windows soon reuses an exited process's pid); on POSIX also after its exit,
 * for what it left running in its process group.
 */
export function groupSignalAllowed(platform: NodeJS.Platform, commandExited: boolean): boolean {
  return platform !== "win32" || !commandExited;
}

/** How long the CLI waits for a command's output once the command itself exited (its children may hold the pipes). */
export const AGENT_EXIT_GRACE_MS = 2_000;
/** How long a stopped command gets between SIGTERM and SIGKILL. */
const AGENT_KILL_GRACE_MS = 5_000;

/** The commands running now, each with a function that kills it at once: a second interrupt uses them. */
const runningCommands = new Set<() => void>();

/**
 * Runs the agent's command once for a run: the environment carries the gateway URL, the run token and the input
 * file; the input goes on stdin. Never throws for the command's own failures: they become the exit code and error
 * (`spawnFailed` when the command could not start at all). On timeout, or when `signal` aborts, the command and every
 * process it started are stopped. The run is over when the command exits: its output is read until the pipes close,
 * or for at most AGENT_EXIT_GRACE_MS after the exit, and whatever the command left running is stopped.
 */
export async function runAgentCommand(
  command: string[],
  context: { io: CliIo; mcpUrl: string; token: string; runId: string; input: unknown; timeoutS: number; signal?: AbortSignal; exitGraceMs?: number }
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
      let stoppedBy: "timeout" | "abort" | null = null;
      let exited: { code: number | null; signal: NodeJS.Signals | null } | null = null;
      let settled = false;
      const timers: NodeJS.Timeout[] = [];
      let child: ChildProcess;
      /**
       * Signals the command's group. On Windows only while the command itself still runs: taskkill finds a tree from
       * its live root only, and the pid of an exited command may already belong to another process. On POSIX a group
       * id is not given out again while a process of the group is left, so what the command left running is stopped
       * after its exit too.
       */
      const killGroup = (signal: NodeJS.Signals) => {
        if (groupSignalAllowed(process.platform, exited !== null)) killProcessTree(child.pid, signal);
      };
      const killNow = () => killGroup("SIGKILL");
      const finish = (result: AgentRunResult) => {
        if (settled) return;
        settled = true;
        runningCommands.delete(killNow);
        for (const timer of timers) clearTimeout(timer);
        context.signal?.removeEventListener("abort", onAbort);
        resolve(result);
      };
      const stop = (reason: "timeout" | "abort") => {
        if (stoppedBy || settled) return;
        stoppedBy = reason;
        killGroup("SIGTERM");
        const hard = setTimeout(() => killGroup("SIGKILL"), AGENT_KILL_GRACE_MS);
        hard.unref();
        timers.push(hard);
      };
      const onAbort = () => stop("abort");
      const conclude = () => {
        const text = Buffer.concat(chunks).toString("utf8");
        // Cut JSON would not parse: a cut output is kept as text.
        const output = truncated ? text : outputOf(text);
        if (stoppedBy === "timeout") {
          finish({ exitCode: AGENT_TIMEOUT_EXIT_CODE, output, error: `The command ran longer than ${context.timeoutS} s and was stopped.`, truncated });
          return;
        }
        if (stoppedBy === "abort") {
          finish({ exitCode: AGENT_INTERRUPTED_EXIT_CODE, output, error: "The CLI was interrupted and stopped the command.", truncated, interrupted: true });
          return;
        }
        const code = exited?.code ?? null;
        const signal = exited?.signal ?? null;
        const exitCode = typeof code === "number" ? code : 128 + (signal ? (os.constants.signals[signal] ?? 0) : 0);
        finish({ exitCode, output, ...(signal ? { error: `The command was stopped by ${signal}.` } : {}), truncated });
      };
      try {
        // Its own process group on POSIX, so a timeout or an interrupt reaches everything it started.
        child = spawn(command[0]!, command.slice(1), { env, stdio: ["pipe", "pipe", "pipe"], detached: process.platform !== "win32", windowsHide: true });
      } catch (error) {
        finish(spawnFailure(command, error));
        return;
      }
      child.on("error", (error) => {
        if (child.pid === undefined) finish(spawnFailure(command, error));
      });
      if (child.pid !== undefined) runningCommands.add(killNow);
      if (context.signal?.aborted) stop("abort");
      else context.signal?.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(() => stop("timeout"), context.timeoutS * 1000);
      timers.push(timer);
      child.stdout!.on("data", (chunk: Buffer) => {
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
      child.stderr!.on("data", (chunk: Buffer) => context.io.stderr.write(chunk));
      child.stdin!.on("error", () => undefined);
      child.stdin!.end(inputText);
      child.on("exit", (code, signal) => {
        exited = { code, signal };
        // Something the command started may still hold its pipes: read for a moment, then stop it and stop waiting.
        const grace = setTimeout(() => {
          killGroup("SIGKILL");
          child.stdout?.destroy();
          child.stderr?.destroy();
          conclude();
        }, context.exitGraceMs ?? AGENT_EXIT_GRACE_MS);
        grace.unref();
        timers.push(grace);
      });
      child.on("close", (code, signal) => {
        exited ??= { code, signal };
        // The command is done; anything it left running in its group goes with it (POSIX).
        killGroup("SIGKILL");
        conclude();
      });
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function spawnFailure(command: string[], error: unknown): AgentRunResult {
  const message = error instanceof Error ? error.message : String(error);
  const shim = process.platform === "win32" && /\.(cmd|bat)$/i.test(command[0] ?? "");
  return {
    exitCode: AGENT_SPAWN_EXIT_CODE,
    output: null,
    error: `The command could not start: ${message}${shim ? " (on Windows, run a .cmd or .bat file as: cmd /c <file>, or name the interpreter: node <script>)" : ""}`,
    truncated: false,
    spawnFailed: true
  };
}

async function toolsetSlug(target: ApiTarget, args: ParsedArgs, agentId: string): Promise<string> {
  const flag = oneFlag(args, "toolset");
  if (flag) return flag;
  const clientId = oneFlag(args, "client");
  const answer = await apiRequest<{ toolsets?: Array<{ slug?: unknown }> }>(
    target,
    "GET",
    `/api/agents/${encodeURIComponent(agentId)}/toolsets${clientId ? `?clientId=${encodeURIComponent(clientId)}` : ""}`
  );
  const slugs = (answer?.toolsets ?? []).map((entry) => entry.slug).filter((slug): slug is string => typeof slug === "string");
  if (slugs.length === 1) return slugs[0]!;
  if (slugs.length === 0) throw new UsageError("the agent's gateway client has no toolset in the agent's project: give the client one, or name one with --toolset <slug>");
  throw new UsageError(`the agent's gateway client has several toolsets (${slugs.map(cleanServerText).join(", ")}): name one with --toolset <slug>`);
}

/** The gateway URL a run's command gets: `<api>/mcp/<toolset>`, the toolset from --toolset or the agent's client. */
async function mcpUrlFor(target: ApiTarget, args: ParsedArgs, agentId: string): Promise<string> {
  return `${target.url}/mcp/${encodeURIComponent(await toolsetSlug(target, args, agentId))}`;
}

/**
 * SIGINT and SIGTERM while a command runs: stop the command (and its process group) and let the caller end the run
 * and cancel the job. A second one while that is under way kills the command at once and exits without waiting for
 * the API. Returns the interrupt's state and a function that removes the handlers.
 */
function watchInterrupts(io: CliIo): { controller: AbortController; signal: () => NodeJS.Signals | null; dispose: () => void } {
  const controller = new AbortController();
  let received: NodeJS.Signals | null = null;
  const handler = (signal: NodeJS.Signals) => {
    if (received) {
      for (const killNow of runningCommands) killNow();
      write(io.stderr, `l2m: ${signal} again: exiting without ending the run (it ends when its token expires or it goes idle)`);
      (io.exit ?? process.exit)(interruptExitCode(received));
      return;
    }
    received = signal;
    write(io.stderr, `l2m: ${signal}: stopping the agent's command`);
    controller.abort();
  };
  const dispose = (io.onInterrupt ?? defaultOnInterrupt)(handler);
  return { controller, signal: () => received, dispose };
}

function defaultOnInterrupt(handler: (signal: NodeJS.Signals) => void): () => void {
  const onSigint = () => handler("SIGINT");
  const onSigterm = () => handler("SIGTERM");
  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);
  return () => {
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
  };
}

/** The exit code of a CLI stopped by a signal (as a shell: 128 + the signal number). */
export function interruptExitCode(signal: NodeJS.Signals): number {
  return signal === "SIGINT" ? 130 : 143;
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
  let mcpUrl: string;
  try {
    mcpUrl = await mcpUrlFor(target, args, agentId);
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
  const interrupts = watchInterrupts(io);
  let result: AgentRunResult;
  try {
    result = await runAgentCommand(command, { io, mcpUrl, token, runId, input: input ?? null, timeoutS, signal: interrupts.controller.signal });
  } finally {
    interrupts.dispose();
  }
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
  const interrupted = interrupts.signal();
  if (interrupted) {
    write(io.stderr, `l2m: interrupted; the run ${cleanServerText(runId)} was ended as failed`);
    return interruptExitCode(interrupted);
  }
  if (result.spawnFailed) {
    write(io.stderr, `l2m: ${cleanServerText(result.error ?? "the command could not start")}`);
    return EXIT_USAGE;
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
    if (detail.toolCalls === 0) lines.push("  No tool call reached the gateway: check that the agent uses L2M_MCP_URL and L2M_MCP_TOKEN.");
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
    if (!Number.isFinite(maxCostUsd) || maxCostUsd < 0) throw new UsageError("--max-cost must be a number of USD, 0 or more (0: no cap)");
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
  for (const result of (run.results ?? []) as Array<NonNullable<JobView["results"]>[number] & { agent?: { goldenToolSequence?: unknown; attempts?: unknown; serverLabels?: unknown } | null }>) {
    if (result.status === "pass") continue;
    lines.push(`  ${cleanServerText(result.status)} ${cleanServerText(result.fixtureName ?? result.fixtureId)}${result.error ? `: ${cleanServerText(result.error)}` : ""}`);
    for (const detail of (result.score?.details ?? []).filter((entry) => !entry.pass)) lines.push(`    - ${cleanServerText(detail.type)}: ${cleanServerText(detail.reason)}`);
    // The tool-order check already names the sequences; other verdicts show them when they differ.
    if ((result.score?.details ?? []).some((entry) => !entry.pass && entry.type === "tool_sequence")) continue;
    const labels = isObject(result.agent?.serverLabels) ? (result.agent.serverLabels as Record<string, string>) : null;
    const golden = Array.isArray(result.agent?.goldenToolSequence) ? result.agent.goldenToolSequence.map((entry) => agentToolLabel(String(entry), labels)) : null;
    const attempts = Array.isArray(result.agent?.attempts) ? (result.agent.attempts as Array<{ toolSequence?: unknown }>) : [];
    const last =
      attempts.length > 0 && Array.isArray(attempts[attempts.length - 1]!.toolSequence) ? (attempts[attempts.length - 1]!.toolSequence as unknown[]).map((entry) => agentToolLabel(String(entry), labels)) : null;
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

async function cancelJob(target: ApiTarget, io: CliIo, jobId: string): Promise<void> {
  try {
    await apiRequest(target, "POST", `/api/agent-replay-jobs/${encodeURIComponent(jobId)}/cancel`, {});
    write(io.stderr, `l2m: replay job ${cleanServerText(jobId)} canceled`);
  } catch (error) {
    // Already finished (409), or the API is gone: nothing more to do here.
    if (!(error instanceof RequestError && error.status === 409)) {
      write(io.stderr, `l2m: replay job ${cleanServerText(jobId)} could not be canceled: ${cleanServerText(error instanceof Error ? error.message : String(error))}`);
    }
  }
}

async function endRunQuietly(target: ApiTarget, runId: string, result: AgentRunResult): Promise<void> {
  try {
    await endRun(target, runId, result);
  } catch (error) {
    // A run the server already ended (the job was canceled meanwhile) is not a failure of the CLI.
    if (!(error instanceof RequestError && error.status === 409)) throw error;
  }
}

export async function runAgentReplay(args: ParsedArgs, io: CliIo, command: string[]): Promise<number> {
  const setId = oneFlag(args, "set");
  if (!setId) throw new UsageError("l2m agent replay needs --set <goldenSetId>");
  needCommand(command, "agent replay");
  const body = agentJobBody(args);
  const timeoutS = runTimeoutSeconds(args);
  const target = apiTarget(args, io);
  const sleep = sleeper(io);
  let run: JobView | null = null;
  let mcpUrl: string;
  try {
    const set = await apiRequest<{ agentId?: unknown }>(target, "GET", `/api/agent-golden-sets/${encodeURIComponent(setId)}`);
    if (typeof set?.agentId !== "string") throw new RequestError("the API's answer is not a golden set");
    mcpUrl = await mcpUrlFor(target, args, set.agentId);
  } catch (error) {
    if (error instanceof RequestError) return failed(args, io, error, null);
    throw error;
  }
  const interrupts = watchInterrupts(io);
  // Until every case has run, the job needs this CLI: a failure cancels it rather than leaving it to expire.
  let casesRunning = false;
  try {
    const started = await apiRequest<{ job?: unknown; runs?: unknown; warnings?: unknown }>(target, "POST", `/api/agent-golden-sets/${encodeURIComponent(setId)}/replay-jobs`, body);
    if (!isJobView(started?.job) || !Array.isArray(started.runs)) {
      write(io.stderr, "l2m: agent replay is inconclusive: the API's answer is not a replay job (is the CLI the same version as the API?)");
      writeJunit(args, io, null, "the API's answer is not a replay job");
      return EXIT_INCOMPLETE;
    }
    run = started.job;
    casesRunning = true;
    const jobId = run.id;
    const tickets = started.runs as AgentReplayRunTicket[];
    for (const warning of Array.isArray(started.warnings) ? started.warnings : []) write(io.stderr, `l2m: ${cleanServerText(warning)}`);
    write(io.stderr, `l2m: replay job ${cleanServerText(jobId)}: ${tickets.length} run${tickets.length === 1 ? "" : "s"} of the agent`);
    for (const [index, ticket] of tickets.entries()) {
      if (interrupts.signal()) break;
      // A job canceled or stopped on its budget runs nothing more.
      if (index > 0) {
        run = await pollAgentJob(target, io, jobId);
        if (run.status !== "queued" && run.status !== "running") break;
      }
      // The job's run tokens last one more run from now (each case gets its own lifetime).
      try {
        const moved = await apiRequest<{ warnings?: unknown }>(target, "POST", `/api/agent-replay-jobs/${encodeURIComponent(jobId)}/runs/${encodeURIComponent(ticket.run.id)}/start`, {});
        for (const warning of Array.isArray(moved?.warnings) ? moved.warnings : []) write(io.stderr, `l2m: ${cleanServerText(warning)}`);
      } catch (error) {
        // The job or the run ended meanwhile (canceled, over budget): the poll above sees it next time.
        if (error instanceof RequestError && error.status === 409) continue;
        throw error;
      }
      write(io.stderr, `l2m: case ${cleanServerText(ticket.caseName)}${ticket.repeatIndex > 0 ? ` (repeat ${ticket.repeatIndex + 1})` : ""}`);
      const result = await runAgentCommand(command, { io, mcpUrl, token: ticket.token, runId: ticket.run.id, input: ticket.input, timeoutS, signal: interrupts.controller.signal });
      await endRunQuietly(target, ticket.run.id, result);
      if (result.spawnFailed) {
        // The command is wrong, not the agent: no point running the other cases.
        await cancelJob(target, io, jobId);
        write(io.stderr, `l2m: ${cleanServerText(result.error ?? "the command could not start")}`);
        writeJunit(args, io, run, cleanServerText(result.error ?? "the command could not start"));
        return EXIT_USAGE;
      }
    }
    casesRunning = false;
    const interrupted = interrupts.signal();
    if (interrupted) {
      await cancelJob(target, io, jobId);
      writeJunit(args, io, run, `interrupted by ${interrupted}`);
      return interruptExitCode(interrupted);
    }
    const deadline = Date.now() + VERDICT_WAIT_MS;
    run = await pollAgentJob(target, io, jobId);
    while (run.status === "queued" || run.status === "running") {
      if (interrupts.signal()) {
        await cancelJob(target, io, jobId);
        writeJunit(args, io, run, `interrupted by ${interrupts.signal()}`);
        return interruptExitCode(interrupts.signal()!);
      }
      if (Date.now() >= deadline) {
        const message = `agent replay job ${run.id} is still ${run.status}; follow it with: l2m agent status ${run.id}`;
        write(io.stderr, `l2m: ${cleanServerText(message)}`);
        writeJunit(args, io, run, message);
        return EXIT_INCOMPLETE;
      }
      await sleep(JOB_POLL_MS);
      run = await pollAgentJob(target, io, jobId);
    }
  } catch (error) {
    if (run && casesRunning) await cancelJob(target, io, run.id);
    if (error instanceof RequestError) return failed(args, io, error, run);
    const message = error instanceof Error ? error.message : String(error);
    write(io.stderr, `l2m: agent replay is inconclusive: ${cleanServerText(message)}`);
    writeJunit(args, io, run, cleanServerText(message));
    return EXIT_INCOMPLETE;
  } finally {
    interrupts.dispose();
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
