import { z } from "zod";
import { parseTriggerBinding, sameBinding, triggerTrustBindingOf, type TriggerTrustBinding } from "./data-labels";
import { sha256Hex } from "./sha256";

/**
 * Per-document access for knowledge bases.
 *
 * A knowledge base's `documentAccess` is `everyone` (the default: every run that may use the knowledge base retrieves
 * every document, as before) or `per_document`: each source document then carries an allow-list of access keys, and a
 * run retrieves only the documents whose list shares a key with the run's asker. A document with no list is retrieved
 * by nobody in `per_document` mode.
 *
 * Access keys:
 *   - `everyone`            anyone, including anonymous callers (a public chat, a webhook, a schedule)
 *   - `user:<userId>`       one person or service account
 *   - `group:<name>`        a group (SCIM group, single sign-on group, or one an admin assigned)
 *   - `client:<clientId>`   an MCP gateway client
 *
 * The lists live in their own table (`knowledge_base_source_access`), never in chunk metadata, which callers control.
 * The asker is resolved by the API when a run starts (who started it, or an admin's "retrieve as" on the trigger),
 * never by the engine or from a request body.
 */

export const DOCUMENT_ACCESS_MODES = ["everyone", "per_document"] as const;
export type DocumentAccessMode = (typeof DOCUMENT_ACCESS_MODES)[number];
export const documentAccessModeSchema = z.enum(DOCUMENT_ACCESS_MODES);

export const ACCESS_KEY_EVERYONE = "everyone";
export const ACCESS_KEY_KINDS = ["everyone", "user", "group", "client"] as const;
export type AccessKeyKind = (typeof ACCESS_KEY_KINDS)[number];

/** The longest access key accepted (the prefix included). */
export const ACCESS_KEY_MAX_LENGTH = 200;
/** The most keys one document's list may hold. */
export const ACCESS_LIST_MAX_KEYS = 200;

/** Who an access-key origin row came from: set by a person (`manual`), or synced from the source system (`source`). */
export const ACCESS_ORIGINS = ["manual", "source"] as const;
export type AccessOrigin = (typeof ACCESS_ORIGINS)[number];

const ACCESS_KEY_PREFIX = /^(user|group|client):/;
// Control characters are never part of a key.
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/;

/** Whether `value` is a well-formed access key: a known prefix and a value of printable characters, not padded. */
export function isAccessKey(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (value === ACCESS_KEY_EVERYONE) return true;
  if (value.length > ACCESS_KEY_MAX_LENGTH || !ACCESS_KEY_PREFIX.test(value)) return false;
  const rest = value.slice(value.indexOf(":") + 1);
  return rest.length > 0 && rest.trim() === rest && !CONTROL_CHARACTER.test(rest);
}

export const accessKeySchema = z.string().max(ACCESS_KEY_MAX_LENGTH).refine(isAccessKey, {
  message: "An access key is 'everyone', 'user:<id>', 'group:<name>' or 'client:<id>'"
});

/** The kind of an access key, or null when it is not one. */
export function accessKeyKind(key: string): AccessKeyKind | null {
  if (key === ACCESS_KEY_EVERYONE) return "everyone";
  if (!isAccessKey(key)) return null;
  return key.slice(0, key.indexOf(":")) as AccessKeyKind;
}

export const accessListSchema = z.array(accessKeySchema).min(1).max(ACCESS_LIST_MAX_KEYS);

/**
 * A list as stored: trimmed, de-duplicated and sorted. Throws a readable error for a key that is not well-formed, an
 * empty list, or more than ACCESS_LIST_MAX_KEYS keys.
 */
export function normalizeAccessList(raw: unknown): string[] {
  if (!Array.isArray(raw)) throw new Error("access must be a list of access keys");
  const keys = new Set<string>();
  for (const entry of raw) {
    const key = typeof entry === "string" ? entry.trim() : entry;
    if (!isAccessKey(key)) {
      throw new Error(`'${String(entry).slice(0, 60)}' is not an access key: use 'everyone', 'user:<id>', 'group:<name>' or 'client:<id>'`);
    }
    keys.add(key);
  }
  if (keys.size === 0) throw new Error("access needs at least one access key");
  if (keys.size > ACCESS_LIST_MAX_KEYS) throw new Error(`access holds at most ${ACCESS_LIST_MAX_KEYS} keys`);
  return [...keys].sort();
}

/** Whether two normalized lists are the same. */
export function sameAccessList(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const sortedA = [...a].sort();
  const sortedB = [...b].sort();
  return sortedA.every((key, index) => key === sortedB[index]);
}

/**
 * Who a run retrieves documents for. Resolved once per run by the API (groups included), recorded on the run, and
 * inherited unchanged by its sub-workflows, Workflow Tools and agent workers.
 *
 *   - `user`             a signed-in person (an editor run, an API key, a signed-in chat or form)
 *   - `service_account`  a service account's API key, or an admin's "retrieve as" naming one
 *   - `gateway_client`   an MCP gateway client
 *   - `group`            an admin's "retrieve as" naming a group (unattended triggers)
 *   - `anonymous`        nobody: `everyone` documents only
 */
export const RETRIEVAL_ASKER_KINDS = ["user", "service_account", "gateway_client", "group", "anonymous"] as const;
export type RetrievalAskerKind = (typeof RETRIEVAL_ASKER_KINDS)[number];

/** Where an asker's groups came from. */
export const RETRIEVAL_GROUP_SOURCES = ["scim", "sso", "ldap", "admin"] as const;
export type RetrievalGroupSource = (typeof RETRIEVAL_GROUP_SOURCES)[number];

export const retrievalAskerSchema = z.object({
  kind: z.enum(RETRIEVAL_ASKER_KINDS),
  userId: z.string().max(200).optional(),
  clientId: z.string().max(200).optional(),
  /** The access keys the asker holds; `everyone` is always among them. */
  keys: z.array(accessKeySchema).max(2_000),
  groupsFrom: z.array(z.enum(RETRIEVAL_GROUP_SOURCES)).max(RETRIEVAL_GROUP_SOURCES.length).default([]),
  resolvedAt: z.string().max(64),
  /** The keys are an intersection: a retry, replay or eval someone else started (they read no more than either). */
  narrowed: z.literal(true).optional(),
  /** Why the asker is narrower than the run's trigger suggests (a disabled person, a reset "retrieve as"). */
  note: z.string().max(300).optional()
});
export type RetrievalAsker = z.infer<typeof retrievalAskerSchema>;

/** The anonymous asker: `everyone` documents only. */
export function anonymousRetrievalAsker(resolvedAt: string = new Date().toISOString(), note?: string): RetrievalAsker {
  return { kind: "anonymous", keys: [ACCESS_KEY_EVERYONE], groupsFrom: [], resolvedAt, ...(note ? { note } : {}) };
}

/** A recorded asker, or null when the value is not one (an older record, a malformed value). */
export function parseRetrievalAsker(value: unknown): RetrievalAsker | null {
  const parsed = retrievalAskerSchema.safeParse(value);
  if (!parsed.success) return null;
  const keys = parsed.data.keys.includes(ACCESS_KEY_EVERYONE) ? parsed.data.keys : [ACCESS_KEY_EVERYONE, ...parsed.data.keys];
  return { ...parsed.data, keys };
}

/**
 * The asker a run started by one person from another's run uses (a retry, replay, eval or gate case): the keys both
 * hold, so nobody reads more than they could themselves. The narrower side's kind and ids are kept; when neither
 * holds the other's keys the result is `narrowed` with the recorded asker's kind.
 */
export function intersectAskers(recorded: RetrievalAsker, starter: RetrievalAsker, resolvedAt: string = new Date().toISOString()): RetrievalAsker {
  const starterKeys = new Set(starter.keys);
  const keys = recorded.keys.filter((key) => starterKeys.has(key));
  if (!keys.includes(ACCESS_KEY_EVERYONE)) keys.unshift(ACCESS_KEY_EVERYONE);
  const recordedKeys = new Set(recorded.keys);
  if (keys.length === recorded.keys.length && recorded.keys.every((key) => starterKeys.has(key))) {
    return recorded.narrowed ? recorded : { ...recorded };
  }
  if (keys.length === starter.keys.length && starter.keys.every((key) => recordedKeys.has(key))) {
    return { ...starter, narrowed: true };
  }
  const groupsFrom = recorded.groupsFrom.filter((source) => starter.groupsFrom.includes(source));
  return {
    kind: recorded.kind,
    ...(recorded.userId ? { userId: recorded.userId } : {}),
    ...(recorded.clientId ? { clientId: recorded.clientId } : {}),
    keys: [...new Set(keys)].sort(),
    groupsFrom,
    resolvedAt,
    narrowed: true
  };
}

/** The data class a node's output carries when it holds content from a document with restricted access. */
export const RESTRICTED_DOCUMENT_CLASS = "restricted_document";

/**
 * The trigger config key an admin sets to name who unattended runs of that trigger retrieve as: a group
 * (`group:<name>`) or a service account (`user:<id>`). A builder can neither set nor change it, and it applies only
 * while the workflow is the one an admin saved it on (see RetrieveAsBinding).
 */
export const TRIGGER_RETRIEVE_AS_CONFIG_KEY = "retrieveAs";
/** Where an admin's save records what a `retrieveAs` was made for: the trigger node and the workflow graph. */
export const TRIGGER_RETRIEVE_AS_BINDING_KEY = "retrieveAsFor";

/**
 * What an admin's "retrieve as" is bound to: the trigger node (its id, type, auth mode, secret and path) and a
 * SHA-256 digest of the whole workflow graph as the admin saved it. Any later change to a node or an edge (layout
 * aside) changes the digest, and the setting stops applying until an admin saves it again: a grant of read access
 * is made for one workflow, not for whatever it becomes.
 */
export interface RetrieveAsBinding extends TriggerTrustBinding {
  nodeId: string;
  graph: string;
}

/** A `retrieveAs` value: a group or a user (a service account, checked when the run starts). */
export function isRetrieveAsKey(value: unknown): value is string {
  if (!isAccessKey(value)) return false;
  const kind = accessKeyKind(value);
  return kind === "group" || kind === "user";
}

function configRecord(config: unknown): Record<string, unknown> {
  return config && typeof config === "object" && !Array.isArray(config) ? (config as Record<string, unknown>) : {};
}

/** The admin's "retrieve as" in a trigger node's config; anything else (absent, malformed) is none. */
export function retrieveAsOf(config: unknown): string | undefined {
  const value = configRecord(config)[TRIGGER_RETRIEVE_AS_CONFIG_KEY];
  return isRetrieveAsKey(value) ? value : undefined;
}

/** A stored retrieve-as binding; undefined when absent or malformed (an older trigger-only binding included). */
export function parseRetrieveAsBinding(raw: unknown): RetrieveAsBinding | undefined {
  const trigger = parseTriggerBinding(raw);
  if (!trigger) return undefined;
  const value = raw as Record<string, unknown>;
  if (typeof value.nodeId !== "string" || !value.nodeId || typeof value.graph !== "string" || !/^[0-9a-f]{64}$/.test(value.graph)) return undefined;
  return { ...trigger, nodeId: value.nodeId, graph: value.graph };
}

/** The binding stored next to a "retrieve as"; undefined when absent or malformed. */
export function storedRetrieveAsBinding(config: unknown): RetrieveAsBinding | undefined {
  return parseRetrieveAsBinding(configRecord(config)[TRIGGER_RETRIEVE_AS_BINDING_KEY]);
}

/** Config keys that are admins' own settings and their bindings: not part of the graph a binding covers. */
const ADMIN_SETTING_KEYS = new Set(["inputTrust", "inputTrustFor", TRIGGER_RETRIEVE_AS_CONFIG_KEY, TRIGGER_RETRIEVE_AS_BINDING_KEY, "readerOutputTrust", "readerOutputTrustFor"]);
/** Node and edge fields that are layout or display only. */
const LAYOUT_NODE_KEYS = new Set(["position", "positionAbsolute", "width", "height", "selected", "dragging", "name", "notes", "label", "color"]);
const LAYOUT_EDGE_KEYS = new Set(["id", "selected", "style", "animated", "markerEnd", "markerStart", "label"]);

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) out[key] = canonical(entry);
    }
    return out;
  }
  return value;
}

/** The digest of a workflow graph a retrieve-as binding covers: every node and edge, layout and admin settings aside. */
export function retrieveAsGraphDigest(workflow: { nodes: ReadonlyArray<unknown>; edges?: ReadonlyArray<unknown> }): string {
  const nodes = workflow.nodes
    .map((raw) => {
      const node = configRecord(raw);
      const out: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(node)) {
        if (LAYOUT_NODE_KEYS.has(key)) continue;
        if (key === "config") {
          const config: Record<string, unknown> = {};
          for (const [configKey, configValue] of Object.entries(configRecord(value))) if (!ADMIN_SETTING_KEYS.has(configKey)) config[configKey] = configValue;
          out.config = config;
        } else out[key] = value;
      }
      return out;
    })
    .sort((a, b) => String(a.id).localeCompare(String(b.id)));
  const edges = (workflow.edges ?? [])
    .map((raw) => {
      const out: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(configRecord(raw))) if (!LAYOUT_EDGE_KEYS.has(key) && value !== null) out[key] = value;
      return out;
    })
    .map((edge) => JSON.stringify(canonical(edge)))
    .sort();
  return sha256Hex(JSON.stringify([canonical(nodes), edges]));
}

/** The binding a retrieve-as on `node` would have if an admin saved `workflow` now. */
export function retrieveAsBindingOf(node: { id: string; type: string; config?: unknown }, workflow: { nodes: ReadonlyArray<unknown>; edges?: ReadonlyArray<unknown> }): RetrieveAsBinding {
  return { ...triggerTrustBindingOf(node), nodeId: node.id, graph: retrieveAsGraphDigest(workflow) };
}

export function sameRetrieveAsBinding(a: RetrieveAsBinding, b: RetrieveAsBinding): boolean {
  return sameBinding(a, b) && a.nodeId === b.nodeId && a.graph === b.graph;
}

/**
 * The state of a trigger's "retrieve as": `none`, `active` (it was saved by an admin on this node of this workflow
 * graph) or `reset` (the node or any part of the graph changed since, or it was never bound). A reset one is ignored:
 * the trigger's runs retrieve as nobody (`everyone` documents only) until an admin saves it again.
 */
export function retrieveAsState(
  node: { id: string; type: string; config?: unknown },
  workflow: { nodes: ReadonlyArray<unknown>; edges?: ReadonlyArray<unknown> }
): "none" | "active" | "reset" {
  if (!retrieveAsOf(node.config)) return "none";
  const stored = storedRetrieveAsBinding(node.config);
  return stored && sameRetrieveAsBinding(stored, retrieveAsBindingOf(node, workflow)) ? "active" : "reset";
}

/** The "retrieve as" that applies to runs a trigger node starts: only an active one. */
export function effectiveRetrieveAs(
  node: { id: string; type: string; config?: unknown },
  workflow: { nodes: ReadonlyArray<unknown>; edges?: ReadonlyArray<unknown> }
): string | undefined {
  return retrieveAsState(node, workflow) === "active" ? retrieveAsOf(node.config) : undefined;
}
