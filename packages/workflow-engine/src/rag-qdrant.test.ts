/**
 * Qdrant's REST API upserts points with PUT /collections/{name}/points; POST on that path retrieves points by id
 * (it answers "missing field ids" and writes nothing). Search stays POST /points/search.
 */
import { describe, expect, it } from "vitest";
import { QdrantVectorStoreAdapter, TokenEmbeddingAdapter, type RagFetch } from "./rag-adapters";

function recordingFetch(body: unknown) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetcher: RagFetch = async (url, init) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { calls, fetcher };
}

describe("QdrantVectorStoreAdapter", () => {
  it("upserts points with PUT /collections/{name}/points?wait=true", async () => {
    const { calls, fetcher } = recordingFetch({ result: { operation_id: 1, status: "completed" }, status: "ok" });
    const store = new QdrantVectorStoreAdapter({ fetcher, endpoint: "http://qdrant.local:6333/", collectionName: "my docs", apiKey: "k" });

    await store.upsert([{ id: "doc-1", text: "hello world", metadata: { source: "a" } }], new TokenEmbeddingAdapter());

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("http://qdrant.local:6333/collections/my%20docs/points?wait=true");
    expect(calls[0].init.method).toBe("PUT");
    expect((calls[0].init.headers as Record<string, string>)["api-key"]).toBe("k");
    const sent = JSON.parse(String(calls[0].init.body)) as { points: Array<{ id: string; vector: number[]; payload: Record<string, unknown> }> };
    expect(sent.points).toHaveLength(1);
    expect(sent.points[0].id).toBe("doc-1");
    expect(sent.points[0].vector.length).toBeGreaterThan(0);
    expect(sent.points[0].payload).toEqual({ content: "hello world", metadata: { source: "a" } });
  });

  it("searches with POST /collections/{name}/points/search", async () => {
    const { calls, fetcher } = recordingFetch({ result: [{ id: "doc-1", score: 0.9, payload: { content: "hello world", metadata: {} } }] });
    const store = new QdrantVectorStoreAdapter({ fetcher, endpoint: "http://qdrant.local:6333", collectionName: "docs" });

    const found = await store.similaritySearch("hello", 3, new TokenEmbeddingAdapter());

    expect(calls[0].url).toBe("http://qdrant.local:6333/collections/docs/points/search");
    expect(calls[0].init.method).toBe("POST");
    expect(found.map((document) => document.text)).toEqual(["hello world"]);
  });
});
