---
title: "Evaluator-optimizer loop: generate, review, revise"
sidebarTitle: "Evaluator-optimizer loop"
description: "In an evaluator-optimizer loop one call drafts, another reviews it against clear criteria, and the draft is revised until it passes or a stop rule ends it."
level: intermediate
about: ai-orchestration
related: [ai-orchestration, llm-as-judge, eval, max-iterations, prompt-chaining]
---

# The evaluator-optimizer loop

In an evaluator-optimizer loop, one model call writes a draft, a second call (or plain code) reviews it against stated criteria and returns specific feedback, and the first call revises the draft with that feedback. The loop repeats until the draft passes, a round limit is reached, or the reviews stop improving. It fits tasks where you can say clearly what "good" means and where feedback measurably improves the output. Each round adds a review and a revision, often two model calls, and the loop is only as good as its evaluator.

## The pattern

Anthropic's "Building effective agents" (published 19 December 2024) describes it in one sentence: "In the evaluator-optimizer workflow, one LLM call generates a response while another provides evaluation and feedback in a loop."

Its test for when to use it: "This workflow is particularly effective when we have clear evaluation criteria, and when iterative refinement provides measurable value." It names two signs of a good fit: "first, that LLM responses can be demonstrably improved when a human articulates their feedback; and second, that the LLM can provide such feedback." Its examples are literary translation, "where there are nuances that the translator LLM might not capture initially, but where an evaluator LLM can provide useful critiques", and complex search tasks "where the evaluator decides whether further searches are warranted."

A run has three parts:

1. **Generate.** The optimizer writes a first draft from the task.
2. **Evaluate.** The evaluator checks the draft against the criteria and returns a verdict (pass or not), a score if you want one, and feedback that names what to change.
3. **Revise.** The optimizer gets the task, its last draft and the feedback, and writes a new draft. Back to step 2.

Like [prompt chaining](/learn/patterns/prompt-chaining), this is a workflow: your code runs the loop and decides when it ends ([workflows vs agents](/learn/agents/workflows-vs-agents)). The difference is that the chain runs a fixed list of steps once, while this loop repeats the same two steps a number of times that depends on the reviews.

## What the Self-Refine paper measured

Madaan et al., "Self-Refine: Iterative Refinement with Self-Feedback" (arXiv 2303.17651, 2023), studied a version of this loop in which one model does all three jobs: it "uses a single LLM as the generator, refiner, and feedback provider", guided by few-shot prompts, with no extra training. The loop repeats "either for a specified number of iterations or until M determines that no further refinement is necessary" (M is the model). In the experiments, the iterations ran "up to a maximum of 4 iterations".

The authors tested 7 tasks, from dialogue responses and code optimisation to maths reasoning, with GPT-3.5, ChatGPT and GPT-4. The abstract reports that outputs "are preferred by humans and automatic metrics over those generated with the same LLM using conventional one-step generation, improving by ~20% absolute on average in task performance." The details matter more than the average:

- **Gains were uneven.** In the paper's Table 1, maths reasoning barely moved (GPT-4: 92.9 to 93.1). The authors trace this to "the inability to accurately identify whether there is any error"; ChatGPT's feedback said "everything looks good" for 94% of instances. With an external signal that says when the answer is wrong (Appendix H.1), the maths gains were larger.
- **Specific feedback beat generic feedback.** On sentiment reversal with ChatGPT, the score was 43.2 with the loop's specific feedback, 31.2 with generic feedback ("Improve the efficiency of the code" is the paper's example of generic feedback, for another task), and 0 with no feedback at all.
- **Returns diminish.** "the marginal improvement naturally decreases with more iterations."
- **Quality can go down.** In tasks with several criteria, "the output quality can vary during iteration with improvement in one aspect but decline in another aspect."
- **Weaker models struggled.** Vicuna-13B "struggles significantly with the refinement process": it could not consistently produce feedback in the required format, and even when given feedback it "often failed to adhere to the prompts for refinement", repeating its output or producing a hallucinated conversation.

These are results for those models on those tasks in 2023, not a promise for yours. What carries over is the shape of the evidence: the loop helps when the feedback can find real problems and say how to fix them, and it does little when the reviewer cannot tell a good draft from a bad one.

## The loop in code

The file below is a release-note writer with a four-point review. It is plain JavaScript for Node.js 24, with no packages, no key and no network. Both "models" are stubs: the generator fixes at most two issues per round from a fixed list, and the evaluator is code. A real evaluator could be a model returning the same shape (`pass`, `score`, `issues`); the code around the stubs, and above all the stop rules, is what this page is about. Run it with `node refine.mjs`.

```js
// refine.mjs: an evaluator-optimizer loop with stub models and three stop rules.
// No SDK, no network, no key. The stubs stand in for real model calls.

const task = {
  ticket: 'PAY-482',
  change: 'card payments are retried once when the bank times out',
  rules: 'One line, at most 80 characters, starts with the ticket id, no "simply" or "just", no "we".'
};

// Stub generator. A real one is a model call that gets the task, the last draft
// and the evaluator's feedback. This stub fixes at most two issues per round,
// and only the kinds of issue it knows.
function makeGenerator(knows) {
  return async function generate(task, last) {
    if (!last) return 'We simply made card payments better: they are retried once if the bank times out';
    let draft = last.draft;
    for (const { check } of last.issues.filter((i) => knows.includes(i.check)).slice(0, 2)) {
      if (check === 'ticket') draft = `${task.ticket}: ${draft}`;
      if (check === 'filler') draft = draft.replace(/\b(simply|just) /gi, '');
      if (check === 'voice') draft = draft.replace(/We made card payments better: they are/, 'Card payments are');
      if (check === 'length') draft = `${task.ticket}: card payments retry once on a bank timeout`;
    }
    return draft;
  };
}

// Stub evaluator. Code checks what code can check; a model evaluator would judge
// the rest (tone, accuracy) and return the same shape: pass, score, issues.
async function evaluate(task, draft) {
  const checks = [
    { check: 'ticket', ok: draft.startsWith(`${task.ticket}:`), fix: `start with "${task.ticket}:"` },
    { check: 'filler', ok: !/\b(simply|just)\b/i.test(draft), fix: 'remove "simply" and "just"' },
    { check: 'voice', ok: !/\bwe\b/i.test(draft), fix: 'describe the change, not the team ("we")' },
    { check: 'length', ok: draft.length <= 80, fix: `cut to 80 characters (now ${draft.length})` }
  ];
  const issues = checks.filter((c) => !c.ok).map(({ check, fix }) => ({ check, fix }));
  return { pass: issues.length === 0, score: checks.length - issues.length, issues };
}

// The loop. Stops on a pass, after maxRounds evaluations, or when the score has
// not improved for `patience` rounds. Returns the best draft seen, not the last.
async function refine({ task, generate, evaluate, maxRounds = 4, patience = 1 }) {
  let draft = await generate(task, null);
  let drafts = 1;
  let best = null;
  let stale = 0;
  for (let round = 1; ; round++) {
    const review = await evaluate(task, draft);
    console.log(`  round ${round}  score ${review.score}/4  ${review.pass ? 'PASS' : review.issues.map((i) => i.check).join(', ')}`);
    if (!best || review.score > best.review.score) { best = { draft, review }; stale = 0; } else stale++;
    const stop = review.pass ? 'pass'
      : stale >= patience ? 'no improvement'
      : round >= maxRounds ? 'max rounds'
      : null;
    if (stop) return { stop, rounds: round, drafts, ...best };
    draft = await generate(task, { draft, issues: review.issues });
    drafts++;
  }
}

const runs = [
  ['generator that knows every fix', ['ticket', 'filler', 'voice', 'length']],
  ['generator that cannot fix voice or length', ['ticket', 'filler']]
];
for (const [name, knows] of runs) {
  console.log(`${name}:`);
  const result = await refine({ task, generate: makeGenerator(knows), evaluate });
  console.log(`  stopped: ${result.stop} after ${result.rounds} reviews and ${result.drafts} drafts`);
  console.log(`  best:    "${result.draft}" (${result.draft.length} chars)`);
  if (!result.review.pass) console.log(`  open:    ${result.review.issues.map((i) => i.fix).join('; ')}`);
}
```

It prints:

```text
generator that knows every fix:
  round 1  score 1/4  ticket, filler, voice
  round 2  score 2/4  voice, length
  round 3  score 4/4  PASS
  stopped: pass after 3 reviews and 3 drafts
  best:    "PAY-482: card payments retry once on a bank timeout" (51 chars)
generator that cannot fix voice or length:
  round 1  score 1/4  ticket, filler, voice
  round 2  score 2/4  voice, length
  round 3  score 2/4  voice, length
  stopped: no improvement after 3 reviews and 3 drafts
  best:    "PAY-482: We made card payments better: they are retried once if the bank times out" (82 chars)
  open:    describe the change, not the team ("we"); cut to 80 characters (now 82)
```

What to notice:

- **Three stop rules, checked every round.** The loop ends on a pass, when the score has not gone up for `patience` rounds, or after `maxRounds` reviews. The second generator cannot fix two of the issues, so round 3 scores the same as round 2 and the loop stops instead of spending a fourth round (one more draft and one more review). Without the no-improvement rule it would have run to the round limit.
- **One fix can break another check.** In round 2, adding the ticket id (9 characters) outweighed removing "simply", and the draft grew from 80 to 82 characters, so the length check that passed in round 1 failed. That is the paper's "improvement in one aspect but decline in another aspect", in miniature.
- **Keep the best draft, not the last.** `refine` keeps the highest-scoring draft it has seen. When a round makes things worse, the earlier draft is still there. The Self-Refine authors do the same for tasks with several criteria, scoring each draft and selecting the output from those scores.
- **Feedback names the fix.** Each issue says what to change ("cut to 80 characters (now 82)"), not only that something is wrong. The paper's ablation is the reason to do this.
- **A failed loop is reported.** The second run ends with the open issues listed, so a caller can send the draft to a person ([human in the loop](/learn/agents/human-in-the-loop)) instead of shipping it.

## Choosing the evaluator

The evaluator decides what the loop optimises, so build it first.

- **Code for what code can check.** Length, format, required fields, a schema, a test suite that passes, a link that resolves: a program gives the same verdict every time. [LLM-as-judge vs deterministic checks](/learn/testing/llm-as-judge-vs-deterministic-checks) covers how far this goes.
- **A model for what code cannot.** Tone, faithfulness to a source, whether a translation keeps a nuance. Give the <Term id="llm-as-judge">LLM judge</Term> a written rubric and ask for a verdict plus specific, actionable feedback in a fixed format, so your code can read it.
- **External signals beat self-assessment where you have them.** Running the tests, executing the query, checking the cited passage exists: the Self-Refine maths result shows what happens when the reviewer has to guess.
- **Test the evaluator itself.** Run it on drafts you have already labelled good and bad. An evaluator that passes bad drafts ends the loop early; one that fails good drafts never lets the loop pass, so every loop ends on a limit and costs every round. [Agent evals](/learn/testing/agent-evals) covers building such a labelled set.

## How it fails

- **A lenient reviewer.** If the evaluator says "looks good" to a flawed draft, the loop stops at round 1 with the flaw. This is the maths case above.
- **Vague feedback.** "Make it better" gives the optimizer nothing to act on, and the drafts drift instead of converging.
- **No stop rule, or only a large one.** Each round adds a review and a revision, and the rounds run one after another, so latency adds up. Set a round limit and a no-improvement rule, and log why each loop stopped. For the agent version of this problem, see <Term id="max-iterations">max iterations</Term> and [agent stuck in a tool loop](/learn/troubleshooting/agent-stuck-in-tool-loop).
- **Oscillation.** Fixing A breaks B, fixing B breaks A. The no-improvement rule stops this before the limit, and the best-so-far rule returns the best draft seen instead of whichever one the oscillation ended on.
- **Optimising the check, not the goal.** The loop makes drafts pass the evaluator. If the criteria miss something that matters, the loop will not find it. Review a sample of passing outputs by hand from time to time.
- **A model that cannot revise.** As with Vicuna-13B in the paper, a model that ignores or misreads the feedback repeats itself. The no-improvement rule catches this; a stronger optimizer fixes it.

## Evaluator-optimizer and nearby patterns

| | Evaluator-optimizer | Voting | Retry |
|---|---|---|---|
| Calls | Sequential: draft, review, revise | In parallel, then combined | The same call again |
| What changes between calls | The draft, using feedback | Nothing; diversity comes from sampling or prompts | Nothing |
| What it fixes | Drafts a reviewer can improve | Uncertainty in one answer | Transient errors |
| Stop rule | Pass, no improvement, round limit | Fixed number of votes | Attempt limit, deadline |

[Parallel LLM calls](/learn/patterns/parallel-llm-calls) covers voting, and [retries and timeouts](/learn/patterns/retries-and-timeouts-for-llm-calls) covers retries. The [orchestrator-workers pattern](/learn/patterns/orchestrator-workers-pattern) can use an evaluator too: the orchestrator reviews the workers' results and decides whether another round is needed.

## When to use it

Use the loop when all of these hold:

- You can write the criteria down, and ideally check most of them in code.
- A reviewer, human or model, can point to specific fixes in a weak draft.
- A better output is worth the extra calls and the extra latency.

Skip it when one well-written prompt already passes your checks, when the criteria are vague, or when the task needs a fact the model does not have; no amount of review adds missing knowledge (for that, see [RAG vs agentic RAG](/learn/patterns/rag-vs-agentic-rag)). Measure first: run the single call and the loop on the same test cases and compare pass rates and cost ([estimate LLM cost](/learn/effective-ai/estimate-llm-cost)).

## Further reading

- [Building effective agents](https://www.anthropic.com/engineering/building-effective-agents) (Anthropic engineering): the evaluator-optimizer workflow
- [Self-Refine: Iterative Refinement with Self-Feedback](https://arxiv.org/abs/2303.17651) (arXiv), Madaan et al., 2023
- Related guides: [Prompt chaining](/learn/patterns/prompt-chaining), [Parallel LLM calls](/learn/patterns/parallel-llm-calls), [LLM-as-judge vs deterministic checks](/learn/testing/llm-as-judge-vs-deterministic-checks), [Agent evals](/learn/testing/agent-evals), [Human in the loop](/learn/agents/human-in-the-loop)
