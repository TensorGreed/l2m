import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "../lib/api";
import { KnowledgeBasePage } from "./KnowledgeBasePage";
import { describeAccessKey, isAccessKey, parseAccessKeys, withRetrieveAs } from "../lib/knowledge-access";

vi.mock("../lib/api", async () => {
  const actual = await vi.importActual<typeof import("../lib/api")>("../lib/api");
  return {
    ...actual,
    fetchKnowledgeBases: vi.fn(),
    fetchKnowledgeBase: vi.fn(),
    fetchKnowledgeBaseChunks: vi.fn(),
    fetchKnowledgeBaseAccessOptions: vi.fn(),
    updateKnowledgeBase: vi.fn(),
    grantKnowledgeBaseSourcesWithoutAccess: vi.fn(),
    setKnowledgeBaseSourceAccess: vi.fn(),
    uploadKnowledgeBaseDocument: vi.fn()
  };
});

const kb = (documentAccess: "everyone" | "per_document") => ({
  id: "kb_1",
  name: "Handbook",
  description: null,
  projectId: "default",
  embedderId: "token-embedder",
  embedderConfig: {},
  dimensions: 256,
  chunkCount: 3,
  createdBy: null,
  createdAt: "",
  updatedAt: "",
  documentAccess
});

const OPTIONS = {
  users: [{ id: "u1", email: "alice@example.com", kind: "user" as const, key: "user:u1" }],
  groups: [{ name: "hr", key: "group:hr" }],
  clients: []
};

describe("knowledge base document access", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(api.fetchKnowledgeBases).mockResolvedValue({ knowledgeBases: [kb("per_document")] } as never);
    vi.mocked(api.fetchKnowledgeBaseChunks).mockResolvedValue({ chunks: [] } as never);
    vi.mocked(api.fetchKnowledgeBaseAccessOptions).mockResolvedValue(OPTIONS);
    vi.mocked(api.fetchKnowledgeBase).mockResolvedValue({
      knowledgeBase: kb("per_document"),
      sources: [
        { sourceId: "salaries", chunkCount: 1, access: [{ key: "group:hr", origin: "manual" }] },
        { sourceId: "old", chunkCount: 2, access: [] }
      ],
      sourcesWithoutAccess: 1
    } as never);
  });

  it("shows admins the sources without access and gives them a list", async () => {
    const user = userEvent.setup();
    vi.mocked(api.grantKnowledgeBaseSourcesWithoutAccess).mockResolvedValue({ updated: 1, sourcesWithoutAccess: 0 });
    render(<KnowledgeBasePage isAdmin activeProjectId={null} currentUserId="u1" />);
    const warning = await screen.findByTestId("kb-sources-without-access");
    expect(warning).toHaveTextContent("1 source has no access set");
    expect(await screen.findByText("Group: hr")).toBeInTheDocument();
    expect(screen.getByText("Not set: hidden")).toBeInTheDocument();
    await user.selectOptions(within(warning).getByLabelText("Add to access"), "everyone");
    await user.click(within(warning).getByRole("button", { name: "Apply to 1 source" }));
    expect(api.grantKnowledgeBaseSourcesWithoutAccess).toHaveBeenCalledWith("kb_1", ["everyone"]);
  });

  it("edits a source's access list", async () => {
    const user = userEvent.setup();
    vi.mocked(api.setKnowledgeBaseSourceAccess).mockResolvedValue({ sourceId: "salaries", access: [] });
    render(<KnowledgeBasePage isAdmin activeProjectId={null} currentUserId="u1" />);
    await user.click(await screen.findByRole("button", { name: "Edit access for salaries" }));
    const editor = screen.getAllByTestId("kb-access-editor").at(-1)!;
    await user.type(within(editor).getByLabelText("Group name"), "payroll");
    await user.click(within(editor).getByRole("button", { name: "Add group" }));
    await user.click(screen.getByRole("button", { name: "Save access" }));
    expect(api.setKnowledgeBaseSourceAccess).toHaveBeenCalledWith("kb_1", "salaries", ["group:hr", "group:payroll"]);
  });

  it("requires a builder's upload to say who may see it", async () => {
    const user = userEvent.setup();
    vi.mocked(api.uploadKnowledgeBaseDocument).mockResolvedValue({ sourceId: "notes", documentsLoaded: 1, chunksInserted: 1, dimensions: 256 });
    render(<KnowledgeBasePage isAdmin={false} activeProjectId={null} currentUserId="u2" />);
    expect(await screen.findByTestId("kb-document-access-note")).toBeInTheDocument();
    expect(screen.queryByTestId("kb-document-access")).toBeNull();
    expect(api.fetchKnowledgeBaseAccessOptions).not.toHaveBeenCalled();
    await user.type(screen.getByPlaceholderText("Paste text, markdown, HTML, CSV, or JSON here…"), "My notes");
    const upload = screen.getByRole("button", { name: "Upload & ingest" });
    expect(upload).toBeDisabled();
    await user.selectOptions(screen.getByLabelText("Add to access"), "user:u2");
    await waitFor(() => expect(upload).toBeEnabled());
    await user.click(upload);
    expect(api.uploadKnowledgeBaseDocument).toHaveBeenCalledWith("kb_1", expect.objectContaining({ access: ["user:u2"] }));
  });

  it("leaves a knowledge base on everyone as it was: no access fields", async () => {
    vi.mocked(api.fetchKnowledgeBase).mockResolvedValue({ knowledgeBase: kb("everyone"), sources: [{ sourceId: "a", chunkCount: 1 }] } as never);
    vi.mocked(api.fetchKnowledgeBases).mockResolvedValue({ knowledgeBases: [kb("everyone")] } as never);
    render(<KnowledgeBasePage isAdmin={false} activeProjectId={null} currentUserId="u2" />);
    expect(await screen.findByText("a")).toBeInTheDocument();
    expect(screen.queryByTestId("kb-access-editor")).toBeNull();
    expect(screen.queryByTestId("kb-document-access-note")).toBeNull();
  });
});

describe("access keys", () => {
  it("reads and checks keys", () => {
    expect(isAccessKey("everyone")).toBe(true);
    expect(isAccessKey("group:hr team")).toBe(true);
    expect(isAccessKey("group: hr")).toBe(false);
    expect(isAccessKey("team:hr")).toBe(false);
    expect(parseAccessKeys("everyone, group:hr, nope, group:hr")).toEqual({ keys: ["everyone", "group:hr"], invalid: ["nope"] });
    expect(describeAccessKey("user:u1", OPTIONS)).toBe("alice@example.com");
    expect(describeAccessKey("user:u1", OPTIONS, "user:u1")).toBe("Only me");
  });

  it("sets and clears a trigger's retrieve-as, dropping its binding", () => {
    const bound = { path: "x", retrieveAs: "group:a", retrieveAsFor: { nodeType: "webhook_input" } };
    expect(withRetrieveAs(bound, "group:b")).toEqual({ path: "x", retrieveAs: "group:b" });
    expect(withRetrieveAs(bound, "")).toEqual({ path: "x" });
  });
});
