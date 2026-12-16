import {
  READER_OUTPUT_TRUST_BINDING_KEY,
  READER_OUTPUT_TRUST_CONFIG_KEY,
  readerOutputTrustBindingOf,
  readerOutputTrustOf,
  storedReaderOutputTrustBinding,
  retrieveAsBindingOf,
  type RetrieveAsContext,
  type RetrieveAsWorkflow,
  retrieveAsOf,
  storedRetrieveAsBinding,
  TRIGGER_RETRIEVE_AS_BINDING_KEY,
  TRIGGER_RETRIEVE_AS_CONFIG_KEY,
  storedTriggerTrustBinding,
  TRIGGER_TRUST_BINDING_KEY,
  TRIGGER_TRUST_CONFIG_KEY,
  triggerTrustBindingOf,
  triggerTrustOf,
  type TriggerTrust,
  type Workflow,
  type WorkflowNode
} from "@ai-orchestrator/shared";

/**
 * 12.2 — a trigger's input trust (`inputTrust` in the trigger node's config) is an admin's call: it decides whether
 * the content a trigger brings in counts as the user's. A builder saving a workflow can neither set it nor change
 * or remove one an admin set; the save is refused instead (copies a builder makes drop it, see `withoutTriggerTrust`).
 *
 * The setting is bound to the trigger it was made for (`inputTrustFor`: node type, auth mode, secret, path), which
 * only an admin's save writes. A builder may still change the trigger; a `user` setting then no longer matches and
 * is ignored at run time until an admin sets it again, while an `untrusted_external` one still applies (a reset only
 * tightens). Removing a node that carries a setting is a change too: a builder cannot drop it with the node.
 *
 * A Quarantined Reader's output trust (`readerOutputTrust`, bound by `readerOutputTrustFor` to the node type and a
 * hash of its field list) is stricter: only the admin route for it sets or clears it (`withReaderOutputTrust`).
 * Every other write (a save, an import, a template, a duplicate, a restore, a git pull) keeps the stored allowance
 * of each node and drops any other (`keepStoredReaderOutputTrust`), so an allowance never arrives with copied
 * content. A builder can edit the fields (the allowance then no longer applies) but cannot drop a node carrying one.
 *
 * v85 — a trigger's "retrieve as" (`retrieveAs`: who unattended runs of that trigger retrieve knowledge base documents
 * for) is an instance admin's setting (a project-scoped admin key may not make it). Its binding (`retrieveAsFor`)
 * covers the trigger node and a digest of the whole workflow graph: any save that changes a node or an edge (layout
 * aside, settings, variables and every variable of its project included) leaves it reset, ignored at run time, until
 * an instance admin approves it again. A save never re-approves one (see bindRetrieveAs).
 */

type NodesOf = {
  nodes?: ReadonlyArray<{ id: string; type?: string; config?: unknown }> | null;
  edges?: ReadonlyArray<unknown> | null;
};

type TrustScope = "all" | "input_trust" | "retrieve_as";

/** The admin part of a node's config (settings and bindings), as one comparable value. */
function trustPart(config: unknown, scope: TrustScope = "all"): string {
  const record = config && typeof config === "object" && !Array.isArray(config) ? (config as Record<string, unknown>) : {};
  // A value the schema would refuse still counts as a change attempt here.
  const trust: unknown = triggerTrustOf(config) ?? record[TRIGGER_TRUST_CONFIG_KEY];
  const binding: unknown = storedTriggerTrustBinding(config) ?? record[TRIGGER_TRUST_BINDING_KEY];
  const retrieveAs: unknown = retrieveAsOf(config) ?? record[TRIGGER_RETRIEVE_AS_CONFIG_KEY];
  const retrieveAsBinding: unknown = storedRetrieveAsBinding(config) ?? record[TRIGGER_RETRIEVE_AS_BINDING_KEY];
  const readerTrust: unknown = readerOutputTrustOf(config) ?? record[READER_OUTPUT_TRUST_CONFIG_KEY];
  const readerBinding: unknown = storedReaderOutputTrustBinding(config) ?? record[READER_OUTPUT_TRUST_BINDING_KEY];
  // A reader's output trust is an admin's call like a trigger's input trust: the same scope and refusal.
  const inputPart = [trust ?? null, binding ?? null, readerTrust ?? null, readerBinding ?? null];
  const retrievePart = [retrieveAs ?? null, retrieveAsBinding ?? null];
  return JSON.stringify(scope === "input_trust" ? inputPart : scope === "retrieve_as" ? retrievePart : [...inputPart, ...retrievePart]);
}

/**
 * The admin-only keys of a trigger node's config (input trust, retrieve as, and their bindings): the keys the copy
 * helpers below drop or restore. A reader's output trust is not among them: every write handles it in
 * `keepStoredReaderOutputTrust` (through the save checks, which audit what they drop).
 */
const ADMIN_TRIGGER_KEYS = [TRIGGER_TRUST_CONFIG_KEY, TRIGGER_TRUST_BINDING_KEY, TRIGGER_RETRIEVE_AS_CONFIG_KEY, TRIGGER_RETRIEVE_AS_BINDING_KEY] as const;

/**
 * The nodes whose trust setting or its binding differs between `previous` and `next` (none stored: any setting
 * differs), and the nodes of `previous` with a setting that `next` no longer has.
 */
export function triggerTrustChanges(previous: NodesOf | null | undefined, next: NodesOf, scope: TrustScope = "all"): string[] {
  const before = new Map<string, string>();
  for (const node of previous?.nodes ?? []) before.set(node.id, trustPart(node.config, scope));
  const unset = trustPart(undefined, scope);
  const changed: string[] = [];
  const nextIds = new Set<string>();
  for (const node of next.nodes ?? []) {
    nextIds.add(node.id);
    if (trustPart(node.config, scope) !== (before.get(node.id) ?? unset)) changed.push(node.id);
  }
  // A node with a setting that the next version no longer has: deleting it (and adding the trigger again under
  // another id) would drop the admin's setting.
  for (const [nodeId, part] of before) if (!nextIds.has(nodeId) && part !== unset) changed.push(nodeId);
  return changed;
}

/**
 * The refusal for a save that changes a trigger's admin settings it may not change; null when it may. Input trust:
 * admins. Retrieve-as: instance admins (`instanceAdmin`, default: any admin), not a project-scoped admin key.
 */
export function triggerTrustDenial(
  role: string,
  previous: NodesOf | null | undefined,
  next: NodesOf,
  options: { instanceAdmin?: boolean } = {}
): { ok: false; status: 403; error: string } | null {
  const instanceAdmin = options.instanceAdmin ?? role === "admin";
  const trustChanged = role === "admin" ? [] : triggerTrustChanges(previous, next, "input_trust");
  if (trustChanged.length > 0) {
    return {
      ok: false,
      status: 403,
      error: `Only an admin can set or change a trigger's input trust or a reader's output trust (node ${trustChanged.map((id) => `'${id}'`).join(", ")}). Leave it as it is, or ask an admin.`
    };
  }
  const retrieveChanged = instanceAdmin ? [] : triggerTrustChanges(previous, next, "retrieve_as");
  if (retrieveChanged.length > 0) {
    return {
      ok: false,
      status: 403,
      error: `Only an instance admin can set or change a trigger's retrieve-as (node ${retrieveChanged.map((id) => `'${id}'`).join(", ")}). Leave it as it is, or ask an admin.`
    };
  }
  return null;
}

/**
 * An admin's save: each trust setting the save sets, changes or re-confirms (its binding was removed or edited) is
 * bound to the trigger as saved; an unchanged setting keeps its binding; a binding without a setting is dropped.
 */
export function bindTriggerTrust(
  previous: NodesOf | null | undefined,
  workflow: Omit<RetrieveAsWorkflow, "nodes"> & { nodes: Workflow["nodes"] },
  options: { retrieveAs?: boolean; context?: RetrieveAsContext } = {}
): Workflow["nodes"] {
  const before = new Map<string, { trust: TriggerTrust | undefined; binding: string }>();
  for (const node of previous?.nodes ?? []) {
    before.set(node.id, { trust: triggerTrustOf(node.config), binding: JSON.stringify(storedTriggerTrustBinding(node.config) ?? null) });
  }
  const trusted = workflow.nodes.map((node): WorkflowNode => bindTrust(before, node));
  // v85 — retrieve-as: only an instance admin's save binds (options.retrieveAs); anyone else's leaves it as stored.
  if (options.retrieveAs === false) return trusted;
  const stored = new Map<string, { value: string | undefined; binding: unknown }>();
  for (const node of previous?.nodes ?? []) {
    const config = node.config && typeof node.config === "object" ? (node.config as Record<string, unknown>) : {};
    stored.set(node.id, { value: retrieveAsOf(config), binding: config[TRIGGER_RETRIEVE_AS_BINDING_KEY] });
  }
  const nextGraph = { ...workflow, nodes: trusted };
  return trusted.map((node): WorkflowNode => bindRetrieveAs(stored.get(node.id), node, nextGraph, options.context ?? {}));
}

function bindTrust(before: Map<string, { trust: TriggerTrust | undefined; binding: string }>, node: WorkflowNode): WorkflowNode {
  const config = node.config ?? {};
  const trust = triggerTrustOf(config);
  const hasBinding = Object.prototype.hasOwnProperty.call(config, TRIGGER_TRUST_BINDING_KEY);
  if (!trust) {
    if (!hasBinding) return node;
    const { [TRIGGER_TRUST_BINDING_KEY]: _dropped, ...rest } = config;
    return { ...node, config: rest };
  }
  const stored = before.get(node.id);
  const binding = storedTriggerTrustBinding(config);
  const unchanged = stored !== undefined && stored.trust === trust && binding !== undefined && JSON.stringify(binding) === stored.binding;
  if (unchanged) return node;
  return { ...node, config: { ...config, [TRIGGER_TRUST_BINDING_KEY]: triggerTrustBindingOf(node) } };
}

/**
 * v85 — a "retrieve as" in an instance admin's save. A save never approves one again by itself:
 *   - the value the workflow already had keeps the stored binding (active or reset), whatever the save carries;
 *     approving it again is its own action (POST /api/workflows/:id/retrieve-as/:nodeId/approve), which shows what
 *     changed;
 *   - a new or changed value the admin typed (the editor sends it without a binding) is bound to the workflow as saved;
 *     one that arrives with a binding (an imported file, a pasted node) is stored reset, for an admin to approve;
 *   - a binding without a setting is dropped.
 */
function bindRetrieveAs(
  stored: { value: string | undefined; binding: unknown } | undefined,
  node: WorkflowNode,
  graph: RetrieveAsWorkflow,
  context: RetrieveAsContext
): WorkflowNode {
  const config = node.config ?? {};
  const value = retrieveAsOf(config);
  const { [TRIGGER_RETRIEVE_AS_BINDING_KEY]: carried, ...rest } = config;
  const hasBinding = Object.prototype.hasOwnProperty.call(config, TRIGGER_RETRIEVE_AS_BINDING_KEY);
  if (!value) return hasBinding ? { ...node, config: rest } : node;
  if (stored && stored.value === value) {
    return stored.binding === undefined ? { ...node, config: rest } : { ...node, config: { ...rest, [TRIGGER_RETRIEVE_AS_BINDING_KEY]: stored.binding } };
  }
  if (carried !== undefined) return { ...node, config: rest };
  return { ...node, config: { ...rest, [TRIGGER_RETRIEVE_AS_BINDING_KEY]: retrieveAsBindingOf(node, graph, context) } };
}

const READER_TRUST_KEYS = [READER_OUTPUT_TRUST_CONFIG_KEY, READER_OUTPUT_TRUST_BINDING_KEY] as const;

function recordOf(config: unknown): Record<string, unknown> {
  return config && typeof config === "object" && !Array.isArray(config) ? (config as Record<string, unknown>) : {};
}

function readerTrustPart(config: unknown): Record<string, unknown> {
  const record = recordOf(config);
  const part: Record<string, unknown> = {};
  for (const key of READER_TRUST_KEYS) if (record[key] !== undefined) part[key] = record[key];
  return part;
}

/**
 * A write other than the admin route: each node keeps the reader output trust stored for it (same id), and any
 * other the content carries is dropped. `stripped` lists the nodes whose content carried an allowance or binding
 * that was not kept (for the audit log).
 */
export function keepStoredReaderOutputTrust<T extends Pick<Workflow, "nodes">>(
  previous: NodesOf | null | undefined,
  workflow: T
): { workflow: T; stripped: string[] } {
  const stored = new Map<string, Record<string, unknown>>();
  for (const node of previous?.nodes ?? []) {
    const part = readerTrustPart(node.config);
    if (Object.keys(part).length > 0) stored.set(node.id, part);
  }
  const stripped: string[] = [];
  let changed = false;
  const nodes = workflow.nodes.map((node): WorkflowNode => {
    const carried = readerTrustPart(node.config);
    const kept = stored.get(node.id) ?? {};
    if (JSON.stringify(carried) === JSON.stringify(kept)) return node;
    const carriesAny = Object.keys(carried).length > 0;
    // Content without the keys keeps the stored ones; content with other keys loses them (and is reported).
    if (carriesAny) stripped.push(node.id);
    changed = true;
    const config: Record<string, unknown> = { ...recordOf(node.config) };
    for (const key of READER_TRUST_KEYS) delete config[key];
    return { ...node, config: { ...config, ...kept } };
  });
  return { workflow: changed ? { ...workflow, nodes } : workflow, stripped };
}

/**
 * The admin route's change: the reader node's allowance set (bound to its field list as stored) or cleared. Only
 * this sets one.
 */
export function withReaderOutputTrust<T extends Pick<Workflow, "nodes">>(workflow: T, nodeId: string, allowed: boolean): T {
  return {
    ...workflow,
    nodes: workflow.nodes.map((node): WorkflowNode => {
      if (node.id !== nodeId) return node;
      const config: Record<string, unknown> = { ...recordOf(node.config) };
      for (const key of READER_TRUST_KEYS) delete config[key];
      if (!allowed) return { ...node, config };
      return { ...node, config: { ...config, [READER_OUTPUT_TRUST_CONFIG_KEY]: "user", [READER_OUTPUT_TRUST_BINDING_KEY]: readerOutputTrustBindingOf(node) } };
    })
  };
}

/**
 * A copy (an import, a template, a duplicate, a restored version, a git pull): each trigger keeps the input trust and
 * retrieve-as stored for it (same id, with their bindings), and any the content carries is dropped, whoever copies
 * it. Only an admin's save in the editor sets input trust; only an instance admin's save or the approve route sets
 * retrieve-as. `stripped` lists the nodes whose content carried a setting or binding that was not kept.
 */
export function keepStoredInputTrust<T extends Pick<Workflow, "nodes">>(previous: NodesOf | null | undefined, workflow: T): { workflow: T; stripped: string[] } {
  const partOf = (config: unknown) => {
    const record = recordOf(config);
    const part: Record<string, unknown> = {};
    for (const key of ADMIN_TRIGGER_KEYS) if (record[key] !== undefined) part[key] = record[key];
    return part;
  };
  const stored = new Map<string, Record<string, unknown>>();
  for (const node of previous?.nodes ?? []) stored.set(node.id, partOf(node.config));
  const stripped: string[] = [];
  let changed = false;
  const nodes = workflow.nodes.map((node): WorkflowNode => {
    const carried = partOf(node.config);
    const kept = stored.get(node.id) ?? {};
    if (JSON.stringify(carried) === JSON.stringify(kept)) return node;
    if (Object.keys(carried).length > 0) stripped.push(node.id);
    changed = true;
    const config: Record<string, unknown> = { ...recordOf(node.config) };
    for (const key of ADMIN_TRIGGER_KEYS) delete config[key];
    return { ...node, config: { ...config, ...kept } };
  });
  return { workflow: changed ? { ...workflow, nodes } : workflow, stripped };
}

/**
 * A non-admin import over a workflow: its trust settings are the stored workflow's, whatever the file says (an
 * export carries the source's settings, and only an admin sets them).
 */
export function withStoredTriggerTrust<T extends Pick<Workflow, "nodes">>(previous: NodesOf | null | undefined, workflow: T): T {
  const stored = new Map<string, Record<string, unknown>>();
  for (const node of previous?.nodes ?? []) {
    const config = node.config && typeof node.config === "object" && !Array.isArray(node.config) ? (node.config as Record<string, unknown>) : {};
    const part: Record<string, unknown> = {};
    for (const key of ADMIN_TRIGGER_KEYS) if (config[key] !== undefined) part[key] = config[key];
    stored.set(node.id, part);
  }
  const cleared = withoutTriggerTrust(workflow);
  return {
    ...cleared,
    nodes: cleared.nodes.map((node) => {
      const part = stored.get(node.id);
      return part && Object.keys(part).length > 0 ? { ...node, config: { ...node.config, ...part } } : node;
    })
  };
}

/**
 * A copy without any trust or retrieve-as setting: a builder's duplicate or template starts with the default trust of
 * its triggers, and retrieves as nobody.
 */
export function withoutTriggerTrust<T extends Pick<Workflow, "nodes">>(workflow: T): T {
  const carries = (config: Record<string, unknown> | undefined) => ADMIN_TRIGGER_KEYS.some((key) => Object.prototype.hasOwnProperty.call(config ?? {}, key));
  if (!workflow.nodes.some((node) => carries(node.config))) return workflow;
  return {
    ...workflow,
    nodes: workflow.nodes.map((node) => {
      if (!carries(node.config)) return node;
      const config = { ...node.config };
      for (const key of ADMIN_TRIGGER_KEYS) delete config[key];
      return { ...node, config };
    })
  };
}
