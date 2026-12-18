import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { describeAgentToolSequenceDiff, type AgentRun, type ExternalAgent } from "@ai-orchestrator/shared";
import * as api from "../lib/api";
import { AgentsPage, explainDeleteError } from "./AgentsPage";
import { RECORD_RUNS_HELP, explainLinkError } from "./AgentClientsPanel";
import { agentCiCommands } from "./AgentCiPanel";

vi.mock("../lib/api", async () => {
  const actual = await vi.importActual<typeof import("../lib/api")>("../lib/api");
  return {
    ...actual,
    fetchAgents: vi.fn(),
    createAgent: vi.fn(),
    updateAgent: vi.fn(),
    deleteAgent: vi.fn(),
    fetchAgentLinkableClients: vi.fn(),
    linkAgentClient: vi.fn(),
    unlinkAgentClient: vi.fn(),
    fetchAgentRuns: vi.fn(),
    fetchAgentRun: vi.fn(),
    fetchAgentGoldenRuns: vi.fn(),
    fetchAgentRunToolCalls: vi.fn(),
    saveAgentRunAsGolden: vi.fn(),
    deleteAgentGoldenRun: vi.fn(),
    fetchAgentGoldenSets: vi.fn(),
    fetchAgentGoldenSet: vi.fn(),
    deleteAgentGoldenSet: vi.fn(),
    removeAgentGoldenSetCase: vi.fn(),
    fetchAgentReplayJobs: vi.fn(),
    fetchAgentReplayJob: vi.fn(),
    fetchAgentToolsets: vi.fn()
  };
});

const mocked = vi.mocked(api);

const link = { agentId: "agt_1", clientId: "cl_1", clientName: "CI client", recordRuns: false, createdBy: null, createdAt: "", updatedAt: "" };
const agent: ExternalAgent = { id: "agt_1", name: "Support bot", description: null, projectId: "default", createdBy: null, createdAt: "", updatedAt: "", clients: [link] };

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

const goldenSet = { id: "ds_1", agentId: "agt_1", name: "Golden runs", description: null, cases: 1, createdBy: null, createdAt: "" };

beforeEach(() => {
  mocked.fetchAgents.mockResolvedValue({ items: [agent] });
  mocked.fetchAgentRuns.mockResolvedValue({ items: [run("arun_1"), run("arun_2", { status: "running", exitCode: null, endedAt: null })], total: 2 });
  mocked.fetchAgentRun.mockImplementation(async (id: string) => ({ ...run(id), input: { task: "refund order 7" }, output: "Refunded.", bodiesHidden: false }));
  mocked.fetchAgentGoldenRuns.mockResolvedValue({ items: [], total: 0, canWrite: true });
  mocked.fetchAgentRunToolCalls.mockResolvedValue({
    items: [
      { id: "c1", server: "mcp_1", serverLabel: "CRM", toolName: "lookup_customer", startedAt: "", durationMs: 4, ok: true, error: null, replayMiss: false },
      { id: "c2", server: "billing", serverLabel: null, toolName: "refund", startedAt: "", durationMs: 7, ok: false, error: "replay_miss: no answer", replayMiss: true }
    ]
  });
  mocked.saveAgentRunAsGolden.mockResolvedValue({ recordingId: "rec_1", caseId: "fix_1", setCreated: true, set: goldenSet });
  mocked.fetchAgentLinkableClients.mockResolvedValue({
    items: [
      { id: "cl_2", name: "Laptop", linkedElsewhere: false, linkedAgentId: null, usable: true },
      { id: "cl_3", name: "Prod", linkedElsewhere: true, linkedAgentId: null, usable: true }
    ]
  });
  mocked.fetchAgentGoldenSets.mockResolvedValue({ items: [goldenSet] });
  mocked.fetchAgentToolsets.mockResolvedValue({ clientId: "cl_1", toolsets: [{ id: "ts_1", slug: "support", name: "Support" }] });
  mocked.fetchAgentGoldenSet.mockResolvedValue({
    ...goldenSet,
    items: [{ id: "fix_1", name: "Refund", recordingId: "rec_1", toolSequence: ["mcp_1/lookup_customer", "billing/refund"], serverLabels: { mcp_1: "CRM" }, sourceRunId: "arun_1", sourceStatus: "success", scorers: null, createdAt: "" }]
  });
  mocked.fetchAgentReplayJobs.mockResolvedValue({
    items: [{ id: "job_1", kind: "replay", status: "completed", summary: { total: 3, pass: 1, fail: 1, error: 1 }, startedAt: "2026-12-17T11:00:00Z" } as unknown as api.EvalRunView]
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
  vi.restoreAllMocks();
});

describe("AgentsPage: runs", () => {
  it("lists runs, shows a run's tool calls, input and output, and saves a finished record run as golden", async () => {
    mocked.fetchAgentGoldenRuns
      .mockResolvedValueOnce({ items: [], total: 0, canWrite: true })
      .mockResolvedValue({ items: [{ id: "rec_1", sourceExecutionId: "arun_1" } as never], total: 1, canWrite: true });
    render(<AgentsPage canBuild />);
    expect(await screen.findByText("arun_1")).toBeTruthy();
    const rows = screen.getAllByRole("row");
    // Only the finished record run with a cassette can be saved.
    expect(await screen.findAllByRole("button", { name: "Save as golden" })).toHaveLength(1);
    expect(within(rows[2]!).queryByRole("button", { name: "Save as golden" })).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "arun_1" }));
    const timeline = await screen.findByRole("list", { name: "Tool calls in order" });
    const steps = within(timeline).getAllByRole("listitem");
    // Servers by their display name when known.
    expect(steps.map((step) => step.textContent)).toEqual(["CRM/lookup_customer4 ms", "billing/refund7 ms · not on the golden run"]);
    expect((await screen.findByLabelText("Run input")).textContent).toContain('"task": "refund order 7"');
    expect(screen.getByLabelText("Run output").textContent).toBe("Refunded.");

    await userEvent.click(screen.getByRole("button", { name: "Save as golden" }));
    await waitFor(() => expect(mocked.saveAgentRunAsGolden).toHaveBeenCalledWith("arun_1", {}));
    expect(await screen.findByRole("status")).toHaveProperty("textContent", 'Saved as a golden run in "Golden runs" (1 case).');
    expect(await screen.findByText("golden")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Remove golden" })).toBeTruthy();
  });

  it("filters by kind and status, and marks a truncated run", async () => {
    mocked.fetchAgentRuns.mockResolvedValue({ items: [run("arun_t", { truncated: true })], total: 1 });
    render(<AgentsPage canBuild />);
    expect(await screen.findByText("truncated")).toBeTruthy();
    await userEvent.selectOptions(screen.getByRole("combobox", { name: "Kind" }), "replay");
    await waitFor(() => expect(mocked.fetchAgentRuns).toHaveBeenLastCalledWith("agt_1", { limit: 100, kind: "replay" }));
    await userEvent.selectOptions(screen.getByRole("combobox", { name: "Status" }), "error");
    await waitFor(() => expect(mocked.fetchAgentRuns).toHaveBeenLastCalledWith("agt_1", { limit: 100, kind: "replay", status: "error" }));
    mocked.fetchAgentRuns.mockResolvedValue({ items: [], total: 0 });
    await userEvent.selectOptions(screen.getByRole("combobox", { name: "Status" }), "expired");
    expect(await screen.findByText("No runs match these filters.")).toBeTruthy();
  });

  it("viewers see runs without write controls, and without input and output", async () => {
    mocked.fetchAgentGoldenRuns.mockResolvedValue({ items: [], total: 0, canWrite: false });
    mocked.fetchAgentRun.mockImplementation(async (id: string) => ({ ...run(id), input: null, output: null, bodiesHidden: true }));
    render(<AgentsPage canBuild={false} />);
    expect(await screen.findByText("arun_1")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Save as golden" })).toBeNull();
    expect(screen.queryByRole("button", { name: "New agent" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Delete" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "arun_1" }));
    expect(await screen.findByText("Input and output are shown to people who can edit in this project.")).toBeTruthy();
    await userEvent.click(screen.getByRole("tab", { name: "Clients" }));
    const toggle = await screen.findByRole("switch", { name: "Record runs" });
    expect((toggle as HTMLInputElement).disabled).toBe(true);
    expect(screen.queryByRole("button", { name: "Unlink" })).toBeNull();
    expect(mocked.fetchAgentLinkableClients).not.toHaveBeenCalled();
  });

  it("builders without write access to the agent's project see no write controls", async () => {
    mocked.fetchAgentGoldenRuns.mockResolvedValue({ items: [], total: 0, canWrite: false });
    render(<AgentsPage canBuild />);
    expect(await screen.findByText("arun_1")).toBeTruthy();
    await waitFor(() => expect(mocked.fetchAgentGoldenRuns).toHaveBeenCalled());
    expect(screen.queryByRole("button", { name: "Save as golden" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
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
  });

  it("guides a first run: link a client first, then record", async () => {
    mocked.fetchAgentRuns.mockResolvedValue({ items: [], total: 0 });
    render(<AgentsPage canBuild />);
    expect(await screen.findByText("No runs yet. Record one from your terminal or CI.")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Show the commands" }));
    expect(await screen.findByLabelText("Record a run")).toBeTruthy();
  });
});

describe("AgentsPage: agents", () => {
  it("explains the empty state and creates an agent in the active project", async () => {
    mocked.fetchAgents.mockResolvedValue({ items: [] });
    const created: ExternalAgent = { ...agent, id: "agt_new", name: "Triage bot", projectId: "proj-x", clients: [] };
    mocked.createAgent.mockResolvedValue(created);
    render(<AgentsPage canBuild activeProjectId="proj-x" projects={[{ id: "default", name: "Default" }, { id: "proj-x", name: "Project X" }]} />);
    expect(await screen.findByText("No agents yet")).toBeTruthy();
    expect(screen.getByText("Link the MCP gateway client it uses.")).toBeTruthy();
    await userEvent.click(screen.getAllByRole("button", { name: "New agent" })[0]!);
    const dialog = await screen.findByRole("dialog", { name: "New agent" });
    expect((within(dialog).getByLabelText("Project") as HTMLSelectElement).value).toBe("proj-x");
    await userEvent.click(within(dialog).getByRole("button", { name: "Create agent" }));
    expect(await within(dialog).findByRole("alert")).toHaveProperty("textContent", "Give the agent a name.");
    await userEvent.type(within(dialog).getByLabelText("Name"), "Triage bot");
    await userEvent.type(within(dialog).getByLabelText(/Description/), "Sorts tickets");
    await userEvent.click(within(dialog).getByRole("button", { name: "Create agent" }));
    await waitFor(() => expect(mocked.createAgent).toHaveBeenCalledWith({ name: "Triage bot", description: "Sorts tickets", projectId: "proj-x" }));
    expect(await screen.findByRole("heading", { name: "Triage bot" })).toBeTruthy();
    // A new agent opens on its clients: linking one comes next.
    expect(screen.getByRole("tab", { name: "Clients" }).getAttribute("aria-selected")).toBe("true");
  });

  it("viewers get a pointer instead of the create button", async () => {
    mocked.fetchAgents.mockResolvedValue({ items: [] });
    render(<AgentsPage canBuild={false} />);
    expect(await screen.findByText("Ask a builder in this project to create one.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "New agent" })).toBeNull();
  });

  it("edits the name and description", async () => {
    mocked.updateAgent.mockResolvedValue({ ...agent, name: "Support bot v2", description: "Handles refunds" });
    render(<AgentsPage canBuild />);
    await userEvent.click(await screen.findByRole("button", { name: "Edit" }));
    const dialog = await screen.findByRole("dialog", { name: "Edit agent" });
    expect(within(dialog).queryByLabelText("Project")).toBeNull();
    const name = within(dialog).getByLabelText("Name");
    await userEvent.clear(name);
    await userEvent.type(name, "Support bot v2");
    await userEvent.type(within(dialog).getByLabelText(/Description/), "Handles refunds");
    await userEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(mocked.updateAgent).toHaveBeenCalledWith("agt_1", { name: "Support bot v2", description: "Handles refunds" }));
    expect(await screen.findByRole("heading", { name: "Support bot v2" })).toBeTruthy();
  });

  it("delete: says what still belongs to the agent when the API refuses", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    mocked.deleteAgent.mockRejectedValueOnce(
      new api.ApiError("Delete the agent's golden runs, golden sets and replay jobs first", 409, { code: "agent_in_use", goldenRuns: 2, goldenSets: 1, replayJobs: 3 })
    );
    render(<AgentsPage canBuild />);
    await userEvent.click(await screen.findByRole("button", { name: "Delete" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "This agent still has 2 golden runs, 1 golden set and 3 replay jobs. Delete its golden sets (their jobs go with them) and remove its golden runs first."
    );
    mocked.deleteAgent.mockResolvedValueOnce(undefined);
    await userEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(await screen.findByText("No agents yet")).toBeTruthy();
  });

  it("explains delete refusals in plain words", () => {
    expect(explainDeleteError(new api.ApiError("x", 409, { code: "agent_in_use", goldenRuns: 1, goldenSets: 0, replayJobs: 0 }))).toMatch(/^This agent still has 1 golden run\. /);
    expect(explainDeleteError(new api.ApiError("A legal hold keeps this agent", 409, { code: "legal_hold" }))).toBe("A legal hold keeps this agent");
  });
});

describe("AgentsPage: clients", () => {
  it("links a client from the picker, turns Record runs on, and unlinks", async () => {
    mocked.fetchAgents.mockResolvedValue({ items: [{ ...agent, clients: [] }] });
    mocked.linkAgentClient.mockImplementation(async (_agentId: string, clientId: string, payload: { recordRuns?: boolean } = {}) => ({
      ...link,
      clientId,
      clientName: clientId === "cl_2" ? "Laptop" : "CI client",
      recordRuns: payload.recordRuns ?? false
    }));
    vi.spyOn(window, "confirm").mockReturnValue(true);
    render(<AgentsPage canBuild />);
    // An agent with no client opens on the Clients tab.
    expect(await screen.findByText("No client linked yet. Pick one below.")).toBeTruthy();
    const picker = await screen.findByRole("combobox", { name: "Link a client" });
    // A client linked to another agent is shown, and cannot be picked.
    const taken = within(picker).getByRole("option", { name: "Prod (linked to another agent)" }) as HTMLOptionElement;
    expect(taken.disabled).toBe(true);
    expect((picker as HTMLSelectElement).value).toBe("cl_2");
    await userEvent.click(screen.getByRole("button", { name: "Link" }));
    await waitFor(() => expect(mocked.linkAgentClient).toHaveBeenCalledWith("agt_1", "cl_2"));
    const list = await screen.findByRole("list", { name: "Linked clients" });
    expect(within(list).getByText("Laptop")).toBeTruthy();
    expect(within(list).getByText(RECORD_RUNS_HELP)).toBeTruthy();

    const toggle = within(list).getByRole("switch", { name: "Record runs" }) as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    await userEvent.click(toggle);
    await waitFor(() => expect(mocked.linkAgentClient).toHaveBeenLastCalledWith("agt_1", "cl_2", { recordRuns: true }));
    await waitFor(() => expect((within(list).getByRole("switch", { name: "Record runs" }) as HTMLInputElement).checked).toBe(true));

    mocked.unlinkAgentClient.mockResolvedValue(undefined);
    await userEvent.click(within(list).getByRole("button", { name: "Unlink" }));
    await waitFor(() => expect(mocked.unlinkAgentClient).toHaveBeenCalledWith("agt_1", "cl_2"));
    expect(await screen.findByText("No client linked yet. Pick one below.")).toBeTruthy();
  });

  it("explains the API's link refusals", async () => {
    mocked.fetchAgents.mockResolvedValue({ items: [{ ...agent, clients: [] }] });
    mocked.linkAgentClient.mockRejectedValueOnce(new api.ApiError("The client is linked to another agent; unlink it there first", 409, { code: "client_linked_elsewhere" }));
    render(<AgentsPage canBuild />);
    await screen.findByRole("combobox", { name: "Link a client" });
    await userEvent.click(screen.getByRole("button", { name: "Link" }));
    expect((await screen.findByRole("alert")).textContent).toBe("This client is linked to another agent. Unlink it there first: a client belongs to one agent.");
    expect(explainLinkError(new api.ApiError("Client not found", 404, { error: "Client not found" }))).toMatch(/all its toolsets are in this agent's project/);
    expect(explainLinkError(new api.ApiError("The client is revoked", 409, { code: "client_revoked" }))).toBe("This client is revoked, so it cannot be linked.");
  });

  it("says when no client can be linked", async () => {
    mocked.fetchAgentLinkableClients.mockResolvedValue({ items: [] });
    render(<AgentsPage canBuild />);
    await userEvent.click(await screen.findByRole("tab", { name: "Clients" }));
    expect(await screen.findByText(/No other client can be linked/)).toBeTruthy();
  });
});

describe("AgentsPage: golden sets", () => {
  it("shows cases, removes one, shows job counts and the tool call diff in words", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    mocked.removeAgentGoldenSetCase.mockResolvedValue({ deleted: true });
    render(<AgentsPage canBuild />);
    await userEvent.click(await screen.findByRole("tab", { name: "Golden sets" }));
    expect(await screen.findByText("CRM/lookup_customer → billing/refund")).toBeTruthy();
    expect(mocked.fetchAgentReplayJobs).toHaveBeenCalledWith("agt_1", "ds_1");
    const jobRow = (await screen.findByRole("button", { name: "job_1" })).closest("tr")!;
    expect(within(jobRow).getAllByRole("cell").slice(2, 5).map((cell) => cell.textContent)).toEqual(["1", "1", "1"]);

    await userEvent.click(screen.getByRole("button", { name: "job_1" }));
    const results = await screen.findByRole("list", { name: "Case results" });
    const expected = describeAgentToolSequenceDiff(["mcp_1/lookup_customer", "billing/refund"], ["billing/refund", "mcp_1/lookup_customer"], { mcp_1: "CRM" });
    expect(expected).not.toBe("");
    expect(within(results).getByText(expected)).toBeTruthy();
    expect(within(results).getByText("billing/refund → CRM/lookup_customer")).toBeTruthy();

    await userEvent.click(screen.getByRole("button", { name: "Remove case Refund" }));
    await waitFor(() => expect(mocked.removeAgentGoldenSetCase).toHaveBeenCalledWith("ds_1", "fix_1"));
  });

  it("viewers see cases without remove buttons", async () => {
    mocked.fetchAgentGoldenRuns.mockResolvedValue({ items: [], total: 0, canWrite: false });
    render(<AgentsPage canBuild={false} />);
    await userEvent.click(await screen.findByRole("tab", { name: "Golden sets" }));
    expect(await screen.findByText("CRM/lookup_customer → billing/refund")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Remove case/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Delete set" })).toBeNull();
  });

  it("guides to the runs when there is no golden set", async () => {
    mocked.fetchAgentGoldenSets.mockResolvedValue({ items: [] });
    render(<AgentsPage canBuild />);
    await userEvent.click(await screen.findByRole("tab", { name: "Golden sets" }));
    expect(await screen.findByText(/No golden sets yet/)).toBeTruthy();
  });
});

describe("AgentsPage: run in CI", () => {
  it("shows copyable commands with this deployment's URL and the agent's ids, and no secret", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    render(<AgentsPage canBuild />);
    await userEvent.click(await screen.findByRole("tab", { name: "Run in CI" }));
    const origin = window.location.origin;
    expect((await screen.findByLabelText("Download the CLI")).textContent).toBe(`curl -fsSLO ${origin}/cli/l2m.mjs`);
    expect(screen.getByLabelText("Record a run").textContent).toBe("node l2m.mjs agent record --agent agt_1 --input task.json -- <your agent command>");
    await waitFor(() => expect(screen.getByLabelText("Replay the golden set").textContent).toBe("node l2m.mjs agent replay --set ds_1 --junit l2m-agent.xml -- <your agent command>"));
    expect(screen.getByText(".github/actions/l2m-agent-replay")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Copy: Download the CLI" }));
    expect(writeText).toHaveBeenCalledWith(`curl -fsSLO ${origin}/cli/l2m.mjs`);
    const panel = screen.getByLabelText("How to run this in CI");
    expect(panel.textContent).not.toMatch(/l2m_run_|l2m_mcp_|l2m_key_|Bearer/);
  });

  it("builds the commands from the origin and ids, naming the client and toolset only when given", () => {
    expect(agentCiCommands("https://l2m.example.com", { agentId: "agt_9", setId: null })).toEqual({
      env: "export L2M_API_URL=https://l2m.example.com",
      download: "curl -fsSLO https://l2m.example.com/cli/l2m.mjs",
      input: `echo '{"task": "Describe the task for your agent here"}' > task.json`,
      record: "node l2m.mjs agent record --agent agt_9 --input task.json -- <your agent command>",
      replay: "node l2m.mjs agent replay --set <golden set id> --junit l2m-agent.xml -- <your agent command>"
    });
    const named = agentCiCommands("https://l2m.example.com", { agentId: "agt_9", setId: "ds_9", clientId: "cl_2", toolset: "crm" });
    expect(named.record).toBe("node l2m.mjs agent record --agent agt_9 --client cl_2 --toolset crm --input task.json -- <your agent command>");
    expect(named.replay).toBe("node l2m.mjs agent replay --set ds_9 --client cl_2 --toolset crm --junit l2m-agent.xml -- <your agent command>");
  });

  it("with several clients, picks one and names it; a client with several toolsets names one too", async () => {
    const second = { ...link, clientId: "cl_2", clientName: "Laptop" };
    mocked.fetchAgents.mockResolvedValue({ items: [{ ...agent, clients: [link, second] }] });
    mocked.fetchAgentToolsets.mockImplementation(async (_agentId: string, clientId?: string) =>
      clientId === "cl_2"
        ? { clientId, toolsets: [{ id: "ts_a", slug: "crm", name: "CRM" }, { id: "ts_b", slug: "billing", name: "Billing" }] }
        : { clientId: clientId ?? "cl_1", toolsets: [{ id: "ts_1", slug: "support", name: "Support" }] }
    );
    render(<AgentsPage canBuild projects={[{ id: "default", name: "Default Project" }]} />);
    await userEvent.click(await screen.findByRole("tab", { name: "Run in CI" }));
    await waitFor(() => expect(screen.getByLabelText("Record a run", { exact: true }).textContent).toContain("--client cl_1 --input"));
    expect(screen.getByText(/an API key with edit access to the/).textContent).toContain("Default Project");
    await userEvent.selectOptions(screen.getByRole("combobox", { name: "Client" }), "cl_2");
    await waitFor(() => expect(screen.getByLabelText("Record a run", { exact: true }).textContent).toBe("node l2m.mjs agent record --agent agt_1 --client cl_2 --toolset crm --input task.json -- <your agent command>"));
    expect(mocked.fetchAgentToolsets).toHaveBeenLastCalledWith("agt_1", "cl_2");
    await userEvent.selectOptions(screen.getByRole("combobox", { name: "Toolset" }), "billing");
    expect(screen.getByLabelText("Replay the golden set", { exact: true }).textContent).toContain("--client cl_2 --toolset billing --junit");
  });

  it("with no client, shows a hint and a way to the Clients tab instead of the commands", async () => {
    mocked.fetchAgents.mockResolvedValue({ items: [{ ...agent, clients: [] }] });
    render(<AgentsPage canBuild />);
    await userEvent.click(await screen.findByRole("tab", { name: "Run in CI" }));
    expect(await screen.findByText(/Link the gateway client your agent uses first/)).toBeTruthy();
    expect(screen.queryByLabelText("Record a run", { exact: true })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Link a client" }));
    expect(screen.getByRole("tab", { name: "Clients" }).getAttribute("aria-selected")).toBe("true");
  });
});

describe("AgentsPage: fix round", () => {
  it("two clients toggled quickly both keep the server's answer, and every control waits while one is in flight", async () => {
    const second = { ...link, clientId: "cl_2", clientName: "Laptop" };
    mocked.fetchAgents.mockResolvedValue({ items: [{ ...agent, clients: [link, second] }] });
    const pending: Array<() => void> = [];
    mocked.linkAgentClient.mockImplementation(
      (_agentId: string, clientId: string, payload: { recordRuns?: boolean } = {}) =>
        new Promise((resolve) => pending.push(() => resolve({ ...link, clientId, clientName: clientId === "cl_2" ? "Laptop" : "CI client", recordRuns: payload.recordRuns ?? false })))
    );
    render(<AgentsPage canBuild />);
    await userEvent.click(await screen.findByRole("tab", { name: "Clients" }));
    const list = await screen.findByRole("list", { name: "Linked clients" });
    const switches = () => within(list).getAllByRole("switch", { name: "Record runs" }) as HTMLInputElement[];
    // The first toggle locks every client control until it answers.
    fireEvent.click(switches()[0]!);
    expect(switches().every((toggle) => toggle.disabled)).toBe(true);
    expect(within(list).getAllByRole("button", { name: "Unlink" }).every((button) => (button as HTMLButtonElement).disabled)).toBe(true);
    // A quick second toggle on the other client sends nothing while the first is in flight.
    fireEvent.click(switches()[1]!);
    expect(mocked.linkAgentClient).toHaveBeenCalledTimes(1);
    // Even if a second request starts (a stale answer arriving later), each answer lands on the current list.
    await act(async () => pending.shift()!());
    await waitFor(() => expect(switches()[0]!.checked).toBe(true));
    fireEvent.click(switches()[1]!);
    await act(async () => pending.shift()!());
    await waitFor(() => expect(switches()[1]!.checked).toBe(true));
    expect(switches()[0]!.checked).toBe(true);
  });

  it("removes a golden run from the runs list, and deletes a golden set", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    mocked.fetchAgentGoldenRuns.mockResolvedValue({ items: [{ id: "rec_1", sourceExecutionId: "arun_1" } as never], total: 1, canWrite: true });
    mocked.deleteAgentGoldenRun.mockResolvedValue({ deleted: true, removedCases: 1 });
    render(<AgentsPage canBuild />);
    await userEvent.click(await screen.findByRole("button", { name: "Remove golden" }));
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining("Remove this golden run?"));
    await waitFor(() => expect(mocked.deleteAgentGoldenRun).toHaveBeenCalledWith("rec_1"));
    expect((await screen.findByText(/Golden run removed/)).textContent).toBe("Golden run removed, with 1 case.");
    expect(mocked.fetchAgentGoldenRuns.mock.calls.length).toBeGreaterThan(1);

    mocked.deleteAgentGoldenSet.mockResolvedValue({ deleted: true });
    await userEvent.click(screen.getByRole("tab", { name: "Golden sets" }));
    const before = mocked.fetchAgentGoldenSets.mock.calls.length;
    mocked.fetchAgentGoldenSets.mockResolvedValue({ items: [] });
    await userEvent.click(await screen.findByRole("button", { name: "Delete set" }));
    expect(confirm).toHaveBeenLastCalledWith(expect.stringContaining('Delete the golden set "Golden runs"'));
    await waitFor(() => expect(mocked.deleteAgentGoldenSet).toHaveBeenCalledWith("ds_1"));
    expect(mocked.fetchAgentGoldenSets.mock.calls.length).toBeGreaterThan(before);
    expect(await screen.findByText(/No golden sets yet/)).toBeTruthy();
  });

  it("an agent created in another project is announced, with a switch to that project", async () => {
    const onSwitchProject = vi.fn();
    mocked.createAgent.mockResolvedValue({ ...agent, id: "agt_b", name: "Other bot", projectId: "proj-b", clients: [] });
    render(
      <AgentsPage canBuild activeProjectId="default" projects={[{ id: "default", name: "Default" }, { id: "proj-b", name: "Project B" }]} onSwitchProject={onSwitchProject} />
    );
    await userEvent.click(await screen.findByRole("button", { name: "New agent" }));
    const dialog = await screen.findByRole("dialog", { name: "New agent" });
    await userEvent.type(within(dialog).getByLabelText("Name"), "Other bot");
    await userEvent.selectOptions(within(dialog).getByLabelText("Project"), "proj-b");
    await userEvent.click(within(dialog).getByRole("button", { name: "Create agent" }));
    expect((await screen.findByText(/Created/)).closest("[role=status]")!.textContent).toContain("in the Project B project");
    await userEvent.click(screen.getByRole("button", { name: "Switch to Project B" }));
    expect(onSwitchProject).toHaveBeenCalledWith("proj-b");
  });

  it("the dialog stays open while saving and keeps Tab inside it", async () => {
    let finish: (value: ExternalAgent) => void = () => undefined;
    mocked.createAgent.mockImplementation(() => new Promise((resolve) => (finish = resolve)));
    render(<AgentsPage canBuild />);
    await userEvent.click(await screen.findByRole("button", { name: "New agent" }));
    const dialog = await screen.findByRole("dialog", { name: "New agent" });
    const name = within(dialog).getByLabelText("Name");
    expect(document.activeElement).toBe(name);
    // Shift+Tab from the first field goes round to the last button.
    await userEvent.tab({ shift: true });
    expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "Create agent" }));
    await userEvent.tab();
    expect(document.activeElement).toBe(name);
    await userEvent.type(name, "Busy bot");
    await userEvent.click(within(dialog).getByRole("button", { name: "Create agent" }));
    await userEvent.keyboard("{Escape}");
    expect(screen.getByRole("dialog", { name: "New agent" })).toBeTruthy();
    await act(async () => finish({ ...agent, id: "agt_busy", name: "Busy bot" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("tabs control one tab panel and move with the arrow keys", async () => {
    render(<AgentsPage canBuild />);
    const runs = await screen.findByRole("tab", { name: "Runs" });
    const panel = screen.getByRole("tabpanel");
    expect(runs.getAttribute("aria-controls")).toBe(panel.id);
    expect(panel.getAttribute("aria-labelledby")).toBe(runs.id);
    runs.focus();
    await userEvent.keyboard("{ArrowRight}");
    const golden = screen.getByRole("tab", { name: "Golden sets" });
    expect(golden.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(golden);
    expect(screen.getByRole("tabpanel").getAttribute("aria-labelledby")).toBe(golden.id);
  });

  it("follows running replay jobs until they finish", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      mocked.fetchAgentReplayJobs.mockResolvedValueOnce({
        items: [{ id: "job_1", kind: "replay", status: "running", summary: null, startedAt: "2026-12-17T11:00:00Z" } as unknown as api.EvalRunView]
      });
      render(<AgentsPage canBuild />);
      await userEvent.click(await screen.findByRole("tab", { name: "Golden sets" }));
      const row = (await screen.findByRole("button", { name: "job_1" })).closest("tr")!;
      expect(row.textContent).toContain("running");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_100);
      });
      await waitFor(() => expect(row.textContent).toContain("completed"));
      const calls = mocked.fetchAgentReplayJobs.mock.calls.length;
      // Finished: no more checks.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(mocked.fetchAgentReplayJobs.mock.calls.length).toBe(calls);
    } finally {
      vi.useRealTimers();
    }
  });

  it("the Golden sets hint shows the same full replay command as Run in CI", async () => {
    mocked.fetchAgentReplayJobs.mockResolvedValue({ items: [] });
    render(<AgentsPage canBuild />);
    await userEvent.click(await screen.findByRole("tab", { name: "Golden sets" }));
    expect((await screen.findByLabelText("Replay this set", { exact: true })).textContent).toBe(
      "node l2m.mjs agent replay --set ds_1 --junit l2m-agent.xml -- <your agent command>"
    );
  });
});
