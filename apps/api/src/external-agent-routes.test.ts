/**
 * v86 — the run-ended hook of the external agent routes: called once per run that ends through the route (never for
 * a run that had already ended), and a failing hook does not change the answer.
 */
import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import type { ExternalAgent } from "@ai-orchestrator/shared";
import type { AgentRunWithBodies } from "./db/external-agent-store.js";
import { registerExternalAgentRoutes, type ExternalAgentRoutesDeps } from "./external-agent-routes.js";
import type { SafeUser } from "./services/auth-service.js";

const agent: ExternalAgent = { id: "agt_1", name: "Bot", description: null, projectId: "default", createdBy: null, createdAt: "t", updatedAt: "t", clients: [] };
const run: AgentRunWithBodies = {
  id: "arun_1",
  agentId: "agt_1",
  clientId: "c1",
  kind: "replay",
  status: "running",
  label: null,
  replayJobId: "job",
  replayCaseId: "case",
  replayRecordingId: "rec",
  cassetteId: null,
  exitCode: null,
  error: null,
  toolCalls: 0,
  modelCalls: 0,
  costUsd: null,
  truncated: false,
  startedAt: "t",
  endedAt: null,
  lastSeenAt: null,
  createdBy: null,
  input: null,
  output: null
};
const user: SafeUser = { id: "u1", email: "b@example.com", role: "builder" };

async function appWith(onRunEnded: ExternalAgentRoutesDeps["onRunEnded"]) {
  const app = Fastify();
  let state: AgentRunWithBodies = run;
  const store = {
    getAgentRun: async () => state,
    getExternalAgent: async () => agent,
    endAgentRun: async (_id: string, input: { status: "success" | "error"; exitCode: number | null; output?: unknown }) => {
      if (state.status !== "running") return { status: "not_running" as const, run: state };
      state = { ...state, status: input.status, exitCode: input.exitCode, output: input.output ?? null };
      return { status: "ended" as const, run: state };
    }
  } as unknown as ExternalAgentRoutesDeps["store"];
  registerExternalAgentRoutes({
    app,
    store,
    requireRole: async () => user,
    runAccess: { project: async () => ({ ok: true }), readableProjectIds: async () => null },
    audit: async () => undefined,
    onRunEnded
  });
  await app.ready();
  return app;
}

describe("external agent routes: run-ended hook", () => {
  it("runs once for the run that ended, not for a second end", async () => {
    const hook = vi.fn(async () => undefined);
    const app = await appWith(hook);
    const first = await app.inject({ method: "POST", url: "/api/agent-runs/arun_1/end", payload: { exitCode: 0, output: "ok" } });
    expect(first.statusCode).toBe(200);
    expect(hook).toHaveBeenCalledTimes(1);
    expect(hook).toHaveBeenCalledWith(expect.objectContaining({ id: "arun_1", status: "success", output: "ok" }), agent);
    expect((await app.inject({ method: "POST", url: "/api/agent-runs/arun_1/end", payload: { exitCode: 0 } })).statusCode).toBe(409);
    expect(hook).toHaveBeenCalledTimes(1);
    await app.close();
  });

  it("a failing hook is logged and the run still answers as ended", async () => {
    const app = await appWith(async () => {
      throw new Error("scoring failed");
    });
    const response = await app.inject({ method: "POST", url: "/api/agent-runs/arun_1/end", payload: { exitCode: 2 } });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ status: "error", exitCode: 2 });
    await app.close();
  });
});
