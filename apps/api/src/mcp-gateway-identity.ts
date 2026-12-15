/**
 * v84 — workload identity on the MCP gateway (`/mcp/*` only). The gateway is an OAuth protected resource that trusts
 * identity providers an admin adds (it issues no tokens itself):
 *
 * - A bearer token that is not an `l2m_mcp_` client token is read as a JWT access token when at least one trusted
 *   issuer is enabled and MCP_GATEWAY_PUBLIC_URL is set. It must be signed (asymmetric algorithms only) by the keys of
 *   the issuer its exact `iss` names; carry `exp` (and live at most 24 hours); and name in `aud` the toolset's URL
 *   (`<public URL>/mcp/<slug>`), the gateway's (`<public URL>/mcp`) or an audience the admin set on the issuer. A token
 *   whose audience includes the SSO client id (OIDC_CLIENT_ID) is always refused: that is an ID token for signing in to
 *   L2M, not an access token for the gateway. The URLs come from MCP_GATEWAY_PUBLIC_URL only, never from Host or
 *   X-Forwarded-Host.
 * - The token's subject (the issuer's subject claim, `sub` by default) maps to an existing client through an issuer +
 *   subject pair an admin set; the call then runs as that client (role, toolsets, limits, sessions, audit).
 * - A token carrying `cnf.x5t#S256` (RFC 8705) is accepted only with that client certificate, forwarded by the trusted
 *   TLS proxy. Any other confirmation (`cnf.jkt` for DPoP, `jwk`, `kid`, ...) cannot be checked here, so such a token is
 *   refused rather than used as a plain bearer token.
 * - A client whose token is switched off and that pins an issuing CA with a subject can call with its certificate
 *   alone (no Authorization header).
 * - Protected resource metadata (RFC 9728) for each toolset, and `resource_metadata` in the 401 challenge, are served
 *   only while tokens from trusted issuers can be accepted. With no issuer, every answer is what it was before v84.
 *
 * Nothing here logs or returns a token; refusals carry reasons only.
 */
import crypto from "node:crypto";
import type { FastifyRequest } from "fastify";
import { decodeJwt, decodeProtectedHeader, errors as joseErrors, jwtVerify, type JWTPayload } from "jose";
import {
  gatewayToolsetResource,
  gatewayWideResource,
  isAllowedIssuerUrl,
  type McpClient,
  type McpTrustedIssuer
} from "@ai-orchestrator/shared";
import type { AppConfig } from "./config.js";
import type { Store } from "./db/store.js";
import { certificateAccepted, readClientCertificate, type ClientCertificate } from "./client-certificate.js";
import type { NetworkControls } from "./network-controls.js";
import { JwksCache, OIDC_ID_TOKEN_ALGORITHMS } from "./services/oidc-service.js";
import { createMcpOAuthEgressFetch } from "./services/mcp-oauth-egress.js";

/** Asymmetric algorithms only (the SSO allowlist): `none` and HS* are never accepted. */
export const GATEWAY_JWT_ALGORITHMS: readonly string[] = OIDC_ID_TOKEN_ALGORITHMS;
export const DEFAULT_GATEWAY_JWT_CLOCK_SKEW_SECONDS = 60;
/** A workload token lives at most this long (`exp - iat`); longer-lived "service tokens" are not workload identity. */
export const GATEWAY_JWT_MAX_LIFETIME_SECONDS = 24 * 60 * 60;
const DISCOVERY_TTL_MS = 60 * 60 * 1000;
const DISCOVERY_FAILURE_CACHE_MS = 30 * 1000;
const JWKS_REFETCH_COOLDOWN_MS = 30 * 1000;
const HTTP_TIMEOUT_MS = 10 * 1000;
const MAX_TOKEN_LENGTH = 16 * 1024;
/** Discovery documents and key sets larger than this are refused unread. */
const MAX_DOCUMENT_BYTES = 256 * 1024;
/** A toolset slug (mcpToolsetSlugSchema); anything else gets the bare challenge, since the slug goes into a header. */
const SLUG_PATTERN = /^(?=.{1,63}$)[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
export const TRUSTED_ISSUERS_CHANGED_MESSAGE = "mcp_trusted_issuers_changed";

export type GatewayJwtRefusalReason =
  | "not_configured"
  | "malformed"
  | "unknown_issuer"
  | "keys_unavailable"
  | "bad_signature"
  | "algorithm"
  | "type"
  | "audience"
  | "sso_audience"
  | "expired"
  | "not_yet_valid"
  | "missing_exp"
  | "lifetime"
  | "claims"
  | "no_subject"
  | "unmapped"
  | "client_inactive"
  | "certificate_binding"
  | "unsupported_binding";

export type GatewayJwtOutcome =
  | { ok: true; client: McpClient; issuer: McpTrustedIssuer; subject: string; expiresAt: number }
  | { ok: false; reason: GatewayJwtRefusalReason; message: string; issuerId?: string };

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface GatewayIdentityDeps {
  store: Pick<Store, "listMcpTrustedIssuers" | "findMcpClientIdByFederatedIdentity" | "getMcpClient" | "listMcpClients">;
  config: Pick<
    AppConfig,
    "MCP_GATEWAY_PUBLIC_URL" | "OIDC_CLIENT_ID" | "MCP_GATEWAY_JWT_CLOCK_SKEW_SECONDS" | "MCP_OAUTH_BLOCK_PRIVATE_HOSTS" | "MCP_OAUTH_PRIVATE_HOST_ALLOWLIST"
  >;
  network?: NetworkControls;
  /** Replaces the outbound fetch for discovery and keys (tests). */
  fetch?: FetchLike;
  now?: () => number;
  logger?: (message: string, metadata?: Record<string, unknown>) => void;
}

/** True for a compact JWS (three base64url parts); an `l2m_mcp_` token never is one. */
export function looksLikeJwt(token: string): boolean {
  return token.length <= MAX_TOKEN_LENGTH && /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/.test(token);
}

/** The RFC 8705 thumbprint of a certificate: base64url of its SHA-256 (the fingerprint is the same digest in hex). */
export function certificateThumbprint(certificate: Pick<ClientCertificate, "fingerprint256">): string {
  return Buffer.from(certificate.fingerprint256, "hex").toString("base64url");
}

function refusal(reason: GatewayJwtRefusalReason, message: string, issuerId?: string): GatewayJwtOutcome {
  return { ok: false, reason, message, ...(issuerId ? { issuerId } : {}) };
}

interface DiscoveredKeys {
  jwksUri: string;
  fetchedAt: number;
}

export class GatewayIdentity {
  /**
   * How long the enabled issuers are cached per instance (admin writes clear it at once, on every instance with a bus).
   * A static so the cluster test can stretch it and show that only the bus explains a change reaching a replica.
   */
  static issuerCacheMs = 15_000;
  private readonly now: () => number;
  private issuerCache: { issuers: McpTrustedIssuer[]; at: number } | null = null;
  private readonly discovery = new Map<string, DiscoveredKeys>();
  private readonly discoveryFailures = new Map<string, { message: string; at: number }>();
  private readonly jwks = new Map<string, JwksCache>();

  constructor(private readonly deps: GatewayIdentityDeps) {
    this.now = deps.now ?? (() => Date.now());
  }

  /** MCP_GATEWAY_PUBLIC_URL without a trailing slash; null when unset. Never derived from the request. */
  baseUrl(): string | null {
    const value = (this.deps.config.MCP_GATEWAY_PUBLIC_URL ?? "").trim().replace(/\/+$/, "");
    return value || null;
  }

  /** Drops the cached issuers (an admin changed them here or on another instance). */
  invalidate(): void {
    this.issuerCache = null;
  }

  async enabledIssuers(): Promise<McpTrustedIssuer[]> {
    if (this.issuerCache && this.now() - this.issuerCache.at < GatewayIdentity.issuerCacheMs) return this.issuerCache.issuers;
    const issuers = (await this.deps.store.listMcpTrustedIssuers()).filter((issuer) => issuer.enabled);
    this.issuerCache = { issuers, at: this.now() };
    return issuers;
  }

  /** True when tokens from trusted issuers are accepted: an issuer is enabled and the public URL is set. */
  async active(): Promise<boolean> {
    return this.baseUrl() !== null && (await this.enabledIssuers()).length > 0;
  }

  /** The protected resource metadata URL of a toolset (under /mcp/, so every existing proxy config reaches it). */
  metadataUrl(slug: string): string | null {
    const base = this.baseUrl();
    return base && SLUG_PATTERN.test(slug) ? `${gatewayToolsetResource(base, slug)}/.well-known/oauth-protected-resource` : null;
  }

  /**
   * The `WWW-Authenticate` value of a 401. Exactly the pre-v84 value unless tokens from trusted issuers are accepted;
   * then it names the toolset's metadata, plus `error="invalid_token"` when a token was sent.
   */
  async challenge(slug: string, tokenSent: boolean): Promise<string> {
    if (!(await this.active())) return 'Bearer realm="l2m-mcp"';
    const metadata = this.metadataUrl(slug);
    const parts = ['Bearer realm="l2m-mcp"', ...(metadata ? [`resource_metadata="${metadata}"`] : [])];
    if (tokenSent) parts.push('error="invalid_token"');
    return parts.join(", ");
  }

  /** RFC 9728 metadata for a toolset, or null when there is none to serve (no issuer, or no public URL). */
  async protectedResourceMetadata(slug: string): Promise<Record<string, unknown> | null> {
    const base = this.baseUrl();
    if (!base || !SLUG_PATTERN.test(slug)) return null;
    const issuers = await this.enabledIssuers();
    if (issuers.length === 0) return null;
    return {
      resource: gatewayToolsetResource(base, slug),
      authorization_servers: [...new Set(issuers.map((issuer) => issuer.issuer))],
      bearer_methods_supported: ["header"],
      scopes_supported: [],
      resource_name: "L2M MCP gateway",
      ...(this.deps.network?.settings.clientCertHeader ? { tls_client_certificate_bound_access_tokens: true } : {})
    };
  }

  /** The audiences a token for `slug` may name: the toolset URL, the gateway URL and the issuer's own, never the SSO client id. */
  acceptedAudiences(issuer: McpTrustedIssuer, slug: string): string[] {
    const base = this.baseUrl();
    if (!base) return [];
    const sso = this.ssoClientId();
    return [...new Set([gatewayToolsetResource(base, slug), gatewayWideResource(base), ...issuer.audiences])].filter((value) => value !== sso);
  }

  private ssoClientId(): string | null {
    const value = (this.deps.config.OIDC_CLIENT_ID ?? "").trim();
    return value || null;
  }

  /** Validates a JWT bearer for the toolset `slug` and maps it to a client. */
  async verifyJwt(token: string, request: Pick<FastifyRequest, "headers" | "socket">, slug: string): Promise<GatewayJwtOutcome> {
    const base = this.baseUrl();
    const issuers = await this.enabledIssuers();
    if (!base || issuers.length === 0) return refusal("not_configured", "Invalid client token.");
    let claims: JWTPayload;
    let header: ReturnType<typeof decodeProtectedHeader>;
    try {
      claims = decodeJwt(token);
      header = decodeProtectedHeader(token);
    } catch {
      return refusal("malformed", "The token is not a readable JWT.");
    }
    const issuer = typeof claims.iss === "string" ? issuers.find((entry) => entry.issuer === claims.iss) : undefined;
    if (!issuer) return refusal("unknown_issuer", "The token's issuer is not trusted by this gateway.");
    if (typeof header.alg !== "string" || !GATEWAY_JWT_ALGORITHMS.includes(header.alg)) {
      return refusal("algorithm", "The token's signature algorithm is not accepted.", issuer.id);
    }
    const typ = typeof header.typ === "string" ? header.typ.toLowerCase().replace(/^application\//, "") : undefined;
    if (issuer.requireAtJwt ? typ !== "at+jwt" : typ !== undefined && typ !== "at+jwt" && typ !== "jwt") {
      return refusal("type", issuer.requireAtJwt ? "The token must be an access token (typ at+jwt)." : "The token's type is not an access token.", issuer.id);
    }
    // An ID token for signing in to L2M is never a gateway credential, whatever else its audience names.
    const audiences = Array.isArray(claims.aud) ? claims.aud : typeof claims.aud === "string" ? [claims.aud] : [];
    const sso = this.ssoClientId();
    if (sso && audiences.includes(sso)) return refusal("sso_audience", "The token's audience is not this gateway.", issuer.id);
    const accepted = this.acceptedAudiences(issuer, slug);
    if (accepted.length === 0) return refusal("audience", "The token's audience is not this gateway.", issuer.id);
    if (claims.exp === undefined) return refusal("missing_exp", "The token has no expiry (exp).", issuer.id);
    const keys = await this.keysFor(issuer);
    if ("error" in keys) return refusal("keys_unavailable", "The token's issuer could not be reached to check its signature.", issuer.id);
    const skew = this.deps.config.MCP_GATEWAY_JWT_CLOCK_SKEW_SECONDS ?? DEFAULT_GATEWAY_JWT_CLOCK_SKEW_SECONDS;
    const nowMs = this.now();
    let payload: JWTPayload;
    try {
      ({ payload } = await jwtVerify(token, keys.getKey, {
        issuer: issuer.issuer,
        audience: accepted,
        algorithms: [...GATEWAY_JWT_ALGORITHMS],
        clockTolerance: skew,
        currentDate: new Date(nowMs),
        requiredClaims: ["exp"]
      }));
    } catch (error) {
      return this.verifyRefusal(error, issuer.id);
    }
    const nowSeconds = Math.floor(nowMs / 1000);
    if (typeof payload.iat === "number" && payload.iat > nowSeconds + skew) {
      return refusal("not_yet_valid", "The token was issued in the future.", issuer.id);
    }
    const lifetime = payload.exp! - (typeof payload.iat === "number" ? payload.iat : nowSeconds);
    if (lifetime > GATEWAY_JWT_MAX_LIFETIME_SECONDS) {
      return refusal("lifetime", "The token lives longer than 24 hours; use a short-lived token from the issuer.", issuer.id);
    }
    const subjectValue = payload[issuer.subjectClaim];
    const subject = typeof subjectValue === "string" ? subjectValue.trim() : "";
    if (!subject) return refusal("no_subject", `The token has no '${issuer.subjectClaim}' claim to identify the client.`, issuer.id);
    const clientId = await this.deps.store.findMcpClientIdByFederatedIdentity(issuer.id, subject);
    const client = clientId ? await this.deps.store.getMcpClient(clientId) : null;
    if (!client) return refusal("unmapped", "No client is set up for this token's subject.", issuer.id);
    if (client.revokedAt) return refusal("client_inactive", "This client has been revoked.", issuer.id);
    if (client.expiresAt && Date.parse(client.expiresAt) <= nowMs) return refusal("client_inactive", "This client has expired.", issuer.id);
    const binding = this.certificateBinding(payload, request, nowMs);
    if (binding) return refusal(binding.reason, binding.message, issuer.id);
    return { ok: true, client, issuer, subject, expiresAt: payload.exp! * 1000 };
  }

  /**
   * A sender-constrained token: RFC 8705 `cnf.x5t#S256` needs that certificate, from the trusted proxy. Any other
   * confirmation member (DPoP's `jkt`, `jwk`, `kid`, ...) cannot be checked here, so the token is refused. Null = fine.
   */
  private certificateBinding(
    payload: JWTPayload,
    request: Pick<FastifyRequest, "headers" | "socket">,
    nowMs: number
  ): { reason: "certificate_binding" | "unsupported_binding"; message: string } | null {
    const cnf = payload.cnf;
    if (cnf === undefined) return null;
    const unsupported = { reason: "unsupported_binding" as const, message: "The token is bound to a key this gateway cannot check; only certificate binding (cnf x5t#S256) is supported." };
    if (!cnf || typeof cnf !== "object" || Array.isArray(cnf)) return unsupported;
    const members = Object.keys(cnf);
    if (members.length === 0 || members.some((member) => member !== "x5t#S256")) return unsupported;
    const thumbprint = (cnf as Record<string, unknown>)["x5t#S256"];
    const bound = (message: string) => ({ reason: "certificate_binding" as const, message });
    if (typeof thumbprint !== "string" || !thumbprint) return bound("The token's certificate binding (cnf) cannot be read.");
    const network = this.deps.network;
    if (!network?.settings.clientCertHeader) return bound("The token is bound to a client certificate, and this gateway receives none.");
    const reading = readClientCertificate(request, { header: network.settings.clientCertHeader, proxies: network.clientCertProxies }, new Date(nowMs));
    if (reading.status !== "ok") return bound("The token is bound to a client certificate: present it through the gateway's TLS proxy.");
    const expected = Buffer.from(thumbprint, "base64url");
    const actual = Buffer.from(certificateThumbprint(reading.certificate), "base64url");
    if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) {
      return bound("The client certificate is not the one the token is bound to.");
    }
    return null;
  }

  private verifyRefusal(error: unknown, issuerId: string): GatewayJwtOutcome {
    if (error instanceof joseErrors.JWTExpired) return refusal("expired", "The token has expired.", issuerId);
    if (error instanceof joseErrors.JWTClaimValidationFailed) {
      if (error.claim === "aud") return refusal("audience", "The token's audience is not this gateway.", issuerId);
      if (error.claim === "iss") return refusal("unknown_issuer", "The token's issuer is not trusted by this gateway.", issuerId);
      if (error.claim === "nbf") return refusal("not_yet_valid", "The token is not valid yet.", issuerId);
      if (error.claim === "exp") return refusal("missing_exp", "The token has no expiry (exp).", issuerId);
      return refusal("claims", "The token's claims are not valid.", issuerId);
    }
    if (error instanceof joseErrors.JOSEAlgNotAllowed) return refusal("algorithm", "The token's signature algorithm is not accepted.", issuerId);
    if (error instanceof joseErrors.JWKSNoMatchingKey || error instanceof joseErrors.JWSSignatureVerificationFailed) {
      return refusal("bad_signature", "The token's signature does not verify with the issuer's keys.", issuerId);
    }
    if (error instanceof joseErrors.JWTInvalid || error instanceof joseErrors.JWSInvalid) return refusal("malformed", "The token is not a readable JWT.", issuerId);
    return refusal("keys_unavailable", "The token's issuer could not be reached to check its signature.", issuerId);
  }

  /**
   * A client that signs in with its certificate alone: its token is off, and a CA it pins issued the forwarded
   * certificate with its subject. Null when the request carries no certificate such a client accepts (or two do).
   */
  async certificateClient(request: Pick<FastifyRequest, "headers" | "socket">): Promise<McpClient | null> {
    const network = this.deps.network;
    if (!network?.settings.clientCertHeader) return null;
    const nowMs = this.now();
    const reading = readClientCertificate(request, { header: network.settings.clientCertHeader, proxies: network.clientCertProxies }, new Date(nowMs));
    if (reading.status !== "ok") return null;
    const candidates = (await this.deps.store.listMcpClients()).filter(
      (client) =>
        !client.tokenEnabled &&
        client.certIssuerCas.length > 0 &&
        !client.revokedAt &&
        !(client.expiresAt && Date.parse(client.expiresAt) <= nowMs) &&
        certificateAccepted(client, reading.certificate, new Date(nowMs))
    );
    // Two clients pinning the same CA and subject cannot tell which one this is: neither.
    return candidates.length === 1 ? candidates[0]! : null;
  }

  /** For the admin's Test button: reads the issuer's keys now. Never returns a key, only how many there are. */
  async testIssuer(issuer: McpTrustedIssuer): Promise<{ ok: true; jwksUri: string; keyCount: number } | { ok: false; error: string }> {
    this.discovery.delete(issuer.id);
    this.discoveryFailures.delete(issuer.id);
    try {
      const jwksUri = await this.jwksUriFor(issuer);
      const body = (await this.fetchJson(issuer, jwksUri)) as { keys?: unknown };
      if (!Array.isArray(body?.keys)) return { ok: false, error: "The key set has no keys array" };
      const usable = body.keys.filter((key) => key && typeof key === "object" && (key as { kty?: unknown }).kty !== "oct").length;
      this.jwks.delete(this.jwksKey(issuer, jwksUri));
      return { ok: true, jwksUri, keyCount: usable };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "The issuer could not be reached" };
    }
  }

  private jwksKey(issuer: McpTrustedIssuer, jwksUri: string): string {
    return `${issuer.id}|${issuer.issuer}|${jwksUri}`;
  }

  private async keysFor(issuer: McpTrustedIssuer): Promise<JwksCache | { error: string }> {
    let jwksUri: string;
    try {
      jwksUri = await this.jwksUriFor(issuer);
    } catch (error) {
      this.deps.logger?.("MCP gateway: trusted issuer discovery failed", { issuerId: issuer.id, reason: error instanceof Error ? error.message : "unknown" });
      return { error: "discovery" };
    }
    const key = this.jwksKey(issuer, jwksUri);
    let cache = this.jwks.get(key);
    if (!cache) {
      cache = new JwksCache(jwksUri, async (url) => await this.fetchJson(issuer, url), this.now, JWKS_REFETCH_COOLDOWN_MS, this.deps.logger);
      this.jwks.set(key, cache);
    }
    return cache;
  }

  private async jwksUriFor(issuer: McpTrustedIssuer): Promise<string> {
    if (issuer.jwksUri) return issuer.jwksUri;
    const cached = this.discovery.get(issuer.id);
    if (cached && this.now() - cached.fetchedAt < DISCOVERY_TTL_MS) return cached.jwksUri;
    const failure = this.discoveryFailures.get(issuer.id);
    if (failure && this.now() - failure.at < DISCOVERY_FAILURE_CACHE_MS) throw new Error(failure.message);
    const root = issuer.issuer.replace(/\/+$/, "");
    let lastError = "no discovery document";
    for (const path of ["/.well-known/openid-configuration", "/.well-known/oauth-authorization-server"]) {
      try {
        const doc = (await this.fetchJson(issuer, `${root}${path}`)) as Record<string, unknown>;
        if (doc.issuer !== issuer.issuer) {
          lastError = "the discovery document names another issuer";
          continue;
        }
        // Plain http (loopback) key sets only for a loopback http issuer: an https issuer's keys are https too.
        if (typeof doc.jwks_uri !== "string" || !isAllowedIssuerUrl(doc.jwks_uri) || (new URL(doc.jwks_uri).protocol === "http:" && new URL(issuer.issuer).protocol !== "http:")) {
          lastError = "the discovery document has no usable jwks_uri";
          continue;
        }
        this.discovery.set(issuer.id, { jwksUri: doc.jwks_uri, fetchedAt: this.now() });
        this.discoveryFailures.delete(issuer.id);
        return doc.jwks_uri;
      } catch (error) {
        lastError = error instanceof Error ? error.message : "unknown error";
      }
    }
    const message = `Discovery failed for ${new URL(issuer.issuer).origin}: ${lastError}`;
    this.discoveryFailures.set(issuer.id, { message, at: this.now() });
    throw new Error(message);
  }

  private async fetchJson(issuer: McpTrustedIssuer, url: string): Promise<unknown> {
    const fetchImpl: FetchLike =
      this.deps.fetch ??
      (this.deps.config.MCP_OAUTH_BLOCK_PRIVATE_HOSTS
        ? (createMcpOAuthEgressFetch(issuer.issuer, { allowlist: this.deps.config.MCP_OAUTH_PRIVATE_HOST_ALLOWLIST ?? [] }) as FetchLike)
        : (input, init) => fetch(input, init));
    const response = await fetchImpl(url, { redirect: "error", signal: AbortSignal.timeout(HTTP_TIMEOUT_MS), headers: { accept: "application/json" } });
    if (!response.ok) throw new Error(`HTTP ${response.status} from ${new URL(url).origin}`);
    const text = await readCapped(response, MAX_DOCUMENT_BYTES);
    if (text === null) throw new Error(`Response from ${new URL(url).origin} is larger than ${MAX_DOCUMENT_BYTES / 1024} KiB`);
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`Non-JSON response from ${new URL(url).origin}`);
    }
  }
}

/** The body as text, or null once it passes `limit` bytes (reading stops there). */
async function readCapped(response: Response, limit: number): Promise<string | null> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit) {
    await response.body?.cancel().catch(() => undefined);
    return null;
  }
  if (!response.body) return await response.text();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}
