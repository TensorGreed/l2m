import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExternalAgent } from "@ai-orchestrator/shared";
import * as api from "../lib/api";
import { CLIENT_RECORD_RUNS_HELP, ClientRecordRunsSwitch } from "./McpClientRecordRuns";

vi.mock("../lib/api", async () => {
  const actual = await vi.importActual<typeof import("../lib/api")>("../lib/api");
  return { ...actual, setClientRecordRuns: vi.fn() };
});

const mocked = vi.mocked(api);
const link = { agentId: "agt_1", clientId: "cl_1", clientName: "CI client", recordRuns: true, createdBy: null, createdAt: "", updatedAt: "" };
const agent: ExternalAgent = { id: "agt_1", name: "CI client", description: null, projectId: "default", createdBy: null, createdAt: "", updatedAt: "", clients: [link] };

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("Record runs on a gateway client", () => {
  it("turned on for a client no agent uses: creates the agent and says so", async () => {
    mocked.setClientRecordRuns.mockResolvedValue({ agent, link, created: true });
    const onChanged = vi.fn();
    render(<ClientRecordRunsSwitch clientId="cl_1" owner={null} onChanged={onChanged} />);
    const toggle = screen.getByRole("switch", { name: "Record runs" }) as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    expect(screen.getByText(CLIENT_RECORD_RUNS_HELP)).toBeTruthy();
    await userEvent.click(toggle);
    expect(mocked.setClientRecordRuns).toHaveBeenCalledWith("cl_1", true);
    await waitFor(() => expect(onChanged).toHaveBeenCalledWith("cl_1", { agent, recordRuns: true }));
    expect(screen.getByRole("status").textContent).toBe('Created the agent "CI client". Its runs show on the Agents page.');
  });

  it("names the linked agent, turns off, and explains a refusal", async () => {
    const onChanged = vi.fn();
    mocked.setClientRecordRuns.mockResolvedValueOnce({ agent, link: { ...link, recordRuns: false }, created: false });
    render(<ClientRecordRunsSwitch clientId="cl_1" owner={{ agent, recordRuns: true }} onChanged={onChanged} />);
    expect(screen.getByText(/Agent:/).textContent).toContain("CI client");
    await userEvent.click(screen.getByRole("switch", { name: "Record runs" }));
    expect(mocked.setClientRecordRuns).toHaveBeenCalledWith("cl_1", false);
    await waitFor(() => expect(onChanged).toHaveBeenCalledWith("cl_1", { agent, recordRuns: false }));
    expect(screen.queryByRole("status")).toBeNull();

    mocked.setClientRecordRuns.mockRejectedValueOnce(new api.ApiError("The client's toolsets are in several projects. Create an agent on the Agents page and link the client there.", 409));
    await userEvent.click(screen.getByRole("switch", { name: "Record runs" }));
    expect((await screen.findByRole("alert")).textContent).toContain("several projects");
    mocked.setClientRecordRuns.mockRejectedValueOnce(new api.ApiError("Forbidden", 403));
    await userEvent.click(screen.getByRole("switch", { name: "Record runs" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("You need edit access to this client's project to record its runs."));
  });
});
