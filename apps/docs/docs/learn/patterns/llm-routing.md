---
title: "LLM routing: send each request to the right path"
sidebarTitle: "LLM routing"
description: "LLM routing classifies each request and sends it down its own path, or to a cheaper or stronger model. How to build a router, check it and measure it."
level: intermediate
related: [ai-orchestration, prompt-chaining, structured-output, workflow-dag, llm-gateway]
---

# LLM routing

Routing classifies an input and sends it to the path built for that kind of input: a refund flow, a technical-support prompt, a small model or a large one. The classifier can be a rule, a model call or a trained router, and its answer is checked like any other model output, with a fallback for labels you never defined and for answers it is unsure of. Routing pays off when inputs fall into distinct groups that need different handling, and when you can tell the groups apart reliably.

## The pattern

Anthropic's "Building effective agents" lists routing as one of its workflow patterns: "Routing classifies an input and directs it to a specialized followup task." It gives the reason in the next sentences: routing "allows for separation of concerns, and building more specialized prompts", and "Without this workflow, optimizing for one kind of input can hurt performance on other inputs."

Its test for when to use it has two conditions. Routing "works well for complex tasks where there are distinct categories that are better handled separately, and where classification can be handled accurately, either by an LLM or a more traditional classification model/algorithm." Both matter: distinct categories, and a classifier you can trust.

The article gives two examples, one routing by task and one by difficulty:

- **Routing by task.** "Directing different types of customer service queries (general questions, refund requests, technical support) into different downstream processes, prompts, and tools." Each path has its own prompt, tools and checks.
- **Routing by difficulty.** "Routing easy/common questions to smaller, cost-efficient models" and hard or unusual ones to more capable models. Every path does the same job; only the model changes.

Like a [prompt chain](/learn/patterns/prompt-chaining), a router is a workflow, not an agent: you write the paths in advance, and the classifier only picks among them. [Workflows vs agents](/learn/agents/workflows-vs-agents) explains that line.

## Routing by difficulty: a score and a threshold

The RouteLLM paper (Ong et al., 2024, arXiv 2406.18665) studies the second kind with two models, a strong one and a weak one. It splits the router into two parts. What the paper calls the win prediction model estimates the probability that the strong model will outperform the weak one on a given query. A cost threshold, α, turns that probability into a decision. In the paper's words, "a higher value of α enforces stricter cost constraints by favoring weak models more often, while a lower α biases toward higher-quality (but more expensive) strong models."

The paper trains the win prediction model on human preference data, with data augmentation, and compares four ways to build it: similarity-weighted ranking, matrix factorization, a BERT classifier and a causal LLM classifier. Its abstract reports that the approach "significantly reduces costs-by over 2 times in certain cases-without compromising the quality of responses", on the benchmarks and model pair it tested.

The paper also separates routing from a related idea, the cascade, which asks models one after another until an answer looks reliable. Its related-work section says such methods "rely on multiple LLM queries, which can increase latency", while its own approach "routes each query to a single LLM". A router decides before any answer exists; a cascade decides after seeing one.

## A router in code

The file below routes support messages by task, with a rule first, a classifier second and a fallback for anything doubtful. Then it routes questions by difficulty with one threshold, in the RouteLLM style. It is plain JavaScript for Node.js 24, with no packages, no key and no network. Both classifiers are stubs with fixed rules and fixed scores, so the output shows the control flow, not the accuracy of any real model.

```js
// router.mjs: route support messages to a path, and questions to a model tier.
// Stub classifiers stand in for real models, so this runs offline with no key.

const ROUTES = {
  refund:    { path: 'refund-flow',  model: 'small' },
  technical: { path: 'tech-support', model: 'large' },
  general:   { path: 'faq-answer',   model: 'small' }
};
const FALLBACK = { path: 'human-queue', model: null };

// Stub classifier: returns JSON text, as a model asked for JSON would.
async function classify(text) {
  const t = text.toLowerCase();
  if (/refund|money back|charged twice/.test(t)) return '{"label":"refund","confidence":0.92}';
  if (/error|crash|won't start|500/.test(t)) return '{"label":"technical","confidence":0.88}';
  if (/hours|price|where/.test(t)) return '{"label":"general","confidence":0.81}';
  if (/invoice/.test(t)) return '{"label":"billing","confidence":0.7}'; // a label we never defined
  return '{"label":"general","confidence":0.41}';
}

function parse(raw) {
  try {
    const { label, confidence } = JSON.parse(raw);
    return label in ROUTES && typeof confidence === 'number' ? { label, confidence } : null;
  } catch { return null; }
}

async function route(text) {
  // 1. A rule that code can decide costs no model call.
  if (/^\/status\b/.test(text)) return { path: 'status-page', model: null, by: 'rule' };
  // 2. The classifier, checked like any other model output.
  const result = parse(await classify(text));
  if (!result) return { ...FALLBACK, by: 'unknown label' };
  if (result.confidence < 0.6) return { ...FALLBACK, by: `low confidence ${result.confidence}` };
  return { ...ROUTES[result.label], by: `${result.label} ${result.confidence}` };
}

for (const msg of [
  '/status',
  'I was charged twice for order 1182',
  'The app shows error 500 on login',
  'What are your opening hours?',
  'Can you resend my invoice?',
  'Hmm, not sure who to ask about this'
]) {
  const r = await route(msg);
  console.log(`${msg.padEnd(38)} -> ${r.path.padEnd(12)} model=${String(r.model).padEnd(5)} (${r.by})`);
}

// Model-tier routing: a score per query, and one threshold that sets the trade-off.
// Stub score: the predicted chance that the large model answers better than the small one.
const queries = [
  ['Translate "thank you" into French', 0.08],
  ['Summarise this 3-line email', 0.15],
  ['Write a regex for UK postcodes', 0.45],
  ['Explain why this SQL deadlocks', 0.62],
  ['Prove the loop invariant of this sort', 0.81],
  ['Plan a migration of 40 services to a new queue', 0.9]
];
console.log('\nthreshold  sent to large');
for (const threshold of [0.3, 0.5, 0.7]) {
  const large = queries.filter(([, p]) => p >= threshold).length;
  console.log(`${threshold.toFixed(1).padEnd(10)} ${large} of ${queries.length}`);
}
```

Save it as `router.mjs` and run `node router.mjs`. It prints:

```text
/status                                -> status-page  model=null  (rule)
I was charged twice for order 1182     -> refund-flow  model=small (refund 0.92)
The app shows error 500 on login       -> tech-support model=large (technical 0.88)
What are your opening hours?           -> faq-answer   model=small (general 0.81)
Can you resend my invoice?             -> human-queue  model=null  (unknown label)
Hmm, not sure who to ask about this    -> human-queue  model=null  (low confidence 0.41)

threshold  sent to large
0.3        4 of 6
0.5        3 of 6
0.7        2 of 6
```

What to notice:

- **A rule costs nothing.** `/status` never reaches the classifier. Use code for what code can decide.
- **The classifier's answer is parsed and checked.** It must be JSON, the label must be one of the routes you defined, and the confidence must be a number. "Resend my invoice" comes back as `billing`, a label with no route, so it goes to the fallback instead of failing somewhere downstream.
- **Low confidence goes to a person.** The last message scores 0.41, under the 0.6 cut-off. A model's own confidence number is only a signal; check on labelled examples whether it separates right answers from wrong ones before you set a cut-off.
- **The route names its reason.** Each decision carries `by`, which is what you log and later count.
- **One number sets the trade-off.** Raising the threshold from 0.3 to 0.7 sends 2 questions of 6 to the large model instead of 4. Pick the threshold on labelled data, not by feel.

## Choosing the classifier

| Classifier | What it needs | Fits when |
|---|---|---|
| Rules in code | Patterns you can write down | Commands, ids, fixed keywords |
| A model call that returns a label | A prompt listing the labels, and a check on the output | Categories are clear to a person reading the request |
| Similarity to labelled examples | <Term id="embedding">Embeddings</Term> of example requests per route | You have examples but no crisp rule |
| A trained router | Preference or outcome data | Routing by difficulty at scale, as in RouteLLM |

Ask a model classifier for one label from a closed list, in a format you parse, and say what to answer when nothing fits ([JSON mode vs structured outputs](/learn/effective-ai/json-mode-vs-structured-outputs)). Keep the label set small and the definitions far apart: two routes that a person would struggle to tell apart will confuse a model too.

## Measuring a router

A router is a classifier, so test it as one. Build a set of real requests with the route each should take, run the router over it, and count the mistakes per pair of routes. Not every mistake costs the same: sending a refund request to the FAQ path can lose a customer; sending a FAQ to the refund path costs a few extra steps. Weigh the counts by what each mistake costs.

Rerun the set whenever the classifier's prompt, model or threshold changes, and keep logging the route and its reason in production so you can see new kinds of requests arrive in the fallback. [Evals vs unit tests](/learn/testing/evals-vs-unit-tests) and [regression testing for agents](/learn/testing/regression-testing-agents) cover how to keep such a set.

## How routers fail

- **A wrong route is a confident wrong answer.** The downstream path does its job well on the wrong problem. Put checks at the end of each path, not only at the router.
- **New kinds of input.** Requests that fit no route get forced into the nearest one, unless you give the classifier a way to say "none" and route that to a fallback.
- **The user writes the input.** The text being classified decides the path, so a user can word a request to reach a path they should not. Never let the route alone grant access: the refund path still checks that the order belongs to the caller. See [prompt injection](/learn/security/prompt-injection).
- **Drift.** A change of classifier model or prompt shifts the boundaries between routes. Your labelled set catches it; production logs show it.

## Routing next to other patterns

- **Prompt chaining** runs fixed steps in order for every input; routing picks which fixed steps to run. A route is often a chain.
- **An agent** chooses its next action at every step. A router chooses once, at the start. Routing in front of an agent can keep simple requests on a short, cheap path and send only open-ended ones to the agent.
- **Parallel calls** run several paths at once and combine them; routing runs one ([parallel LLM calls](/learn/patterns/parallel-llm-calls)).
- **Routes in an LLM gateway** map the model name a caller asks for to a provider and an upstream model; see [LLM gateway vs MCP gateway](/learn/operations/llm-gateway-vs-mcp-gateway). They pick where a call goes, not what happens to the request.

## Routing in L2M

In an L2M workflow, a router is a classifying step followed by a branch:

- **Text Classifier** asks the model to pick exactly one of the categories in **Categories (comma-separated)** (or several, with **Multi-label (allow multiple categories)** on) and to answer in JSON. Its output `classification` holds the parsed answer, so a later step can read <span v-pre>`{{classification.category}}`</span>. If the reply is not JSON, `classification` keeps the raw text, that path renders empty, and the request falls through to the Switch's default branch (with **Strict templates** on, the Switch fails instead). An **LLM Call** with your own prompt works too; read its reply with <span v-pre>`{{answer}}`</span>.
- **Switch** renders the template you put in **Switch Evaluation Value**, compares the text with each case's value after trimming spaces, and takes the first case that matches exactly. When none matches, it takes the default branch. A new Switch starts with an empty value and no cases, so you fill in both. Steps on branches not taken are skipped ([core nodes](/nodes/core-nodes)).

For the support example, list `refund, technical, general` in the Text Classifier's **Categories**, set the Switch's **Switch Evaluation Value** to <span v-pre>`{{classification.category}}`</span> (after an LLM Call, <span v-pre>`{{answer}}`</span>), and add one case per label with the label as its value. Connect each case to its path and the default branch to the fallback, as in the code above: because the match is exact, a label you never listed, or a differently capitalised one, goes to the default. The [utility node reference](/nodes/reference/utility) lists the Switch's fields.

## Further reading

- [Building effective agents](https://www.anthropic.com/engineering/building-effective-agents) (Anthropic engineering): routing and the other workflow patterns
- [RouteLLM: Learning to Route LLMs with Preference Data](https://arxiv.org/abs/2406.18665) (arXiv), Ong et al., 2024
- Related guides: [Prompt chaining](/learn/patterns/prompt-chaining), [Parallel LLM calls](/learn/patterns/parallel-llm-calls), [Workflows vs agents](/learn/agents/workflows-vs-agents), [Supervisor and workers](/learn/agents/supervisor-and-workers), [Human in the loop](/learn/agents/human-in-the-loop), [LLM cost control](/learn/operations/llm-cost-control), [Small vs large language models](/learn/effective-ai/small-vs-large-language-models)
