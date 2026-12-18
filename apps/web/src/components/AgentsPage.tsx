/**
 * v86 — Agents: agents that run outside L2M and call their tools through the MCP gateway. Create an agent, link the
 * gateway client it uses, and see its runs (each with its tool calls in order). Save a finished record run as a golden
 * run, see its golden sets with the results of their replay jobs, and copy the commands that run this in CI
 * (`l2m agent record` and `l2m agent replay`).
 *
 * Write controls follow the agent's project: `canWrite` comes from the golden-runs answer, which checks both the role
 * and the project permission. Viewers see everything they may read, without edit controls.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { AGENT_RUN_STATUSES, agentToolLabel, describeAgentToolSequenceDiff } from "@ai-orchestrator/shared";
import {
  ApiError,
  apiOrigin,
  createAgent,
  deleteAgent,
  deleteAgentGoldenRun,
  deleteAgentGoldenSet,
  fetchAgentGoldenRuns,
  fetchAgentGoldenSet,
  fetchAgentGoldenSets,
  fetchAgentReplayJob,
  fetchAgentReplayJobs,
  fetchAgentRun,
  fetchAgentRunToolCalls,
  fetchAgentRuns,
  fetchAgents,
  inBackground,
  removeAgentGoldenSetCase,
  saveAgentRunAsGolden,
  updateAgent,
  type AgentGoldenSet,
  type AgentGoldenSetDetail,
  type AgentJobCaseResult,
  type AgentRun,
  type AgentRunDetail,
  type AgentRunToolCallView,
  type EvalRunView,
  type ExternalAgent
} from "../lib/api";
import { AgentCiPanel, CommandLine, agentCiCommands } from "./AgentCiPanel";
import { AgentClientsPanel } from "./AgentClientsPanel";

function formatError(err: unknown): string {
  if (err instanceof ApiError) return err.message;
  if (err instanceof Error) return err.message;
  return "Unexpected error";
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

/** Plain words for a refused agent delete: what still belongs to the agent. */
export function explainDeleteError(err: unknown): string {
  if (err instanceof ApiError && err.payload?.code === "agent_in_use") {
    const parts: string[] = [];
    const count = (key: string) => (typeof err.payload?.[key] === "number" ? (err.payload[key] as number) : 0);
    if (count("goldenRuns") > 0) parts.push(plural(count("goldenRuns"), "golden run"));
    if (count("goldenSets") > 0) parts.push(plural(count("goldenSets"), "golden set"));
    if (count("replayJobs") > 0) parts.push(plural(count("replayJobs"), "replay job"));
    const list = parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}` : (parts[0] ?? "golden runs or jobs");
    return `This agent still has ${list}. Delete its golden sets (their jobs go with them) and remove its golden runs first.`;
  }
  return formatError(err);
}

function when(value: string | null | undefined): string {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

/** Run and case statuses as status-pill states. */
function pillStatus(status: string): string {
  if (status === "success" || status === "pass" || status === "completed") return "success";
  if (status === "error" || status === "fail" || status === "failed") return "error";
  if (status === "running" || status === "queued") return "running";
  if (status === "expired" || status === "canceled" || status === "skipped") return "canceled";
  return "unknown";
}

const VERDICT_LABEL: Record<string, string> = { pass: "pass", fail: "fail", error: "inconclusive", skipped: "skipped" };

/** Input or output as text for display, shortened past a limit. */
const BODY_DISPLAY_MAX = 20_000;
function bodyText(value: unknown): string {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  return text.length > BODY_DISPLAY_MAX ? `${text.slice(0, BODY_DISPLAY_MAX)}\n… (shortened)` : text;
}

export interface AgentsPageProps {
  /** The caller's role may build (admin, builder); changing an agent also needs write access to its project. */
  canBuild: boolean;
  activeProjectId?: string | null;
  /** Projects the caller can see, for the create form's project choice. */
  projects?: ReadonlyArray<{ id: string; name: string }>;
  /** Switches the active project (offered after an agent is created in another one). */
  onSwitchProject?: (projectId: string) => void;
}

type AgentDialogState = { mode: "create" } | { mode: "edit"; agent: ExternalAgent } | null;

export function AgentsPage({ canBuild, activeProjectId, projects = [], onSwitchProject }: AgentsPageProps) {
  const [agents, setAgents] = useState<ExternalAgent[]>([]);
  const [agentId, setAgentId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [dialog, setDialog] = useState<AgentDialogState>(null);
  /** An agent just created in a project other than the active one: it is not in this list until that project is. */
  const [elsewhere, setElsewhere] = useState<ExternalAgent | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const result = await fetchAgents();
      setAgents(result.items);
    } catch (err) {
      setError(formatError(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const shown = useMemo(() => (activeProjectId ? agents.filter((agent) => agent.projectId === activeProjectId) : agents), [agents, activeProjectId]);
  const selected = shown.find((agent) => agent.id === agentId) ?? shown[0] ?? null;
  const projectName = (id: string) => projects.find((project) => project.id === id)?.name ?? id;

  const replaceAgent = (next: ExternalAgent) => setAgents((current) => current.map((agent) => (agent.id === next.id ? next : agent)));
  /** Applies a change to the agent as it is in the list now, so answers that arrive in any order all land. */
  const patchAgentInList = useCallback(
    (id: string, update: (agent: ExternalAgent) => ExternalAgent) => setAgents((current) => current.map((agent) => (agent.id === id ? update(agent) : agent))),
    []
  );

  return (
    <section className="agents-page page-pane" aria-busy={loading}>
      <header className="page-head">
        <div className="page-head-copy">
          <h2 className="page-title">Agents</h2>
          <p className="page-sub">Regression checks for agents that run outside L2M and call their tools through the MCP gateway.</p>
        </div>
        <div className="page-actions">
          <button type="button" className="pg-btn" onClick={() => void refresh()} disabled={loading}>
            Refresh
          </button>
          {canBuild && (
            <button type="button" className="pg-btn primary" onClick={() => setDialog({ mode: "create" })}>
              New agent
            </button>
          )}
        </div>
      </header>

      {error && <div className="settings-error">{error}</div>}
      {elsewhere && elsewhere.projectId !== activeProjectId && activeProjectId && (
        <div className="agents-notice agents-inline" role="status">
          <span>
            Created <strong>{elsewhere.name}</strong> in the {projectName(elsewhere.projectId)} project.
          </span>
          {onSwitchProject && (
            <button
              type="button"
              className="pg-btn small"
              onClick={() => {
                setAgentId(elsewhere.id);
                setElsewhere(null);
                onSwitchProject(elsewhere.projectId);
              }}
            >
              Switch to {projectName(elsewhere.projectId)}
            </button>
          )}
        </div>
      )}

      {!loading && shown.length === 0 ? (
        <div className="page-empty agents-empty">
          <div className="agents-empty-body">
            <p className="agents-empty-title">No agents yet</p>
            <ol className="agents-empty-steps">
              <li>Create an agent.</li>
              <li>Link the MCP gateway client it uses.</li>
              <li>Record a run, save it as golden, and replay it in CI.</li>
            </ol>
            {canBuild ? (
              <button type="button" className="pg-btn primary" onClick={() => setDialog({ mode: "create" })}>
                New agent
              </button>
            ) : (
              <p className="settings-help">Ask a builder in this project to create one.</p>
            )}
          </div>
        </div>
      ) : (
        <div className="agents-layout">
          <nav className="agents-list" aria-label="Agents">
            {shown.map((agent) => (
              <button
                key={agent.id}
                type="button"
                className={selected?.id === agent.id ? "agents-list-item is-active" : "agents-list-item"}
                aria-current={selected?.id === agent.id ? "true" : undefined}
                onClick={() => setAgentId(agent.id)}
              >
                <span className="agents-list-name">{agent.name}</span>
                <span className="agents-list-meta">
                  {projectName(agent.projectId)} · {plural(agent.clients.length, "client")}
                </span>
              </button>
            ))}
          </nav>
          {selected && (
            <AgentDetail
              key={selected.id}
              agent={selected}
              projectLabel={projectName(selected.projectId)}
              canBuild={canBuild}
              onEdit={() => setDialog({ mode: "edit", agent: selected })}
              onChanged={(update) => patchAgentInList(selected.id, update)}
              onDeleted={() => {
                setAgents((current) => current.filter((agent) => agent.id !== selected.id));
                setAgentId(null);
              }}
            />
          )}
        </div>
      )}

      {dialog && (
        <AgentFormDialog
          state={dialog}
          projects={projects}
          defaultProjectId={activeProjectId ?? null}
          onClose={() => setDialog(null)}
          onSaved={(agent) => {
            setDialog(null);
            if (dialog.mode === "create") {
              setAgents((current) => [...current, agent].sort((a, b) => a.name.localeCompare(b.name)));
              setAgentId(agent.id);
              setElsewhere(activeProjectId && agent.projectId !== activeProjectId ? agent : null);
            } else {
              replaceAgent(agent);
            }
          }}
        />
      )}
    </section>
  );
}

function AgentFormDialog({
  state,
  projects,
  defaultProjectId,
  onClose,
  onSaved
}: {
  state: Exclude<AgentDialogState, null>;
  projects: ReadonlyArray<{ id: string; name: string }>;
  defaultProjectId: string | null;
  onClose: () => void;
  onSaved: (agent: ExternalAgent) => void;
}) {
  const editing = state.mode === "edit" ? state.agent : null;
  const nameId = useId();
  const descriptionId = useId();
  const projectId = useId();
  const [name, setName] = useState(editing?.name ?? "");
  const [description, setDescription] = useState(editing?.description ?? "");
  const [project, setProject] = useState(editing?.projectId ?? defaultProjectId ?? projects[0]?.id ?? "default");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  // While a save is in flight the dialog stays open: Escape, the backdrop and Cancel wait for the answer.
  const busyRef = useRef(false);
  busyRef.current = busy;
  const close = useCallback(() => {
    if (!busyRef.current) onClose();
  }, [onClose]);
  const closeRef = useRef(close);
  closeRef.current = close;

  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    nameRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        closeRef.current();
        return;
      }
      // Keep Tab inside the dialog.
      if (event.key !== "Tab" || !dialogRef.current) return;
      const focusable = Array.from(dialogRef.current.querySelectorAll<HTMLElement>("input, textarea, select, button")).filter((element) => !element.hasAttribute("disabled"));
      if (focusable.length === 0) return;
      const first = focusable[0]!;
      const last = focusable[focusable.length - 1]!;
      const active = document.activeElement;
      if (event.shiftKey && (active === first || !dialogRef.current.contains(active))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (active === last || !dialogRef.current.contains(active))) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      if (previous?.isConnected) previous.focus();
    };
  }, []);

  const submit = async () => {
    const trimmed = name.trim();
    if (!trimmed) {
      setError("Give the agent a name.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const text = description.trim();
      const saved = editing
        ? await updateAgent(editing.id, { name: trimmed, description: text ? text : null })
        : await createAgent({ name: trimmed, ...(text ? { description: text } : {}), projectId: project });
      onSaved(saved);
    } catch (err) {
      setError(err instanceof ApiError && err.status === 403 ? "You need edit access to this project to create agents in it." : formatError(err));
    } finally {
      setBusy(false);
    }
  };

  const projectChoices = projects.some((item) => item.id === project) ? projects : [{ id: project, name: project }, ...projects];

  return (
    <div className="pg-modal-backdrop" role="presentation" onClick={close}>
      <div ref={dialogRef} className="pg-modal agents-modal" role="dialog" aria-modal="true" aria-labelledby="agent-form-title" aria-busy={busy} onClick={(event) => event.stopPropagation()}>
        <header className="pg-modal-header">
          <div>
            <h3 id="agent-form-title" className="pg-modal-title">
              {editing ? "Edit agent" : "New agent"}
            </h3>
            {!editing && <p className="settings-help">An agent that runs outside L2M. You link its gateway client next.</p>}
          </div>
        </header>
        <form
          className="pg-modal-body"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <div className="cfg-field">
            <label className="cfg-label" htmlFor={nameId}>
              Name
            </label>
            <input id={nameId} ref={nameRef} className="cfg-input" value={name} maxLength={120} onChange={(event) => setName(event.target.value)} />
          </div>
          <div className="cfg-field">
            <label className="cfg-label" htmlFor={descriptionId}>
              Description <span className="settings-muted">(optional)</span>
            </label>
            <textarea id={descriptionId} className="cfg-input" rows={2} value={description} maxLength={2000} onChange={(event) => setDescription(event.target.value)} />
          </div>
          {!editing && (
            <div className="cfg-field">
              <label className="cfg-label" htmlFor={projectId}>
                Project
              </label>
              <select id={projectId} className="cfg-input" value={project} onChange={(event) => setProject(event.target.value)}>
                {projectChoices.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}
                  </option>
                ))}
              </select>
            </div>
          )}
          {error && (
            <div className="error-banner" role="alert">
              {error}
            </div>
          )}
          <div className="webhook-test-actions">
            <button type="button" className="pg-btn" onClick={close} disabled={busy}>
              Cancel
            </button>
            <button type="submit" className="pg-btn primary" disabled={busy}>
              {editing ? "Save" : "Create agent"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

type AgentTab = "clients" | "runs" | "golden" | "ci";

const TABS: Array<{ id: AgentTab; label: string }> = [
  { id: "runs", label: "Runs" },
  { id: "golden", label: "Golden sets" },
  { id: "clients", label: "Clients" },
  { id: "ci", label: "Run in CI" }
];

/** Golden runs of an agent: which runs are golden (run id → golden run id), and whether the caller may change the agent. */
interface GoldenState {
  canWrite: boolean;
  byRun: Map<string, string>;
}

function AgentDetail({
  agent,
  projectLabel,
  canBuild,
  onEdit,
  onChanged,
  onDeleted
}: {
  agent: ExternalAgent;
  projectLabel: string;
  canBuild: boolean;
  onEdit: () => void;
  onChanged: (update: (agent: ExternalAgent) => ExternalAgent) => void;
  onDeleted: () => void;
}) {
  const [tab, setTab] = useState<AgentTab>(agent.clients.length === 0 ? "clients" : "runs");
  const [golden, setGolden] = useState<GoldenState>({ canWrite: false, byRun: new Map() });
  const [error, setError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);

  const loadGolden = useCallback(async () => {
    try {
      const result = await fetchAgentGoldenRuns(agent.id);
      const byRun = new Map<string, string>();
      for (const item of result.items) if (item.sourceExecutionId) byRun.set(item.sourceExecutionId, item.id);
      setGolden({ canWrite: result.canWrite === true, byRun });
    } catch (err) {
      setError(formatError(err));
    }
  }, [agent.id]);

  useEffect(() => {
    void loadGolden();
  }, [loadGolden]);

  const canWrite = canBuild && golden.canWrite;
  const tabIds = useId();
  /** Arrow keys, Home and End move between the tabs (and focus the one chosen). */
  const onTabKey = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const index = TABS.findIndex((item) => item.id === tab);
    const next =
      event.key === "ArrowRight" ? (index + 1) % TABS.length : event.key === "ArrowLeft" ? (index - 1 + TABS.length) % TABS.length : event.key === "Home" ? 0 : event.key === "End" ? TABS.length - 1 : -1;
    if (next < 0) return;
    event.preventDefault();
    const id = TABS[next]!.id;
    setTab(id);
    document.getElementById(`${tabIds}-tab-${id}`)?.focus();
  };

  const remove = async () => {
    if (!window.confirm(`Delete the agent "${agent.name}" and its runs? Its linked clients are unlinked; the clients themselves stay.`)) return;
    setDeleting(true);
    setError(null);
    try {
      await deleteAgent(agent.id);
      onDeleted();
    } catch (err) {
      setError(explainDeleteError(err));
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div className="agents-detail">
      <div className="agents-detail-head">
        <div className="agents-detail-copy">
          <h3 className="agents-detail-title">{agent.name}</h3>
          {agent.description && <p className="page-hint">{agent.description}</p>}
          <p className="agents-mono">
            {projectLabel} · {agent.id}
          </p>
        </div>
        {canWrite && (
          <div className="agents-detail-actions">
            <button type="button" className="pg-btn small" onClick={onEdit}>
              Edit
            </button>
            <button type="button" className="pg-btn small danger ghost" disabled={deleting} onClick={() => void remove()}>
              Delete
            </button>
          </div>
        )}
      </div>
      {error && (
        <div className="settings-error" role="alert">
          {error}
        </div>
      )}
      <div className="agents-tabs" role="tablist" aria-label="Agent views" onKeyDown={onTabKey}>
        {TABS.map((item) => (
          <button
            key={item.id}
            id={`${tabIds}-tab-${item.id}`}
            type="button"
            role="tab"
            aria-selected={tab === item.id}
            aria-controls={`${tabIds}-panel`}
            tabIndex={tab === item.id ? 0 : -1}
            className={tab === item.id ? "agents-tab is-active" : "agents-tab"}
            onClick={() => setTab(item.id)}
          >
            {item.label}
          </button>
        ))}
      </div>
      <div id={`${tabIds}-panel`} role="tabpanel" aria-labelledby={`${tabIds}-tab-${tab}`}>
        {tab === "runs" && <AgentRuns agent={agent} canWrite={canWrite} golden={golden} onGoldenChanged={loadGolden} onOpenTab={setTab} />}
        {tab === "golden" && <AgentGoldenSets agent={agent} canWrite={canWrite} onGoldenChanged={loadGolden} onOpenTab={setTab} />}
        {tab === "clients" && <AgentClientsPanel agent={agent} projectLabel={projectLabel} canWrite={canWrite} onChanged={onChanged} />}
        {tab === "ci" && <AgentCiPanel agent={agent} projectLabel={projectLabel} onOpenClients={() => setTab("clients")} />}
      </div>
    </div>
  );
}

const RUN_PAGE = 100;
/** Following running replay jobs: the first check, then twice as long each time, up to the cap. */
const JOB_POLL_START_MS = 3_000;
const JOB_POLL_MAX_MS = 30_000;

function AgentRuns({
  agent,
  canWrite,
  golden,
  onGoldenChanged,
  onOpenTab
}: {
  agent: ExternalAgent;
  canWrite: boolean;
  golden: GoldenState;
  onGoldenChanged: () => Promise<void>;
  onOpenTab: (tab: AgentTab) => void;
}) {
  const [runs, setRuns] = useState<AgentRun[] | null>(null);
  const [total, setTotal] = useState(0);
  const [kind, setKind] = useState<"" | "record" | "replay">("");
  const [status, setStatus] = useState("");
  const [openRunId, setOpenRunId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [saving, setSaving] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const result = await fetchAgentRuns(agent.id, { limit: RUN_PAGE, ...(kind ? { kind } : {}), ...(status ? { status } : {}) });
      setRuns(result.items);
      setTotal(result.total);
    } catch (err) {
      setError(formatError(err));
      setRuns([]);
    }
  }, [agent.id, kind, status]);

  useEffect(() => {
    void load();
  }, [load]);

  const save = async (run: AgentRun) => {
    // A failed run is kept only on purpose: its replays then expect the same failure.
    const failed = run.status === "error";
    if (failed && !window.confirm(`This run failed${run.exitCode !== null ? ` (exit code ${run.exitCode})` : ""}. Save it as golden anyway? Its replays will then expect the same failure.`)) return;
    setSaving(run.id);
    setError(null);
    setNotice(null);
    try {
      const saved = await saveAgentRunAsGolden(run.id, failed ? { allowFailed: true } : {});
      setNotice(`Saved as a golden run in "${saved.set.name}" (${plural(saved.set.cases, "case")}).`);
      await onGoldenChanged();
    } catch (err) {
      setError(formatError(err));
    } finally {
      setSaving(null);
    }
  };

  const unsave = async (run: AgentRun, recordingId: string) => {
    if (!window.confirm("Remove this golden run? The cases that replay it are removed from their golden sets. The run itself stays.")) return;
    setSaving(run.id);
    setError(null);
    setNotice(null);
    try {
      const result = await deleteAgentGoldenRun(recordingId);
      setNotice(`Golden run removed${result.removedCases > 0 ? `, with ${plural(result.removedCases, "case")}` : ""}.`);
      await onGoldenChanged();
    } catch (err) {
      setError(formatError(err));
    } finally {
      setSaving(null);
    }
  };

  const filtered = kind !== "" || status !== "";

  if (runs !== null && runs.length === 0 && !filtered && !error) {
    return agent.clients.length === 0 ? (
      <div className="page-empty compact agents-empty-inline">
        <p>No runs yet. Link the gateway client your agent uses first.</p>
        <button type="button" className="pg-btn" onClick={() => onOpenTab("clients")}>
          Link a client
        </button>
      </div>
    ) : (
      <div className="page-empty compact agents-empty-inline">
        <p>No runs yet. Record one from your terminal or CI.</p>
        <button type="button" className="pg-btn" onClick={() => onOpenTab("ci")}>
          Show the commands
        </button>
      </div>
    );
  }

  return (
    <div className="agents-section">
      <div className="agents-filters" role="group" aria-label="Filter runs">
        <select className="cfg-input" aria-label="Kind" value={kind} onChange={(event) => setKind(event.target.value as "" | "record" | "replay")}>
          <option value="">All kinds</option>
          <option value="record">Record</option>
          <option value="replay">Replay</option>
        </select>
        <select className="cfg-input" aria-label="Status" value={status} onChange={(event) => setStatus(event.target.value)}>
          <option value="">All statuses</option>
          {AGENT_RUN_STATUSES.map((value) => (
            <option key={value} value={value}>
              {value}
            </option>
          ))}
        </select>
        {runs && total > runs.length && <span className="settings-muted">Newest {runs.length} of {total}</span>}
      </div>
      {error && <div className="settings-error">{error}</div>}
      {notice && (
        <div className="agents-notice" role="status">
          {notice}
        </div>
      )}
      {runs && runs.length === 0 ? (
        <div className="page-empty compact">No runs match these filters.</div>
      ) : (
        <div className="mcp-table-scroll">
          <table className="settings-table agents-runs-table">
            <thead>
              <tr>
                <th>Run</th>
                <th>Kind</th>
                <th>Status</th>
                <th className="num">Exit</th>
                <th className="num">Tool calls</th>
                <th>Label</th>
                <th>Started</th>
                <th aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {(runs ?? []).map((run) => {
                const open = openRunId === run.id;
                const finished = run.status === "success" || run.status === "error";
                const recordingId = golden.byRun.get(run.id);
                return (
                  <RunRow
                    key={run.id}
                    run={run}
                    open={open}
                    onToggle={() => setOpenRunId(open ? null : run.id)}
                    action={
                      recordingId ? (
                        <span className="agents-inline">
                          <span className="settings-chip">golden</span>
                          {canWrite && (
                            <button type="button" className="pg-btn small ghost" disabled={saving === run.id} onClick={() => void unsave(run, recordingId)}>
                              Remove golden
                            </button>
                          )}
                        </span>
                      ) : canWrite && run.kind === "record" && finished && run.cassetteId ? (
                        <button type="button" className="pg-btn small" disabled={saving === run.id} onClick={() => void save(run)}>
                          Save as golden
                        </button>
                      ) : null
                    }
                  />
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function RunRow({ run, open, onToggle, action }: { run: AgentRun; open: boolean; onToggle: () => void; action: React.ReactNode }) {
  return (
    <>
      <tr className={open ? "agents-run-row is-open" : "agents-run-row"}>
        <td>
          <button type="button" className="agents-link" aria-expanded={open} onClick={onToggle}>
            {run.id}
          </button>
        </td>
        <td>{run.kind}</td>
        <td>
          <span className="agents-inline">
            <span className="status-pill" data-status={pillStatus(run.status)}>
              {run.status}
            </span>
            {run.truncated && (
              <span className="settings-chip agents-chip-warn" title="The recording reached its size or call limit; later calls were not recorded.">
                truncated
              </span>
            )}
          </span>
        </td>
        <td className="num">{run.exitCode ?? "—"}</td>
        <td className="num">{run.toolCalls}</td>
        <td>{run.label ?? "—"}</td>
        <td>{when(run.startedAt)}</td>
        <td>{action}</td>
      </tr>
      {open && (
        <tr className="agents-run-detail">
          <td colSpan={8}>
            <RunDetail run={run} />
          </td>
        </tr>
      )}
    </>
  );
}

function RunDetail({ run }: { run: AgentRun }) {
  const [calls, setCalls] = useState<AgentRunToolCallView[] | null>(null);
  const [detail, setDetail] = useState<AgentRunDetail | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    fetchAgentRunToolCalls(run.id)
      .then((result) => live && setCalls(result.items))
      .catch((err) => live && setLoadError(formatError(err)));
    fetchAgentRun(run.id)
      .then((result) => live && setDetail(result))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [run.id]);
  const hasBodies = detail && !detail.bodiesHidden && (detail.input != null || detail.output != null);
  return (
    <div className="agents-timeline-wrap">
      {run.error && <p className="agents-run-error">{run.error}</p>}
      {loadError && <div className="settings-error">{loadError}</div>}
      {calls && calls.length === 0 && <p className="page-hint">This run called no tools.</p>}
      {calls && calls.length > 0 && (
        <ol className="agents-timeline" aria-label="Tool calls in order">
          {calls.map((call) => (
            <li key={call.id} className={call.replayMiss ? "is-miss" : call.ok ? "is-ok" : "is-error"}>
              <span className="agents-timeline-name">
                {call.serverLabel ?? call.server}/{call.toolName}
              </span>
              <span className="agents-timeline-meta">
                {call.durationMs === null ? "—" : `${call.durationMs} ms`}
                {call.replayMiss ? " · not on the golden run" : !call.ok && call.error ? ` · ${call.error}` : ""}
              </span>
            </li>
          ))}
        </ol>
      )}
      {detail?.bodiesHidden && <p className="settings-help">Input and output are shown to people who can edit in this project.</p>}
      {hasBodies && (
        <div className="agents-bodies">
          <div>
            <span className="agents-subhead">Input</span>
            {detail.input != null ? <pre className="agents-body" aria-label="Run input">{bodyText(detail.input)}</pre> : <p className="settings-help">None.</p>}
          </div>
          <div>
            <span className="agents-subhead">Output</span>
            {detail.output != null ? <pre className="agents-body" aria-label="Run output">{bodyText(detail.output)}</pre> : <p className="settings-help">None.</p>}
          </div>
        </div>
      )}
    </div>
  );
}

function AgentGoldenSets({
  agent,
  canWrite,
  onGoldenChanged,
  onOpenTab
}: {
  agent: ExternalAgent;
  canWrite: boolean;
  onGoldenChanged: () => Promise<void>;
  onOpenTab: (tab: AgentTab) => void;
}) {
  const [sets, setSets] = useState<AgentGoldenSet[] | null>(null);
  const [setId, setSetId] = useState<string | null>(null);
  const [detail, setDetail] = useState<AgentGoldenSetDetail | null>(null);
  const [jobs, setJobs] = useState<EvalRunView[]>([]);
  const [jobId, setJobId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const setPickerId = useId();

  const loadSets = useCallback(async () => {
    try {
      const result = await fetchAgentGoldenSets(agent.id);
      setSets(result.items);
      setSetId((current) => (current && result.items.some((item) => item.id === current) ? current : (result.items[0]?.id ?? null)));
    } catch (err) {
      setError(formatError(err));
      setSets([]);
    }
  }, [agent.id]);

  useEffect(() => {
    void loadSets();
  }, [loadSets]);

  const loadSet = useCallback(async (id: string) => {
    try {
      const [set, jobList] = await Promise.all([fetchAgentGoldenSet(id), fetchAgentReplayJobs(agent.id, id)]);
      setDetail(set);
      setJobs(jobList.items);
    } catch (err) {
      setError(formatError(err));
    }
  }, [agent.id]);

  useEffect(() => {
    setDetail(null);
    setJobId(null);
    if (setId) void loadSet(setId);
  }, [setId, loadSet]);

  // Jobs started from CI finish on their own: follow them while any is queued or running, backing off, and pause
  // while the page is hidden.
  const following = jobs.some((job) => job.status === "queued" || job.status === "running");
  useEffect(() => {
    if (!setId || !following) return;
    let stopped = false;
    let inFlight = false;
    let delay = JOB_POLL_START_MS;
    let timer: number | undefined;
    const tick = async () => {
      if (stopped || inFlight || document.hidden) return;
      inFlight = true;
      try {
        const result = await inBackground(() => fetchAgentReplayJobs(agent.id, setId));
        if (!stopped) setJobs(result.items);
      } catch {
        // The next tick tries again.
      } finally {
        inFlight = false;
      }
      delay = Math.min(delay * 2, JOB_POLL_MAX_MS);
      if (!stopped) timer = window.setTimeout(() => void tick(), delay);
    };
    const onVisible = () => {
      if (document.hidden || stopped) return;
      window.clearTimeout(timer);
      void tick();
    };
    timer = window.setTimeout(() => void tick(), delay);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [agent.id, setId, following]);

  const removeCase = async (caseId: string, caseName: string) => {
    if (!detail || !window.confirm(`Remove "${caseName}" from this golden set? Its golden run stays.`)) return;
    setBusy(caseId);
    setError(null);
    try {
      await removeAgentGoldenSetCase(detail.id, caseId);
      await Promise.all([loadSet(detail.id), loadSets()]);
    } catch (err) {
      setError(formatError(err));
    } finally {
      setBusy(null);
    }
  };

  const removeSet = async () => {
    if (!detail || !window.confirm(`Delete the golden set "${detail.name}" and its replay jobs? Its golden runs stay.`)) return;
    setBusy("set");
    setError(null);
    try {
      await deleteAgentGoldenSet(detail.id);
      setSetId(null);
      await Promise.all([loadSets(), onGoldenChanged()]);
    } catch (err) {
      setError(formatError(err));
    } finally {
      setBusy(null);
    }
  };

  if (sets !== null && sets.length === 0 && !error) {
    return (
      <div className="page-empty compact agents-empty-inline">
        <p>No golden sets yet. Open the Runs tab and choose Save as golden on a finished run.</p>
        <button type="button" className="pg-btn" onClick={() => onOpenTab("runs")}>
          Go to runs
        </button>
      </div>
    );
  }

  return (
    <div className="agents-section">
      {error && <div className="settings-error">{error}</div>}
      <div className="agents-inline agents-set-bar">
        <label className="agents-field" htmlFor={setPickerId}>
          <span>Golden set</span>
        </label>
        <select id={setPickerId} className="cfg-input" value={setId ?? ""} onChange={(event) => setSetId(event.target.value)}>
          {(sets ?? []).map((set) => (
            <option key={set.id} value={set.id}>
              {set.name} ({plural(set.cases, "case")})
            </option>
          ))}
        </select>
        {canWrite && detail && (
          <button type="button" className="pg-btn small danger ghost" disabled={busy === "set"} onClick={() => void removeSet()}>
            Delete set
          </button>
        )}
      </div>
      {detail && (
        <>
          <h4 className="agents-subhead">Cases</h4>
          {detail.items.length === 0 ? (
            <p className="page-hint">This set has no cases. Save a run as golden to add one.</p>
          ) : (
            <ul className="agents-cases" aria-label="Cases">
              {detail.items.map((item) => (
                <li key={item.id}>
                  <div className="agents-client-head">
                    <span className="agents-case-name">{item.name}</span>
                    {canWrite && (
                      <button type="button" className="pg-btn small ghost" disabled={busy === item.id} onClick={() => void removeCase(item.id, item.name)} aria-label={`Remove case ${item.name}`}>
                        Remove
                      </button>
                    )}
                  </div>
                  <span className="agents-mono">{item.toolSequence.length > 0 ? item.toolSequence.map((entry) => agentToolLabel(entry, item.serverLabels)).join(" → ") : "no tool calls"}</span>
                </li>
              ))}
            </ul>
          )}
          <h4 className="agents-subhead">Replay jobs</h4>
          {jobs.length === 0 ? (
            <div className="agents-section">
              <p className="page-hint">No replay jobs yet. Replay this set from CI:</p>
              <CommandLine
                label="Replay this set"
                command={agentCiCommands(apiOrigin(), { agentId: agent.id, setId: detail.id, clientId: agent.clients.length > 1 ? agent.clients[0]!.clientId : null }).replay}
              />
              <div>
                <button type="button" className="pg-btn small" onClick={() => onOpenTab("ci")}>
                  More in Run in CI
                </button>
              </div>
            </div>
          ) : (
            <div className="mcp-table-scroll">
              <table className="settings-table">
                <thead>
                  <tr>
                    <th>Job</th>
                    <th>Status</th>
                    <th className="num">Pass</th>
                    <th className="num">Fail</th>
                    <th className="num">Inconclusive</th>
                    <th>Started</th>
                  </tr>
                </thead>
                <tbody>
                  {jobs.map((job) => (
                    <tr key={job.id}>
                      <td>
                        <button type="button" className="agents-link" aria-expanded={jobId === job.id} onClick={() => setJobId(jobId === job.id ? null : job.id)}>
                          {job.id}
                        </button>
                      </td>
                      <td>
                        <span className="status-pill" data-status={pillStatus(job.status)}>
                          {job.status}
                        </span>
                      </td>
                      <td className="num">{job.summary?.pass ?? "—"}</td>
                      <td className="num">{job.summary?.fail ?? "—"}</td>
                      <td className="num">{job.summary?.error ?? "—"}</td>
                      <td>{when(job.startedAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {/* A job that changes status shows its results again. */}
          {jobId && <JobResults key={`${jobId}:${jobs.find((job) => job.id === jobId)?.status ?? ""}`} jobId={jobId} />}
        </>
      )}
    </div>
  );
}

function JobResults({ jobId }: { jobId: string }) {
  const [results, setResults] = useState<AgentJobCaseResult[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    fetchAgentReplayJob(jobId)
      .then((result) => setResults(result.run.results))
      .catch((err) => setError(formatError(err)));
  }, [jobId]);
  if (error) return <div className="settings-error">{error}</div>;
  if (!results) return null;
  if (results.length === 0) return <p className="page-hint">This job has no case results yet.</p>;
  return (
    <ul className="agents-results" aria-label="Case results">
      {results.map((result) => {
        const attempts = result.agent?.attempts ?? [];
        const last = attempts[attempts.length - 1];
        const labels = result.agent?.serverLabels ?? null;
        const goldenRaw = result.agent?.goldenToolSequence ?? [];
        const golden = goldenRaw.map((entry) => agentToolLabel(entry, labels));
        const lastSequence = last ? last.toolSequence.map((entry) => agentToolLabel(entry, labels)) : [];
        const diff = last ? describeAgentToolSequenceDiff(goldenRaw, last.toolSequence, labels) : "";
        return (
          <li key={result.id}>
            <div className="agents-result-head">
              <span className="status-pill" data-status={pillStatus(result.status)}>
                {VERDICT_LABEL[result.status] ?? result.status}
              </span>
              <span className="agents-case-name">{result.fixtureName ?? result.fixtureId}</span>
            </div>
            {result.error && <p className="agents-run-error">{result.error}</p>}
            {diff && <p className="agents-diff-text">{diff}</p>}
            {(result.score?.details ?? [])
              // The diff line above already says how the tool calls differ.
              .filter((detail) => !detail.pass && !(diff && detail.type === "tool_sequence"))
              .map((detail) => (
                <p key={detail.type} className="page-hint">
                  {detail.type}: {detail.reason}
                </p>
              ))}
            {diff && last && (
              <dl className="agents-diff">
                <dt>Golden run</dt>
                <dd className="agents-mono">{golden.join(" → ") || "no tool calls"}</dd>
                <dt>This run</dt>
                <dd className="agents-mono">{lastSequence.join(" → ") || "no tool calls"}</dd>
              </dl>
            )}
          </li>
        );
      })}
    </ul>
  );
}
