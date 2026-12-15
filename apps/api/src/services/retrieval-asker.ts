/**
 * v85 — who a run retrieves knowledge base documents for (the asker), resolved once when the run starts.
 *
 * The asker's access keys are matched against each source's access list in a per-document knowledge base (the
 * run-scoped store passes them to every search; the lists themselves are read live by each search). The asker is:
 *
 *   - the signed-in person who started the run (an editor run, an API key, a signed-in chat or form): `user:<id>` and
 *     their groups (SCIM groups, the groups their single sign-on identities brought at the last sign-in, if that was
 *     within RETRIEVAL_SSO_GROUPS_MAX_AGE_HOURS (default the session lifetime), and groups an admin assigned). A service account's API key: the service account, with the groups an admin assigned it.
 *   - an MCP gateway client: `client:<id>` and the groups an admin assigned the client.
 *   - nobody (a public chat or form, a webhook, a schedule, an app trigger): `everyone` documents only, unless an
 *     admin set "retrieve as" on that trigger (a group, or a service account).
 *
 * Every asker holds `everyone`. A disabled or deleted person resolves to the anonymous asker, with a note. Sub-workflows,
 * Workflow Tools and agent workers inherit the asker unchanged, except a `delegated` one (an admin's "retrieve as":
 * they then retrieve as nobody, as they would on their own); a resumed run keeps the one it started with; a retry or
 * replay someone else starts uses the intersection of the recorded asker and theirs (shared intersectAskers).
 */
import {
  accessKeyKind,
  anonymousRetrievalAsker,
  effectiveRetrieveAs,
  isAccessKey,
  type RetrievalAsker,
  type RetrieveAsContext,
  type RetrieveAsWorkflow,
  type RetrievalGroupSource,
  type Workflow
} from "@ai-orchestrator/shared";

export interface RetrievalAskerDeps {
  getUserById(id: string): Promise<{ id: string; kind?: string | null; disabledAt?: string | null } | null>;
  listScimGroupsOfUser(userId: string): Promise<Array<{ displayName: string }>>;
  listSsoGroupsOfUser(userId: string): Promise<Array<{ provider: string; groups: string[]; updatedAt?: string }>>;
  listRetrievalPrincipalGroups(principal: string): Promise<string[]>;
  /**
   * How old a sign-in's groups may be and still count (RETRIEVAL_SSO_GROUPS_MAX_AGE_HOURS, default the session
   * lifetime): a person who has not signed in with that provider for longer retrieves without its groups. Unset: no
   * limit.
   */
  ssoGroupsMaxAgeMs?: number;
}

/** What the run knows about who started it. */
export type RetrievalEntry =
  | { kind: "user"; userId: string }
  | { kind: "gateway_client"; clientId: string }
  | { kind: "retrieve_as"; key: string }
  | { kind: "none"; note?: string };

function groupKeys(groups: Iterable<string>): string[] {
  const keys: string[] = [];
  for (const group of groups) {
    const key = `group:${group.trim()}`;
    if (group.trim() && isAccessKey(key)) keys.push(key);
  }
  return keys;
}

function asker(base: Omit<RetrievalAsker, "keys" | "groupsFrom" | "resolvedAt">, keys: Iterable<string>, groupsFrom: Iterable<RetrievalGroupSource>, resolvedAt: string): RetrievalAsker {
  return {
    ...base,
    keys: [...new Set(["everyone", ...keys])].sort(),
    groupsFrom: [...new Set(groupsFrom)].sort(),
    resolvedAt
  };
}

/** The asker a person (or service account) resolves to: their user key and every group they hold now. */
async function personAsker(deps: RetrievalAskerDeps, userId: string, resolvedAt: string): Promise<RetrievalAsker> {
  const user = await deps.getUserById(userId);
  if (!user) return anonymousRetrievalAsker(resolvedAt, "The person who started the run no longer has an account.");
  if (user.disabledAt) return anonymousRetrievalAsker(resolvedAt, "The person who started the run is disabled.");
  const keys: string[] = [`user:${user.id}`];
  const sources: RetrievalGroupSource[] = [];
  const scim = await deps.listScimGroupsOfUser(user.id);
  if (scim.length > 0) {
    keys.push(...groupKeys(scim.map((group) => group.displayName)));
    sources.push("scim");
  }
  const oldest = deps.ssoGroupsMaxAgeMs !== undefined ? Date.parse(resolvedAt) - deps.ssoGroupsMaxAgeMs : Number.NEGATIVE_INFINITY;
  for (const identity of await deps.listSsoGroupsOfUser(user.id)) {
    if (identity.groups.length === 0) continue;
    // Groups a sign-in brought too long ago (or at an unknown time, under a limit) no longer count.
    if (deps.ssoGroupsMaxAgeMs !== undefined && !(Date.parse(identity.updatedAt ?? "") >= oldest)) continue;
    keys.push(...groupKeys(identity.groups));
    sources.push(identity.provider === "ldap" ? "ldap" : "sso");
  }
  const assigned = await deps.listRetrievalPrincipalGroups(`user:${user.id}`);
  if (assigned.length > 0) {
    keys.push(...groupKeys(assigned));
    sources.push("admin");
  }
  const kind = user.kind === "service" ? "service_account" : "user";
  return asker({ kind, userId: user.id }, keys, sources, resolvedAt);
}

export async function resolveRetrievalAsker(deps: RetrievalAskerDeps, entry: RetrievalEntry, now: () => string = () => new Date().toISOString()): Promise<RetrievalAsker> {
  const resolvedAt = now();
  switch (entry.kind) {
    case "user":
      return await personAsker(deps, entry.userId, resolvedAt);
    case "gateway_client": {
      const assigned = await deps.listRetrievalPrincipalGroups(`client:${entry.clientId}`);
      return asker({ kind: "gateway_client", clientId: entry.clientId }, [`client:${entry.clientId}`, ...groupKeys(assigned)], assigned.length > 0 ? ["admin"] : [], resolvedAt);
    }
    case "retrieve_as": {
      // Delegated: the admin's grant holds for the trigger's own workflow only (see RetrievalAsker.delegated).
      const kind = accessKeyKind(entry.key);
      if (kind === "group") return { ...asker({ kind: "group" }, [entry.key], ["admin"], resolvedAt), delegated: true };
      if (kind === "user") {
        const userId = entry.key.slice("user:".length);
        const user = await deps.getUserById(userId);
        // Only a service account can be named: an admin's setting never lets a trigger read as a person.
        if (!user || user.kind !== "service") return anonymousRetrievalAsker(resolvedAt, "The trigger's retrieve-as names no service account.");
        return { ...(await personAsker(deps, userId, resolvedAt)), delegated: true };
      }
      return anonymousRetrievalAsker(resolvedAt, "The trigger's retrieve-as is not a group or a service account.");
    }
    case "none":
      return anonymousRetrievalAsker(resolvedAt, entry.note);
  }
}

/**
 * Trigger node types by the trigger names runs are recorded under. A trigger's "retrieve as" applies only to runs that
 * trigger started: a public chat in the same workflow as a schedule never borrows the schedule's setting.
 */
const TRIGGER_NODE_TYPES: Record<string, readonly string[]> = {
  webhook: ["webhook_input"],
  webhook_test: ["webhook_input"],
  webhook_api: ["webhook_input"],
  webhook_api_stream: ["webhook_input"],
  cron: ["schedule_trigger"],
  schedule: ["schedule_trigger"],
  chat: ["chat_trigger"],
  form: ["form_trigger"],
  slack_webhook: ["slack_trigger"],
  github_webhook: ["github_webhook_trigger"],
  stripe_webhook: ["stripe_webhook_trigger"],
  telegram_webhook: ["telegram_trigger"],
  discord_webhook: ["discord_trigger"],
  rss: ["rss_trigger"],
  sse: ["sse_trigger"],
  file: ["file_trigger"],
  mcp_server: ["mcp_server_trigger"],
  a2a: ["a2a_trigger"],
  imap: ["imap_email_trigger"]
};

/** The node types a run recorded under `triggerType` may have been started by. */
export function triggerNodeTypesFor(triggerType: string | undefined): string[] {
  if (!triggerType) return [];
  const known = TRIGGER_NODE_TYPES[triggerType];
  if (known) return [...known];
  // Trigger-service fires record the node type itself (`rss_trigger`, `file_trigger`) or its short name.
  return [triggerType, `${triggerType}_trigger`];
}

/**
 * The admin's "retrieve as" that applies to a run nobody signed in to start: the active setting on the trigger node
 * that started it (named by the route that matched it, never by the caller), of a type that run's trigger type
 * allows. Another trigger of the same type, or a run whose trigger node is unknown, retrieves as nobody.
 */
export function triggerRetrieveAs(
  workflow: Omit<RetrieveAsWorkflow, "nodes"> & Pick<Workflow, "nodes">,
  triggerType: string | undefined,
  triggerNodeId: string | undefined,
  context: RetrieveAsContext = {}
): RetrievalEntry {
  if (!triggerNodeId) return { kind: "none" };
  const types = new Set(triggerNodeTypesFor(triggerType));
  const node = workflow.nodes.find((candidate) => candidate.id === triggerNodeId);
  if (!node || !types.has(node.type)) return { kind: "none" };
  const value = effectiveRetrieveAs(node, workflow, context);
  return value ? { kind: "retrieve_as", key: value } : { kind: "none" };
}
