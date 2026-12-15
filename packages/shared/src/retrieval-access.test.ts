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
  retrieveAsState,
  sameAccessList,
  type RetrievalAsker
} from "./retrieval-access";
import { triggerTrustBindingOf } from "./data-labels";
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
  const webhook = { type: "webhook_input", config: { path: "hooks/a", authMode: "none" } as Record<string, unknown> };

  it("applies only while bound to the trigger it was set for", () => {
    expect(retrieveAsState(webhook)).toBe("none");
    const unbound = { ...webhook, config: { ...webhook.config, retrieveAs: "group:support" } };
    expect(retrieveAsState(unbound)).toBe("reset");
    expect(effectiveRetrieveAs(unbound)).toBeUndefined();
    const bound = { ...unbound, config: { ...unbound.config, retrieveAsFor: triggerTrustBindingOf(unbound) } };
    expect(retrieveAsState(bound)).toBe("active");
    expect(effectiveRetrieveAs(bound)).toBe("group:support");
    // Changing the trigger's path resets it.
    const moved = { ...bound, config: { ...bound.config, path: "hooks/b" } };
    expect(effectiveRetrieveAs(moved)).toBeUndefined();
  });

  it("the node schema refuses a malformed value or binding", () => {
    const node = (config: Record<string, unknown>) => workflowNodeSchema.safeParse({ id: "n", type: "webhook_input", name: "n", position: { x: 0, y: 0 }, config });
    expect(node({ retrieveAs: "group:support" }).success).toBe(true);
    expect(node({ retrieveAs: "everyone" }).success).toBe(false);
    expect(node({ retrieveAs: "group:x", retrieveAsFor: { nodeType: 1 } }).success).toBe(false);
  });
});
