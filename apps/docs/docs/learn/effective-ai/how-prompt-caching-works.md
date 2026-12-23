---
title: "How prompt caching works, and what breaks a cache"
sidebarTitle: "How prompt caching works"
description: "Prefix matching, breakpoints, minimum lengths, cache lifetimes, write and read prices, and the usage fields that show a hit, for three model APIs."
level: intermediate
about: prompt-caching
related: [prompt-caching, token-llm, context-window, budget, rate-limit]
---

# How prompt caching works

<Term id="prompt-caching">Prompt caching</Term> saves the model's processed state for the start of a prompt, so a later request that begins with exactly the same tokens can skip that work and pay a lower rate for it. The match is on a prefix: everything up to a cache boundary (a breakpoint) must be identical, and the first changed token ends the match. A cache entry lives for minutes to hours, writing one can cost more than normal input, and reading one costs a small fraction of it. Put what stays the same first, keep it byte-for-byte stable, and read the usage fields to check that you get hits.

This guide covers the OpenAI, Anthropic and Gemini APIs as documented on 22 December 2026.

## What is cached, and what is not

A model processes input tokens into intermediate states before it writes anything. OpenAI's [prompt caching guide](https://developers.openai.com/api/docs/guides/prompt-caching) calls them key-value (KV) states and says "The prompt cache stores key-value (KV) tensors, not the tokens themselves." On a hit the model reuses those states for the prefix, and "It still needs to process any new input to generate a new response."

The answer is not cached. OpenAI: "Prompt caching does not change how the model generates output tokens." Anthropic's [prompt caching page](https://platform.claude.com/docs/en/build-with-claude/prompt-caching): "The response you receive is identical to what you would get if prompt caching were not used." Returning a stored answer is a different technique, done in your application.

## How a request finds its cache entry

All three APIs match a prefix, but they choose the boundaries differently.

- **Anthropic** caches when the request asks: a top-level `cache_control` field (automatic caching, which puts the breakpoint on the last cacheable block) or `cache_control` on up to 4 chosen blocks. "Marking a block with `cache_control` writes exactly one cache entry: a hash of the prefix ending at that block." On the next request the API checks the hash at each breakpoint and walks back "one block at a time", for at most 20 blocks, looking for an entry an earlier request wrote. The prefix runs in the order `tools`, `system`, `messages`.
- **OpenAI** caches by default: "Prompt caching is enabled by default for supported OpenAI models." On GPT-5.6 and later, implicit mode places "a breakpoint at the end of the latest eligible message" (a user message, the last of a run of tool responses, or the end of the first developer messages), and `prompt_cache_breakpoint` adds explicit ones; "Each request can create up to four cache writes." In the Responses API, models starting with GPT-6.2 append top-level `instructions` after `input` and bill them at the uncached rate "even on a cache hit", so reusable instructions belong in the first `developer` message.
- **Gemini** uses implicit caching, "enabled by default on all Gemini 2.5 and newer models" ([context caching](https://aistudio.google.com/docs/caching)). It "matches your tokenized request from the first token onward. The first token that differs between two requests breaks the cache for everything after it." Gemini 4 renders `thinking_level` first, then tools, then `system_instruction`, then the conversation, and "every request recomputes a trailing 2,050-token window at the standard input rate".

A cache entry becomes usable only once it exists. Anthropic: "A cache entry becomes available only after the first response starts. To get cache hits on parallel requests, wait for the first response before you send the rest."

## A toy cache you can run

This script follows the rules above in miniature: a hash of everything up to the breakpoint, a minimum length, and a 5-minute lifetime that each hit refreshes. It sends five sets of requests at chosen minutes and prints what the cache does. It is a model of the documented rules, not any provider's implementation, and the token counts are estimates (four characters per token).

```js
// cache-sim.mjs: a toy prefix cache that follows the documented rules, to show what makes a hit or a miss.
// Run: node cache-sim.mjs
// Rules modelled: exact match of everything up to the breakpoint, a minimum length, and a 5-minute
// lifetime that each hit refreshes. It is not any provider's implementation.
import { createHash } from "node:crypto";

const MIN_TOKENS = 1024;
const TTL_MS = 5 * 60_000;
const cache = new Map(); // prefix hash -> expiry time

const tokens = (text) => Math.ceil(text.length / 4); // rough: about 4 characters per token
const hash = (blocks) => createHash("sha256").update(JSON.stringify(blocks)).digest("hex");

// blocks: the request in the order the provider renders it. The breakpoint sits after block `bp`.
function send(atMinute, blocks, bp) {
  const now = atMinute * 60_000;
  const prefix = blocks.slice(0, bp + 1);
  const prefixTokens = prefix.reduce((n, b) => n + tokens(b), 0);
  const rest = blocks.slice(bp + 1).reduce((n, b) => n + tokens(b), 0);
  if (prefixTokens < MIN_TOKENS) return `t=${String(atMinute).padStart(2)}m  not cached: prefix ${prefixTokens} tokens is under ${MIN_TOKENS}`;
  const key = hash(prefix);
  const expiry = cache.get(key);
  cache.set(key, now + TTL_MS); // a write, or a hit that refreshes the lifetime
  if (expiry !== undefined && expiry > now) return `t=${String(atMinute).padStart(2)}m  hit:   read ${prefixTokens}, uncached ${rest}`;
  return `t=${String(atMinute).padStart(2)}m  miss:  write ${prefixTokens}, uncached ${rest}${expiry ? " (entry expired)" : ""}`;
}

const toolList = [
  "TOOL search_orders(id): look up an order by id and return its status, items and delivery date. ".repeat(6),
  "TOOL refund(order_id, amount): refund part or all of an order that was delivered in the last 30 days. ".repeat(6),
  "TOOL escalate(reason): hand the conversation to a person with a one-line reason. ".repeat(6),
];
const tools = toolList.join("\n");
const policy = "POLICY: refunds within 30 days of delivery; quote the order id; never promise dates. ".repeat(40);
const question = (q) => `USER: ${q}`;

console.log("1. Stable prefix, breakpoint after the policy");
console.log(send(0, [tools, policy, question("Where is order 1182?")], 1));
console.log(send(2, [tools, policy, question("Can I return a lamp?")], 1));
console.log(send(6, [tools, policy, question("Refund order 77?")], 1));   // 4 minutes after the last hit
console.log(send(12, [tools, policy, question("Cancel order 9?")], 1));   // 6 minutes after the last hit

console.log("2. Same tools in a different order, then the original order again");
const reordered = [...toolList].reverse().join("\n");
console.log(send(13, [reordered, policy, question("Where is order 1182?")], 1));
console.log(send(14, [tools, policy, question("Where is order 1182?")], 1));

console.log("3. A timestamp at the start of the prompt");
for (const m of [20, 21]) console.log(send(m, [`TIME: 2026-12-22T10:${m}`, tools, policy, question("Hi")], 2));

console.log("4. Breakpoint on the block that changes");
console.log(send(30, [tools, policy, question("Order 5?")], 2));
console.log(send(31, [tools, policy, question("Order 6?")], 2));

console.log("5. A short prompt");
console.log(send(40, ["You are a helpful assistant.", question("Hi")], 0));
```

Running `node cache-sim.mjs` with Node.js 24 prints:

```text
1. Stable prefix, breakpoint after the policy
t= 0m  miss:  write 1268, uncached 7
t= 2m  hit:   read 1268, uncached 7
t= 6m  hit:   read 1268, uncached 6
t=12m  miss:  write 1268, uncached 6 (entry expired)
2. Same tools in a different order, then the original order again
t=13m  miss:  write 1268, uncached 7
t=14m  hit:   read 1268, uncached 7
3. A timestamp at the start of the prompt
t=20m  miss:  write 1274, uncached 2
t=21m  miss:  write 1274, uncached 2
4. Breakpoint on the block that changes
t=30m  miss:  write 1272, uncached 0
t=31m  miss:  write 1272, uncached 0
5. A short prompt
t=40m  not cached: prefix 7 tokens is under 1024
```

Each case matches a documented failure. The hit at minute 6 comes four minutes after the last hit, because Anthropic's 5-minute cache "is refreshed for no additional cost each time the cached content is used"; the miss at minute 12 comes six minutes after it. Reordering tools changes the prefix; Gemini's guide lists "Mutating or reordering non-deferred `tools`" as invalidating tools, system instruction and all turns. A timestamp in front of the stable text makes every request new. Case 4 is the mistake Anthropic's page walks through: with the breakpoint on the per-request block, "You pay for a fresh cache write on every request and never get a read." The fix is a breakpoint "on the last block that stays identical across requests".

## Minimum lengths, lifetimes and prices

As documented on 22 December 2026. Multipliers are of the model's base input price; check the model's own row on the pricing page.

| | Anthropic | OpenAI, GPT-5.6 and later | Gemini |
|---|---|---|---|
| Turned on by | `cache_control` in the request | Default (implicit); explicit breakpoints optional | Default (implicit) |
| Minimum prefix | 512 on Claude 5-series models except Sonnet 5; 1,024 on Sonnet 5, Opus 4.8, Sonnet 4.6 and Opus 4.1; 2,048 on Opus 4.7 and Mythos Preview; 4,096 on Opus 4.6, Opus 4.5 and Haiku 4.5 | 1,024 visible input tokens | 4,096 on Gemini 4 and Gemini 3; 2,048 on Gemini 2.5 |
| Lifetime | 5 minutes, refreshed on each hit; 1 hour as an option | At least 30 minutes; 12 hours as an option (Responses API) | Best effort, up to 24 hours in memory, no guarantee; on Gemini 4 from 12 January 2027, a 5-minute minimum |
| Cache write | 1.25x (5 minutes), 2x (1 hour) | 1.25x (30 minutes), 2.5x (12 hours) | No surcharge; on Gemini 4, 1.25x from 12 January 2027 |
| Cache read | 0.1x; 0.05x on Claude Opus 5.5 and 5.6 and Sonnet 5.5 and 5.6; 0.025x on Fable and Mythos 5.1 and 5.2 | 0.1x; 0.05x on GPT-6.3 Astra, GPT-6.2 Astra, GPT-6.2 Sol, GPT-6.1 Sol and GPT-6.1 Terra | 0.05x on Gemini 4; up to 90% off on Gemini 3 and 2.5 |
| Rate limits | "cache hits are not deducted against your rate limit" | "Cached input tokens still count toward tokens-per-minute limits" | Cached tokens "count 1:1 toward standard tokens per minute (TPM) limits" |
| Not shared across | Organisations; also workspaces on the Claude API | Organisations and regional processing boundaries | Projects |

Older OpenAI models work differently: implicit breakpoints at fixed intervals, `prompt_cache_retention` instead of `prompt_cache_options.ttl`, and no cache-write charge. A prompt below the minimum is simply not cached. Anthropic: the API "returns no error", and both cache fields read 0.

A write only pays off if it is read. OpenAI's guide does the arithmetic for its 0.1x read and 1.25x write rates: "writing a prefix once and fully reusing it once costs 1.35× its ordinary input cost, compared with 2× for processing it twice without caching. Across ten requests, one write and nine full reads cost 2.15×". For traffic that never repeats a prefix, writes are pure cost: Google's page says single-turn or unique-prompt workloads on Gemini 4 that "rarely repeat context will pay 1.25x on cacheable input tokens starting January 12, 2027, unless you turn off cache writes". Anthropic advises the 5-minute cache for prompts sent "more often than every 5 minutes", and the 1-hour cache for gaps between 5 minutes and an hour.

## What breaks a cache

From the three providers' lists:

- **Anything earlier in the prompt changes.** Anthropic: changing tool definitions "invalidates the entire cache"; changing the system prompt invalidates it and the messages after it. Gemini and OpenAI say the same of their own orders.
- **Dynamic values at the top.** Timestamps, request ids or user names in the system prompt. Put them in the last message.
- **Unstable serialisation.** Anthropic warns that some languages "randomize key order during JSON conversion"; Gemini lists "Reordering JSON keys or file arrays across calls".
- **Changed settings.** Thinking or effort settings (all three), `tool_choice` and images (Anthropic), the model and `reasoning.effort` (OpenAI), `thinking_level` (Gemini: it "invalidates 100% of the prefix because it serializes first").
- **Rewritten history.** Summarising or compacting earlier turns changes the prefix; OpenAI says to "Append new messages rather than rewriting earlier turns", and extending an earlier message instead of adding a new one can also lose reuse.
- **Time.** Gaps longer than the lifetime, and on Gemini eviction under load ("priming or periodic keep-alive requests do not guarantee that a prefix stays cached").

## Reading the usage fields

The usage object tells you whether caching worked, and each API counts input differently:

| | Uncached input | Cache read | Cache write |
|---|---|---|---|
| Anthropic | `input_tokens`: only "tokens after the last cache breakpoint" | `cache_read_input_tokens` | `cache_creation_input_tokens`, split in `cache_creation` by lifetime |
| OpenAI | `input_tokens` minus the two fields on the right | `input_tokens_details.cached_tokens` | `input_tokens_details.cache_write_tokens`, split in `cache_write_tokens_details` |
| Gemini (Interactions API) | `total_input_tokens` minus `total_cached_tokens` | `total_cached_tokens` | Not reported separately |

On Anthropic, total input is the sum of the three fields; on OpenAI and Gemini, the input total already includes the cached part. Mixing these up double-counts or undercounts. This script prices the example usage objects from each provider's caching docs:

```js
// cache-cost.mjs: price the input side of a response from its cache usage fields, for three providers.
// Run: node cache-cost.mjs
// Usage objects are copied from examples in each provider's caching docs (Gemini's is built from the turn-2 row
// of its follow-up table), read 22 December 2026.
// Prices are USD per million tokens from that date. They change: pass in current ones.

const PRICES = {
  // input = base rate; read = cache read; shortWrite / longWrite = cache writes for the two lifetimes.
  "claude-sonnet-5-5": { input: 2.0, read: 0.1, shortWrite: 2.5, longWrite: 4.0 },  // 5 min / 1 h
  "gpt-6.2-sol": { input: 2.0, read: 0.1, shortWrite: 2.5, longWrite: 5.0 },        // 30 min / 12 h
  "gemini-4-neon": { input: 3.0, read: 0.15, shortWrite: 3.0, longWrite: 3.0 },     // no write surcharge before 12 Jan 2027
};

// Normalise each provider's fields to: uncached, read, shortWrite, longWrite (tokens).
const readers = {
  // Anthropic: input_tokens counts only the tokens after the last breakpoint; reads and writes are separate.
  anthropic: (u) => ({
    uncached: u.input_tokens,
    read: u.cache_read_input_tokens,
    shortWrite: u.cache_creation?.ephemeral_5m_input_tokens ?? u.cache_creation_input_tokens,
    longWrite: u.cache_creation?.ephemeral_1h_input_tokens ?? 0,
  }),
  // OpenAI: input_tokens is the whole prompt; cached_tokens and cache_write_tokens are parts of it.
  openai: (u) => {
    const d = u.input_tokens_details;
    return {
      uncached: u.input_tokens - d.cached_tokens - d.cache_write_tokens,
      read: d.cached_tokens,
      shortWrite: d.cache_write_tokens_details?.ttl_30m_tokens ?? d.cache_write_tokens,
      longWrite: d.cache_write_tokens_details?.ttl_12h_tokens ?? 0,
    };
  },
  // Gemini Interactions API: total_cached_tokens is part of total_input_tokens.
  gemini: (u) => ({
    uncached: u.total_input_tokens - u.total_cached_tokens,
    read: u.total_cached_tokens, shortWrite: 0, longWrite: 0,
  }),
};

function inputCost(n, p) {
  const withCache = n.uncached * p.input + n.read * p.read + n.shortWrite * p.shortWrite + n.longWrite * p.longWrite;
  const total = n.uncached + n.read + n.shortWrite + n.longWrite;
  return { total, withCache: withCache / 1e6, noCache: (total * p.input) / 1e6 };
}

const examples = [
  { provider: "anthropic", model: "claude-sonnet-5-5", usage: { input_tokens: 2048, cache_read_input_tokens: 1800,
      cache_creation_input_tokens: 248, output_tokens: 503,
      cache_creation: { ephemeral_5m_input_tokens: 148, ephemeral_1h_input_tokens: 100 } } },
  { provider: "openai", model: "gpt-6.2-sol", usage: { input_tokens: 12000, input_tokens_details: {
      cached_tokens: 4000, cache_write_tokens: 7000,
      cache_write_tokens_details: { ttl_30m_tokens: 3000, ttl_12h_tokens: 4000 } } } },
  { provider: "gemini", model: "gemini-4-neon", usage: { total_input_tokens: 10400, total_cached_tokens: 7950 } },
];

for (const { provider, model, usage } of examples) {
  const n = readers[provider](usage);
  const c = inputCost(n, PRICES[model]);
  console.log(`${model.padEnd(18)} prompt ${String(c.total).padStart(5)}: uncached ${n.uncached}, read ${n.read}, ` +
    `writes ${n.shortWrite}+${n.longWrite}  input $${c.withCache.toFixed(5)} (no cache $${c.noCache.toFixed(5)})`);
}

// Check against OpenAI's own worked example: $1 input, $0.10 cached, writes at 1.25x and 2.5x.
const check = inputCost(readers.openai(examples[1].usage), { input: 1, read: 0.1, shortWrite: 1.25, longWrite: 2.5 });
console.log(`OpenAI guide example at $1 per million: $${check.withCache.toFixed(5)}`);
```

Running `node cache-cost.mjs` with Node.js 24 prints:

```text
claude-sonnet-5-5  prompt  4096: uncached 2048, read 1800, writes 148+100  input $0.00505 (no cache $0.00819)
gpt-6.2-sol        prompt 12000: uncached 1000, read 4000, writes 3000+4000  input $0.02990 (no cache $0.02400)
gemini-4-neon      prompt 10400: uncached 2450, read 7950, writes 0+0  input $0.00854 (no cache $0.03120)
```

```text
OpenAI guide example at $1 per million: $0.01515
```

The last line matches OpenAI's own worked figure. The Anthropic example's usage comes from a request that does not name a model, and the Gemini one is turn 2 of the guide's "short chat follow-up" (10,000 tokens, then 400 more); both are priced here at one model's rates. The OpenAI row costs more with caching than without: 7,000 of its 12,000 tokens are writes, and the 12-hour writes cost 2.5 times the input rate. For a whole feature, use a cache hit rate in [how to estimate the cost of an LLM feature](/learn/effective-ai/estimate-llm-cost).

## Make caching work

1. Order the prompt from stable to changing: tools, instructions, reference documents, then history, then the new message.
2. Keep the stable part byte-for-byte identical: fixed tool order, sorted JSON keys, no timestamps.
3. Check the minimum for your model, and put the breakpoint after the last stable block.
4. Keep model, thinking and effort settings the same within a conversation ([reasoning models vs standard LLMs](/learn/effective-ai/reasoning-models-vs-standard-models)).
5. Log the cache fields on every call and watch the hit rate: cached tokens over total input tokens.

## Further reading

- [Prompt caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching) and [Pricing](https://platform.claude.com/docs/en/about-claude/pricing) (Claude Docs)
- [Prompt caching](https://developers.openai.com/api/docs/guides/prompt-caching) and [Pricing](https://developers.openai.com/api/docs/pricing) (OpenAI API docs)
- [Context caching](https://aistudio.google.com/docs/caching) and [Gemini Developer API pricing](https://aistudio.google.com/docs/pricing) (Google AI Studio)
- Related guides: [How to estimate the cost of an LLM feature](/learn/effective-ai/estimate-llm-cost), [Controlling LLM and agent costs](/learn/operations/llm-cost-control), [Context window vs max output tokens](/learn/effective-ai/context-window-vs-max-output-tokens), [Too many tools](/learn/agents/too-many-tools), glossary: [prompt caching](/glossary/prompt-caching)
