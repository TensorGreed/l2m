/**
 * v86 — the run-ended hook of the external agent routes: called once per run that ends through the route or the idle
 * sweep (never for a run that had already ended), and a failing hook does not change the answer. Also the order of a
 * run token's refusals.
 */
import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import type { ExternalAgent } from "@ai-orchestrator/shared";
import type { AgentRunWithBodies } from "./db/external-agent-store.js";
import { expireIdleAgentRuns, registerExternalAgentRoutes, type ExternalAgentRoutesDeps } from "./external-agent-routes.js";
import type { SafeUser } from "./services/auth-service.js";
import { hashSecret } from "./services/api-key-service.js";
import { resolveAgentRunToken } from "./services/agent-run-tokens.js";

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

describe("external agent runs: idle sweep", () => {
  it("calls the run-ended hook once per run it expired; a failing hook does not stop the others", async () => {
    const expired = [
      { ...run, id: "arun_a", status: "expired" as const },
      { ...run, id: "arun_b", status: "expired" as const }
    ];
    const store = { expireAgentRuns: vi.fn(async () => expired), getExternalAgent: async () => agent };
    const seen: string[] = [];
    const log = { error: vi.fn() };
    const count = await expireIdleAgentRuns(
      {
        store,
        log,
        onRunEnded: async (ended) => {
          seen.push(ended.id);
          if (ended.id === "arun_a") throw new Error("scoring failed");
        }
      },
      { idleBefore: "t0", now: "t1" }
    );
    expect(count).toBe(2);
    expect(seen).toEqual(["arun_a", "arun_b"]);
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(store.expireAgentRuns).toHaveBeenCalledWith({ idleBefore: "t0", now: "t1" });
  });
});

describe("run tokens: refusals", () => {
  const secret = "s".repeat(40);
  const token = `l2m_run_prefix0001.${secret}`;
  const lookup = (client: { revokedAt: string | null; expiresAt: string | null; tokenEnabled: boolean } | null, overrides: Record<string, unknown> = {}) => ({
    findAgentRunToken: async () => ({
      tokenHash: hashSecret(secret),
      expiresAt: "2030-01-01T00:00:00.000Z",
      clientId: "c1",
      projectId: "proj-a",
      run,
      linked: true,
      client,
      ...overrides
    })
  });
  const now = Date.parse("2026-12-17T00:00:00.000Z");
  const live = { revokedAt: null, expiresAt: null, tokenEnabled: true };

  it("serves a live token with its project", async () => {
    expect(await resolveAgentRunToken(lookup(live), token, now)).toMatchObject({ ok: true, projectId: "proj-a", clientId: "c1" });
  });

  it("refuses for the run, the link and the client's state", async () => {
    expect(await resolveAgentRunToken(lookup(live, { run: { ...run, status: "success" } }), token, now)).toEqual({ ok: false, reason: "ended" });
    expect(await resolveAgentRunToken(lookup(live, { linked: false }), token, now)).toEqual({ ok: false, reason: "unlinked" });
    expect(await resolveAgentRunToken(lookup(null), token, now)).toEqual({ ok: false, reason: "client_revoked" });
    expect(await resolveAgentRunToken(lookup({ ...live, revokedAt: "2026-01-01T00:00:00.000Z" }), token, now)).toEqual({ ok: false, reason: "client_revoked" });
    expect(await resolveAgentRunToken(lookup({ ...live, expiresAt: "2026-12-16T00:00:00.000Z" }), token, now)).toEqual({ ok: false, reason: "client_expired" });
    expect(await resolveAgentRunToken(lookup({ ...live, tokenEnabled: false }), token, now)).toEqual({ ok: false, reason: "client_disabled" });
  });
});
