// Run with: node --test scripts/pages-previous-run.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";

import { pickRun, previousRun } from "./pages-previous-run.mjs";

const pages = (expired = false) => [{ name: "github-pages", expired }];

test("pickRun passes over runs without an unexpired github-pages artifact", () => {
  const artifacts = { 3: [], 2: pages(true), 1: pages() };
  const runs = [3, 2, 1].map((databaseId) => ({ databaseId, conclusion: "success", headBranch: "main" }));
  assert.equal(pickRun(runs, (id) => artifacts[id]), 1);
});

test("pickRun takes the newest run that has it", () => {
  const runs = [5, 4].map((databaseId) => ({ databaseId, conclusion: "success", headBranch: "main" }));
  assert.equal(pickRun(runs, () => pages()), 5);
});

test("pickRun skips runs that are not successful or not on main, and other artifacts", () => {
  const runs = [
    { databaseId: 9, conclusion: "skipped", headBranch: "main" },
    { databaseId: 8, conclusion: "success", headBranch: "v0.2.0" },
    { databaseId: 7, conclusion: "success", headBranch: "main" }
  ];
  const asked = [];
  assert.equal(pickRun(runs, (id) => (asked.push(id), [{ name: "other", expired: false }])), undefined);
  assert.deepEqual(asked, [7]);
});

test("previousRun asks gh for the runs, then each run's artifacts in order", () => {
  const calls = [];
  const gh = (args) => {
    calls.push(args.join(" "));
    if (args[0] === "run") return JSON.stringify([{ databaseId: 12, conclusion: "success", headBranch: "main" }, { databaseId: 11, conclusion: "success", headBranch: "main" }]);
    if (args[1].includes("/runs/12/")) return JSON.stringify({ total_count: 0, artifacts: [] });
    return JSON.stringify({ total_count: 1, artifacts: pages() });
  };
  assert.equal(previousRun({ repo: "o/r", limit: 5, gh }), 11);
  assert.match(calls[0], /--workflow pages\.yml --branch main --status success --limit 5/);
  assert.deepEqual(calls.slice(1), ["api repos/o/r/actions/runs/12/artifacts?name=github-pages", "api repos/o/r/actions/runs/11/artifacts?name=github-pages"]);
});

test("previousRun gives undefined when no run has the artifact", () => {
  const gh = (args) => (args[0] === "run" ? "[]" : "{}");
  assert.equal(previousRun({ repo: "o/r", gh }), undefined);
});
