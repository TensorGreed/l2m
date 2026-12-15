---
title: "What are embeddings? Text as vectors of meaning"
sidebarTitle: "What are embeddings?"
description: "An embedding is a list of numbers that stands for a text's meaning, so similar texts get nearby vectors. Uses, dimensions, and why one model per index."
level: beginner
about: embedding
related: [embedding, cosine-similarity, vector-store, rag, token-llm]
---

# What are embeddings?

An <Term id="embedding">embedding</Term> is a fixed-length list of numbers, a vector, that a model produces for a piece of text (or an image), placed so that texts with related meaning get vectors close to each other. You compare two texts by comparing their vectors, for example with <Term id="cosine-similarity">cosine similarity</Term>. That one operation powers semantic search, clustering, classification and the retrieval step of <Term id="rag">RAG</Term>. Vectors are only comparable when the same model made them.

## A definition

OpenAI's embeddings guide says: "OpenAI's text embeddings measure the relatedness of text strings." And: "An embedding is a vector (list) of floating point numbers. The distance between two vectors measures their relatedness. Small distances suggest high relatedness and large distances suggest low relatedness." ([Vector embeddings](https://developers.openai.com/api/docs/guides/embeddings))

The numbers are not chosen by hand. An embedding model learns them from a large amount of text, so that texts used in similar ways end up near each other. No single number has a meaning you can name; the meaning is in the positions of vectors relative to each other.

The idea goes back to word vectors. Mikolov, Chen, Corrado and Dean's 2013 paper, *Efficient Estimation of Word Representations in Vector Space*, proposed "two novel model architectures for computing continuous vector representations of words from very large data sets" ([arXiv 1301.3781](https://arxiv.org/abs/1301.3781)). It showed that simple arithmetic on the learned vectors captures relationships: to find the word that is to "small" what "biggest" is to "big", the authors compute vector("biggest") − vector("big") + vector("small") and search for the closest word by cosine distance; when the vectors are well trained, "it is possible to find the correct answer" ("smallest") this way. Today's text embedding models produce one vector for a whole sentence or passage, not only for single words.

## How similarity works

To compare two texts, you compare their vectors. The common measures are cosine similarity (the angle between the vectors), the dot product, and Euclidean distance. OpenAI's guide recommends cosine similarity, and notes that its embeddings "have unit length, so you can compute cosine similarity with a dot product." [Cosine similarity vs dot product](/learn/tools/cosine-similarity-vs-dot-product) explains the three measures and when they agree.

A score is not a probability. The same FAQ says: "Neither score tells you the probability that a result is relevant. Choose a cutoff using labeled queries from your application, including queries with no relevant results."

To find the closest vectors among many, you store them in a vector index. [What is a vector database?](/learn/tools/what-is-a-vector-database) covers how stores find the nearest vectors without comparing every one, and filter by metadata.

## What embeddings are used for

The OpenAI guide lists these uses:

- **Search**: "where results are ranked by relevance to a query string"
- **Clustering**: "where text strings are grouped by similarity"
- **Recommendations**: "where items with related text strings are recommended"
- **Anomaly detection**: "where outliers with little relatedness are identified"
- **Diversity measurement**: "where similarity distributions are analyzed"
- **Classification**: "where text strings are classified by their most similar label"

Retrieval-augmented generation is the search use applied to a model's context: embed the question, find the closest stored passages, and put them in the prompt so the model answers from your documents. The glossary entry on [RAG](/glossary/rag) has the short version, and [RAG vs long context](/learn/agents/rag-vs-long-context) the trade-off against pasting whole documents.

## Dimensions

The length of the vector is its number of dimensions. Each model has a default length: OpenAI's guide says "By default, the length of the embedding vector is 1536 for text-embedding-3-small or 3072 for text-embedding-3-large."

Longer vectors cost more to keep. The guide notes that "Using larger embeddings, for example storing them in a vector store for retrieval, generally costs more and consumes more compute, memory and storage than using smaller embeddings." Its third-generation models accept a `dimensions` parameter that returns a shorter vector, and "using the dimensions parameter when creating the embedding is the suggested approach." If you shorten a vector yourself instead, the guide says "you need to be sure to normalize the dimensions of the embedding", that is, rescale it to length 1 again.

Embedding models also limit how much text one call can embed: the guide's table lists a max input of 8192 for each model, and "Usage is priced per input token" ([what is a token?](/learn/effective-ai/what-is-a-token)). Long documents are split into chunks, and each chunk gets its own vector.

## Same model, or no comparison

Each position in a vector means something only inside the model that made it. A vector from one model and a vector from another may not even have the same length, and when they do, position 7 in one has nothing to do with position 7 in the other. Comparing them gives a number, but not a meaningful one.

So an index has one rule: embed the query with the same model, and the same `dimensions` setting, that embedded the stored documents. The OpenAI guide's code search example says the same thing in passing: "we embed the query in natural language using the same model." When you change embedding models, re-embed everything.

## A toy in code: vectors from word counts

This script builds vectors by counting words, a bag of words, and finds nearest neighbours by cosine similarity. It is **not** a learned embedding: no model is involved, and each dimension is just one word of a small vocabulary. It shows the mechanics (text in, vector out, compare by angle) and, by its failures, what a learned model adds.

```js
// bow.mjs: toy "embeddings" from word counts (bag of words), and nearest neighbours by cosine.
// Counting words is NOT a learned embedding; it only shows the mechanics. Run: node bow.mjs
const docs = [
  "Reset your password from the sign-in page.",
  "Use the recovery link to reset a forgotten password.",
  "Parcels ship within two working days.",
  "Track your parcel with the link in the shipping email.",
  "Refunds go back to the original card within five days.",
];
const STOP = new Set(["the", "a", "to", "your", "from", "with", "in", "of", "within", "back"]);
const words = (text) => text.toLowerCase().match(/[a-z]+/g).filter((w) => !STOP.has(w));

// A "model" here is just a vocabulary: one dimension per word, in a fixed order.
function makeModel(texts) {
  const vocab = [...new Set(texts.flatMap(words))].sort();
  const embed = (text) => {
    const v = new Array(vocab.length).fill(0);
    for (const w of words(text)) { const i = vocab.indexOf(w); if (i >= 0) v[i] += 1; }
    return v;   // words the vocabulary does not know are simply lost
  };
  return { vocab, embed };
}
const dot = (a, b) => a.reduce((s, x, i) => s + x * b[i], 0);
const cosine = (a, b) => { const n = Math.sqrt(dot(a, a) * dot(b, b)); return n ? dot(a, b) / n : 0; };

const model = makeModel(docs);
const index = docs.map((text) => ({ text, vector: model.embed(text) }));
console.log(`dimensions: ${model.vocab.length}`);
console.log(`"${docs[2]}" -> [${index[2].vector.join(",")}]`);

for (const query of ["How do I reset my password?", "Where is my parcel?", "I can't log in"]) {
  const q = model.embed(query);
  const ranked = index.map((d) => ({ ...d, score: cosine(q, d.vector) })).sort((x, y) => y.score - x.score);
  console.log(`\nquery: "${query}"`);
  for (const { text, score } of ranked.slice(0, 2)) console.log(`  ${score.toFixed(3)}  ${text}`);
}

// Vectors from two different models do not share a meaning for each position.
const other = makeModel([...docs, "Account help: change the email address."]);
const a = model.embed(docs[0]), b = other.embed(docs[0]);
console.log(`\nsame text, model A: ${a.length} dimensions, model B: ${b.length} dimensions`);
console.log(`cosine(A, A): ${cosine(a, a).toFixed(3)}, cosine(A, B cut to ${a.length}): ${cosine(a, b.slice(0, a.length)).toFixed(3)}`);
```

Running `node bow.mjs` with Node.js 24 prints:

```text
dimensions: 22
"Parcels ship within two working days." -> [0,1,0,0,0,0,0,0,0,0,1,0,0,0,0,1,0,0,0,1,0,1]

query: "How do I reset my password?"
  0.707  Reset your password from the sign-in page.
  0.577  Use the recovery link to reset a forgotten password.

query: "Where is my parcel?"
  0.447  Track your parcel with the link in the shipping email.
  0.000  Reset your password from the sign-in page.

query: "I can't log in"
  0.000  Reset your password from the sign-in page.
  0.000  Use the recovery link to reset a forgotten password.

same text, model A: 22 dimensions, model B: 26 dimensions
cosine(A, A): 1.000, cosine(A, B cut to 22): 0.000
```

What the output shows:

- **Text becomes a fixed-length vector.** Every text, short or long, becomes 22 numbers here, one per vocabulary word. A real model's vectors have hundreds or thousands of dimensions, and none of them stands for a single word.
- **Nearest neighbours by angle.** The password question finds both password documents, ranked by cosine similarity.
- **Counting words misses meaning.** "Where is my parcel?" does not match "Parcels ship within two working days", because "parcel" and "parcels" are different words to a counter. "I can't log in" scores 0 against the password reset documents, because they share no words. A learned embedding model is trained so that texts like these land close together; that is the whole point of using one.
- **Vectors from two models do not mix.** Model B has four extra words, so its vocabulary order shifts. The same sentence embedded by both, then compared position by position, scores 0.000 instead of 1.000. Real models differ far more than this, and the result of comparing their vectors is just as meaningless.

## Further reading

- [Vector embeddings](https://developers.openai.com/api/docs/guides/embeddings) (OpenAI API docs)
- [Efficient Estimation of Word Representations in Vector Space](https://arxiv.org/abs/1301.3781), Mikolov, Chen, Corrado and Dean, 2013 (arXiv)
- Related guides: [Cosine similarity vs dot product](/learn/tools/cosine-similarity-vs-dot-product), [What is a vector database?](/learn/tools/what-is-a-vector-database), [RAG vs long context](/learn/agents/rag-vs-long-context), [What is a token?](/learn/effective-ai/what-is-a-token), glossary: [RAG](/glossary/rag)
