/**
 * GET /cli/l2m.mjs and /cli/version: the single-file CLI a CI job downloads from the deployment it tests.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import {
  CLI_DOWNLOAD_PATHS,
  CLI_NOT_BUILT_MESSAGE,
  CLI_SHA256_HEADER,
  CLI_VERSION_HEADER,
  CLI_VERSION_PATHS,
  defaultCliDistDir,
  registerCliDownloadRoutes
} from "./cli-download-routes.js";
import { parseConfig } from "./config.js";
import { AuthService } from "./services/auth-service.js";
import { SecretService } from "./services/secret-service.js";
import { openTestStore } from "./test-support/test-store.js";

const sha256 = (text: string) => crypto.createHash("sha256").update(text).digest("hex");

describe("CLI download routes", () => {
  let distDir: string;
  let app: FastifyInstance;

  beforeEach(async () => {
    distDir = fs.mkdtempSync(path.join(os.tmpdir(), "l2m-cli-dist-"));
    app = Fastify();
    registerCliDownloadRoutes(app, { distDir });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    fs.rmSync(distDir, { recursive: true, force: true });
  });

  function build(code: string, version = "9.8.7") {
    fs.writeFileSync(path.join(distDir, "l2m.mjs"), code);
    fs.writeFileSync(path.join(distDir, "l2m.json"), JSON.stringify({ name: "l2m", version }));
  }

  it("answers 404 with how to build it while the CLI is not built", async () => {
    for (const url of CLI_DOWNLOAD_PATHS) {
      const response = await app.inject({ method: "GET", url });
      expect(response.statusCode).toBe(404);
      expect(response.headers["content-type"]).toBe("text/plain; charset=utf-8");
      expect(response.body.trim()).toBe(CLI_NOT_BUILT_MESSAGE);
      expect(response.body).toContain("pnpm --filter @ai-orchestrator/cli bundle");
    }
    for (const url of CLI_VERSION_PATHS) {
      const response = await app.inject({ method: "GET", url });
      expect(response.statusCode).toBe(404);
      expect(response.json()).toEqual({ error: CLI_NOT_BUILT_MESSAGE, code: "cli_not_built" });
    }
  });

  it("serves the file as JavaScript with its version and an ETag, at both paths", async () => {
    const code = "#!/usr/bin/env node\nconsole.log('l2m');\n";
    build(code);
    for (const url of CLI_DOWNLOAD_PATHS) {
      const response = await app.inject({ method: "GET", url });
      expect(response.statusCode).toBe(200);
      expect(response.body).toBe(code);
      expect(response.headers["content-type"]).toBe("text/javascript; charset=utf-8");
      expect(response.headers.etag).toBe(`"${sha256(code)}"`);
      expect(response.headers[CLI_SHA256_HEADER]).toBe(sha256(code));
      expect(response.headers[CLI_VERSION_HEADER]).toBe("9.8.7");
      expect(response.headers["cache-control"]).toBe("no-cache");
      expect(response.headers["content-disposition"]).toBe('inline; filename="l2m.mjs"');
    }
    const head = await app.inject({ method: "HEAD", url: "/cli/l2m.mjs" });
    expect(head.statusCode).toBe(200);
    expect(head.headers.etag).toBe(`"${sha256(code)}"`);
    for (const url of CLI_VERSION_PATHS) {
      const version = await app.inject({ method: "GET", url });
      expect(version.statusCode).toBe(200);
      expect(version.json()).toEqual({ name: "l2m", version: "9.8.7", bytes: Buffer.byteLength(code), sha256: sha256(code), node: ">=20", path: "/cli/l2m.mjs" });
    }
  });

  it("answers 304 to a matching If-None-Match, and the new file once it is rebuilt", async () => {
    build("console.log(1);\n");
    const first = await app.inject({ method: "GET", url: "/cli/l2m.mjs" });
    const etag = first.headers.etag as string;
    for (const header of [etag, `W/${etag}`, `"other", ${etag}`, "*"]) {
      const again = await app.inject({ method: "GET", url: "/cli/l2m.mjs", headers: { "if-none-match": header } });
      expect(again.statusCode, header).toBe(304);
      expect(again.body).toBe("");
    }
    expect((await app.inject({ method: "GET", url: "/cli/l2m.mjs", headers: { "if-none-match": '"other"' } })).statusCode).toBe(200);

    // A rebuild (other size and time) is picked up without a restart.
    build("console.log('rebuilt, longer');\n", "9.8.8");
    const future = new Date(Date.now() + 5_000);
    fs.utimesSync(path.join(distDir, "l2m.mjs"), future, future);
    const rebuilt = await app.inject({ method: "GET", url: "/cli/l2m.mjs", headers: { "if-none-match": etag } });
    expect(rebuilt.statusCode).toBe(200);
    expect(rebuilt.body).toBe("console.log('rebuilt, longer');\n");
    expect(rebuilt.headers[CLI_VERSION_HEADER]).toBe("9.8.8");
  });

  it("picks up a new l2m.json written after the file (a rebuild under a running API)", async () => {
    fs.writeFileSync(path.join(distDir, "l2m.mjs"), "same bytes");
    fs.writeFileSync(path.join(distDir, "l2m.json"), JSON.stringify({ version: "1.0.0" }));
    expect((await app.inject({ method: "GET", url: "/cli/l2m.mjs" })).headers[CLI_VERSION_HEADER]).toBe("1.0.0");
    fs.writeFileSync(path.join(distDir, "l2m.json"), JSON.stringify({ version: "1.0.1" }));
    const future = new Date(Date.now() + 5_000);
    fs.utimesSync(path.join(distDir, "l2m.json"), future, future);
    expect((await app.inject({ method: "GET", url: "/cli/l2m.mjs" })).headers[CLI_VERSION_HEADER]).toBe("1.0.1");
    expect((await app.inject({ method: "GET", url: "/cli/version" })).json().version).toBe("1.0.1");
  });

  it("serves no version header from an unreadable or odd l2m.json, and the file still", async () => {
    fs.writeFileSync(path.join(distDir, "l2m.mjs"), "x");
    fs.writeFileSync(path.join(distDir, "l2m.json"), JSON.stringify({ version: "1.0\r\nset-cookie: a=b" }));
    const response = await app.inject({ method: "GET", url: "/cli/l2m.mjs" });
    expect(response.statusCode).toBe(200);
    expect(response.headers[CLI_VERSION_HEADER]).toBeUndefined();
    expect((await app.inject({ method: "GET", url: "/cli/version" })).json().version).toBeNull();
  });

  it("reaches nothing but the one file: other names and traversal attempts are not routes", async () => {
    build("x");
    fs.writeFileSync(path.join(distDir, "secret.txt"), "no");
    for (const url of [
      "/cli/secret.txt",
      "/cli/l2m.json",
      "/cli/../cli/secret.txt",
      "/cli/%2e%2e/secret.txt",
      "/cli/l2m.mjs/../secret.txt",
      "/cli/l2m.mjs%00.txt",
      "/cli/",
      "/cli"
    ]) {
      const response = await app.inject({ method: "GET", url });
      expect(response.body, url).not.toBe("no");
      expect([200, 404], url).toContain(response.statusCode);
      if (response.statusCode === 200) expect(response.body, url).toBe("x");
    }
  });

  it("points at packages/cli/dist by default", () => {
    expect(defaultCliDistDir().split(path.sep).slice(-3)).toEqual(["packages", "cli", "dist"]);
  });
});

describe("CLI download in the app", () => {
  let tempDir: string;
  let app: FastifyInstance;

  afterAll(async () => {
    await app?.close();
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("needs no sign-in and no configuration", async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "l2m-cli-app-"));
    const store = await openTestStore(path.join(tempDir, "orchestrator.db"));
    const config = parseConfig({
      LOG_LEVEL: "warn",
      SEED_SAMPLE_WORKFLOWS: "false",
      SECRET_MASTER_KEY_BASE64: "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=",
      COOKIE_SECURE: "false",
      MCP_PROBE_INTERVAL_MS: "0",
      OLLAMA_BASE_URL: "http://127.0.0.1:9",
      GIT_SYNC_WORKDIR: path.join(tempDir, "sync")
    });
    app = await createApp(config, store, new SecretService(store, config.SECRET_MASTER_KEY_BASE64), new AuthService(store, config.SESSION_TTL_HOURS));
    const built = fs.existsSync(path.join(defaultCliDistDir(), "l2m.mjs"));
    for (const url of ["/cli/l2m.mjs", "/api/cli/l2m.mjs"]) {
      const response = await app.inject({ method: "GET", url });
      // Built by `pnpm build`; a bare `pnpm test` in a fresh checkout has no file yet.
      expect(response.statusCode, url).toBe(built ? 200 : 404);
      if (built) {
        expect(response.headers["content-type"]).toBe("text/javascript; charset=utf-8");
        expect(response.body.startsWith("#!/usr/bin/env node\n")).toBe(true);
      } else {
        expect(response.body).toContain(CLI_NOT_BUILT_MESSAGE);
      }
    }
    const version = await app.inject({ method: "GET", url: "/cli/version" });
    expect(version.statusCode).toBe(built ? 200 : 404);
  }, 60_000);
});
