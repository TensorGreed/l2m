/**
 * 13.2 — a gateway client's network settings: the addresses it may call from and the client certificate it must
 * present (SHA-256 fingerprints, several during a rotation, and an optional subject pin). Empty = any address and no
 * certificate, as before. Admins edit; others see the settings.
 */
import { useState } from "react";
import { normalizeCertFingerprint, parseIpAllowlist, splitIpAllowlist } from "@ai-orchestrator/shared";
import { ApiError, type McpClientView, updateMcpClientNetwork } from "../lib/api";

function formatError(err: unknown): string {
  if (err instanceof ApiError) return err.message;
  if (err instanceof Error) return err.message;
  return "Unexpected error";
}

/** One line for the client's summary row. */
export function describeClientNetwork(
  client: Pick<McpClientView, "allowedIps" | "certFingerprints" | "certSubject"> & Partial<Pick<McpClientView, "certIssuerCas">>
): string {
  const addresses = (client.allowedIps ?? []).length;
  const certificates = (client.certFingerprints ?? []).length;
  const cas = (client.certIssuerCas ?? []).length;
  const parts = [addresses === 0 ? "any address" : `${addresses} address range${addresses === 1 ? "" : "s"}`];
  if (certificates > 0) parts.push(`certificate pinned${certificates > 1 ? ` (${certificates})` : ""}`);
  if (cas > 0) parts.push(`issuing CA pinned${cas > 1 ? ` (${cas})` : ""}`);
  return parts.join(" · ");
}

/** The PEM blocks in a text field, each kept whole. */
function pemBlocks(text: string): string[] {
  return text.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? [];
}

function lines(values: readonly string[] | undefined): string {
  return (values ?? []).join("\n");
}

export function ClientNetwork({
  client,
  isAdmin,
  onSaved
}: {
  client: McpClientView;
  isAdmin: boolean;
  onSaved: (client: McpClientView) => void;
}) {
  const [allowedIps, setAllowedIps] = useState(lines(client.allowedIps));
  const [fingerprints, setFingerprints] = useState(lines(client.certFingerprints));
  const [subject, setSubject] = useState(client.certSubject ?? "");
  const [caPems, setCaPems] = useState((client.certIssuerCas ?? []).map((pin) => pin.pem.trim()).join("\n"));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const editable = isAdmin && client.status === "active";

  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    setError(null);
    setSaved(false);
    const addressEntries = splitIpAllowlist(allowedIps);
    const { invalid } = parseIpAllowlist(addressEntries);
    if (invalid.length > 0) {
      setError(`'${invalid[0]}' is not an IP address or CIDR range`);
      return;
    }
    const fingerprintEntries = splitIpAllowlist(fingerprints);
    const badFingerprint = fingerprintEntries.find((entry) => !normalizeCertFingerprint(entry));
    if (badFingerprint) {
      setError(`'${badFingerprint}' is not a SHA-256 certificate fingerprint (64 hex digits)`);
      return;
    }
    const cas = pemBlocks(caPems);
    if (caPems.trim() && cas.length === 0) {
      setError("Paste each CA certificate as a PEM block (-----BEGIN CERTIFICATE----- …)");
      return;
    }
    if (cas.length > 0 && !/^(URI:|DNS:|email:|IP Address:|CN=)./.test(subject.trim())) {
      setError("A CA pin needs a subject pin that names its kind: URI:spiffe://…, DNS:…, email:…, IP Address:… or CN=…");
      return;
    }
    const restricting = (client.allowedIps ?? []).length === 0 && addressEntries.length > 0;
    if (restricting && !window.confirm("Only the listed addresses will be able to use this client's token. Continue?")) return;
    setBusy(true);
    try {
      const result = await updateMcpClientNetwork(client.id, {
        allowedIps: addressEntries,
        certFingerprints: fingerprintEntries,
        certSubject: subject.trim() || null,
        // v84 — sent only when the client has or gets a CA pin.
        ...(cas.length > 0 || (client.certIssuerCas ?? []).length > 0 ? { certIssuerCas: cas } : {})
      });
      onSaved(result.client);
      setAllowedIps(lines(result.client.allowedIps));
      setFingerprints(lines(result.client.certFingerprints));
      setSubject(result.client.certSubject ?? "");
      setCaPems((result.client.certIssuerCas ?? []).map((pin) => pin.pem.trim()).join("\n"));
      setSaved(true);
    } catch (err) {
      setError(formatError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="mcp-client-usage mcp-form" aria-label="Client network" onSubmit={(event) => void save(event)}>
      {error && <div className="settings-error">{error}</div>}
      <p className="kb-subtle">
        Leave both lists empty to accept the token from any address with no certificate. With fingerprints listed, a call
        needs the token and one of these certificates, forwarded by the TLS proxy the deployment trusts. List the new
        fingerprint next to the old one while the client rotates, then remove the old one. For short-lived certificates,
        pin the issuing CA instead, with the exact subject and its kind (for example <code>URI:spiffe://example.org/agent</code>):
        any client certificate that CA issues to that subject is accepted, so rotation needs no change here.
      </p>
      <label>
        Allowed addresses (one IP or CIDR range per line)
        <textarea
          aria-label="Allowed addresses"
          rows={3}
          value={allowedIps}
          onChange={(event) => setAllowedIps(event.target.value)}
          placeholder={"10.0.0.0/8\n2001:db8::/32"}
          readOnly={!editable}
        />
      </label>
      <label>
        Client certificate fingerprints (SHA-256, one per line)
        <textarea
          aria-label="Certificate fingerprints"
          rows={2}
          value={fingerprints}
          onChange={(event) => setFingerprints(event.target.value)}
          placeholder="AB:CD:…"
          readOnly={!editable}
        />
      </label>
      <label>
        Issuing CA certificates (PEM; optional, instead of fingerprints)
        <textarea
          aria-label="Issuing CA certificates"
          rows={3}
          value={caPems}
          onChange={(event) => setCaPems(event.target.value)}
          placeholder="-----BEGIN CERTIFICATE-----"
          readOnly={!editable}
        />
      </label>
      {(client.certIssuerCas ?? []).length > 0 && (
        <ul className="kb-subtle" aria-label="Pinned issuing CAs">
          {(client.certIssuerCas ?? []).map((pin) => (
            <li key={pin.fingerprint256}>
              {pin.subject} · <code>{pin.fingerprint256.slice(0, 16)}…</code>
            </li>
          ))}
        </ul>
      )}
      <label>
        Certificate subject pin (optional: the CN or an alternative name; with a CA pin, typed, such as URI:spiffe://…)
        <input
          type="text"
          aria-label="Certificate subject pin"
          value={subject}
          onChange={(event) => setSubject(event.target.value)}
          placeholder="spiffe://example.org/agent"
          readOnly={!editable}
        />
      </label>
      {editable && (
        <div className="kb-form-row mcp-form-actions">
          <button type="submit" className="pg-btn primary" disabled={busy}>
            {busy ? "Saving…" : "Save network settings"}
          </button>
          {saved && (
            <span className="kb-subtle" role="status">
              Saved
            </span>
          )}
        </div>
      )}
    </form>
  );
}
