---
title: "BM25 vs vector search: keyword or meaning"
sidebarTitle: "BM25 vs vector search"
description: "BM25 ranks documents by the words they share with a query; vector search ranks by meaning. How each works, where each fails, and when to combine them."
level: beginner
about: bm25
related: [bm25, hybrid-search, embedding, vector-store, cosine-similarity, rag]
---

# BM25 vs vector search

<Term id="bm25">BM25</Term> is keyword search: it scores a document by the query words it contains, giving more weight to rare words and less to very long documents. Vector search is search by meaning: it embeds the query and the documents as vectors and ranks by how close they are. BM25 finds exact strings such as an error code, a part number or a name, but scores zero for a paraphrase that shares no words with the query. Vector search finds the paraphrase, but can rank a document about the right topic above the one with the exact code. Running both and fusing the two result lists is <Term id="hybrid-search">hybrid search</Term>.

Vector search is the main job of a vector database; [What is a vector database?](/learn/tools/what-is-a-vector-database) shows how it works. This page puts BM25 next to it.

## Side by side

| | BM25 | Vector search |
|---|---|---|
| Matches on | Words the query and document share | Closeness of embeddings: meaning, as the embedding model learned it |
| Needs | A tokenizer and an inverted index; no model | An embedding model for documents and every query |
| Score | Unbounded, from 0 up with Lucene's idf; 0 when no query word appears | Bounded for cosine similarity, -1 to 1 |
| Good at | Exact strings: codes, ids, names, rare terms | Paraphrases, synonyms, other wordings of the same question |
| Weak at | Synonyms and paraphrases with no shared words | Exact strings the embedding does not capture well |
| Explainable | Yes: each word's contribution can be shown | Hard: a similarity between two lists of numbers |
| Tuning | `k1` and `b` | Choice of embedding model, chunking |

## How BM25 scores a document

Robertson and Zaragoza's 2009 review, *The Probabilistic Relevance Framework: BM25 and Beyond*, builds the formula from three ideas. For each query term in a document:

1. **Rarity.** A term found in few documents says more than one found in most. With no relevance information, the review's term weight reduces to a form of inverse document frequency (equation 3.3).
2. **Saturation.** Each extra occurrence of a term adds less than the one before. The review: "any one term's contribution to the document score cannot exceed a saturation point (the asymptotic limit), however, frequently it occurs in the document". The parameter `k1` sets how fast it saturates.
3. **Length normalisation.** A long document contains more words by chance, so term frequency is divided by `B = (1 − b) + b · dl / avdl`, the document's length relative to the average (equation 3.12). In the review's words, "setting b = 1 will perform full document-length normalisation, while b = 0 will switch normalisation off".

The document's score is the sum over query terms of the term weight times the saturated, length-normalised term frequency: equation 3.15, which the review calls "the classic BM25 term-weighting and document-scoring function".

**The parameters.** The review says the model "provides no guidance on how these should be set", and that experiments suggest "in general values such as 0.5 < b < 0.8 and 1.2 < k1 < 2 are reasonably good in many circumstances". Elasticsearch's BM25 similarity, its default, uses `k1` 1.2 and `b` 0.75, as does Lucene's `BM25Similarity`.

**Variants.** Published versions differ in small ways. The review notes "a common variant is to add a (k1 + 1) component to the numerator of the saturation function", which "does not affect the ranking produced". Lucene computes the rarity weight as `log(1 + (N - n + 0.5) / (n + 0.5))`, which never goes negative. The code below uses both.

## BM25 and vector search on the same documents

This script scores five short support articles with BM25 and with vector search, then fuses the two lists. BM25 is computed for real. The vectors are **toy vectors written by hand**, not the output of a model: four numbers that stand for themes, chosen to show how an embedding behaves when it captures a topic but not an exact code.

```js
// bm25-vs-vector.mjs: run with `node bm25-vs-vector.mjs` (Node 24, no dependencies).
// BM25 over five short documents, next to a vector search over toy vectors.
// The 4-number vectors are written by hand, not produced by a model.
// Positions: [account access, billing, errors, shipping].
const docs = [
  { id: "d1", text: "Use the recovery link on the sign-in page to reset your password.", vec: [0.9, 0.0, 0.1, 0.0] },
  { id: "d2", text: "Error E1042 means the card was declined by the bank.", vec: [0.0, 0.7, 0.6, 0.0] },
  { id: "d3", text: "Error E2001 means the parcel address could not be verified.", vec: [0.0, 0.0, 0.6, 0.7] },
  { id: "d4", text: "If you see an error at checkout, try again or contact support.", vec: [0.1, 0.4, 0.8, 0.1] },
  { id: "d5", text: "Parcels ship within 48 hours. Tracking links arrive by email.", vec: [0.0, 0.0, 0.0, 1.0] },
];

const tokenize = (s) => s.toLowerCase().match(/[a-z0-9]+/g) ?? [];

// BM25 with k1 = 1.2 and b = 0.75, and Lucene's idf: log(1 + (N - n + 0.5) / (n + 0.5)).
function bm25Index(docs, k1 = 1.2, b = 0.75) {
  const terms = docs.map((d) => tokenize(d.text));
  const avgdl = terms.reduce((sum, t) => sum + t.length, 0) / docs.length;
  const df = new Map();
  for (const t of terms) for (const w of new Set(t)) df.set(w, (df.get(w) ?? 0) + 1);
  const idf = (w) => Math.log(1 + (docs.length - (df.get(w) ?? 0) + 0.5) / ((df.get(w) ?? 0) + 0.5));
  return (query) =>
    docs.map((d, i) => {
      let score = 0;
      for (const w of new Set(tokenize(query))) {
        const tf = terms[i].filter((x) => x === w).length;
        if (tf) score += idf(w) * (tf * (k1 + 1)) / (tf + k1 * (1 - b + b * terms[i].length / avgdl));
      }
      return { id: d.id, score };
    });
}

const cosine = (a, b) => {
  const dot = a.reduce((s, x, i) => s + x * b[i], 0);
  return dot / (Math.hypot(...a) * Math.hypot(...b));
};
const vectorSearch = (qvec) => docs.map((d) => ({ id: d.id, score: cosine(qvec, d.vec) }));

const ranked = (hits, k = 3) => hits.filter((h) => h.score > 0).sort((a, b) => b.score - a.score).slice(0, k);
const show = (hits, digits = 3) => hits.map((h) => `${h.id} ${h.score.toFixed(digits)}`).join(", ") || "(nothing)";

// Reciprocal rank fusion: each list adds 1 / (k + rank), ranks counted from 1.
function rrf(lists, k = 60) {
  const fused = new Map();
  for (const list of lists) list.forEach((h, i) => fused.set(h.id, (fused.get(h.id) ?? 0) + 1 / (k + i + 1)));
  return [...fused].map(([id, score]) => ({ id, score })).sort((a, b) => b.score - a.score);
}

const bm25 = bm25Index(docs);
const queries = [
  // Pretend each vector is the query's embedding.
  { q: "error E1042", vec: [0.0, 0.3, 0.9, 0.1] },
  { q: "I forgot my login", vec: [0.85, 0.0, 0.15, 0.0] },
];
for (const { q, vec } of queries) {
  console.log(`"${q}"`);
  const [kw, vs] = [ranked(bm25(q)), ranked(vectorSearch(vec))];
  console.log("  BM25:  ", show(kw));
  console.log("  vector:", show(vs));
  console.log("  fused: ", show(rrf([kw, vs]), 4));
}

// Saturation: the term-frequency part of BM25 for a document of average length.
const k1 = 1.2;
const tfPart = (tf) => (tf * (k1 + 1)) / (tf + k1);
console.log("tf part:", [1, 2, 4, 8, 16].map((tf) => `${tf}->${tfPart(tf).toFixed(2)}`).join(" "), `(limit ${k1 + 1})`);
```

Output:

```text
"error E1042"
  BM25:   d2 2.000, d3 0.560, d4 0.520
  vector: d4 0.984, d2 0.853, d3 0.694
  fused:  d2 0.0325, d4 0.0323, d3 0.0320
"I forgot my login"
  BM25:   (nothing)
  vector: d1 0.998, d4 0.262, d2 0.113
  fused:  d1 0.0164, d4 0.0161, d2 0.0159
tf part: 1->1.00 2->1.38 4->1.69 8->1.91 16->2.05 (limit 2.2)
```

What the output shows:

- **Rare words carry the score.** For "error E1042", `e1042` appears in one document and `error` in three. `d2` scores 2.000, of which about 1.44 comes from `e1042`; `d3` and `d4` get only the small weight of `error`. `d4` scores a little lower than `d3` for the same single word because it is longer.
- **BM25 scores zero without a shared word.** "I forgot my login" shares no word with "Use the recovery link on the sign-in page to reset your password", so BM25 returns nothing. The vector search puts `d1` first.
- **The toy embedding misses the code.** Its vectors stand for themes, not strings, so for "error E1042" the general checkout article `d4` comes first and the article with the exact code is second. Whether a real model does this depends on the model and the text; the point is that nothing in a vector search requires the exact string to match.
- **Fusion uses ranks, not scores.** A BM25 score of 2.000 and a cosine of 0.984 are on different scales, so reciprocal rank fusion adds `1 / (60 + rank)` from each list. `d2` is first in one list and second in the other, so it ends first. Qdrant's hybrid query docs make the same point about score scales: dense and BM25 scores "live on different scales that also shift per query".
- **Saturation.** For a document of average length, the term-frequency part rises from 1.00 at one occurrence to 2.05 at sixteen, and never passes `k1 + 1` = 2.2. Repeating a word does not buy unlimited score.

## Where each one fails

**BM25** depends on the exact tokens. A different word for the same thing ("login" against "sign-in"), a spelling variant or another language scores nothing unless the analyzer handles it. Search engines can add stemming, synonyms and language analyzers for this; the script uses none.

**Vector search** depends on the embedding model. An identifier the model has no meaning for, such as an internal error code, may not move the vector much, and documents about the same topic can outrank the one with the exact string. It also returns its top *k* even when nothing is relevant, unless you set a minimum score.

Neither one judges truth or freshness. Both rank what is in the index.

## Which to use when

**BM25 alone fits** when users search for exact things: error codes, product ids, function names, legal citations, people's names. It needs no model and no embedding cost, and you can explain each result word by word.

**Vector search alone fits** when users ask in their own words and the documents use different ones, as with support questions, and the corpus has few codes or names.

**Use both (hybrid) when** queries mix the two: some users type an error code, others describe the problem. Run each, fuse with reciprocal rank fusion, and optionally rerank the top results. The <Term id="hybrid-search">hybrid search</Term> glossary entry explains RRF and its `k`. Note that implementations pick different defaults: Cormack, Clarke and Büttcher's RRF paper used k = 60, while Qdrant's RRF uses a constant "set to 2 by default" and zero-based ranks. Check yours before comparing scores.

Measure on your own queries before choosing. A small set of real questions with the documents that should answer them tells you more than any rule. Trace what each retriever returned for each question so you can see which one missed; [tracing vs logging for LLM apps](/learn/operations/tracing-vs-logging-for-llm-apps) covers the instrumentation.

## In L2M

A [knowledge base](/nodes/knowledge-bases) searches in one of three modes, set by the RAG Retrieve node's `searchMode`: `vector`, `bm25` or `hybrid`. When no mode is set, the node uses `hybrid` with the built-in Token embedder and `vector` with any other embedder. Keyword ranking runs in the database: SQLite's FTS5 `bm25()` function, or on PostgreSQL a full-text `tsvector` column ranked with `ts_rank_cd`, PostgreSQL's cover-density ranking rather than BM25, although the mode is still called `bm25`. Hybrid fuses the two lists with reciprocal rank fusion, `rrfK` 60 by default. External vector stores fall back to vector search.

## Further reading

- [Robertson and Zaragoza, The Probabilistic Relevance Framework: BM25 and Beyond](https://doi.org/10.1561/1500000019) (Foundations and Trends in Information Retrieval, 2009): sections 3.4 and 3.5 derive BM25 and discuss its parameters
- [Similarity module](https://www.elastic.co/guide/en/elasticsearch/reference/current/index-modules-similarity.html) (Elasticsearch reference): BM25 as the default similarity, `k1` and `b`
- [BM25Similarity.java](https://github.com/apache/lucene/blob/main/lucene/core/src/java/org/apache/lucene/search/similarities/BM25Similarity.java) (GitHub, Apache Lucene): defaults and the idf formula
- [Hybrid and multi-stage queries](https://qdrant.tech/documentation/concepts/hybrid-queries/) (Qdrant docs): RRF and DBSF fusion of dense and BM25 results
- [Cormack, Clarke and Büttcher, Reciprocal Rank Fusion outperforms Condorcet and individual Rank Learning Methods](https://plg.uwaterloo.ca/~gvcormac/cormacksigir09-rrf.pdf) (SIGIR 2009, PDF)
- Related guides: [What is a vector database?](/learn/tools/what-is-a-vector-database), [Vector database vs relational database](/learn/tools/vector-database-vs-relational-database), [What are embeddings?](/learn/tools/what-are-embeddings), [RAG vs long context](/learn/agents/rag-vs-long-context)
