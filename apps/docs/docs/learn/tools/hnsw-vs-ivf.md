---
title: "HNSW vs IVF: graph and cluster vector indexes"
sidebarTitle: "HNSW vs IVF"
description: "HNSW walks a layered graph; IVF scans the clusters nearest the query. Build cost, memory, training, updates and recall knobs, with runnable code."
level: intermediate
about: hnsw
related: [hnsw, ivf-index, vector-store, embedding]
---

# HNSW vs IVF indexes

<Term id="hnsw">HNSW</Term> and <Term id="ivf-index">IVF</Term> are two families of approximate nearest neighbour index: pgvector offers exactly these two (HNSW and IVFFlat), and Faiss builds both. HNSW links every vector into a layered graph and searches it greedily, from a sparse top layer down to the full bottom layer. IVF clusters the vectors with k-means first and, at query time, scans only the clusters whose centres are nearest the query. HNSW needs no training step; IVF needs data to train on before the index is useful. Each has one main query-time setting that trades speed for recall: `ef` (pgvector's `hnsw.ef_search`) for HNSW and `nprobe` (pgvector's `ivfflat.probes`) for IVF.

[What is a vector database?](/learn/tools/what-is-a-vector-database) explains exact search and why approximate indexes exist. This page compares the two and measures both against brute force.

## Recall: the number both indexes trade

**Recall@k** is the share of the true top k that an index returns: 0.9 at k = 10 means 9 of the 10 results are, on average, among the true 10 nearest. pgvector's README says an approximate index "trades some recall for speed" and advises: "Monitor recall by comparing results from approximate search with exact search."

## How HNSW works

Malkov and Yashunin's paper (arXiv 1603.09320, first submitted in 2016, revised in 2018) describes HNSW as "a multi-layer structure consisting from hierarchical set of proximity graphs (layers) for nested subsets of the stored elements". Every vector is in the bottom layer. Each vector also gets a random top layer: "The maximum layer in which an element is present is selected randomly with an exponentially decaying probability distribution", so higher layers hold fewer vectors with longer links. A search starts at the entry point in the top layer, moves greedily towards the query, drops a layer and repeats; in the bottom layer it keeps the `ef` closest vectors found.

The paper's insert algorithm names the build parameters: `M`, the number of connections each new element makes; `Mmax`, the most an element may keep per layer (`Mmax0` on the bottom layer); `efConstruction`, the "size of the dynamic candidate list" while inserting; and the level multiplier `mL`. For `mL` it suggests 1/ln(M), and "2∙ M is a good choice for Mmax0". On the other two:

- `M`: "The only meaningful construction parameter left for the user is M. A reasonable range of M is from 5 to 48." It also "defines the memory consumption of the algorithm (which is proportional to M)".
- `efConstruction`: "it has to be large enough to produce K-ANNS recall close to unity during the construction process (0.95 is enough for the most usecases)".

At query time, a larger `ef` visits more of the graph: higher recall, slower queries.

Memory is the price of the links. For typical M values between 6 and 48, the paper puts the index's memory, excluding the data, at "about 60-450 bytes per object". Deletes are the other weak point: the paper's conclusion lists "support for element updates and removal" as future work, and the Faiss wiki says its HNSW index "does not support removing vectors from the index. This would destroy the graph structure." Each library handles deletes its own way.

## How IVF works

IVF stands for inverted file. Faiss calls these "cell-probe methods" and lists the steps:

- "The feature space is partitioned into `nlist` cells."
- The vectors are assigned to cells and "stored in an inverted file structure formed of `nlist` inverted lists".
- "At query time, a set of `nprobe` inverted lists is selected", the ones whose centroids are nearest the query.
- "The query is compared to each of the database vector assigned to these lists."

The cells come from k-means, so an IVF index has to be trained, in Faiss's words on "any collection of vectors that has the same distribution as the database vectors". pgvector's first key to good recall is "Create the index *after* the table has some data"; its troubleshooting section names the failure otherwise: "The index was likely created with too little data for the number of lists."

The share of the data compared with the query is, "as a first approximation", `nprobe/nlist`. A miss "appears when the cell of the nearest neighbor of a given query is not selected". Raising `nprobe` makes that rarer, and "Setting nprobe = nlist gives the same result as the brute-force search (but slower)."

How many lists? The sources differ:

- **pgvector**: "a good place to start is `rows / 1000` for up to 1M rows and `sqrt(rows)` for over 1M rows", and for probes "a good place to start is `sqrt(lists)`". Since 1.0 the default `ivfflat.probes` is `sqrt(lists)`.
- **Faiss**: a rule of thumb of "`nlist = C * sqrt (n)`" (with C around 10 "to give an idea"), and, in the index guide, `4*sqrt(N)` to `16*sqrt(N)` lists below 1M vectors, trained on between `30*K` and `256*K` vectors (K being the number of lists).

IVF stores each vector once, plus an id: `4*d + 8` bytes per vector for Faiss's `IndexIVFFlat`. To store less, compress the vectors in the lists. Product quantization (Jégou, Douze and Schmid, IEEE TPAMI 2011) "decomposes the space into a Cartesian product of low dimensional subspaces and quantizes each subspace separately", and the paper uses it "in particular in combination with an inverted file system". In Faiss that is `IndexIVFPQ` (factory string `IVF1024,PQ16`: 1,024 lists, 16-byte codes), and distances become estimates.

## Side by side

| | HNSW | IVF (flat lists) |
|---|---|---|
| Structure | Layered proximity graph | k-means cells, one list of vectors per cell |
| Training step | None: "an index can be created without any data in the table" (pgvector) | Yes: k-means on representative data |
| Build | Slower: every insert searches the graph | Faster: train, then assign each vector to its nearest centroid |
| Memory on top of the vectors | Links: "about 60-450 bytes per object" in the paper | Centroids plus an id per vector (8 bytes in Faiss) |
| Build settings | `M`, `efConstruction` | `nlist` (pgvector: `lists`) |
| Query setting | `ef` (pgvector: `hnsw.ef_search`) | `nprobe` (pgvector: `ivfflat.probes`) |
| New data | Inserted into the graph | Assigned to cells trained on the old data |
| Speed-recall trade-off (pgvector README) | "better query performance than IVFFlat" | "lower query performance (in terms of speed-recall tradeoff)" |

Names differ by library: `M` is `m` in pgvector and Qdrant; `efConstruction` is `ef_construction` in pgvector and `ef_construct` in Qdrant; `ef` is `efSearch` in Faiss, `hnsw.ef_search` in pgvector and `hnsw_ef` in Qdrant. [How pgvector works](/learn/tools/pgvector-explained#hnsw-and-ivfflat) lists pgvector's defaults.

## Try it: both indexes in plain JavaScript

`ann-toy.mjs` builds a small HNSW and a small IVF index over 5,000 seeded random vectors with 16 dimensions and measures recall@10 for 100 queries against brute force. It counts distance computations instead of timing, so the numbers are machine-independent. HNSW follows the paper's algorithms with the simple neighbour selection (the M closest) and `Mmax0` = 2M; IVF uses 10 rounds of k-means and `nlist` = √5000 ≈ 71. Both are toys.

```js
// ann-toy.mjs: toy HNSW and IVF indexes on seeded random vectors, measured against brute force.
// Node 24, no dependencies. Cost is counted in distance computations, which do not depend on the machine.
const DIM = 16, N = 5000, QUERIES = 100, K = 10;

function mulberry32(seed) { // small seeded PRNG, so every run gives the same vectors
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = mulberry32(42);
const randomVector = () => Float64Array.from({ length: DIM }, () => rand() * 2 - 1);
const data = Array.from({ length: N }, randomVector);
const queries = Array.from({ length: QUERIES }, randomVector);

let distanceCalls = 0;
function distance(a, b) { // squared Euclidean distance
  distanceCalls++;
  let sum = 0;
  for (let i = 0; i < DIM; i++) { const d = a[i] - b[i]; sum += d * d; }
  return sum;
}
const byDistance = (a, b) => a.d - b.d;
function insertSorted(list, item) {
  let i = list.length;
  while (i > 0 && list[i - 1].d > item.d) i--;
  list.splice(i, 0, item);
}

function bruteForce(q, k) {
  return data.map((v, id) => ({ id, d: distance(q, v) })).sort(byDistance).slice(0, k).map((x) => x.id);
}

class HNSW {
  constructor({ M = 16, efConstruction = 64 }) {
    this.M = M; this.M0 = 2 * M; this.efConstruction = efConstruction;
    this.mL = 1 / Math.log(M); // the paper's suggested level multiplier
    this.vectors = []; this.links = []; // links[id][layer] = neighbour ids
    this.entry = -1; this.topLayer = -1;
  }
  searchLayer(q, entryIds, ef, layer) { // the paper's SEARCH-LAYER: greedy best-first search, keeping ef results
    const visited = new Set(entryIds);
    const candidates = entryIds.map((id) => ({ id, d: distance(q, this.vectors[id]) })).sort(byDistance);
    const found = [...candidates];
    while (candidates.length > 0) {
      const c = candidates.shift();
      if (c.d > found[found.length - 1].d) break; // every result is closer than the nearest candidate left
      for (const id of this.links[c.id][layer]) {
        if (visited.has(id)) continue;
        visited.add(id);
        const d = distance(q, this.vectors[id]);
        if (found.length < ef || d < found[found.length - 1].d) {
          insertSorted(candidates, { id, d });
          insertSorted(found, { id, d });
          if (found.length > ef) found.pop();
        }
      }
    }
    return found;
  }
  add(vector) {
    const id = this.vectors.length;
    this.vectors.push(vector);
    const level = Math.floor(-Math.log(1 - rand()) * this.mL); // exponentially decaying chance of higher layers
    this.links.push(Array.from({ length: level + 1 }, () => []));
    if (this.entry < 0) { this.entry = id; this.topLayer = level; return; }
    let entry = [this.entry];
    for (let layer = this.topLayer; layer > level; layer--) entry = [this.searchLayer(vector, entry, 1, layer)[0].id];
    for (let layer = Math.min(level, this.topLayer); layer >= 0; layer--) {
      const found = this.searchLayer(vector, entry, this.efConstruction, layer);
      const neighbours = found.slice(0, this.M).map((x) => x.id); // simple selection: the M closest
      this.links[id][layer] = neighbours;
      const max = layer === 0 ? this.M0 : this.M;
      for (const n of neighbours) { // link back, and keep only the closest `max` links of each neighbour
        const list = this.links[n][layer];
        list.push(id);
        if (list.length > max) {
          const kept = list.map((x) => ({ id: x, d: distance(this.vectors[n], this.vectors[x]) })).sort(byDistance).slice(0, max);
          this.links[n][layer] = kept.map((x) => x.id);
        }
      }
      entry = found.map((x) => x.id);
    }
    if (level > this.topLayer) { this.topLayer = level; this.entry = id; }
  }
  search(q, k, ef) {
    let entry = [this.entry];
    for (let layer = this.topLayer; layer > 0; layer--) entry = [this.searchLayer(q, entry, 1, layer)[0].id];
    return this.searchLayer(q, entry, Math.max(ef, k), 0).slice(0, k).map((x) => x.id);
  }
  linkCount() { return this.links.reduce((sum, layers) => sum + layers.reduce((s, l) => s + l.length, 0), 0); }
}

class IVF {
  constructor({ nlist }) { this.nlist = nlist; this.centroids = []; this.lists = []; this.vectors = []; }
  train(sample, iterations = 10) { // k-means: the training step HNSW does not have
    this.centroids = Array.from({ length: this.nlist }, () => Float64Array.from(sample[Math.floor(rand() * sample.length)]));
    for (let it = 0; it < iterations; it++) {
      const sums = this.centroids.map(() => new Float64Array(DIM)), counts = new Array(this.nlist).fill(0);
      for (const v of sample) {
        const c = this.nearestCentroids(v, 1)[0];
        counts[c]++;
        for (let i = 0; i < DIM; i++) sums[c][i] += v[i];
      }
      sums.forEach((s, c) => { if (counts[c] > 0) this.centroids[c] = s.map((x) => x / counts[c]); });
    }
    this.lists = this.centroids.map(() => []);
  }
  nearestCentroids(q, n) {
    return this.centroids.map((c, i) => ({ id: i, d: distance(q, c) })).sort(byDistance).slice(0, n).map((x) => x.id);
  }
  add(vector) {
    const id = this.vectors.length;
    this.vectors.push(vector);
    this.lists[this.nearestCentroids(vector, 1)[0]].push(id);
  }
  search(q, k, nprobe) { // scan only the nprobe lists whose centroids are nearest the query
    const hits = [];
    for (const list of this.nearestCentroids(q, nprobe)) {
      for (const id of this.lists[list]) hits.push({ id, d: distance(q, this.vectors[id]) });
    }
    return hits.sort(byDistance).slice(0, k).map((x) => x.id);
  }
}

const exact = queries.map((q) => bruteForce(q, K));
function measure(searchFn) {
  distanceCalls = 0;
  let hits = 0;
  queries.forEach((q, i) => {
    const truth = new Set(exact[i]);
    hits += searchFn(q).filter((id) => truth.has(id)).length;
  });
  return { recall: (hits / (QUERIES * K)).toFixed(3), perQuery: Math.round(distanceCalls / QUERIES) };
}

console.log(`${N} random vectors, ${DIM} dimensions, ${QUERIES} queries, recall@${K} against brute force`);
console.log(`brute force: recall 1.000, ${N} distance computations per query`);

distanceCalls = 0;
const hnsw = new HNSW({ M: 16, efConstruction: 64 });
data.forEach((v) => hnsw.add(v));
console.log(`\nHNSW M=16 efConstruction=64: build ${distanceCalls} distance computations, ${hnsw.topLayer + 1} layers, ${hnsw.linkCount()} links`);
for (const ef of [10, 20, 40, 80, 160]) {
  const r = measure((q) => hnsw.search(q, K, ef));
  console.log(`  ef=${String(ef).padEnd(4)} recall ${r.recall}, ${r.perQuery} distance computations per query`);
}

distanceCalls = 0;
const nlist = Math.round(Math.sqrt(N));
const ivf = new IVF({ nlist });
ivf.train(data);
data.forEach((v) => ivf.add(v));
const sizes = ivf.lists.map((l) => l.length);
console.log(`\nIVF nlist=${nlist}: build ${distanceCalls} distance computations (k-means, 10 rounds), lists of ${Math.min(...sizes)} to ${Math.max(...sizes)} vectors`);
for (const nprobe of [1, 2, 4, 8, 16, nlist]) {
  const r = measure((q) => ivf.search(q, K, nprobe));
  console.log(`  nprobe=${String(nprobe).padEnd(3)} recall ${r.recall}, ${r.perQuery} distance computations per query`);
}
```

Run it with `node ann-toy.mjs`:

```text
5000 random vectors, 16 dimensions, 100 queries, recall@10 against brute force
brute force: recall 1.000, 5000 distance computations per query

HNSW M=16 efConstruction=64: build 4872886 distance computations, 6 layers, 129965 links
  ef=10   recall 0.902, 287 distance computations per query
  ef=20   recall 0.963, 424 distance computations per query
  ef=40   recall 0.997, 674 distance computations per query
  ef=80   recall 0.999, 1067 distance computations per query
  ef=160  recall 1.000, 1647 distance computations per query

IVF nlist=71: build 3905000 distance computations (k-means, 10 rounds), lists of 39 to 98 vectors
  nprobe=1   recall 0.277, 142 distance computations per query
  nprobe=2   recall 0.428, 214 distance computations per query
  nprobe=4   recall 0.609, 355 distance computations per query
  nprobe=8   recall 0.761, 639 distance computations per query
  nprobe=16  recall 0.926, 1204 distance computations per query
  nprobe=71  recall 1.000, 5071 distance computations per query
```

What the run shows, for this data:

- **Both knobs work as the sources say.** Recall and work per query rise with `ef` and `nprobe`. At `nprobe` = `nlist` IVF matches brute force, plus 71 distance computations to rank the centroids.
- **At equal work, the graph wins here.** For roughly 640 to 675 distance computations per query, HNSW at `ef` 40 reaches 0.997 and IVF at `nprobe` 8 reaches 0.761. That fits the pgvector README, but it is one synthetic dataset: uniform random vectors have no natural clusters for k-means to find, and your embeddings may behave differently. Measure on your own.
- **HNSW pays in links.** 129,965 links at 4 bytes is about 520 kB, more than the 320 kB of the vectors themselves (16 single-precision numbers each). IVF adds 71 centroids and a list entry per vector.
- **The build cost is of the same order here**, 4.9 million vs 3.9 million distance computations. IVF's is mostly k-means (10 rounds × 5,000 vectors × 71 centroids), which training on a sample cuts.

## The same test in pgvector

The same kind of test in SQL, on a local `pgvector/pgvector:1.0.0-pg19` container (pgvector 1.0.0, PostgreSQL 19.0): 5,000 seeded random vectors, 100 queries, the exact top 10 as ground truth, then each index, with `lists = 71` (√5000, as in the toy; pgvector's own starting point for 5,000 rows would be 5). Skip the `docker run` if the container from how pgvector works is still running.

```sql
-- hnsw-vs-ivf.sql: seeded random vectors in pgvector, recall@10 of HNSW and IVFFlat against exact search.
SET client_min_messages = warning;
CREATE EXTENSION IF NOT EXISTS vector;
DROP TABLE IF EXISTS items, queries, truth;
SELECT setseed(0.42) \gset
CREATE TABLE items AS SELECT i AS id,
  (SELECT array_agg(random() * 2 - 1) FROM generate_series(1, 16) WHERE i > 0)::vector(16) AS embedding
  FROM generate_series(1, 5000) AS i;
CREATE TABLE queries AS SELECT i AS id,
  (SELECT array_agg(random() * 2 - 1) FROM generate_series(1, 16) WHERE i > 0)::vector(16) AS embedding
  FROM generate_series(1, 100) AS i;

-- No index yet, so this is exact search: the ground truth.
CREATE TABLE truth AS SELECT q.id AS qid, n.id
  FROM queries q CROSS JOIN LATERAL (SELECT id FROM items ORDER BY embedding <-> q.embedding LIMIT 10) n;

-- Set one query option, then return the share of the true top 10 found, over all 100 queries.
CREATE OR REPLACE FUNCTION recall_at_10(setting text, value int) RETURNS numeric LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config(setting, value::text, true);
  RETURN (SELECT round(count(*)::numeric / (SELECT count(*) FROM truth), 3)
    FROM queries q CROSS JOIN LATERAL (SELECT id FROM items ORDER BY embedding <-> q.embedding LIMIT 10) n
    JOIN truth t ON t.qid = q.id AND t.id = n.id);
END $$;
SET enable_seqscan = off; -- 5,000 rows is small: make the planner use the index

CREATE INDEX items_hnsw ON items USING hnsw (embedding vector_l2_ops) WITH (m = 16, ef_construction = 64);
SELECT ef_search, recall_at_10('hnsw.ef_search', ef_search) FROM unnest(ARRAY[10, 20, 40, 80]) AS ef_search;
DROP INDEX items_hnsw;

CREATE INDEX items_ivf ON items USING ivfflat (embedding vector_l2_ops) WITH (lists = 71);
SELECT probes, recall_at_10('ivfflat.probes', probes) FROM unnest(ARRAY[1, 2, 4, 8, 16, 71]) AS probes;
```

```bash
docker run -d --name pgvector -p 127.0.0.1:5432:5432 -e POSTGRES_PASSWORD=change-me pgvector/pgvector:1.0.0-pg19
until docker exec pgvector pg_isready -U postgres -h 127.0.0.1 -q; do sleep 1; done
docker exec -i pgvector psql -U postgres -X -q < hnsw-vs-ivf.sql
```

One run:

```text
 ef_search | recall_at_10 
-----------+--------------
        10 |        0.941
        20 |        0.988
        40 |        0.997
        80 |        1.000
(4 rows)

 probes | recall_at_10 
--------+--------------
      1 |        0.303
      2 |        0.427
      4 |        0.595
      8 |        0.800
     16 |        0.920
     71 |        1.000
(6 rows)
```

The data is identical on every run (same seed, same checksum), but recall moves between index builds, so your numbers will differ a little. Over thirty-two runs, `ef_search` 10 gave around 0.94, `ef_search` 40 0.997 to 0.998, `probes` 1 roughly 0.24 to 0.31 and `probes` 8 roughly 0.75 to 0.82; `ef_search` 80 and `probes` 71 gave 1.000. `EXPLAIN` on the lateral query shows `Index Scan using items_ivf`, so the index is used.

## Which to use when

**Choose HNSW when:**

- Data arrives over time and you want an index from the first row, with no training step.
- Query speed at high recall matters more than build time and memory.
- You can afford the links in memory, on top of the vectors.

**Choose IVF when:**

- Build time and memory are the constraint. pgvector says IVFFlat "has faster build times and uses less memory than HNSW".
- The data is mostly loaded at once, so you can train on it and create the index after loading.
- You need compression: IVFPQ stores short codes instead of full vectors.

**In both cases**, start from the library's defaults, tune one knob at a time, and measure recall against exact search on your own vectors and queries; re-check after large changes to the data, since IVF's centroids were learned from the old data.

And if you will run only a few searches, you may not need an index at all: Faiss's guide says that for "a few searches (say 1000-10000), the index building time will not be amortized by the search time".

## Further reading

- [Efficient and robust approximate nearest neighbor search using Hierarchical Navigable Small World graphs](https://arxiv.org/abs/1603.09320) (arXiv): Malkov and Yashunin, the HNSW paper
- [Faiss indexes](https://github.com/facebookresearch/faiss/wiki/Faiss-indexes), [Guidelines to choose an index](https://github.com/facebookresearch/faiss/wiki/Guidelines-to-choose-an-index), [The index factory](https://github.com/facebookresearch/faiss/wiki/The-index-factory) and [Faster search](https://github.com/facebookresearch/faiss/wiki/Faster-search) (Faiss wiki, GitHub; read December 2026)
- [pgvector README at v1.0.0](https://github.com/pgvector/pgvector/tree/v1.0.0): HNSW and IVFFlat options, query settings and troubleshooting (GitHub)
- [Product quantization for nearest neighbor search](https://inria.hal.science/inria-00514462) (HAL Inria): Jégou, Douze and Schmid, IEEE TPAMI 2011
- Related guides: [what is a vector database?](/learn/tools/what-is-a-vector-database), [how pgvector works](/learn/tools/pgvector-explained), [how Qdrant works](/learn/tools/qdrant-explained), [vector database vs relational database](/learn/tools/vector-database-vs-relational-database), [cosine similarity vs dot product](/learn/tools/cosine-similarity-vs-dot-product)
