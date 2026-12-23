/**
 * The single-file CLI (scripts/bundle.mjs, served by the API at GET /cli/l2m.mjs): built into a temporary folder with
 * no node_modules anywhere above it, it runs under plain node and knows its version.
 */
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GUARD_BENCHMARK_UNAVAILABLE } from "./guard-benchmark-unavailable";

const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const version = (JSON.parse(fs.readFileSync(path.join(packageDir, "package.json"), "utf8")) as { version: string }).version;
const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "l2m-bundle-"));
const bundle = path.join(outDir, "l2m.mjs");

function run(args: string[], env: Record<string, string> = {}) {
  // A bare environment and a folder with no node_modules: only Node.js and the one file.
  return spawnSync(process.execPath, [bundle, ...args], { cwd: outDir, env: { PATH: process.env.PATH ?? "", ...env }, encoding: "utf8", timeout: 30_000 });
}

beforeAll(() => {
  const built = spawnSync(process.execPath, [path.join(packageDir, "scripts/bundle.mjs"), "--out", outDir], { cwd: packageDir, encoding: "utf8", timeout: 120_000 });
  expect(built.stderr).toBe("");
  expect(built.status).toBe(0);
}, 120_000);

afterAll(() => {
  fs.rmSync(outDir, { recursive: true, force: true });
});

describe("single-file CLI", () => {
  it("is one file, outside any node_modules, with its version, size and digest beside it", () => {
    expect(fs.readdirSync(outDir).sort()).toEqual(["l2m.json", "l2m.mjs"]);
    let dir = outDir;
    while (path.dirname(dir) !== dir) {
      expect(fs.existsSync(path.join(dir, "node_modules")), dir).toBe(false);
      dir = path.dirname(dir);
    }
    const bytes = fs.readFileSync(bundle);
    const meta = JSON.parse(fs.readFileSync(path.join(outDir, "l2m.json"), "utf8")) as Record<string, unknown>;
    expect(meta).toEqual({ name: "l2m", version, bytes: bytes.length, sha256: crypto.createHash("sha256").update(bytes).digest("hex"), node: ">=20" });
    const text = bytes.toString("utf8");
    expect(text.startsWith("#!/usr/bin/env node\n")).toBe(true);
    expect(text).toContain(`// l2m ${version}:`);
    // L2M's own licence and the bundled third-party licences.
    expect(text).toContain("Software in this file, with its licence");
    expect(text).toContain("L2M (the l2m command line)\n\nMIT License\n\nCopyright (c) 2026 TensorGreed");
    expect(text).toMatch(/\nzod@\d/);
    // Small enough to download in every CI job.
    expect(bytes.length).toBeLessThan(3 * 1024 * 1024);
  });

  it("has the release's version: the CLI package is versioned with the repository", () => {
    const rootVersion = (JSON.parse(fs.readFileSync(path.join(packageDir, "../../package.json"), "utf8")) as { version: string }).version;
    expect(version).toBe(rootVersion);
  });

  it("prints its version and help under plain node", () => {
    const versionRun = run(["--version"]);
    expect(versionRun.status).toBe(0);
    expect(versionRun.stdout.trim()).toBe(version);
    const help = run(["--help"]);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("l2m agent replay --set <goldenSetId>");
    const agentHelp = run(["agent", "--help"]);
    expect(agentHelp.status).toBe(0);
    expect(agentHelp.stdout).toContain("l2m agent record --agent <id>");
  });

  it("runs the API commands: agent replay asks for the API it needs", () => {
    const replay = run(["agent", "replay", "--set", "set_1", "--", "node", "agent.js"]);
    expect(replay.status).toBe(2);
    expect(replay.stderr).toContain("Set --api-url or L2M_API_URL");
  });

  it("leaves the benchmark and the model files out, and says where to run them", () => {
    const benchmark = run(["guard", "benchmark", "--builtin"]);
    expect(benchmark.status).toBe(2);
    expect(benchmark.stderr.trim()).toBe(GUARD_BENCHMARK_UNAVAILABLE);
    const models = run(["models", "list"]);
    expect(models.status).toBe(2);
    expect(models.stderr).toContain("l2m models needs the l2m-ner package");
  });
});
