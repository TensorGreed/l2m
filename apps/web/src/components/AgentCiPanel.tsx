/**
 * Agents > Run in CI: the commands that record and replay an agent from a CI job, with this deployment's URL filled in.
 * The CLI is one file the deployment serves (`<origin>/cli/l2m.mjs`, Node 20+). No key or token is ever shown: the CI
 * job supplies its own API key from its secrets.
 */
import { useEffect, useState } from "react";
import { apiOrigin, fetchAgentGoldenSets, type AgentGoldenSet, type ExternalAgent } from "../lib/api";

export const AGENT_CLI_FILE = "l2m.mjs";
export const AGENT_REPLAY_ACTION_PATH = ".github/actions/l2m-agent-replay";

/** The commands shown on the panel, in order. */
export function agentCiCommands(origin: string, agentId: string, setId: string | null) {
  return {
    env: `export L2M_API_URL=${origin}`,
    download: `curl -fsSLO ${origin}/cli/${AGENT_CLI_FILE}`,
    record: `node ${AGENT_CLI_FILE} agent record --agent ${agentId} -- <your agent command>`,
    replay: `node ${AGENT_CLI_FILE} agent replay --set ${setId ?? "<golden set id>"} --junit l2m-agent.xml -- <your agent command>`
  };
}

function CommandLine({ label, command }: { label: string; command: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(command);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  };
  return (
    <div className="agents-command">
      <code aria-label={label}>{command}</code>
      <button type="button" className="pg-btn small" onClick={() => void copy()} aria-label={`Copy: ${label}`}>
        {copied ? "Copied" : "Copy"}
      </button>
    </div>
  );
}

export function AgentCiPanel({ agent }: { agent: ExternalAgent }) {
  const [sets, setSets] = useState<AgentGoldenSet[] | null>(null);
  useEffect(() => {
    let live = true;
    fetchAgentGoldenSets(agent.id)
      .then((result) => live && setSets(result.items))
      .catch(() => live && setSets([]));
    return () => {
      live = false;
    };
  }, [agent.id]);

  const origin = apiOrigin();
  const set = sets?.[0] ?? null;
  const commands = agentCiCommands(origin, agent.id, set?.id ?? null);

  return (
    <div className="agents-section agents-ci" aria-label="How to run this in CI">
      <p className="page-hint">
        Record a run once, save it as golden, then replay it on every change. The replay answers your agent's tool calls from the recording and fails when
        the agent calls different tools.
      </p>
      <ol className="agents-ci-steps">
        <li>
          <span className="agents-ci-step-title">Point the CLI at this deployment</span>
          <CommandLine label="Set the API URL" command={commands.env} />
          <p className="settings-help">
            Also set <code>L2M_API_KEY</code> from your CI secrets: an API key limited to the <code>{agent.projectId}</code> project.
          </p>
        </li>
        <li>
          <span className="agents-ci-step-title">Download the CLI (Node 20+)</span>
          <CommandLine label="Download the CLI" command={commands.download} />
        </li>
        <li>
          <span className="agents-ci-step-title">Record a run</span>
          <CommandLine label="Record a run" command={commands.record} />
          <p className="settings-help">
            Your agent gets <code>L2M_MCP_URL</code> and <code>L2M_MCP_TOKEN</code> for its tool calls, and its task on stdin.
          </p>
        </li>
        <li>
          <span className="agents-ci-step-title">Replay the golden set</span>
          <CommandLine label="Replay the golden set" command={commands.replay} />
          <p className="settings-help">
            {set ? (
              <>
                Uses <strong>{set.name}</strong>. Exit code 0 means every case passed, 1 that one failed, 4 that a result is inconclusive.
              </>
            ) : (
              <>Save a run as golden first; its set id goes here. Exit code 0 means every case passed, 1 that one failed, 4 that a result is inconclusive.</>
            )}
          </p>
        </li>
      </ol>
      <details className="agents-advanced">
        <summary>GitHub Actions</summary>
        <p className="settings-help">
          The <code>l2m-agent-replay</code> action in <code>{AGENT_REPLAY_ACTION_PATH}</code> downloads <code>{AGENT_CLI_FILE}</code> from this deployment
          and runs the replay step for you.
        </p>
      </details>
    </div>
  );
}
