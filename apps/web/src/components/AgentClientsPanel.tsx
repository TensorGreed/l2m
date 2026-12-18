/**
 * Agents > Clients: the gateway clients an agent uses. Link one from a picker of the clients the caller may link,
 * unlink it, and turn "Record runs" on or off per link (off by default). The API's refusals are explained in plain words.
 */
import { useCallback, useEffect, useId, useState } from "react";
import {
  ApiError,
  fetchAgentLinkableClients,
  linkAgentClient,
  unlinkAgentClient,
  type AgentLinkableClient,
  type ExternalAgent,
  type ExternalAgentClientLink
} from "../lib/api";

export const RECORD_RUNS_HELP = "Also record runs this client starts on its own (by L2M-Run-Id header or session). Runs from l2m agent record are always recorded.";

/** Plain words for the link route's refusals. */
export function explainLinkError(err: unknown): string {
  if (err instanceof ApiError) {
    const code = typeof err.payload?.code === "string" ? err.payload.code : null;
    if (code === "client_linked_elsewhere") return "This client is linked to another agent. Unlink it there first: a client belongs to one agent.";
    if (code === "client_revoked") return "This client is revoked, so it cannot be linked.";
    if (err.status === 404 && err.message === "Client not found") {
      return "This client cannot be linked here. A client can be linked when all its toolsets are in this agent's project; an admin can link any client.";
    }
    if (err.status === 403) return "You cannot change this agent: it needs edit access to its project.";
    return err.message;
  }
  return err instanceof Error ? err.message : "Unexpected error";
}

interface AgentClientsPanelProps {
  agent: ExternalAgent;
  canWrite: boolean;
  /** The agent with its links as they are now. */
  onChanged: (agent: ExternalAgent) => void;
}

export function AgentClientsPanel({ agent, canWrite, onChanged }: AgentClientsPanelProps) {
  const pickerId = useId();
  const [linkable, setLinkable] = useState<AgentLinkableClient[] | null>(null);
  const [choice, setChoice] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadLinkable = useCallback(async () => {
    if (!canWrite) return;
    try {
      const result = await fetchAgentLinkableClients(agent.id);
      setLinkable(result.items);
      setChoice((current) => (result.items.some((item) => item.id === current && !item.linkedElsewhere) ? current : (result.items.find((item) => !item.linkedElsewhere)?.id ?? "")));
    } catch (err) {
      setLinkable([]);
      setError(explainLinkError(err));
    }
  }, [agent.id, canWrite]);

  useEffect(() => {
    void loadLinkable();
  }, [loadLinkable]);

  const replaceLink = (link: ExternalAgentClientLink) => {
    const exists = agent.clients.some((item) => item.clientId === link.clientId);
    onChanged({ ...agent, clients: exists ? agent.clients.map((item) => (item.clientId === link.clientId ? link : item)) : [...agent.clients, link] });
  };

  const link = async () => {
    if (!choice) return;
    setBusy("link");
    setError(null);
    try {
      replaceLink(await linkAgentClient(agent.id, choice));
      setChoice("");
      await loadLinkable();
    } catch (err) {
      setError(explainLinkError(err));
    } finally {
      setBusy(null);
    }
  };

  const setRecordRuns = async (clientId: string, recordRuns: boolean) => {
    setBusy(clientId);
    setError(null);
    try {
      replaceLink(await linkAgentClient(agent.id, clientId, { recordRuns }));
    } catch (err) {
      setError(explainLinkError(err));
    } finally {
      setBusy(null);
    }
  };

  const unlink = async (item: ExternalAgentClientLink) => {
    const name = item.clientName ?? item.clientId;
    if (!window.confirm(`Unlink ${name}? Its runs in progress stop recording, and its run tokens stop working.`)) return;
    setBusy(item.clientId);
    setError(null);
    try {
      await unlinkAgentClient(agent.id, item.clientId);
      onChanged({ ...agent, clients: agent.clients.filter((link) => link.clientId !== item.clientId) });
      await loadLinkable();
    } catch (err) {
      setError(explainLinkError(err));
    } finally {
      setBusy(null);
    }
  };

  const chosen = linkable?.find((item) => item.id === choice) ?? null;

  return (
    <div className="agents-section">
      <p className="page-hint">Link the MCP gateway client your agent uses. Its tool calls then show up here as runs.</p>
      {error && (
        <div className="settings-error" role="alert">
          {error}
        </div>
      )}
      {agent.clients.length === 0 ? (
        <div className="page-empty compact">No client linked yet.{canWrite ? " Pick one below." : ""}</div>
      ) : (
        <ul className="agents-clients" aria-label="Linked clients">
          {agent.clients.map((item) => (
            <li key={item.clientId}>
              <div className="agents-client-head">
                <div>
                  <span className="agents-case-name">{item.clientName ?? "Deleted client"}</span>
                  <span className="agents-mono"> {item.clientId}</span>
                </div>
                {canWrite && (
                  <button type="button" className="pg-btn small danger ghost" disabled={busy === item.clientId} onClick={() => void unlink(item)}>
                    Unlink
                  </button>
                )}
              </div>
              <label className="agents-switch">
                <input
                  type="checkbox"
                  role="switch"
                  checked={item.recordRuns}
                  disabled={!canWrite || busy === item.clientId}
                  onChange={(event) => void setRecordRuns(item.clientId, event.target.checked)}
                />
                <span className="agents-switch-track" aria-hidden="true" />
                <span>Record runs</span>
              </label>
              <p className="settings-help">{RECORD_RUNS_HELP}</p>
            </li>
          ))}
        </ul>
      )}
      {canWrite && linkable && (
        <div className="agents-link-picker">
          {linkable.length === 0 ? (
            <p className="settings-help">
              No other client can be linked. A client can be linked when all its toolsets are in the <code>{agent.projectId}</code> project; admins create clients
              under MCP gateway.
            </p>
          ) : (
            <>
              <label className="agents-field" htmlFor={pickerId}>
                <span>Link a client</span>
              </label>
              <div className="agents-inline">
                <select id={pickerId} className="cfg-input" value={choice} onChange={(event) => setChoice(event.target.value)}>
                  <option value="">Choose a client</option>
                  {linkable.map((item) => (
                    <option key={item.id} value={item.id} disabled={item.linkedElsewhere}>
                      {item.name}
                      {item.linkedElsewhere ? " (linked to another agent)" : !item.usable ? " (expired or token off)" : ""}
                    </option>
                  ))}
                </select>
                <button type="button" className="pg-btn primary" disabled={!choice || busy === "link"} onClick={() => void link()}>
                  Link
                </button>
              </div>
              {chosen && !chosen.usable && <p className="settings-help">This client is expired or its token is turned off: it can be linked, but runs cannot use it until that changes.</p>}
            </>
          )}
        </div>
      )}
    </div>
  );
}
