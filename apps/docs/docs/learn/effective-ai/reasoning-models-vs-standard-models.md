---
title: "Reasoning models vs standard LLMs: the difference"
sidebarTitle: "Reasoning vs standard models"
description: "A reasoning model writes hidden reasoning tokens before it answers. What that changes in cost, speed and prompts, and the reasoning settings of each API."
level: intermediate
about: reasoning-model
related: [reasoning-model, chain-of-thought, token-llm, context-window, prompt-caching]
---

# Reasoning models vs standard LLMs

A <Term id="reasoning-model">reasoning model</Term> generates reasoning tokens before it writes the answer, and a standard model starts on the answer straight away. The reasoning comes back at most as a summary, but it is billed as output, takes room in the output limit and adds latency. On the current OpenAI, Anthropic and Gemini APIs the difference is also a setting on one model: OpenAI's `reasoning.effort`, Anthropic's thinking and effort, and Gemini's `thinking_level` decide how much a model reasons on each request. Use reasoning for multi-step problems where accuracy matters, and little or none for lookups, labels and rewrites.

## What a reasoning model does

OpenAI's [reasoning guide](https://developers.openai.com/api/docs/guides/reasoning) says reasoning models "use internal reasoning tokens before producing a response", which "helps the model plan, use tools effectively, inspect alternatives, recover from ambiguity, and solve harder multi-step tasks." Anthropic's [thinking page](https://platform.claude.com/docs/en/build-with-claude/thinking) puts it in plain terms: "Without thinking, the first words are already the answer. Claude has no room to test an idea or catch a mistake first." Google's [thinking guide](https://aistudio.google.com/docs/thinking) says that with a thinking model, "Gemini reasons internally before responding."

This is the same idea as [chain-of-thought prompting](/learn/effective-ai/chain-of-thought-prompting), moved from the prompt into the model: instead of asking for steps in the visible answer, the model is trained to write them first, in a separate part of the output. Some models also think between tool calls and between parts of the answer (OpenAI calls this interleaved thinking). That is why OpenAI's reasoning best practices guide tells you to avoid "think step by step" prompts with these models (the chain-of-thought guide quotes it).

Two limits. Anthropic's thinking page says "Thinking doesn't add facts: Claude still works from your prompt, tool results, and its training." More reasoning does not fix a missing document ([why LLMs hallucinate](/learn/effective-ai/reduce-llm-hallucinations)). And none of the three providers returns the raw reasoning: OpenAI returns optional summaries, Anthropic's thinking blocks hold "a summary or no text, never the raw thinking", and Gemini's thought steps carry a signature and an optional summary.

## Side by side

| | Standard model (or reasoning off) | Reasoning model (or reasoning on) |
|---|---|---|
| Before the answer | Nothing: the first token is the answer | Reasoning tokens, returned at most as a summary |
| Output you pay for | The visible answer | The visible answer plus all reasoning tokens |
| Latency | Lower | Higher, and grows with effort |
| Output limit | Holds the answer only | Shared by reasoning and answer, so a low cap can cut the answer off |
| Prompting | Can benefit from a request to work through the problem step by step | Give the goal, constraints and output format; skip step-by-step instructions |
| Multi-turn context | Earlier answers only | Earlier reasoning may be carried, and billed as input |
| Suited to | Lookups, classification, extraction, rewriting, high volume | Planning, maths, code, multi-step decisions, ambiguous inputs |

The latency row comes from the providers: OpenAI's [reasoning best practices](https://developers.openai.com/api/docs/guides/reasoning-best-practices) calls its GPT models "lower-latency, more cost-efficient", in contrast to its o-series reasoning models, Anthropic's [thinking configuration](https://platform.claude.com/docs/en/build-with-claude/thinking/reference/configuration) says "Expect longer response times when Claude thinks", and Google says `xhigh` "increases latency and token use".

## Reasoning settings by provider

These are the controls as documented on 22 December 2026. Values and defaults differ by model, so check the model's own page before you rely on one.

| | OpenAI | Anthropic | Google Gemini |
|---|---|---|---|
| Main control | `reasoning.effort` (Responses), `reasoning_effort` (Chat Completions) | `output_config.effort`, plus the `thinking` field | `thinking_level` |
| Values | `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, depending on model and API | `low`, `medium`, `high`, `xhigh`, `max`; `xhigh` and `max` only on Claude 4.7 and later (plus `max` on a few older models) | `minimal`, `low`, `medium`, `high`, `xhigh`, depending on model |
| Default | Model-dependent; `medium` on the models the guide names, such as GPT-6.3 Astra and GPT-6.1 Sol | `medium` on Claude Opus 5.6, Opus 5.5, Sonnet 5.6 and Haiku 5.5; `high` on the other models that support effort | `high` on Gemini Neon, Gemini Helium and Gemini Hydrogen; `medium` on Gemini Carbon and Gemini 3.8 Flash |
| Turning it off | `none`, where the model accepts it (GPT-6.2 Sol rejects it) | `thinking: {"type": "disabled"}`, only where accepted: a 400 error on Claude 5-series models except Haiku 5.5 and Opus 5 (which accept it at `high` effort or lower) and Sonnet 5; Sonnet 5.5 takes `"between_tools"` (no up-front thinking) at `high` or lower instead | `minimal` is near-off thinking on some models; Gemini 2.5 Flash-Lite is off by default |
| Token budget | None in the reasoning guide; `max_output_tokens` caps reasoning and answer together | `budget_tokens` (at least 1,024), deprecated, for earlier models | The thinking guide documents levels only |
| Reasoning in usage | `output_tokens_details.reasoning_tokens`, part of `output_tokens` | `output_tokens_details.thinking_tokens`, part of `output_tokens` | `total_thought_tokens`, counted apart from `total_output_tokens` |
| Readable reasoning | Opt-in summaries (`reasoning.summary`) | `display: "summarized"`; omitted by default on newer models | `thinking_summaries` |

Some details behind the table:

- **OpenAI.** The guide says "Lower effort favors speed and lower token usage, while at higher effort the model thinks more completely", and that "The models also reason adaptively across reasoning efforts, using fewer tokens for simpler tasks".
- **Anthropic.** Thinking on Claude 5-series models is adaptive, and is on when the `thinking` field is left out; on Claude Opus 4.8 and older the default is off. Effort "affects **all tokens** in the response", tool calls included, and "is a behavioral signal, not a strict token budget" ([effort](https://platform.claude.com/docs/en/build-with-claude/effort)). [Extended thinking](https://platform.claude.com/docs/en/build-with-claude/extended-thinking) with `budget_tokens` "is deprecated. Claude 4.7 and later models do not support it and reject requests that use it", and even where it works "The budget is a target and not a cap". On API version 2026-10-21, `temperature`, `top_p` and `top_k` return a 400 error on every model ([temperature vs top-p](/learn/effective-ai/temperature-vs-top-p)).
- **Gemini.** "Gemini models engage in dynamic thinking by default". The guide advises running evaluations across the levels "then pick the lowest `thinking_level` that meets your quality bar."

## How reasoning tokens are billed

All three providers bill reasoning as output, at the output rate:

- OpenAI: "While reasoning tokens are not visible via the API, they still occupy space in the model's context window and are billed as output tokens" ([reasoning guide](https://developers.openai.com/api/docs/guides/reasoning)).
- Anthropic: "Thinking has no separate price. The tokens that Claude uses to think are billed as output tokens, whether or not the response shows them." Also: "Thinking blocks from earlier turns that stay in the context are billed as input tokens" ([thinking pricing](https://platform.claude.com/docs/en/build-with-claude/thinking/pricing)).
- Google: "When thinking is turned on, response pricing is the sum of output tokens and thinking tokens", and "Pricing is based on the full thought tokens the model needs to generate, despite only the summary being output from the API" ([thinking guide](https://aistudio.google.com/docs/thinking#pricing)).

The usage objects differ, though. OpenAI and Anthropic put reasoning inside the output count; Gemini reports it next to it. Code that reads `output_tokens` on one provider and `total_output_tokens` on another will undercount Gemini's bill. This script reads the example usage object from each provider's docs and prices it:

```js
// reasoning-usage.mjs: read reasoning tokens from three providers' usage objects and price them.
// Run: node reasoning-usage.mjs
// The usage objects are copied from examples in each provider's docs (read 22 December 2026), not live calls.
// Prices are USD per million tokens from the same date. They change: pass in current ones.

const PRICES = {
  "gpt-6.2-sol": { input: 2.0, output: 10.0 },     // developers.openai.com/api/docs/pricing
  "claude-opus-5-5": { input: 4.0, output: 20.0 }, // platform.claude.com/docs/en/about-claude/pricing
  "gemini-helium": { input: 1.5, output: 7.5 },    // aistudio.google.com/docs/pricing
};

// Each provider reports reasoning differently. Normalise to: input, visible output, reasoning, billed output.
const readers = {
  // OpenAI Responses API: reasoning_tokens is part of output_tokens.
  openai: (u) => ({
    input: u.input_tokens,
    reasoning: u.output_tokens_details.reasoning_tokens,
    billedOutput: u.output_tokens,
  }),
  // Anthropic Messages API: thinking_tokens is part of output_tokens.
  anthropic: (u) => ({
    input: u.input_tokens,
    reasoning: u.output_tokens_details?.thinking_tokens ?? 0,
    billedOutput: u.output_tokens,
  }),
  // Gemini Interactions API: thought tokens are counted apart from output tokens, and both are billed as output.
  gemini: (u) => ({
    input: u.total_input_tokens,
    reasoning: u.total_thought_tokens ?? 0,
    billedOutput: u.total_output_tokens + (u.total_thought_tokens ?? 0),
  }),
};

const examples = [
  { provider: "openai", model: "gpt-6.2-sol", usage: { input_tokens: 75, output_tokens: 1186,
      output_tokens_details: { reasoning_tokens: 1024 }, total_tokens: 1261 } },
  { provider: "anthropic", model: "claude-opus-5-5", usage: { input_tokens: 64, output_tokens: 505,
      output_tokens_details: { thinking_tokens: 163 } } },
  { provider: "gemini", model: "gemini-helium", usage: { total_tokens: 530, total_input_tokens: 62,
      total_output_tokens: 171, total_thought_tokens: 297 } },
];

for (const { provider, model, usage } of examples) {
  const n = readers[provider](usage);
  const visible = n.billedOutput - n.reasoning;
  const p = PRICES[model];
  const cost = (n.input * p.input + n.billedOutput * p.output) / 1e6;
  const share = Math.round((100 * n.reasoning) / n.billedOutput);
  console.log(`${model.padEnd(16)} input ${String(n.input).padStart(3)}  visible ${String(visible).padStart(3)}  ` +
    `reasoning ${String(n.reasoning).padStart(4)}  billed output ${String(n.billedOutput).padStart(4)}  ` +
    `(${share}% reasoning)  $${cost.toFixed(6)}`);
}
```

Running `node reasoning-usage.mjs` with Node.js 24 prints:

```text
gpt-6.2-sol      input  75  visible 162  reasoning 1024  billed output 1186  (86% reasoning)  $0.012010
claude-opus-5-5  input  64  visible 342  reasoning  163  billed output  505  (32% reasoning)  $0.010356
gemini-helium    input  62  visible 171  reasoning  297  billed output  468  (63% reasoning)  $0.003603
```

The three examples are different requests, and the OpenAI and Anthropic ones do not name a model, so the script prices them at one model's rates each; do not compare the providers from these rows. What they do show: in every example the reasoning is a large share of billed output, and none of it is in the text you read. In OpenAI's example, 1,024 of 1,186 output tokens are reasoning. For a whole feature, [how to estimate the cost of an LLM feature](/learn/effective-ai/estimate-llm-cost) shows where reasoning goes in the arithmetic.

## Other differences in practice

- **Leave room in the output limit.** OpenAI says that when the limit is reached "before any visible output tokens are produced", "you could incur costs for input and reasoning tokens without receiving a visible response", and recommends "reserving at least 25,000 tokens for reasoning and outputs when you start experimenting". [Context window vs max output tokens](/learn/effective-ai/context-window-vs-max-output-tokens) covers the limits.
- **Prompt for the result, not the steps.** OpenAI's reasoning guide says reasoning-capable GPT-5 models "usually work best when you give them a clear goal, strong constraints, and an explicit output contract without prescribing every intermediate step". It adds: "Treat `reasoning.effort` as a tuning knob, not the primary way to recover quality."
- **Send reasoning back in multi-turn and tool loops.** Anthropic asks you to add "the whole response to `messages`, thinking blocks included" and to "Send the blocks unchanged".
- **Keep the setting stable in a conversation.** Changing effort or thinking settings between requests can invalidate a cached prompt on all three APIs; see [how prompt caching works](/learn/effective-ai/how-prompt-caching-works).
- **Long reasoning takes long.** Anthropic's [thinking configuration](https://platform.claude.com/docs/en/build-with-claude/thinking/reference/configuration) page: "A request with more than about 32,000 tokens of thinking can hit timeouts and connection limits, so use batch processing for it."

## Which to use when

- **Reasoning on (or higher effort):** multi-step maths, code changes, planning, decisions over long or ambiguous documents, agent steps that choose tools. OpenAI's best-practices guide calls its o-series reasoning models "the planners", effective at "developing strategies, planning solutions to complex problems, and making decisions based on large volumes of ambiguous information".
- **Reasoning off or minimal (or a standard model):** classification, extraction, routing, short rewrites, high-volume work where latency matters. OpenAI's effort table suggests `none` for "voice, fast information retrieval, and classification"; Anthropic suggests `low` for "Simpler tasks that need the best speed and lowest costs, such as subagents"; Google's best practices suggest minimal thinking "for fact retrieval or classification".
- **Both in one workflow:** OpenAI describes using reasoning models "to plan out the strategy to solve a problem" and GPT models "to execute specific tasks". Note that the guide's examples name older models (o3, o4-mini, GPT-4.1). [LLM routing](/learn/patterns/llm-routing) and [the orchestrator-workers pattern](/learn/patterns/orchestrator-workers-pattern) show how to split such work.
- **Not sure:** run the same evaluation set at two or three effort levels and compare accuracy, output tokens and latency, then keep the lowest level that passes ([agent evals](/learn/testing/agent-evals)). Anthropic and Google give this advice in their own words; OpenAI's guide says to "evaluate both `medium` and `high`" and to use `xhigh` only "when your evals show a clear benefit".

## Further reading

- [Reasoning models](https://developers.openai.com/api/docs/guides/reasoning), [Reasoning best practices](https://developers.openai.com/api/docs/guides/reasoning-best-practices), [GPT-6.2 Sol](https://developers.openai.com/api/docs/models/gpt-6.2-sol) and [Pricing](https://developers.openai.com/api/docs/pricing) (OpenAI API docs)
- [Thinking](https://platform.claude.com/docs/en/build-with-claude/thinking), [Thinking configuration](https://platform.claude.com/docs/en/build-with-claude/thinking/reference/configuration), [Thinking pricing](https://platform.claude.com/docs/en/build-with-claude/thinking/pricing), [Effort](https://platform.claude.com/docs/en/build-with-claude/effort) and [Extended thinking](https://platform.claude.com/docs/en/build-with-claude/extended-thinking) (Claude Docs)
- [Gemini thinking](https://aistudio.google.com/docs/thinking) and [Gemini Developer API pricing](https://aistudio.google.com/docs/pricing) (Google AI Studio)
- Related guides: [Chain-of-thought prompting](/learn/effective-ai/chain-of-thought-prompting), [Context window vs max output tokens](/learn/effective-ai/context-window-vs-max-output-tokens), [How to estimate the cost of an LLM feature](/learn/effective-ai/estimate-llm-cost), [How prompt caching works](/learn/effective-ai/how-prompt-caching-works), [LLM routing](/learn/patterns/llm-routing), [How to choose an LLM](/learn/effective-ai/choosing-an-llm)
