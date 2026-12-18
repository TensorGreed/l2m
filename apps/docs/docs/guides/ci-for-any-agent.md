---
title: "CI for any agent: record, save and replay its tool calls"
description: "Regression-test an agent written in any language: record its MCP tool calls, save golden runs, replay them in CI with a CLI your own L2M deployment serves."
---

# CI for any agent

An agent you run yourself, in any language or framework, can be regression-tested in your pipeline when it calls its tools through the L2M [MCP gateway](../product/mcp-gateway.md). L2M records the tool calls of a good run, keeps it as a golden run, and on every change runs your agent again while the gateway answers its tool calls from that recording. The build fails when the agent stops calling the tools it called before, calls new ones, or calls them in another order.

```text
your agent ──l2m agent record──▶ recorded run ──Save as golden──▶ golden set ──l2m agent replay──▶ pass / fail / inconclusive
```

No tool server is called during a replay, so the check is fast, repeatable and changes nothing. The model your agent calls is still called live. Workflows built in L2M are tested with [CI for AI agents](./ci-for-ai-agents.md); this page is for agents whose loop runs outside L2M.

## Before you start

- **Register the agent.** On the **Agents** page, or with `POST /api/agents`, register the agent in a project, then link the gateway client it uses (`PUT /api/agents/<id>/clients/<clientId>`).
- **Let the agent take its gateway address from the environment.** For each run, the CLI gives your agent a gateway URL and a token for that run only. Your agent must use them instead of its usual address and client token:

  ```python
  import os
  # Under l2m, the run's address and token; otherwise the agent's usual ones.
  mcp_url = os.environ.get("L2M_MCP_URL") or "https://l2m.example.com/mcp/support"
  mcp_token = os.environ.get("L2M_MCP_TOKEN") or os.environ["SUPPORT_CLIENT_TOKEN"]
  # Connect your MCP client to mcp_url with "Authorization: Bearer <mcp_token>".
  ```

- **Make an API key** for the pipeline, from a builder who can edit the agent's project, and keep it in your CI secret store.

## 1. Record a run

`l2m agent record` opens a run, runs your command once, and ends the run with its exit code and output. The gateway records every tool call of the run, with secrets scrubbed.

```sh
export L2M_API_URL=https://l2m.example.com
export L2M_API_KEY=…
node l2m.mjs agent record --agent "$AGENT_ID" --toolset support --input ticket.json -- python agent.py
```

The CLI prints how many tool calls the run made. None means the agent did not use `L2M_MCP_URL` and `L2M_MCP_TOKEN`.

## 2. Save it as golden

Open the run under **Agents**, check its tool calls, and choose **Save as golden** (or `POST /api/agent-runs/<runId>/golden`). It joins the agent's golden set, which is created the first time. A run whose command failed is saved only after you confirm (`{"allowFailed": true}` in the API); its replays then expect the same failure.

Repeat for the cases that matter: the common path, the edge cases, a run that went wrong once.

## 3. Get the CLI from your deployment

Your L2M deployment serves the `l2m` command line as one file. It needs Node.js 20 or later and nothing else: no install, no package registry, and always the same version as the server.

```sh
curl -fsSL -o l2m.mjs "$L2M_API_URL/cli/l2m.mjs"
node l2m.mjs --version
```

- `GET /cli/version` answers with the file's version, size and SHA-256, if you want to check the download.
- No sign-in is needed for either route.
- Behind a reverse proxy of your own that forwards only `/api/` to the API, use `/api/cli/l2m.mjs`. The proxies L2M ships (the studio image, the production nginx config, the Helm chart and the cloud templates) forward `/cli/` already.

## 4. Replay in GitHub Actions

The L2M repository has a composite action that downloads the CLI from your deployment, replays a golden set and uploads the JUnit report:

```yaml
jobs:
  agent-replay:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - run: pip install -r requirements.txt
      - uses: TensorGreed/l2m/.github/actions/l2m-agent-replay@main
        with:
          l2m-url: https://l2m.example.com
          api-key: ${{ secrets.L2M_API_KEY }}
          set: ${{ vars.L2M_GOLDEN_SET_ID }}
          toolset: support
          command: python agent.py
          junit: reports/agent-replay.xml
```

Once a release with the action exists, you can pin it to that release's tag (for example `@v0.1.6`) so changes to the action don't reach your pipeline before your server is upgraded. You can also copy the `.github/actions/l2m-agent-replay` folder into your own repository and use `uses: ./.github/actions/l2m-agent-replay`. The deployment must run a release that serves `/cli/l2m.mjs`.

| Input | Required | Meaning |
| --- | --- | --- |
| `l2m-url` | yes | Your deployment's address, as the runner reaches it |
| `api-key` | yes | The API key, from a secret. It reaches the CLI through the environment and is never printed |
| `set` | yes | The golden set's id |
| `command` | yes | Your agent's command, run with bash in the workspace once per case |
| `client` | no | The gateway client the runs use. Needed when the agent has several linked clients |
| `toolset` | no | The gateway toolset the agent calls. Needed when the agent's client has none or several |
| `mcp-mode` | no | `strict` (the default) or `lenient` |
| `repeats` | no | Runs per case, 1 to 5 |
| `junit` | no | Path of a JUnit report to write and upload as an artifact (see `artifact-name`) |
| `timeout` | no | Seconds each run of the command may take (default 600) |
| `artifact-name` | no | Name of the JUnit artifact. By default `l2m-agent-replay-junit-<job>-<matrix index>-<set>`, unique for each job, matrix entry and set of a workflow run. Set it when one job replays the same set twice |

The step fails with the CLI's exit code, which is also its `exit-code` output; `cli-version` holds the version the deployment served. The runner needs Node.js 20 or later, which GitHub's hosted runners have.

## Other CI systems

The same steps in any shell:

```sh
#!/usr/bin/env bash
set -euo pipefail
# L2M_API_URL and L2M_API_KEY come from the CI system's variables and secrets.

curl -fsSL -o l2m.mjs "${L2M_API_URL%/}/cli/l2m.mjs"
node l2m.mjs --version
mkdir -p reports
node l2m.mjs agent replay \
  --set "$GOLDEN_SET_ID" \
  --toolset support \
  --junit reports/agent-replay.xml \
  -- python agent.py
```

The script exits with the CLI's exit code, so the job fails on a regression. Publish `reports/agent-replay.xml` with your CI system's test-report step, in a step that runs whatever the exit code. Keep the key in an environment variable: `--api-key` works too, but shows in the process list and the job log.

## More flags

`l2m agent replay` (and the shell snippet above) also takes:

- `--aggregate all|majority|any`: how the runs of a case combine with `--repeats`: `all` (the default) passes only when every run passes.
- `--max-cost <usd>`: the job's budget, in US dollars (see [budgets](../product/golden-sets.md)); `--max-cost 0` means no cap.
- `--label <text>`: a build label stored on each run, such as the git commit (`--label "$GITHUB_SHA"`), up to 200 characters. `l2m agent record` takes it too.
- `--client <id>`: the gateway client the runs use, when the agent has several linked. It also picks the toolset when `--toolset` is not given. `l2m agent record` takes it too.
- `--json`: print the result as JSON.

`l2m agent status <jobId> [--junit <file>]` reads a finished job's verdict again, with the same exit codes.

## What your agent receives

For each run the CLI runs your command without a shell (the GitHub Action wraps it in `bash -c`), with:

| Variable | Value |
| --- | --- |
| `L2M_MCP_URL` | The gateway, `<api>/mcp/<toolset>`: the toolset named with `--toolset`, else the only toolset of the agent's gateway client |
| `L2M_MCP_TOKEN` | A token for this run only. Use it as the gateway's bearer token |
| `L2M_RUN_ID` | The run's id |
| `L2M_RUN_INPUT_FILE` | A file holding the run's input as JSON; the same input arrives on stdin |

`L2M_API_KEY` is not passed on to your agent. Your agent's stdout, up to 1 MiB and parsed as JSON when it is JSON, is the run's output; its stderr goes to the job log.

### Timeouts and stopping

- On Linux and macOS the command gets its own process group. A `--timeout`, Ctrl-C or SIGTERM stops every process in that group, and when the command exits, whatever it left running in the group is stopped too. A process that leaves the group (started with `setsid`, or a daemon) is not stopped.
- On Windows a timeout, Ctrl-C or SIGTERM stops the command's process tree while the command runs; processes it leaves running after it exits are not stopped. Name the interpreter (`node agent.js`, `python agent.py`) or run a `.cmd` file as `cmd /c agent.cmd`.
- A second Ctrl-C while the CLI is cleaning up exits at once.
- If CI kills the CLI itself (for example a step timeout that sends SIGKILL), the CLI cannot end the run: the agent's command may keep running, and the run ends when its token expires or the gateway finds it idle. Its replay job is then finished by the server.

## When a case passes

A case passes when your command exits as the golden run's did (0 for a golden run that succeeded) and calls the same tools in the same order. Arguments are not compared. A failed case names each call that was not made, each call the golden run never made, and the calls made in another order. A tool call the recording has no answer for makes the case inconclusive. With `mcp-mode: lenient` such a call still counts in the sequence: a call the golden run never made fails the case, and a run that otherwise matches is inconclusive. More checks (`json_equal` on the output, `llm_judge`, `budget`) can be added per job or per case; see [Golden sets, replay jobs and scorers](../product/golden-sets.md#scorers). They are added to these checks and never replace them, and a scorer that repeats one of them (such as `status` with no `expect`) runs once.

## Exit codes

| Exit code | Meaning | Pipeline |
| --- | --- | --- |
| 0 | Every case passed | Continue |
| 1 | At least one case failed: a regression | Fail the build |
| 2 | Usage error: missing or wrong flags, flags the API rejects, no single toolset to call, or a command that cannot start | Fail; fix the step |
| 4 | Inconclusive: a case could not be judged, the job did not complete or outlived `--timeout`, or a request failed | Fail; a replay that proves nothing is not a pass |
| 130, 143 | The CLI was stopped with Ctrl-C or SIGTERM; it ended the current run and canceled the job | Fail |

`--junit` writes one test case per golden case, a regression as a `failure` and an inconclusive case as an `error`, even when the job fails or times out.

## A deployment with a private certificate authority

When your deployment's HTTPS certificate comes from your own certificate authority, give both curl and Node.js its certificate, for example in the job's `env:`:

```yaml
    env:
      CURL_CA_BUNDLE: ${{ github.workspace }}/certs/company-ca.pem
      NODE_EXTRA_CA_CERTS: ${{ github.workspace }}/certs/company-ca.pem
```

`CURL_CA_BUNDLE` is for the download and `NODE_EXTRA_CA_CERTS` for the CLI's calls to the API. In other CI systems, export the same two variables before the snippet.

## Troubleshooting

- **`SyntaxError: Unexpected token '<'`, or the action says the address served no CLI.** A proxy answered `/cli/l2m.mjs` with the studio's page. Forward `/cli/` to the API, or download `/api/cli/l2m.mjs`. If `/api/cli/l2m.mjs` answers 404 too, the deployment runs a release from before the CLI download: upgrade it.
- **`SSL certificate problem` or `unable to get local issuer certificate`.** See [A deployment with a private certificate authority](#a-deployment-with-a-private-certificate-authority).
- **404: "The l2m CLI download has not been built on this server".** The API runs from a checkout where the CLI was never built. Run `pnpm build`, or `pnpm --filter @ai-orchestrator/cli bundle`, from the repository root. Release images include the file.
- **`l2m needs Node.js 20 or later`.** Install a newer Node.js on the runner (on GitHub Actions, `actions/setup-node`).
- **Exit 2 asking for `--toolset`.** The agent's gateway client has no toolset or several; name the one your agent calls.
- **Every case is inconclusive with replay misses, or the recorded run had no tool calls.** The agent is not using `L2M_MCP_URL` and `L2M_MCP_TOKEN`, or it calls tools the golden run never called with arguments it never used. Record a new golden run after an intended change.
- **Exit 4 with a request error.** The runner cannot reach `L2M_API_URL`, or the API key is wrong or has no edit access to the agent's project.
- **The job hangs until the timeout.** Your agent waits for input or never exits. Each run is stopped after `--timeout` seconds (default 600), with every process it started.

## Next steps

- [CI for AI agents](./ci-for-ai-agents.md): the same loop for workflows built in L2M, with a release gate
- [Golden sets, replay jobs and scorers](../product/golden-sets.md)
- [Run a self-hosted MCP gateway](./self-hosted-mcp-gateway.md): toolsets and client tokens
- [Test MCP servers in CI](./test-mcp-servers-in-ci.md)
