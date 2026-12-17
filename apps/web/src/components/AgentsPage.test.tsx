import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentRun, ExternalAgent } from "@ai-orchestrator/shared";
import * as api from "../lib/api";
import { AgentsPage } from "./AgentsPage";

vi.mock("../lib/api", async () => {
  const actual = await vi.importActual<typeof import("../lib/api")>("../lib/api");
  return {
    ...actual,
    fetchAgents: vi.fn(),
    fetchAgentRuns: vi.fn(),
    fetchAgentGoldenRuns: vi.fn(),
    fetchAgentRunToolCalls: vi.fn(),
    saveAgentRunAsGolden: vi.fn(),
    fetchAgentGoldenSets: vi.fn(),
    fetchAgentGoldenSet: vi.fn(),
    fetchAgentReplayJobs: vi.fn(),
    fetchAgentReplayJob: vi.fn()
  };
});

const mocked = vi.mocked(api);

const agent: ExternalAgent = { id: "agt_1", name: "Support bot", description: null, projectId: "default", createdBy: null, createdAt: "", updatedAt: "", clients: [] };

function run(id: string, extra: Partial<AgentRun> = {}): AgentRun {
  return {
    id,
    agentId: "agt_1",
    clientId: "cl_1",
    kind: "record",
    status: "success",
    label: null,
    replayJobId: null,
    replayCaseId: null,
    replayRecordingId: null,
    cassetteId: "cas_1",
    exitCode: 0,
    error: null,
    toolCalls: 2,
    modelCalls: 0,
    costUsd: null,
    truncated: false,
    startedAt: "2026-12-17T10:00:00Z",
    endedAt: "2026-12-17T10:00:05Z",
    lastSeenAt: null,
    createdBy: null,
    ...extra
  };
}

beforeEach(() => {
  mocked.fetchAgents.mockResolvedValue({ items: [agent] });
  mocked.fetchAgentRuns.mockResolvedValue({ items: [run("arun_1"), run("arun_2", { status: "running", exitCode: null, endedAt: null })], total: 2 });
  mocked.fetchAgentGoldenRuns.mockResolvedValue({ items: [], total: 0, canWrite: true });
  mocked.fetchAgentRunToolCalls.mockResolvedValue({
    items: [
      { id: "c1", server: "mcp_1", serverLabel: "CRM", toolName: "lookup_customer", startedAt: "", durationMs: 4, ok: true, error: null, replayMiss: false },
      { id: "c2", server: "billing", serverLabel: null, toolName: "refund", startedAt: "", durationMs: 7, ok: false, error: "replay_miss: no answer", replayMiss: true }
    ]
  });
  mocked.saveAgentRunAsGolden.mockResolvedValue({ recordingId: "rec_1", caseId: "fix_1", setCreated: true, set: { id: "ds_1", agentId: "agt_1", name: "Golden runs", description: null, cases: 1, createdBy: null, createdAt: "" } });
  mocked.fetchAgentGoldenSets.mockResolvedValue({ items: [{ id: "ds_1", agentId: "agt_1", name: "Golden runs", description: null, cases: 1, createdBy: null, createdAt: "" }] });
  mocked.fetchAgentGoldenSet.mockResolvedValue({
    id: "ds_1",
    agentId: "agt_1",
    name: "Golden runs",
    description: null,
    cases: 1,
    createdBy: null,
    createdAt: "",
    items: [{ id: "fix_1", name: "Refund", recordingId: "rec_1", toolSequence: ["mcp_1/lookup_customer", "billing/refund"], serverLabels: { mcp_1: "CRM" }, sourceRunId: "arun_1", sourceStatus: "success", scorers: null, createdAt: "" }]
  });
  mocked.fetchAgentReplayJobs.mockResolvedValue({
    items: [{ id: "job_1", kind: "replay", status: "completed", summary: { total: 1, pass: 0, fail: 1, error: 0 }, startedAt: "2026-12-17T11:00:00Z" } as unknown as api.EvalRunView]
  });
  mocked.fetchAgentReplayJob.mockResolvedValue({
    run: {
      id: "job_1",
      results: [
        {
          id: "res_1",
          fixtureId: "fix_1",
          fixtureName: "Refund",
          status: "fail",
          error: null,
          score: { pass: false, details: [{ type: "tool_sequence", pass: false, score: 0, reason: "the tool calls differ" }] },
          agent: { kind: "agent", goldenToolSequence: ["mcp_1/lookup_customer", "billing/refund"], serverLabels: { mcp_1: "CRM" }, attempts: [{ runId: "arun_9", runStatus: "success", status: "fail", exitCode: 0, toolSequence: ["billing/refund", "mcp_1/lookup_customer"], misses: 0, reasons: [], durationMs: 5, costUsd: null }] }
        }
      ]
    } as unknown as Awaited<ReturnType<typeof api.fetchAgentReplayJob>>["run"]
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("AgentsPage", () => {
  it("lists runs, shows a run's tool calls in order and saves a finished record run as golden", async () => {
    render(<AgentsPage canBuild />);
    expect(await screen.findByText("arun_1")).toBeTruthy();
    const rows = screen.getAllByRole("row");
    // Only the finished record run with a cassette can be saved.
    expect(screen.getAllByRole("button", { name: "Save as golden" })).toHaveLength(1);
    expect(within(rows[2]!).queryByRole("button", { name: "Save as golden" })).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "arun_1" }));
    const timeline = await screen.findByRole("list", { name: "Tool calls in order" });
    const steps = within(timeline).getAllByRole("listitem");
    // Servers by their display name when known.
    expect(steps.map((step) => step.textContent)).toEqual(["CRM/lookup_customer4 ms", "billing/refund7 ms · not on the golden run"]);

    await userEvent.click(screen.getByRole("button", { name: "Save as golden" }));
    await waitFor(() => expect(mocked.saveAgentRunAsGolden).toHaveBeenCalledWith("arun_1", {}));
    expect(await screen.findByRole("status")).toHaveProperty("textContent", 'Saved as a golden run in "Golden runs" (1 case).');
    expect(screen.getByText("golden")).toBeTruthy();
  });

  it("viewers, and builders without write access to the agent's project, see no save button", async () => {
    render(<AgentsPage canBuild={false} />);
    expect(await screen.findByText("arun_1")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Save as golden" })).toBeNull();
    cleanup();
    mocked.fetchAgentGoldenRuns.mockResolvedValue({ items: [], total: 0, canWrite: false });
    render(<AgentsPage canBuild />);
    expect(await screen.findByText("arun_1")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Save as golden" })).toBeNull();
  });

  it("a failed run is saved only after a confirm, with allowFailed", async () => {
    mocked.fetchAgentRuns.mockResolvedValue({ items: [run("arun_f", { status: "error", exitCode: 2 })], total: 1 });
    const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
    render(<AgentsPage canBuild />);
    await userEvent.click(await screen.findByRole("button", { name: "Save as golden" }));
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining("This run failed (exit code 2)"));
    expect(mocked.saveAgentRunAsGolden).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Save as golden" }));
    await waitFor(() => expect(mocked.saveAgentRunAsGolden).toHaveBeenCalledWith("arun_f", { allowFailed: true }));
    confirm.mockRestore();
  });

  it("shows golden sets, their cases and a replay job's case results with the tool call diff", async () => {
    render(<AgentsPage canBuild />);
    await userEvent.click(await screen.findByRole("tab", { name: "Golden sets" }));
    expect(await screen.findByText("CRM/lookup_customer → billing/refund")).toBeTruthy();
    expect(mocked.fetchAgentReplayJobs).toHaveBeenCalledWith("agt_1", "ds_1");
    await userEvent.click(await screen.findByRole("button", { name: "job_1" }));
    const results = await screen.findByRole("list", { name: "Case results" });
    expect(within(results).getByText("tool_sequence: the tool calls differ")).toBeTruthy();
    expect(within(results).getByText("billing/refund → CRM/lookup_customer")).toBeTruthy();
  });

  it("filters agents to the active project and explains the empty state", async () => {
    render(<AgentsPage canBuild activeProjectId="proj-x" />);
    expect(await screen.findByText(/No agents yet/)).toBeTruthy();
  });
});
