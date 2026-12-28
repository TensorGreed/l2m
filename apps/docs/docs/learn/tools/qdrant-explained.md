---
title: "How Qdrant works: collections, points, payloads"
sidebarTitle: "How Qdrant works"
description: "How the Qdrant vector search engine stores and finds data: collections, points and payloads, writes, the Query API, filters, segments and the optimizer."
level: intermediate
about: vector-store
related: [vector-store, embedding, cosine-similarity, hybrid-search]
---

# How Qdrant works

Qdrant is a vector search engine you run as a server and call over REST or gRPC. It keeps **points** in named **collections**: each point has an id, one or more vectors and a JSON **payload**, and each collection fixes the vector size and the distance used to compare them. A search sends a query vector and gets back the nearest points, optionally filtered on payload values during the search. Underneath, each collection is split into segments; a background optimizer builds an HNSW index for a segment once it is large enough, so small collections are searched by full scan.

For the general idea, see [what a vector database is](/learn/tools/what-is-a-vector-database); for how one differs from a SQL database, see [vector database vs relational database](/learn/tools/vector-database-vs-relational-database). This page is about Qdrant itself, from its own documentation, read on 22 December 2026 for Qdrant v1.21.0 (released on 21 December 2026). The example runs against the `qdrant/qdrant:v1.21.0` image.

## The data model

| Concept | What it is | Fixed when |
|---|---|---|
| Collection | A named set of points with one vector configuration | Created: vector size and distance |
| Point | An id, a vector (or several named vectors) and a payload | Each upsert |
| Payload | JSON stored with the point, used for filters and returned with results | Each upsert or payload update |

The Collections page defines a collection as "a named set of points (vectors with a payload) among which you can search", and says: "The vector of each point within the same collection must have the same dimensionality and be compared by a single metric." The metric is `Dot`, `Cosine`, `Euclid` or `Manhattan`. For cosine, the docs add that "Cosine similarity is implemented as dot-product over normalized vectors. Vectors are automatically normalized during upload". A point can carry several **named vectors** instead of one, each with its own size and metric, and collections also take sparse vectors, whose distance "is always `Dot`".

A point id is either an integer or a UUID: the Points page says "Qdrant supports using both `64-bit unsigned integers` and `UUID` as identifiers for points." The payload is free-form; the Payload page says "Qdrant allows you to store any information that can be represented using JSON." It lists seven payload types that filters and indexes understand: integer, float, bool, keyword, geo, datetime and UUID.

In a [vector store](/glossary/vector-store) for RAG, a natural mapping is one point per chunk: the <Term id="embedding">embedding</Term> as its vector, and the chunk text, the source document and the tenant as its payload.

## Writes: the WAL, `wait` and idempotent upserts

A write goes to a write-ahead log first. The Storage page says Qdrant "performs all data changes in 2 stages": the change is written to the WAL, which "orders all operations and assigns them a sequential number", and "Once a change has been added to the WAL, it will not be lost even if a power loss occurs." Then the change is applied to the segments.

That split shows in the API. Without `?wait=true`, an upsert returns `"status": "acknowledged"`, and the Points page warns: "This response does not mean that the data is available for retrieval yet." With `?wait=true`, "the API will return the result only after the operation is finished", with `"status": "completed"`. Tests and anything that reads its own writes should wait.

Upserts are keyed by id. In the docs' words, "All APIs in Qdrant, including point loading, are idempotent", and "points with the same id will be overwritten when re-uploaded". Sending a batch twice, say after a timeout, leaves the same points. Since v1.17.0, an `update_mode` parameter can make an upsert insert-only or update-only instead.

## Search: the Query API

One endpoint, `POST /collections/{name}/points/query`, handles every kind of search. The Search page calls it "a single interface for all kinds of search and exploration requests - the `Query API`": nearest neighbours, search by a stored point's id, full-text and hybrid queries, recommendations, grouping and more. For plain vector search the request names a `query` vector, a `limit` and what to return (`with_payload`, `with_vector`).

Results come back with a `score`, whose meaning depends on the metric: for `Cosine` and `Dot`, higher is closer. Two parameters change what you get:

- **`score_threshold`** "will exclude all results with a score worse than the given", so a query can return fewer than `limit` points instead of always filling it.
- **`params`** tunes the search: `hnsw_ef` sets HNSW's `ef` (by default equal to `ef_construct`, which 1.21.0 derives from `indexing_effort`: 100 at the default `medium`), and `exact: true` turns approximate search off, in which case the docs say "the search may run for a long as it performs a full scan".

Hybrid queries, which fuse dense and sparse results, are covered in [hybrid search](/glossary/hybrid-search) and in [BM25 vs vector search](/learn/tools/bm25-vs-vector-search).

## Filters and payload indexes

A filter is a tree of clauses over payload fields. The Filtering page defines three: `must` "becomes `true` only if every condition listed inside `must` is satisfied" (AND), `should` "if at least one condition listed inside `should` is satisfied" (OR), and `must_not` "if none of the conditions listed inside `must_not` is satisfied". Conditions include exact match, match any, ranges, datetime ranges, geo areas and full-text match, and clauses nest.

Filters are not a pass over the top results. The Search page says that with a filter, "the search is performed only among those points that satisfy the filter condition". Three pieces make that work:

1. **Payload indexes.** You create one per field you filter on, typed (`keyword`, `integer`, `float`, `bool`, `geo`, `datetime`, `text`, `uuid`). The Indexing page is direct about timing: "**Payload indexes should be created before ingesting data.**"
2. **Filterable HNSW.** "Qdrant solves this problem by extending the HNSW graph with additional edges based on indexed payload values", so the graph stays connected when a filter removes many points. That is why the index must exist before the graph is built.
3. **Query planning.** The planner picks a strategy per segment from the filter's estimated cardinality: "prefer a full scan if the amount of points is below a threshold", read points through the payload index when few match, and use the filterable vector index when many do. The docs add that "The strategy selection process relies heavily on heuristics and can vary from release to release."

The extra edges are built per payload index, not for every combination, so "a combination of two or more strict filters might still lead to disconnected graph components". For that case Qdrant offers the ACORN search algorithm (since v1.16.0), which also looks at neighbours of neighbours, at a cost in speed.

## Segments and the optimizer

The Storage page starts: "All data within one collection is divided into segments." Each segment has its own vector and payload storage and indexes. Appendable segments take new points; non-appendable ones only allow reads and deletes. Deletes only mark points, and are cleaned up later.

The optimizer rebuilds segments in the background, and the segments being rebuilt stay readable. Its Indexing Optimizer section says it "builds a vector index for a segment once its vector data exceeds the indexing threshold", because "While a segment is small, a full scan is fast, and building an index would cost more than it saves." The threshold, `indexing_threshold`, is in kilobytes; the Storage page gives the default as 10000. The other optimizers vacuum deleted points, merge small segments and rebuild segments after a configuration change.

So a new or small collection has no HNSW graph at all. The Collections page says that in a very small collection "there might be no HNSW segment created and `indexed_vectors_count` might be equal to `0`". The example below shows exactly that.

Two further settings are about memory. Vectors always live in a memory-mapped file on disk, with a memory tier (`cached` by default, or `cold`) deciding whether they are pre-loaded into the page cache. Quantization, which the docs call "an optional feature", stores compressed copies of the vectors, which trades some accuracy for memory and speed; scalar quantization, for example, "compresses each vector component from a 32-bit float to an 8-bit integer, achieving 4x compression with minimal accuracy loss".

## Try it: a collection, a filter and the optimizer

Start a local Qdrant (port 6333 is REST, 6334 gRPC). The Security page says "By default, an open source Qdrant deployment accepts requests from anyone who can reach it", so publish the port on loopback only:

```bash
docker run -d --name qdrant -p 127.0.0.1:6333:6333 qdrant/qdrant:v1.21.0
```

`qdrant.mjs` uses Node's built-in `fetch`, no packages:

```js
// qdrant.mjs: a collection, a payload index, points, and three queries over Qdrant's REST API.
// Run: node qdrant.mjs (Node 24, no packages). QDRANT_URL defaults to a local container.
// The 4-number vectors are toy vectors written by hand, not model output.
// Positions: [account access, billing, shipping, returns].
const BASE = process.env.QDRANT_URL ?? 'http://127.0.0.1:6333';

async function api(method, path, body) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body && JSON.stringify(body)
  });
  const json = await res.json();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${JSON.stringify(json.status)}`);
  return json.result;
}

const show = (label, points) =>
  console.log(label, points.map((p) => `${p.id}:${p.payload.title}(${p.score.toFixed(4)})`).join(', '));

// 1. A collection fixes the vector size and the distance for every point in it.
await api('DELETE', '/collections/support');
await api('PUT', '/collections/support', { vectors: { size: 4, distance: 'Cosine' } });

// 2. Index the field you filter on before loading data.
await api('PUT', '/collections/support/index?wait=true', { field_name: 'tenant', field_schema: 'keyword' });

// 3. Points: an id, a vector and a JSON payload. wait=true returns once the write is applied.
const points = [
  { id: 1, vector: [0.9, 0.1, 0.0, 0.0], payload: { tenant: 'acme', title: 'Reset your password' } },
  { id: 2, vector: [0.1, 0.9, 0.1, 0.0], payload: { tenant: 'acme', title: 'Update a card' } },
  { id: 3, vector: [0.0, 0.1, 0.9, 0.3], payload: { tenant: 'globex', title: 'Track a parcel' } },
  { id: 4, vector: [0.8, 0.0, 0.0, 0.2], payload: { tenant: 'globex', title: 'Unlock an account' } }
];
console.log('upsert:', (await api('PUT', '/collections/support/points?wait=true', { points })).status);

// 4. Nearest points to a query vector ("I cannot log in"), payload included.
const query = [1.0, 0.2, 0.0, 0.0];
const all = await api('POST', '/collections/support/points/query', { query, limit: 3, with_payload: true });
show('nearest:', all.points);

// 5. The same query, restricted to one tenant by a payload filter.
const filter = { must: [{ key: 'tenant', match: { value: 'acme' } }] };
const acme = await api('POST', '/collections/support/points/query', { query, filter, limit: 3, with_payload: true });
show('acme only:', acme.points);

// 6. A minimum score drops weak matches instead of always filling the limit.
const strong = await api('POST', '/collections/support/points/query', {
  query, limit: 3, with_payload: true, score_threshold: 0.9
});
show('score >= 0.9:', strong.points);

// 7. Writing the same id again overwrites it: upserts are idempotent.
await api('PUT', '/collections/support/points?wait=true', { points: [points[0]] });
console.log('count after re-upsert:', (await api('POST', '/collections/support/points/count', { exact: true })).count);

// 8. Without wait=true the answer only says the write was received.
const queued = await api('PUT', '/collections/support/points', { points: [points[1]] });
console.log('without wait:', queued.status);

// 9. Small collections have no HNSW graph yet: below the indexing threshold, search is a full scan.
const info = await api('GET', '/collections/support');
console.log('points:', info.points_count, 'indexed vectors:', info.indexed_vectors_count,
  'threshold (kB):', info.config.optimizer_config.indexing_threshold);
console.log('payload schema:', JSON.stringify(info.payload_schema));
```

```bash
node qdrant.mjs
```

```text
upsert: completed
nearest: 1:Reset your password(0.9962), 4:Unlock an account(0.9513), 2:Update a card(0.3014)
acme only: 1:Reset your password(0.9962), 2:Update a card(0.3014)
score >= 0.9: 1:Reset your password(0.9962), 4:Unlock an account(0.9513)
count after re-upsert: 4
without wait: acknowledged
points: 4 indexed vectors: 0 threshold (kB): 10000
payload schema: {"tenant":{"data_type":"keyword","points":4}}
```

What the output shows:

- **Cosine scores.** "Reset your password" scores 0.9962 against the query: the cosine similarity of `[0.9, 0.1, 0, 0]` and `[1, 0.2, 0, 0]`, which you can check by hand.
- **The filter runs inside the search.** With `tenant = acme`, the second result is "Update a card" (0.3014), a weak match that the unfiltered top 3 also contained; "Unlock an account" belongs to the other tenant and is gone.
- **`score_threshold` returns fewer than `limit`.** Two points pass 0.9, so two come back.
- **Idempotent upserts.** Writing point 1 again leaves four points.
- **`wait` matters.** The last write was only `acknowledged`.
- **No HNSW graph yet.** Four points are far below the 10000 kB threshold, so `indexed_vectors_count` is 0 and every query above was a full scan, which is exact.

Remove the container with `docker rm -f qdrant` when you are done.

## In L2M

L2M's RAG Retrieve node can search an existing Qdrant collection: set **Vector Store** to **Qdrant Vector Store** (`vectorStoreId: qdrant-vector-store`) and name the collection. It reads the chunk text from the payload field `content` and metadata from `metadata` unless you name other fields. See [Vector stores](/nodes/vector-stores).

## Further reading

- [Collections](https://qdrant.tech/documentation/manage-data/collections/), [Points](https://qdrant.tech/documentation/manage-data/points/), [Payload](https://qdrant.tech/documentation/manage-data/payload/), [Storage](https://qdrant.tech/documentation/manage-data/storage/) and [Indexing](https://qdrant.tech/documentation/manage-data/indexing/) (Qdrant documentation)
- [Search](https://qdrant.tech/documentation/search/search/) and [Filtering](https://qdrant.tech/documentation/search/filtering/) (Qdrant documentation): the Query API, search parameters, filter clauses, query planning
- [Optimizer](https://qdrant.tech/documentation/ops-optimization/optimizer/) (Qdrant documentation): indexing, vacuum, merge and config mismatch optimizers
- [Security](https://qdrant.tech/documentation/security/) (Qdrant documentation): API keys, network binding and TLS for self-hosted deployments
- [Efficient and robust approximate nearest neighbor search using Hierarchical Navigable Small World graphs](https://arxiv.org/abs/1603.09320) (arXiv): the HNSW paper
- Related guides: [What is a vector database?](/learn/tools/what-is-a-vector-database), [Vector database vs relational database](/learn/tools/vector-database-vs-relational-database), [How pgvector works](/learn/tools/pgvector-explained), [Tracing vs logging for LLM apps](/learn/operations/tracing-vs-logging-for-llm-apps), [HNSW vs IVF](/learn/tools/hnsw-vs-ivf)
