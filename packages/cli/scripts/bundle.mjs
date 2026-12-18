#!/usr/bin/env node
/**
 * Builds the single-file CLI: dist/l2m.mjs, one ES module that runs on Node.js 20 or later with no install and no
 * node_modules, and dist/l2m.json (its version, size and SHA-256). The API serves both (GET /cli/l2m.mjs,
 * GET /cli/version), so a CI job downloads the CLI from the deployment it tests, at the same version.
 *
 * Left out, to keep the file small: `l2m guard benchmark` (it needs the rule and workflow engines; the download
 * prints where to run it) and `l2m models` (the l2m-ner package, loaded only for that command; the CLI's own message
 * says to use the l2m-ner image). L2M's licence and those of the bundled third-party packages are appended to the file.
 *
 *   node scripts/bundle.mjs [--out <dir>]
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const BUNDLE_FILE = "l2m.mjs";
export const BUNDLE_META_FILE = "l2m.json";
/** Workspace packages the download must never contain (see above). */
const LEFT_OUT = ["packages/workflow-engine/", "packages/guard-sdk/", "packages/ner/", "packages/agent-runtime/", "packages/provider-sdk/"];

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

/** The folder of the installed package a bundled input file belongs to (`.../node_modules/<name>` or `@scope/<name>`). */
function packageRootOf(input) {
  const marker = "node_modules/";
  const at = input.lastIndexOf(marker);
  if (at < 0) return null;
  const rest = input.slice(at + marker.length).split("/");
  const depth = rest[0]?.startsWith("@") ? 2 : 1;
  return path.resolve(packageDir, input.slice(0, at + marker.length) + rest.slice(0, depth).join("/"));
}

function licenceNotices(inputs) {
  const roots = [...new Set(inputs.map(packageRootOf).filter((root) => root !== null))].sort();
  // L2M's own licence first: most of the file is L2M source.
  const notices = [`L2M (the l2m command line)\n\n${fs.readFileSync(path.join(packageDir, "../../LICENSE"), "utf8").trim()}`];
  for (const root of roots) {
    const manifest = readJson(path.join(root, "package.json"));
    const licenceFile = fs.readdirSync(root).find((name) => /^(licen[cs]e|copying)(\.|$)/i.test(name));
    const text = licenceFile ? fs.readFileSync(path.join(root, licenceFile), "utf8").trim() : `License: ${manifest.license ?? "see the package"}`;
    notices.push(`${manifest.name}@${manifest.version}\n\n${text}`);
  }
  return notices;
}

export async function bundleCli({ outDir = path.join(packageDir, "dist") } = {}) {
  const version = readJson(path.join(packageDir, "package.json")).version;
  if (typeof version !== "string" || !version) throw new Error("packages/cli/package.json has no version");
  const result = await esbuild.build({
    absWorkingDir: packageDir,
    entryPoints: ["src/bundle-entry.ts"],
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node20",
    minify: true,
    legalComments: "none",
    write: false,
    metafile: true,
    logLevel: "silent",
    define: { __L2M_CLI_VERSION__: JSON.stringify(version) },
    // Loaded only by `l2m models`, which says to use the l2m-ner image when the package is missing.
    external: ["@ai-orchestrator/ner", "@ai-orchestrator/ner/*"],
    banner: {
      js: [
        "#!/usr/bin/env node",
        `// l2m ${version}: the L2M command line in one file. Needs Node.js 20 or later; nothing to install.`,
        "// Served by your L2M deployment at /cli/l2m.mjs. Run: node l2m.mjs --help"
      ].join("\n")
    },
    plugins: [
      {
        name: "l2m-leave-out-guard-benchmark",
        setup(build) {
          build.onResolve({ filter: /^\.\/guard-benchmark$/ }, () => ({ path: path.join(packageDir, "src/guard-benchmark-unavailable.ts") }));
        }
      }
    ]
  });
  const inputs = Object.keys(result.metafile.inputs);
  const leaked = inputs.filter((input) => LEFT_OUT.some((dir) => input.replace(/^(\.\.\/)+/, "packages/").includes(dir)));
  if (leaked.length > 0) throw new Error(`The single-file CLI must not contain ${leaked.slice(0, 3).join(", ")}`);
  for (const output of Object.values(result.metafile.outputs)) {
    const externals = output.imports.filter((entry) => entry.external && !entry.path.startsWith("node:") && !entry.path.startsWith("@ai-orchestrator/ner"));
    if (externals.length > 0) throw new Error(`The single-file CLI imports ${externals.map((entry) => entry.path).join(", ")} at run time`);
  }
  const code = result.outputFiles[0].text;
  const notices = licenceNotices(inputs);
  const licences = `\n/*\nSoftware in this file, with its licence:\n\n${notices.join("\n\n----------------------------------------\n\n").replaceAll("*/", "* /")}\n*/\n`;
  const bytes = Buffer.from(code + licences, "utf8");
  fs.mkdirSync(outDir, { recursive: true });
  const file = path.join(outDir, BUNDLE_FILE);
  const meta = { name: "l2m", version, bytes: bytes.length, sha256: crypto.createHash("sha256").update(bytes).digest("hex"), node: ">=20" };
  // Each file is written beside its final name and renamed over it, so a running API never reads half a file.
  const writeAtomic = (target, data) => {
    const temp = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(temp, data, { mode: 0o644 });
    fs.renameSync(temp, target);
  };
  writeAtomic(file, bytes);
  writeAtomic(path.join(outDir, BUNDLE_META_FILE), `${JSON.stringify(meta, null, 2)}\n`);
  return { file, ...meta };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const outAt = process.argv.indexOf("--out");
  const outDir = outAt >= 0 ? path.resolve(process.argv[outAt + 1] ?? "") : undefined;
  const built = await bundleCli(outDir ? { outDir } : {});
  process.stdout.write(`Built ${path.relative(process.cwd(), built.file) || built.file}: l2m ${built.version}, ${(built.bytes / 1024).toFixed(0)} KiB, sha256 ${built.sha256}\n`);
}
