/**
 * Workload identity for MCP gateway clients (v83): trusted issuers whose short-lived JWTs the gateway accepts, the
 * issuer + subject pairs that map such a token to an existing client, and the CA pins that let a client present a
 * certificate issued by its CA instead of a pinned leaf. Pure (no Node APIs): the studio validates with the same
 * schemas the API uses.
 */
import { z } from "zod";

/** An identity provider the gateway trusts for client tokens (JWT access tokens it validates; L2M issues none). */
export interface McpTrustedIssuer {
  id: string;
  name: string;
  /** The exact `iss` value of its tokens. */
  issuer: string;
  /** Where its signing keys are; null = read `jwks_uri` from the issuer's discovery document. */
  jwksUri: string | null;
  /** Audiences accepted besides the gateway's own URLs (`<public URL>/mcp/<toolset>` and `<public URL>/mcp`). */
  audiences: string[];
  /** The claim that names the workload; `sub` by default (`client_id` or `azp` for client-credentials tokens). */
  subjectClaim: string;
  /** Require `typ: at+jwt` (RFC 9068 access tokens). */
  requireAtJwt: boolean;
  enabled: boolean;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

/** One issuer + subject pair that authenticates as a gateway client. */
export interface McpFederatedIdentity {
  clientId: string;
  issuerId: string;
  subject: string;
  createdAt: string;
}

/** A CA certificate a client pins: leaves it issued, with the client's subject pin, are the client's certificates. */
export interface McpClientCaPin {
  pem: string;
  /** SHA-256 of the CA certificate, 64 lower-case hex digits (what the studio shows). */
  fingerprint256: string;
  subject: string;
}

export const MCP_TRUSTED_ISSUERS_MAX = 50;
export const MCP_TRUSTED_ISSUER_AUDIENCES_MAX = 10;
export const MCP_CLIENT_FEDERATED_IDENTITIES_MAX = 20;
export const MCP_CLIENT_CA_PINS_MAX = 5;
export const MCP_TRUSTED_ISSUER_DEFAULT_SUBJECT_CLAIM = "sub";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** https, or plain http on a loopback host (local identity providers in development and tests); never a fragment. */
export function isAllowedIssuerUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.hash || value.includes("#")) return false;
  if (url.username || url.password) return false;
  if (url.protocol === "https:") return true;
  return url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname.toLowerCase());
}

/** True for a subject pin that looks like a pattern (`*`, `?`): a CA-anchored client needs one exact subject. */
export function isWildcardSubject(value: string): boolean {
  return /[*?]/.test(value);
}

/** The resource URL of one toolset (what its protected resource metadata names): `<base>/mcp/<slug>`. */
export function gatewayToolsetResource(baseUrl: string, slug: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/mcp/${slug}`;
}

/** The gateway-wide resource URL, accepted as an audience for every toolset: `<base>/mcp`. */
export function gatewayWideResource(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/mcp`;
}

const issuerUrlSchema = z
  .string()
  .trim()
  .min(1)
  .max(512)
  .refine((value) => isAllowedIssuerUrl(value), { message: "Must be an https URL (plain http only on localhost), without a fragment" });

/**
 * Profile claims many identity providers let users or other admins edit: never a client's identity. Use a claim the
 * issuer controls, such as `sub`, `client_id` or `azp`.
 */
export const EDITABLE_SUBJECT_CLAIMS: readonly string[] = ["email", "preferred_username", "name", "nickname", "given_name", "family_name", "unique_name"];

const claimNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9_.:-]+$/, "A claim name: letters, digits and _ . : -")
  .refine((value) => !EDITABLE_SUBJECT_CLAIMS.includes(value.toLowerCase()), {
    message: "Use a claim the issuer controls, such as sub, client_id or azp: profile claims like email can be changed by users in many identity providers"
  });

const audienceListSchema = z
  .array(z.string().trim().min(1).max(512))
  .max(MCP_TRUSTED_ISSUER_AUDIENCES_MAX)
  .transform((values) => [...new Set(values)]);

/** `POST /api/mcp/trusted-issuers`. */
export const mcpTrustedIssuerCreateSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    issuer: issuerUrlSchema,
    jwksUri: issuerUrlSchema.nullable().optional(),
    audiences: audienceListSchema.optional(),
    subjectClaim: claimNameSchema.optional(),
    requireAtJwt: z.boolean().optional(),
    enabled: z.boolean().optional()
  })
  .strict();

/** `PATCH /api/mcp/trusted-issuers/:id`: each field replaces. The issuer URL itself does not change (add another). */
export const mcpTrustedIssuerUpdateSchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    jwksUri: issuerUrlSchema.nullable().optional(),
    audiences: audienceListSchema.optional(),
    subjectClaim: claimNameSchema.optional(),
    requireAtJwt: z.boolean().optional(),
    enabled: z.boolean().optional()
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, { message: "Empty update payload" });

/** `PUT /api/mcp/clients/:id/identities`: the client's issuer + subject pairs (replaces them all). */
export const mcpClientIdentitiesUpdateSchema = z
  .object({
    identities: z
      .array(
        z
          .object({
            issuerId: z.string().trim().min(1).max(128),
            subject: z.string().trim().min(1).max(512)
          })
          .strict()
      )
      .max(MCP_CLIENT_FEDERATED_IDENTITIES_MAX)
  })
  .strict()
  .superRefine((value, ctx) => {
    const seen = new Set<string>();
    for (const identity of value.identities) {
      const key = `${identity.issuerId}\u0000${identity.subject}`;
      if (seen.has(key)) ctx.addIssue({ code: "custom", message: `'${identity.subject}' is listed twice for one issuer` });
      seen.add(key);
    }
  });

export type McpTrustedIssuerCreate = z.infer<typeof mcpTrustedIssuerCreateSchema>;
export type McpTrustedIssuerUpdate = z.infer<typeof mcpTrustedIssuerUpdateSchema>;
export type McpClientIdentitiesUpdate = z.infer<typeof mcpClientIdentitiesUpdateSchema>;

/** `GET /api/mcp/trusted-issuers` (admin). */
export interface McpTrustedIssuersView {
  issuers: Array<McpTrustedIssuer & { identityCount: number }>;
  /** MCP_GATEWAY_PUBLIC_URL, without a trailing slash; null when unset (then no issuer can be used, `problem` says so). */
  gatewayBaseUrl: string | null;
  /** The gateway-wide audience (`<public URL>/mcp`) when the public URL is set. */
  gatewayAudience: string | null;
  /** Why tokens from trusted issuers are not accepted at the moment; null when they are (or none is enabled). */
  problem: string | null;
}
