/**
 * v85 — per-document access for knowledge bases: the admin routes that set who may see each source document, give
 * every source without a list one (the step after switching a knowledge base to per-document access), list the people,
 * groups and gateway clients a list can name, and assign groups to people, service accounts and gateway clients.
 *
 * Access lists are an admin's call (the knowledge base's governance): builders add documents with a list when they
 * upload into a per-document knowledge base, but only an admin changes a source's list afterwards. Every change is
 * audited (`knowledge_base.access.updated`, `retrieval_groups.updated`).
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { isAccessKey, normalizeAccessList, type McpClient } from "@ai-orchestrator/shared";
import type { Store } from "./db/store.js";
import type { SafeUser, UserRole } from "./services/auth-service.js";

export interface KnowledgeAccessRoutesDeps {
  app: FastifyInstance;
  store: Store;
  requireRole: (request: FastifyRequest, reply: FastifyReply, roles: UserRole[]) => Promise<SafeUser | null>;
  audit: (event: {
    eventType: string;
    user: SafeUser;
    resourceType: string;
    resourceId: string;
    projectId?: string | null;
    metadata: Record<string, unknown>;
  }) => Promise<void>;
}

/** The most groups one principal may be assigned. */
const MAX_ASSIGNED_GROUPS = 100;

function badRequest(reply: FastifyReply, error: string, code?: string) {
  reply.code(400);
  return { error, ...(code ? { code } : {}) };
}

function notFound(reply: FastifyReply, error: string) {
  reply.code(404);
  return { error };
}

export function registerKnowledgeAccessRoutes(deps: KnowledgeAccessRoutesDeps): void {
  const { app, store, requireRole, audit } = deps;
  // Admins only: a project-scoped API key is never an admin of the deployment's access lists.
  const scopedKey = (reply: FastifyReply) => {
    reply.code(403);
    return { error: "Access lists are managed by an admin, not with a project-scoped key." };
  };

  const sourceExists = async (knowledgeBaseId: string, sourceId: string) =>
    (await store.listKnowledgeBaseSources(knowledgeBaseId)).some((source) => source.sourceId === sourceId);

  app.get<{ Params: { id: string; sourceId: string } }>("/api/knowledge-bases/:id/sources/:sourceId/access", async (request, reply) => {
    const user = await requireRole(request, reply, ["admin"]);
    if (!user) return;
    if (user.projectScope) return scopedKey(reply);
    const kb = await store.getKnowledgeBase(request.params.id);
    if (!kb) return notFound(reply, "Knowledge base not found");
    if (!(await sourceExists(kb.id, request.params.sourceId))) return notFound(reply, "Source not found");
    const rows = await store.listKnowledgeBaseSourceAccess(kb.id, request.params.sourceId);
    return {
      sourceId: request.params.sourceId,
      documentAccess: kb.documentAccess,
      access: rows.map((row) => ({ key: row.accessKey, origin: row.origin, createdBy: row.createdBy, createdAt: row.createdAt }))
    };
  });

  // Replaces the list a person set (origin `manual`); keys synced from the source system stay.
  app.put<{ Params: { id: string; sourceId: string }; Body: unknown }>("/api/knowledge-bases/:id/sources/:sourceId/access", async (request, reply) => {
    const user = await requireRole(request, reply, ["admin"]);
    if (!user) return;
    if (user.projectScope) return scopedKey(reply);
    const kb = await store.getKnowledgeBase(request.params.id);
    if (!kb) return notFound(reply, "Knowledge base not found");
    if (!(await sourceExists(kb.id, request.params.sourceId))) return notFound(reply, "Source not found");
    const body = (request.body ?? {}) as { access?: unknown };
    let keys: string[];
    try {
      keys = Array.isArray(body.access) && body.access.length === 0 ? [] : normalizeAccessList(body.access);
    } catch (error) {
      return badRequest(reply, error instanceof Error ? error.message : String(error), "INVALID_ACCESS");
    }
    const before = (await store.listKnowledgeBaseSourceAccess(kb.id, request.params.sourceId)).map((row) => row.accessKey);
    await store.setKnowledgeBaseSourceAccess({ knowledgeBaseId: kb.id, sourceId: request.params.sourceId, keys, origin: "manual", createdBy: user.email });
    const rows = await store.listKnowledgeBaseSourceAccess(kb.id, request.params.sourceId);
    await audit({
      eventType: "knowledge_base.access.updated",
      user,
      resourceType: "knowledge_base",
      resourceId: kb.id,
      projectId: kb.projectId,
      metadata: { sourceIds: [request.params.sourceId], before, after: rows.map((row) => row.accessKey), via: "source" }
    });
    return { sourceId: request.params.sourceId, access: rows.map((row) => ({ key: row.accessKey, origin: row.origin, createdBy: row.createdBy, createdAt: row.createdAt })) };
  });

  // Gives every source that has no access list this one (after switching to per-document access).
  app.post<{ Params: { id: string }; Body: unknown }>("/api/knowledge-bases/:id/sources-without-access", async (request, reply) => {
    const user = await requireRole(request, reply, ["admin"]);
    if (!user) return;
    if (user.projectScope) return scopedKey(reply);
    const kb = await store.getKnowledgeBase(request.params.id);
    if (!kb) return notFound(reply, "Knowledge base not found");
    const body = (request.body ?? {}) as { access?: unknown };
    let keys: string[];
    try {
      keys = normalizeAccessList(body.access);
    } catch (error) {
      return badRequest(reply, error instanceof Error ? error.message : String(error), "INVALID_ACCESS");
    }
    const updated = await store.grantKnowledgeBaseSourcesWithoutAccess({ knowledgeBaseId: kb.id, keys, createdBy: user.email });
    await audit({
      eventType: "knowledge_base.access.updated",
      user,
      resourceType: "knowledge_base",
      resourceId: kb.id,
      projectId: kb.projectId,
      metadata: { sourcesUpdated: updated, after: keys, via: "sources_without_access" }
    });
    return { updated, sourcesWithoutAccess: await store.countKnowledgeBaseSourcesWithoutAccess(kb.id) };
  });

  // What an access list can name: people and service accounts, groups known to the deployment, gateway clients.
  app.get("/api/knowledge-bases/access-options", async (request, reply) => {
    const user = await requireRole(request, reply, ["admin"]);
    if (!user) return;
    if (user.projectScope) return scopedKey(reply);
    const users = (await store.listUsers()).filter((entry) => !entry.disabledAt);
    const groups = new Set<string>();
    for (let offset = 0; ; offset += 200) {
      const page = await store.listScimGroups({ offset, limit: 200 });
      for (const group of page.items) groups.add(group.displayName);
      if (page.items.length < 200 || offset + 200 >= page.total) break;
    }
    for (const mapping of await store.listSsoGroupMappings()) groups.add(mapping.groupName);
    for (const assigned of await store.listAllRetrievalPrincipalGroups()) for (const group of assigned.groups) groups.add(group);
    const clients = (await store.listMcpClients()).filter((client: McpClient) => !client.revokedAt);
    return {
      users: users.map((entry) => ({ id: entry.id, email: entry.email, kind: entry.kind === "service" ? "service_account" : "user", key: `user:${entry.id}` })),
      groups: [...groups].filter((group) => isAccessKey(`group:${group}`)).sort((a, b) => a.localeCompare(b)).map((group) => ({ name: group, key: `group:${group}` })),
      clients: clients.map((client) => ({ id: client.id, name: client.name, key: `client:${client.id}` }))
    };
  });

  // Groups an admin assigned (on top of SCIM and single sign-on groups): to people, service accounts and gateway clients.
  app.get("/api/retrieval-groups", async (request, reply) => {
    const user = await requireRole(request, reply, ["admin"]);
    if (!user) return;
    if (user.projectScope) return scopedKey(reply);
    return { assignments: await store.listAllRetrievalPrincipalGroups() };
  });

  app.put<{ Body: unknown }>("/api/retrieval-groups", async (request, reply) => {
    const user = await requireRole(request, reply, ["admin"]);
    if (!user) return;
    if (user.projectScope) return scopedKey(reply);
    const body = (request.body ?? {}) as { principal?: unknown; groups?: unknown };
    const principal = typeof body.principal === "string" ? body.principal.trim() : "";
    if (!principal.startsWith("user:") && !principal.startsWith("client:")) {
      return badRequest(reply, "principal must be 'user:<id>' or 'client:<id>'");
    }
    const id = principal.slice(principal.indexOf(":") + 1);
    const exists = principal.startsWith("user:") ? (await store.getUserById(id)) !== null : (await store.getMcpClient(id)) !== null;
    if (!exists) return notFound(reply, principal.startsWith("user:") ? "User not found" : "Gateway client not found");
    if (!Array.isArray(body.groups) || body.groups.length > MAX_ASSIGNED_GROUPS) {
      return badRequest(reply, `groups must be a list of at most ${MAX_ASSIGNED_GROUPS} group names`);
    }
    const groups: string[] = [];
    for (const raw of body.groups) {
      const name = typeof raw === "string" ? raw.trim() : "";
      if (!name || !isAccessKey(`group:${name}`)) return badRequest(reply, `'${String(raw).slice(0, 60)}' is not a group name`);
      groups.push(name);
    }
    const before = await store.listRetrievalPrincipalGroups(principal);
    await store.setRetrievalPrincipalGroups({ principal, groups, createdBy: user.email });
    const after = await store.listRetrievalPrincipalGroups(principal);
    await audit({
      eventType: "retrieval_groups.updated",
      user,
      resourceType: principal.startsWith("user:") ? "user" : "mcp_client",
      resourceId: id,
      metadata: { principal, before, after }
    });
    return { principal, groups: after };
  });
}
