import { describe, expect, it } from "vitest";
import { agentGoldenCreateSchema, agentToolLabel, describeAgentToolSequenceDiff } from "./agent-ci";

const labels = { mcp_1: "CRM", mcp_2: "Billing" };

describe("describeAgentToolSequenceDiff", () => {
  it("is empty when the calls are the same", () => {
    expect(describeAgentToolSequenceDiff(["mcp_1/a", "mcp_2/b"], ["mcp_1/a", "mcp_2/b"])).toBe("");
  });

  it("says the order differs when the same calls come in another order, never 'missing'", () => {
    const text = describeAgentToolSequenceDiff(["mcp_1/lookup", "mcp_1/orders", "mcp_2/refund"], ["mcp_1/lookup", "mcp_2/refund", "mcp_1/orders"], labels);
    expect(text).toBe("same calls in a different order: CRM/orders (golden run: CRM/lookup > CRM/orders > Billing/refund; this run: CRM/lookup > Billing/refund > CRM/orders)");
    expect(text).not.toMatch(/not called/);
  });

  it("names the call not made and the call the golden run never made", () => {
    expect(describeAgentToolSequenceDiff(["mcp_1/lookup", "mcp_2/refund"], ["mcp_1/lookup", "mcp_1/delete"], labels)).toBe(
      "not called: Billing/refund; not in the golden run: CRM/delete (golden run: CRM/lookup > Billing/refund; this run: CRM/lookup > CRM/delete)"
    );
  });

  it("counts repeated calls, and combines missing, extra and order", () => {
    expect(describeAgentToolSequenceDiff(["s/a", "s/a", "s/b"], ["s/a", "s/b"])).toMatch(/^not called: s\/a \(/);
    expect(describeAgentToolSequenceDiff(["s/a", "s/b", "s/c"], ["s/c", "s/b", "s/x"])).toBe(
      "not called: s/a; not in the golden run: s/x; in a different order: s/b (golden run: s/a > s/b > s/c; this run: s/c > s/b > s/x)"
    );
    expect(describeAgentToolSequenceDiff(["s/a"], [])).toBe("not called: s/a (golden run: s/a; this run: no tool calls)");
  });
});

describe("agentToolLabel", () => {
  it("puts the server's name in place of its id when known", () => {
    expect(agentToolLabel("mcp_1/lookup", labels)).toBe("CRM/lookup");
    expect(agentToolLabel("mcp_9/lookup", labels)).toBe("mcp_9/lookup");
    expect(agentToolLabel("plain", labels)).toBe("plain");
  });
});

describe("agentGoldenCreateSchema", () => {
  it("takes allowFailed and refuses setId with setName", () => {
    expect(agentGoldenCreateSchema.safeParse({ allowFailed: true }).success).toBe(true);
    expect(agentGoldenCreateSchema.safeParse({ setId: "a", setName: "b" }).success).toBe(false);
  });
});
