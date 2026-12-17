/**
 * v86 — `l2m agent record|replay|status` against a stub of the API and the MCP gateway at the HTTP level, with a real
 * Node agent (test-fixtures/fake-agent.mjs) that calls the gateway with the run token from its environment.
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EXIT_FAILED, EXIT_INCOMPLETE, EXIT_OK, EXIT_USAGE, main, type CliIo } from "./main";
import { AGENT_EXIT_GRACE_MS, AGENT_OUTPUT_MAX_BYTES, AGENT_TIMEOUT_EXIT_CODE, groupSignalAllowed, outputOf } from "./agent";

const FAKE_AGENT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../test-fixtures/fake-agent.mjs");
const API_KEY = "l2m_key_secret_value";
/** The golden run's tools, in order. */
const GOLDEN = ["lookup_customer", "refund"];

interface StubRun {
  id: string;
  token: string;
  caseId: string;
  calls: string[];
  misses: number;
  end?: { exitCode: number; output?: unknown; error?: string };
}

/** The API and gateway, as far as the CLI and the agent see them; scores like the server's default verdict. */
class Stub {
  server!: http.Server;
  url = "";
  runs: StubRun[] = [];
  requests: Array<{ method: string; url: string; auth: string | null; body: unknown }> = [];
  jobStatus = "running";
  toolsets = [{ id: "ts_1", slug: "support", name: "Support" }];

  async start(): Promise<void> {
    this.server = http.createServer((request, response) => {
      let text = "";
      request.on("data", (chunk) => (text += chunk));
      request.on("end", () => {
        const body = text ? JSON.parse(text) : null;
        this.requests.push({ method: request.method ?? "GET", url: request.url ?? "", auth: request.headers.authorization ?? null, body });
        const [status, answer] = this.route(request.method ?? "GET", request.url ?? "", request.headers.authorization ?? null, body);
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(answer));
      });
    });
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    const address = this.server.address() as { port: number };
    this.url = `http://127.0.0.1:${address.port}`;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private run(id: string, caseId: string): StubRun {
    const run: StubRun = { id, token: `l2m_run_${id}.secret-${id}`, caseId, calls: [], misses: 0 };
    this.runs.push(run);
    return run;
  }

  private ticket(run: StubRun, repeatIndex = 0) {
    return { caseId: run.caseId, caseName: `Case ${run.caseId}`, repeatIndex, run: { id: run.id }, token: run.token, tokenExpiresAt: "2027-01-01T00:00:00Z", input: { ticket: "T-1" } };
  }

  private job() {
    const byCase = new Map<string, StubRun[]>();
    for (const run of this.runs.filter((entry) => entry.id.startsWith("arun_rp"))) byCase.set(run.caseId, [...(byCase.get(run.caseId) ?? []), run]);
    const results = [...byCase.entries()].map(([caseId, runs]) => {
      const run = runs[runs.length - 1]!;
      const status = run.misses > 0 ? "error" : run.end?.exitCode === 0 && run.calls.join(",") === GOLDEN.join(",") ? "pass" : "fail";
      return {
        id: `res_${caseId}`,
        runId: "job_1",
        fixtureId: caseId,
        fixtureName: `Case ${caseId}`,
        recordingId: "rec_1",
        status,
        executionId: run.id,
        score: status === "fail" ? { pass: false, details: [{ type: "tool_sequence", pass: false, score: 0, reason: "tool calls differ from the golden run" }] } : null,
        error: status === "error" ? "1 tool call was not on the golden run's cassette (strict)" : null,
        durationMs: 5,
        tokenInput: null,
        tokenOutput: null,
        tokenTotal: null,
        costUsd: 0,
        verdict: status,
        agent: { goldenToolSequence: GOLDEN.map((tool) => `crm/${tool}`), attempts: [{ toolSequence: run.calls.map((tool) => `crm/${tool}`) }] }
      };
    });
    const done = this.runs.filter((run) => run.id.startsWith("arun_rp")).every((run) => run.end);
    const count = (status: string) => results.filter((result) => result.status === status).length;
    return {
      id: "job_1",
      kind: "replay",
      datasetId: "ds_1",
      datasetIds: ["ds_1"],
      workflowId: "",
      workflowName: "Support bot",
      subjectKind: "agent",
      agentId: "agt_1",
      status: this.jobStatus === "canceled" ? "canceled" : done ? "completed" : this.jobStatus,
      startedAt: "2026-12-17T00:00:00Z",
      completedAt: done ? "2026-12-17T00:01:00Z" : null,
      triggeredBy: "ci@example.com",
      summary: done ? { total: results.length, pass: count("pass"), fail: count("fail"), error: count("error"), skipped: 0, passRate: 0, totalTokenInput: 0, totalTokenOutput: 0, totalTokenTotal: 0, totalDurationMs: 0, avgDurationMs: 0 } : null,
      progress: null,
      candidate: null,
      options: { aggregate: "all" },
      error: null,
      results
    };
  }

  private route(method: string, url: string, auth: string | null, body: Record<string, unknown> | null): [number, unknown] {
    if (url.startsWith("/mcp")) {
      const run = this.runs.find((entry) => auth === `Bearer ${entry.token}`);
      if (!run || run.end) return [401, { error: "unauthorized" }];
      const name = String((body?.params as { name?: unknown })?.name ?? "");
      if (!GOLDEN.includes(name) && run.id.startsWith("arun_rp")) {
        run.misses += 1;
        return [200, { jsonrpc: "2.0", id: body?.id, error: { code: -32000, message: "replay miss" } }];
      }
      run.calls.push(name);
      return [200, { jsonrpc: "2.0", id: body?.id, result: { content: [{ type: "text", text: `answer for ${name}` }] } }];
    }
    if (auth !== `Bearer ${API_KEY}`) return [401, { error: "unauthorized" }];
    if (method === "POST" && url === "/api/agents/agt_1/runs") return [201, { run: { id: this.run("arun_rec", "").id }, token: this.runs[this.runs.length - 1]!.token, tokenExpiresAt: "2027-01-01T00:00:00Z" }];
    if (method === "POST" && url === "/api/agent-golden-sets/ds_1/replay-jobs") {
      if (body?.mcpMode === "live") return [400, { error: "Invalid replay job", details: [] }];
      const repeats = Number(body?.repeats ?? 1);
      const tickets = [];
      for (const caseId of ["c1"]) for (let index = 0; index < repeats; index += 1) tickets.push(this.ticket(this.run(`arun_rp_${caseId}_${index}`, caseId), index));
      return [201, { job: { ...this.job(), status: "running", summary: null }, runs: tickets }];
    }
    const end = url.match(/^\/api\/agent-runs\/([^/]+)\/end$/);
    if (method === "POST" && end) {
      const run = this.runs.find((entry) => entry.id === end[1]);
      if (!run) return [404, { error: "Agent run not found" }];
      if (run.end) return [409, { code: "run_not_running" }];
      run.end = body as StubRun["end"];
      return [200, { id: run.id, status: run.end!.exitCode === 0 ? "success" : "error", toolCalls: run.calls.length }];
    }
    if (method === "GET" && url === "/api/agent-replay-jobs/job_1") return [200, { run: this.job() }];
    if (method === "GET" && url === "/api/agent-golden-sets/ds_1") return [200, { id: "ds_1", agentId: "agt_1", items: [] }];
    if (method === "GET" && url.startsWith("/api/agents/agt_1/toolsets")) return [200, { clientId: "cl_1", toolsets: this.toolsets }];
    const start = url.match(/^\/api\/agent-replay-jobs\/job_1\/runs\/([^/]+)\/start$/);
    if (method === "POST" && start) {
      const run = this.runs.find((entry) => entry.id === start[1]);
      if (!run || run.end || this.jobStatus === "canceled") return [409, { code: "run_not_running" }];
      return [200, { tokenExpiresAt: "2027-01-01T00:00:00Z", warnings: [] }];
    }
    if (method === "POST" && url === "/api/agent-replay-jobs/job_1/cancel") {
      this.jobStatus = "canceled";
      for (const run of this.runs) run.end ??= { exitCode: 1, error: "The replay job was canceled." };
      return [200, { run: this.job() }];
    }
    return [404, { error: "Not Found" }];
  }
}

let stub: Stub;
let tempDir: string;

beforeEach(async () => {
  stub = new Stub();
  await stub.start();
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "l2m-agent-cli-"));
});

afterEach(async () => {
  await stub.stop();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function cli(env: Record<string, string> = {}) {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
  stderr.on("data", (chunk: Buffer) => (err += chunk.toString()));
  const io: CliIo = { stdin: new PassThrough(), stdout, stderr, env: { PATH: process.env.PATH, L2M_API_URL: stub.url, L2M_API_KEY: API_KEY, ...env }, sleep: async () => undefined };
  return { io, out: () => out, err: () => err };
}

const agentCommand = ["--", process.execPath, FAKE_AGENT];

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(check: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function noSecrets(text: string) {
  expect(text).not.toContain(API_KEY);
  expect(text).not.toContain("secret-arun");
}

describe("l2m agent", () => {
  it("replay: runs the agent once per run with the run token, ends each run and passes on the same tool calls", async () => {
    const junit = path.join(tempDir, "agent.xml");
    const run = cli({ FAKE_AGENT_TOOLS: GOLDEN.join(",") });
    const code = await main(["agent", "replay", "--set", "ds_1", "--junit", junit, "--label", "abc123", ...agentCommand], run.io);
    expect(code, run.err()).toBe(EXIT_OK);
    expect(run.out()).toContain("PASS");
    noSecrets(run.out() + run.err());
    expect(run.err()).toContain("fake agent ran 2 tools");

    const start = stub.requests.find((request) => request.url === "/api/agent-golden-sets/ds_1/replay-jobs")!;
    expect(start.body).toMatchObject({ label: "abc123", timeoutSeconds: 600 });
    const replayRun = stub.runs.find((entry) => entry.id === "arun_rp_c1_0")!;
    expect(replayRun.calls).toEqual(GOLDEN);
    // The output is the agent's stdout as JSON; it got the input on stdin and in the file, and never the API key.
    expect(replayRun.end).toMatchObject({ exitCode: 0, output: { answer: "done", input: { ticket: "T-1" }, sameInputFile: true, runId: "arun_rp_c1_0", sawApiKey: false, results: 2 } });
    const gatewayCalls = stub.requests.filter((request) => request.url.startsWith("/mcp"));
    expect(gatewayCalls.map((request) => request.auth)).toEqual([`Bearer ${replayRun.token}`, `Bearer ${replayRun.token}`]);
    // The gateway URL names the one toolset of the agent's client.
    expect(gatewayCalls[0]!.url).toBe("/mcp/support");
    // Each case's start is announced, so its token lasts that run.
    expect(stub.requests.filter((request) => request.url.endsWith("/start")).map((request) => request.url)).toEqual(["/api/agent-replay-jobs/job_1/runs/arun_rp_c1_0/start"]);

    const xml = fs.readFileSync(junit, "utf8");
    expect(xml).toContain('name="l2m agent replay Support bot"');
    expect(xml).toContain('classname="l2m.agent.agt_1"');
    expect(xml).toContain('failures="0" errors="0"');
    noSecrets(xml);
  });

  it("replay: a changed tool order fails (exit 1) and the JUnit file says so", async () => {
    const junit = path.join(tempDir, "agent.xml");
    const run = cli({ FAKE_AGENT_TOOLS: [...GOLDEN].reverse().join(",") });
    expect(await main(["agent", "replay", "--set", "ds_1", "--junit", junit, "--toolset", "other", ...agentCommand], run.io)).toBe(EXIT_FAILED);
    expect(run.out()).toContain("FAIL");
    // The order check's reason (the server's) names the sequences; the CLI does not repeat them.
    expect(run.out()).toContain("- tool_sequence: tool calls differ from the golden run");
    expect(run.out()).not.toContain("golden:  ");
    expect(fs.readFileSync(junit, "utf8")).toContain('<failure message="tool_sequence: tool calls differ from the golden run" type="regression">');
    expect(stub.requests.find((request) => request.url.startsWith("/mcp"))!.url).toBe("/mcp/other");
  });

  it("replay: a strict cassette miss is inconclusive (exit 4)", async () => {
    const junit = path.join(tempDir, "agent.xml");
    const run = cli({ FAKE_AGENT_TOOLS: [...GOLDEN, "delete_customer"].join(",") });
    expect(await main(["agent", "replay", "--set", "ds_1", "--junit", junit, ...agentCommand], run.io)).toBe(EXIT_INCOMPLETE);
    expect(run.out()).toContain("INCONCLUSIVE");
    expect(fs.readFileSync(junit, "utf8")).toContain('type="inconclusive"');
  });

  it("replay: repeats run the agent once per repeat; a command that outlives --timeout is stopped and ends with 124", async () => {
    const run = cli({ FAKE_AGENT_TOOLS: GOLDEN.join(","), FAKE_AGENT_SLEEP_MS: "5000" });
    const code = await main(["agent", "replay", "--set", "ds_1", "--repeats", "2", "--timeout", "1", ...agentCommand], run.io);
    expect(code).toBe(EXIT_FAILED);
    expect(stub.runs.filter((entry) => entry.id.startsWith("arun_rp")).map((entry) => entry.end?.exitCode)).toEqual([AGENT_TIMEOUT_EXIT_CODE, AGENT_TIMEOUT_EXIT_CODE]);
    expect(stub.runs[0]!.end?.error).toMatch(/longer than 1 s/);
  }, 20_000);

  it("record: opens a run, runs the command and ends the run with its exit code and output", async () => {
    const inputFile = path.join(tempDir, "input.json");
    fs.writeFileSync(inputFile, JSON.stringify({ ticket: "T-9" }));
    const ok = cli({ FAKE_AGENT_TOOLS: "lookup_customer" });
    expect(await main(["agent", "record", "--agent", "agt_1", "--input", inputFile, "--label", "abc123", ...agentCommand], ok.io)).toBe(EXIT_OK);
    expect(stub.requests.find((request) => request.method === "POST")).toMatchObject({ url: "/api/agents/agt_1/runs", body: { input: { ticket: "T-9" }, label: "abc123" } });
    expect(stub.runs[0]!.calls).toEqual(["lookup_customer"]);
    expect(stub.runs[0]!.end).toMatchObject({ exitCode: 0, output: { input: { ticket: "T-9" }, sameInputFile: true } });
    expect(ok.out()).toContain("Recorded agent run arun_rec: success (exit code 0, 1 tool call)");
    noSecrets(ok.out() + ok.err());

    const failing = cli({ FAKE_AGENT_EXIT: "3" });
    stub.runs = [];
    expect(await main(["agent", "record", "--agent", "agt_1", ...agentCommand], failing.io)).toBe(EXIT_FAILED);
    expect(stub.runs[0]!.end).toMatchObject({ exitCode: 3 });
  });

  it("status: the verdict of a finished job; a running job is inconclusive", async () => {
    // Nothing ran yet: the stub's job is running.
    const running = cli();
    expect(await main(["agent", "status", "job_1"], running.io)).toBe(EXIT_INCOMPLETE);
    const replay = cli({ FAKE_AGENT_TOOLS: GOLDEN.join(",") });
    await main(["agent", "replay", "--set", "ds_1", ...agentCommand], replay.io);
    const done = cli();
    expect(await main(["agent", "status", "job_1", "--json"], done.io)).toBe(EXIT_OK);
    expect(JSON.parse(done.out())).toMatchObject({ id: "job_1", status: "completed", exitCode: 0 });
  });

  it("usage errors exit 2: no command, flags the API refuses, -- on other commands", async () => {
    expect(await main(["agent", "replay", "--set", "ds_1"], cli().io)).toBe(EXIT_USAGE);
    expect(await main(["agent", "record", ...agentCommand], cli().io)).toBe(EXIT_USAGE);
    expect(await main(["agent", "replay", "--set", "ds_1", "--repeats", "9", ...agentCommand], cli().io)).toBe(EXIT_USAGE);
    expect(await main(["agent", "replay", "--set", "ds_1", "--mcp", "live", ...agentCommand], cli().io)).toBe(EXIT_USAGE);
    expect(await main(["replay", "status", "run_1", "--", "x"], cli().io)).toBe(EXIT_USAGE);
    expect(await main(["agent", "status", "job_1", "--", "x"], cli().io)).toBe(EXIT_USAGE);
    expect(stub.runs).toEqual([]);
  });

  it("L2M_MCP_URL needs one toolset: --toolset, else the client's only one; none or several is a usage error", async () => {
    stub.toolsets = [];
    const none = cli();
    expect(await main(["agent", "replay", "--set", "ds_1", ...agentCommand], none.io)).toBe(EXIT_USAGE);
    expect(none.err()).toMatch(/no toolset/);
    stub.toolsets = [
      { id: "ts_1", slug: "support", name: "Support" },
      { id: "ts_2", slug: "billing", name: "Billing" }
    ];
    const several = cli();
    expect(await main(["agent", "record", "--agent", "agt_1", ...agentCommand], several.io)).toBe(EXIT_USAGE);
    expect(several.err()).toMatch(/several toolsets \(support, billing\): name one with --toolset/);
    // No job and no run was opened.
    expect(stub.runs).toEqual([]);
    const named = cli({ FAKE_AGENT_TOOLS: "lookup_customer" });
    expect(await main(["agent", "record", "--agent", "agt_1", "--toolset", "billing", ...agentCommand], named.io)).toBe(EXIT_OK);
    expect(stub.requests.find((request) => request.url.startsWith("/mcp"))!.url).toBe("/mcp/billing");
  });

  it("a timeout stops the command and what it started, even when a child holds the output open", async () => {
    const pidFile = path.join(tempDir, "grandchild.pid");
    const script = path.join(tempDir, "parent.mjs");
    // The command starts a grandchild that keeps stdout open and outlives it, then hangs itself.
    fs.writeFileSync(
      script,
      `import { spawn } from "node:child_process"; import fs from "node:fs";
       const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "inherit" });
       fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
       setTimeout(() => {}, 60000);`
    );
    const run = cli();
    const began = Date.now();
    expect(await main(["agent", "record", "--agent", "agt_1", "--timeout", "1", "--", process.execPath, script], run.io)).toBe(EXIT_FAILED);
    expect(Date.now() - began).toBeLessThan(10_000);
    expect(stub.runs[0]!.end).toMatchObject({ exitCode: AGENT_TIMEOUT_EXIT_CODE });
    await until(() => !alive(Number(fs.readFileSync(pidFile, "utf8"))));
  }, 20_000);

  it("a command that exits while its child keeps stdout open ends the run after a short grace", async () => {
    const pidFile = path.join(tempDir, "grandchild.pid");
    const script = path.join(tempDir, "exits.mjs");
    fs.writeFileSync(
      script,
      `import { spawn } from "node:child_process"; import fs from "node:fs";
       const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "inherit" });
       fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
       process.stdout.write(JSON.stringify({ answer: "early" }));
       child.unref();
       process.exit(0);`
    );
    const run = cli();
    const began = Date.now();
    expect(await main(["agent", "record", "--agent", "agt_1", "--", process.execPath, script], run.io)).toBe(EXIT_OK);
    expect(Date.now() - began).toBeLessThan(AGENT_EXIT_GRACE_MS + 5_000);
    expect(stub.runs[0]!.end).toMatchObject({ exitCode: 0, output: { answer: "early" } });
    await until(() => !alive(Number(fs.readFileSync(pidFile, "utf8"))));
  }, 20_000);

  it("SIGTERM or SIGINT stops the command, ends the run as failed, cancels the job and exits 143 or 130", async () => {
    let interrupt: ((signal: NodeJS.Signals) => void) | null = null;
    let listening = 0;
    const onInterrupt = (handler: (signal: NodeJS.Signals) => void) => {
      interrupt = handler;
      listening += 1;
      return () => {
        listening -= 1;
      };
    };
    const run = cli({ FAKE_AGENT_TOOLS: GOLDEN.join(","), FAKE_AGENT_SLEEP_MS: "30000" });
    const began = Date.now();
    const pending = main(["agent", "replay", "--set", "ds_1", "--repeats", "2", ...agentCommand], { ...run.io, onInterrupt });
    await until(() => interrupt !== null && stub.requests.some((request) => request.url.endsWith("/start")));
    interrupt!("SIGTERM");
    expect(await pending).toBe(143);
    expect(Date.now() - began).toBeLessThan(10_000);
    expect(listening).toBe(0);
    // The first run was ended as failed by the CLI, the second never started, and the job was canceled.
    expect(stub.runs[0]!.end).toMatchObject({ exitCode: 130, error: "The CLI was interrupted and stopped the command." });
    expect(stub.requests.filter((request) => request.url.endsWith("/start"))).toHaveLength(1);
    expect(stub.requests.some((request) => request.url === "/api/agent-replay-jobs/job_1/cancel")).toBe(true);

    interrupt = null;
    const record = cli({ FAKE_AGENT_SLEEP_MS: "30000" });
    stub.runs = [];
    const recording = main(["agent", "record", "--agent", "agt_1", ...agentCommand], { ...record.io, onInterrupt });
    await until(() => interrupt !== null);
    interrupt!("SIGINT");
    expect(await recording).toBe(130);
    expect(stub.runs[0]!.end).toMatchObject({ exitCode: 130 });
  }, 30_000);

  it("a second interrupt during cleanup kills the command and exits at once", async () => {
    let interrupt: ((signal: NodeJS.Signals) => void) | null = null;
    const exits: number[] = [];
    const onInterrupt = (handler: (signal: NodeJS.Signals) => void) => {
      interrupt = handler;
      return () => undefined;
    };
    const run = cli({ FAKE_AGENT_SLEEP_MS: "30000" });
    const began = Date.now();
    const recording = main(["agent", "record", "--agent", "agt_1", ...agentCommand], { ...run.io, onInterrupt, exit: (code) => exits.push(code) });
    await until(() => interrupt !== null);
    interrupt!("SIGINT");
    interrupt!("SIGINT");
    expect(exits).toEqual([130]);
    expect(run.err()).toMatch(/SIGINT again: exiting/);
    expect(await recording).toBe(130);
    expect(Date.now() - began).toBeLessThan(10_000);
  }, 20_000);

  it("the command's group is signaled after its exit on POSIX only: on Windows its pid may already be another process's", () => {
    expect(groupSignalAllowed("linux", false)).toBe(true);
    expect(groupSignalAllowed("linux", true)).toBe(true);
    expect(groupSignalAllowed("darwin", true)).toBe(true);
    expect(groupSignalAllowed("win32", false)).toBe(true);
    expect(groupSignalAllowed("win32", true)).toBe(false);
  });

  it("a command that cannot start is a usage error (exit 2) and cancels the job", async () => {
    const run = cli();
    expect(await main(["agent", "replay", "--set", "ds_1", "--repeats", "2", "--", path.join(tempDir, "no-such-agent")], run.io)).toBe(EXIT_USAGE);
    expect(run.err()).toMatch(/could not start/);
    expect(stub.runs[0]!.end).toMatchObject({ exitCode: 127 });
    expect(stub.requests.filter((request) => request.url.endsWith("/start"))).toHaveLength(1);
    expect(stub.requests.some((request) => request.url === "/api/agent-replay-jobs/job_1/cancel")).toBe(true);
    const record = cli();
    stub.runs = [];
    expect(await main(["agent", "record", "--agent", "agt_1", "--", path.join(tempDir, "no-such-agent")], record.io)).toBe(EXIT_USAGE);
  });

  it("--max-cost 0 is sent as no cap", async () => {
    const run = cli({ FAKE_AGENT_TOOLS: GOLDEN.join(",") });
    expect(await main(["agent", "replay", "--set", "ds_1", "--max-cost", "0", ...agentCommand], run.io)).toBe(EXIT_OK);
    expect(stub.requests.find((request) => request.url === "/api/agent-golden-sets/ds_1/replay-jobs")!.body).toMatchObject({ maxCostUsd: 0 });
    expect(await main(["agent", "replay", "--set", "ds_1", "--max-cost", "-1", ...agentCommand], cli().io)).toBe(EXIT_USAGE);
  });

  it("the output is JSON when it parses, else text; more than 1 MiB is cut and kept as text", async () => {
    expect(outputOf('{"a":1}\n')).toEqual({ a: 1 });
    expect(outputOf("plain answer\n")).toBe("plain answer");
    expect(outputOf("  ")).toBeNull();
    const big = cli();
    const script = path.join(tempDir, "big.mjs");
    fs.writeFileSync(script, `process.stdout.write(JSON.stringify({ text: "x".repeat(${AGENT_OUTPUT_MAX_BYTES + 1000}) }));`);
    expect(await main(["agent", "record", "--agent", "agt_1", "--", process.execPath, script], big.io)).toBe(EXIT_OK);
    const output = stub.runs[0]!.end!.output;
    expect(typeof output).toBe("string");
    expect(Buffer.byteLength(String(output))).toBe(AGENT_OUTPUT_MAX_BYTES);
    expect(big.out()).toContain("the output was cut");
  });
});
