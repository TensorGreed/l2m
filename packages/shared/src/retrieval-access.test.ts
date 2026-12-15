import { describe, expect, it } from "vitest";
import {
  accessKeyKind,
  anonymousRetrievalAsker,
  effectiveRetrieveAs,
  intersectAskers,
  isAccessKey,
  isRetrieveAsKey,
  normalizeAccessList,
  parseRetrievalAsker,
  retrieveAsBindingOf,
  retrieveAsChanges,
  retrieveAsSecretIds,
  retrieveAsState,
  sameAccessList,
  type RetrievalAsker
} from "./retrieval-access";
import { sha256Hex } from "./sha256";
import { workflowNodeSchema } from "./schemas";

describe("access keys", () => {
  it("accepts the four kinds and refuses anything else", () => {
    for (const key of ["everyone", "user:u1", "group:Engineering Team", "client:mcpc_1", "group:domain:example.com"]) {
      expect(isAccessKey(key), key).toBe(true);
    }
    for (const key of ["", "Everyone", "user:", "user: u1", "group:x ", "role:admin", "group:a\nb", 42, null, `group:${"x".repeat(200)}`]) {
      expect(isAccessKey(key), String(key)).toBe(false);
    }
    expect(accessKeyKind("group:hr")).toBe("group");
    expect(accessKeyKind("everyone")).toBe("everyone");
    expect(accessKeyKind("nope")).toBeNull();
  });

  it("normalizes a list: trimmed, de-duplicated, sorted, never empty", () => {
    expect(normalizeAccessList([" group:hr", "user:u1", "group:hr", "everyone"])).toEqual(["everyone", "group:hr", "user:u1"]);
    expect(() => normalizeAccessList([])).toThrow(/at least one/);
    expect(() => normalizeAccessList(["admins"])).toThrow(/not an access key/);
    expect(() => normalizeAccessList("everyone")).toThrow(/list/);
    expect(sameAccessList(["b", "a"], ["a", "b"])).toBe(true);
    expect(sameAccessList(["a"], ["a", "b"])).toBe(false);
  });

  it("a retrieve-as names a group or a user only", () => {
    expect(isRetrieveAsKey("group:support")).toBe(true);
    expect(isRetrieveAsKey("user:svc_1")).toBe(true);
    expect(isRetrieveAsKey("everyone")).toBe(false);
    expect(isRetrieveAsKey("client:c1")).toBe(false);
  });
});

describe("askers", () => {
  const alice: RetrievalAsker = { kind: "user", userId: "alice", keys: ["everyone", "group:hr", "group:legal", "user:alice"], groupsFrom: ["scim"], resolvedAt: "t" };
  const bob: RetrievalAsker = { kind: "user", userId: "bob", keys: ["everyone", "group:hr", "user:bob"], groupsFrom: ["sso"], resolvedAt: "t" };

  it("the intersection keeps only the keys both hold, and everyone", () => {
    const both = intersectAskers(alice, bob, "now");
    expect(both).toEqual({ kind: "user", userId: "alice", keys: ["everyone", "group:hr"], groupsFrom: [], resolvedAt: "now", narrowed: true });
    // The same person repeating their own run keeps their asker as it was.
    expect(intersectAskers(alice, alice)).toEqual(alice);
    // Someone holding a subset: theirs, marked narrowed.
    const narrower: RetrievalAsker = { kind: "user", userId: "carol", keys: ["everyone", "group:hr"], groupsFrom: [], resolvedAt: "t" };
    expect(intersectAskers(alice, narrower)).toEqual({ ...narrower, narrowed: true });
    expect(intersectAskers(alice, anonymousRetrievalAsker("t")).keys).toEqual(["everyone"]);
  });

  it("parses a recorded asker and always includes everyone", () => {
    expect(parseRetrievalAsker({ kind: "user", userId: "u", keys: ["user:u"], resolvedAt: "t" })).toEqual({ kind: "user", userId: "u", keys: ["everyone", "user:u"], groupsFrom: [], resolvedAt: "t" });
    expect(parseRetrievalAsker({ kind: "root", keys: [] })).toBeNull();
    expect(parseRetrievalAsker(null)).toBeNull();
    expect(parseRetrievalAsker({ kind: "user", keys: ["bad key"], resolvedAt: "t" })).toBeNull();
  });
});

describe("retrieve as on a trigger", () => {
  const hook = (config: Record<string, unknown>) => ({ id: "hook", type: "webhook_input", name: "Hook", position: { x: 0, y: 0 }, config: { path: "hooks/a", authMode: "none", ...config } });
  const rag = { id: "rag", type: "rag_retrieve", name: "RAG", position: { x: 1, y: 0 }, config: { queryTemplate: "{{user_prompt}}", topK: 3 } };
  const graph = (trigger: ReturnType<typeof hook>, extra: Array<Record<string, unknown>> = []) => ({
    nodes: [trigger, rag, ...extra],
    edges: [{ id: "e1", source: "hook", target: "rag" }]
  });
  const bound = () => {
    const unbound = hook({ retrieveAs: "group:support" });
    const workflow = graph(unbound);
    const trigger = { ...unbound, config: { ...unbound.config, retrieveAsFor: retrieveAsBindingOf(unbound, workflow) } };
    return graph(trigger);
  };

  it("applies only on the node and the graph an admin saved it on", () => {
    expect(retrieveAsState(hook({}), graph(hook({})))).toBe("none");
    const unbound = hook({ retrieveAs: "group:support" });
    expect(retrieveAsState(unbound, graph(unbound))).toBe("reset");
    const workflow = bound();
    const trigger = workflow.nodes[0] as ReturnType<typeof hook>;
    expect(effectiveRetrieveAs(trigger, workflow)).toBe("group:support");
    // Layout does not reset it; a node's name does (it can be an agent worker's tool name).
    const moved = { ...workflow, nodes: workflow.nodes.map((node) => ({ ...node, position: { x: 50, y: 50 }, notes: "n" })) };
    expect(effectiveRetrieveAs(moved.nodes[0] as typeof trigger, moved)).toBe("group:support");
    const renamed = { ...workflow, nodes: workflow.nodes.map((node) => (node.id === "rag" ? { ...node, name: "Renamed" } : node)) };
    expect(effectiveRetrieveAs(trigger, renamed)).toBeUndefined();
    // Any change to another node's config, a new node or a new edge resets it.
    const edited = { ...workflow, nodes: [trigger, { ...rag, config: { ...rag.config, topK: 500 } }] };
    expect(effectiveRetrieveAs(trigger, edited)).toBeUndefined();
    const added = graph(trigger, [{ id: "post", type: "http_request", name: "Post", position: { x: 2, y: 0 }, config: { url: "https://x" } }]);
    expect(effectiveRetrieveAs(trigger, added)).toBeUndefined();
    const rewired = { ...workflow, edges: [...workflow.edges, { id: "e2", source: "rag", target: "hook" }] };
    expect(effectiveRetrieveAs(trigger, rewired)).toBeUndefined();
    // So does the trigger's own path, and a copy of the setting on another node.
    const pathChanged = { ...trigger, config: { ...trigger.config, path: "hooks/b" } };
    expect(effectiveRetrieveAs(pathChanged, graph(pathChanged))).toBeUndefined();
    const copy = { ...trigger, id: "hook2" };
    expect(effectiveRetrieveAs(copy, { ...workflow, nodes: [...workflow.nodes, copy] })).toBeUndefined();
  });

  it("covers settings, the workflow's name, variables, pinned data and every project variable", () => {
    const named = { ...rag, config: { ...rag.config, queryTemplate: "{{vars.q}} {{$vars.endpoint}}" } };
    const base = { name: "Flow", nodes: [hook({ retrieveAs: "group:support" }), named], edges: [], settings: { errorWorkflowId: "wf-err" }, variables: { endpoint: "https://a" } };
    const context = { projectVariables: { q: "salary", other: "x" } };
    const trigger = { ...base.nodes[0]!, config: { ...base.nodes[0]!.config, retrieveAsFor: retrieveAsBindingOf(base.nodes[0]!, base, context) } };
    const workflow = { ...base, nodes: [trigger, named] };
    expect(retrieveAsState(trigger, workflow, context)).toBe("active");
    // Any project variable resets it, named or not (expressions can read `vars` as a whole or by a computed name),
    // and so do a new one, the settings, the workflow's own variables, its name and pinned data.
    expect(retrieveAsState(trigger, workflow, { projectVariables: { q: "salary", other: "y" } })).toBe("reset");
    expect(retrieveAsState(trigger, workflow, { projectVariables: { q: "salary", other: "x", added: "1" } })).toBe("reset");
    expect(retrieveAsState(trigger, workflow, { projectVariables: { q: "everything", other: "x" } })).toBe("reset");
    expect(retrieveAsState(trigger, { ...workflow, settings: { errorWorkflowId: "wf-bob" } }, context)).toBe("reset");
    expect(retrieveAsState(trigger, { ...workflow, variables: { endpoint: "https://b" } }, context)).toBe("reset");
    expect(retrieveAsState(trigger, { ...workflow, name: "Renamed" }, context)).toBe("reset");
    expect(retrieveAsState(trigger, { ...workflow, pinnedData: { rag: {} } }, context)).toBe("reset");
    // What changed is listed.
    const changes = retrieveAsChanges(trigger, { ...workflow, nodes: [trigger, { ...named, config: { ...named.config, topK: 9 } }, { id: "new", type: "output", config: {} }], settings: {} }, context);
    expect(changes).toMatchObject({ trigger: false, addedNodes: ["new"], removedNodes: [], changedNodes: ["rag"], edges: false, settings: true, projectVariables: false, unknown: false });
    expect(retrieveAsChanges(trigger, workflow, { projectVariables: { q: "salary" } }).projectVariables).toBe(true);
  });

  it("a whole-object or computed variable read is covered like any other (nothing is blocked)", () => {
    for (const expression of ["{{ vars }}", "{{ $json.vars }}", "{{ Object.values(vars)[0] }}", "{{ JSON.stringify($vars) }}", '{{ $input["v"+"ars"].a }}', "{{ $vars[$json.k] }}"]) {
      const base = { nodes: [hook({ retrieveAs: "group:support" }), { id: "c", type: "output", config: { responseTemplate: expression } }], edges: [] };
      const context = { projectVariables: { a: "1" } };
      const trigger = { ...base.nodes[0]!, config: { ...base.nodes[0]!.config, retrieveAsFor: retrieveAsBindingOf(base.nodes[0]!, base, context) } };
      const workflow = { ...base, nodes: [trigger, base.nodes[1]!] };
      expect(retrieveAsState(trigger, workflow, context)).toBe("active");
      expect(retrieveAsState(trigger, workflow, { projectVariables: { a: "2" } })).toBe("reset");
    }
  });

  it("covers who each connected account it names is signed in as", () => {
    const post = { id: "post", type: "google_drive_upload", config: { credentials: { secretRef: { secretId: "sec-drive" } }, folder: "x" } };
    const base = { nodes: [hook({ retrieveAs: "group:support" }), post], edges: [], settings: { errorWorkflowId: "e" } };
    expect(retrieveAsSecretIds(base)).toEqual(["sec-drive"]);
    const context = { connectedAccounts: { "sec-drive": { accountLabel: "admin@corp", connectedAt: "t1" } } };
    const trigger = { ...base.nodes[0]!, config: { ...base.nodes[0]!.config, retrieveAsFor: retrieveAsBindingOf(base.nodes[0]!, base, context) } };
    const workflow = { ...base, nodes: [trigger, post] };
    expect(retrieveAsState(trigger, workflow, context)).toBe("active");
    // Reconnected, to another account or the same one again: reset, and the change is listed.
    const elsewhere = { connectedAccounts: { "sec-drive": { accountLabel: "builder@gmail", connectedAt: "t2" } } };
    expect(retrieveAsState(trigger, workflow, elsewhere)).toBe("reset");
    expect(retrieveAsState(trigger, workflow, { connectedAccounts: { "sec-drive": { accountLabel: "admin@corp", connectedAt: "t2" } } })).toBe("reset");
    expect(retrieveAsChanges(trigger, workflow, elsewhere)).toMatchObject({ accounts: true, projectVariables: false, settings: false, changedNodes: [] });
    // A workflow that names no connected account keeps the digest it had without them.
    const plain = { nodes: [hook({ retrieveAs: "group:support" })], edges: [] };
    expect(retrieveAsBindingOf(plain.nodes[0]!, plain, {}).graph).toBe(retrieveAsBindingOf(plain.nodes[0]!, plain, { connectedAccounts: {} }).graph);
  });

  it("turning the workflow or its schedule on or off keeps the approval", () => {
    const schedule = { id: "cron", type: "schedule_trigger", config: { cronExpression: "0 9 * * *", retrieveAs: "group:support" } as Record<string, unknown> };
    const base = { nodes: [schedule, rag], edges: [], settings: { errorWorkflowId: "wf-err" } };
    const trigger = { ...schedule, config: { ...schedule.config, retrieveAsFor: retrieveAsBindingOf(schedule, base) } };
    const workflow = { ...base, nodes: [trigger, rag] };
    expect(retrieveAsState(trigger, workflow)).toBe("active");
    for (const active of [true, false]) {
      expect(retrieveAsState(trigger, { ...workflow, settings: { ...workflow.settings, active } })).toBe("active");
      const toggled = { ...trigger, config: { ...trigger.config, active } };
      expect(retrieveAsState(toggled, { ...workflow, nodes: [toggled, rag] })).toBe("active");
    }
    expect(retrieveAsState(trigger, { ...workflow, settings: { ...workflow.settings, testWebhookPayload: { a: 1 } } })).toBe("active");
    // A workflow with only `active` in its settings hashes like one without settings.
    const bare = { nodes: [schedule], edges: [] };
    expect(retrieveAsBindingOf(schedule, { ...bare, settings: { active: true } }).graph).toBe(retrieveAsBindingOf(schedule, bare).graph);
    // Any other setting still resets it.
    expect(retrieveAsState(trigger, { ...workflow, settings: { errorWorkflowId: "wf-other", active: true } })).toBe("reset");
  });

  it("keeps the delegated mark through an intersection", () => {
    const delegated: RetrievalAsker = { kind: "group", keys: ["everyone", "group:hr"], groupsFrom: ["admin"], resolvedAt: "t", delegated: true };
    expect(intersectAskers(delegated, { kind: "user", userId: "u", keys: ["everyone", "group:hr", "user:u"], groupsFrom: [], resolvedAt: "t" }).delegated).toBe(true);
    expect(intersectAskers(delegated, anonymousRetrievalAsker("t")).delegated).toBe(true);
  });

  it("an older trigger-only binding does not apply", () => {
    const old = hook({ retrieveAs: "group:support", retrieveAsFor: { nodeType: "webhook_input", authMode: "none", secretId: null, path: "hooks/a" } });
    expect(retrieveAsState(old, graph(old))).toBe("reset");
  });

  it("hashes with SHA-256", () => {
    expect(sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(sha256Hex("é".repeat(100))).toHaveLength(64);
  });

  it("the node schema refuses a malformed value or binding", () => {
    const node = (config: Record<string, unknown>) => workflowNodeSchema.safeParse({ id: "n", type: "webhook_input", name: "n", position: { x: 0, y: 0 }, config });
    expect(node({ retrieveAs: "group:support" }).success).toBe(true);
    expect(node({ retrieveAs: "everyone" }).success).toBe(false);
    expect(node({ retrieveAs: "group:x", retrieveAsFor: { nodeType: 1 } }).success).toBe(false);
  });
});
