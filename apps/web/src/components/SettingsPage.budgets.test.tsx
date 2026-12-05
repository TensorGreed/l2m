import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "../lib/api";
import { BudgetsPanel, budgetScopeLabel, warnFractionOf, warnPercentLabel } from "./SettingsPage";

vi.mock("../lib/api", async () => {
  const actual = await vi.importActual<typeof import("../lib/api")>("../lib/api");
  return { ...actual, fetchBudgets: vi.fn(), fetchBudgetAlerts: vi.fn(), createBudget: vi.fn(), fetchMcpClients: vi.fn() };
});

const client = (id: string, name: string, status: api.McpClientView["status"]): api.McpClientView => ({
  id,
  name,
  tokenPrefix: "l2m_mcp_x",
  toolsetIds: [],
  role: "builder",
  createdBy: null,
  createdByEmail: null,
  expiresAt: null,
  lastUsedAt: null,
  revokedAt: status === "revoked" ? "2026-10-01T00:00:00.000Z" : null,
  createdAt: "2026-10-01T00:00:00.000Z",
  rateLimit: null,
  status,
  effectiveRole: "builder",
  activeSessions: 0,
  usage: { calls: 0, errors: 0, lastCalledAt: null }
});

const budget = (overrides: Partial<api.Budget>): api.Budget =>
  ({
    id: "b1",
    name: "IDE spend",
    scopeType: "mcp_client",
    scopeId: "mcc_1",
    period: "month",
    limitType: "usd",
    limitValue: 20,
    warnThresholdPct: 0.8,
    action: "block",
    notifyChannel: null,
    enabled: true,
    createdBy: null,
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    ...overrides
  }) as api.Budget;

describe("Budgets panel", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(api.fetchBudgets).mockResolvedValue({ budgets: [budget({})] });
    vi.mocked(api.fetchBudgetAlerts).mockResolvedValue({ alerts: [] });
    vi.mocked(api.fetchMcpClients).mockResolvedValue({ usageWindow: "7d", clients: [client("mcc_1", "Team IDE", "active"), client("mcc_2", "Old agent", "revoked")] });
    vi.mocked(api.createBudget).mockResolvedValue({ budget: budget({ id: "b2" }) });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("names a client budget's client, says block applies to every trigger, and creates a budget for an active client", async () => {
    const user = userEvent.setup();
    render(<BudgetsPanel />);
    expect(await screen.findByText("MCP client: Team IDE")).toBeInTheDocument();
    expect(screen.getByText(/stops new runs from every trigger/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "+ New budget" }));
    await user.type(screen.getByLabelText("Name"), "Agent cap");
    await user.selectOptions(screen.getByLabelText("Scope"), "mcp_client");
    const picker = screen.getByLabelText("Client");
    expect(within(picker).queryByRole("option", { name: "Old agent" })).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Scope ID")).not.toBeInTheDocument();
    await user.selectOptions(picker, "mcc_1");
    await user.click(screen.getByRole("button", { name: /create/i }));
    expect(api.createBudget).toHaveBeenCalledWith(expect.objectContaining({ name: "Agent cap", scopeType: "mcp_client", scopeId: "mcc_1" }));
  });

  it("takes Warn at as a percentage, stores the fraction, and lists a budget's threshold as a percentage", async () => {
    vi.mocked(api.fetchBudgets).mockResolvedValue({ budgets: [budget({ warnThresholdPct: 0.75 })] });
    const user = userEvent.setup();
    render(<BudgetsPanel />);
    expect(await screen.findByRole("columnheader", { name: "Warn at" })).toBeInTheDocument();
    expect(screen.getByRole("cell", { name: "75%" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "+ New budget" }));
    const warnAt = screen.getByLabelText("Warn at (%)");
    expect(warnAt).toHaveValue(80);
    expect(warnAt).toHaveAttribute("min", "1");
    expect(warnAt).toHaveAttribute("max", "100");
    expect(warnAt).toHaveAttribute("step", "any");
    await user.type(screen.getByLabelText("Name"), "Team cap");
    await user.clear(warnAt);
    await user.type(warnAt, "90");
    await user.click(screen.getByRole("button", { name: /create/i }));
    expect(api.createBudget).toHaveBeenCalledWith(expect.objectContaining({ name: "Team cap", warnThresholdPct: 0.9 }));
  });

  it("leaves the API default when Warn at is empty", async () => {
    const user = userEvent.setup();
    render(<BudgetsPanel />);
    await screen.findByText("MCP client: Team IDE");
    await user.click(screen.getByRole("button", { name: "+ New budget" }));
    await user.type(screen.getByLabelText("Name"), "No warn value");
    await user.clear(screen.getByLabelText("Warn at (%)"));
    await user.click(screen.getByRole("button", { name: /create/i }));
    expect(vi.mocked(api.createBudget).mock.calls[0]![0]).not.toHaveProperty("warnThresholdPct");
  });

  it("converts between the percentage and the stored fraction", () => {
    expect(warnFractionOf("80")).toBe(0.8);
    expect(warnFractionOf("7")).toBe(0.07);
    expect(warnFractionOf("12.5")).toBe(0.125);
    expect(warnFractionOf("150")).toBe(1);
    expect(warnFractionOf("-5")).toBe(0);
    expect(warnPercentLabel(0.8)).toBe("80%");
    expect(warnPercentLabel(0.07)).toBe("7%");
    expect(warnPercentLabel(0.125)).toBe("12.5%");
  });

  it("labels each scope", () => {
    expect(budgetScopeLabel({ scopeType: "mcp_client", scopeId: "gone" }, [])).toBe("MCP client: gone");
    expect(budgetScopeLabel({ scopeType: "project", scopeId: "p1" }, [])).toBe("project:p1");
    expect(budgetScopeLabel({ scopeType: "global", scopeId: null }, [])).toBe("global");
  });
});
