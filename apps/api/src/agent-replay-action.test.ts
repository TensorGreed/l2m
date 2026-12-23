/**
 * The composite GitHub Action `.github/actions/l2m-agent-replay`: its inputs, that no input is pasted into a script,
 * that the API key never reaches a command line, and its two scripts run under bash against a stand-in deployment
 * that serves a stand-in CLI (which records how it was called).
 */
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";

const root = path.resolve(import.meta.dirname, "../../..");
const actionFile = path.join(root, ".github/actions/l2m-agent-replay/action.yml");

interface Step {
  name?: string;
  id?: string;
  if?: string;
  shell?: string;
  run?: string;
  uses?: string;
  env?: Record<string, string>;
  with?: Record<string, string>;
}
interface Action {
  name: string;
  inputs: Record<string, { required?: boolean; default?: string; description?: string }>;
  outputs: Record<string, { value: string }>;
  runs: { using: string; steps: Step[] };
}

const action = parse(fs.readFileSync(actionFile, "utf8")) as Action;
const stepById = (id: string) => action.runs.steps.find((step) => step.id === id)!;
const KEY = "ao_abcdefghij.s3cr3t-value";

describe("l2m-agent-replay action definition", () => {
  it("is a composite action with the documented inputs and outputs", () => {
    expect(action.runs.using).toBe("composite");
    expect(Object.keys(action.inputs).sort()).toEqual(["api-key", "artifact-name", "client", "command", "junit", "l2m-url", "mcp-mode", "repeats", "set", "timeout", "toolset"].sort());
    for (const name of ["l2m-url", "api-key", "set", "command"]) expect(action.inputs[name]!.required, name).toBe(true);
    for (const name of ["client", "toolset", "mcp-mode", "repeats", "junit", "timeout", "artifact-name"]) expect(action.inputs[name]!.required, name).toBe(false);
    expect(Object.keys(action.outputs).sort()).toEqual(["cli-version", "exit-code"]);
  });

  it("pastes no expression into a script and keeps the key off every command line", () => {
    for (const step of action.runs.steps) {
      if (step.run === undefined) continue;
      expect(step.shell, step.name).toBe("bash");
      expect(step.run, step.name).not.toContain("${{");
      expect(step.run, step.name).not.toContain("--api-key");
      expect(step.run, step.name).not.toMatch(/-H\s+["']?Authorization/i);
    }
    const keyed = action.runs.steps.filter((step) => JSON.stringify(step).includes("inputs.api-key"));
    expect(keyed.map((step) => step.id)).toEqual(["download", "replay"]);
    for (const step of keyed) expect(step.env?.L2M_API_KEY).toBe("${{ inputs.api-key }}");
  });

  it("uploads the JUnit report only when asked, whatever the verdict, with a pinned upload action", () => {
    const upload = action.runs.steps.find((step) => step.uses?.startsWith("actions/upload-artifact@"))!;
    expect(upload.if).toBe("always() && inputs.junit != '' && steps.replay.outputs.artifact-name != ''");
    expect(upload.uses).toMatch(/^actions\/upload-artifact@[0-9a-f]{40}$/);
    expect(upload.with?.path).toBe("${{ inputs.junit }}");
    // Named per job, matrix entry and set (upload-artifact refuses a second artifact of the same name in a run).
    expect(upload.with?.name).toBe("${{ steps.replay.outputs.artifact-name }}");
    expect(stepById("replay").env?.L2M_JOB_INDEX).toBe("${{ strategy.job-index }}");
  });
});

// A stand-in CLI: prints its version, or records its arguments and what it got in its environment.
const FAKE_CLI = `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("9.9.9"); process.exit(0); }
fs.writeFileSync(process.env.FAKE_CLI_RECORD, JSON.stringify({ args, apiUrl: process.env.L2M_API_URL, key: process.env.L2M_API_KEY }));
process.exit(Number(process.env.FAKE_CLI_EXIT ?? "0"));
`;

describe("l2m-agent-replay action scripts", () => {
  let server: http.Server;
  let base: string;
  let work: string;
  const seen: Array<{ url: string; authorization: string | undefined }> = [];
  let mode: "cli" | "html-then-api" | "html" | "bad-digest" = "cli";

  beforeAll(async () => {
    server = http.createServer((request, response) => {
      seen.push({ url: request.url ?? "", authorization: request.headers.authorization });
      const sendCli = (digest = crypto.createHash("sha256").update(FAKE_CLI).digest("hex")) => {
        response.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "x-l2m-cli-sha256": digest, "x-l2m-cli-version": "9.9.9" });
        response.end(FAKE_CLI);
      };
      const sendHtml = () => {
        response.writeHead(200, { "content-type": "text/html" });
        response.end("<!doctype html><title>studio</title>");
      };
      if (mode === "bad-digest") return sendCli("0".repeat(64));
      if (mode === "html") return sendHtml();
      if (mode === "html-then-api") return request.url === "/api/cli/l2m.mjs" ? sendCli() : sendHtml();
      if (request.url === "/cli/l2m.mjs") return sendCli();
      response.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  afterEach(() => {
    seen.length = 0;
    mode = "cli";
    if (work) fs.rmSync(work, { recursive: true, force: true });
  });

  /** Runs one step's script as the runner would: its env with the inputs filled in, GITHUB_OUTPUT and RUNNER_TEMP set. */
  async function runStep(id: string, inputs: Record<string, string>, outputs: Record<string, string> = {}, extraEnv: Record<string, string> = {}) {
    const step = stepById(id);
    const env: Record<string, string> = { PATH: process.env.PATH ?? "", HOME: work, RUNNER_TEMP: path.join(work, "tmp"), GITHUB_OUTPUT: path.join(work, `${id}.out`), ...extraEnv };
    fs.mkdirSync(env.RUNNER_TEMP!, { recursive: true });
    fs.writeFileSync(env.GITHUB_OUTPUT!, "");
    for (const [name, value] of Object.entries(step.env ?? {})) {
      env[name] = value
        .replace(/\$\{\{\s*strategy\.job-index\s*\}\}/g, extraEnv.JOB_INDEX ?? "0")
        .replace(/\$\{\{\s*(inputs\.([a-z0-9-]+)|steps\.download\.outputs\.([a-z0-9-]+))\s*\}\}/g, (_all, _expr, input?: string, output?: string) =>
          input ? (inputs[input] ?? action.inputs[input]?.default ?? "") : (outputs[output!] ?? "")
        );
    }
    // The stand-in server answers in this process, so the script runs asynchronously.
    const result = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
      // As the runner runs a composite step's bash script.
      const child = spawn("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", step.run!], { cwd: work, env });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
      child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
      child.on("close", (status) => resolve({ status, stdout, stderr }));
    });
    const written = Object.fromEntries(
      fs.readFileSync(env.GITHUB_OUTPUT!, "utf8").split("\n").filter(Boolean).map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)])
    );
    return { ...result, outputs: written as Record<string, string> };
  }

  const inputs = (extra: Record<string, string> = {}) => ({ "l2m-url": `${base}/`, "api-key": KEY, set: "set_1", command: "python agent.py --flag 'a b'", ...extra });

  function freshWork() {
    work = fs.mkdtempSync(path.join(os.tmpdir(), "l2m-action-"));
  }

  it("downloads the CLI without the key (the download is public), checks it and names its version", async () => {
    freshWork();
    const download = await runStep("download", inputs());
    expect(download.stderr).toBe("");
    expect(download.status).toBe(0);
    expect(download.outputs["cli-version"]).toBe("9.9.9");
    expect(fs.readFileSync(download.outputs.cli!, "utf8")).toBe(FAKE_CLI);
    expect(seen).toEqual([{ url: "/cli/l2m.mjs", authorization: undefined }]);
    expect(download.stdout).toContain(`l2m 9.9.9 from ${base}/cli/l2m.mjs`);
    // The key shows only in the runner's mask command, which the runner hides.
    expect(download.stdout.split("\n").filter((line) => line.includes(KEY))).toEqual([`::add-mask::${KEY}`]);
  });

  it("falls back to /api/cli/ when a proxy answers /cli/ with the studio's page", async () => {
    freshWork();
    mode = "html-then-api";
    const download = await runStep("download", inputs());
    expect(download.status).toBe(0);
    expect(seen.map((entry) => entry.url)).toEqual(["/cli/l2m.mjs", "/api/cli/l2m.mjs"]);
  });

  it("stops with a clear error when the address serves no CLI, or a file that does not match its digest", async () => {
    freshWork();
    mode = "html";
    const html = await runStep("download", inputs());
    expect(html.status).toBe(2);
    expect(html.stdout).toContain("did not serve the l2m CLI at /cli/l2m.mjs or /api/cli/l2m.mjs");
    expect(html.stdout).toContain("upgrade an older one");
    mode = "bad-digest";
    const digest = await runStep("download", inputs());
    expect(digest.status).toBe(2);
    expect(digest.stdout).toContain("does not match the SHA-256");
  });

  it("runs agent replay with the inputs as flags, the key in the environment and the command through bash", async () => {
    freshWork();
    const download = await runStep("download", inputs());
    const record = path.join(work, "record.json");
    const replay = await runStep(
      "replay",
      inputs({ client: "cl_1", toolset: "support", "mcp-mode": "lenient", repeats: "2", timeout: "30", junit: "reports/agent.xml" }),
      { cli: download.outputs.cli! },
      { FAKE_CLI_RECORD: record, FAKE_CLI_EXIT: "1", GITHUB_JOB: "agent-replay", JOB_INDEX: "2" }
    );
    expect(replay.status).toBe(1);
    expect(replay.outputs["exit-code"]).toBe("1");
    expect(replay.outputs["artifact-name"]).toBe("l2m-agent-replay-junit-agent-replay-2-set_1");
    const called = JSON.parse(fs.readFileSync(record, "utf8")) as { args: string[]; apiUrl: string; key: string };
    expect(called.args).toEqual([
      "agent", "replay", "--set", "set_1", "--client", "cl_1", "--toolset", "support", "--mcp", "lenient", "--repeats", "2", "--timeout", "30",
      "--junit", "reports/agent.xml", "--", "bash", "-c", "python agent.py --flag 'a b'"
    ]);
    expect(called.apiUrl).toBe(base);
    expect(called.key).toBe(KEY);
    expect(fs.existsSync(path.join(work, "reports"))).toBe(true);
    expect(`${replay.stdout}${replay.stderr}`).not.toContain(KEY);
  });

  it("names the artifact as asked, made safe for an artifact name", async () => {
    freshWork();
    const download = await runStep("download", inputs());
    const replay = await runStep("replay", inputs({ junit: "r.xml", "artifact-name": "agent replay/py3.12" }), { cli: download.outputs.cli! }, { FAKE_CLI_RECORD: path.join(work, "r.json") });
    expect(replay.outputs["artifact-name"]).toBe("agent-replay-py3.12");
  });

  it("leaves optional flags out when their inputs are empty, and passes exit 0 on", async () => {
    freshWork();
    const download = await runStep("download", inputs());
    const record = path.join(work, "record.json");
    const replay = await runStep("replay", inputs(), { cli: download.outputs.cli! }, { FAKE_CLI_RECORD: record });
    expect(replay.status).toBe(0);
    expect(replay.outputs["exit-code"]).toBe("0");
    // No report asked for: no artifact name, so the upload step is skipped.
    expect(replay.outputs["artifact-name"]).toBeUndefined();
    expect((JSON.parse(fs.readFileSync(record, "utf8")) as { args: string[] }).args).toEqual(["agent", "replay", "--set", "set_1", "--", "bash", "-c", "python agent.py --flag 'a b'"]);
  });
});
