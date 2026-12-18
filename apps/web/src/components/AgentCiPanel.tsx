/**
 * Agents > Run in CI: the commands that record and replay an agent from a CI job, with this deployment's URL filled in.
 * The CLI is one file the deployment serves (`<origin>/cli/l2m.mjs`, Node 20+). No key or token is ever shown: the CI
 * job supplies its own API key from its secrets.
 *
 * The commands name what the CLI cannot pick alone: `--client` when the agent has several linked clients, and
 * `--toolset` when the chosen client has several toolsets in the agent's project (as the CLI resolves them).
 */
import { useEffect, useId, useState } from "react";
import { apiOrigin, fetchAgentGoldenSets, fetchAgentToolsets, type AgentGoldenSet, type ExternalAgent } from "../lib/api";

export const AGENT_CLI_FILE = "l2m.mjs";
export const AGENT_REPLAY_ACTION_PATH = ".github/actions/l2m-agent-replay";

export interface AgentCiCommandOptions {
  agentId: string;
  setId: string | null;
  /** Named only when the agent has several linked clients. */
  clientId?: string | null;
  /** Named only when the client has several toolsets in the agent's project. */
  toolset?: string | null;
}

/** Writes the run's input; plain POSIX shell, so it works as copied in any CI job. */
export const AGENT_TASK_COMMAND = `echo '{"task": "Describe the task for your agent here"}' > task.json`;

/** The commands shown on the panel, in order. */
export function agentCiCommands(origin: string, options: AgentCiCommandOptions) {
  const target = `${options.clientId ? ` --client ${options.clientId}` : ""}${options.toolset ? ` --toolset ${options.toolset}` : ""}`;
  return {
    env: `export L2M_API_URL=${origin}`,
    download: `curl -fsSLO ${origin}/cli/${AGENT_CLI_FILE}`,
    input: AGENT_TASK_COMMAND,
    record: `node ${AGENT_CLI_FILE} agent record --agent ${options.agentId}${target} --input task.json -- <your agent command>`,
    replay: `node ${AGENT_CLI_FILE} agent replay --set ${options.setId ?? "<golden set id>"}${target} --junit l2m-agent.xml -- <your agent command>`
  };
}

export function CommandLine({ label, command }: { label: string; command: string }) {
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

interface AgentCiPanelProps {
  agent: ExternalAgent;
  /** The project's display name. */
  projectLabel: string;
  /** Opens the Clients tab (no client linked yet). */
  onOpenClients: () => void;
}

export function AgentCiPanel({ agent, projectLabel, onOpenClients }: AgentCiPanelProps) {
  const clientPickerId = useId();
  const toolsetPickerId = useId();
  const [sets, setSets] = useState<AgentGoldenSet[] | null>(null);
  const [clientId, setClientId] = useState<string | null>(agent.clients[0]?.clientId ?? null);
  const [toolsets, setToolsets] = useState<Array<{ slug: string; name: string }> | null>(null);
  const [toolset, setToolset] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    fetchAgentGoldenSets(agent.id)
      .then((result) => live && setSets(result.items))
      .catch(() => live && setSets([]));
    return () => {
      live = false;
    };
  }, [agent.id]);

  useEffect(() => {
    if (!agent.clients.some((link) => link.clientId === clientId)) setClientId(agent.clients[0]?.clientId ?? null);
  }, [agent.clients, clientId]);

  useEffect(() => {
    let live = true;
    setToolsets(null);
    setToolset(null);
    if (!clientId) return;
    // Only people who can run the agent may read this; for anyone else the CLI resolves the toolset itself.
    fetchAgentToolsets(agent.id, clientId)
      .then((result) => {
        if (!live) return;
        setToolsets(result.toolsets);
        setToolset(result.toolsets.length > 1 ? result.toolsets[0]!.slug : null);
      })
      .catch(() => live && setToolsets(null));
    return () => {
      live = false;
    };
  }, [agent.id, clientId]);

  const origin = apiOrigin();
  const set = sets?.[0] ?? null;
  const commands = agentCiCommands(origin, {
    agentId: agent.id,
    setId: set?.id ?? null,
    clientId: agent.clients.length > 1 ? clientId : null,
    toolset: toolsets && toolsets.length > 1 ? toolset : null
  });
  const noClient = agent.clients.length === 0;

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
            Also set <code>L2M_API_KEY</code> from your CI secrets: an API key with edit access to the <strong>{projectLabel}</strong> project.
          </p>
        </li>
        <li>
          <span className="agents-ci-step-title">Download the CLI (Node 20+)</span>
          <CommandLine label="Download the CLI" command={commands.download} />
        </li>
        {noClient ? (
          <li>
            <span className="agents-ci-step-title">Record and replay</span>
            <div className="agents-inline">
              <p className="settings-help">Link the gateway client your agent uses first; the commands need it.</p>
              <button type="button" className="pg-btn small" onClick={onOpenClients}>
                Link a client
              </button>
            </div>
          </li>
        ) : (
          <>
            {(agent.clients.length > 1 || (toolsets && toolsets.length > 1)) && (
              <li>
                <span className="agents-ci-step-title">Choose what the agent runs as</span>
                <div className="agents-inline">
                  {agent.clients.length > 1 && (
                    <>
                      <label className="agents-field" htmlFor={clientPickerId}>
                        <span>Client</span>
                      </label>
                      <select id={clientPickerId} className="cfg-input" value={clientId ?? ""} onChange={(event) => setClientId(event.target.value)}>
                        {agent.clients.map((link) => (
                          <option key={link.clientId} value={link.clientId}>
                            {link.clientName ?? link.clientId}
                          </option>
                        ))}
                      </select>
                    </>
                  )}
                  {toolsets && toolsets.length > 1 && (
                    <>
                      <label className="agents-field" htmlFor={toolsetPickerId}>
                        <span>Toolset</span>
                      </label>
                      <select id={toolsetPickerId} className="cfg-input" value={toolset ?? ""} onChange={(event) => setToolset(event.target.value)}>
                        {toolsets.map((item) => (
                          <option key={item.slug} value={item.slug}>
                            {item.name}
                          </option>
                        ))}
                      </select>
                    </>
                  )}
                </div>
              </li>
            )}
            <li>
              <span className="agents-ci-step-title">Record a run</span>
              <CommandLine label="Write the task" command={commands.input} />
              <CommandLine label="Record a run" command={commands.record} />
              <p className="settings-help">
                <code>task.json</code> holds the task (any JSON): your agent gets it on stdin and in <code>L2M_RUN_INPUT_FILE</code>, and calls its tools with{" "}
                <code>L2M_MCP_URL</code> and <code>L2M_MCP_TOKEN</code>.
              </p>
              {toolsets && toolsets.length === 0 && (
                <p className="settings-help">This client has no toolset in the agent's project: give it one, or add <code>--toolset &lt;slug&gt;</code>.</p>
              )}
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
          </>
        )}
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
