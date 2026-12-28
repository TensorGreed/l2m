---
title: "How pgvector works: vectors in Postgres"
sidebarTitle: "How pgvector works"
description: "How the pgvector extension adds vector search to PostgreSQL: vector types, distance operators, exact search, HNSW and IVFFlat indexes and filters."
level: intermediate
about: vector-store
related: [vector-store, embedding, cosine-similarity, hybrid-search]
---

# How pgvector works

pgvector is a PostgreSQL extension that adds vector search to an ordinary database. It brings column types for vectors, operators that compute the distance between two vectors, and two approximate nearest neighbour index types, HNSW and IVFFlat. A similarity search is plain SQL: `ORDER BY embedding <=> $1 LIMIT 5`. Without an index PostgreSQL scans and sorts every row, which is exact; with an index the planner walks the index instead, which is faster and approximate.

For what a vector database is in general, see [what is a vector database?](/learn/tools/what-is-a-vector-database); [vector database vs relational database](/learn/tools/vector-database-vs-relational-database) compares the two kinds and already runs a first pgvector example. This page goes through how the extension itself works, from the pgvector README and the PostgreSQL documentation, for pgvector 1.0.0 (released on 8 December 2026) on PostgreSQL 19.0 (first released on 19 November 2026), using the `pgvector/pgvector:1.0.0-pg19` image.

## What the extension adds

The README sums it up as "Open-source vector similarity search for Postgres", with "exact and approximate nearest neighbor search" and "ACID compliance, point-in-time recovery, JOINs, and all of the other great features of Postgres". You enable it once per database with `CREATE EXTENSION vector;`, and from then on vectors are columns like any other: a table with an `embedding` column next to the chunk text and its metadata is a [vector store](/glossary/vector-store) inside your existing database.

| Type | Each element | Storage | Most dimensions in an HNSW index |
|---|---|---|---|
| `vector` | single-precision float | `4 * dimensions + 8` bytes | 2,000 |
| `halfvec` | half-precision float | `2 * dimensions + 8` bytes | 4,000 |
| `bit` | one bit | `dimensions / 8 + 8` bytes | 64,000 |
| `sparsevec` | single-precision float, non-zero elements only | `8 * non-zero elements + 16` bytes | 1,000 non-zero elements |

A `vector` column can hold "up to 16,000 dimensions", but only 2,000 can be indexed. The FAQ's answer for larger embeddings is half-precision indexing, binary quantization, indexing subvectors or dimensionality reduction. `vector(1536)` fixes the length; a bare `vector` column accepts any length, but then you can only index rows of one length at a time, through an expression index with a partial-index condition.

## Distance operators

| Operator | Distance | Index operator class (HNSW) |
|---|---|---|
| `<->` | L2 (Euclidean) | `vector_l2_ops` |
| `<#>` | negative inner product | `vector_ip_ops` |
| `<=>` | cosine distance | `vector_cosine_ops` |
| `<+>` | L1 (taxicab) | `vector_l1_ops` |
| `<~>` | Hamming (`bit` only) | `bit_hamming_ops` |
| `<%>` | Jaccard (`bit` only) | `bit_jaccard_ops` |

All of them return a distance: smaller is closer. That is why inner product comes back negated: the README says "`<#>` returns the negative inner product since Postgres only supports `ASC` order index scans on operators". For similarities, convert: `(embedding <#> q) * -1` is the inner product, and `1 - (embedding <=> q)` is the <Term id="cosine-similarity">cosine similarity</Term>. An index works for one distance only, so the README says to "Add an index for each distance function you want to use". For vectors normalised to length 1, the performance section suggests inner product, which then ranks the same as cosine.

## How a query uses an index

PostgreSQL's documentation on indexes and `ORDER BY` explains why the shape of the query matters: for `ORDER BY` with `LIMIT n`, "an explicit sort will have to process all the data to identify the first n rows, but if there is an index matching the `ORDER BY`, the first n rows can be retrieved directly, without scanning the remainder at all". pgvector's indexes are that kind of index, with one condition, from the README's troubleshooting section: "The query needs to have an `ORDER BY` and `LIMIT`, and the `ORDER BY` must be the result of a distance operator (not an expression) in ascending order." `ORDER BY 1 - (embedding <=> q) DESC` sorts the same rows but cannot use the index.

Without an index, there is nothing to choose: the README says "By default, pgvector performs exact nearest neighbor search, which provides perfect recall." With one, it warns: "Unlike typical indexes, you will see different results for queries after adding an approximate index." The planner also still prefers a sequential scan on small tables, which is why the example below turns `enable_seqscan` off to show the index plan.

## HNSW and IVFFlat

| | HNSW | IVFFlat |
|---|---|---|
| Structure | A multilayer graph | Vectors divided into lists, searched by nearest lists |
| Speed-recall trade-off | Better | Lower |
| Build | Slower, more memory | Faster, less memory |
| Empty table | Can be created: no training step | Create it after the table has data |
| Build settings | `m` (16), `ef_construction` (64) | `lists`: start with rows / 1000 up to 1M rows, `sqrt(rows)` above |
| Query setting | `hnsw.ef_search` (40) | `ivfflat.probes` (`sqrt(lists)` by default since 1.0) |

The defaults in brackets are the README's. Both query settings trade speed for recall, and both can be set for one query with `SET LOCAL` inside a transaction. HNSW builds go faster when the graph fits in `maintenance_work_mem`, and for production the README suggests creating indexes concurrently "to avoid blocking writes". Replication works as for other data: "pgvector uses the write-ahead log (WAL), which allows for replication and point-in-time recovery."

## Filters

A `WHERE` clause and an approximate index do not combine for free. The 0.8.7 README puts it plainly: "With approximate indexes, filtering is applied *after* the index is scanned." A strict filter can then leave fewer rows than `LIMIT`. Iterative index scans, added in 0.8.0, in the 0.8.7 README's words "automatically scan more of the index until enough results are found (or it reaches `hnsw.max_scan_tuples` or `ivfflat.max_probes`)". Version 1.0 "Enabled iterative index scans by default for HNSW"; before 1.0 you turned them on with `SET hnsw.iterative_scan = strict_order`. The 1.0 README's troubleshooting section names the limits that remain: "Results are limited by the max number of tuples to visit (`hnsw.max_scan_tuples`) and max amount of memory to use".

The README's Filtering section also suggests:

- **An ordinary index on the filter column.** "This can provide fast, exact nearest neighbor search in many cases", and "Exact indexes work well for conditions that match a low percentage of rows."
- **A partial HNSW index** when you filter on only a few distinct values: `... USING hnsw (embedding vector_l2_ops) WHERE (category_id = 123)`.
- **Partitioning** when you filter on many different values.
- **A materialised CTE** when you filter by distance, with the distance filter outside it.

For several tenants in one table, the Multitenancy section warns that "sharing an approximate index between tenants means vectors from one tenant can affect recall (and speed) for other tenants", and suggests list partitioning or separate tables.

For [hybrid search](/glossary/hybrid-search), the README says to "Use together with Postgres full-text search" and to combine the two result lists, for example with Reciprocal Rank Fusion; [BM25 vs vector search](/learn/tools/bm25-vs-vector-search) shows how that fusion works.

One upgrade trap: the iterative scans that 1.0 turns on "can cause a performance regression for queries with a distance filter" such as `WHERE embedding <-> q < 5`. The upgrade notes move the distance filter outside a materialised CTE, as in the last filtering option above, or turn iterative scans off for the database.

## Try it: types, operators, plans and a filter

```bash
docker run -d --name pgvector -p 127.0.0.1:5432:5432 -e POSTGRES_PASSWORD=change-me pgvector/pgvector:1.0.0-pg19
```

`pgvector.sql` uses the four toy vectors from the [Qdrant page](/learn/tools/qdrant-explained):

```sql
-- pgvector.sql: a vector column, three distance operators, exact search, an HNSW index and its plans.
-- The 4-number vectors are toy vectors written by hand, not model output.
-- Positions: [account access, billing, shipping, returns].
SET client_min_messages = warning;
CREATE EXTENSION IF NOT EXISTS vector;
SELECT extversion FROM pg_extension WHERE extname = 'vector';

DROP TABLE IF EXISTS support;
CREATE TABLE support (
  id        bigint PRIMARY KEY,
  tenant    text NOT NULL,
  title     text NOT NULL,
  embedding vector(4) NOT NULL
);
INSERT INTO support VALUES
  (1, 'acme',   'Reset your password', '[0.9,0.1,0,0]'),
  (2, 'acme',   'Update a card',       '[0.1,0.9,0.1,0]'),
  (3, 'globex', 'Track a parcel',      '[0,0.1,0.9,0.3]'),
  (4, 'globex', 'Unlock an account',   '[0.8,0,0,0.2]');

-- Three distances between the query ("I cannot log in") and row 1.
SELECT round((embedding <-> '[1,0.2,0,0]')::numeric, 4) AS l2,
       round((embedding <#> '[1,0.2,0,0]')::numeric, 4) AS neg_inner_product,
       round((embedding <=> '[1,0.2,0,0]')::numeric, 4) AS cosine_distance
FROM support WHERE id = 1;

-- Exact nearest neighbours by cosine distance; similarity = 1 - distance.
SELECT id, title, round((1 - (embedding <=> '[1,0.2,0,0]'))::numeric, 4) AS similarity
FROM support ORDER BY embedding <=> '[1,0.2,0,0]' LIMIT 3;

-- Without an index the plan reads every row and sorts.
EXPLAIN (COSTS OFF) SELECT id FROM support ORDER BY embedding <=> '[1,0.2,0,0]' LIMIT 3;

-- An HNSW index for cosine distance. On four rows the planner would rather scan,
-- so enable_seqscan = off shows the plan a large table would get.
CREATE INDEX support_embedding_idx ON support USING hnsw (embedding vector_cosine_ops);
SET enable_seqscan = off;
EXPLAIN (COSTS OFF) SELECT id FROM support ORDER BY embedding <=> '[1,0.2,0,0]' LIMIT 3;

-- Ordering by an expression instead of the operator cannot use the index.
EXPLAIN (COSTS OFF) SELECT id FROM support ORDER BY 1 - (embedding <=> '[1,0.2,0,0]') DESC LIMIT 3;

-- A WHERE clause is checked on the rows the index returns.
EXPLAIN (COSTS OFF) SELECT id FROM support WHERE tenant = 'acme' ORDER BY embedding <=> '[1,0.2,0,0]' LIMIT 3;
SHOW hnsw.iterative_scan;
SHOW hnsw.ef_search;
SELECT id, title FROM support WHERE tenant = 'acme' ORDER BY embedding <=> '[1,0.2,0,0]' LIMIT 3;
RESET enable_seqscan;

-- An upsert is ordinary SQL, in the same transaction as any other write.
BEGIN;
INSERT INTO support VALUES (2, 'acme', 'Update a card', '[0.1,0.9,0,0.1]')
  ON CONFLICT (id) DO UPDATE SET embedding = EXCLUDED.embedding;
UPDATE support SET title = 'Change your card' WHERE id = 2;
COMMIT;
SELECT id, title, embedding FROM support WHERE id = 2;
```

```bash
docker exec -i pgvector psql -U postgres -X -q -v ON_ERROR_STOP=1 < pgvector.sql
```

```text
 extversion 
------------
 1.0.0
(1 row)

   l2   | neg_inner_product | cosine_distance 
--------+-------------------+-----------------
 0.1414 |           -0.9200 |          0.0038
(1 row)

 id |        title        | similarity 
----+---------------------+------------
  1 | Reset your password |     0.9962
  4 | Unlock an account   |     0.9513
  2 | Update a card       |     0.3014
(3 rows)

                        QUERY PLAN                         
-----------------------------------------------------------
 Limit
   ->  Sort
         Sort Key: ((embedding <=> '[1,0.2,0,0]'::vector))
         ->  Seq Scan on support
(4 rows)

                       QUERY PLAN                        
---------------------------------------------------------
 Limit
   ->  Index Scan using support_embedding_idx on support
         Order By: (embedding <=> '[1,0.2,0,0]'::vector)
(3 rows)

                                        QUERY PLAN                                        
------------------------------------------------------------------------------------------
 Limit
   ->  Sort
         Sort Key: (('1'::double precision - (embedding <=> '[1,0.2,0,0]'::vector))) DESC
         ->  Seq Scan on support
               Disabled: true
(5 rows)

                       QUERY PLAN                        
---------------------------------------------------------
 Limit
   ->  Index Scan using support_embedding_idx on support
         Order By: (embedding <=> '[1,0.2,0,0]'::vector)
         Filter: (tenant = 'acme'::text)
(4 rows)

 hnsw.iterative_scan 
---------------------
 strict_order
(1 row)

 hnsw.ef_search 
----------------
 40
(1 row)

 id |        title        
----+---------------------
  1 | Reset your password
  2 | Update a card
(2 rows)

 id |      title       |    embedding    
----+------------------+-----------------
  2 | Change your card | [0.1,0.9,0,0.1]
(1 row)
```

What the output shows:

- **Three distances.** For row 1 and the query, L2 is 0.1414, the inner product 0.92 comes back as -0.92, and the cosine distance is 0.0038.
- **The same ranking as Qdrant.** Cosine similarities of 0.9962, 0.9513 and 0.3014 match the Qdrant example's scores for the same vectors.
- **Seq Scan and Sort without an index**, then **Index Scan with Order By** once the HNSW index exists.
- **An expression in `ORDER BY` loses the index.** The third plan sorts again. `Disabled: true` marks the sequential scan that `enable_seqscan = off` discourages; PostgreSQL's EXPLAIN docs say the output shows this "When the resulting plan contains a disabled node". The planner had no other way to produce that order.
- **The filter runs on what the index returns.** The tenant plan is an Index Scan with `Filter: (tenant = 'acme'::text)`. `hnsw.iterative_scan` is `strict_order` on 1.0 without any setting, and the query still returns both `acme` rows.
- **Ordinary SQL around the vectors.** The upsert and the title change commit together, in one transaction.

Remove the container with `docker rm -f pgvector` when you are done.

## In L2M

L2M's RAG Retrieve node can search a pgvector table: set **Vector Store** to **Postgres PGVector Store** (`vectorStoreId: pgvector-store`). The adapter expects a table (default name `vectors`) with `id`, `content`, `metadata` (`jsonb`) and `embedding` columns, creates it if missing when it writes, and searches with `ORDER BY embedding <=> $1 LIMIT $2`: cosine distance, in the shape an index can serve. It creates no index, so searches stay exact until you add one with `vector_cosine_ops`. L2M's built-in [knowledge base](/nodes/knowledge-bases) does not use pgvector, even on PostgreSQL.

## Further reading

- [pgvector README at v1.0.0](https://github.com/pgvector/pgvector/tree/v1.0.0) and [CHANGELOG](https://github.com/pgvector/pgvector/blob/v1.0.0/CHANGELOG.md) (GitHub): types, operators, HNSW and IVFFlat, filtering, upgrade notes for 1.0
- [pgvector README at v0.8.7, Filtering](https://github.com/pgvector/pgvector/tree/v0.8.7#filtering) (GitHub): the filtering and iterative-scan wording quoted above
- [Indexes and ORDER BY](https://www.postgresql.org/docs/current/indexes-ordering.html), [Partial indexes](https://www.postgresql.org/docs/current/indexes-partial.html), [Table partitioning](https://www.postgresql.org/docs/current/ddl-partitioning.html) and [Planner method configuration](https://www.postgresql.org/docs/current/runtime-config-query.html) (PostgreSQL documentation)
- [Efficient and robust approximate nearest neighbor search using Hierarchical Navigable Small World graphs](https://arxiv.org/abs/1603.09320) (arXiv): the HNSW paper
- Related guides: [What is a vector database?](/learn/tools/what-is-a-vector-database), [Vector database vs relational database](/learn/tools/vector-database-vs-relational-database), [How Qdrant works](/learn/tools/qdrant-explained), [Cosine similarity vs dot product](/learn/tools/cosine-similarity-vs-dot-product), [Tracing vs logging for LLM apps](/learn/operations/tracing-vs-logging-for-llm-apps), [HNSW vs IVF](/learn/tools/hnsw-vs-ivf)
