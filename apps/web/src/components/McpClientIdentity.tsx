/**
 * v84 — a gateway client's workload identity: the trusted issuer + subject pairs that sign in as this client (a
 * Kubernetes service account, a SPIFFE ID, a CI job, an identity provider's client), and whether its own client token
 * still works. The token can be turned off only once the client has another way in (an identity, or a CA pin under
 * Network). Admins edit; others see the settings.
 */
import { useState } from "react";
import type { McpTrustedIssuer } from "@ai-orchestrator/shared";
import { ApiError, type McpClientView, updateMcpClientIdentities, updateMcpClientNetwork } from "../lib/api";

function formatError(err: unknown): string {
  if (err instanceof ApiError) return err.message;
  if (err instanceof Error) return err.message;
  return "Unexpected error";
}

interface Row {
  issuerId: string;
  subject: string;
}

/** One line for the client's summary row. */
export function describeClientIdentity(client: Pick<McpClientView, "tokenEnabled" | "federatedIdentities">): string {
  const identities = (client.federatedIdentities ?? []).length;
  const parts: string[] = [client.tokenEnabled === false ? "token off" : "token"];
  if (identities > 0) parts.push(`${identities} issuer identit${identities === 1 ? "y" : "ies"}`);
  return parts.join(" · ");
}

export function ClientIdentity({
  client,
  issuers,
  gatewayBaseUrl,
  toolsetSlugs,
  isAdmin,
  onSaved
}: {
  client: McpClientView;
  issuers: McpTrustedIssuer[];
  /** MCP_GATEWAY_PUBLIC_URL; null when unset. */
  gatewayBaseUrl: string | null;
  toolsetSlugs: string[];
  isAdmin: boolean;
  onSaved: (client: McpClientView) => void;
}) {
  const [rows, setRows] = useState<Row[]>((client.federatedIdentities ?? []).map(({ issuerId, subject }) => ({ issuerId, subject })));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const editable = isAdmin && client.status === "active";
  const issuerName = (id: string) => issuers.find((issuer) => issuer.id === id)?.name ?? id;
  const storedIdentities = (client.federatedIdentities ?? []).length;
  const otherWayIn = storedIdentities > 0 || (client.certIssuerCas ?? []).length > 0;

  const saveIdentities = async (event: React.FormEvent) => {
    event.preventDefault();
    setError(null);
    setSaved(false);
    const identities = rows.map((row) => ({ issuerId: row.issuerId, subject: row.subject.trim() })).filter((row) => row.issuerId && row.subject);
    setBusy(true);
    try {
      const result = await updateMcpClientIdentities(client.id, identities);
      onSaved(result.client);
      setRows(result.identities.map(({ issuerId, subject }) => ({ issuerId, subject })));
      setSaved(true);
    } catch (err) {
      setError(formatError(err));
    } finally {
      setBusy(false);
    }
  };

  const setToken = async (enabled: boolean) => {
    if (!enabled && !window.confirm(`Turn off the client token of "${client.name}"? Calls with it start returning 401; the client signs in with its workload identity only.`)) {
      return;
    }
    setError(null);
    setBusy(true);
    try {
      const result = await updateMcpClientNetwork(client.id, { tokenEnabled: enabled });
      onSaved(result.client);
    } catch (err) {
      setError(formatError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="mcp-client-usage mcp-form" aria-label="Client workload identity" onSubmit={(event) => void saveIdentities(event)}>
      {error && <div className="settings-error">{error}</div>}
      <p className="kb-subtle">
        A workload with a short-lived token from a trusted issuer signs in as this client: list the issuer and the
        token&apos;s subject. Its audience must be the toolset&apos;s URL, the gateway&apos;s URL or an audience set on the issuer.
      </p>
      {gatewayBaseUrl ? (
        <dl className="mcp-rule-scope" aria-label="Audiences to register">
          <div>
            <dt>Gateway audience</dt>
            <dd>
              <code>{`${gatewayBaseUrl}/mcp`}</code>
            </dd>
          </div>
          {toolsetSlugs.map((slug) => (
            <div key={slug}>
              <dt>Toolset audience</dt>
              <dd>
                <code>{`${gatewayBaseUrl}/mcp/${slug}`}</code>
              </dd>
            </div>
          ))}
        </dl>
      ) : (
        <p className="kb-subtle">Set MCP_GATEWAY_PUBLIC_URL to accept tokens from trusted issuers.</p>
      )}
      {issuers.length === 0 ? (
        <p className="kb-subtle">No trusted issuers yet. An admin adds them under Trusted issuers below.</p>
      ) : (
        <>
          {rows.length === 0 && <p className="kb-subtle">No issuer identities.</p>}
          {rows.map((row, index) => (
            <div className="kb-form-row" key={index}>
              <label>
                Issuer
                <select
                  aria-label={`Issuer ${index + 1}`}
                  value={row.issuerId}
                  disabled={!editable}
                  onChange={(event) => setRows((current) => current.map((entry, at) => (at === index ? { ...entry, issuerId: event.target.value } : entry)))}
                >
                  {issuers.map((issuer) => (
                    <option key={issuer.id} value={issuer.id}>
                      {issuer.name}
                      {issuer.enabled ? "" : " (off)"}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Subject ({issuers.find((issuer) => issuer.id === row.issuerId)?.subjectClaim ?? "sub"})
                <input
                  type="text"
                  aria-label={`Subject ${index + 1}`}
                  value={row.subject}
                  readOnly={!editable}
                  placeholder="system:serviceaccount:agents:indexer"
                  onChange={(event) => setRows((current) => current.map((entry, at) => (at === index ? { ...entry, subject: event.target.value } : entry)))}
                />
              </label>
              {editable && (
                <button type="button" className="pg-btn ghost" onClick={() => setRows((current) => current.filter((_entry, at) => at !== index))}>
                  Remove
                </button>
              )}
            </div>
          ))}
          {!editable && rows.length > 0 && (
            <ul className="kb-subtle" aria-label="Issuer identities">
              {rows.map((row) => (
                <li key={`${row.issuerId}|${row.subject}`}>
                  {issuerName(row.issuerId)} · <code>{row.subject}</code>
                </li>
              ))}
            </ul>
          )}
          {editable && (
            <div className="kb-form-row mcp-form-actions">
              <button type="button" className="pg-btn ghost" onClick={() => setRows((current) => [...current, { issuerId: issuers[0]!.id, subject: "" }])}>
                + Add identity
              </button>
              <button type="submit" className="pg-btn primary" disabled={busy}>
                {busy ? "Saving…" : "Save identities"}
              </button>
              {saved && (
                <span className="kb-subtle" role="status">
                  Saved
                </span>
              )}
            </div>
          )}
        </>
      )}
      <label className="mcp-check">
        <input
          type="checkbox"
          aria-label="Client token"
          checked={client.tokenEnabled !== false}
          disabled={!editable || busy || (client.tokenEnabled !== false && !otherWayIn)}
          onChange={(event) => void setToken(event.target.checked)}
        />
        Client token works ({client.tokenPrefix}…)
      </label>
      {client.tokenEnabled !== false && !otherWayIn && (
        <p className="kb-subtle">The token can be turned off once the client has an issuer identity or a CA pin (Network).</p>
      )}
    </form>
  );
}
