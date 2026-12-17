// Holds lsquarem.com/install.sh back until the images of the release it pins are published.
//
// A release pull request moves docs/install.sh to the new version (default_version=vX.Y.Z), and its merge
// redeploys the site. The images are built later, from the tag, by .github/workflows/release-images.yml.
// The Pages workflow runs this after it assembles _site/:
//   - every quickstart image (the ghcr.io images in docker-compose.quickstart.yml) has the pinned tag in GHCR:
//     _site/install.sh stays as built;
//   - one is missing, or GHCR cannot be asked: _site/install.sh is replaced by the one deployed last (from
//     --previous), and a warning says so. The rest of the site deploys as usual;
//   - and there is no install.sh deployed last: exit 1, so the deploy stops and the old site stays live.
// When the release workflow finishes, it starts the Pages workflow again (workflow_run), and the new pin goes out.
//
// The check is an anonymous pull-token request and a manifest HEAD per image: the images are public.
//
//   node scripts/install-pin-gate.mjs [--site <dir>] [--previous <dir>] [--compose <file>] [--dry-run]
//   (defaults: _site and docker-compose.quickstart.yml in the repository)
//   --dry-run reports what it would do, changes no file and exits 0 unless the inputs cannot be read
//   (the pull request check runs it so, since a release PR pins images that are not built yet).
import { existsSync, promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REGISTRY = "ghcr.io";
const MANIFEST_TYPES = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json"
].join(", ");

/** The release install.sh installs by default (its default_version=), or undefined. */
export function installPin(script) {
  return script.match(/^\s*default_version=(v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\s*$/m)?.[1];
}

/** The GHCR repositories of the quickstart compose file's images, such as tensorgreed/l2m. */
export function quickstartImages(compose) {
  const repos = [...compose.matchAll(/^\s*image:\s*["']?ghcr\.io\/([a-z0-9._/-]+):\$\{L2M_VERSION\b/gm)].map((match) => match[1]);
  return [...new Set(repos)];
}

/** ghcr.io images in the compose file whose tag does not follow L2M_VERSION: the gate could not check them. */
export function ungatedImages(compose) {
  return [...compose.matchAll(/^\s*image:\s*["']?(ghcr\.io\/[^\s"']+)/gm)].map((match) => match[1]).filter((ref) => !/^ghcr\.io\/[a-z0-9._/-]+:\$\{L2M_VERSION\b/.test(ref));
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Whether <repo>:<tag> is in GHCR: "present", "missing" (the registry says 404), or "unknown" (any other answer or
 * a network error, after <attempts> tries).
 */
export async function imageStatus(repo, tag, { fetchImpl = fetch, attempts = 3, sleep = wait, timeoutMs = 15000 } = {}) {
  let last = "no answer";
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if (attempt > 1) await sleep(2000 * (attempt - 1));
    try {
      const tokenResponse = await fetchImpl(`https://${REGISTRY}/token?service=${REGISTRY}&scope=repository:${repo}:pull`, {
        signal: AbortSignal.timeout(timeoutMs)
      });
      if (!tokenResponse.ok) {
        last = `token request answered ${tokenResponse.status}`;
        continue;
      }
      const token = (await tokenResponse.json())?.token;
      if (typeof token !== "string" || token === "") {
        last = "token request gave no token";
        continue;
      }
      const response = await fetchImpl(`https://${REGISTRY}/v2/${repo}/manifests/${encodeURIComponent(tag)}`, {
        method: "HEAD",
        headers: { Authorization: `Bearer ${token}`, Accept: MANIFEST_TYPES },
        signal: AbortSignal.timeout(timeoutMs)
      });
      if (response.status === 200) return { status: "present" };
      if (response.status === 404) return { status: "missing" };
      last = `manifest request answered ${response.status}`;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
  }
  return { status: "unknown", reason: last };
}

/**
 * What to deploy: "new" when every image is present; else "previous" when there is a previous install.sh with a
 * pin; else "fail".
 */
export function decide({ pin, statuses, previousPin }) {
  const notReady = statuses.filter((entry) => entry.status !== "present");
  if (notReady.length === 0) return { action: "new" };
  const why = notReady.map((entry) => `${REGISTRY}/${entry.repo}:${pin} is ${entry.status}${entry.reason ? ` (${entry.reason})` : ""}`).join("; ");
  if (previousPin) return { action: "previous", why };
  return { action: "fail", why };
}

/** Runs the gate on an assembled site. Returns the exit code. */
export async function run({ site, previous, compose, dryRun = false, fetchImpl = fetch, sleep = wait, log = console.log }) {
  const siteScript = path.join(site, "install.sh");
  if (!existsSync(siteScript)) {
    log(`::error title=install.sh gate::${siteScript} is missing.`);
    return 1;
  }
  const pin = installPin(await fs.readFile(siteScript, "utf8"));
  if (!pin) {
    log(`::error title=install.sh gate::${siteScript} has no default_version=v<version> line.`);
    return 1;
  }
  const composeText = await fs.readFile(compose, "utf8");
  const ungated = ungatedImages(composeText);
  if (ungated.length > 0) {
    log(`::error title=install.sh gate::${compose} has ghcr.io images whose tag is not \${L2M_VERSION:-...}: ${ungated.join(", ")}.`);
    return 1;
  }
  const repos = quickstartImages(composeText);
  if (repos.length === 0) {
    log(`::error title=install.sh gate::${compose} names no ghcr.io image with an \${L2M_VERSION...} tag.`);
    return 1;
  }

  const statuses = [];
  for (const repo of repos) statuses.push({ repo, ...(await imageStatus(repo, pin, { fetchImpl, sleep })) });

  const previousScript = previous ? path.join(previous, "install.sh") : undefined;
  let previousText;
  if (previousScript && existsSync(previousScript)) previousText = await fs.readFile(previousScript, "utf8");
  const previousPin = previousText === undefined ? undefined : installPin(previousText);

  const decision = decide({ pin, statuses, previousPin });
  if (dryRun) {
    log(`Dry run: install.sh pins ${pin}; ${decision.action === "new" ? "its images are published, so it would deploy as built" : `${decision.why}, so a deploy would ${decision.action === "previous" ? `keep the install.sh deployed last (${previousPin})` : "stop"}`}.`);
    return 0;
  }
  if (decision.action === "new") {
    log(`install.sh pins ${pin}; its images are published: ${repos.map((repo) => `${REGISTRY}/${repo}:${pin}`).join(", ")}`);
    return 0;
  }
  if (decision.action === "previous") {
    await fs.writeFile(siteScript, previousText);
    log(`::warning title=install.sh kept at ${previousPin}::${decision.why}. The site deploys with the install.sh deployed last (${previousPin}); the release workflow redeploys the site when the ${pin} images are published.`);
    return 0;
  }
  log(`::error title=install.sh gate::${decision.why}, and there is no install.sh deployed last to keep. The deploy stops so the live site stays as it is; the release workflow redeploys the site when the ${pin} images are published.`);
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === "--dry-run") continue;
    if (["--site", "--previous", "--compose"].includes(args[index])) {
      index += 1;
      continue;
    }
    console.log(`::error title=install.sh gate::Unknown argument ${args[index]}.`);
    process.exit(1);
  }
  const option = (name) => {
    const index = args.indexOf(name);
    if (index < 0) return undefined;
    const value = args[index + 1];
    if (value === undefined || value.trim() === "" || value.startsWith("--")) {
      console.log(`::error title=install.sh gate::${name} needs a value.`);
      process.exit(1);
    }
    return value;
  };
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const previous = option("--previous");
  process.exitCode = await run({
    site: path.resolve(option("--site") ?? path.join(repoRoot, "_site")),
    previous: previous ? path.resolve(previous) : undefined,
    compose: path.resolve(option("--compose") ?? path.join(repoRoot, "docker-compose.quickstart.yml")),
    dryRun: args.includes("--dry-run")
  });
}
