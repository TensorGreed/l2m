---
title: "RAG vs agentic RAG: one search or a search loop"
sidebarTitle: "RAG vs agentic RAG"
description: "Classic RAG searches once and answers. Agentic RAG lets a model pick its queries, check the results and search again. Trade-offs, code and when to use it."
level: intermediate
about: agentic-rag
related: [agentic-rag, rag, agent-loop, vector-store, hybrid-search, grounding]
---

# RAG vs agentic RAG

Classic <Term id="rag">RAG</Term> runs a fixed pipeline: search once with the user's question, put the top passages in the prompt, and generate one answer. <Term id="agentic-rag">Agentic RAG</Term> puts a model in charge of retrieval: it decides whether to search, writes its own queries, reads what came back, and searches again until it has enough or hits a limit. The fixed pipeline is cheaper, faster and easier to test, and it is enough when one search finds what the question needs. The agentic version handles questions that need several lookups, where the second query depends on the first answer, at the price of more model calls, more latency and runs that differ from one question to the next.

## Classic RAG

The name comes from Lewis et al., "Retrieval-Augmented Generation for Knowledge-Intensive NLP Tasks" (arXiv 2005.11401, NeurIPS 2020). Their models "combine pre-trained parametric and non-parametric memory for language generation": the knowledge in a model's weights, plus "a dense vector index of Wikipedia, accessed with a pre-trained neural retriever". For each input, "the top K documents are retrieved using the retriever", and the generator writes the output from the input and those documents. The paper's two variants differ in how the generator uses the passages, "one which conditions on the same retrieved passages across the whole generated sequence, the other can use different passages per token", but in both the retrieval is done once, from the input.

In the paper, the retriever and the generator are fine-tuned together. Today you can also retrieve for a model you do not train, as [RAG vs fine-tuning](/learn/agents/rag-vs-fine-tuning) explains. The shape is the same: retrieve, then generate, one pass. The [RAG glossary entry](/glossary/rag) covers the pipeline step by step.

## Agentic RAG

Singh et al., "Agentic Retrieval-Augmented Generation: A Survey on Agentic RAG" (arXiv 2501.09136; version 4, 1 April 2026), describe the gap it fills: "traditional RAG systems are constrained by static workflows and lack the adaptability required for multi-step reasoning and complex task management." In agentic RAG, agents "leverage agentic design patterns reflection, planning, tool use, and multi-agent collaboration to dynamically manage retrieval strategies, iteratively refine contextual understanding, and adapt workflows" (abstract, arXiv listing). The survey lists its key characteristics as autonomous decision-making ("Agents independently evaluate and manage retrieval strategies based on query complexity"), iterative refinement ("feedback loops to improve retrieval accuracy and response relevance") and workflow optimisation.

In practice, the simplest form is one <Term id="agent-loop">agent loop</Term> with a search tool. Anthropic's "Building effective agents" calls an LLM with retrieval, tools and memory "the augmented LLM", and says its models (as of December 2024) "can actively use these capabilities—generating their own search queries, selecting appropriate tools, and determining what information to retain." The survey describes larger designs too, among them:

- **Router** (single agent): one agent picks which source to query, such as vector search over documents, a SQL database or web search.
- **Corrective RAG**: retrieved documents "are assessed for relevance", and "Documents below the relevance threshold trigger corrective steps", such as rewriting the query.
- **Adaptive RAG**: a classifier judges how complex the query is and picks an approach, "ranging from single-step retrieval to multi-step reasoning, or even bypassing retrieval altogether for straightforward queries."
- **Multi-agent and hierarchical** designs: a coordinator agent hands the query to specialised retrieval agents, each for one kind of source, and in the hierarchical version higher-level agents direct lower-level ones.

## The comparison

| | Classic RAG | Agentic RAG |
|---|---|---|
| Who writes the search query | Your code (often the question itself) | The model, at run time |
| Number of searches | One per question | Zero, one or several, decided per question |
| Model calls | One | At least one per step, plus the final answer |
| Multi-step questions | Only if one search happens to find everything | Each search can use what the last one found |
| Latency and cost | Low and predictable | Higher and variable |
| Testing | Same steps every run: test retrieval and answer separately | Different paths per question: test the trajectory too |
| Failure to watch | A search that misses | Loops, too many searches, a wrong query that leads the search astray |
| Fits | FAQs, docs Q&A, lookups one search can answer | Questions across several sources, follow-up lookups, research |

The survey's comparison of designs (section 9.1) states the same trade-off: single-agent designs "favor simplicity and low latency but struggle with multi-domain reasoning", and "Hierarchical and corrective architectures enhance reliability through strategic oversight but incur higher latency."

## Both, in code

The file below answers two questions over five tiny documents, first with one fixed RAG pass and then with an agentic loop. It is plain JavaScript for Node.js 24, with no packages, no key and no network. Retrieval is a small keyword search (the top two documents by word overlap). The "model" is a stub with fixed rules: it answers only from the passages it is given, and in the loop it decides whether to search again. A real model would do both from a prompt; the stub keeps the run repeatable. Run it with `node rag.mjs`.

```js
// rag.mjs: one fixed RAG pass vs an agentic RAG loop, with a stub model.
// No SDK, no network, no key. Retrieval is a small keyword search.

const docs = [
  { id: 'svc-mailer', text: 'The mailer service sends password reset emails. It is owned by Team Atlas.' },
  { id: 'svc-billing', text: 'The billing service creates invoices. It is owned by Team Birch.' },
  { id: 'team-atlas', text: 'Team Atlas is on call in the #atlas-oncall channel.' },
  { id: 'team-birch', text: 'Team Birch is on call in the #birch-oncall channel.' },
  { id: 'policy-reset', text: 'Password reset links expire after 30 minutes.' }
];

// Keyword search: score = query words found in the document, top k returned.
const words = (s) => s.toLowerCase().match(/[a-z0-9#-]+/g).filter((w) => w.length > 2);
function search(query, k = 2) {
  const q = new Set(words(query));
  return docs
    .map((d) => ({ ...d, score: words(d.text).filter((w) => q.has(w)).length }))
    .filter((d) => d.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, k);
}

// Stub model. It answers only from the passages it is given: owner and channel.
// In the agentic loop it also chooses the next step. A real model does both
// from the prompt; these rules stand in for it so the run is repeatable.
function readPassages(passages) {
  const text = passages.map((p) => p.text).join(' ');
  const owner = text.match(/owned by (Team \w+)/)?.[1];
  const channel = owner && text.match(new RegExp(`${owner} is on call in the (#[\\w-]+)`))?.[1];
  return { owner, channel };
}
async function stubModel({ question, passages, mode }) {
  const wantsChannel = /channel|on-call/i.test(question);
  const { owner, channel } = readPassages(passages);
  if (mode === 'agent') {
    if (passages.length === 0) return { action: 'search', query: question };
    if (wantsChannel && owner && !channel) return { action: 'search', query: `${owner} on call channel` };
  }
  if (!owner) return { action: 'answer', text: 'The context does not say.' };
  if (!wantsChannel) return { action: 'answer', text: `${owner} owns it.` };
  if (channel) return { action: 'answer', text: `Use ${channel} (${owner}).` };
  return { action: 'answer', text: `${owner} owns it; the context does not name its channel.` };
}

// 1. Fixed RAG: one search with the question, one model call.
async function fixedRag(question) {
  const passages = search(question);
  const reply = await stubModel({ question, passages, mode: 'rag' });
  return { answer: reply.text, searches: 1, modelCalls: 1, ids: passages.map((p) => p.id) };
}

// 2. Agentic RAG: the model decides whether to search again, up to a step limit.
async function agenticRag(question, maxSteps = 4) {
  const passages = [];
  let searches = 0;
  for (let step = 1; step <= maxSteps; step++) {
    const reply = await stubModel({ question, passages, mode: 'agent' });
    if (reply.action === 'answer') return { answer: reply.text, searches, modelCalls: step, ids: passages.map((p) => p.id) };
    searches++;
    console.log(`  step ${step}: search "${reply.query}"`);
    for (const hit of search(reply.query)) if (!passages.some((p) => p.id === hit.id)) passages.push(hit);
  }
  return { answer: 'Stopped at the step limit.', searches, modelCalls: maxSteps, ids: passages.map((p) => p.id) };
}

const n = (count, one, many) => `${count} ${count === 1 ? one : many}`;
const questions = [
  'Which team owns the service that sends password reset emails?',
  'Which on-call channel should I use for the service that sends password reset emails?'
];
for (const question of questions) {
  console.log(`\nQ: ${question}`);
  const a = await fixedRag(question);
  console.log(`fixed RAG:   ${a.answer}\n  retrieved ${a.ids.join(', ')}; ${n(a.searches, 'search', 'searches')}, ${n(a.modelCalls, 'model call', 'model calls')}`);
  console.log('agentic RAG:');
  const b = await agenticRag(question);
  console.log(`  ${b.answer}\n  retrieved ${b.ids.join(', ')}; ${n(b.searches, 'search', 'searches')}, ${n(b.modelCalls, 'model call', 'model calls')}`);
}
```

It prints:

```text

Q: Which team owns the service that sends password reset emails?
fixed RAG:   Team Atlas owns it.
  retrieved svc-mailer, svc-billing; 1 search, 1 model call
agentic RAG:
  step 1: search "Which team owns the service that sends password reset emails?"
  Team Atlas owns it.
  retrieved svc-mailer, svc-billing; 1 search, 2 model calls

Q: Which on-call channel should I use for the service that sends password reset emails?
fixed RAG:   Team Atlas owns it; the context does not name its channel.
  retrieved svc-mailer, svc-billing; 1 search, 1 model call
agentic RAG:
  step 1: search "Which on-call channel should I use for the service that sends password reset emails?"
  step 2: search "Team Atlas on call channel"
  Use #atlas-oncall (Team Atlas).
  retrieved svc-mailer, svc-billing, team-atlas, team-birch; 2 searches, 3 model calls
```

What to notice:

- **On the one-hop question, both are right, and the fixed pass is cheaper.** One search finds the mailer document. The loop gets the same answer with an extra model call, because the model has to decide to search before it can answer.
- **On the two-hop question, the fixed pass does not get there.** The channel lives in the team's document, which shares only "the" and "channel" with the question. Three other documents score the same, and the top-two cut keeps the billing document instead. A larger k would happen to catch it in a five-document corpus, but not by design: the question does not name the team, so nothing in it can rank Team Atlas's document above any other team's. The loop searches for the owner first, reads "Team Atlas", and then writes a second query with that name.
- **The fixed pass says what is missing.** It answers what the passages support and says the channel is not in them, instead of guessing. Write that instruction into a real RAG prompt; [reduce LLM hallucinations](/learn/effective-ai/reduce-llm-hallucinations) covers why.
- **The loop has a step limit.** `maxSteps` stops a model that keeps searching. Agentic RAG is an agent loop, and the same limit applies (<Term id="max-iterations">max iterations</Term>).
- **Retrieval noise grows with each search.** The second search also pulled in Team Birch's document. More searches mean more passages for the model to read past, and more tokens.

## Which to use when

Start with classic RAG. Anthropic's advice for agentic systems in general applies here: "For many applications, however, optimizing single LLM calls with retrieval and in-context examples is usually enough." The survey agrees for RAG in particular: "For simple fact retrieval or well-scoped queries, modular RAG pipelines provide sufficient performance with lower overhead", and "Practitioners should adopt agentic designs selectively, guided by task complexity."

Use classic RAG when:

- One search with the question finds the passages, which your retrieval evaluation shows.
- Latency and cost per question must be low and predictable.
- You want the same steps on every run, for testing and for explaining an answer.

Move to agentic RAG when:

- Questions need several lookups, and later queries depend on earlier results (who owns X, then how to reach them).
- The right source differs by question (docs, a database, a ticket system), so something has to route.
- Retrieved passages are often off-topic, and a check-and-retry step measurably improves answers.

There are steps in between. Rewriting the question into a better query, or retrieving for several rewritten queries at once, keeps a fixed pipeline with one extra model call. A router that sends each question to one fixed pipeline is [LLM routing](/learn/patterns/llm-routing), not a loop. A fixed two-step chain (look up the owner, then look up the owner's channel) is a [prompt chain](/learn/patterns/prompt-chaining) and needs no agent if every question has that shape ([workflows vs agents](/learn/agents/workflows-vs-agents)).

## What does not change

A loop does not fix bad retrieval. The survey puts it bluntly: "Agentic reasoning cannot compensate for consistently poor retrieval", and it recommends "Investing in robust retrieval pipelines and high-quality indexing before introducing agentic complexity". Chunking, <Term id="hybrid-search">hybrid search</Term> and a measured retrieval hit rate come first ([BM25 vs vector search](/learn/tools/bm25-vs-vector-search), [what is a vector database](/learn/tools/what-is-a-vector-database)).

The loop also needs limits. The survey warns that "Unrestricted autonomy risks excessive tool invocation, redundant reasoning loops, or misaligned objectives", and that effective systems use "bounded planning horizons, predefined tool access policies, and explicit stopping criteria." In code, that means a step limit, a cap on searches per question, a token budget, and a log of every query the model wrote, so you can see why an answer took six searches.

Whether to retrieve at all is a separate question: if the material is small enough to send in full, see [RAG vs long context](/learn/agents/rag-vs-long-context).

## Further reading

- [Retrieval-Augmented Generation for Knowledge-Intensive NLP Tasks](https://arxiv.org/abs/2005.11401) (arXiv), Lewis et al., NeurIPS 2020
- [Agentic Retrieval-Augmented Generation: A Survey on Agentic RAG](https://arxiv.org/abs/2501.09136) (arXiv), Singh et al., 2025, revised 2026
- [Building effective agents](https://www.anthropic.com/engineering/building-effective-agents) (Anthropic engineering): the augmented LLM
- Related guides: [RAG vs fine-tuning](/learn/agents/rag-vs-fine-tuning), [RAG vs long context](/learn/agents/rag-vs-long-context), [Designing tools for agents](/learn/agents/designing-tools-for-agents), [The evaluator-optimizer loop](/learn/patterns/evaluator-optimizer-loop), [Agent evals](/learn/testing/agent-evals)
