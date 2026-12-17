/** v86 (D9) — the subject helper: agent rows follow the agent's project, workflow rows run-access, each route its own subject. */
import { describe, expect, it } from "vitest";
import type { ExternalAgent } from "@ai-orchestrator/shared";
import type { RunAccess } from "./run-access.js";
import type { SafeUser } from "./services/auth-service.js";
import { agentSubjectOnly, createSubjectAccess, subjectKindOf, workflowSubjectOnly } from "./subject-access.js";

const agent: ExternalAgent = { id: "agt_1", name: "Bot", description: null, projectId: "proj-a", createdBy: null, createdAt: "", updatedAt: "", clients: [] };
const user: SafeUser = { id: "u1", email: "u1@example.com", role: "builder" };

function access(projectVerdict: (projectId: string, permission: string) => { ok: true } | { ok: false; status: 403 | 404; error: string }) {
  const calls: string[] = [];
  const runAccess = {
    project: async (_user: SafeUser, projectId: string | null | undefined, permission: string) => {
      calls.push(`project:${projectId}:${permission}`);
      return projectVerdict(projectId ?? "default", permission);
    },
    run: async (_user: SafeUser, run: { workflowId: string } | null | undefined, permission: string) => {
      calls.push(`run:${run?.workflowId}:${permission}`);
      return { ok: true as const, run: run as never, workflow: null };
    }
  } as unknown as Pick<RunAccess, "project" | "run">;
  return { subjects: createSubjectAccess({ getExternalAgent: async (id) => (id === agent.id ? agent : null), runAccess }), calls };
}

const agentRow = { id: "rec_a", subjectKind: "agent", agentId: "agt_1", workflowId: "" };
const workflowRow = { id: "rec_w", workflowId: "wf-1", subjectKind: null };

describe("subject access", () => {
  it("tells the subjects apart, and each route keeps only its own", () => {
    expect(subjectKindOf(agentRow)).toBe("agent");
    expect(subjectKindOf(workflowRow)).toBe("workflow");
    expect(workflowSubjectOnly(agentRow)).toBeNull();
    expect(workflowSubjectOnly(workflowRow)).toBe(workflowRow);
    expect(agentSubjectOnly(workflowRow)).toBeNull();
    expect(agentSubjectOnly(agentRow)).toBe(agentRow);
    expect(workflowSubjectOnly(null)).toBeNull();
  });

  it("an agent row follows the agent's project; a workflow row run-access", async () => {
    const { subjects, calls } = access(() => ({ ok: true }));
    const verdict = await subjects.check(user, agentRow, "workflow:write", { what: "Golden run" });
    expect(verdict).toMatchObject({ ok: true, subject: { kind: "agent", agent: { id: "agt_1" } } });
    expect(await subjects.check(user, workflowRow, "workflow:read", { what: "Golden run" })).toMatchObject({ ok: true, subject: { kind: "workflow" } });
    expect(calls).toEqual(["project:proj-a:workflow:write", "run:wf-1:workflow:read"]);
  });

  it("the other subject, a missing row or a missing agent read as missing; denials keep their status", async () => {
    const { subjects, calls } = access((_project, permission) => (permission === "workflow:write" ? { ok: false, status: 403, error: "no" } : { ok: true }));
    expect(await subjects.check(user, agentRow, "workflow:read", { what: "Golden set", expect: "workflow" })).toEqual({ ok: false, status: 404, error: "Golden set not found" });
    expect(await subjects.check(user, workflowRow, "workflow:read", { what: "Golden set", expect: "agent" })).toEqual({ ok: false, status: 404, error: "Golden set not found" });
    expect(await subjects.check(user, null, "workflow:read", { what: "Golden set" })).toMatchObject({ status: 404 });
    expect(await subjects.check(user, { ...agentRow, agentId: "agt_gone" }, "workflow:read", { what: "Golden set" })).toMatchObject({ status: 404 });
    expect(await subjects.check(user, agentRow, "workflow:write", { what: "Golden set" })).toMatchObject({ ok: false, status: 403 });
    // Refused before any access check runs.
    expect(calls).toEqual(["project:proj-a:workflow:write"]);
  });

  it("a non-member's 404 names the thing asked for", async () => {
    const { subjects } = access(() => ({ ok: false, status: 404, error: "Project not found" }));
    expect(await subjects.agent(user, "agt_1", "workflow:read", "Replay job")).toEqual({ ok: false, status: 404, error: "Replay job not found" });
  });

  it("a custom workflow check replaces run-access", async () => {
    const { subjects, calls } = access(() => ({ ok: true }));
    const verdict = await subjects.check(user, workflowRow, "workflow:read", { what: "Dataset", workflow: async () => ({ ok: false, status: 403, error: "custom" }) });
    expect(verdict).toEqual({ ok: false, status: 403, error: "custom" });
    expect(calls).toEqual([]);
  });
});
