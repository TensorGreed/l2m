import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { McpTrustedIssuer, McpTrustedIssuersView } from "@ai-orchestrator/shared";
import * as api from "../lib/api";
import { ClientIdentity, describeClientIdentity } from "./McpClientIdentity";
import { ClientNetwork } from "./McpClientNetwork";
import { TrustedIssuers } from "./McpTrustedIssuers";

vi.mock("../lib/api", async () => {
  const actual = await vi.importActual<typeof import("../lib/api")>("../lib/api");
  return {
    ...actual,
    updateMcpClientNetwork: vi.fn(),
    updateMcpClientIdentities: vi.fn(),
    createMcpTrustedIssuer: vi.fn(),
    updateMcpTrustedIssuer: vi.fn(),
    deleteMcpTrustedIssuer: vi.fn(),
    testMcpTrustedIssuer: vi.fn()
  };
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const client: api.McpClientView = {
  id: "mcc_1",
  name: "Indexer",
  tokenPrefix: "l2m_mcp_abcdefghijkl",
  toolsetIds: ["mts_1"],
  role: "builder",
  createdBy: "usr_1",
  createdByEmail: "admin@example.com",
  expiresAt: null,
  lastUsedAt: null,
  revokedAt: null,
  createdAt: "2026-12-15T10:00:00.000Z",
  rateLimit: null,
  allowedIps: [],
  certFingerprints: [],
  certSubject: null,
  tokenEnabled: true,
  certIssuerCas: [],
  federatedIdentities: [],
  status: "active",
  effectiveRole: "builder",
  activeSessions: 0,
  usage: { calls: 0, errors: 0, lastCalledAt: null }
};

const issuer: McpTrustedIssuer = {
  id: "mti_1",
  name: "Production cluster",
  issuer: "https://k8s.example.test",
  jwksUri: null,
  audiences: [],
  subjectClaim: "sub",
  requireAtJwt: false,
  enabled: true,
  createdBy: "admin@example.com",
  createdAt: "2026-12-15T10:00:00.000Z",
  updatedAt: "2026-12-15T10:00:00.000Z"
};

describe("v83 — a client's workload identity", () => {
  it("summarises how the client signs in", () => {
    expect(describeClientIdentity(client)).toBe("token");
    expect(describeClientIdentity({ tokenEnabled: false, federatedIdentities: [{ issuerId: "mti_1", subject: "a" }] })).toBe("token off · 1 issuer identity");
  });

  it("shows the audiences to register, saves identities, and keeps the token switch on until there is another way in", async () => {
    const user = userEvent.setup();
    const onSaved = vi.fn();
    const mapped = { ...client, federatedIdentities: [{ issuerId: "mti_1", subject: "system:serviceaccount:agents:indexer" }] };
    vi.mocked(api.updateMcpClientIdentities).mockResolvedValue({
      identities: [{ clientId: "mcc_1", issuerId: "mti_1", subject: "system:serviceaccount:agents:indexer", createdAt: "" }],
      client: mapped
    });
    render(<ClientIdentity client={client} issuers={[issuer]} gatewayBaseUrl="https://gw.example.test" toolsetSlugs={["agents"]} isAdmin onSaved={onSaved} />);
    expect(screen.getByText("https://gw.example.test/mcp")).toBeTruthy();
    expect(screen.getByText("https://gw.example.test/mcp/agents")).toBeTruthy();
    const token = screen.getByLabelText("Client token") as HTMLInputElement;
    expect(token.checked).toBe(true);
    expect(token.disabled).toBe(true);

    await user.click(screen.getByRole("button", { name: "+ Add identity" }));
    await user.type(screen.getByLabelText("Subject 1"), "system:serviceaccount:agents:indexer");
    await user.click(screen.getByRole("button", { name: "Save identities" }));
    await waitFor(() =>
      expect(api.updateMcpClientIdentities).toHaveBeenCalledWith("mcc_1", [{ issuerId: "mti_1", subject: "system:serviceaccount:agents:indexer" }])
    );
    expect(onSaved).toHaveBeenCalledWith(mapped);
  });

  it("turns the token off for a client with an identity, after confirming", async () => {
    const user = userEvent.setup();
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const mapped = { ...client, federatedIdentities: [{ issuerId: "mti_1", subject: "agent" }] };
    vi.mocked(api.updateMcpClientNetwork).mockResolvedValue({ client: { ...mapped, tokenEnabled: false } });
    const onSaved = vi.fn();
    render(<ClientIdentity client={mapped} issuers={[issuer]} gatewayBaseUrl={null} toolsetSlugs={[]} isAdmin onSaved={onSaved} />);
    expect(screen.getByText("Set MCP_GATEWAY_PUBLIC_URL to accept tokens from trusted issuers.")).toBeTruthy();
    const token = screen.getByLabelText("Client token") as HTMLInputElement;
    expect(token.disabled).toBe(false);
    await user.click(token);
    await waitFor(() => expect(api.updateMcpClientNetwork).toHaveBeenCalledWith("mcc_1", { tokenEnabled: false }));
    expect(onSaved).toHaveBeenCalledWith(expect.objectContaining({ tokenEnabled: false }));
  });
});

describe("v83 — CA pins in the client's network settings", () => {
  it("needs a subject with a CA pin and sends the PEM blocks", async () => {
    const user = userEvent.setup();
    const pem = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----";
    vi.mocked(api.updateMcpClientNetwork).mockResolvedValue({ client });
    render(<ClientNetwork client={client} isAdmin onSaved={() => undefined} />);
    await user.click(screen.getByLabelText("Issuing CA certificates"));
    await user.paste(pem);
    await user.click(screen.getByRole("button", { name: "Save network settings" }));
    expect(await screen.findByText(/A CA pin needs a subject pin that names its kind/)).toBeTruthy();
    expect(api.updateMcpClientNetwork).not.toHaveBeenCalled();
    await user.type(screen.getByLabelText("Certificate subject pin"), "URI:spiffe://example.org/agent");
    await user.click(screen.getByRole("button", { name: "Save network settings" }));
    await waitFor(() =>
      expect(api.updateMcpClientNetwork).toHaveBeenCalledWith("mcc_1", {
        allowedIps: [],
        certFingerprints: [],
        certSubject: "URI:spiffe://example.org/agent",
        certIssuerCas: [pem]
      })
    );
  });
});

describe("v83 — trusted issuers", () => {
  const view: McpTrustedIssuersView = {
    issuers: [{ ...issuer, identityCount: 2 }],
    gatewayBaseUrl: "https://gw.example.test",
    gatewayAudience: "https://gw.example.test/mcp",
    problem: null
  };

  it("lists issuers, tests keys, and adds one", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    vi.mocked(api.testMcpTrustedIssuer).mockResolvedValue({ ok: true, jwksUri: "https://k8s.example.test/keys", keyCount: 2 });
    vi.mocked(api.createMcpTrustedIssuer).mockResolvedValue({ issuer: { ...issuer, id: "mti_2", identityCount: 0 } });
    render(<TrustedIssuers view={view} onChange={onChange} />);
    expect(screen.getByText("Production cluster")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Test" }));
    expect(await screen.findByText("2 signing keys at https://k8s.example.test/keys")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "+ Add issuer" }));
    await user.type(screen.getByLabelText("Issuer name"), "CI");
    await user.type(screen.getByLabelText("Issuer URL"), "https://token.actions.example.test");
    await user.type(screen.getByLabelText("Extra audiences"), "api://l2m");
    await user.click(screen.getByRole("button", { name: "Add issuer" }));
    await waitFor(() =>
      expect(api.createMcpTrustedIssuer).toHaveBeenCalledWith({
        name: "CI",
        issuer: "https://token.actions.example.test",
        jwksUri: null,
        audiences: ["api://l2m"],
        subjectClaim: "sub",
        requireAtJwt: false
      })
    );
    expect(onChange).toHaveBeenCalled();
  });

  it("removes an issuer in use together with its identities, after confirming", async () => {
    const user = userEvent.setup();
    vi.spyOn(window, "confirm").mockReturnValue(true);
    vi.mocked(api.deleteMcpTrustedIssuer).mockResolvedValue(undefined);
    render(<TrustedIssuers view={view} onChange={() => undefined} />);
    await user.click(screen.getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(api.deleteMcpTrustedIssuer).toHaveBeenCalledWith("mti_1", true));
  });

  it("says what is missing when no public URL is set", () => {
    render(<TrustedIssuers view={{ ...view, gatewayBaseUrl: null, gatewayAudience: null, problem: "Set MCP_GATEWAY_PUBLIC_URL: tokens are checked against the gateway's own URL." }} onChange={() => undefined} />);
    expect(screen.getByText(/Set MCP_GATEWAY_PUBLIC_URL/)).toBeTruthy();
  });
});
