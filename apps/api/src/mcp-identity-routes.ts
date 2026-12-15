/**
 * v84 — routes for workload identity on the MCP gateway:
 *
 * - `GET /mcp/:toolset/.well-known/oauth-protected-resource` and `GET /.well-known/oauth-protected-resource/mcp/:toolset`
 *   (RFC 9728): the toolset's protected resource metadata, only while a trusted issuer is enabled and
 *   MCP_GATEWAY_PUBLIC_URL is set. An unknown or disabled toolset answers exactly like no metadata (404).
 * - `/api/mcp/trusted-issuers` (admin; writes need step-up when it is on): the identity providers the gateway trusts.
 * - `PUT /api/mcp/clients/:id/identities` (admin, step-up): the issuer + subject pairs that authenticate as a client.
 *
 * Issuer changes reach every instance at once over the cluster bus (else within the identity cache's 15 seconds).
 */
import crypto from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  gatewayWideResource,
  mcpClientIdentitiesUpdateSchema,
  mcpTrustedIssuerCreateSchema,
  mcpTrustedIssuerUpdateSchema,
  MCP_TRUSTED_ISSUERS_MAX,
  MCP_TRUSTED_ISSUER_DEFAULT_SUBJECT_CLAIM,
  type McpClient,
  type McpTrustedIssuer,
  type McpTrustedIssuersView
} from "@ai-orchestrator/shared";
import type { AppConfig } from "./config.js";
import type { Store } from "./db/store.js";
import type { AuditEventInput } from "./services/audit-service.js";
import type { SafeUser, UserRole } from "./services/auth-service.js";
import type { ClusterBus } from "./services/cluster-bus.js";
import { TRUSTED_ISSUERS_CHANGED_MESSAGE, type GatewayIdentity } from "./mcp-gateway-identity.js";

export interface McpIdentityRoutesDeps {
  app: FastifyInstance;
  store: Store;
  config: Pick<AppConfig, "OIDC_CLIENT_ID">;
  identity: GatewayIdentity;
  requireRole: (request: FastifyRequest, reply: FastifyReply, roles: UserRole[]) => Promise<SafeUser | null>;
  requireStepUp?: (request: FastifyRequest, reply: FastifyReply, action: "mcp_identity.change") => Promise<boolean>;
  auditUser: (request: FastifyRequest, user: SafeUser, event: Omit<AuditEventInput, "actor">) => void | Promise<void>;
  /** The client as the clients API shows it. */
  clientView: (client: McpClient) => Promise<unknown>;
  clusterBus?: Pick<ClusterBus, "publish" | "subscribe" | "onResync">;
  logWarn: (fields: Record<string, unknown>, message: string) => void;
}

const NOT_FOUND = { error: "Not found" };

/** Why tokens from trusted issuers are not accepted now, for the settings view; null when they are or none is enabled. */
export function trustedIssuersProblem(baseUrl: string | null, issuers: readonly McpTrustedIssuer[]): string | null {
  if (!issuers.some((issuer) => issuer.enabled)) return null;
  if (!baseUrl) return "Set MCP_GATEWAY_PUBLIC_URL: tokens are checked against the gateway's own URL, so none is accepted until it is set.";
  return null;
}

export function registerMcpIdentityRoutes(deps: McpIdentityRoutesDeps): void {
  const { app, store, identity } = deps;

  // Every instance drops its cached issuers when one changes (this one too: the bus delivers locally).
  if (deps.clusterBus) {
    const unsubscribe = [
      deps.clusterBus.subscribe("ctl", (message) => {
        if (message.t === TRUSTED_ISSUERS_CHANGED_MESSAGE) identity.invalidate();
      }),
      deps.clusterBus.onResync(() => identity.invalidate())
    ];
    app.addHook("onClose", async () => {
      for (const stop of unsubscribe) stop();
    });
  }
  const announce = () => {
    identity.invalidate();
    deps.clusterBus?.publish("ctl", { t: TRUSTED_ISSUERS_CHANGED_MESSAGE }).catch((error: unknown) => {
      deps.logWarn({ err: error instanceof Error ? error.message : String(error) }, "Could not announce a trusted issuer change");
    });
  };

  const ssoClientId = (deps.config.OIDC_CLIENT_ID ?? "").trim();
  /** An audience an admin may add: never the SSO client id (that would accept L2M sign-in ID tokens). */
  const audienceProblem = (audiences: readonly string[] | undefined): string | null =>
    ssoClientId && audiences?.includes(ssoClientId)
      ? "The SSO client id (OIDC_CLIENT_ID) cannot be an accepted audience: tokens for signing in to L2M are never gateway credentials."
      : null;
  const publicUrlProblem = (enabling: boolean): string | null =>
    enabling && !identity.baseUrl()
      ? "Set MCP_GATEWAY_PUBLIC_URL before enabling a trusted issuer: tokens are checked against the gateway's own URL."
      : null;

  // ---------------------------------------------------------------------------
  // Protected resource metadata (RFC 9728)
  // ---------------------------------------------------------------------------

  // Served for any well-formed slug without looking the toolset up, so the answer does not tell which toolsets exist
  // (the gateway itself answers 401 before it looks a toolset up).
  const metadata = async (slug: string, reply: FastifyReply) => {
    const body = await identity.protectedResourceMetadata(slug);
    if (!body) {
      reply.code(404);
      return NOT_FOUND;
    }
    reply.header("cache-control", "max-age=300");
    return body;
  };
  app.get<{ Params: { toolset: string } }>("/mcp/:toolset/.well-known/oauth-protected-resource", async (request, reply) =>
    await metadata(request.params.toolset, reply)
  );
  app.get<{ Params: { toolset: string } }>("/.well-known/oauth-protected-resource/mcp/:toolset", async (request, reply) =>
    await metadata(request.params.toolset, reply)
  );

  // ---------------------------------------------------------------------------
  // Trusted issuers (admin)
  // ---------------------------------------------------------------------------

  const view = async (): Promise<McpTrustedIssuersView> => {
    const issuers = await store.listMcpTrustedIssuers();
    const counts = new Map<string, number>();
    for (const entry of await store.listMcpClientFederatedIdentities()) counts.set(entry.issuerId, (counts.get(entry.issuerId) ?? 0) + 1);
    const baseUrl = identity.baseUrl();
    return {
      issuers: issuers.map((issuer) => ({ ...issuer, identityCount: counts.get(issuer.id) ?? 0 })),
      gatewayBaseUrl: baseUrl,
      gatewayAudience: baseUrl ? gatewayWideResource(baseUrl) : null,
      problem: trustedIssuersProblem(baseUrl, issuers)
    };
  };

  app.get("/api/mcp/trusted-issuers", async (request, reply) => {
    const user = await deps.requireRole(request, reply, ["admin"]);
    if (!user) return reply;
    return await view();
  });

  app.post("/api/mcp/trusted-issuers", async (request, reply) => {
    const user = await deps.requireRole(request, reply, ["admin"]);
    if (!user) return reply;
    if (deps.requireStepUp && !(await deps.requireStepUp(request, reply, "mcp_identity.change"))) return reply;
    const parsed = mcpTrustedIssuerCreateSchema.safeParse(request.body);
    if (!parsed.success) {
      reply.code(400);
      return { error: parsed.error.issues[0]?.message ?? "Invalid trusted issuer", details: parsed.error.issues };
    }
    const enabled = parsed.data.enabled ?? true;
    const problem = audienceProblem(parsed.data.audiences) ?? publicUrlProblem(enabled);
    if (problem) {
      reply.code(400);
      return { error: problem };
    }
    if ((await store.listMcpTrustedIssuers()).length >= MCP_TRUSTED_ISSUERS_MAX) {
      reply.code(400);
      return { error: `At most ${MCP_TRUSTED_ISSUERS_MAX} trusted issuers` };
    }
    const created = await store.createMcpTrustedIssuer({
      id: `mti_${crypto.randomUUID()}`,
      name: parsed.data.name,
      issuer: parsed.data.issuer,
      jwksUri: parsed.data.jwksUri ?? null,
      audiences: parsed.data.audiences ?? [],
      subjectClaim: parsed.data.subjectClaim ?? MCP_TRUSTED_ISSUER_DEFAULT_SUBJECT_CLAIM,
      requireAtJwt: parsed.data.requireAtJwt ?? false,
      enabled,
      createdBy: user.email,
      now: new Date().toISOString()
    });
    if (created.status === "duplicate") {
      reply.code(409);
      return { error: "This issuer is already trusted" };
    }
    announce();
    await deps.auditUser(request, user, {
      category: "system",
      eventType: "mcp_trusted_issuer.created",
      action: "create",
      outcome: "success",
      resourceType: "mcp_trusted_issuer",
      resourceId: created.issuer.id,
      metadata: issuerAuditFields(created.issuer)
    });
    reply.code(201);
    return { issuer: { ...created.issuer, identityCount: 0 } };
  });

  app.patch<{ Params: { id: string } }>("/api/mcp/trusted-issuers/:id", async (request, reply) => {
    const user = await deps.requireRole(request, reply, ["admin"]);
    if (!user) return reply;
    if (deps.requireStepUp && !(await deps.requireStepUp(request, reply, "mcp_identity.change"))) return reply;
    const parsed = mcpTrustedIssuerUpdateSchema.safeParse(request.body);
    if (!parsed.success) {
      reply.code(400);
      return { error: parsed.error.issues[0]?.message ?? "Invalid trusted issuer", details: parsed.error.issues };
    }
    const existing = await store.getMcpTrustedIssuer(request.params.id);
    if (!existing) {
      reply.code(404);
      return { error: "Trusted issuer not found" };
    }
    const problem = audienceProblem(parsed.data.audiences) ?? publicUrlProblem(parsed.data.enabled === true && !existing.enabled);
    if (problem) {
      reply.code(400);
      return { error: problem };
    }
    const updated = await store.updateMcpTrustedIssuer(existing.id, parsed.data, new Date().toISOString());
    if (!updated) {
      reply.code(404);
      return { error: "Trusted issuer not found" };
    }
    announce();
    await deps.auditUser(request, user, {
      category: "system",
      eventType: "mcp_trusted_issuer.updated",
      action: "update",
      outcome: "success",
      resourceType: "mcp_trusted_issuer",
      resourceId: existing.id,
      metadata: { fields: Object.keys(parsed.data), before: issuerAuditFields(existing), after: issuerAuditFields(updated) }
    });
    const identities = await store.listMcpClientFederatedIdentities({ issuerId: updated.id });
    return { issuer: { ...updated, identityCount: identities.length } };
  });

  app.delete<{ Params: { id: string }; Querystring: { force?: string } }>("/api/mcp/trusted-issuers/:id", async (request, reply) => {
    const user = await deps.requireRole(request, reply, ["admin"]);
    if (!user) return reply;
    if (deps.requireStepUp && !(await deps.requireStepUp(request, reply, "mcp_identity.change"))) return reply;
    const existing = await store.getMcpTrustedIssuer(request.params.id);
    const outcome = await store.deleteMcpTrustedIssuer(request.params.id, { force: request.query.force === "true" });
    if (outcome.status === "not_found" || !existing) {
      reply.code(404);
      return { error: "Trusted issuer not found" };
    }
    if (outcome.status === "in_use") {
      reply.code(409);
      return {
        error: `${outcome.identities} client identit${outcome.identities === 1 ? "y uses" : "ies use"} this issuer. Remove them first, or delete with force=true to remove them too.`,
        code: "issuer_in_use",
        identities: outcome.identities
      };
    }
    announce();
    await deps.auditUser(request, user, {
      category: "system",
      eventType: "mcp_trusted_issuer.deleted",
      action: "delete",
      outcome: "success",
      resourceType: "mcp_trusted_issuer",
      resourceId: existing.id,
      metadata: { ...issuerAuditFields(existing), removedIdentities: outcome.identities }
    });
    reply.code(204).send();
    return reply;
  });

  // Reads the issuer's keys now (discovery, then the key set) and says how many there are. Sends no token anywhere.
  app.post<{ Params: { id: string } }>("/api/mcp/trusted-issuers/:id/test", async (request, reply) => {
    const user = await deps.requireRole(request, reply, ["admin"]);
    if (!user) return reply;
    const issuer = await store.getMcpTrustedIssuer(request.params.id);
    if (!issuer) {
      reply.code(404);
      return { error: "Trusted issuer not found" };
    }
    return await identity.testIssuer(issuer);
  });

  // ---------------------------------------------------------------------------
  // A client's issuer identities (admin)
  // ---------------------------------------------------------------------------

  app.get<{ Params: { id: string } }>("/api/mcp/clients/:id/identities", async (request, reply) => {
    const user = await deps.requireRole(request, reply, ["admin"]);
    if (!user) return reply;
    const client = await store.getMcpClient(request.params.id);
    if (!client) {
      reply.code(404);
      return { error: "Client not found" };
    }
    return { identities: await store.listMcpClientFederatedIdentities({ clientId: client.id }) };
  });

  app.put<{ Params: { id: string } }>("/api/mcp/clients/:id/identities", async (request, reply) => {
    const user = await deps.requireRole(request, reply, ["admin"]);
    if (!user) return reply;
    if (deps.requireStepUp && !(await deps.requireStepUp(request, reply, "mcp_identity.change"))) return reply;
    const parsed = mcpClientIdentitiesUpdateSchema.safeParse(request.body);
    if (!parsed.success) {
      reply.code(400);
      return { error: parsed.error.issues[0]?.message ?? "Invalid identities", details: parsed.error.issues };
    }
    const client = await store.getMcpClient(request.params.id);
    if (!client) {
      reply.code(404);
      return { error: "Client not found" };
    }
    if (client.revokedAt) {
      reply.code(409);
      return { error: "This client is revoked" };
    }
    const issuers = new Map((await store.listMcpTrustedIssuers()).map((issuer) => [issuer.id, issuer]));
    const unknown = parsed.data.identities.find((entry) => !issuers.has(entry.issuerId));
    if (unknown) {
      reply.code(400);
      return { error: `Unknown trusted issuer '${unknown.issuerId}'` };
    }
    if (!client.tokenEnabled && parsed.data.identities.length === 0 && client.certIssuerCas.length === 0) {
      reply.code(400);
      return { error: "This client's token is off: it needs an issuer identity or a CA pin to sign in. Turn its token on first (Network)." };
    }
    const before = await store.listMcpClientFederatedIdentities({ clientId: client.id });
    const outcome = await store.replaceMcpClientFederatedIdentities(client.id, parsed.data.identities, new Date().toISOString());
    if (outcome.status === "taken") {
      reply.code(409);
      return {
        error: `'${outcome.subject}' from ${issuers.get(outcome.issuerId)?.name ?? outcome.issuerId} already signs in as another client; one workload maps to one client.`,
        code: "identity_taken"
      };
    }
    await deps.auditUser(request, user, {
      category: "system",
      eventType: "mcp_client.identities_updated",
      action: "update",
      outcome: "success",
      resourceType: "mcp_client",
      resourceId: client.id,
      metadata: {
        name: client.name,
        before: before.map(({ issuerId, subject }) => ({ issuerId, subject })),
        after: outcome.identities.map(({ issuerId, subject }) => ({ issuerId, subject }))
      }
    });
    return { identities: outcome.identities, client: await deps.clientView(client) };
  });
}

/** What the audit trail records about an issuer (its settings; it holds no secret). */
function issuerAuditFields(issuer: McpTrustedIssuer): Record<string, unknown> {
  return {
    name: issuer.name,
    issuer: issuer.issuer,
    jwksUri: issuer.jwksUri,
    audiences: issuer.audiences,
    subjectClaim: issuer.subjectClaim,
    requireAtJwt: issuer.requireAtJwt,
    enabled: issuer.enabled
  };
}
