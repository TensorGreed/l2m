---
title: "Parallel LLM calls: sectioning and voting"
sidebarTitle: "Parallel LLM calls"
description: "Run LLM calls side by side: sectioning splits a task into independent parts, voting asks the same question several times. Code, limits and failures."
level: intermediate
related: [ai-orchestration, chain-of-thought, llm-as-judge, rate-limit, temperature]
---

# Parallel LLM calls: sectioning and voting

Parallel LLM calls run several model calls at the same time and combine their results in code. There are two kinds. **Sectioning** splits one task into independent parts, such as reviewing a change for security, tests and naming separately, so each call has one focus and the whole takes about as long as the slowest call. **Voting** asks the same question several times, or through several prompts, and lets a rule, such as a majority, pick the answer, which buys confidence at the price of more calls.

## The pattern

Anthropic's "Building effective agents" describes parallelization as a workflow in which "LLMs can sometimes work simultaneously on a task and have their outputs aggregated programmatically." It names two variations:

- "Sectioning: Breaking a task into independent subtasks run in parallel."
- "Voting: Running the same task multiple times to get diverse outputs."

Its test for when to use it: "Parallelization is effective when the divided subtasks can be parallelized for speed, or when multiple perspectives or attempts are needed for higher confidence results." It adds: "For complex tasks with multiple considerations, LLMs generally perform better when each consideration is handled by a separate LLM call, allowing focused attention on each specific aspect."

Both variations are workflows: your code decides how many calls run, with which prompts, and how the results combine. [Workflows vs agents](/learn/agents/workflows-vs-agents) explains the distinction, and [what is AI orchestration](/learn/patterns/what-is-ai-orchestration) places parallelization among the other patterns.

## Sectioning

Sectioning fits when a task has parts that do not need each other's output. The article's examples include running one model instance on the user's request while another screens it for inappropriate content, and "Automating evals for evaluating LLM performance, where each LLM call evaluates a different aspect of the model's performance on a given prompt."

Two gains are possible. **Speed**: calls that run at the same time take about as long as the slowest one, not the sum of all of them. **Focus**: each prompt carries one concern, so you can write, test and change it alone. The second gain does not need concurrency at all; it comes from splitting the prompt.

If a part needs another part's output, it is not sectioning; it is a [prompt chain](/learn/patterns/prompt-chaining). If a part's result decides which other parts run, that is [routing](/learn/patterns/llm-routing).

## Voting

Voting runs the same task several times and combines the answers. The article's examples are code review, "where several different prompts review and flag the code if they find a problem", and judging whether content is inappropriate, "with multiple prompts evaluating different aspects or requiring different vote thresholds to balance false positives and negatives."

Self-consistency (Wang et al., arXiv 2203.11171, published at ICLR 2023) studies voting over chain-of-thought answers. With <Term id="chain-of-thought">chain-of-thought</Term> prompting, it "first samples a diverse set of reasoning paths instead of only taking the greedy one, and then selects the most consistent answer by marginalizing out the sampled reasoning paths." In practice that is a majority vote over the final answers: the paper reports that taking the "unweighted sum", a majority vote, "yields a very similar accuracy" to weighting each answer by its probability.

The paper is also clear about the limits:

- **Answers must be comparable.** It "can be applied only to problems where the final answer is from a fixed answer set", such as a number or a label, though the authors suggest it could extend to open text "if a good metric of consistency can be defined between multiple generations".
- **It costs more.** "One limitation of self-consistency is that it incurs more computation cost." The authors suggest trying "a small number of paths (e.g., 5 or 10) as a starting point", since "in most cases the performance saturates quickly".

Votes only help if the answers can differ. Self-consistency samples with randomness turned on. Some provider APIs no longer accept a temperature setting at all, so diversity has to come from their default sampling or from different prompts, as in the article's code review example; see [temperature vs top-p](/learn/effective-ai/temperature-vs-top-p).

## Both, in code

The file below runs a sectioned review and a five-vote check against a stub model that takes 100 ms per call. It is plain JavaScript for Node.js 24, with no packages, no key and no network. The stub returns fixed replies, and one of its calls fails on purpose, so the output shows the control flow, not any real model's judgement.

```js
// parallel.mjs: sectioning and voting with a stub model that takes 100 ms per call.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rounded = (ms) => `${Math.round(ms / 100) * 100} ms`;

// Stub model: fixed replies keyed by prompt, so the run is the same every time.
const REPLIES = {
  'security': 'FLAG: user input reaches the SQL string',
  'tests': 'OK: new branch is covered',
  'naming': null, // this call fails, to show a partial result
  'vote-1': 'ALLOW', 'vote-2': 'BLOCK', 'vote-3': 'ALLOW', 'vote-4': 'ALLOW', 'vote-5': 'ALLOW'
};
async function callModel(key) {
  await sleep(100);
  if (REPLIES[key] == null) throw new Error(`model call for "${key}" failed`);
  return REPLIES[key];
}

// Run fn over items with at most `limit` calls in flight (provider rate limits).
async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]).then(
        (value) => ({ status: 'fulfilled', value }),
        (reason) => ({ status: 'rejected', reason: reason.message })
      );
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

// 1. Sectioning: three independent reviews of one change.
const aspects = ['security', 'tests', 'naming'];
let t = performance.now();
for (const a of aspects) await callModel(a).catch(() => {});
console.log('one after another:', rounded(performance.now() - t));

t = performance.now();
const reviews = await mapLimit(aspects, 3, callModel);
console.log('side by side:     ', rounded(performance.now() - t));
reviews.forEach((r, i) => console.log(`  ${aspects[i].padEnd(8)} ${r.status === 'fulfilled' ? r.value : 'MISSING (' + r.reason + ')'}`));
const flagged = reviews.some((r) => r.status === 'fulfilled' && r.value.startsWith('FLAG'));
const complete = reviews.every((r) => r.status === 'fulfilled');
console.log(`  verdict: ${flagged ? 'changes requested' : 'approve'}${complete ? '' : ' (incomplete review)'}`);

// 2. Voting: the same question five times, then a rule decides.
const votes = (await mapLimit(['vote-1', 'vote-2', 'vote-3', 'vote-4', 'vote-5'], 2, callModel))
  .map((r) => r.value);
const tally = Object.groupBy(votes, (v) => v);
const counts = Object.fromEntries(Object.entries(tally).map(([k, v]) => [k, v.length]));
console.log('\nvotes:', votes.join(' '), JSON.stringify(counts));
const [top, second] = Object.entries(counts).sort((a, b) => b[1] - a[1]);
console.log('majority:       ', second && top[1] === second[1] ? 'tie, send to a person' : top[0]);
console.log('block if any 1: ', votes.includes('BLOCK') ? 'BLOCK' : 'ALLOW');
```

Save it as `parallel.mjs` and run `node parallel.mjs`. It prints:

```text
one after another: 300 ms
side by side:      100 ms
  security FLAG: user input reaches the SQL string
  tests    OK: new branch is covered
  naming   MISSING (model call for "naming" failed)
  verdict: changes requested (incomplete review)

votes: ALLOW BLOCK ALLOW ALLOW ALLOW {"ALLOW":4,"BLOCK":1}
majority:        ALLOW
block if any 1:  BLOCK
```

What to notice:

- **Side by side takes one call's time.** Three 100 ms calls take 300 ms in turn and 100 ms together. With real models, the slowest call sets the time.
- **A failed part is reported, not hidden.** `mapLimit` records each call as fulfilled or rejected, the same shape `Promise.allSettled` gives, so the naming review shows as missing and the verdict says the review was incomplete. With `Promise.all`, one failure would have thrown away the two answers that worked.
- **The concurrency cap is explicit.** The votes run at most two at a time. Provider APIs set rate limits, so a burst of parallel calls can be refused; cap it in code instead of finding out from errors.
- **The rule decides, not the votes.** Four of five votes say ALLOW, so a majority allows. A stricter rule, "block if any vote says block", blocks. That is the article's point about vote thresholds: choose the rule from the cost of a false allow and a false block.
- **Ties need a policy.** With an even number of votes, or more than two answers, the top two can tie. The code sends a tie to a person instead of picking one silently.

## Practical limits

- **Cost multiplies.** Five votes cost five calls. Sectioning into three parts costs three calls, each with its own copy of any shared context. Measure whether the extra calls change outcomes before you keep them ([LLM cost control](/learn/operations/llm-cost-control)).
- **Set a timeout per call.** One slow call holds up the result. Give each call a deadline, for example with an `AbortSignal.timeout()`, and decide whether a missing part fails the whole or is reported as missing.
- **Combine in code where you can.** A count, a "flag if any", a merge of fields: code does it the same way every time. If you need a model to merge free text, that is one more step after the parallel ones, and it can be wrong like any other call.
- **Keep parts independent in fact, not only in name.** Two reviewers that both rewrite the same file will conflict when you merge. Give each part an output you can combine without guessing.
- **Votes from one model share its blind spots.** Five samples of one model can agree on the same wrong answer. Self-consistency improved accuracy in the paper's experiments; it does not make an answer correct.

## Parallel calls, parallel tool calls and multiple agents

- **Parallel LLM calls** (this guide) are a workflow: your code fans out and combines.
- **Parallel tool calls** happen inside one agent: the model asks for several tools in one turn, and the runtime may run them together. The model, not your code, decides what runs.
- **Multiple agents** each run their own loop, and a supervisor may delegate to several. See [single agent vs multi-agent](/learn/patterns/single-agent-vs-multi-agent) and [supervisor and workers](/learn/agents/supervisor-and-workers).

An <Term id="llm-as-judge">LLM-as-judge</Term> with several judges is voting applied to grading; [LLM-as-judge vs deterministic checks](/learn/testing/llm-as-judge-vs-deterministic-checks) covers when to use one.

## In L2M

In an L2M workflow, you build the shape with branches: connect one node to several model steps, each with its own prompt, and bring them together with a **Merge / Join** node (`append`, `combine_by_key` or `choose_branch`). The engine runs a workflow's nodes one at a time, in an order the connections allow, so the branches give you sectioning or voting for focus and for the combined result, not for speed ([workflows vs agents](/learn/agents/workflows-vs-agents#workflows-and-agents-in-l2m), [core nodes](/nodes/core-nodes)). Put the vote rule, such as "block if any", in an **IF** or **Switch** after the merge.

## Further reading

- [Building effective agents](https://www.anthropic.com/engineering/building-effective-agents) (Anthropic engineering): parallelization, sectioning and voting
- [Self-Consistency Improves Chain of Thought Reasoning in Language Models](https://arxiv.org/abs/2203.11171) (arXiv), Wang et al., ICLR 2023
- [Promise.allSettled()](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Promise/allSettled) and [AbortSignal.timeout()](https://developer.mozilla.org/en-US/docs/Web/API/AbortSignal/timeout_static) (MDN)
- Related guides: [Prompt chaining](/learn/patterns/prompt-chaining), [LLM routing](/learn/patterns/llm-routing), [Chain-of-thought prompting](/learn/effective-ai/chain-of-thought-prompting), [Supervisor and workers](/learn/agents/supervisor-and-workers), [Human in the loop](/learn/agents/human-in-the-loop), [Map-reduce over documents](/learn/patterns/map-reduce-over-documents)
