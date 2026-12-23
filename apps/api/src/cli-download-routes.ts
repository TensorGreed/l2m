/**
 * The single-file `l2m` CLI, downloaded from the deployment it is used against, so a CI job needs only Node.js 20 or
 * later and nothing hosted anywhere else:
 *
 *   GET /cli/l2m.mjs       the CLI (packages/cli/dist/l2m.mjs, built by `pnpm build` or the release image)
 *   GET /cli/version       its version, size and SHA-256 as JSON
 *
 * Both also answer under /api/cli/..., for a reverse proxy that forwards only /api/ to the API. No sign-in: the file
 * is the same for everyone and holds nothing about the deployment. Fixed paths only (no parameter reaches the file
 * system). The file is read again only when it or l2m.json changes (size or modification time), and answers carry an ETag (its
 * SHA-256), so `If-None-Match` gets a 304. Before the CLI is built (a fresh checkout), both answer 404 saying how to
 * build it.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

export const CLI_DOWNLOAD_PATHS = ["/cli/l2m.mjs", "/api/cli/l2m.mjs"] as const;
export const CLI_VERSION_PATHS = ["/cli/version", "/api/cli/version"] as const;
export const CLI_VERSION_HEADER = "x-l2m-cli-version";
export const CLI_SHA256_HEADER = "x-l2m-cli-sha256";
export const CLI_NOT_BUILT_MESSAGE =
  "The l2m CLI download has not been built on this server. Build it with `pnpm --filter @ai-orchestrator/cli bundle` (or `pnpm build`) from the repository root, then try again. Release images include it.";

/** packages/cli/dist, next to apps/api in a checkout and in the API image alike. */
export function defaultCliDistDir(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../packages/cli/dist");
}

interface CliFile {
  bytes: Buffer;
  sha256: string;
  version: string | null;
  size: number;
  mtimeMs: number;
  /** l2m.json's modification time (0 when missing): a rebuild that rewrites only it is picked up too. */
  metaMtimeMs: number;
}

export interface CliDownloadRoutesOptions {
  /** The folder holding l2m.mjs and l2m.json (tests pass their own). */
  distDir?: string;
}

function readVersion(distDir: string): string | null {
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(distDir, "l2m.json"), "utf8")) as { version?: unknown };
    return typeof meta.version === "string" && /^[0-9A-Za-z.+-]{1,64}$/.test(meta.version) ? meta.version : null;
  } catch {
    return null;
  }
}

/** Matches `If-None-Match` against the ETag: a list, weak forms and `*` included. */
function notModified(request: FastifyRequest, etag: string): boolean {
  const header = request.headers["if-none-match"];
  if (typeof header !== "string") return false;
  return header.split(",").some((entry) => {
    const tag = entry.trim().replace(/^W\//, "");
    return tag === "*" || tag === etag;
  });
}

export function registerCliDownloadRoutes(app: FastifyInstance, options: CliDownloadRoutesOptions = {}): void {
  const distDir = options.distDir ?? defaultCliDistDir();
  const bundlePath = path.join(distDir, "l2m.mjs");
  let cached: CliFile | null = null;

  async function load(): Promise<CliFile | null> {
    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(bundlePath);
    } catch {
      cached = null;
      return null;
    }
    if (!stat.isFile()) return null;
    const metaMtimeMs = await fs.promises.stat(path.join(distDir, "l2m.json")).then((meta) => meta.mtimeMs, () => 0);
    if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs && cached.metaMtimeMs === metaMtimeMs) return cached;
    let bytes: Buffer;
    try {
      bytes = await fs.promises.readFile(bundlePath);
    } catch {
      return null;
    }
    cached = {
      bytes,
      sha256: crypto.createHash("sha256").update(bytes).digest("hex"),
      version: readVersion(distDir),
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      metaMtimeMs
    };
    return cached;
  }

  const sendFile = async (request: FastifyRequest, reply: FastifyReply) => {
    const file = await load();
    if (!file) {
      return reply.code(404).header("content-type", "text/plain; charset=utf-8").header("cache-control", "no-store").send(`${CLI_NOT_BUILT_MESSAGE}\n`);
    }
    const etag = `"${file.sha256}"`;
    reply
      .header("etag", etag)
      // Revalidated on every use: an upgraded deployment serves its own CLI at once.
      .header("cache-control", "no-cache")
      .header(CLI_SHA256_HEADER, file.sha256);
    if (file.version) reply.header(CLI_VERSION_HEADER, file.version);
    if (notModified(request, etag)) return reply.code(304).send();
    return reply
      .header("content-type", "text/javascript; charset=utf-8")
      .header("content-disposition", 'inline; filename="l2m.mjs"')
      .send(file.bytes);
  };

  const sendVersion = async (_request: FastifyRequest, reply: FastifyReply) => {
    const file = await load();
    reply.header("cache-control", "no-cache");
    if (!file) return reply.code(404).send({ error: CLI_NOT_BUILT_MESSAGE, code: "cli_not_built" });
    return { name: "l2m", version: file.version, bytes: file.bytes.length, sha256: file.sha256, node: ">=20", path: CLI_DOWNLOAD_PATHS[0] };
  };

  for (const route of CLI_DOWNLOAD_PATHS) app.get(route, sendFile);
  for (const route of CLI_VERSION_PATHS) app.get(route, sendVersion);
}
