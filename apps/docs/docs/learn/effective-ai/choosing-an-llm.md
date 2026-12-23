---
title: "How to choose an LLM: a decision guide"
sidebarTitle: "Choosing an LLM"
description: "Choose an LLM by hard constraints and your own test set, not a leaderboard: hosting, context, tools, latency and price, then the cheapest that passes."
level: beginner
about: eval
related: [eval, golden-set, context-window, structured-output, reasoning-model, token-llm]
---

# How to choose an LLM

Choose a model in two passes. First, drop every model that breaks a hard constraint: where it may run and your data may go, the context and output it must handle, and features your code needs, such as structured output and tool calling. Then run the models that are left on a small test set built from your own inputs, and pick the cheapest one that passes at a latency you can accept. Leaderboards help with the shortlist; your test set decides.

This page is a method, not a ranking. Model names, limits and prices below are examples read from each provider's own pages on 23 December 2026, and they change.

## Start from the task, not a leaderboard

A benchmark score shows how a model did on someone else's tasks. HELM, the Holistic Evaluation of Language Models from Stanford's Center for Research on Foundation Models, is a careful one: its site describes it as "a living benchmark for transparency in language models", and its November 2022 launch post says: "For each of our 16 core scenarios, we measure 7 metrics (accuracy, calibration, robustness, fairness, bias, toxicity, and efficiency)." One headline number hides which of these your task needs.

The providers agree. Anthropic's "Choosing the right model" page makes it step 1 of deciding whether to change models: "Create benchmark tests specific to your use case. Having a good evaluation set is the most important step in the process." OpenAI's model selection guide says: "Treat the guidance on this page as a starting point", and advises you to "keep the lightest setting that meets your quality bar."

## The criteria

| Criterion | The question to ask | Constraint or trade-off |
|---|---|---|
| Hosting and data residency | Where may the model run, and where may prompts and outputs be processed? | Constraint |
| Context window | Does your longest realistic input fit, with room for the answer? | Constraint |
| Output limit | Can it write your longest answer, reasoning included? | Constraint |
| Structured output and tools | Does it support the features your code relies on, on the API you call? | Constraint |
| Modalities | Does it read the inputs you have: images, audio, PDFs? | Constraint |
| Task quality | Does it pass your test set? | The deciding test |
| Latency | How long until the first token and the full answer? | Trade-off |
| Price | What does one task cost, with retries and reasoning? | Trade-off |
| Lifecycle | Can you pin a version, and how long will it be served? | Constraint for long-lived systems |
| Open weights or hosted | Must prompts stay on hardware you run? | Constraint or trade-off |

**Hosting and data residency.** As of 23 December 2026, OpenAI's page for GPT-6 Luna says "EU data residency is available with Standard, Fast, Flex, and Batch processing" and "Regional processing adds a 10% premium where available"; Anthropic's pricing page says that for Claude 4.6 and later models, "specifying US-only inference through the `inference_geo` parameter incurs a 1.1x multiplier on all token pricing categories".

**Open weights or hosted.** An open-weight model runs on hardware you choose, so prompts need not leave your network and you decide when it changes. You also take on serving and the hardware bill; [small vs large language models](/learn/effective-ai/small-vs-large-language-models) covers what size changes.

**Context window and output limit.** A model can pass one and fail the other ([context window vs max output tokens](/learn/effective-ai/context-window-vs-max-output-tokens)). Measure your longest input in the model's own tokens.

**Structured output and tools.** Test support on the endpoint you will call, not only on the model. Support can differ by API: OpenAI's GPT-6 Luna page says "Chat Completions supports function calling only with `reasoning_effort` set to `none`" and points to the Responses API "for built-in tools and function calling". See [JSON mode vs structured outputs](/learn/effective-ai/json-mode-vs-structured-outputs).

**Latency.** Anthropic's model overview has a "Comparative latency" row, from "Moderate" to "Fastest", and notes that "Actual latency depends on prompt length, output length, and thinking effort." Reasoning settings move latency and cost too: Anthropic's choosing page says its effort parameter "trades intelligence for speed and cost" and that "Tuning effort often works better than switching models." See [reasoning models vs standard models](/learn/effective-ai/reasoning-models-vs-standard-models), and measure latency at your own prompt size.

**Price.** Compare the cost of one task, not the price per million tokens: a cheaper model that needs a retry, or writes many reasoning tokens, can cost more per task. [How to estimate the cost of an LLM feature](/learn/effective-ai/estimate-llm-cost) has the method.

**Lifecycle.** OpenAI's model pages say snapshots "let you lock in a specific version of the model so that performance and behavior remain consistent"; Anthropic's overview lists a retirement commitment per model, such as "Not sooner than December 21, 2027" for Claude Opus 5.6.

## What the providers' pages show today

Anthropic's four latest models and OpenAI's four featured models, as listed on 23 December 2026 (USD per million tokens, standard short-prompt rates):

| Model | Provider's description | Context window | Max output | Input / output price |
|---|---|---|---|---|
| Claude Fable 5.2 | "For demanding reasoning and long-horizon agentic work" | 1M tokens | 128K tokens | $8 / $40 |
| Claude Opus 5.6 | "For long-running agentic coding and knowledge work" | 1M tokens | 128K tokens | $4 / $20 |
| Claude Sonnet 5.6 | "The best combination of speed and intelligence" | 1M tokens | 128K tokens | $2 / $10 |
| Claude Haiku 5.5 | "For high-volume, latency-sensitive tasks such as classification, extraction, and routing" | 1M tokens | 128K tokens | From $0.10 / from $0.50 |
| GPT-6.3 Astra | "Our flagship model for your hardest projects" | 1,050,000 | 128,000 | $8.00 / $40.00 |
| GPT-6.2 Sol | "Our go-to model for everyday work, from coding to powering agents at scale." | 1,050,000 | 128,000 | $2.00 / $10.00 |
| GPT-6.1 Terra | "A fast, efficient model for visual reasoning, precise computer use, and clear, natural writing." | 1,050,000 | 128,000 | $1.00 / $5.00 |
| GPT-6 Luna | "Our most efficient model for focused, high-volume tasks." | 1,050,000 | 128,000 | $0.10 / $0.50 |

OpenAI's pages also list a lower input limit, 922,000 tokens, for each of these models. Prompt size can change the price: on Anthropic's pricing page, Claude Haiku 5.5 "is priced by prompt length: a request whose prompt is over 100,000 tokens pays higher prices", and on OpenAI's, short-context rates apply to "requests with up to 272,000 input tokens", with long-context rates above that.

Starting points differ too. Anthropic's overview says "If you’re unsure which model to use, start with Claude Opus 5.6 for most workloads", and its choosing page describes an "efficiency-first" option too: start with Claude Haiku 5.5, test, and "Upgrade only if necessary for specific capability gaps." OpenAI's pages differ: its Models page says "If you're not sure where to start, use GPT-6.3 Astra", while its model selection guide says "For most API workflows, start with GPT-6.2 Sol at medium reasoning effort."

## A decision procedure

1. **Write the task down**: input, output, how to judge an answer, volume and latency target.
2. **Collect 20 to 50 real cases** with expected answers, including hard ones and cases where the right answer is to refuse or ask. [Agent evals](/learn/testing/agent-evals) covers how to build them; a saved set of cases is a <Term id="golden-set">golden set</Term>.
3. **Write graders.** Prefer checks in code (a parsed field, an exact label); use a judge model only for qualities code cannot see ([LLM-as-judge vs deterministic checks](/learn/testing/llm-as-judge-vs-deterministic-checks)).
4. **Apply the hard constraints** and drop every model that fails one.
5. **Run the rest**, several trials per case, on the same prompt, and record pass rate, tokens and latency per model.
6. **Pick the cheapest model that passes** your bar at an acceptable latency. If none passes, fix the prompt or the task split before you reach for a bigger model.
7. **Keep the set** for the next model change.

## Pick the cheapest model that passes, in code

The script below runs steps 4 to 6 in miniature (one trial per case, no latency) on a ticket-triage task: each model must return a label and an order id as JSON. It is plain JavaScript for Node.js 24, needing no packages, key or network. The five models are stubs scripted to get given cases wrong, so the output shows the selection logic, not how any real model performs. Prices are example inputs, not any provider's. Save it as `choose-model.mjs` and run `node choose-model.mjs`.

```js
// choose-model.mjs: pick the cheapest model that meets your constraints and passes your test set.
// The models are stubs scripted to fail given cases; prices are example inputs, not any provider's.

const requirements = { regions: ['eu', 'self'], minContext: 100_000, structuredOutput: true, minPassRate: 0.9 };

const candidates = [
  { id: 'small',  regions: ['eu', 'us'], context: 128_000,   structuredOutput: true,  price: { in: 0.2, out: 1 }, outTokens: 30,  wrongOn: ['t4', 't8'] },
  { id: 'medium', regions: ['eu', 'us'], context: 256_000,   structuredOutput: true,  price: { in: 1.5, out: 6 }, outTokens: 30,  wrongOn: ['t8'] },
  { id: 'large',  regions: ['us'],       context: 1_000_000, structuredOutput: true,  price: { in: 5, out: 25 },  outTokens: 400, wrongOn: [] },
  { id: 'xl',     regions: ['eu', 'us'], context: 1_000_000, structuredOutput: true,  price: { in: 8, out: 40 },  outTokens: 600, wrongOn: [] },
  { id: 'local',  regions: ['self'],     context: 32_000,    structuredOutput: false, price: { in: 0, out: 0 },   outTokens: 30,  wrongOn: ['t2', 't4', 't8'] }
];

// Your test set: real inputs, each with the answer you expect (a label and an order id).
const cases = [
  { id: 't1', text: 'Please refund order A-1042, it arrived broken.', expect: { label: 'refund', order: 'A-1042' } },
  { id: 't2', text: 'The export button crashes the app on Safari.', expect: { label: 'bug', order: null } },
  { id: 't3', text: 'Do you ship to Norway?', expect: { label: 'question', order: null } },
  { id: 't4', text: 'Not asking for a refund, just: where is A-2201?', expect: { label: 'question', order: 'A-2201' } },
  { id: 't5', text: 'I was charged twice for A-3310. Money back please.', expect: { label: 'refund', order: 'A-3310' } },
  { id: 't6', text: 'Login page shows error 500 since this morning.', expect: { label: 'bug', order: null } },
  { id: 't7', text: 'Can I change the delivery address on A-4120?', expect: { label: 'question', order: 'A-4120' } },
  { id: 't8', text: 'A-5005 never came. Cancel it and return my money, or I file a chargeback.', expect: { label: 'refund', order: 'A-5005' } },
  { id: 't9', text: 'Your invoice PDF has the wrong VAT number.', expect: { label: 'bug', order: null } },
  { id: 't10', text: 'Is there a student discount?', expect: { label: 'question', order: null } }
];

const PROMPT_TOKENS = 350; // system prompt and instructions, sent with every case

// A stub model: right on every case except the ones it is scripted to get wrong.
function callModel(model, testCase) {
  const wrong = { label: testCase.expect.label === 'refund' ? 'question' : 'refund', order: testCase.expect.order };
  const answer = model.wrongOn.includes(testCase.id) ? wrong : testCase.expect;
  const usage = { input: PROMPT_TOKENS + Math.ceil(testCase.text.length / 4), output: model.outTokens };
  return { text: JSON.stringify(answer), usage };
}

// A deterministic grader: parse the JSON, compare both fields.
function grade(text, expect) {
  try {
    const got = JSON.parse(text);
    return got.label === expect.label && got.order === expect.order;
  } catch {
    return false;
  }
}

// Hard constraints first: a model that fails one is not tested at all.
function unmet(m) {
  const reasons = [];
  if (!m.regions.some((r) => requirements.regions.includes(r))) reasons.push(`not offered in ${requirements.regions.join(' or ')}`);
  if (m.context < requirements.minContext) reasons.push(`context ${m.context} < ${requirements.minContext}`);
  if (requirements.structuredOutput && !m.structuredOutput) reasons.push('no structured output');
  return reasons;
}

const results = [];
for (const m of candidates) {
  const reasons = unmet(m);
  if (reasons.length) {
    console.log(`${m.id.padEnd(6)} skipped: ${reasons.join(', ')}`);
    continue;
  }
  let passed = 0;
  let cost = 0;
  for (const c of cases) {
    const { text, usage } = callModel(m, c);
    if (grade(text, c.expect)) passed++;
    cost += (usage.input * m.price.in + usage.output * m.price.out) / 1e6;
  }
  const per1000 = (cost / cases.length) * 1000;
  results.push({ id: m.id, passRate: passed / cases.length, per1000 });
  console.log(`${m.id.padEnd(6)} passed ${passed}/${cases.length}, $${per1000.toFixed(3)} per 1,000 tasks`);
}

const eligible = results.filter((r) => r.passRate >= requirements.minPassRate).sort((a, b) => a.per1000 - b.per1000);
console.log(eligible.length ? `choose: ${eligible[0].id}` : 'choose: none; widen the candidates or fix the prompt');
```

The output:

```text
small  passed 8/10, $0.102 per 1,000 tasks
medium passed 9/10, $0.722 per 1,000 tasks
large  skipped: not offered in eu or self
xl     passed 10/10, $26.891 per 1,000 tasks
local  skipped: context 32000 < 100000, no structured output
choose: medium
```

What to notice:

- **Constraints run before tests.** `large` is not offered where the data may go, and `local` fails two constraints, so neither costs a test run.
- **The bar decides, then the price.** `small` is the cheapest, but it misses the negated refund (`t4`) and the angry one (`t8`), so it falls below 90%. `medium` passes at less than a thirtieth of the cost of `xl`, which is perfect on this set.
- **Ten cases is a demonstration, not a decision.** With real models, use more cases and run each several times: the same model can pass one trial and fail the next.

If `t8`-style messages matter most, a bigger model is not the only answer: a small model for most messages and a larger one for the hard ones can cost less. See [LLM routing](/learn/patterns/llm-routing) for choosing the path up front and [small vs large language models](/learn/effective-ai/small-vs-large-language-models) for escalating after a failed check. Anthropic's choosing page calls this pairing "a lower-cost model with a frontier model so that most tokens are billed at the lower rate."

## Check again when things change

New models arrive, prices change, models are retired. Keep the test set and rerun it on a schedule and before every model change. OpenAI's guide ends on the same advice: "Whenever a new model comes out, try revisiting your previous settings." Pin a model version where you can, so a change happens when your tests say so.

## Further reading

- [Choosing the right model](https://platform.claude.com/docs/en/about-claude/models/choosing-a-model) and [Models overview](https://platform.claude.com/docs/en/about-claude/models/overview) (Anthropic docs)
- [Pricing](https://platform.claude.com/docs/en/about-claude/pricing) (Anthropic docs): long-context and data residency pricing
- [Model selection](https://developers.openai.com/api/docs/guides/model-selection) and [Models](https://developers.openai.com/api/docs/models) (OpenAI API docs)
- [Pricing](https://developers.openai.com/api/docs/pricing) (OpenAI API docs)
- [Holistic Evaluation of Language Models (HELM)](https://crfm.stanford.edu/helm/) and [the HELM launch post](https://crfm.stanford.edu/2022/11/17/helm.html) (Stanford CRFM)
- Related guides: [Context window vs max output tokens](/learn/effective-ai/context-window-vs-max-output-tokens), [Reasoning models vs standard models](/learn/effective-ai/reasoning-models-vs-standard-models), [How to estimate the cost of an LLM feature](/learn/effective-ai/estimate-llm-cost), [LLM routing](/learn/patterns/llm-routing), [Agent evals](/learn/testing/agent-evals), [LLM-as-judge vs deterministic checks](/learn/testing/llm-as-judge-vs-deterministic-checks)
