import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { Node } from "reactflow";
import type { EditorNodeData } from "../lib/workflow";
import { NodeInspector } from "./NodeConfigModal";

const secret = { id: "secret-1", name: "Postiz key", provider: "postiz", createdAt: "2026-01-01T00:00:00.000Z" };

function propsFor(config: Record<string, unknown>, onSave = vi.fn()) {
  const node: Node<EditorNodeData> = {
    id: "n1",
    type: "workflowNode",
    position: { x: 0, y: 0 },
    data: { label: "Postiz", nodeType: "postiz" as EditorNodeData["nodeType"], config }
  };
  return {
    node,
    inputOptions: [],
    executionResult: null,
    workflowContext: { id: "wf-1", name: "Workflow 1", vars: {} },
    pinnedData: {},
    showRuntimeInspection: false,
    secrets: [secret],
    onRefreshSecrets: vi.fn(),
    mcpServerDefinitions: [],
    onClose: vi.fn(),
    onSave,
    onExecuteStep: vi.fn(),
    onPinNodeOutput: vi.fn(),
    onUnpinNodeOutput: vi.fn()
  } as Parameters<typeof NodeInspector>[0];
}

const base = { baseUrl: "https://postiz.example.com/api/public/v1", secretRef: { secretId: "secret-1" } };

describe("Postiz node editor", () => {
  it("shows only the fields of the chosen action", async () => {
    const user = userEvent.setup();
    render(<NodeInspector {...propsFor({ ...base, operation: "list_channels" })} />);
    expect(screen.getByLabelText(/^Base URL \(required\)/)).toHaveValue(base.baseUrl);
    expect(screen.queryByLabelText(/^Post type/)).toBeNull();
    await user.selectOptions(screen.getByLabelText(/^Action/), "upload_media");
    expect(screen.getByLabelText(/^Media URL/)).toBeInTheDocument();
    await user.selectOptions(screen.getByLabelText(/^Source/), "file");
    expect(screen.getByLabelText(/^File data/)).toBeInTheDocument();
    expect(screen.queryByLabelText(/^Media URL/)).toBeNull();
    await user.selectOptions(screen.getByLabelText(/^Action/), "delete_post");
    expect(screen.getByLabelText(/^Post ID/)).toBeInTheDocument();
  });

  it("starts a post as a draft and asks for a date only when scheduling", async () => {
    const user = userEvent.setup();
    render(<NodeInspector {...propsFor({ ...base, operation: "create_post" })} />);
    expect(screen.getByLabelText(/^Post type/)).toHaveValue("draft");
    expect(screen.queryByLabelText(/^Date/)).toBeNull();
    await user.selectOptions(screen.getByLabelText(/^Post type/), "schedule");
    expect(screen.getByLabelText(/^Date \(required\)/)).toBeInTheDocument();
  });

  it("shows each platform's settings only for the platforms picked", async () => {
    const user = userEvent.setup();
    const onSave = vi.fn();
    render(<NodeInspector {...propsFor({ ...base, operation: "create_post", channels: [{ id: "yt-1", platform: "youtube" }] }, onSave)} />);
    expect(screen.getByTestId("postiz-youtube")).toBeInTheDocument();
    expect(screen.queryByTestId("postiz-tiktok")).toBeNull();
    expect(screen.queryByTestId("postiz-instagram")).toBeNull();

    await user.selectOptions(screen.getByLabelText(/^Channel 1 platform/), "tiktok");
    expect(screen.queryByTestId("postiz-youtube")).toBeNull();
    expect(screen.getByLabelText(/^TikTok posting method/)).toHaveValue("DIRECT_POST");
    expect(screen.queryByText(/only puts the video in the TikTok app's inbox/)).toBeNull();
    await user.selectOptions(screen.getByLabelText(/^TikTok posting method/), "UPLOAD");
    expect(screen.getByText(/only puts the video in the TikTok app's inbox/)).toBeInTheDocument();
    expect(screen.getByText(/public HTTPS URL/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Add channel" }));
    await user.selectOptions(screen.getByLabelText(/^Channel 2 platform/), "instagram");
    expect(screen.getByLabelText(/^Instagram post type/)).toHaveValue("post");
    await user.selectOptions(screen.getByLabelText(/^Channel 2 platform/), "other");
    expect(screen.queryByTestId("postiz-instagram")).toBeNull();
    expect(screen.getByLabelText(/^Channel 2 settings JSON/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Save changes" }));
    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({
        config: expect.objectContaining({
          channels: [
            { id: "yt-1", platform: "tiktok" },
            { id: "", platform: "other" }
          ],
          tiktok: { content_posting_method: "UPLOAD" },
          secretRef: { secretId: "secret-1" }
        })
      })
    );
  });

  it("reads a channel without a platform as Other, as the engine does, and drops hidden Settings JSON on a switch", async () => {
    const user = userEvent.setup();
    const onSave = vi.fn();
    render(
      <NodeInspector
        {...propsFor({ ...base, operation: "create_post", channels: [{ id: "x-1", settingsJson: "{\"__type\":\"x\"}" }] }, onSave)}
      />
    );
    expect(screen.getByLabelText(/^Channel 1 platform/)).toHaveValue("other");
    expect(screen.getByLabelText(/^Channel 1 settings JSON/)).toBeInTheDocument();
    expect(screen.queryByTestId("postiz-youtube")).toBeNull();

    await user.selectOptions(screen.getByLabelText(/^Channel 1 platform/), "instagram");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({ config: expect.objectContaining({ channels: [{ id: "x-1", platform: "instagram" }] }) })
    );
  });
});
