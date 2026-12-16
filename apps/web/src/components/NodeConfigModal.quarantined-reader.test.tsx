import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Node } from "reactflow";
import { readerOutputTrustBindingOf, readerSchemaHash, type ReaderField } from "@ai-orchestrator/shared";
import type { EditorNodeData } from "../lib/workflow";
import * as api from "../lib/api";
import { readerStatus, withFieldType, withReaderTrustKeys } from "../lib/quarantined-reader";
import { NodeInspector } from "./NodeConfigModal";

vi.mock("../lib/api", async () => {
  const actual = await vi.importActual<typeof import("../lib/api")>("../lib/api");
  return { ...actual, fetchProviderModels: vi.fn(), previewExpression: vi.fn(), setReaderOutputTrust: vi.fn() };
});

const FIELDS: ReaderField[] = [
  { name: "category", type: "choice", options: ["billing", "bug"], required: true },
  { name: "urgent", type: "yes_no" }
];

function props(
  config: Record<string, unknown>,
  extra: { onSave?: ReturnType<typeof vi.fn>; admin?: boolean; onReaderTrustSaved?: ReturnType<typeof vi.fn> } = {}
): Parameters<typeof NodeInspector>[0] {
  return {
    node: { id: "reader", type: "workflowNode", position: { x: 0, y: 0 }, data: { label: "Reader", nodeType: "quarantined_reader", config } } as Node<EditorNodeData>,
    inputOptions: [],
    executionResult: null,
    nodeLabels: new Map(),
    onNavigateNode: vi.fn(),
    workflowContext: { id: "wf-1", name: "Workflow 1", vars: {} },
    pinnedData: {},
    showRuntimeInspection: true,
    secrets: [],
    onRefreshSecrets: vi.fn(),
    mcpServerDefinitions: [],
    onClose: vi.fn(),
    onSave: extra.onSave ?? vi.fn(),
    onExecuteStep: vi.fn(),
    onPinNodeOutput: vi.fn(),
    onUnpinNodeOutput: vi.fn(),
    canSetTriggerTrust: extra.admin === true,
    ...(extra.onReaderTrustSaved ? { onReaderTrustSaved: extra.onReaderTrustSaved } : {})
  };
}

const allowedConfig = (fields: ReaderField[] = FIELDS) => {
  const config = { fields, inputKey: "text", readerOutputTrust: "user" };
  return { ...config, readerOutputTrustFor: readerOutputTrustBindingOf({ type: "quarantined_reader", config }) };
};

describe("Quarantined Reader helpers", () => {
  it("say what the output counts as, and why", () => {
    expect(readerStatus("quarantined_reader", { fields: FIELDS }).text).toMatch(/Every field is closed/);
    expect(readerStatus("quarantined_reader", allowedConfig())).toMatchObject({ tone: "user" });
    expect(readerStatus("quarantined_reader", { ...allowedConfig(), fields: [...FIELDS, { name: "note", type: "text" }] }).text).toBe(
      "Output stays outside content because of: note (text)."
    );
    expect(readerStatus("quarantined_reader", { ...allowedConfig(), fields: [FIELDS[0]!] })).toMatchObject({ tone: "reset" });
    expect(readerStatus("quarantined_reader", { fields: [] })).toMatchObject({ tone: "invalid" });
    expect(readerStatus("quarantined_reader", { fields: [...FIELDS, { name: "ref", type: "identifier" }] }).text).toBe(
      "Output stays outside content because of: ref (identifier)."
    );
    const rows: ReaderField[] = [{ name: "rows", type: "list", maxItems: 50, items: { type: "group", fields: [{ name: "a", type: "country" }, { name: "b", type: "currency" }, { name: "c", type: "country" }] } }];
    expect(readerStatus("quarantined_reader", { fields: rows }).text).toMatch(/^Output stays outside content: it can reach \d+ characters/);
  });

  it("take the keys the server stored, and keep a field's name on a type change", () => {
    const binding = allowedConfig().readerOutputTrustFor;
    expect(withReaderTrustKeys({ fields: FIELDS, inputKey: "text" }, { readerOutputTrust: "user", readerOutputTrustFor: binding })).toEqual(allowedConfig());
    expect(withReaderTrustKeys(allowedConfig(), { readerOutputTrust: null, readerOutputTrustFor: null })).toEqual({ fields: FIELDS, inputKey: "text" });
    expect(withFieldType({ name: "amount", type: "text", required: true }, "number")).toEqual({ name: "amount", type: "number", min: 0, max: 100, required: true });
  });
});

describe("Quarantined Reader config", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(api.previewExpression).mockResolvedValue({ ok: true, result: "" });
  });

  it("a builder edits fields and sees the allowance reset, but cannot change it", async () => {
    const user = userEvent.setup();
    const onSave = vi.fn();
    render(<NodeInspector {...props(allowedConfig(), { onSave })} />);
    expect(screen.getByTestId("reader-status").textContent).toMatch(/an admin allowed it/);
    expect(screen.getByTestId("reader-trust-state").textContent).toBe("On for these fields.");
    expect(screen.queryByRole("button", { name: "Allow for these fields" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Turn off" })).toBeNull();
    expect(screen.getByTestId("reader-trust-field").textContent).toContain("Only an admin can change this.");
    await user.click(screen.getByRole("button", { name: "Add field" }));
    expect(screen.getByTestId("reader-status").textContent).toMatch(/Fields changed since an admin allowed this reader/);
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    const saved = (onSave.mock.calls[0]![0] as { config: Record<string, unknown> }).config;
    // The builder's save keeps the admin's setting and its old binding: the server sees no trust change.
    expect(saved.readerOutputTrust).toBe("user");
    expect(saved.readerOutputTrustFor).toEqual(allowedConfig().readerOutputTrustFor);
    expect((saved.fields as ReaderField[]).map((field) => field.name)).toEqual(["category", "urgent", "field_3"]);
  });

  it("an open field keeps the output outside content", async () => {
    const user = userEvent.setup();
    render(<NodeInspector {...props({ fields: FIELDS }, { admin: true })} />);
    await user.selectOptions(screen.getByLabelText("urgent type"), "email");
    expect(screen.getByTestId("reader-status").textContent).toBe("Output stays outside content because of: urgent (email).");
  });

  it("an admin allows it through the server for the fields shown, and the editor takes what the server stored", async () => {
    const user = userEvent.setup();
    const onSave = vi.fn();
    const onReaderTrustSaved = vi.fn();
    const stored = allowedConfig();
    vi.mocked(api.setReaderOutputTrust).mockResolvedValue({ ok: true, nodeId: "reader", readerOutputTrust: "user", readerOutputTrustFor: stored.readerOutputTrustFor });
    render(<NodeInspector {...props({ fields: FIELDS, inputKey: "text" }, { admin: true, onSave, onReaderTrustSaved })} />);
    expect(screen.getByTestId("reader-trust-state").textContent).toBe("Off.");
    await user.click(screen.getByRole("button", { name: "Allow for these fields" }));
    expect(api.setReaderOutputTrust).toHaveBeenCalledWith("wf-1", "reader", { allowed: true, schemaHash: readerSchemaHash(FIELDS) });
    expect(onReaderTrustSaved).toHaveBeenCalledWith("reader", expect.objectContaining({ readerOutputTrust: "user" }));
    expect(screen.getByTestId("reader-status").textContent).toMatch(/an admin allowed it/);
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    expect((onSave.mock.calls[0]![0] as { config: Record<string, unknown> }).config).toEqual(stored);

    // Turning it off goes through the server too.
    vi.mocked(api.setReaderOutputTrust).mockResolvedValue({ ok: true, nodeId: "reader", readerOutputTrust: null, readerOutputTrustFor: null });
    await user.click(screen.getByRole("button", { name: "Turn off" }));
    expect(api.setReaderOutputTrust).toHaveBeenLastCalledWith("wf-1", "reader", { allowed: false });
    expect(screen.getByTestId("reader-trust-state").textContent).toBe("Off.");
  });

  it("shows the server's refusal, and offers nothing for open fields", async () => {
    const user = userEvent.setup();
    vi.mocked(api.setReaderOutputTrust).mockRejectedValue(new Error("The reader's fields are not the saved ones. Save the workflow, check its fields, then allow it again."));
    render(<NodeInspector {...props({ ...allowedConfig(), fields: [FIELDS[0]!] }, { admin: true })} />);
    expect(screen.getByTestId("reader-trust-state").textContent).toMatch(/earlier version of the fields/);
    await user.click(screen.getByRole("button", { name: "Allow for these fields" }));
    expect(screen.getByTestId("reader-trust-error").textContent).toMatch(/not the saved ones/);
  });

  it("disables the allowance for fields that cannot have one", async () => {
    render(<NodeInspector {...props({ fields: [...FIELDS, { name: "note", type: "text" }] }, { admin: true })} />);
    expect((screen.getByRole("button", { name: "Allow for these fields" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("imports a JSON Schema subset and refuses the rest with a reason", async () => {
    const user = userEvent.setup();
    const onSave = vi.fn();
    render(<NodeInspector {...props({ fields: FIELDS }, { onSave })} />);
    await user.click(screen.getByText("Import or copy a JSON Schema"));
    const box = screen.getByLabelText("Reader JSON Schema");
    await user.click(box);
    await user.paste(JSON.stringify({ type: "object", properties: { code: { type: "string", pattern: ".{0,200}" } } }));
    await user.click(screen.getByRole("button", { name: "Replace fields" }));
    expect(screen.getByTestId("reader-import-errors").textContent).toMatch(/code: a custom pattern/);
    await user.clear(box);
    await user.paste(JSON.stringify({ type: "object", properties: { priority: { enum: ["low", "high"] }, due: { type: "string", format: "date" } }, required: ["priority"] }));
    await user.click(screen.getByRole("button", { name: "Replace fields" }));
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    const saved = (onSave.mock.calls[0]![0] as { config: Record<string, unknown> }).config;
    expect(saved.fields).toEqual([
      { name: "priority", type: "choice", options: ["low", "high"], required: true },
      { name: "due", type: "date" }
    ]);
  });
});
