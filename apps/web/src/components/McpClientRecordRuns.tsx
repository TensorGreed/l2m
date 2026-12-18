/**
 * MCP > Clients: the one "Record runs" switch on a gateway client. Turned on for a client no agent uses, the server
 * creates an agent named after the client in its toolsets' project and links it with Record runs on; the client's runs
 * then show on the Agents page for regression checks. For a client already linked, it sets Record runs on that link.
 *
 * The state and whether the caller may change it come from the server (`GET /api/mcp/clients/record-runs`): a client
 * may record under an agent the caller cannot open, and the switch then says so and stays disabled.
 */
import { useId, useState } from "react";
import type { ClientRecordRunsState } from "@ai-orchestrator/shared";
import { ApiError, setClientRecordRuns } from "../lib/api";

export const CLIENT_RECORD_RUNS_HELP = "Records this client's runs under an agent named after it (created when needed), for regression checks on the Agents page.";
export const CLIENT_LINKED_RECORD_RUNS_HELP = "Records the runs this client starts, for regression checks on the Agents page.";
export const CLIENT_HIDDEN_AGENT_HELP = "Linked to an agent in a project you can't open.";

interface ClientRecordRunsSwitchProps {
  clientId: string;
  /** The server's view of this client; null while loading or when it could not be read. */
  state: ClientRecordRunsState | null;
  /** The client's state after a change. */
  onChanged: (state: ClientRecordRunsState) => void;
}

export function ClientRecordRunsSwitch({ clientId, state, onChanged }: ClientRecordRunsSwitchProps) {
  const helpId = useId();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  if (!state) return null;

  const toggle = async (recordRuns: boolean) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await setClientRecordRuns(clientId, recordRuns);
      onChanged({
        ...state,
        recordRuns: result.link?.recordRuns ?? false,
        linked: Boolean(result.link),
        agentId: result.agent?.id ?? state.agentId,
        agentName: result.agent?.name ?? state.agentName
      });
      if (result.created && result.agent) setNotice(`Created the agent "${result.agent.name}". Its runs show on the Agents page.`);
    } catch (err) {
      setError(err instanceof ApiError && err.status === 403 ? "You need edit access to this client's project to record its runs." : err instanceof Error ? err.message : "Unexpected error");
    } finally {
      setBusy(false);
    }
  };

  const help = !state.linked ? CLIENT_RECORD_RUNS_HELP : state.agentName ? null : CLIENT_HIDDEN_AGENT_HELP;
  return (
    <div className="mcp-client-record-runs" data-testid="client-record-runs">
      <label className={state.canChange ? "agents-switch" : "agents-switch is-disabled"} title={state.canChange ? undefined : (state.reason ?? undefined)}>
        <input
          type="checkbox"
          role="switch"
          checked={state.recordRuns}
          disabled={busy || !state.canChange}
          aria-describedby={helpId}
          onChange={(event) => void toggle(event.target.checked)}
        />
        <span className="agents-switch-track" aria-hidden="true" />
        <span>Record runs</span>
      </label>
      <p className="kb-subtle" id={helpId}>
        {state.linked && state.agentName ? (
          <>
            Agent: <strong>{state.agentName}</strong>. {CLIENT_LINKED_RECORD_RUNS_HELP}
          </>
        ) : (
          help
        )}
        {!state.canChange && state.reason ? <> {state.reason}.</> : null}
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
