---
title: "Vector database vs relational database"
sidebarTitle: "Vector vs relational database"
description: "What a relational database and a vector database each index, where they overlap with pgvector, and how to choose, with SQLite and PostgreSQL examples."
level: beginner
about: vector-store
related: [vector-store, embedding, cosine-similarity, hybrid-search, rag]
---

# Vector database vs relational database

A relational database stores rows in tables and answers exact questions: this id, this tenant, dates in this range, joined to that table. Its indexes, such as B-trees, make those lookups fast. A vector database stores <Term id="embedding">embeddings</Term> and answers one approximate question: which stored vectors are nearest to this one. Its indexes, such as HNSW, make that search fast. The line between them has blurred: pgvector adds vector columns and nearest-neighbour indexes to PostgreSQL, and vector databases filter on metadata. So the choice is less about what is possible and more about where your data already lives, how many vectors you have and how you filter them.

New to vectors? [What is a vector database?](/learn/tools/what-is-a-vector-database) explains embeddings, similarity search and HNSW with a store you can run. This page compares that kind of store with the database you may already have.

## Side by side

| | Relational database | Vector database |
|---|---|---|
| Unit of data | A row in a table with typed columns | A vector with an id and metadata (Qdrant calls it a point with a payload) |
| Main question | Which rows match these conditions? | Which vectors are closest to this one? |
| Typical index | B-tree for equality, ranges and sort order | An approximate nearest-neighbour (ANN) index such as HNSW |
| Results | Exact: every matching row | Ranked by similarity; with an ANN index, approximately the nearest |
| Filtering | `WHERE` clauses, joins, constraints | Filters on metadata, applied with the vector search |
| Example | PostgreSQL, SQLite | Qdrant; PostgreSQL with pgvector sits in both columns |

## What each kind of index is for

**A B-tree answers ordered questions.** The PostgreSQL documentation says B-trees "can handle equality and range queries on data that can be sorted into some ordering", using the operators `<`, `<=`, `=`, `>=` and `>`, and can return data in sorted order. A tenant id, a date or a price fits. Similarity to a query vector does not: the order changes with every query, so no B-tree built in advance can hold it.

**An ANN index answers "nearest to this".** HNSW builds a layered graph of vectors and walks it towards the query, looking at a small part of the data instead of all of it. The pgvector README is plain about the cost: by default pgvector "performs exact nearest neighbor search, which provides perfect recall", and an approximate index "trades some recall for speed". It adds: "Unlike typical indexes, you will see different results for queries after adding an approximate index." A B-tree never changes which rows a query returns; an ANN index can.

That difference matters when you test. A query that returned ten results before an index may return different ones after it, and the pgvector FAQ has an entry on why a query can return fewer results after an HNSW index is added.

## Vectors in a plain relational table

A relational database can store vectors and rank by similarity with no extension at all. It just has no index for the ranking. This Python script uses SQLite from the standard library, stores each vector as JSON text, and registers a `cosine` function in Python:

```python
# relational_vectors.py: run with `python3 relational_vectors.py` (Python 3 standard library only).
# Vectors in a plain relational table: SQLite with a cosine function written in Python.
# The 4-number vectors are toy vectors written by hand, not model output.
# Positions: [account access, billing, shipping, returns].
import json, math, sqlite3

db = sqlite3.connect(":memory:")
db.executescript("""
CREATE TABLE docs (id TEXT PRIMARY KEY, title TEXT, tenant TEXT, updated TEXT);
CREATE TABLE chunks (id TEXT PRIMARY KEY, doc_id TEXT REFERENCES docs(id), text TEXT, embedding TEXT);
CREATE INDEX chunks_doc ON chunks (doc_id);
CREATE INDEX docs_tenant ON docs (tenant, updated);
""")
db.executemany("INSERT INTO docs VALUES (?, ?, ?, ?)", [
    ("d1", "Sign-in help", "acme", "2026-11-02"),
    ("d2", "Billing FAQ", "acme", "2026-06-15"),
    ("d3", "Sign-in help", "globex", "2026-12-01"),
])
db.executemany("INSERT INTO chunks VALUES (?, ?, ?, ?)", [
    ("c1", "d1", "Use the recovery link on the sign-in page.", json.dumps([0.9, 0.1, 0.0, 0.0])),
    ("c2", "d2", "Card payments can take three days to clear.", json.dumps([0.1, 0.9, 0.1, 0.0])),
    ("c3", "d3", "Reset your password from the login screen.", json.dumps([0.95, 0.0, 0.0, 0.05])),
])

def cosine(a_json, b_json):
    a, b = json.loads(a_json), json.loads(b_json)
    dot = sum(x * y for x, y in zip(a, b))
    return dot / (math.sqrt(sum(x * x for x in a)) * math.sqrt(sum(y * y for y in b)))

db.create_function("cosine", 2, cosine, deterministic=True)

query = json.dumps([0.8, 0.2, 0.0, 0.1])  # pretend: the embedding of "I can't log in"
sql = """
SELECT c.id, d.title, d.updated, round(cosine(c.embedding, ?), 3) AS score
FROM chunks c JOIN docs d ON d.id = c.doc_id
WHERE d.tenant = ? AND d.updated >= ?
ORDER BY score DESC LIMIT 2
"""
for tenant in ("acme", "globex"):
    print(tenant, db.execute(sql, (query, tenant, "2026-01-01")).fetchall())

print("plan:", [row[-1] for row in db.execute("EXPLAIN QUERY PLAN " + sql, (query, "acme", "2026-01-01"))])
```

Output (Python 3.12.3, SQLite 3.45.1):

```text
acme [('c1', 'Sign-in help', '2026-11-02', 0.984), ('c2', 'Billing FAQ', '2026-06-15', 0.344)]
globex [('c3', 'Sign-in help', '2026-12-01', 0.968)]
plan: ['SEARCH d USING INDEX docs_tenant (tenant=? AND updated>?)', 'SEARCH c USING INDEX chunks_doc (doc_id=?)', 'USE TEMP B-TREE FOR ORDER BY']
```

The vectors are written by hand, as in the vector database guide, so the scores only show the mechanics. What the output shows:

- **The relational parts are exact and indexed.** The tenant and date filter uses the `docs_tenant` B-tree, the join uses `chunks_doc`, and globex's chunk can never appear in acme's results.
- **The similarity part is a full sort.** `USE TEMP B-TREE FOR ORDER BY` means SQLite scored every row that passed the filter, then sorted the scores. That is exact search, and it gets slower as the number of matching rows grows, because every query scores every one of them. Measure it at your own sizes.

## The same thing with pgvector

pgvector closes the gap inside PostgreSQL: a `vector` column type, distance operators and ANN indexes. The same data, with an HNSW index on cosine distance (`<=>`):

```sql
-- pgvector.sql: the same three chunks in PostgreSQL with the pgvector extension.
CREATE EXTENSION IF NOT EXISTS vector;
CREATE TABLE docs (id text PRIMARY KEY, title text, tenant text, updated date);
CREATE TABLE chunks (id text PRIMARY KEY, doc_id text REFERENCES docs(id), body text, embedding vector(4));
INSERT INTO docs VALUES
  ('d1', 'Sign-in help', 'acme', '2026-11-02'),
  ('d2', 'Billing FAQ', 'acme', '2026-06-15'),
  ('d3', 'Sign-in help', 'globex', '2026-12-01');
INSERT INTO chunks VALUES
  ('c1', 'd1', 'Use the recovery link on the sign-in page.', '[0.9,0.1,0,0]'),
  ('c2', 'd2', 'Card payments can take three days to clear.', '[0.1,0.9,0.1,0]'),
  ('c3', 'd3', 'Reset your password from the login screen.', '[0.95,0,0,0.05]');
CREATE INDEX ON chunks USING hnsw (embedding vector_cosine_ops);

-- <=> is cosine distance, so 1 - distance is cosine similarity.
SELECT c.id, d.title, round((1 - (c.embedding <=> '[0.8,0.2,0,0.1]'))::numeric, 3) AS score
FROM chunks c JOIN docs d ON d.id = c.doc_id
WHERE d.tenant = 'acme'
ORDER BY c.embedding <=> '[0.8,0.2,0,0.1]' LIMIT 2;

SET enable_seqscan = off; -- three rows: force the planner to show the index it would use at scale
EXPLAIN (COSTS OFF) SELECT id FROM chunks ORDER BY embedding <=> '[0.8,0.2,0,0.1]' LIMIT 2;
EXPLAIN (COSTS OFF) SELECT c.id FROM chunks c JOIN docs d ON d.id = c.doc_id
WHERE d.tenant = 'acme' ORDER BY c.embedding <=> '[0.8,0.2,0,0.1]' LIMIT 2;
```

Run with `psql -f pgvector.sql` on PostgreSQL 17.12 with pgvector 0.8.2 (the current release is 1.0.0):

```text
CREATE EXTENSION
CREATE TABLE
CREATE TABLE
INSERT 0 3
INSERT 0 3
CREATE INDEX
 id |    title     | score 
----+--------------+-------
 c1 | Sign-in help | 0.984
 c2 | Billing FAQ  | 0.344
(2 rows)

SET
                         QUERY PLAN                          
-------------------------------------------------------------
 Limit
   ->  Index Scan using chunks_embedding_idx on chunks
         Order By: (embedding <=> '[0.8,0.2,0,0.1]'::vector)
(3 rows)

                            QUERY PLAN                             
-------------------------------------------------------------------
 Limit
   ->  Nested Loop
         ->  Index Scan using chunks_embedding_idx on chunks c
               Order By: (embedding <=> '[0.8,0.2,0,0.1]'::vector)
         ->  Memoize
               Cache Key: c.doc_id
               Cache Mode: logical
               ->  Index Scan using docs_pkey on docs d
                     Index Cond: (id = c.doc_id)
                     Filter: (tenant = 'acme'::text)
(10 rows)
```

The scores match the SQLite version, and the first plan orders by the HNSW index instead of sorting. The second plan, for the tenant query, walks the HNSW index first and checks `tenant = 'acme'` afterwards, as a `Filter` on each row it joins. That order matters in the next section. The run used pgvector 0.8.2, where iterative index scans are off; the README's advice for versions before 1.0 is to enable them with `SET hnsw.iterative_scan = strict_order;`. The README sums up the appeal: "Store your vectors with the rest of your data", with "ACID compliance, point-in-time recovery, JOINs, and all of the other great features of Postgres".

### Filters and ANN indexes

Mixing a filter with an ANN index is the hard part. When the index finds candidates first and the filter runs after, as in the pgvector plan above, the filter can remove candidates the index found and leave fewer rows than you asked for. A vector database can instead apply the filter during the graph search: Qdrant's docs say it chose HNSW because it is "well-compatible with the modification that allows Qdrant to use filters during a search". That has limits of its own, which Qdrant documents: "a combination of two or more strict filters might still lead to disconnected graph components", for which it offers the ACORN search algorithm. [What is a vector database?](/learn/tools/what-is-a-vector-database#metadata-filtering) shows why filter-then-search and search-then-filter give different answers.

The two kinds of system document different tools for it:

- **pgvector** suggests starting with an ordinary index on the filter column, which "can provide fast, exact nearest neighbor search in many cases", and says "Exact indexes work well for conditions that match a low percentage of rows. Otherwise, approximate indexes can work better." For a few distinct filter values it suggests partial indexes; for many, partitioning. For an HNSW query that returns fewer results than expected, its FAQ points to iterative index scans, which the README says pgvector 1.0 enables by default for HNSW.
- **Qdrant** pairs its vector index with payload indexes: "a vector index speeds up vector search, and payload indexes speed up filtering". It recommends creating payload indexes before loading data, because its "filterable HNSW index only benefits from additional filter-aware edges when it is generated after the payload indexes have been created".

For several tenants in one table, pgvector warns that "sharing an approximate index between tenants means vectors from one tenant can affect recall (and speed) for other tenants", and suggests list partitioning or separate tables.

## Which to use when

**Start with the relational database you already run when:**

- The vectors belong to rows you already store, and you want joins, constraints and one backup.
- Filters are strict and selective, such as one tenant or one user's documents. An exact search over the filtered rows has full recall.
- The collection is small enough that exact search is fast. Measure it; the SQLite script above is enough to time your own sizes.

**Consider pgvector when** you are on PostgreSQL and need an ANN index, but still want SQL, joins and transactions around the vectors.

**Consider a dedicated vector database when:**

- Vector search is the main workload, and you want its indexing, filtering and fusion features without running them through SQL. Qdrant's docs, for example, describe hybrid queries that fuse dense vectors with BM25 full-text search.
- You want to scale and tune the search service apart from your transactional database.

Either way, the store only decides which chunks the model reads. Exact strings such as error codes are often better served by keyword search next to the vector search: see [BM25 vs vector search](/learn/tools/bm25-vs-vector-search) and <Term id="hybrid-search">hybrid search</Term>.

## In L2M

A [knowledge base](/nodes/knowledge-bases) keeps its chunks in L2M's own database, SQLite or PostgreSQL, and its vector search is exact: it scores every chunk with cosine similarity. The RAG Retrieve node can use an external store instead, including pgvector, where the adapter orders by `<=>`, and Qdrant ([RAG node reference](/nodes/reference/rag)).

## Further reading

- [pgvector README](https://github.com/pgvector/pgvector) (GitHub): the `vector` type, distance operators, HNSW and IVFFlat, filtering and multitenancy
- [Index Types](https://www.postgresql.org/docs/current/indexes-types.html) (PostgreSQL documentation): what B-tree, hash, GiST, GIN and BRIN indexes serve
- [Indexing](https://qdrant.tech/documentation/concepts/indexing/) and [Filtering](https://qdrant.tech/documentation/concepts/filtering/) (Qdrant docs): vector and payload indexes
- [SQLite query planning](https://www.sqlite.org/eqp.html) (SQLite documentation): reading `EXPLAIN QUERY PLAN`
- Related guides: [What is a vector database?](/learn/tools/what-is-a-vector-database), [BM25 vs vector search](/learn/tools/bm25-vs-vector-search), [Cosine similarity vs dot product](/learn/tools/cosine-similarity-vs-dot-product), [Tracing vs logging for LLM apps](/learn/operations/tracing-vs-logging-for-llm-apps), [RAG vs long context](/learn/agents/rag-vs-long-context)
