/**
 * v84 — the identity providers whose short-lived tokens the MCP gateway accepts (admin): Kubernetes service account
 * tokens, SPIFFE JWT-SVIDs, CI job tokens or an identity provider's client-credentials tokens. Each token's subject maps
 * to a client under the client's Identity section. With none, the gateway accepts client tokens only, as before.
 */
import { useState } from "react";
import type { McpTrustedIssuer, McpTrustedIssuersView } from "@ai-orchestrator/shared";
import {
  ApiError,
  createMcpTrustedIssuer,
  deleteMcpTrustedIssuer,
  testMcpTrustedIssuer,
  updateMcpTrustedIssuer
} from "../lib/api";

function formatError(err: unknown): string {
  if (err instanceof ApiError) return err.message;
  if (err instanceof Error) return err.message;
  return "Unexpected error";
}

function list(text: string): string[] {
  return text
    .split(/[\s,]+/)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

type IssuerRow = McpTrustedIssuer & { identityCount: number };

export function TrustedIssuers({ view, onChange }: { view: McpTrustedIssuersView; onChange: () => void | Promise<void> }) {
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [tested, setTested] = useState<Record<string, string>>({});

  const run = async (id: string, action: () => Promise<unknown>) => {
    setBusyId(id);
    setError(null);
    try {
      await action();
      await onChange();
    } catch (err) {
      setError(formatError(err));
    } finally {
      setBusyId(null);
    }
  };

  const remove = async (issuer: IssuerRow) => {
    const extra = issuer.identityCount > 0 ? ` Its ${issuer.identityCount} client identit${issuer.identityCount === 1 ? "y goes" : "ies go"} with it.` : "";
    if (!window.confirm(`Stop trusting "${issuer.name}"? Its tokens are refused from now on.${extra}`)) return;
    await run(issuer.id, async () => await deleteMcpTrustedIssuer(issuer.id, issuer.identityCount > 0));
  };

  const test = async (issuer: IssuerRow) => {
    setBusyId(issuer.id);
    try {
      const result = await testMcpTrustedIssuer(issuer.id);
      setTested((current) => ({
        ...current,
        [issuer.id]: result.ok ? `${result.keyCount} signing key${result.keyCount === 1 ? "" : "s"} at ${result.jwksUri}` : `Failed: ${result.error}`
      }));
    } catch (err) {
      setTested((current) => ({ ...current, [issuer.id]: `Failed: ${formatError(err)}` }));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <section className="kb-section" aria-label="Trusted issuers">
      <div className="mcp-section-head">
        <h4>Trusted issuers ({view.issuers.length})</h4>
        {!adding && (
          <button type="button" className="pg-btn ghost" onClick={() => setAdding(true)}>
            + Add issuer
          </button>
        )}
      </div>
      <p className="kb-subtle">
        Workloads can call the gateway with short-lived tokens from these issuers instead of a stored client token. A
        token&apos;s subject signs in as the client it is mapped to (Identity, on each client).
      </p>
      {view.problem && <div className="settings-error">{view.problem}</div>}
      {view.gatewayAudience && (
        <p className="kb-subtle">
          Accepted audiences: <code>{view.gatewayAudience}</code>, <code>{`${view.gatewayAudience}/<toolset>`}</code>, and any listed on the issuer.
        </p>
      )}
      {error && <div className="settings-error">{error}</div>}
      {adding && (
        <IssuerForm
          onCancel={() => setAdding(false)}
          onSaved={async () => {
            setAdding(false);
            await onChange();
          }}
        />
      )}
      {view.issuers.length === 0 && !adding ? (
        <p className="kb-subtle">None. The gateway accepts client tokens only.</p>
      ) : (
        <ul className="mcp-rules" aria-label="Trusted issuer list">
          {view.issuers.map((issuer) => (
            <li key={issuer.id} className={issuer.enabled ? "mcp-rule" : "mcp-rule is-disabled"}>
              <div className="mcp-rule-head">
                <span className={issuer.enabled ? "mcp-status mcp-status-healthy" : "mcp-status mcp-status-degraded"}>
                  <span className="mcp-status-dot" aria-hidden="true" />
                  {issuer.enabled ? "On" : "Off"}
                </span>
                <span className="mcp-rule-name">{issuer.name}</span>
                <code className="mcp-member-glob">{issuer.issuer}</code>
              </div>
              <dl className="mcp-rule-scope">
                <div>
                  <dt>Subject claim</dt>
                  <dd>{issuer.subjectClaim}</dd>
                </div>
                <div>
                  <dt>Extra audiences</dt>
                  <dd>{issuer.audiences.length === 0 ? "none" : issuer.audiences.join(", ")}</dd>
                </div>
                <div>
                  <dt>Keys</dt>
                  <dd>{issuer.jwksUri ?? "from discovery"}</dd>
                </div>
                <div>
                  <dt>Token type</dt>
                  <dd>{issuer.requireAtJwt ? "at+jwt only" : "any access token"}</dd>
                </div>
                <div>
                  <dt>Client identities</dt>
                  <dd>{issuer.identityCount}</dd>
                </div>
              </dl>
              {tested[issuer.id] && (
                <p className="kb-subtle" role="status">
                  {tested[issuer.id]}
                </p>
              )}
              <div className="mcp-rule-actions">
                <button type="button" className="pg-btn ghost" disabled={busyId === issuer.id} onClick={() => void test(issuer)}>
                  Test
                </button>
                <button
                  type="button"
                  className="pg-btn ghost"
                  disabled={busyId === issuer.id}
                  onClick={() => void run(issuer.id, async () => await updateMcpTrustedIssuer(issuer.id, { enabled: !issuer.enabled }))}
                >
                  {issuer.enabled ? "Turn off" : "Turn on"}
                </button>
                <button type="button" className="pg-btn ghost danger" disabled={busyId === issuer.id} onClick={() => void remove(issuer)}>
                  Remove
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function IssuerForm({ onCancel, onSaved }: { onCancel: () => void; onSaved: () => void | Promise<void> }) {
  const [name, setName] = useState("");
  const [issuer, setIssuer] = useState("");
  const [jwksUri, setJwksUri] = useState("");
  const [audiences, setAudiences] = useState("");
  const [subjectClaim, setSubjectClaim] = useState("sub");
  const [requireAtJwt, setRequireAtJwt] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setError(null);
    setBusy(true);
    try {
      await createMcpTrustedIssuer({
        name: name.trim(),
        issuer: issuer.trim(),
        jwksUri: jwksUri.trim() || null,
        audiences: list(audiences),
        subjectClaim: subjectClaim.trim() || "sub",
        requireAtJwt
      });
      await onSaved();
    } catch (err) {
      setError(formatError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="mcp-form" aria-label="Add trusted issuer" onSubmit={(event) => void submit(event)}>
      {error && <div className="settings-error">{error}</div>}
      <label>
        Name
        <input type="text" aria-label="Issuer name" value={name} onChange={(event) => setName(event.target.value)} placeholder="Production cluster" required />
      </label>
      <label>
        Issuer (the exact iss of its tokens)
        <input
          type="text"
          aria-label="Issuer URL"
          value={issuer}
          onChange={(event) => setIssuer(event.target.value)}
          placeholder="https://oidc.eks.eu-west-1.amazonaws.com/id/…"
          required
        />
      </label>
      <label>
        Key set URL (optional; read from the issuer&apos;s discovery document when empty)
        <input type="text" aria-label="Key set URL" value={jwksUri} onChange={(event) => setJwksUri(event.target.value)} placeholder="https://…/keys" />
      </label>
      <label>
        Extra accepted audiences (optional; one per line)
        <textarea aria-label="Extra audiences" rows={2} value={audiences} onChange={(event) => setAudiences(event.target.value)} placeholder="api://l2m-gateway" />
      </label>
      <label>
        Subject claim
        <input type="text" aria-label="Subject claim" value={subjectClaim} onChange={(event) => setSubjectClaim(event.target.value)} placeholder="sub" />
      </label>
      <label className="mcp-check">
        <input type="checkbox" aria-label="Require at+jwt" checked={requireAtJwt} onChange={(event) => setRequireAtJwt(event.target.checked)} />
        Accept only access tokens typed at+jwt
      </label>
      <div className="kb-form-row mcp-form-actions">
        <button type="submit" className="pg-btn primary" disabled={busy}>
          {busy ? "Adding…" : "Add issuer"}
        </button>
        <button type="button" className="pg-btn ghost" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}
