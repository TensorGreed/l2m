// Prints the id of the Pages run whose site is the one deployed last: the newest successful run of
// .github/workflows/pages.yml on main that still has an unexpired `github-pages` artifact. Runs without one
// (a run whose build was skipped, or whose artifact expired) are passed over. Prints nothing when no run has it.
//
//   GH_REPO=<owner/repo> node scripts/pages-previous-run.mjs [--limit <runs to look at, default 20>]
// Needs the gh CLI with GH_TOKEN (actions: read).
import { execFileSync } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const ARTIFACT = "github-pages";

/** The newest run (as listed, newest first) with an unexpired github-pages artifact, or undefined. */
export function pickRun(runs, artifactsOf) {
  for (const run of runs) {
    if (run?.conclusion !== "success" || run?.headBranch !== "main") continue;
    const artifacts = artifactsOf(run.databaseId);
    if (artifacts.some((artifact) => artifact?.name === ARTIFACT && artifact?.expired !== true)) return run.databaseId;
  }
  return undefined;
}

/** Looks up the runs and their artifacts with gh. `gh` runs a gh command and returns its stdout. */
export function previousRun({ repo, limit = 20, gh }) {
  const runs = JSON.parse(
    gh(["run", "list", "--repo", repo, "--workflow", "pages.yml", "--branch", "main", "--status", "success", "--limit", String(limit), "--json", "databaseId,conclusion,headBranch"])
  );
  if (!Array.isArray(runs)) throw new Error("gh run list did not give a list");
  return pickRun(runs, (id) => {
    const answer = JSON.parse(gh(["api", `repos/${repo}/actions/runs/${id}/artifacts?name=${ARTIFACT}`]));
    return Array.isArray(answer?.artifacts) ? answer.artifacts : [];
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const repo = process.env.GH_REPO || process.env.GITHUB_REPOSITORY;
  if (!repo) {
    console.error("Set GH_REPO (owner/repo).");
    process.exit(1);
  }
  const index = process.argv.indexOf("--limit");
  const limit = index < 0 ? 20 : Number(process.argv[index + 1]);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    console.error("--limit needs a whole number from 1 to 100.");
    process.exit(1);
  }
  const gh = (args) => execFileSync("gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
  const id = previousRun({ repo, limit, gh });
  if (id !== undefined) console.log(id);
}
