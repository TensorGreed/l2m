---
title: "Map-reduce over long documents with LLMs"
sidebarTitle: "Map-reduce over documents"
description: "Split a long document into chunks, run the same prompt on each in parallel, then combine the results. Map-reduce for LLMs, with code and its trade-offs."
level: intermediate
about: ai-orchestration
related: [ai-orchestration, context-window, token-llm, rate-limit, prompt-chaining]
---

# Map-reduce over long documents

Map-reduce over a long document splits it into chunks, runs the same prompt on every chunk (the map step, in parallel), and then combines the per-chunk results into one answer (the reduce step). If the combined results are still too large for one call, you reduce them in batches first and then reduce the batch results. It works when a document is too large for one call, or when each part deserves its own focused read, and when the task can be done part by part: extracting, counting, summarising. It costs more calls than one long prompt, and it misses anything that only shows up when two distant parts are read together.

## Where the idea comes from

The name is from Jeffrey Dean and Sanjay Ghemawat, "MapReduce: Simplified Data Processing on Large Clusters" (OSDI 2004, Google). In their programming model, "Users specify a map function that processes a key/value pair to generate a set of intermediate key/value pairs, and a reduce function that merges all intermediate values associated with the same intermediate key." The system runs the map over input pieces on many machines at once and handles "partitioning the input data, scheduling the program's execution across a set of machines, handling machine failures, and managing the required inter-machine communication."

Three details of the paper carry over to model calls:

- **Partial merging.** The paper's optional combiner "does partial merging of this data before it is sent over the network". Collapsing per-chunk results in batches before the final reduce is a similar idea: merge part of the results early so the last step has less to read.
- **Re-running failed work.** The paper uses "re-execution as the primary mechanism for fault tolerance": a failed task is simply run again. A failed map call over one chunk can be retried the same way, without touching the others.
- **Slow stragglers.** The paper names "a machine that takes an unusually long time to complete one of the last few map or reduce tasks in the computation" as one of the common causes of slow jobs. With model calls, the slowest chunk sets the time of the map step.

One guarantee does not carry over. The paper's same-output promise holds "When the user-supplied map and reduce operators are deterministic functions of their input values". A model call is not a deterministic function in general, so a retried chunk can come back with a different answer. Structured map outputs and a reduce step in code make that easier to live with.

## The pattern for LLMs

1. **Chunk.** Split the document on natural boundaries (sections, paragraphs) into pieces that fit one call with room for the prompt and the answer ([context window vs max output tokens](/learn/effective-ai/context-window-vs-max-output-tokens)).
2. **Map.** Run the same instruction on each chunk, in parallel, with a cap on how many calls are in flight. Ask for a structured result: a list of items, a short summary with the chunk id, a count.
3. **Collapse.** If the map results together are too large for one call, combine them in batches that fit, and repeat until one call can take them all.
4. **Reduce.** Combine everything into the answer. When the results are structured, the reduce can be code (merge lists, remove repeats, add counts); when they are free text, it is one more model call.

This is [parallel LLM calls](/learn/patterns/parallel-llm-calls) (sectioning) with the sections cut from one document, followed by a combining step. Unlike the [orchestrator-workers pattern](/learn/patterns/orchestrator-workers-pattern), no model decides the subtasks: the chunker does, by rule.

## Map-reduce in code

The file below pulls action items out of 30 paragraphs of meeting notes. It is plain JavaScript for Node.js 24, with no packages, no key and no network. The "model" is a stub: the map step pulls out lines that start with `ACTION:`, the reduce step merges the lists and drops repeats, each call takes 50 ms, and one map call fails once on purpose. Token counts are estimated as characters divided by four, which is rough; real counts come from the provider's tokenizer and differ by model ([what is a token](/learn/effective-ai/what-is-a-token)). Run it with `node mapreduce.mjs`.

```js
// mapreduce.mjs: map-reduce over a long document with a stub model.
// Chunk, map in parallel with a concurrency cap, collapse, reduce.
// No SDK, no network, no key.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tokens = (text) => Math.ceil(text.length / 4); // rough estimate, not a tokenizer
const INSTRUCTION = 'List every action item in the notes as JSON: [{"owner","task"}].';

// A long document: 30 paragraphs of meeting notes with five action lines.
// The search-index action appears twice, in different parts of the notes.
const actions = {
  4: 'ACTION: Priya to move the billing job to the new queue.',
  9: 'ACTION: Tom to rebuild the search index before Friday.',
  15: 'ACTION: Ana to update the mobile release notes.',
  21: 'ACTION: Tom to rebuild the search index before Friday.',
  26: 'ACTION: Li to archive last year\'s support tickets.'
};
const paragraphs = Array.from({ length: 30 }, (_, i) => actions[i] ??
  `Item ${i + 1}. The team reviewed progress, open questions and risks for this area, and agreed to revisit it next week.`);
const doc = paragraphs.join('\n\n');

// 1. Chunk on paragraph boundaries, at most maxTokens per chunk.
function chunk(paras, maxTokens) {
  const chunks = [[]];
  for (const p of paras) {
    const current = chunks.at(-1);
    if (current.length && tokens([...current, p].join('\n\n')) > maxTokens) chunks.push([p]);
    else current.push(p);
  }
  return chunks.map((c) => c.join('\n\n'));
}

// Stub model. Map: pull out ACTION lines. Reduce: merge lists and drop repeats.
// A real model does this from the instruction; one map call fails once on purpose.
const usage = { calls: 0, inputTokens: 0, inFlight: 0, maxInFlight: 0 };
let failNext = true;
async function stubModel(kind, input) {
  usage.calls++; usage.inputTokens += tokens(INSTRUCTION + input);
  usage.inFlight++; usage.maxInFlight = Math.max(usage.maxInFlight, usage.inFlight);
  try {
    await sleep(50);
    if (kind === 'map' && input.includes('Item 2.') && failNext) { failNext = false; throw new Error('timeout'); }
    const items = kind === 'map'
      ? [...input.matchAll(/ACTION: (\w+) to (.+)/g)].map(([, owner, task]) => ({ owner, task }))
      : JSON.parse(input).flat();
    const seen = new Set();
    return JSON.stringify(items.filter((it) => !seen.has(it.owner + it.task) && seen.add(it.owner + it.task)));
  } finally { usage.inFlight--; }
}

// 2. Map with at most `limit` calls in flight; retry a failed chunk once.
let retries = 0;
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]).catch(() => { retries++; return fn(items[i]); });
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

// 3. Reduce. If the partial results are too big for one call, collapse them in
// batches that fit, and repeat until one call can take them all.
async function reduce(partials, budget) {
  let level = partials;
  while (tokens(JSON.stringify(level)) > budget && level.length > 1) {
    const batches = [[]];
    for (const p of level) {
      if (batches.at(-1).length && tokens(JSON.stringify([...batches.at(-1), p])) > budget) batches.push([]);
      batches.at(-1).push(p);
    }
    // Each round must shrink the input, or the loop would never end.
    if (batches.length === level.length) throw new Error('reduce input does not fit and cannot shrink: raise the budget');
    console.log(`collapse: ${level.length} results, ~${tokens(JSON.stringify(level))} tokens > ${budget}: ${batches.length} batches`);
    level = await Promise.all(batches.map((b) => stubModel('reduce', `[${b.join(',')}]`)));
  }
  return stubModel('reduce', `[${level.join(',')}]`);
}

const chunks = chunk(paragraphs, 200);
console.log(`document: ${paragraphs.length} paragraphs, ~${tokens(doc)} tokens; ${chunks.length} chunks of at most 200`);
const partials = await mapLimit(chunks, 3, (c) => stubModel('map', c));
console.log(`map:      ${chunks.length} chunks, at most ${usage.maxInFlight} calls in flight, ${retries} retried`);
const result = JSON.parse(await reduce(partials, 80));
console.log(`reduce:   ${result.length} action items`);
for (const { owner, task } of result) console.log(`  - ${owner}: ${task}`);
console.log(`map-reduce: ${usage.calls} calls, ~${usage.inputTokens} input tokens`);
console.log(`one call:   1 call, ~${tokens(INSTRUCTION + doc)} input tokens`);
```

It prints:

```text
document: 30 paragraphs, ~778 tokens; 5 chunks of at most 200
map:      5 chunks, at most 3 calls in flight, 1 retried
collapse: 5 results, ~95 tokens > 80: 2 batches
reduce:   4 action items
  - Priya: move the billing job to the new queue.
  - Tom: rebuild the search index before Friday.
  - Ana: update the mobile release notes.
  - Li: archive last year's support tickets.
map-reduce: 9 calls, ~1252 input tokens
one call:   1 call, ~794 input tokens
```

What to notice:

- **The cap holds.** Five chunks, but never more than three calls at once. Provider rate limits apply to bursts of parallel calls, so set the cap in code.
- **A failed chunk is retried, not lost.** The chunk with item 2 failed once and was run again. Without the `.catch`, one failure fails the whole run; code that skips failed chunks instead would drop Priya's action item with no error, which is the worst failure for this pattern: a gap nobody sees.
- **The collapse step had to run.** The five partial results came to about 95 tokens, over the 80-token reduce budget, so they were combined in two batches first. With a budget of 60, the collapse cannot shrink the input any further, and the code stops with an error. Without that check, any budget too small for two results to fit in one batch would loop forever.
- **The reduce removes the repeat.** Tom's search-index task appears in two chunks; the reduce keeps one.
- **It used more tokens than one call.** About 1,252 input tokens over nine calls, against about 794 for one call with the whole document. Every call repeats the instruction, the failed call counts, and the collapse and reduce read the map outputs again. Map-reduce buys a bounded call size and parallel work, not a smaller bill ([estimate LLM cost](/learn/effective-ai/estimate-llm-cost)).

## Map-reduce or one long call

If the document fits in the <Term id="context-window">context window</Term>, one call is the simpler choice, and it can see connections across the whole text. Anthropic's "Prompting best practices" page, section "Long context prompting", gives advice for that case, for "large documents or data-rich inputs (20k+ tokens)": "Place your long documents and inputs near the top of your prompt, above your query, instructions, and examples." It adds: "Queries at the end can improve response quality by up to 30 percent in tests, especially with complex, multidocument inputs." It also suggests asking the model "to quote relevant parts of the documents first before carrying out its task."

Fitting in the window is not the same as being read well: [RAG vs long context](/learn/agents/rag-vs-long-context) covers the "lost in the middle" results. Map-reduce avoids the problem by giving every chunk a short prompt of its own, at the cost of every chunk being read without the others.

| | One long call | Map-reduce | RAG |
|---|---|---|---|
| Reads | The whole document, once | Every chunk, separately | Only the passages a search returns |
| Calls | One | One per chunk, plus collapse and reduce | One, plus the search |
| Fits | Documents that fit, questions that need the whole text | Documents too large for one call; tasks done part by part | Questions about a small part of a large or changing corpus |
| Cross-part reasoning | Yes | Only what survives into the map outputs | Only within the passages returned |
| Misses | Details in the middle of a long input | Facts split across chunk boundaries | Passages the search does not find |
| Time | One call, which grows with the input | The slowest chunk, plus the reduce | One search and one call |

Use map-reduce when the task is "for every part, do X, then combine": list every action item, every clause of a type, every error in a log, a summary per section. Use one long call when the answer depends on how parts relate, such as "does section 9 contradict section 2?". Use [RAG](/learn/patterns/rag-vs-agentic-rag) when a question needs only a few passages.

## Design choices that matter

- **Chunk on boundaries.** Splitting mid-sentence or mid-table can cut a fact in two, and then neither half is extracted. Use sections or paragraphs; add a small overlap if items can span a break, and remove the duplicates the overlap creates in the reduce.
- **Ask the map for structure.** A list of objects can be merged, counted and checked by code. A paragraph of prose can only be merged by another model call, which can drop or blur details.
- **Carry the source.** Put the chunk id (or page and section) into every map result. The final answer can then cite where each item came from, and you can check it.
- **Summaries of summaries lose detail.** Each collapse level rewrites what the level below said. Keep levels few: bigger chunks, a bigger reduce budget, or a reduce in code.
- **Check for gaps.** Count the chunks that returned a result. If one is missing after retries, the answer is incomplete, and the output should say so ([retries and timeouts](/learn/patterns/retries-and-timeouts-for-llm-calls)).

## In L2M

You can build the same shape on an L2M workflow canvas with built-in nodes. A **Document Chunker** splits the incoming documents and outputs them as `documents`. By default it splits on paragraph breaks and packs whole paragraphs into chunks of about **Chunk Size** characters (500 when unset); a single paragraph longer than that stays one chunk, so pick **Recursive (Multi-separator)** under **Split Strategy** if your documents have very long paragraphs. It also overlaps chunks by 50 characters (**Chunk Overlap**) unless you set it to 0, so have the reduce remove repeats. A **Loop / ForEach** over `documents` runs an **LLM Call** once per chunk, and a **Merge / Join** in **Collect loop passes** mode gathers every pass's output for a final **LLM Call** that does the reduce ([Loop and Merge](/nodes/core-nodes#loop-and-merge), [Loops](/runtime/templates-and-expressions#loops), [RAG nodes](/nodes/reference/rag)). Two things differ from the code above: the loop runs its passes one after another, not in parallel, and it runs at most **Max Iterations** passes (100 when unset; under the Loop's **More** section). With more chunks than that it runs only the first Max Iterations of them and marks its output `truncated: true` (with `skippedItems`), so check for that flag as part of your gap check; raise the limit, or set **When there are more items** (also under **More**) to **Fail the node** to stop instead.

## Further reading

- [MapReduce: Simplified Data Processing on Large Clusters](https://www.usenix.org/legacy/events/osdi04/tech/full_papers/dean/dean.pdf) (USENIX, OSDI 2004), Dean and Ghemawat
- [Prompting best practices: Long context prompting](https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/claude-prompting-best-practices#long-context-prompting) (Claude Platform docs)
- Related guides: [Parallel LLM calls](/learn/patterns/parallel-llm-calls), [RAG vs long context](/learn/agents/rag-vs-long-context), [Context window vs max output tokens](/learn/effective-ai/context-window-vs-max-output-tokens), [Estimate LLM cost](/learn/effective-ai/estimate-llm-cost), [Prompt chaining](/learn/patterns/prompt-chaining)
