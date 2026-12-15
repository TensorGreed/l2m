/**
 * v84 — store contract: trusted issuers, issuer + subject identities of gateway clients, and the two v84 client columns
 * (token switch, CA pins) and the rotation expiry cap, on both stores.
 */
import { expect, it } from "vitest";
import type { Store } from "../store.js";
import type { McpTrustedIssuerWrite } from "../mcp-identity-store.js";
import { describeStoreContract } from "../../test-support/test-store.js";

const NOW = "2026-12-15T10:00:00.000Z";
const LATER = "2026-12-15T11:00:00.000Z";

function issuer(overrides: Partial<McpTrustedIssuerWrite> = {}): McpTrustedIssuerWrite {
  return {
    id: "mti_1",
    name: "Cluster",
    issuer: "https://k8s.example.test",
    jwksUri: null,
    audiences: ["api://l2m"],
    subjectClaim: "sub",
    requireAtJwt: false,
    enabled: true,
    createdBy: "admin@example.com",
    now: NOW,
    ...overrides
  };
}

async function client(store: Store, id: string) {
  return await store.createMcpClient({ id, name: id, tokenPrefix: `pre-${id}`, tokenHash: "h", toolsetIds: [], role: "operator", createdBy: null, createdByEmail: null, expiresAt: null });
}

describeStoreContract("store contract: MCP workload identity", (ctx) => {
  it("trusted issuers: create, refuse a duplicate issuer URL, list in creation order, update, delete", async () => {
    const store = ctx.store();
    const created = await store.createMcpTrustedIssuer(issuer());
    expect(created).toEqual({
      status: "created",
      issuer: {
        id: "mti_1",
        name: "Cluster",
        issuer: "https://k8s.example.test",
        jwksUri: null,
        audiences: ["api://l2m"],
        subjectClaim: "sub",
        requireAtJwt: false,
        enabled: true,
        createdBy: "admin@example.com",
        createdAt: NOW,
        updatedAt: NOW
      }
    });
    expect(await store.createMcpTrustedIssuer(issuer({ id: "mti_dup" }))).toEqual({ status: "duplicate" });
    await store.createMcpTrustedIssuer(issuer({ id: "mti_2", issuer: "https://ci.example.test", now: LATER }));
    expect((await store.listMcpTrustedIssuers()).map((entry) => entry.id)).toEqual(["mti_1", "mti_2"]);

    const updated = await store.updateMcpTrustedIssuer("mti_1", { enabled: false, audiences: [], subjectClaim: "client_id", requireAtJwt: true, jwksUri: "https://k8s.example.test/keys" }, LATER);
    expect(updated).toMatchObject({ enabled: false, audiences: [], subjectClaim: "client_id", requireAtJwt: true, jwksUri: "https://k8s.example.test/keys", updatedAt: LATER, createdAt: NOW });
    expect(await store.updateMcpTrustedIssuer("missing", { name: "x" }, LATER)).toBeNull();
    expect(await store.getMcpTrustedIssuer("missing")).toBeNull();

    expect(await store.deleteMcpTrustedIssuer("mti_2", { force: false })).toEqual({ status: "deleted", identities: 0 });
    expect(await store.deleteMcpTrustedIssuer("mti_2", { force: false })).toEqual({ status: "not_found" });
  });

  it("identities: one workload maps to one client; a replace is all or nothing; an issuer in use needs force", async () => {
    const store = ctx.store();
    await store.createMcpTrustedIssuer(issuer());
    await store.createMcpTrustedIssuer(issuer({ id: "mti_2", issuer: "https://ci.example.test" }));
    await client(store, "c1");
    await client(store, "c2");

    const first = await store.replaceMcpClientFederatedIdentities(
      "c1",
      [
        { issuerId: "mti_1", subject: "system:serviceaccount:agents:indexer" },
        { issuerId: "mti_2", subject: "repo:acme/agents:ref:refs/heads/main" }
      ],
      NOW
    );
    expect(first.status).toBe("replaced");
    expect(await store.findMcpClientIdByFederatedIdentity("mti_1", "system:serviceaccount:agents:indexer")).toBe("c1");
    expect(await store.findMcpClientIdByFederatedIdentity("mti_2", "system:serviceaccount:agents:indexer")).toBeNull();

    // c2 asks for a pair c1 holds: refused, and c2's own earlier pair stays.
    await store.replaceMcpClientFederatedIdentities("c2", [{ issuerId: "mti_1", subject: "other" }], NOW);
    const taken = await store.replaceMcpClientFederatedIdentities(
      "c2",
      [
        { issuerId: "mti_1", subject: "new-one" },
        { issuerId: "mti_1", subject: "system:serviceaccount:agents:indexer" }
      ],
      LATER
    );
    expect(taken).toEqual({ status: "taken", issuerId: "mti_1", subject: "system:serviceaccount:agents:indexer", clientId: "c1" });
    expect((await store.listMcpClientFederatedIdentities({ clientId: "c2" })).map((entry) => entry.subject)).toEqual(["other"]);
    expect(await store.findMcpClientIdByFederatedIdentity("mti_1", "new-one")).toBeNull();

    expect((await store.listMcpClientFederatedIdentities({ issuerId: "mti_1" })).map((entry) => `${entry.clientId}:${entry.subject}`)).toEqual([
      "c1:system:serviceaccount:agents:indexer",
      "c2:other"
    ]);
    expect((await store.listMcpClientFederatedIdentities()).length).toBe(3);

    // A revoked client keeps its identities (so its subject cannot be re-mapped silently).
    await store.revokeMcpClient("c1");
    expect(await store.findMcpClientIdByFederatedIdentity("mti_1", "system:serviceaccount:agents:indexer")).toBe("c1");

    expect(await store.deleteMcpTrustedIssuer("mti_1", { force: false })).toEqual({ status: "in_use", identities: 2 });
    expect(await store.getMcpTrustedIssuer("mti_1")).not.toBeNull();
    expect(await store.deleteMcpTrustedIssuer("mti_1", { force: true })).toEqual({ status: "deleted", identities: 2 });
    expect(await store.listMcpClientFederatedIdentities({ issuerId: "mti_1" })).toEqual([]);
    expect((await store.listMcpClientFederatedIdentities({ clientId: "c1" })).map((entry) => entry.issuerId)).toEqual(["mti_2"]);

    // Clearing a client's identities.
    expect(await store.replaceMcpClientFederatedIdentities("c1", [], LATER)).toEqual({ status: "replaced", identities: [] });
  });

  it("clients: the token switch and CA pins default to on and none, change only when given; a rotation may cap the expiry", async () => {
    const store = ctx.store();
    const created = await client(store, "c1");
    expect(created).toMatchObject({ tokenEnabled: true, certIssuerCas: [] });
    const pin = { pem: "-----BEGIN CERTIFICATE-----\nAA==\n-----END CERTIFICATE-----\n", fingerprint256: "a".repeat(64), subject: "CN=Agents CA" };
    const pinned = await store.updateMcpClientNetwork("c1", { allowedIps: [], certFingerprints: [], certSubject: "spiffe://example.org/agent", certIssuerCas: [pin], tokenEnabled: false });
    expect(pinned).toMatchObject({ tokenEnabled: false, certIssuerCas: [pin], certSubject: "spiffe://example.org/agent" });
    // Without the v84 fields, they stay.
    const kept = await store.updateMcpClientNetwork("c1", { allowedIps: ["10.0.0.0/8"], certFingerprints: [], certSubject: "spiffe://example.org/agent" });
    expect(kept).toMatchObject({ tokenEnabled: false, certIssuerCas: [pin], allowedIps: ["10.0.0.0/8"] });
    expect((await store.findMcpClientByTokenPrefix("pre-c1"))?.tokenEnabled).toBe(false);

    const capped = await store.rotateMcpClient({
      id: "c1",
      expectedTokenPrefix: "pre-c1",
      tokenPrefix: "pre-c1b",
      tokenHash: "h2",
      previousExpiresAt: null,
      now: NOW,
      expiresAt: "2027-01-14T10:00:00.000Z"
    });
    expect(capped.status).toBe("rotated");
    expect((await store.getMcpClient("c1"))?.expiresAt).toBe("2027-01-14T10:00:00.000Z");
    const unchanged = await store.rotateMcpClient({ id: "c1", expectedTokenPrefix: "pre-c1b", tokenPrefix: "pre-c1c", tokenHash: "h3", previousExpiresAt: null, now: LATER });
    expect(unchanged.status).toBe("rotated");
    expect((await store.getMcpClient("c1"))?.expiresAt).toBe("2027-01-14T10:00:00.000Z");
  });
});
