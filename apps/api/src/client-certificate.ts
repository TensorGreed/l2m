/**
 * Phase 13.2 — client certificates for the MCP gateway. A TLS-terminating proxy (nginx, an ingress, Envoy) verifies
 * the client certificate and forwards it in a header (MCP_GATEWAY_CLIENT_CERT_HEADER). The header is honoured only
 * when the connecting socket is one of MCP_GATEWAY_CLIENT_CERT_PROXIES; from anywhere else it is ignored, so a
 * client cannot present a certificate by setting the header itself. Everything downstream works on the
 * `ClientCertificate` shape, whatever carried the certificate.
 */
import crypto from "node:crypto";
import type { FastifyRequest } from "fastify";
import { isWildcardSubject, normalizeCertFingerprint, type McpClient, type McpClientCaPin } from "@ai-orchestrator/shared";
import type { AddressList } from "./network-controls.js";

export interface ClientCertificate {
  /** SHA-256 of the DER certificate, 64 lower-case hex digits. */
  fingerprint256: string;
  /** The subject as Node prints it (`CN=agent\nO=Example`). */
  subject: string;
  commonName: string | null;
  /** Subject alternative names as `TYPE:value` (`DNS:agent.example.com`, `URI:spiffe://…`). */
  subjectAltNames: string[];
  validFrom: string;
  validTo: string;
  /** How the certificate reached the server. */
  source: "forwarded_header";
  /** v83 — the parsed certificate, to check it against a pinned issuing CA (not enumerable: never serialised). */
  readonly x509?: crypto.X509Certificate;
}

export type ClientCertificateReading =
  | { status: "none" }
  /** The header arrived from an address that is not a trusted proxy and was ignored. */
  | { status: "untrusted" }
  | { status: "invalid" }
  | { status: "expired"; certificate: ClientCertificate }
  | { status: "ok"; certificate: ClientCertificate };

const PEM_BLOCK = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/;

/** The certificate text out of an Envoy `x-forwarded-client-cert` element (`Hash=…;Cert="…";Subject="…"`), if any. */
function xfccCert(value: string): string | null {
  const match = value.match(/(?:^|[;,])\s*Cert="([^"]*)"/i);
  return match ? match[1]! : null;
}

/** How many XFCC elements the value holds (commas outside quoted values separate them); 0 when it is not XFCC. */
function xfccElementCount(value: string): number {
  if (!/(?:^|[;,])\s*(?:Cert|Hash|By|Subject|URI|DNS|Chain)=/i.test(value)) return 0;
  let elements = 1;
  let quoted = false;
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if (char === "\\" && quoted) index += 1;
    else if (char === '"') quoted = !quoted;
    else if (char === "," && !quoted) elements += 1;
  }
  return elements;
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Reads a forwarded certificate: a PEM block (as `$ssl_client_cert` gives it), URL-encoded PEM (nginx
 * `$ssl_client_escaped_cert`, AWS ALB), an Envoy XFCC element with `Cert="…"`, or base64 DER. Null when it is none.
 */
export function parseForwardedCertificate(raw: string): crypto.X509Certificate | null {
  let value = raw.trim();
  if (!value) return null;
  // More than one certificate (a proxy that appends to the header instead of setting it, or duplicate headers that
  // Node joins with ", ") is refused: the one the client wrote could come first.
  if (xfccElementCount(value) > 1) return null;
  const xfcc = xfccCert(value);
  // Outside XFCC the header is one certificate: a comma means a second value was appended.
  if (xfcc === null && value.includes(",")) return null;
  value = xfcc ?? value;
  if (value.includes("%")) value = safeDecode(value);
  if ((value.match(/-----BEGIN CERTIFICATE-----/g) ?? []).length > 1) return null;
  const pem = value.match(PEM_BLOCK)?.[0];
  // Anything around the one PEM block (for example a base64 DER appended after it) is refused.
  if (pem && value.trim() !== pem) return null;
  try {
    if (pem) {
      // A PEM block folded onto one header line (tabs or spaces for newlines) is restored line by line.
      const body = pem
        .replace("-----BEGIN CERTIFICATE-----", "")
        .replace("-----END CERTIFICATE-----", "")
        .replace(/\s+/g, "");
      return new crypto.X509Certificate(`-----BEGIN CERTIFICATE-----\n${body.match(/.{1,64}/g)!.join("\n")}\n-----END CERTIFICATE-----\n`);
    }
    if (/^[A-Za-z0-9+/=\s]+$/.test(value)) return new crypto.X509Certificate(Buffer.from(value.replace(/\s+/g, ""), "base64"));
  } catch {
    return null;
  }
  return null;
}

export function describeCertificate(certificate: crypto.X509Certificate): ClientCertificate {
  const commonName = certificate.subject
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.startsWith("CN="));
  const described: ClientCertificate = {
    fingerprint256: normalizeCertFingerprint(certificate.fingerprint256) ?? "",
    subject: certificate.subject,
    commonName: commonName ? commonName.slice(3) : null,
    subjectAltNames: (certificate.subjectAltName ?? "")
      .split(/,\s*/)
      .map((entry) => entry.trim())
      .filter(Boolean),
    validFrom: new Date(certificate.validFrom).toISOString(),
    validTo: new Date(certificate.validTo).toISOString(),
    source: "forwarded_header"
  };
  Object.defineProperty(described, "x509", { value: certificate, enumerable: false });
  return described;
}

/** The client certificate a request carries, honoured only from a trusted proxy's socket address. */
export function readClientCertificate(
  request: Pick<FastifyRequest, "headers" | "socket">,
  settings: { header: string | null; proxies: AddressList },
  now: Date = new Date()
): ClientCertificateReading {
  if (!settings.header) return { status: "none" };
  const header = request.headers[settings.header];
  const value = Array.isArray(header) ? header[0] : header;
  if (!value) return { status: "none" };
  if (!settings.proxies.has(request.socket?.remoteAddress)) return { status: "untrusted" };
  if (Array.isArray(header) && header.length > 1) return { status: "invalid" };
  const parsed = parseForwardedCertificate(value);
  if (!parsed) return { status: "invalid" };
  const certificate = describeCertificate(parsed);
  const at = now.getTime();
  if (at < new Date(certificate.validFrom).getTime() || at > new Date(certificate.validTo).getTime()) {
    return { status: "expired", certificate };
  }
  return { status: "ok", certificate };
}

/** True when the subject pin names the certificate's CN or one of its alternative names (with or without `TYPE:`). */
export function subjectPinMatches(pin: string, certificate: ClientCertificate): boolean {
  if (certificate.commonName === pin || certificate.subject === pin) return true;
  if (pin.startsWith("CN=") && certificate.commonName === pin.slice(3)) return true;
  return certificate.subjectAltNames.some((entry) => entry === pin || entry.slice(entry.indexOf(":") + 1) === pin);
}

/** The alternative name types a CA subject pin may name, as Node writes them (`URI:spiffe://…`). */
const TYPED_SAN_PREFIXES = ["URI:", "DNS:", "email:", "IP Address:"] as const;
/** id-kp-clientAuth. */
const CLIENT_AUTH_EKU = "1.3.6.1.5.5.7.3.2";

/**
 * v83 — a subject pin for a CA pin names its kind: `URI:spiffe://…`, `DNS:…`, `email:…`, `IP Address:…`, or `CN=…`
 * for the common name, so a CA that issues several kinds of name cannot vouch for this client by another kind.
 */
export function isTypedSubjectPin(pin: string): boolean {
  if (pin.startsWith("CN=")) return pin.length > 3;
  return TYPED_SAN_PREFIXES.some((prefix) => pin.startsWith(prefix) && pin.length > prefix.length);
}

/** True when a typed subject pin names exactly the certificate's CN or one of its alternative names of that type. */
export function typedSubjectPinMatches(pin: string, certificate: ClientCertificate): boolean {
  if (!isTypedSubjectPin(pin)) return false;
  if (pin.startsWith("CN=")) return certificate.commonName === pin.slice(3);
  return certificate.subjectAltNames.includes(pin);
}

/** False for a leaf whose extended key usage leaves out client authentication (a server certificate); absent = any. */
function usableForClientAuth(leaf: crypto.X509Certificate): boolean {
  const usages = leaf.keyUsage;
  return !Array.isArray(usages) || usages.length === 0 || usages.includes(CLIENT_AUTH_EKU) || usages.includes("2.5.29.37.0");
}

/**
 * v83 — true when one of the pinned CA certificates issued the leaf: the leaf names it as issuer and its signature
 * verifies with the CA's key, and the CA is a CA certificate valid now. Only the direct issuer is checked (no chain).
 */
export function issuedByPinnedCa(certificate: ClientCertificate, cas: readonly McpClientCaPin[], now: Date = new Date()): boolean {
  const leaf = certificate.x509;
  if (!leaf || !usableForClientAuth(leaf)) return false;
  for (const pin of cas) {
    try {
      const ca = new crypto.X509Certificate(pin.pem);
      if (!ca.ca) continue;
      if (now.getTime() < Date.parse(ca.validFrom) || now.getTime() > Date.parse(ca.validTo)) continue;
      if (leaf.checkIssued(ca) && leaf.verify(ca.publicKey)) return true;
    } catch {
      // A stored PEM that does not parse pins nothing.
    }
  }
  return false;
}

/**
 * True when the client pins anything a certificate must match: leaf fingerprints, or (v83) issuing CAs with a subject.
 */
export function clientPinsCertificate(client: Pick<McpClient, "certFingerprints"> & Partial<Pick<McpClient, "certIssuerCas">>): boolean {
  return client.certFingerprints.length > 0 || (client.certIssuerCas ?? []).length > 0;
}

/**
 * A client that pins certificates accepts one whose fingerprint it lists and, with a subject pin, whose subject
 * matches. v83: or one a pinned CA issued for client authentication whose name matches the typed subject pin exactly (a
 * CA pin always needs one, never a pattern), so a rotated short-lived leaf needs no change.
 */
export function certificateAccepted(
  client: Pick<McpClient, "certFingerprints" | "certSubject"> & Partial<Pick<McpClient, "certIssuerCas">>,
  certificate: ClientCertificate,
  now: Date = new Date()
): boolean {
  if (client.certFingerprints.includes(certificate.fingerprint256)) {
    return client.certSubject ? subjectPinMatches(client.certSubject, certificate) : true;
  }
  const cas = client.certIssuerCas ?? [];
  if (cas.length === 0 || !client.certSubject || isWildcardSubject(client.certSubject)) return false;
  return typedSubjectPinMatches(client.certSubject, certificate) && issuedByPinnedCa(certificate, cas, now);
}

/** v83 — a CA certificate an admin pins, as stored: refused unless it parses as one certificate that is a CA. */
export function parseCaPin(pem: string): McpClientCaPin | { error: string } {
  const text = pem.trim();
  if ((text.match(/-----BEGIN CERTIFICATE-----/g) ?? []).length !== 1) return { error: "Paste exactly one PEM certificate per CA" };
  let ca: crypto.X509Certificate;
  try {
    ca = new crypto.X509Certificate(text);
  } catch {
    return { error: "A CA pin is not a readable PEM certificate" };
  }
  if (!ca.ca) return { error: `'${ca.subject.replace(/\n/g, ", ")}' is not a CA certificate (basicConstraints CA:TRUE)` };
  return { pem: ca.toString(), fingerprint256: normalizeCertFingerprint(ca.fingerprint256) ?? "", subject: ca.subject.replace(/\n/g, ", ") };
}
