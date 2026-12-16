import {
  READER_OUTPUT_TRUST_BINDING_KEY,
  READER_OUTPUT_TRUST_CONFIG_KEY,
  readerOutputTrustBindingOf,
  readerOutputTrustOf,
  storedReaderOutputTrustBinding,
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
 */

/**
 * A trigger's input trust and its binding: the keys the copy helpers below drop or restore. A reader's output trust
 * is not among them: every write handles it in `keepStoredReaderOutputTrust` (through the save checks, which audit
 * what they drop).
 */
const INPUT_TRUST_KEYS = [TRIGGER_TRUST_CONFIG_KEY, TRIGGER_TRUST_BINDING_KEY] as const;

type NodesOf = { nodes?: ReadonlyArray<{ id: string; type?: string; config?: unknown }> | null };

/** The trust part of a node's config (the setting and its binding), as one comparable value. */
function trustPart(config: unknown): string {
  const record = config && typeof config === "object" && !Array.isArray(config) ? (config as Record<string, unknown>) : {};
  // A value the schema would refuse still counts as a change attempt here.
  const trust: unknown = triggerTrustOf(config) ?? record[TRIGGER_TRUST_CONFIG_KEY];
  const binding: unknown = storedTriggerTrustBinding(config) ?? record[TRIGGER_TRUST_BINDING_KEY];
  const readerTrust: unknown = readerOutputTrustOf(config) ?? record[READER_OUTPUT_TRUST_CONFIG_KEY];
  const readerBinding: unknown = storedReaderOutputTrustBinding(config) ?? record[READER_OUTPUT_TRUST_BINDING_KEY];
  return JSON.stringify([trust ?? null, binding ?? null, readerTrust ?? null, readerBinding ?? null]);
}

/**
 * The nodes whose trust setting or its binding differs between `previous` and `next` (none stored: any setting
 * differs), and the nodes of `previous` with a setting that `next` no longer has.
 */
export function triggerTrustChanges(previous: NodesOf | null | undefined, next: NodesOf): string[] {
  const before = new Map<string, string>();
  for (const node of previous?.nodes ?? []) before.set(node.id, trustPart(node.config));
  const unset = trustPart(undefined);
  const changed: string[] = [];
  const nextIds = new Set<string>();
  for (const node of next.nodes ?? []) {
    nextIds.add(node.id);
    if (trustPart(node.config) !== (before.get(node.id) ?? unset)) changed.push(node.id);
  }
  // A node with a setting that the next version no longer has: deleting it (and adding the trigger again under
  // another id) would drop the admin's setting.
  for (const [nodeId, part] of before) if (!nextIds.has(nodeId) && part !== unset) changed.push(nodeId);
  return changed;
}

/** The refusal for a non-admin save that changes a trigger's trust; null when nothing changed or the user is an admin. */
export function triggerTrustDenial(role: string, previous: NodesOf | null | undefined, next: NodesOf): { ok: false; status: 403; error: string } | null {
  if (role === "admin") return null;
  const changed = triggerTrustChanges(previous, next);
  if (changed.length === 0) return null;
  return {
    ok: false,
    status: 403,
    error: `Only an admin can set or change a trigger's input trust or a reader's output trust (node ${changed.map((id) => `'${id}'`).join(", ")}). Leave it as it is, or ask an admin.`
  };
}

/**
 * An admin's save: each trust setting the save sets, changes or re-confirms (its binding was removed or edited) is
 * bound to the trigger as saved; an unchanged setting keeps its binding; a binding without a setting is dropped.
 */
export function bindTriggerTrust(previous: NodesOf | null | undefined, nodes: Workflow["nodes"]): Workflow["nodes"] {
  return bindInputTrust(previous, nodes);
}

function bindInputTrust(previous: NodesOf | null | undefined, nodes: Workflow["nodes"]): Workflow["nodes"] {
  const before = new Map<string, { trust: TriggerTrust | undefined; binding: string }>();
  for (const node of previous?.nodes ?? []) {
    before.set(node.id, { trust: triggerTrustOf(node.config), binding: JSON.stringify(storedTriggerTrustBinding(node.config) ?? null) });
  }
  return nodes.map((node): WorkflowNode => {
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
  });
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
 * A copy (an import, a template, a duplicate, a restored version, a git pull): each trigger keeps the input trust
 * stored for it (same id), and any the content carries is dropped, whoever copies it. Only an admin's save in the
 * editor sets one. `stripped` lists the nodes whose content carried a setting or binding that was not kept.
 */
export function keepStoredInputTrust<T extends Pick<Workflow, "nodes">>(previous: NodesOf | null | undefined, workflow: T): { workflow: T; stripped: string[] } {
  const partOf = (config: unknown) => {
    const record = recordOf(config);
    const part: Record<string, unknown> = {};
    for (const key of INPUT_TRUST_KEYS) if (record[key] !== undefined) part[key] = record[key];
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
    for (const key of INPUT_TRUST_KEYS) delete config[key];
    return { ...node, config: { ...config, ...kept } };
  });
  return { workflow: changed ? { ...workflow, nodes } : workflow, stripped };
}

/**
 * A non-admin import over a workflow: its triggers' input trust is the stored workflow's, whatever the file says (an
 * export carries the source's settings, and only an admin sets them).
 */
export function withStoredTriggerTrust<T extends Pick<Workflow, "nodes">>(previous: NodesOf | null | undefined, workflow: T): T {
  const stored = new Map<string, Record<string, unknown>>();
  for (const node of previous?.nodes ?? []) {
    const config = node.config && typeof node.config === "object" && !Array.isArray(node.config) ? (node.config as Record<string, unknown>) : {};
    const part: Record<string, unknown> = {};
    for (const key of INPUT_TRUST_KEYS) if (config[key] !== undefined) part[key] = config[key];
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
 * A copy without any trigger input trust: a builder's duplicate or template starts with the default trust of its
 * triggers. (Its readers' output trust is dropped by the save checks, see `keepStoredReaderOutputTrust`.)
 */
export function withoutTriggerTrust<T extends Pick<Workflow, "nodes">>(workflow: T): T {
  const carries = (config: Record<string, unknown> | undefined) => INPUT_TRUST_KEYS.some((key) => Object.prototype.hasOwnProperty.call(config ?? {}, key));
  if (!workflow.nodes.some((node) => carries(node.config))) return workflow;
  return {
    ...workflow,
    nodes: workflow.nodes.map((node) => {
      if (!carries(node.config)) return node;
      const config: Record<string, unknown> = { ...node.config };
      for (const key of INPUT_TRUST_KEYS) delete config[key];
      return { ...node, config };
    })
  };
}
