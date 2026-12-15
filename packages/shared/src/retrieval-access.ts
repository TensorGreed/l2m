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
  note: z.string().max(300).optional(),
  /**
   * The asker comes from an admin's "retrieve as" on the run's trigger: it holds for that workflow only. Sub-workflows,
   * Workflow Tools and the error workflow retrieve as they would on their own (nobody).
   */
  delegated: z.literal(true).optional()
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
    return { ...starter, narrowed: true, ...(recorded.delegated ? { delegated: true as const } : {}) };
  }
  const groupsFrom = recorded.groupsFrom.filter((source) => starter.groupsFrom.includes(source));
  return {
    kind: recorded.kind,
    ...(recorded.userId ? { userId: recorded.userId } : {}),
    ...(recorded.clientId ? { clientId: recorded.clientId } : {}),
    keys: [...new Set(keys)].sort(),
    groupsFrom,
    resolvedAt,
    narrowed: true,
    ...(recorded.delegated ? { delegated: true as const } : {})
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
 * What a workflow's behaviour depends on besides its nodes and edges, for a retrieve-as binding: every variable of its
 * project, by value (expressions can read any of them; the API reads them when it binds and when a run starts).
 * Nothing else an expression reads at run time is editable by a non-admin: `$env` is a fixed deployment list.
 */
export interface RetrieveAsContext {
  projectVariables?: Readonly<Record<string, unknown>>;
  /**
   * Who each connected account the workflow names (by secret id, see retrieveAsSecretIds) is signed in as, and since
   * when: a builder may reconnect one to another account under the same secret id. Secrets without an account are
   * left out (their value cannot be replaced, only the secret deleted).
   */
  connectedAccounts?: Readonly<Record<string, unknown>>;
}

/** Every secret id a workflow's nodes and settings name (`secretId` at any depth). */
export function retrieveAsSecretIds(workflow: { nodes: ReadonlyArray<unknown>; settings?: unknown }): string[] {
  const ids = new Set<string>();
  const walk = (value: unknown, depth: number): void => {
    if (depth > 40 || !value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (const entry of value) walk(entry, depth + 1);
      return;
    }
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (key === "secretId" && typeof entry === "string" && entry) ids.add(entry);
      else walk(entry, depth + 1);
    }
  };
  walk(workflow.nodes, 0);
  walk(workflow.settings, 0);
  return [...ids].sort();
}

/** The parts of a workflow a binding covers, each hashed, so an admin can see what changed since the binding. */
export interface RetrieveAsParts {
  /** Per node id: a short hash of the node (layout aside). */
  nodes: Record<string, string>;
  edges: string;
  /** The workflow's name, settings, variables, pinned data and project. */
  settings: string;
  /** The values of every variable of its project. */
  projectVariables: string;
  /** The connected accounts it names (absent when it names none). */
  accounts?: string;
}

/**
 * What an admin's "retrieve as" is bound to: the trigger node (its id, type, auth mode, secret and path) and a
 * SHA-256 digest of the whole workflow: every node and edge (layout aside), its settings, variables and pinned data,
 * and the values of every variable of its project. Any later change to any of them changes the digest,
 * and the setting stops applying until an instance admin approves it again: a grant of read access is made for one
 * workflow, not for whatever it becomes. `parts` lets the approval show what changed.
 */
export interface RetrieveAsBinding extends TriggerTrustBinding {
  nodeId: string;
  graph: string;
  parts?: RetrieveAsParts;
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

const SHORT_HASH = /^[0-9a-f]{16}$/;

function parseParts(raw: unknown): RetrieveAsParts | undefined {
  const value = configRecord(raw);
  const nodes = configRecord(value.nodes);
  if (![value.edges, value.settings, value.projectVariables].every((entry) => typeof entry === "string" && SHORT_HASH.test(entry))) return undefined;
  if (!Object.values(nodes).every((entry) => typeof entry === "string" && SHORT_HASH.test(entry))) return undefined;
  const accounts = typeof value.accounts === "string" && SHORT_HASH.test(value.accounts) ? value.accounts : undefined;
  return {
    nodes: nodes as Record<string, string>,
    edges: value.edges as string,
    settings: value.settings as string,
    projectVariables: value.projectVariables as string,
    ...(accounts ? { accounts } : {})
  };
}

/** A stored retrieve-as binding; undefined when absent or malformed (an older trigger-only binding included). */
export function parseRetrieveAsBinding(raw: unknown): RetrieveAsBinding | undefined {
  const trigger = parseTriggerBinding(raw);
  if (!trigger) return undefined;
  const value = raw as Record<string, unknown>;
  if (typeof value.nodeId !== "string" || !value.nodeId || typeof value.graph !== "string" || !/^[0-9a-f]{64}$/.test(value.graph)) return undefined;
  const parts = parseParts(value.parts);
  return { ...trigger, nodeId: value.nodeId, graph: value.graph, ...(parts ? { parts } : {}) };
}

/** The binding stored next to a "retrieve as"; undefined when absent or malformed. */
export function storedRetrieveAsBinding(config: unknown): RetrieveAsBinding | undefined {
  return parseRetrieveAsBinding(configRecord(config)[TRIGGER_RETRIEVE_AS_BINDING_KEY]);
}

/** Config keys that are admins' own settings and their bindings: not part of the graph a binding covers. */
const ADMIN_SETTING_KEYS = new Set(["inputTrust", "inputTrustFor", TRIGGER_RETRIEVE_AS_CONFIG_KEY, TRIGGER_RETRIEVE_AS_BINDING_KEY, "readerOutputTrust", "readerOutputTrustFor"]);
/**
 * Node and edge fields that are layout only. A node's `name` is not: it becomes an agent worker's tool name and
 * description, which steers the model.
 */
const LAYOUT_NODE_KEYS = new Set(["position", "positionAbsolute", "width", "height", "selected", "dragging", "notes", "label", "color"]);
const LAYOUT_EDGE_KEYS = new Set(["id", "selected", "style", "animated", "markerEnd", "markerStart", "label"]);
/** Workflow settings that only switch runs on or off, or serve the editor: not part of a binding. */
const ON_OFF_SETTING_KEYS = new Set(["active", "testWebhookPayload"]);
/** Workflow fields, besides nodes and edges, that change what a run does. */
const BEHAVIOUR_KEYS = ["name", "settings", "variables", "pinnedData", "pinnedDataSensitive", "projectId"] as const;

/** The workflow a binding is computed over. */
export interface RetrieveAsWorkflow {
  nodes: ReadonlyArray<unknown>;
  /** Expressions read it (`$workflow.name`). */
  name?: unknown;
  edges?: ReadonlyArray<unknown>;
  settings?: unknown;
  variables?: unknown;
  pinnedData?: unknown;
  pinnedDataSensitive?: unknown;
  projectId?: unknown;
}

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

function hashOf(value: unknown): string {
  return sha256Hex(JSON.stringify(canonical(value)));
}

/** Each covered part of a workflow, canonical (not hashed). */
function coveredParts(workflow: RetrieveAsWorkflow, context: RetrieveAsContext) {
  const nodes = new Map<string, unknown>();
  for (const raw of workflow.nodes) {
    const node = configRecord(raw);
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node)) {
      if (LAYOUT_NODE_KEYS.has(key)) continue;
      if (key === "config") {
        const config: Record<string, unknown> = {};
        for (const [configKey, configValue] of Object.entries(configRecord(value))) {
          if (ADMIN_SETTING_KEYS.has(configKey) || (configKey === "active" && node.type === "schedule_trigger")) continue;
          config[configKey] = configValue;
        }
        out.config = config;
      } else out[key] = value;
    }
    nodes.set(String(node.id), canonical(out));
  }
  const edges = (workflow.edges ?? [])
    .map((raw) => {
      const out: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(configRecord(raw))) if (!LAYOUT_EDGE_KEYS.has(key) && value !== null) out[key] = value;
      return JSON.stringify(canonical(out));
    })
    .sort();
  const behaviour: Record<string, unknown> = {};
  for (const key of BEHAVIOUR_KEYS) behaviour[key] = workflow[key] ?? null;
  // Switches that only start or stop the workflow's runs, and the editor's test payload (used only by a signed-in
  // person's test run), change nothing a run does: turning a workflow on or off keeps its approval.
  const settings = configRecord(workflow.settings);
  if (workflow.settings !== undefined && workflow.settings !== null) {
    const kept: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(settings)) if (!ON_OFF_SETTING_KEYS.has(key)) kept[key] = value;
    behaviour.settings = Object.keys(kept).length > 0 ? kept : null;
  }
  // No project is the default project.
  behaviour.projectId = workflow.projectId ?? "default";
  // Every project variable, named or not: an expression can read them all (`vars`, `$vars`, `$json.vars`, computed
  // names), and a builder can change any of them.
  const accounts = context.connectedAccounts && Object.keys(context.connectedAccounts).length > 0 ? canonical(context.connectedAccounts) : null;
  return { nodes, edges, settings: canonical(behaviour), projectVariables: canonical(context.projectVariables ?? {}), accounts };
}

/** The hashed parts of a workflow, for showing what changed since a binding. */
export function retrieveAsParts(workflow: RetrieveAsWorkflow, context: RetrieveAsContext = {}): RetrieveAsParts {
  const covered = coveredParts(workflow, context);
  const nodes: Record<string, string> = {};
  for (const [id, node] of [...covered.nodes.entries()].sort(([a], [b]) => a.localeCompare(b))) nodes[id] = hashOf(node).slice(0, 16);
  return {
    nodes,
    edges: hashOf(covered.edges).slice(0, 16),
    settings: hashOf(covered.settings).slice(0, 16),
    projectVariables: hashOf(covered.projectVariables).slice(0, 16),
    ...(covered.accounts !== null ? { accounts: hashOf(covered.accounts).slice(0, 16) } : {})
  };
}

/** The digest a retrieve-as binding covers (full SHA-256 over every covered part). */
export function retrieveAsGraphDigest(workflow: RetrieveAsWorkflow, context: RetrieveAsContext = {}): string {
  const covered = coveredParts(workflow, context);
  const nodes = [...covered.nodes.entries()].sort(([a], [b]) => a.localeCompare(b));
  // Connected accounts join only when the workflow names one, so the digest of a workflow without any is unchanged.
  return sha256Hex(JSON.stringify([nodes, covered.edges, covered.settings, covered.projectVariables, ...(covered.accounts !== null ? [covered.accounts] : [])]));
}

/** The binding a retrieve-as on `node` would have if an admin approved `workflow` now. */
export function retrieveAsBindingOf(node: { id: string; type: string; config?: unknown }, workflow: RetrieveAsWorkflow, context: RetrieveAsContext = {}): RetrieveAsBinding {
  return { ...triggerTrustBindingOf(node), nodeId: node.id, graph: retrieveAsGraphDigest(workflow, context), parts: retrieveAsParts(workflow, context) };
}

export function sameRetrieveAsBinding(a: RetrieveAsBinding, b: RetrieveAsBinding): boolean {
  return sameBinding(a, b) && a.nodeId === b.nodeId && a.graph === b.graph;
}

/**
 * The state of a trigger's "retrieve as": `none`; `active` (approved by an instance admin on this node of this
 * workflow as it is now, with the project's variables as they are now); `reset` (something it covers changed since,
 * or it was never approved). Only an active one applies: otherwise the trigger's runs retrieve as nobody (`everyone`
 * documents only).
 */
export function retrieveAsState(
  node: { id: string; type: string; config?: unknown },
  workflow: RetrieveAsWorkflow,
  context: RetrieveAsContext = {}
): "none" | "active" | "reset" {
  if (!retrieveAsOf(node.config)) return "none";
  const stored = storedRetrieveAsBinding(node.config);
  return stored && sameRetrieveAsBinding(stored, retrieveAsBindingOf(node, workflow, context)) ? "active" : "reset";
}

/** The "retrieve as" that applies to runs a trigger node starts: only an active one. */
export function effectiveRetrieveAs(node: { id: string; type: string; config?: unknown }, workflow: RetrieveAsWorkflow, context: RetrieveAsContext = {}): string | undefined {
  return retrieveAsState(node, workflow, context) === "active" ? retrieveAsOf(node.config) : undefined;
}

/** What changed in a workflow since a retrieve-as on `node` was approved (unknown parts count as changed). */
export interface RetrieveAsChanges {
  /** The trigger's own fields (type, auth mode, secret, path) or its id. */
  trigger: boolean;
  addedNodes: string[];
  removedNodes: string[];
  changedNodes: string[];
  edges: boolean;
  settings: boolean;
  projectVariables: boolean;
  /** A connected account it names was reconnected (possibly to another account), added or removed. */
  accounts: boolean;
  /** No approval was recorded with its parts (never approved, or approved before parts were kept). */
  unknown: boolean;
}

export function retrieveAsChanges(node: { id: string; type: string; config?: unknown }, workflow: RetrieveAsWorkflow, context: RetrieveAsContext = {}): RetrieveAsChanges {
  const stored = storedRetrieveAsBinding(node.config);
  const now = retrieveAsBindingOf(node, workflow, context);
  const before = stored?.parts;
  if (!stored || !before) {
    return { trigger: !stored || !sameBinding(stored, now) || stored.nodeId !== now.nodeId, addedNodes: [], removedNodes: [], changedNodes: [], edges: false, settings: false, projectVariables: false, accounts: false, unknown: true };
  }
  const after = now.parts!;
  return {
    trigger: !sameBinding(stored, now) || stored.nodeId !== now.nodeId,
    addedNodes: Object.keys(after.nodes).filter((id) => !(id in before.nodes)),
    removedNodes: Object.keys(before.nodes).filter((id) => !(id in after.nodes)),
    changedNodes: Object.keys(after.nodes).filter((id) => id in before.nodes && before.nodes[id] !== after.nodes[id]),
    edges: before.edges !== after.edges,
    settings: before.settings !== after.settings,
    projectVariables: before.projectVariables !== after.projectVariables,
    accounts: before.accounts !== after.accounts,
    unknown: false
  };
}
