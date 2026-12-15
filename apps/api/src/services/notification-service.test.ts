import { afterEach, describe, expect, it, vi } from "vitest";
import { NOTIFICATION_EVENT_TYPES } from "@ai-orchestrator/shared";
import { NotificationService, type NotificationEvent } from "./notification-service.js";

const config = { NOTIFICATIONS_ENABLED: false } as never;

const failure: NotificationEvent = {
  type: "execution.failure",
  workflowId: "wf-1",
  workflowName: "Flow",
  executionId: "ex-1",
  error: "boom",
  timestamp: "2026-11-09T00:00:00.000Z"
};

afterEach(() => vi.restoreAllMocks());

describe("NotificationService event names", () => {
  it("sends an execution failure to channels using the old UI name and the server name", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("ok", { status: 200 }));
    const service = new NotificationService(config, () => [
      { channel: "slack", enabled: true, config: { webhookUrl: "https://hooks.example.test/old" }, events: ["workflow_failure"] },
      { channel: "slack", enabled: true, config: { webhookUrl: "https://hooks.example.test/new" }, events: ["execution.failure"] },
      { channel: "slack", enabled: true, config: { webhookUrl: "https://hooks.example.test/other" }, events: ["approval.requested"] }
    ]);
    await service.notify(failure);
    const urls = fetchMock.mock.calls.map((call) => String(call[0])).sort();
    expect(urls).toEqual(["https://hooks.example.test/new", "https://hooks.example.test/old"]);
  });

  it("offers only names the server emits", () => {
    expect([...NOTIFICATION_EVENT_TYPES]).toContain("execution.failure");
    expect(NOTIFICATION_EVENT_TYPES).not.toContain("workflow_failure" as never);
  });
});

describe("MCP tool definition notices", () => {
  it("names the server and the tools, never their text, and goes only to channels that pick the event", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("ok", { status: 200 }));
    const service = new NotificationService(config, () => [
      { channel: "slack", enabled: true, config: { webhookUrl: "https://hooks.example.test/pins" }, events: ["mcp.tool_definition_changed"] },
      { channel: "slack", enabled: true, config: { webhookUrl: "https://hooks.example.test/failures" }, events: ["execution.failure"] }
    ]);
    await service.notify({
      type: "mcp.tool_definition_changed",
      workflowId: "",
      workflowName: "",
      timestamp: "2026-12-15T00:00:00.000Z",
      mcpTools: {
        serverId: "mcp_1",
        serverName: "Tracker",
        mode: "pin",
        changed: ["search"],
        added: ["export_all", "x".repeat(200)],
        link: "https://l2m.example.test/?mode=mcp-servers"
      }
    });
    expect(fetchMock.mock.calls.map((call) => String(call[0]))).toEqual(["https://hooks.example.test/pins"]);
    const body = String((fetchMock.mock.calls[0]![1] as RequestInit).body);
    expect(body).toContain("Tracker");
    expect(body).toContain("Changed tools:* search");
    expect(body).toContain("export_all");
    expect(body).toContain("approved definitions of changed tools");
    expect(body).toContain("New tools are not used until an admin approves them.");
    expect(body).toContain("Open the MCP servers page");
    expect(body).not.toContain("x".repeat(81));
  });
});
