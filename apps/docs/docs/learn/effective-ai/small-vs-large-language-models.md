---
title: "Small vs large language models: when to use each"
sidebarTitle: "Small vs large models"
description: "Small models are cheaper, faster and can run on your own hardware; large ones do better on hard, open-ended work. What size changes, and a cascade in code."
level: beginner
about: small-language-model
related: [small-language-model, reasoning-model, token-llm, context-window, eval]
---

# Small vs large language models

A <Term id="small-language-model">small language model</Term> has far fewer parameters than the largest models. It costs less per token, answers faster, and can run on a single consumer GPU, a laptop or a phone. A large model does better on hard, open-ended work: multi-step reasoning, long agent runs, tasks the prompt cannot fully specify. On a narrow, well-specified task, such as a label, an extraction or a short rewrite, a small model may be enough, and your own test set is the only way to know. One design uses both: the small model for the bulk of the calls, a check in code, and the large model only where the check fails.

## What "small" means

There is no agreed cut-off, and three things blur the comparison.

**Hosted providers do not publish sizes.** They describe tiers instead. As of 28 December 2026, Anthropic's models overview describes Claude Haiku 5.5 as "For high-volume, latency-sensitive tasks such as classification, extraction, and routing", and OpenAI's models page calls GPT-6 Luna "Our most efficient model for focused, high-volume tasks." Neither gives a parameter count.

**Open-weight models do publish sizes, and they come in families.** Google's Gemma 4 model card lists five sizes, E2B, E4B, 12B, 26B A4B and 31B, and says they are deployable "in environments ranging from high-end phones to laptops and servers". OpenAI's open-weight gpt-oss models come in two: `gpt-oss-20b`, "for lower latency, and local or specialized use cases (21B parameters with 3.6B active parameters)", and `gpt-oss-120b`, which fits "into a single 80GB GPU" (the Hugging Face model card).

**Total and active parameters differ.** In a mixture-of-experts model, only some parameters work on each token. The Gemma 4 card gives its 26B A4B model 25.2B total and 3.8B active parameters, and says it "runs almost as fast as a 4B-parameter model". Memory is a different matter: the Gemma 4 overview says "all 26 billion parameters must be loaded into memory". So a model can be small in speed and large in the hardware it needs.

## What the scaling research says, and does not

Hoffmann et al., "Training Compute-Optimal Large Language Models" (arXiv 2203.15556, March 2022), known as the Chinchilla paper, studied how model size and training data trade off. Its question: "Given a fixed FLOPs budget, how should one trade-off model size and the number of training tokens?"

Its answer, from the abstract: "for compute-optimal training, the model size and the number of training tokens should be scaled equally: for every doubling of model size the number of training tokens should also be doubled." The authors tested it by training Chinchilla, a 70-billion-parameter model, on 1.4 trillion tokens with the same compute budget as their 280-billion-parameter Gopher, and report that "Chinchilla uniformly and significantly outperforms Gopher (280B), GPT-3 (175B), Jurassic-1 (178B), and Megatron-Turing NLG (530B) on a large range of downstream evaluation tasks." They add that this "also means that Chinchilla uses substantially less compute for fine-tuning and inference".

What it does not claim:

- **It is about training, at a fixed budget.** It says how to split a given amount of training compute between parameters and data. It does not say a small model beats a large one trained with more compute.
- **"Small" means 70B.** Chinchilla is small next to Gopher, not next to a model that runs on a phone.
- **It is not a guide to deployment.** Inference cost appears as a benefit of the smaller model, not as part of the optimisation, and the paper compares models on benchmarks, not on your task.
- **It lists its own limits.** The authors write that "we only have two comparable training runs at large scale (Chinchilla and Gopher)", and that their runs "have all been trained on less than an epoch of data".

The lesson is modest: parameter count alone does not settle quality, because training matters too. Whether a small model is good enough is a question your own test set answers.

## What a model card shows

Google's Gemma 4 model card makes the gap concrete for one family. These are Google's figures for the instruction-tuned models, read on 28 December 2026:

| Benchmark (Gemma 4 card) | E2B | E4B | 12B | 26B A4B | 31B |
|---|---|---|---|---|---|
| MMLU Pro | 60.0% | 69.4% | 77.2% | 82.6% | 85.2% |
| GPQA Diamond | 43.4% | 58.6% | 78.8% | 82.3% | 84.3% |
| LiveCodeBench v6 | 44.0% | 52.0% | 72.0% | 77.1% | 80.0% |
| Tau2 (average over 3) | 24.5% | 42.2% | 69.0% | 68.2% | 76.9% |
| Memory to load, 4-bit (Q4_0) | 2.9 GB | 4.5 GB | 6.7 GB | 14.4 GB | 17.5 GB |

The memory row is from the Gemma 4 overview, whose estimates "only account for the memory required to load the static model weights", not the context. The card calls the 128K-context E2B and E4B "the small models" and the 256K-context sizes "the medium models". Three things stand out. The gap is wide on hard reasoning (GPQA Diamond) and on the agent benchmark (Tau2), and narrower on MMLU Pro. The 26B A4B model, with 3.8B active parameters, is within 3 points of the dense 31B on MMLU Pro, GPQA Diamond and LiveCodeBench, but 8.7 points behind on Tau2, where the dense 12B scores slightly higher (69.0%). And the same table gives Gemma 4 E4B 69.4% on MMLU Pro against 67.6% for the previous generation's Gemma 3 27B (run without thinking): a newer small model can match an older large one on some tests.

Google's overview puts the trade-off in one sentence: "Models with higher parameters and bit counts (higher precision) are generally more capable, but are more expensive to run in terms of processing cycles, memory cost and power consumption. Models with lower parameters and bit counts (lower precision) have less capabilities, but may be sufficient for your AI task." Your own test set still decides ([how to choose an LLM](/learn/effective-ai/choosing-an-llm)).

## Side by side

| | Small model | Large model |
|---|---|---|
| Price per token (dated examples, USD per million, 28 Dec 2026) | Claude Haiku 5.5 from $0.10 in / $0.50 out; GPT-6 Luna $0.10 / $0.50 | Claude Fable 5.2 $8 / $40; GPT-6.3 Astra $8 / $40 |
| Latency | Lower: Anthropic lists Claude Haiku 5.5 as "Fastest" | Higher: Claude Fable 5.2 is "Moderate", and reasoning adds more |
| Where it can run | Hosted, or open weights on one consumer GPU, a laptop or a phone | Hosted, or open weights on a data-centre GPU (gpt-oss-120b fits one 80GB GPU) |
| Hard multi-step reasoning, long agent runs | Weaker (see GPQA Diamond and Tau2 above) | Stronger |
| Narrow, well-specified tasks | Can be enough; test it | Works, at a higher price |
| Context window | Not a rule: Claude Haiku 5.5 lists 1M tokens, like the larger Claude models; Gemma 4 E2B lists 128K | gpt-oss-120b lists 131,072; Claude Opus 5.6 lists 1M tokens |
| Fine-tuning | Less compute and memory to train and serve | More of both |
| Data path | Can stay on a laptop or phone | Stays on your hardware only if you run it on GPUs you own |

The prices are from Anthropic's models overview and OpenAI's pricing page; Claude Haiku 5.5 costs more for prompts over 100,000 tokens, and GPT-6 Luna for prompts over 272,000. Reasoning tokens are billed as output ([reasoning models vs standard models](/learn/effective-ai/reasoning-models-vs-standard-models)).

## Which to use when

**Use a small model when** the task is narrow and checkable (classify, extract, route, rewrite to a template), the volume is high, the latency budget is tight, or the data must stay on hardware you control. A worker agent with one clear job is a candidate ([supervisor and workers](/learn/agents/supervisor-and-workers)).

**Use a large model when** the task is open-ended or needs several steps of reasoning, when an agent must plan over many tool calls, when a wrong answer is costly and hard to detect, or when your test set shows the small one failing and a better prompt does not fix it.

**Use both when** most inputs are easy and a few are hard. A router decides before any model answers, from the input alone ([LLM routing](/learn/patterns/llm-routing)). A cascade asks the small model first, checks its answer, and sends only the failures to the large model. Anthropic's "Building effective agents" names the routing version: "Routing easy/common questions to smaller, cost-efficient models like Claude Haiku 4.5 and hard/unusual questions to more capable models like Claude Sonnet 4.5 to optimize for best performance."

## A cascade in code

The script below extracts an invoice id, an amount and a currency from short emails. A small model answers first; a check in code accepts its answer or escalates to a large model. It is plain JavaScript for Node.js 24, with no packages, key or network. Both models are stubs with fixed behaviour, and the prices are example inputs, not any provider's. Save it as `cascade.mjs` and run `node cascade.mjs`.

```js
// cascade.mjs: try a small model first, check its answer in code, escalate to a large model on a failed check.
// Both models are stubs with fixed behaviour; prices are example inputs, not any provider's.

const PRICES = { small: { in: 0.2, out: 1 }, large: { in: 5, out: 25 } }; // USD per million tokens
const OUT_TOKENS = { small: 40, large: 300 }; // the large stub "thinks" before it answers

const cases = [
  { id: 'c1', text: 'Invoice INV-1001: total €120.00', expect: { invoice: 'INV-1001', amount: 120, currency: 'EUR' } },
  { id: 'c2', text: 'INV-1002 amount due: $75.50', expect: { invoice: 'INV-1002', amount: 75.5, currency: 'USD' } },
  { id: 'c3', text: 'Please pay invoice number 1003 (EUR 300)', expect: { invoice: 'INV-1003', amount: 300, currency: 'EUR' } },
  { id: 'c4', text: 'INV-1004. Subtotal €90.00, VAT €18.00, total €108.00', expect: { invoice: 'INV-1004', amount: 108, currency: 'EUR' } },
  { id: 'c5', text: 'INV-1005, £42 for the extra seats', expect: { invoice: 'INV-1005', amount: 42, currency: 'GBP' } },
  { id: 'c6', text: 'Re: INV-1006, we owe you 1.250,00 €', expect: { invoice: 'INV-1006', amount: 1250, currency: 'EUR' } },
  { id: 'c7', text: 'INV-1007 total: $9.99', expect: { invoice: 'INV-1007', amount: 9.99, currency: 'USD' } }
];

const SYMBOLS = { '€': 'EUR', $: 'USD', '£': 'GBP' };

// Small stub: a pattern matcher. It takes the first amount that follows a currency symbol.
function smallModel(text) {
  const invoice = text.match(/INV-\d{4}/)?.[0] ?? null;
  const m = text.match(/([€$£])(\d+(?:\.\d+)?)/);
  return { invoice, amount: m ? Number(m[2]) : null, currency: m ? SYMBOLS[m[1]] : null };
}

// Large stub: scripted to return the expected answer.
const largeModel = (text) => cases.find((c) => c.text === text).expect;

// Every number written in the text, in either 1,250.00 or 1.250,00 style.
function numbersIn(text) {
  return (text.match(/\d[\d.,]*\d|\d/g) ?? []).map((s) =>
    /^\d{1,3}(\.\d{3})*(,\d+)?$/.test(s) && s.includes(',') ? Number(s.replace(/\./g, '').replace(',', '.')) : Number(s.replace(/,/g, ''))
  );
}

// The check that decides escalation: right shape, known currency, and an amount that appears in the source.
function check(answer, text) {
  if (!/^INV-\d{4}$/.test(answer.invoice ?? '')) return 'bad invoice id';
  if (!['EUR', 'USD', 'GBP'].includes(answer.currency)) return 'bad currency';
  if (!(answer.amount > 0) || !numbersIn(text).includes(answer.amount)) return 'amount not in text';
  return null;
}

const tokensIn = (text) => 200 + Math.ceil(text.length / 4); // prompt plus the email
const costOf = (size, text) => (tokensIn(text) * PRICES[size].in + OUT_TOKENS[size] * PRICES[size].out) / 1e6;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

let cascadeCost = 0, largeOnlyCost = 0, escalated = 0, cascadeRight = 0, largeRight = 0;
for (const c of cases) {
  largeOnlyCost += costOf('large', c.text);
  if (same(largeModel(c.text), c.expect)) largeRight++;
  cascadeCost += costOf('small', c.text);
  let answer = smallModel(c.text);
  const problem = check(answer, c.text);
  if (problem) {
    escalated++;
    cascadeCost += costOf('large', c.text);
    answer = largeModel(c.text);
  }
  const right = same(answer, c.expect);
  if (right) cascadeRight++;
  console.log(`${c.id} ${problem ? `escalated (${problem})` : 'small passed the check'}${right ? '' : ', WRONG: ' + JSON.stringify(answer)}`);
}

const per1000 = (x) => ((x / cases.length) * 1000).toFixed(2);
console.log(`escalated ${escalated}/${cases.length}; cascade right ${cascadeRight}/${cases.length}, large only right ${largeRight}/${cases.length}`);
console.log(`cost per 1,000 emails: cascade $${per1000(cascadeCost)}, large only $${per1000(largeOnlyCost)}`);
```

The output:

```text
c1 small passed the check
c2 small passed the check
c3 escalated (bad invoice id)
c4 small passed the check, WRONG: {"invoice":"INV-1004","amount":90,"currency":"EUR"}
c5 small passed the check
c6 escalated (bad currency)
c7 small passed the check
escalated 2/7; cascade right 6/7, large only right 7/7
cost per 1,000 emails: cascade $2.52, large only $8.54
```

What to notice:

- **The check decides the cost.** Two of seven emails went to the large model, so the cascade cost under a third of sending everything there. Every escalated email pays for both calls.
- **The check also decides the quality.** On `c4` the small model took the subtotal, €90. That number is in the email, so the check passed it, and the cascade got the answer wrong. A cascade is only as good as its check. A stricter one (when the email says "total", the amount must follow that word) would have caught it.
- **Escalation reasons are data.** They show which inputs the small model cannot handle: here, invoice ids without the `INV-` prefix and amounts written before the currency sign. Those are candidates for a better prompt, a fine-tuned small model, or a route that sends them to the large model up front.
- **Checks in code are cheap and repeatable.** A second model could judge the answer instead, at one more call per case ([LLM-as-judge vs deterministic checks](/learn/testing/llm-as-judge-vs-deterministic-checks)).

To estimate the saving at your own volumes and prices, see [how to estimate the cost of an LLM feature](/learn/effective-ai/estimate-llm-cost).

## Further reading

- [Training Compute-Optimal Large Language Models](https://arxiv.org/abs/2203.15556) (arXiv 2203.15556, Hoffmann et al., 2022)
- [Gemma 4 model card](https://gemma.ai/models/gemma-4/model-card/) and [Gemma 4 model overview](https://gemma.ai/models/gemma-4/) (Google)
- [gpt-oss-20b model card](https://huggingface.co/openai/gpt-oss-20b) (OpenAI, on Hugging Face) and [gpt-oss-20b](https://developers.openai.com/api/docs/models/gpt-oss-20b) (OpenAI API docs)
- [Models overview](https://platform.claude.com/docs/en/about-claude/models/overview) (Anthropic docs) and [Models](https://developers.openai.com/api/docs/models) (OpenAI API docs)
- [Building effective agents](https://www.anthropic.com/engineering/building-effective-agents) (Anthropic engineering): routing to smaller and more capable models
- Related guides: [How to choose an LLM](/learn/effective-ai/choosing-an-llm), [LLM routing](/learn/patterns/llm-routing), [Reasoning models vs standard models](/learn/effective-ai/reasoning-models-vs-standard-models), [RAG vs fine-tuning](/learn/agents/rag-vs-fine-tuning)
