/**
 * The CLI's version: the release it was built from. The single-file download (`GET /cli/l2m.mjs`, built by
 * scripts/bundle.mjs) has it written in at build time; run from a checkout or the API image, it is read from this
 * package's package.json (kept at the release version with the rest of the workspace).
 */
import fs from "node:fs";

declare const __L2M_CLI_VERSION__: string | undefined;

export function cliVersion(): string {
  if (typeof __L2M_CLI_VERSION__ === "string") return __L2M_CLI_VERSION__;
  try {
    const manifest = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version?: unknown };
    return typeof manifest.version === "string" ? manifest.version : "unknown";
  } catch {
    return "unknown";
  }
}
