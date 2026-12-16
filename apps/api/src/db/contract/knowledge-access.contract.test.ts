/**
 * v85 — store contract: per-document access for knowledge bases, on both stores. A read made for an asker
 * (`accessKeys`) of a per-document knowledge base returns only the sources whose list shares a key with the asker,
 * inside the same statement (keyword search's LIMIT never spends places on hidden sources), and marks the chunks whose
 * list lacks `everyone` as restricted. An `everyone` knowledge base reads as before.
 */
import { expect, it } from "vitest";
import { SourceAccessConflictError } from "../store.js";
import { describeStoreContract } from "../../test-support/test-store.js";

const v = (x: number) => [x, 1 - x, 0];

describeStoreContract("store contract: knowledge base document access", (ctx) => {
  async function seeded() {
    const store = ctx.store();
    await store.createKnowledgeBase({ id: "kb", name: "KB", embedderId: "hash" });
    await store.addKnowledgeBaseChunks({
      knowledgeBaseId: "kb",
      chunks: [
        { id: "hr-1", sourceId: "hr", chunkIndex: 0, content: "salary bands salary review", vector: v(0.9) },
        { id: "hr-2", sourceId: "hr", chunkIndex: 1, content: "salary salary salary", vector: v(0.8) }
      ],
      access: { keys: ["group:hr"], origin: "manual", createdBy: "admin@example.com", existing: "replace" }
    });
    await store.addKnowledgeBaseChunks({
      knowledgeBaseId: "kb",
      chunks: [{ id: "pub-1", sourceId: "handbook", chunkIndex: 0, content: "salary is paid monthly", vector: v(0.5) }],
      access: { keys: ["everyone"], origin: "manual", existing: "replace" }
    });
    await store.addKnowledgeBaseChunks({
      knowledgeBaseId: "kb",
      chunks: [{ id: "none-1", sourceId: "untagged", chunkIndex: 0, content: "salary notes", vector: v(0.4) }]
    });
    return store;
  }

  it("an everyone knowledge base reads every chunk, also for an asker, and marks none", async () => {
    const store = await seeded();
    expect((await store.getKnowledgeBase("kb"))?.documentAccess).toBe("everyone");
    const rows = await store.listKnowledgeBaseChunks("kb", { accessKeys: ["everyone"] });
    expect(rows.map((row) => row.id)).toEqual(["hr-1", "hr-2", "pub-1", "none-1"]);
    expect(rows.some((row) => row.restricted)).toBe(false);
    const found = await store.bm25SearchKnowledgeBase({ knowledgeBaseId: "kb", query: "salary", topK: 10, accessKeys: ["everyone"] });
    expect(found.map((row) => row.id).sort()).toEqual(["hr-1", "hr-2", "none-1", "pub-1"]);
    expect(await store.anyPerDocumentKnowledgeBase()).toBe(false);
  });

  it("per-document: only sources whose list shares a key; no list is nobody; restricted marked", async () => {
    const store = await seeded();
    expect(await store.updateKnowledgeBase("kb", { documentAccess: "per_document" })).toBe(true);
    expect(await store.anyPerDocumentKnowledgeBase()).toBe(true);

    const anonymous = await store.listKnowledgeBaseChunks("kb", { accessKeys: ["everyone"] });
    expect(anonymous.map((row) => row.id)).toEqual(["pub-1"]);
    expect(anonymous[0]?.restricted).toBeUndefined();

    const hr = await store.listKnowledgeBaseChunks("kb", { accessKeys: ["everyone", "user:u1", "group:hr"] });
    expect(hr.map((row) => [row.id, row.restricted ?? false])).toEqual([["hr-1", true], ["hr-2", true], ["pub-1", false]]);

    // Management reads (no keys) still see everything.
    expect((await store.listKnowledgeBaseChunks("kb")).length).toBe(4);

    // Keyword search filters inside the ranked query: topK 1 for anonymous still finds the public chunk.
    const top = await store.bm25SearchKnowledgeBase({ knowledgeBaseId: "kb", query: "salary", topK: 1, accessKeys: ["everyone"] });
    expect(top.map((row) => row.id)).toEqual(["pub-1"]);
    const hrTop = await store.bm25SearchKnowledgeBase({ knowledgeBaseId: "kb", query: "salary", topK: 5, accessKeys: ["everyone", "group:hr"] });
    expect(hrTop.map((row) => row.id).sort()).toEqual(["hr-1", "hr-2", "pub-1"]);
    expect(hrTop.find((row) => row.id === "hr-1")?.restricted).toBe(true);
    expect(hrTop.find((row) => row.id === "pub-1")?.restricted).toBeUndefined();

    expect((await store.listKnowledgeBaseChunkPreviews({ knowledgeBaseId: "kb", accessKeys: ["everyone"] })).map((row) => row.id)).toEqual(["pub-1"]);
    expect((await store.listKnowledgeBaseSources("kb", { accessKeys: ["everyone", "group:hr"] })).map((row) => row.sourceId)).toEqual(["handbook", "hr"]);
    expect((await store.listKnowledgeBaseSources("kb")).map((row) => row.sourceId)).toEqual(["handbook", "hr", "untagged"]);

    // A list change applies to the next read.
    await store.setKnowledgeBaseSourceAccess({ knowledgeBaseId: "kb", sourceId: "hr", keys: ["group:hr", "everyone"], origin: "manual" });
    expect((await store.listKnowledgeBaseChunks("kb", { accessKeys: ["everyone"] })).map((row) => row.id)).toEqual(["hr-1", "hr-2", "pub-1"]);
  });

  it("access lists: replace per origin, count and grant sources without one, delete with the source and the knowledge base", async () => {
    const store = await seeded();
    await store.setKnowledgeBaseSourceAccess({ knowledgeBaseId: "kb", sourceId: "hr", keys: ["group:hr-sync"], origin: "source" });
    expect((await store.listKnowledgeBaseSourceAccess("kb", "hr")).map((row) => [row.accessKey, row.origin])).toEqual([["group:hr", "manual"], ["group:hr-sync", "source"]]);
    // A re-sync replaces only the synced rows.
    await store.setKnowledgeBaseSourceAccess({ knowledgeBaseId: "kb", sourceId: "hr", keys: ["group:people"], origin: "source" });
    expect((await store.listKnowledgeBaseSourceAccess("kb", "hr")).map((row) => row.accessKey)).toEqual(["group:hr", "group:people"]);
    const first = (await store.listKnowledgeBaseSourceAccess("kb", "hr"))[0];
    expect(first).toMatchObject({ sourceId: "hr", createdBy: "admin@example.com" });
    expect(first?.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    expect(await store.countKnowledgeBaseSourcesWithoutAccess("kb")).toBe(1);
    expect(await store.grantKnowledgeBaseSourcesWithoutAccess({ knowledgeBaseId: "kb", keys: ["group:ops", "user:u9"], createdBy: "a@x" })).toBe(1);
    expect(await store.countKnowledgeBaseSourcesWithoutAccess("kb")).toBe(0);
    expect((await store.listKnowledgeBaseSourceAccess("kb", "untagged")).map((row) => row.accessKey)).toEqual(["group:ops", "user:u9"]);
    expect(await store.grantKnowledgeBaseSourcesWithoutAccess({ knowledgeBaseId: "kb", keys: ["everyone"] })).toBe(0);

    await store.deleteKnowledgeBaseChunksBySource({ knowledgeBaseId: "kb", sourceId: "hr" });
    expect(await store.listKnowledgeBaseSourceAccess("kb", "hr")).toEqual([]);
    await store.deleteKnowledgeBase("kb");
    expect(await store.listKnowledgeBaseSourceAccess("kb")).toEqual([]);
  });

  it("require_same: chunks join an existing source only under its own list; a new source takes the list", async () => {
    const store = await seeded();
    const add = (sourceId: string, keys: string[]) =>
      store.addKnowledgeBaseChunks({
        knowledgeBaseId: "kb",
        chunks: [{ sourceId, chunkIndex: 5, content: "more", vector: v(0.1) }],
        access: { keys, origin: "manual", existing: "require_same" }
      });
    await expect(add("hr", ["everyone"])).rejects.toBeInstanceOf(SourceAccessConflictError);
    // An untagged source cannot be opened up by adding to it either.
    await expect(add("untagged", ["everyone"])).rejects.toBeInstanceOf(SourceAccessConflictError);
    expect((await store.getKnowledgeBase("kb"))?.chunkCount).toBe(4);
    expect(await add("hr", ["group:hr"])).toEqual({ inserted: 1, dimensions: 3 });
    expect(await add("fresh", ["user:u1"])).toEqual({ inserted: 1, dimensions: 3 });
    expect((await store.listKnowledgeBaseSourceAccess("kb", "fresh")).map((row) => row.accessKey)).toEqual(["user:u1"]);
    await expect(store.addKnowledgeBaseChunks({
      knowledgeBaseId: "kb",
      chunks: [{ chunkIndex: 0, content: "x", vector: v(0.2) }],
      access: { keys: ["everyone"], origin: "manual", existing: "replace" }
    })).rejects.toThrow(/source id/);
  });

  it("assigned groups, single sign-on groups, and a run's recorded asker", async () => {
    const store = ctx.store();
    await store.setRetrievalPrincipalGroups({ principal: "client:c1", groups: ["support", "ops", "support"], createdBy: "a@x" });
    expect(await store.listRetrievalPrincipalGroups("client:c1")).toEqual(["ops", "support"]);
    expect(await store.listAllRetrievalPrincipalGroups()).toEqual([{ principal: "client:c1", groups: ["ops", "support"] }]);
    await store.setRetrievalPrincipalGroups({ principal: "client:c1", groups: [] });
    expect(await store.listRetrievalPrincipalGroups("client:c1")).toEqual([]);

    await store.saveUser({ id: "u1", email: "u1@example.com", passwordHash: "x", role: "builder" });
    await store.upsertSsoIdentity({ id: "s1", userId: "u1", provider: "oidc", subject: "sub-1", attributes: { groups: ["eng", " eng ", 3] } });
    await store.upsertSsoIdentity({ id: "s2", userId: "u1", provider: "ldap", subject: "cn=u1" });
    const ssoGroups = await store.listSsoGroupsOfUser("u1");
    expect(ssoGroups.map(({ provider, groups }) => ({ provider, groups }))).toEqual([{ provider: "ldap", groups: [] }, { provider: "oidc", groups: ["eng"] }]);
    // When each identity was last updated (its sign-in), as an ISO time on both stores.
    for (const identity of ssoGroups) expect(Number.isFinite(Date.parse(identity.updatedAt))).toBe(true);

    // Deleting the person removes them from access lists and their assigned groups.
    await store.createKnowledgeBase({ id: "kb2", name: "KB2", embedderId: "hash" });
    await store.addKnowledgeBaseChunks({ knowledgeBaseId: "kb2", chunks: [{ sourceId: "s", chunkIndex: 0, content: "c", vector: [1] }], access: { keys: ["user:u1", "group:x"], origin: "manual", existing: "replace" } });
    await store.setRetrievalPrincipalGroups({ principal: "user:u1", groups: ["x"] });
    await store.deleteUser("u1");
    expect((await store.listKnowledgeBaseSourceAccess("kb2")).map((row) => row.accessKey)).toEqual(["group:x"]);
    expect(await store.listRetrievalPrincipalGroups("user:u1")).toEqual([]);

    await store.saveExecutionHistory({ id: "ex-1", workflowId: "wf-1", status: "success", startedAt: new Date().toISOString() });
    expect(await store.getExecutionRetrieval("ex-1")).toEqual({ askerJson: null, restrictedRead: false });
    await store.setExecutionRetrieval("ex-1", { askerJson: JSON.stringify({ kind: "anonymous" }), restrictedRead: true });
    // A later write never clears the restricted mark, nor an asker with none.
    await store.setExecutionRetrieval("ex-1", { askerJson: null, restrictedRead: false });
    expect(await store.getExecutionRetrieval("ex-1")).toEqual({ askerJson: JSON.stringify({ kind: "anonymous" }), restrictedRead: true });
    expect(await store.getExecutionRetrieval("missing")).toBeNull();
  });
});
