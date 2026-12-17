/**
 * v86 (D9) — access to golden runs, golden sets and replay jobs by subject.
 *
 * `replay_recordings`, `eval_datasets` and `eval_runs` hold rows of two subjects: a workflow's (every row before v86)
 * and an external agent's (`subject_kind = 'agent'`, `agent_id` set, `workflow_id` empty). One rule decides who may act
 * on a row, by its subject:
 *
 *   - an agent's row follows the agent's project, with the run-access rules (run-access.ts): a caller who cannot read
 *     the project gets 404, one who can read it but lacks the permission 403; admins pass;
 *   - a workflow's row follows its workflow, through run-access.ts, as before.
 *
 * Routes are made for one subject. A workflow route (eval-routes.ts, replay-routes.ts, golden-set files, captures)
 * treats an agent's row as missing (404), also for admins, so its workflow-only logic never runs on it; an agent route
 * (agent-ci-routes.ts) treats a workflow's row as missing. `workflowSubjectOnly` is the workflow side of that rule and
 * `SubjectAccess.check` with `expect` is the agent side.
 */
import type { ExternalAgent } from "@ai-orchestrator/shared";
import type { RunAccess, RunAccessDenial, RunPermission } from "./run-access.js";
import type { SafeUser } from "./services/auth-service.js";

export type SubjectKind = "workflow" | "agent";

/** What a subject row carries: `subjectKind: "agent"` and `agentId` only on an agent's row. */
export interface SubjectRow {
  subjectKind?: string | null;
  agentId?: string | null;
}

export const subjectKindOf = (row: SubjectRow): SubjectKind => (row.subjectKind === "agent" ? "agent" : "workflow");

/** For a workflow route: the row, or null when it is an external agent's (so it reads as missing, admins included). */
export function workflowSubjectOnly<T extends SubjectRow>(row: T | null | undefined): T | null {
  if (!row) return null;
  return subjectKindOf(row) === "workflow" ? row : null;
}

/** For an agent route: the row, or null when it is a workflow's. */
export function agentSubjectOnly<T extends SubjectRow>(row: T | null | undefined): T | null {
  if (!row) return null;
  return subjectKindOf(row) === "agent" ? row : null;
}

export type SubjectAccessResult<T> =
  | { ok: true; row: T; subject: { kind: "agent"; agent: ExternalAgent } | { kind: "workflow" } }
  | RunAccessDenial;

export interface SubjectAccessDeps {
  getExternalAgent: (id: string) => Promise<ExternalAgent | null>;
  runAccess: Pick<RunAccess, "project" | "run">;
}

export interface SubjectAccessOptions<T> {
  /** Names the thing in the 404 message. */
  what: string;
  /** The subject the route serves: a row of the other subject reads as missing. Absent: either. */
  expect?: SubjectKind;
  /**
   * The check for a workflow row. Absent: `runAccess.run` on the row's workflow, the check workflow golden runs and
   * replay jobs use.
   */
  workflow?: (row: T) => Promise<{ ok: true } | RunAccessDenial>;
}

export interface SubjectAccess {
  /** May the user act on this row with `permission`? Routes on the row's subject; see the file comment. */
  check<T extends SubjectRow & { id: string; workflowId?: string | null }>(
    user: SafeUser,
    row: T | null | undefined,
    permission: RunPermission,
    options: SubjectAccessOptions<T>
  ): Promise<SubjectAccessResult<T>>;
  /** The agent and the access verdict for it, by id: what an agent route checks before it reads the agent's rows. */
  agent(user: SafeUser, agentId: string | null | undefined, permission: RunPermission, what?: string): Promise<{ ok: true; agent: ExternalAgent } | RunAccessDenial>;
}

const notFound = (what: string): RunAccessDenial => ({ ok: false, status: 404, error: `${what} not found` });

export function createSubjectAccess(deps: SubjectAccessDeps): SubjectAccess {
  const agent: SubjectAccess["agent"] = async (user, agentId, permission, what = "Agent") => {
    const found = agentId ? await deps.getExternalAgent(agentId) : null;
    // An agent with golden runs, sets or jobs cannot be deleted, so a row without its agent is only a read racing a
    // delete: missing for everyone.
    if (!found) return notFound(what);
    const access = await deps.runAccess.project(user, found.projectId, permission, what);
    if (!access.ok) return access.status === 404 ? notFound(what) : access;
    return { ok: true, agent: found };
  };

  return {
    agent,
    async check(user, row, permission, options) {
      if (!row) return notFound(options.what);
      const kind = subjectKindOf(row);
      if (options.expect && options.expect !== kind) return notFound(options.what);
      if (kind === "agent") {
        const access = await agent(user, row.agentId, permission, options.what);
        return access.ok ? { ok: true, row, subject: { kind: "agent", agent: access.agent } } : access;
      }
      const verdict = options.workflow
        ? await options.workflow(row)
        : await deps.runAccess.run(user, { id: row.id, workflowId: row.workflowId ?? "" }, permission, options.what);
      return verdict.ok ? { ok: true, row, subject: { kind: "workflow" } } : verdict;
    }
  };
}
