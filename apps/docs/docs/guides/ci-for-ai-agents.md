---
title: "CI for AI agents: golden runs, replay, release gate"
description: "Regression-test AI agents in CI: golden runs, golden sets, l2m replay run and l2m agent replay for agents outside L2M, JUnit output and a release gate."
---

# CI for AI agents

A prompt edit, a model upgrade or a new tool can change what an agent does as much as a code change can, but most teams ship those changes untested. **CI for AI agents** treats them like code: keep a set of known-good runs, replay every change against them, fail the build on a regression, and only let a version reach production after it passed.

L2M does this on your own deployment, with the `l2m` command line in your pipeline. The loop:

```text
good run ──Save as golden──▶ golden set ──l2m replay run --set──▶ pass / fail / inconclusive ──▶ l2m release publish
```

## 1. Save golden runs

A **golden run** is a run kept as a reference: its input, every node's result, its MCP calls and, when recorded, its model calls.

1. In the editor, open **⋯** and turn on **Record MCP calls**, then run the workflow on a realistic input. Without a cassette, a replay cannot answer MCP calls and is inconclusive.
2. On the **Runs** page, choose **Save as golden** on the finished run, and give it a name.

Repeat for the cases that matter: the common path, the edge cases, the runs that went wrong once. To build cases from real traffic instead, turn on [production capture](../product/production-capture.md): it samples production runs with personal data masked, and you promote the useful ones.

Secrets are scrubbed before anything is stored, and golden runs are kept until you delete them.

## 2. Group them into a golden set

On **Evaluations → Golden sets**, create a set for the workflow and add its golden runs. Each becomes a case: the recorded input goes in, the recorded output is what the candidate is compared with.

**Run replay** on the set to try it from the studio first. The dialog asks the server for an estimate (cases, model calls, cost) before it lets you start. Without custom scorers, each case is scored on its status and on JSON equality with the golden output. Other scorers (JSON schema, text similarity, tool sequence, budget, an LLM judge) are listed in [Scorers](../product/golden-sets.md#scorers).

## 3. Replay every change in the pipeline

The `l2m` command line ships in the API image, so a pipeline needs only Docker: no checkout and no Node.js. It reads the deployment from two variables. Use a builder API key with edit access (`workflow:write`) to the workflow, kept in your CI secret store: a `--file` candidate is unsaved workflow code, so run access alone is not enough.

```bash
export L2M_API_URL=https://l2m.example.com
export L2M_API_KEY=…
```

Keep the workflow JSON in git and replay the golden set with that file as the candidate on every pull request. Nothing is saved on the server:

```bash
#!/usr/bin/env sh
set -u

mkdir -p reports
docker run --rm --user "$(id -u):$(id -g)" \
  -e L2M_API_URL -e L2M_API_KEY \
  -v "$PWD:/work" -w /work \
  ghcr.io/tensorgreed/l2m:v0.1.5 \
  l2m replay run \
    --set "$GOLDEN_SET_ID" \
    --file workflows/support-bot.json \
    --max-cost 2 \
    --timeout 1200 \
    --junit reports/l2m-replay.xml
exit $?
```

- `-e L2M_API_URL -e L2M_API_KEY` pass the two variables through without putting the key on the command line.
- `-v "$PWD:/work" -w /work` lets the CLI read the workflow file and write the JUnit report in your checkout; `--user` lets it write there, since the image's own user cannot write to your checkout.
- `L2M_API_URL` must be reachable from inside the container. A deployment at a public or internal address needs nothing more. If L2M runs on the CI machine itself (`http://localhost:8080`), add `--network host`.
- Use the image tag of the release your deployment runs.

From a checkout of the repository, `pnpm l2m replay run …` with the same flags does the same.

The step waits for the job, prints the failing cases and their failing scorers, and exits with the verdict:

| Exit code | Meaning | Pipeline |
| --- | --- | --- |
| 0 | Every case passed | Continue |
| 1 | At least one case failed: a regression | Fail the build |
| 2 | Usage error, or flags or a workflow file the API rejects | Fail; fix the step |
| 4 | Inconclusive: a case could not be judged, the job did not complete or outlived `--timeout`, or a request failed | Fail; a replay that proves nothing is not a pass |

`--junit` writes one test case per golden case (a regression is a `failure`, an inconclusive case an `error`) even when the job fails or times out. Upload it with your CI system's test-report step in a step that runs whatever the exit code.

Useful extras:

- `--estimate` prints the size and expected cost of the job without starting it.
- Overrides try a change without editing the file: `--model <nodeId>=<model>`, `--provider-model`, `--guard-profile`, `--models replay` (answer model calls from the recorded tape) and `--repeats <1-5>` with `--aggregate`.
- `--no-wait`, then `l2m replay status <runId> --wait`, for long suites.

## 4. Publish through the release gate

A workflow has a draft and, once published, a published version that production traffic runs. Turn on a **release gate** under **Evaluations → Release gates**: a version then reaches production only after a replay job of that exact saved version passed the gate's golden sets under its policy (by default a 100% pass rate, no regressions and at least 3 cases).

A job on a workflow file or with overrides never counts as release proof, so publish from the pipeline by replaying the saved version:

```bash
# The CLI from the release image, as in step 3.
l2m() {
  docker run --rm --user "$(id -u):$(id -g)" -e L2M_API_URL -e L2M_API_KEY \
    -v "$PWD:/work" -w /work ghcr.io/tensorgreed/l2m:v0.1.5 l2m "$@"
}

l2m replay run --set "$GOLDEN_SET_ID" --version 12 --json > job.json || exit $?
l2m release publish "$WORKFLOW_ID" --version 12 --run "$(jq -r .id job.json)"
```

`release publish` exits 0 when published, 1 when the gate blocks it (with the reasons) and 4 when the gate's policy needs an approver, whose request lands in the Approvals inbox. An admin can override with `--override-reason`, which is stored and audited.

## Agents that run outside L2M

An agent you run yourself, in any language or framework, can be tested the same way when it calls its tools through the L2M MCP gateway. Register it in a project with `POST /api/agents` and link the gateway client it uses (`PUT /api/agents/<id>/clients/<clientId>`); it then shows under **Agents**. Your agent must read its gateway URL and token from `L2M_MCP_URL` and `L2M_MCP_TOKEN` (see below).

1. **Record.** `l2m agent record` opens a run, runs your command once and ends the run with its exit code and output. The gateway records every tool call of the run.

   ```sh
   l2m agent record --agent "$AGENT_ID" --toolset support --input ticket.json -- python agent.py
   ```

   The CLI says how many tool calls the run made; none means the agent did not use `L2M_MCP_URL` and `L2M_MCP_TOKEN`.

2. **Save as golden.** Open the run under **Agents**, check its tool calls, and press **Save as golden**. It joins the agent's golden set (one is made the first time). A run whose command failed is saved only after you confirm (`allowFailed` in the API); its replays then expect the same failure.

3. **Replay in the pipeline.** `l2m agent replay` starts a replay job and runs your command once per case. The gateway answers the agent's tool calls from the golden run, so nothing reaches the live servers.

   ```sh
   l2m agent replay --set "$GOLDEN_SET_ID" --toolset support --junit agent-replay.xml -- python agent.py
   ```

For each run the CLI sets `L2M_MCP_URL`, `L2M_MCP_TOKEN` (a token for this run only; use it as the gateway's bearer token), `L2M_RUN_ID` and `L2M_RUN_INPUT_FILE`, and pipes the input to stdin. `L2M_MCP_URL` is `<api>/mcp/<toolset>`: the toolset you name with `--toolset`, else the only toolset of the agent's gateway client (with none or several, the CLI stops with exit 2 and asks for `--toolset`). Your agent's stdout (up to 1 MiB, parsed as JSON when it is JSON) is the run's output. Your API key is not passed to the agent.

A case passes when the command exits as the golden run did (0 for a golden run that succeeded) and calls the same tools in the same order (arguments aside). When it fails, the result names each call that was not made, each call the golden run never made, and the calls made in a different order. A tool call the golden run has no answer for makes the case inconclusive; with `--mcp lenient` the call still counts in the sequence, so a call the golden run never made fails the case, and a run that otherwise matches is still inconclusive. Scorers you add to a job or a case (`json_equal`, `llm_judge`, `budget`) check more on top of these checks; they never replace them, and a scorer that repeats one of them (such as `status` with no `expect`) runs once. `--repeats` and `--aggregate` work as in `l2m replay run`; `--max-cost 0` means no cap. Exit codes and JUnit match `l2m replay run`, plus 2 when the command cannot start, and 130 or 143 when the CLI is stopped with Ctrl-C or SIGTERM (it ends the current run and cancels the job). `l2m agent status <job>` reads a job's verdict again.

The CLI runs your command without a shell. On Linux and macOS the command gets its own process group: a `--timeout`, Ctrl-C or SIGTERM stops every process in that group, and when the command exits, whatever it left running in the group is stopped too. A process that leaves the group (started with `setsid`, or a daemon) is not stopped. On Windows a timeout, Ctrl-C or SIGTERM stops the command's process tree while the command runs; processes it leaves running after it exits are not stopped. A second Ctrl-C while the CLI is cleaning up exits at once.

If CI kills the CLI itself (for example a step timeout that sends SIGKILL), the CLI cannot end the run: the agent's command may keep running, and the run ends when its token expires or the gateway finds it idle. Its replay job is then finished by the server.

On Windows, name the interpreter (`node agent.js`, `python agent.py`) or run a `.cmd` file as `cmd /c agent.cmd`.

## How it works

- **What runs live.** Logic and Content Rules nodes run. MCP calls are answered from the golden run's cassette. Code nodes and external writes (Slack, email, HTTP, database writes) are answered from the recording and never run. Model nodes call the model, or the recorded tape with `--models replay`.
- **What is compared.** Status, output (whitespace, timing and id fields aside), tool calls side by side, and token, cost and model-call totals.
- **Inconclusive is not a pass.** An unanswered MCP call, a node the golden run never saw, a changed code node or a cut recording makes the case inconclusive, and the CLI exits 4.

## What it does not do

- Hand-written cases without a golden run are skipped by replay jobs; run them with an eval run.
- Live write calls are never allowed in a replay job.
- A replay with live models can differ from run to run; use repeats or the model tape when you need stable verdicts.

## Next steps

- Reference: [Golden runs and replay](../product/golden-runs.md), [Golden sets, replay jobs and scorers](../product/golden-sets.md), [Release gate and publish](../product/release-gate.md), [Replay in CI and the release gate](../product/replay-and-release-gate.md)
- Guides: [Test MCP servers in CI](./test-mcp-servers-in-ci.md), [Human approval for agent tool calls](./human-approval-for-agent-tool-calls.md)
- Watch a release gate block a change in the [live demo](https://lsquarem.com/demo/?mode=editor&workflowId=wf-demo-faq-release){target="_self"}
- Concepts: [Regression testing AI agents](../learn/testing/regression-testing-agents), [AI agent evals](../learn/testing/agent-evals)
- Background: [CI for agents: golden runs, replay and a release gate](../blog/ci-for-agents-replay-and-release-gate) (blog)
