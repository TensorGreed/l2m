/**
 * v86 — Agents: agents that run outside L2M and call their tools through the MCP gateway. Pick an agent to see its
 * runs (each with its tool calls in order), save a finished record run as a golden run, and see its golden sets with
 * the results of their replay jobs. Runs are made with `l2m agent record` and `l2m agent replay`.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { agentToolLabel } from "@ai-orchestrator/shared";
import {
  ApiError,
  fetchAgentGoldenRuns,
  fetchAgentGoldenSet,
  fetchAgentGoldenSets,
  fetchAgentReplayJob,
  fetchAgentReplayJobs,
  fetchAgentRunToolCalls,
  fetchAgentRuns,
  fetchAgents,
  saveAgentRunAsGolden,
  type AgentGoldenSet,
  type AgentGoldenSetDetail,
  type AgentJobCaseResult,
  type AgentRun,
  type AgentRunToolCallView,
  type EvalRunView,
  type ExternalAgent
} from "../lib/api";

function formatError(err: unknown): string {
  if (err instanceof ApiError) return err.message;
  if (err instanceof Error) return err.message;
  return "Unexpected error";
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

export interface AgentsPageProps {
  /** The caller's role may build (admin, builder); saving a golden run also needs write access to the agent's project. */
  canBuild: boolean;
  activeProjectId?: string | null;
}

export function AgentsPage({ canBuild, activeProjectId }: AgentsPageProps) {
  const [agents, setAgents] = useState<ExternalAgent[]>([]);
  const [agentId, setAgentId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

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

  return (
    <section className="agents-page page-pane" aria-busy={loading}>
      <header className="page-head">
        <div className="page-head-copy">
          <h2 className="page-title">Agents</h2>
          <p className="page-sub">
            Agents that run outside L2M and call their tools through the MCP gateway. Record a run with <code>l2m agent record</code>, save it as a golden
            run, then check changes with <code>l2m agent replay</code>.
          </p>
        </div>
        <div className="page-actions">
          <button type="button" className="pg-btn" onClick={() => void refresh()} disabled={loading}>
            Refresh
          </button>
        </div>
      </header>

      {error && <div className="settings-error">{error}</div>}

      {!loading && shown.length === 0 ? (
        <div className="page-empty">No agents yet. Create one with POST /api/agents, link a gateway client, then record a run with l2m agent record.</div>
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
                  {agent.projectId} · {agent.clients.length} client{agent.clients.length === 1 ? "" : "s"}
                </span>
              </button>
            ))}
          </nav>
          {selected && <AgentDetail key={selected.id} agent={selected} canBuild={canBuild} />}
        </div>
      )}
    </section>
  );
}

function AgentDetail({ agent, canBuild }: { agent: ExternalAgent; canBuild: boolean }) {
  const [tab, setTab] = useState<"runs" | "golden">("runs");
  return (
    <div className="agents-detail">
      <div className="agents-detail-head">
        <div>
          <h3 className="agents-detail-title">{agent.name}</h3>
          {agent.description && <p className="page-hint">{agent.description}</p>}
          <p className="agents-mono">{agent.id}</p>
        </div>
        <div className="agents-tabs" role="tablist" aria-label="Agent views">
          <button type="button" role="tab" aria-selected={tab === "runs"} className={tab === "runs" ? "agents-tab is-active" : "agents-tab"} onClick={() => setTab("runs")}>
            Runs
          </button>
          <button type="button" role="tab" aria-selected={tab === "golden"} className={tab === "golden" ? "agents-tab is-active" : "agents-tab"} onClick={() => setTab("golden")}>
            Golden sets
          </button>
        </div>
      </div>
      {tab === "runs" ? <AgentRuns agent={agent} canBuild={canBuild} /> : <AgentGoldenSets agent={agent} />}
    </div>
  );
}

function AgentRuns({ agent, canBuild }: { agent: ExternalAgent; canBuild: boolean }) {
  const [runs, setRuns] = useState<AgentRun[]>([]);
  const [golden, setGolden] = useState<Set<string>>(new Set());
  const [openRunId, setOpenRunId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [saving, setSaving] = useState<string | null>(null);
  const [canWrite, setCanWrite] = useState(false);

  const load = useCallback(async () => {
    setError(null);
    try {
      const [runList, goldenRuns] = await Promise.all([fetchAgentRuns(agent.id, { limit: 100 }), fetchAgentGoldenRuns(agent.id)]);
      setRuns(runList.items);
      setCanWrite(goldenRuns.canWrite === true);
      setGolden(new Set(goldenRuns.items.map((item) => item.sourceExecutionId).filter((id): id is string => Boolean(id))));
    } catch (err) {
      setError(formatError(err));
    }
  }, [agent.id]);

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
      setNotice(`Saved as a golden run in "${saved.set.name}" (${saved.set.cases} case${saved.set.cases === 1 ? "" : "s"}).`);
      setGolden((current) => new Set([...current, run.id]));
    } catch (err) {
      setError(formatError(err));
    } finally {
      setSaving(null);
    }
  };

  if (runs.length === 0 && !error) return <div className="page-empty compact">No runs yet. Record one with: l2m agent record --agent {agent.id} -- &lt;your command&gt;</div>;

  return (
    <div className="agents-section">
      {error && <div className="settings-error">{error}</div>}
      {notice && (
        <div className="agents-notice" role="status">
          {notice}
        </div>
      )}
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
            {runs.map((run) => {
              const open = openRunId === run.id;
              const finished = run.status === "success" || run.status === "error";
              const isGolden = golden.has(run.id);
              return (
                <RunRow
                  key={run.id}
                  run={run}
                  open={open}
                  onToggle={() => setOpenRunId(open ? null : run.id)}
                  action={
                    isGolden ? (
                      <span className="settings-chip">golden</span>
                    ) : canBuild && canWrite && run.kind === "record" && finished && run.cassetteId ? (
                      <button type="button" className="pg-btn" disabled={saving === run.id} onClick={() => void save(run)}>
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
          <span className="status-pill" data-status={pillStatus(run.status)}>
            {run.status}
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
            <ToolTimeline runId={run.id} error={run.error} />
          </td>
        </tr>
      )}
    </>
  );
}

function ToolTimeline({ runId, error }: { runId: string; error: string | null }) {
  const [calls, setCalls] = useState<AgentRunToolCallView[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    fetchAgentRunToolCalls(runId)
      .then((result) => live && setCalls(result.items))
      .catch((err) => live && setLoadError(formatError(err)));
    return () => {
      live = false;
    };
  }, [runId]);
  return (
    <div className="agents-timeline-wrap">
      {error && <p className="agents-run-error">{error}</p>}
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
    </div>
  );
}

function AgentGoldenSets({ agent }: { agent: ExternalAgent }) {
  const [sets, setSets] = useState<AgentGoldenSet[]>([]);
  const [setId, setSetId] = useState<string | null>(null);
  const [detail, setDetail] = useState<AgentGoldenSetDetail | null>(null);
  const [jobs, setJobs] = useState<EvalRunView[]>([]);
  const [jobId, setJobId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    fetchAgentGoldenSets(agent.id)
      .then((result) => {
        setSets(result.items);
        setSetId((current) => current ?? result.items[0]?.id ?? null);
      })
      .catch((err) => setError(formatError(err)));
  }, [agent.id]);

  useEffect(() => {
    if (!setId) return;
    setDetail(null);
    setJobId(null);
    Promise.all([fetchAgentGoldenSet(setId), fetchAgentReplayJobs(agent.id, setId)])
      .then(([set, jobList]) => {
        setDetail(set);
        setJobs(jobList.items);
      })
      .catch((err) => setError(formatError(err)));
  }, [agent.id, setId]);

  if (sets.length === 0 && !error) return <div className="page-empty compact">No golden sets yet. Save a finished record run as golden from the Runs tab.</div>;

  return (
    <div className="agents-section">
      {error && <div className="settings-error">{error}</div>}
      <label className="agents-field">
        <span>Golden set</span>
        <select value={setId ?? ""} onChange={(event) => setSetId(event.target.value)}>
          {sets.map((set) => (
            <option key={set.id} value={set.id}>
              {set.name} ({set.cases})
            </option>
          ))}
        </select>
      </label>
      {detail && (
        <>
          <p className="page-hint">
            Replay it with: <code>l2m agent replay --set {detail.id} -- &lt;your command&gt;</code>
          </p>
          <h4 className="agents-subhead">Cases</h4>
          <ul className="agents-cases">
            {detail.items.map((item) => (
              <li key={item.id}>
                <span className="agents-case-name">{item.name}</span>
                <span className="agents-mono">{item.toolSequence.length > 0 ? item.toolSequence.map((entry) => agentToolLabel(entry, item.serverLabels)).join(" → ") : "no tool calls"}</span>
              </li>
            ))}
          </ul>
          <h4 className="agents-subhead">Replay jobs</h4>
          {jobs.length === 0 ? (
            <p className="page-hint">No replay jobs yet.</p>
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
          {jobId && <JobResults key={jobId} jobId={jobId} />}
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
  return (
    <ul className="agents-results" aria-label="Case results">
      {results.map((result) => {
        const attempts = result.agent?.attempts ?? [];
        const last = attempts[attempts.length - 1];
        const labels = result.agent?.serverLabels ?? null;
        const golden = (result.agent?.goldenToolSequence ?? []).map((entry) => agentToolLabel(entry, labels));
        const lastSequence = last ? last.toolSequence.map((entry) => agentToolLabel(entry, labels)) : [];
        const differs = last ? lastSequence.join(",") !== golden.join(",") : false;
        return (
          <li key={result.id}>
            <div className="agents-result-head">
              <span className="status-pill" data-status={pillStatus(result.status)}>
                {VERDICT_LABEL[result.status] ?? result.status}
              </span>
              <span className="agents-case-name">{result.fixtureName ?? result.fixtureId}</span>
            </div>
            {result.error && <p className="agents-run-error">{result.error}</p>}
            {(result.score?.details ?? [])
              .filter((detail) => !detail.pass)
              .map((detail) => (
                <p key={detail.type} className="page-hint">
                  {detail.type}: {detail.reason}
                </p>
              ))}
            {differs && last && (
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
