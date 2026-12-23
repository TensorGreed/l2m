/**
 * Qdrant's REST API upserts points with PUT /collections/{name}/points; POST on that path retrieves points by id
 * (it answers "missing field ids" and writes nothing). Search and scroll stay POST.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { QdrantConnectorAdapter } from "./qdrant";

const context = { resolveSecret: async () => undefined } as unknown as Parameters<QdrantConnectorAdapter["fetchData"]>[1];

function stubFetch(body: unknown) {
  const fetchMock = vi.fn(async (_url: string, _init: RequestInit) =>
    new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } })
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("QdrantConnectorAdapter", () => {
  it("add_documents upserts with PUT /collections/{name}/points?wait=true", async () => {
    const fetchMock = stubFetch({ result: { operation_id: 1, status: "completed" }, status: "ok" });
    await new QdrantConnectorAdapter().fetchData(
      {
        operation: "add_documents",
        endpoint: "http://qdrant.local:6333/",
        collectionName: "my docs",
        useDemoFallback: false,
        documentsJson: JSON.stringify([{ id: 1, text: "hello", vector: [0.1, 0.2], metadata: { source: "a" } }])
      },
      context
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("http://qdrant.local:6333/collections/my%20docs/points?wait=true");
    expect(init.method).toBe("PUT");
    expect(JSON.parse(String(init.body))).toEqual({
      points: [{ id: 1, vector: [0.1, 0.2], payload: { content: "hello", metadata: { source: "a" } } }]
    });
  });

  it("searches with POST /points/search when a query vector is given", async () => {
    const fetchMock = stubFetch({ result: [{ id: 1, score: 0.9, payload: { content: "hello" } }] });
    await new QdrantConnectorAdapter().fetchData(
      { operation: "get_ranked_documents", endpoint: "http://qdrant.local:6333", collectionName: "docs", useDemoFallback: false, queryVectorJson: "[0.1, 0.2]" },
      context
    );
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("http://qdrant.local:6333/collections/docs/points/search");
    expect(init.method).toBe("POST");
  });

  it("scrolls with POST /points/scroll without a query vector", async () => {
    const fetchMock = stubFetch({ result: { points: [{ id: 1, payload: { content: "hello" } }] } });
    await new QdrantConnectorAdapter().fetchData(
      { operation: "get_ranked_documents", endpoint: "http://qdrant.local:6333", collectionName: "docs", useDemoFallback: false, queryText: "hello" },
      context
    );
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("http://qdrant.local:6333/collections/docs/points/scroll");
    expect(init.method).toBe("POST");
  });
});
