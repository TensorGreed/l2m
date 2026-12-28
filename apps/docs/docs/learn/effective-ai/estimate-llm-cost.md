---
title: "How to estimate the cost of an LLM feature"
sidebarTitle: "Estimate LLM cost"
description: "A step-by-step method and a small script to estimate an LLM feature's monthly cost from token counts, cached input, reasoning tokens and dated prices."
level: intermediate
about: token-llm
related: [token-llm, prompt-caching, budget, context-window, tokenizer]
---

# How to estimate the cost of an LLM feature

To estimate what an LLM feature will cost, work out the tokens of one task (input split into cached and uncached parts, output including reasoning), multiply each part by its price per million tokens, then multiply by calls per task, retries and tasks per month. Do it for a low, an expected and a high case, because reasoning length, cache hits and volume vary more than prices do. Prices change, so keep them in a table you supply, with the date you read each one, and check the result against real usage once the feature runs.

This guide is the arithmetic. For capping spend once the feature is live (budgets, iteration limits, rate limits), see [controlling LLM and agent costs](/learn/operations/llm-cost-control). For what a <Term id="token-llm">token</Term> is and how to count one, see [what is a token](/learn/effective-ai/what-is-a-token).

## The formula

For one model call:

```text
cost of a call = cached prefix tokens  × cache read price (on a hit) or cache write price (on a miss)
               + other input tokens    × input price
               + output tokens         × output price      (reasoning tokens included)
```

Prices are per million tokens, so divide by 1,000,000. Then:

```text
monthly cost = cost of a call × calls per task × (1 + retry rate) × tasks per month
```

Each part of the formula is a choice you can change: a shorter prompt, a higher cache hit rate, a cap on output, a cheaper model for a step.

## Step 1: describe one task

Write down what one unit of work is and what each model call in it sends. The worked example on this page is a support feature that summarises one ticket per task:

- A **prefix** that is the same on every call: instructions, a policy summary and output format, 5,000 tokens.
- The **ticket** itself, which changes every call: 500 to 2,000 tokens.
- The **summary**: 150 to 400 visible output tokens, plus any reasoning the model does first.

If the feature is an agent, a task is several calls and each carries the conversation so far; the table in [controlling LLM and agent costs](/learn/operations/llm-cost-control#where-agent-spend-comes-from) shows how fast that grows. Price each call, or measure the total per task.

## Step 2: measure tokens on the model you will use

Count, do not guess. The same text is a different number of tokens on different models, even within one provider ([why the count differs by model](/learn/effective-ai/what-is-a-token#why-the-count-differs-by-model)), so two models with the same price per token can cost different amounts for the same text.

- **Before launch**, run real or realistic inputs through the provider's counting endpoint ([how to count tokens before sending](/learn/effective-ai/what-is-a-token#how-to-count-tokens-before-sending)). These count input only.
- **For output**, make a few real calls on sample inputs and read the usage object. Output length and reasoning vary by input, which is why the scenarios below are ranges.
- **Include everything that is sent**: tool definitions, documents and history count as input. Anthropic's pricing page notes that with tools "the API also automatically includes a special system prompt for the model that enables tool use", 286 tokens for Claude Sonnet 5.5 with `tool_choice` `auto` or `none`.

The example below uses the same token counts for all three models to keep the comparison simple. In a real estimate, measure them on each model.

## Step 3: collect prices, and the rules behind them

A price table needs more than input and output. These are the rules that changed the numbers in this example, from each provider's own pages:

- **Reasoning is billed as output.** OpenAI: reasoning tokens "are billed as output tokens" ([reasoning guide](https://developers.openai.com/api/docs/guides/reasoning)). Anthropic: "The tokens that Claude uses to think are billed as output tokens, whether or not the response shows them." and "Writing the summary of the thinking has no charge." ([thinking pricing](https://platform.claude.com/docs/en/build-with-claude/thinking/pricing)). Google's pricing table labels the output row "Output price (including thinking tokens)" ([Gemini pricing](https://aistudio.google.com/docs/pricing)).
- **Cached input is cheaper, and writing to the cache may cost more.** Anthropic charges "1.25x base input price" for a 5-minute cache write, and a cache hit on Claude Sonnet 5.5 is "0.05x the base input price". OpenAI: "For GPT-5.6 and later, cache writes cost 1.25× the standard, uncached input-token rate for the default 30-minute lifetime" ([prompt caching](https://developers.openai.com/api/docs/guides/prompt-caching)); the same guide says that in the Responses API, models starting with GPT-6.2 "append top-level `instructions` after `input` and bill those tokens at the uncached input rate, even on a cache hit", so the example's cacheable prefix has to go in the first `developer` message. Gemini 3.8 Flash's implicit caching has a 90% discount, no storage fee and, as of the read date, no write surcharge ([Gemini caching](https://aistudio.google.com/docs/caching)); the same page says cache writes on Gemini 4 models will cost 1.25x the base input rate starting January 12, 2027.
- **Caching has a minimum length.** 512 tokens for Claude Sonnet 5.5 ([Claude prompt caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching)), 1,024 for OpenAI GPT-5.6 and later and 4,096 for Gemini 3.8 Flash (the OpenAI and Gemini caching pages above). A prefix shorter than that is never cached.
- **Long prompts can change the rate.** On GPT-6.2 Sol, "For requests with more than 272K input tokens, input and cache rates double and output costs 1.5 times the short-context rate for the full request" (model page). Claude Haiku 5.5 is priced higher for prompts over 100,000 tokens; other Claude 4.6 and later models charge the standard rate across the full window (pricing page).
- **Batch work is cheaper.** OpenAI's Batch API has a "50% cost discount compared to synchronous APIs"; Anthropic and Google list batch prices at half the standard rate. Batch suits work that can wait.
- **Prices move on known dates.** Google's pricing page lists Gemini 3.8 Flash input at "$0.75 through December 31, 2026" and "$1.50 starting January 1, 2027", with output and cache prices doubling on the same date.

The prices used here, all in USD per million tokens and read on 2026-12-17, are standard (not batch) rates for prompts under any long-context threshold:

| Model | Input | Cache write | Cache read | Output | Source |
|---|---|---|---|---|---|
| Claude Sonnet 5.5 | 2.00 | 2.50 (5 minutes) | 0.10 | 10.00 | [Claude pricing](https://platform.claude.com/docs/en/about-claude/pricing) |
| GPT-6.2 Sol | 2.00 | 2.50 (30 minutes) | 0.10 | 10.00 | [OpenAI model page](https://developers.openai.com/api/docs/models/gpt-6.2-sol) |
| Gemini 3.8 Flash, to 31 Dec 2026 | 0.75 | 0.75 (no surcharge) | 0.075 | 3.75 | [Gemini pricing](https://aistudio.google.com/docs/pricing) |
| Gemini 3.8 Flash, from 1 Jan 2027 | 1.50 | 1.50 (no surcharge) | 0.15 | 7.50 | [Gemini pricing](https://aistudio.google.com/docs/pricing) |

These will change, and the first Gemini row expires on 31 December 2026. Treat them as an example of the inputs, and read the pages again before you use any of them.

## Step 4: set three scenarios

Pick values for a quiet month, an expected month and a bad month. The bad month is where estimates go wrong, so make it properly bad: long tickets, heavy reasoning, a poor cache hit rate, a second call per task and more retries.

| | Low | Expected | High |
|---|---|---|---|
| Tasks per month | 15,000 | 20,000 | 30,000 |
| Calls per task | 1 | 1 | 2 |
| Retry rate | 1% | 2% | 5% |
| Prefix tokens | 5,000 | 5,000 | 5,000 |
| Ticket tokens | 500 | 800 | 2,000 |
| Visible output tokens | 150 | 250 | 400 |
| Reasoning tokens | 0 | 500 | 3,000 |
| Cache hit rate on the prefix | 95% | 80% | 30% |

These are assumptions for the example, not measurements. The cache hit rate depends on traffic: a 5-minute cache stays warm only if calls with the same prefix arrive often enough.

## Step 5: run the estimate

The script takes both tables as plain objects and prints a monthly range per model, then shows where the money goes in one call.

```js
// estimate.mjs: monthly cost range for one LLM feature, from your token counts and a price table you supply.
// Run: node estimate.mjs
// Prices are USD per million tokens, copied by hand from each provider's pricing page on the date in `read`.
// They change: check the source before you rely on a number.

const PRICES = {
  "claude-sonnet-5-5": { read: "2026-12-17", source: "platform.claude.com/docs/en/about-claude/pricing",
    input: 2.0, cacheWrite: 2.5, cacheRead: 0.1, output: 10.0 },            // 5-minute cache write
  "gpt-6.2-sol": { read: "2026-12-17", source: "developers.openai.com/api/docs/models/gpt-6.2-sol",
    input: 2.0, cacheWrite: 2.5, cacheRead: 0.1, output: 10.0 },            // 30-minute cache write
  "gemini-3.8-flash": { read: "2026-12-17", source: "ai.google.dev/gemini-api/docs/pricing",
    input: 0.75, cacheWrite: 0.75, cacheRead: 0.075, output: 3.75 },        // through 31 Dec 2026
  "gemini-3.8-flash (2027)": { read: "2026-12-17", source: "ai.google.dev/gemini-api/docs/pricing",
    input: 1.5, cacheWrite: 1.5, cacheRead: 0.15, output: 7.5 },            // from 1 Jan 2027
};

// One task = one ticket summarised. Token counts are per call; measure them on the model you price.
const SCENARIOS = {
  low:      { tasks: 15_000, calls: 1, retry: 0.01, prefix: 5_000, variable: 500,   output: 150, reasoning: 0,     hit: 0.95 },
  expected: { tasks: 20_000, calls: 1, retry: 0.02, prefix: 5_000, variable: 800,   output: 250, reasoning: 500,   hit: 0.8 },
  high:     { tasks: 30_000, calls: 2, retry: 0.05, prefix: 5_000, variable: 2_000, output: 400, reasoning: 3_000, hit: 0.3 },
};

function costPerCall(p, s) {
  const prefix = s.prefix * (s.hit * p.cacheRead + (1 - s.hit) * p.cacheWrite); // cached part of the prompt
  const variable = s.variable * p.input;                                       // the ticket itself
  const out = (s.output + s.reasoning) * p.output;                            // reasoning is billed as output
  return { prefix: prefix / 1e6, variable: variable / 1e6, out: out / 1e6, total: (prefix + variable + out) / 1e6 };
}
const monthly = (p, s) => costPerCall(p, s).total * s.calls * (1 + s.retry) * s.tasks;
const usd = (n) => (n < 1 ? `$${n.toFixed(4)}` : `$${Math.round(n).toLocaleString("en")}`);

console.log("model                       low   expected     high   per task (expected)");
for (const [model, p] of Object.entries(PRICES)) {
  const [lo, ex, hi] = ["low", "expected", "high"].map((k) => monthly(p, SCENARIOS[k]));
  const perTask = ex / SCENARIOS.expected.tasks;
  console.log(`${model.padEnd(24)} ${usd(lo).padStart(7)} ${usd(ex).padStart(10)} ${usd(hi).padStart(8)}   ${usd(perTask)}`);
}

// Where the money goes in the expected case, for one model.
const c = costPerCall(PRICES["claude-sonnet-5-5"], SCENARIOS.expected);
const pct = (x) => `${Math.round((100 * x) / c.total)}%`;
console.log(`\nclaude-sonnet-5-5, expected, one call: prefix ${pct(c.prefix)}, ticket ${pct(c.variable)}, output and reasoning ${pct(c.out)}`);
const noCache = { ...SCENARIOS.expected, hit: 0 };
const noCacheCall = costPerCall({ ...PRICES["claude-sonnet-5-5"], cacheWrite: PRICES["claude-sonnet-5-5"].input }, noCache);
console.log(`same call with no caching at all: ${usd(noCacheCall.total)} instead of ${usd(c.total)}`);
```

Running `node estimate.mjs` with Node.js 24 prints:

```text
model                       low   expected     high   per task (expected)
claude-sonnet-5-5            $55       $245   $2,955   $0.0122
gpt-6.2-sol                  $55       $245   $2,955   $0.0122
gemini-3.8-flash             $22        $91   $1,070   $0.0046
gemini-3.8-flash (2027)      $45       $182   $2,140   $0.0091
```

```text
claude-sonnet-5-5, expected, one call: prefix 24%, ticket 13%, output and reasoning 63%
same call with no caching at all: $0.0191 instead of $0.0120
```

## Step 6: read the result

- **The range is the answer.** The high case is about twelve times the expected one for every model here, because it doubles the calls, multiplies reasoning by six and loses most cache hits. A budget set from the expected figure alone would be overrun by a bad month.
- **Output and reasoning dominate.** In the expected case 63% of a call's cost is output, and most of that output is reasoning (500 of 750 tokens). Lowering reasoning effort or capping output moves the total more than trimming the prompt ([context window vs max output tokens](/learn/effective-ai/context-window-vs-max-output-tokens)).
- **Caching pays for a large stable prefix.** Without it the same call costs $0.0191 instead of $0.0120. Keep the stable part first and byte-for-byte identical so it can be reused ([prompt caching](/glossary/prompt-caching)).
- **Equal prices are not equal bills.** Claude Sonnet 5.5 and GPT-6.2 Sol show identical rows only because this example gives them identical token counts. With each model's own tokenizer and its own reasoning length, they will differ.
- **A dated price is part of the result.** The Gemini row doubles on 1 January 2027 with no change to the feature. Re-run the estimate when a provider's pricing page changes.
- **Price is per token, value is per task.** A cheaper model that needs a second call or fails more often can cost more per completed task. Compare on a sample of real tasks before switching.

## Step 7: check it against reality

An estimate is a starting point. Once the feature runs:

1. Log the usage each response reports (input, cached input, output and reasoning tokens) per call, with the model name.
2. Compare a week of real usage with the expected scenario, and replace the assumptions that were wrong. In this example, cache hit rate and reasoning length move the total most, so check those first.
3. Reconcile with the provider's invoice. The invoice is the bill; your calculation is an estimate, and negotiated rates, taxes and tool fees (such as per-search charges) do not appear in a token formula.
4. Put a cap in place at the high scenario, so a bad month is noticed rather than paid ([controlling LLM and agent costs](/learn/operations/llm-cost-control)).

## Further reading

- [Pricing](https://platform.claude.com/docs/en/about-claude/pricing), [Prompt caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching), [Thinking](https://platform.claude.com/docs/en/build-with-claude/thinking) and [Token counting](https://platform.claude.com/docs/en/build-with-claude/token-counting) (Claude Docs)
- [GPT-6.2 Sol model page](https://developers.openai.com/api/docs/models/gpt-6.2-sol), [Prompt caching](https://developers.openai.com/api/docs/guides/prompt-caching), [Reasoning models](https://developers.openai.com/api/docs/guides/reasoning), [Batch API](https://developers.openai.com/api/docs/guides/batch) and [Counting tokens](https://developers.openai.com/api/docs/guides/token-counting) (OpenAI API docs)
- [Gemini Developer API pricing](https://aistudio.google.com/docs/pricing), [Context caching](https://aistudio.google.com/docs/caching) and [Understand and count tokens](https://aistudio.google.com/docs/tokens) (Google AI Studio)
- Related guides: [What is a token?](/learn/effective-ai/what-is-a-token), [Controlling LLM and agent costs](/learn/operations/llm-cost-control), [Context window vs max output tokens](/learn/effective-ai/context-window-vs-max-output-tokens), [Chain-of-thought prompting](/learn/effective-ai/chain-of-thought-prompting), [RAG vs long context](/learn/agents/rag-vs-long-context), [How to choose an LLM](/learn/effective-ai/choosing-an-llm), glossary: [prompt caching](/glossary/prompt-caching), [budget](/glossary/budget)
