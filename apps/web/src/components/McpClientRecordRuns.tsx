/**
 * MCP > Clients: the one "Record runs" switch on a gateway client. Turned on for a client no agent uses, the server
 * creates an agent named after the client in its toolsets' project and links it with Record runs on; the client's runs
 * then show on the Agents page for regression checks. For a client already linked, it sets Record runs on that link.
 */
import { useId, useState } from "react";
import { ApiError, setClientRecordRuns, type ExternalAgent } from "../lib/api";

export const CLIENT_RECORD_RUNS_HELP = "Records this client's runs under an agent named after it (created when needed), for regression checks on the Agents page.";
export const CLIENT_LINKED_RECORD_RUNS_HELP = "Records the runs this client starts, for regression checks on the Agents page.";

export interface ClientRecordRunsOwner {
  agent: ExternalAgent;
  recordRuns: boolean;
}

interface ClientRecordRunsSwitchProps {
  clientId: string;
  /** The agent the client is linked to, when the caller can read it; null otherwise. */
  owner: ClientRecordRunsOwner | null;
  /** The client's agent and setting after a change. */
  onChanged: (clientId: string, owner: ClientRecordRunsOwner | null) => void;
}

export function ClientRecordRunsSwitch({ clientId, owner, onChanged }: ClientRecordRunsSwitchProps) {
  const helpId = useId();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const toggle = async (recordRuns: boolean) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await setClientRecordRuns(clientId, recordRuns);
      onChanged(clientId, result.agent && result.link ? { agent: result.agent, recordRuns: result.link.recordRuns } : null);
      if (result.created && result.agent) setNotice(`Created the agent "${result.agent.name}". Its runs show on the Agents page.`);
    } catch (err) {
      setError(err instanceof ApiError && err.status === 403 ? "You need edit access to this client's project to record its runs." : err instanceof Error ? err.message : "Unexpected error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mcp-client-record-runs" data-testid="client-record-runs">
      <label className="agents-switch">
        <input type="checkbox" role="switch" checked={owner?.recordRuns ?? false} disabled={busy} aria-describedby={helpId} onChange={(event) => void toggle(event.target.checked)} />
        <span className="agents-switch-track" aria-hidden="true" />
        <span>Record runs</span>
      </label>
      <p className="kb-subtle" id={helpId}>
        {owner ? (
          <>
            Agent: <strong>{owner.agent.name}</strong>. {CLIENT_LINKED_RECORD_RUNS_HELP}
          </>
        ) : (
          CLIENT_RECORD_RUNS_HELP
        )}
      </p>
      {notice && (
        <p className="kb-subtle" role="status">
          {notice}
        </p>
      )}
      {error && (
        <p className="settings-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
