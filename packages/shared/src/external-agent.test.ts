import { describe, expect, it } from "vitest";
import {
  AGENT_RUN_TOKEN_MAX_TTL_SECONDS,
  agentRunCreateSchema,
  agentRunEndSchema,
  externalAgentClientLinkSchema,
  externalAgentCreateSchema,
  externalAgentUpdateSchema
} from "./external-agent";
import {
  GOLDEN_SET_FILE_VERSION_AGENT,
  goldenSetFileAgentSchema,
  goldenSetFileAnySchema,
  goldenSetFileSchema,
  goldenSetFileSizeProblem,
  isAgentGoldenSetFile
} from "./golden-set-file";

const facts = {
  status: "success",
  error: null,
  output: "done",
  nodes: [],
  toolCalls: [{ nodeId: "", iteration: null, server: "files", tool: "read", args: { path: "a" }, argsHash: "h", outcome: "ok", durationMs: 3 }],
  modelCalls: [],
  guard: [],
  totals: { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: null, durationMs: 10, modelCalls: 0, toolCalls: 1 }
};

const agentFile = {
  format: "l2m.golden-set",
  version: 2,
  agent: { id: "agt_1", name: "Support bot" },
  name: "Smoke",
  exportedAt: "2026-12-17T00:00:00.000Z",
  cases: [
    {
      name: "Refund",
      recording: { subject: "agent", name: "Refund", sourceStatus: "success", recordedAt: "2026-12-16T00:00:00.000Z", input: { q: "refund" }, facts, cassette: null, exitCode: 0 }
    }
  ]
};

describe("external agent schemas", () => {
  it("agent create and update", () => {
    expect(externalAgentCreateSchema.parse({ name: "  Bot ", projectId: "p1" })).toEqual({ name: "Bot", projectId: "p1" });
    expect(externalAgentCreateSchema.safeParse({ name: "" }).success).toBe(false);
    expect(externalAgentCreateSchema.safeParse({ name: "Bot", extra: 1 }).success).toBe(false);
    expect(externalAgentUpdateSchema.safeParse({}).success).toBe(false);
    expect(externalAgentUpdateSchema.parse({ description: null })).toEqual({ description: null });
    expect(externalAgentClientLinkSchema.parse({})).toEqual({});
  });

  it("run create: record only, bounded token lifetime", () => {
    expect(agentRunCreateSchema.parse({ input: { q: 1 }, label: "abc123" })).toEqual({ input: { q: 1 }, label: "abc123" });
    expect(agentRunCreateSchema.safeParse({ kind: "replay" }).success).toBe(false);
    expect(agentRunCreateSchema.safeParse({ ttlSeconds: AGENT_RUN_TOKEN_MAX_TTL_SECONDS + 1 }).success).toBe(false);
    expect(agentRunCreateSchema.safeParse({ ttlSeconds: 10 }).success).toBe(false);
  });

  it("run end: an integer exit code is required", () => {
    expect(agentRunEndSchema.parse({ exitCode: 0, output: { a: 1 } })).toEqual({ exitCode: 0, output: { a: 1 } });
    expect(agentRunEndSchema.safeParse({ output: "x" }).success).toBe(false);
    expect(agentRunEndSchema.safeParse({ exitCode: 1.5 }).success).toBe(false);
  });
});

describe("golden-set file version 2 (agent subject)", () => {
  it("parses an agent file; version 1 schema refuses it; the union takes both", () => {
    const parsed = goldenSetFileAgentSchema.parse(agentFile);
    expect(parsed.version).toBe(GOLDEN_SET_FILE_VERSION_AGENT);
    expect(goldenSetFileSchema.safeParse(agentFile).success).toBe(false);
    const any = goldenSetFileAnySchema.parse(agentFile);
    expect(isAgentGoldenSetFile(any)).toBe(true);
    expect(goldenSetFileSizeProblem(parsed, { maxBytes: 1_000_000, maxCaseBytes: 1_000_000 })).toBeNull();
  });

  it("an agent case must say subject agent, and a v2 file must name an agent", () => {
    const noSubject = structuredClone(agentFile) as { cases: Array<{ recording: Record<string, unknown> }> };
    delete noSubject.cases[0]!.recording.subject;
    expect(goldenSetFileAgentSchema.safeParse(noSubject).success).toBe(false);
    const workflowV2 = { ...agentFile, agent: undefined, workflow: { id: "wf", name: "WF" } };
    expect(goldenSetFileAnySchema.safeParse(workflowV2).success).toBe(false);
  });
});
