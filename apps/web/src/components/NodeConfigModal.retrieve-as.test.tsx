/**
 * v85 — a trigger's "Retrieve documents as" (admin-only) and the RAG Retrieve node's note and access list for a
 * knowledge base that decides access per document.
 */
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { retrieveAsBindingOf } from "@ai-orchestrator/shared";
import type { Node } from "reactflow";
import type { EditorNodeData } from "../lib/workflow";
import * as api from "../lib/api";
import { NodeInspector } from "./NodeConfigModal";

vi.mock("../lib/api", async () => {
  const actual = await vi.importActual<typeof import("../lib/api")>("../lib/api");
  return { ...actual, fetchKnowledgeBases: vi.fn(), previewExpression: vi.fn(), fetchProviderModels: vi.fn(), fetchRetrieveAs: vi.fn(), approveRetrieveAs: vi.fn() };
});

function node(nodeType: string, config: Record<string, unknown>): Node<EditorNodeData> {
  return { id: "n1", type: "workflowNode", position: { x: 0, y: 0 }, data: { label: "Node", nodeType, config } } as Node<EditorNodeData>;
}

function props(target: Node<EditorNodeData>, overrides: Partial<Parameters<typeof NodeInspector>[0]> = {}): Parameters<typeof NodeInspector>[0] {
  return {
    node: target,
    inputOptions: [],
    workflowContext: { id: "wf-1", name: "Workflow 1", vars: {}, projectId: "default" },
    pinnedData: {},
    secrets: [],
    onRefreshSecrets: vi.fn(),
    mcpServerDefinitions: [],
    onClose: vi.fn(),
    onSave: vi.fn(),
    ...overrides
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(api.fetchKnowledgeBases).mockResolvedValue({
    knowledgeBases: [{ id: "kb-hr", name: "HR", embedderId: "token-embedder", chunkCount: 3, documentAccess: "per_document" }]
  } as never);
  vi.mocked(api.previewExpression).mockResolvedValue({ ok: true, result: "" });
  vi.mocked(api.fetchRetrieveAs).mockRejectedValue(new Error("offline"));
});

async function openMore(user: ReturnType<typeof userEvent.setup>) {
  for (const toggle of screen.queryAllByText(/^More/)) await user.click(toggle);
}

describe("Retrieve documents as", () => {
  it("an admin sets it on a trigger, and the save carries it without a binding", async () => {
    const user = userEvent.setup();
    const onSave = vi.fn();
    render(<NodeInspector {...props(node("schedule_trigger", { cronExpression: "0 9 * * *" }), { onSave, canSetTriggerTrust: true })} />);
    await openMore(user);
    const field = await screen.findByLabelText("Retrieve documents as");
    await user.type(field, "group:support");
    await user.click(screen.getByRole("button", { name: /Save changes/ }));
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    const config = onSave.mock.calls.at(-1)![0].config as Record<string, unknown>;
    expect(config.retrieveAs).toBe("group:support");
    expect(config.retrieveAsFor).toBeUndefined();
  });

  it("a builder sees an admin's setting but cannot change it", async () => {
    const user = userEvent.setup();
    render(<NodeInspector {...props(node("schedule_trigger", { retrieveAs: "group:support", retrieveAsFor: { nodeType: "schedule_trigger", authMode: "none", secretId: null, path: "", nodeId: "n1", graph: "0".repeat(64) } }))} />);
    await openMore(user);
    const field = await screen.findByLabelText("Retrieve documents as");
    expect(field).toBeDisabled();
    expect(field).toHaveValue("group:support");
  });

  it("says when a change to the workflow since an admin saved it turned the setting off", async () => {
    const user = userEvent.setup();
    const trigger = { id: "n1", type: "schedule_trigger", config: { retrieveAs: "group:support" } as Record<string, unknown> };
    const before = { nodes: [trigger, { id: "out", type: "output", config: { responseTemplate: "a" } }], edges: [] };
    trigger.config.retrieveAsFor = retrieveAsBindingOf(trigger, before);
    const active = render(<NodeInspector {...props(node("schedule_trigger", trigger.config), { savedGraph: before })} />);
    await openMore(user);
    expect(screen.queryByText(/The workflow changed since an admin approved this/)).toBeNull();
    active.unmount();

    const after = { nodes: [trigger, { id: "out", type: "output", config: { responseTemplate: "b" } }], edges: [] };
    render(<NodeInspector {...props(node("schedule_trigger", trigger.config), { savedGraph: after })} />);
    await openMore(user);
    expect(await screen.findByText(/The workflow changed since an admin approved this/)).toBeInTheDocument();
  });

  it("an admin approves it again after seeing what changed; a computed variable name blocks it", async () => {
    const user = userEvent.setup();
    const changes = { trigger: false, addedNodes: ["post"], removedNodes: [], changedNodes: ["out"], edges: true, settings: true, projectVariables: false, unknown: false };
    vi.mocked(api.fetchRetrieveAs).mockResolvedValue({ triggers: [{ nodeId: "n1", retrieveAs: "group:support", state: "reset", changes, graph: "a".repeat(64) }] });
    vi.mocked(api.approveRetrieveAs).mockResolvedValue({ binding: { nodeId: "n1" }, triggers: [{ nodeId: "n1", retrieveAs: "group:support", state: "active", changes, graph: "a".repeat(64) }] });
    const onSave = vi.fn();
    const first = render(<NodeInspector {...props(node("schedule_trigger", { retrieveAs: "group:support" }), { onSave, canSetTriggerTrust: true })} />);
    await openMore(user);
    await user.click(await screen.findByRole("button", { name: "Approve retrieval as group:support…" }));
    const list = screen.getByTestId("retrieve-as-changes");
    expect(list).toHaveTextContent("Added nodes: post");
    expect(list).toHaveTextContent("Changed nodes: out");
    expect(list).toHaveTextContent("Workflow settings, variables or pinned data");
    await user.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(api.approveRetrieveAs).toHaveBeenCalledWith("wf-1", "n1", "a".repeat(64)));
    expect(await screen.findByText("Approved for the workflow as saved.")).toBeInTheDocument();
    expect(screen.queryByTestId("retrieve-as-reset")).toBeNull();
    first.unmount();

    vi.mocked(api.fetchRetrieveAs).mockRejectedValue(new Error("offline"));
    const trigger = { id: "n1", type: "schedule_trigger", config: { retrieveAs: "group:support" } };
    const graph = { nodes: [trigger, { id: "code", type: "code", config: { code: "return $vars[name]" } }], edges: [] };
    render(<NodeInspector {...props(node("schedule_trigger", trigger.config), { savedGraph: graph, canSetTriggerTrust: true })} />);
    await openMore(user);
    expect(await screen.findByTestId("retrieve-as-blocked")).toHaveTextContent("computed name");
  });

  it("is not shown to a builder on a trigger without one", () => {
    render(<NodeInspector {...props(node("schedule_trigger", {}))} />);
    expect(screen.queryByTestId("retrieve-as-field")).toBeNull();
  });
});

describe("RAG Retrieve on a per-document knowledge base", () => {
  it("says runs retrieve what their person may see, and takes an access list for documents it adds", async () => {
    const user = userEvent.setup();
    const onSave = vi.fn();
    render(
      <NodeInspector
        {...props(node("rag_retrieve", { vectorStoreId: "knowledge-base", knowledgeBaseId: "kb-hr", embedderId: "token-embedder", documents: [{ content: "x" }] }), { onSave })}
      />
    );
    expect(await screen.findByTestId("rag-per-document-note")).toBeInTheDocument();
    await user.type(screen.getByRole("textbox", { name: /Access for documents this node adds/ }), "group:hr, everyone");
    await user.click(screen.getByRole("button", { name: /Save changes/ }));
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect((onSave.mock.calls.at(-1)![0].config as Record<string, unknown>).access).toEqual(["group:hr", "everyone"]);
  });
});
