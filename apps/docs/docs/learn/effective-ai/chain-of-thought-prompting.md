---
title: "Chain-of-thought prompting: when step by step helps"
sidebarTitle: "Chain-of-thought prompting"
description: "Chain-of-thought prompting has a model write its reasoning steps before the answer. Where it came from, how to use it, and when reasoning models skip it."
level: beginner
about: chain-of-thought
related: [chain-of-thought, few-shot-prompting, token-llm, context-window, eval]
---

# Chain-of-thought prompting

<Term id="chain-of-thought">Chain-of-thought prompting</Term> asks a language model to write out the intermediate steps of a problem before it gives the answer, either by showing worked examples that include the steps or by adding a line such as "Let's think step by step". It was shown in 2022 to raise accuracy on arithmetic, commonsense and symbolic reasoning tasks for large models. Reasoning models now do this work internally before they answer, and OpenAI's guide for them says to avoid chain-of-thought prompts; Anthropic describes written-out reasoning as a fallback for when a model's thinking is off.

## What a chain of thought is

The term comes from "Chain-of-Thought Prompting Elicits Reasoning in Large Language Models" (Wei et al., 2022). The paper defines a chain of thought as "a series of intermediate natural language reasoning steps that lead to the final output". Instead of showing the model questions and bare answers, each example in the prompt is a triple: input, chain of thought, output.

Figure 1 of the paper shows the difference. The standard prompt teaches by example that an answer looks like this:

```text
Q: Roger has 5 tennis balls. He buys 2 more cans of tennis balls. Each can has 3 tennis balls. How many tennis balls does he have now?
A: The answer is 11.
```

The chain-of-thought prompt gives the same example with its working:

```text
Q: Roger has 5 tennis balls. He buys 2 more cans of tennis balls. Each can has 3 tennis balls. How many tennis balls does he have now?
A: Roger started with 5 balls. 2 cans of 3 tennis balls each is 6 tennis balls. 5 + 6 = 11. The answer is 11.
```

Asked a new question about a cafeteria's apples, the model in the figure answers "The answer is 27." after the standard prompt (wrong) and writes the subtraction and addition steps, ending "The answer is 9.", after the chain-of-thought prompt (right).

This is <Term id="few-shot-prompting">few-shot prompting</Term> with one change: the examples show the method, not only the result. [Zero-shot vs few-shot prompting](/learn/effective-ai/zero-shot-vs-few-shot-prompting) covers the general technique.

## Why it can help

Section 2 of the paper lists four reasons. Three of them bear on how you use the technique:

- A chain of thought "allows models to decompose multi-step problems into intermediate steps, which means that additional computation can be allocated to problems that require more reasoning steps." Each written step is more generated text, so the model does more work before committing to an answer.
- It "provides an interpretable window into the behavior of the model", with the paper's own caveat that "fully characterizing a model's computations that support an answer remains an open question".
- It needs no training: it "can be readily elicited in sufficiently large off-the-shelf language models simply by including examples of chain of thought sequences into the exemplars of few-shot prompting."

The word "sufficiently" matters. In Section 3.2 the paper calls chain-of-thought prompting "an emergent ability of model scale": it "does not positively impact performance for small models, and only yields performance gains when used with models of ∼100B parameters." Smaller models "produced fluent but illogical chains of thought, leading to lower performance than standard prompting."

## Zero-shot chain of thought

A few months later, "Large Language Models are Zero-Shot Reasoners" (Kojima et al., 2022) showed that you can skip the worked examples. Its abstract reports that large models "are decent zero-shot reasoners by simply adding "Let's think step by step" before each answer".

The paper's method, which it calls Zero-shot-CoT, uses two prompts (Section 3.1):

1. **Reasoning extraction.** The question goes into the template "Q: [X]. A: [T]", where the trigger T is "Let's think step by step". The model writes its reasoning.
2. **Answer extraction.** The question, the reasoning and an answer trigger are sent again together. For maths problems the trigger is "Therefore, the answer (arabic numerals) is", and the model completes it with the answer.

The paper sums up the trade-off: few-shot chain of thought "requires careful human engineering of a few prompt examples with specific answer formats per task, while Zero-shot-CoT requires less engineering but requires prompting LLMs twice."

## Reasoning models changed the advice

Both papers studied models that answer straight away unless the prompt makes them show their work. Reasoning models generate reasoning tokens of their own before the answer, and Claude models can do the same when thinking is on. The provider guides give different advice for them:

- **OpenAI, reasoning models.** The [reasoning best practices](https://developers.openai.com/api/docs/guides/reasoning-best-practices) guide says: "Avoid chain-of-thought prompts: Since these models perform reasoning internally, prompting them to "think step by step" or "explain your reasoning" is unnecessary." It also says such techniques "may not enhance performance (and can sometimes hinder it)".
- **Anthropic, Claude.** The [prompting best practices](https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/claude-prompting-best-practices) page lists "Manual chain-of-thought (CoT) prompting as a fallback": "When thinking is off, you can still encourage step-by-step reasoning by asking Claude to think through the problem before it answers. Ask it to put the final answer in `<answer>` tags so you can extract it." The same item warns that "Some models might decline a prompt that asks them to write their reasoning, for example in `<thinking>` tags. On those models, rely on thinking instead."

Anthropic's [refusals page](https://platform.claude.com/docs/en/build-with-claude/refusals-and-fallback#keep-reasoning-in-thinking-blocks) names that refusal category, `reasoning_extraction`, and lists triggers such as "A `<thinking>`, `<reasoning>`, or scratchpad section that the model fills in before it answers" and a reasoning field in JSON output. It lists the models that may return it, including Claude Opus 5.5 and Claude Sonnet 5.5, and says "You can still ask Claude to explain its answer. Ask for a short explanation, the evidence behind a result, or a summary of the actions it took." A refusal is not free either: under "How refusals are billed", the same page says a refusal before any output "is billed when its `stop_details.category` is `"bio"`, `"frontier_llm"`, or `"reasoning_extraction"`", and a mid-stream refusal "bills the input tokens and the output already streamed at normal rates."

So the old "think step by step" line is not a safe default to paste into every prompt. Check what the model you use does on its own, and whether its reasoning is switched on for your request.

## Hidden reasoning still costs tokens

Whether reasoning is written in the answer or done internally, it is generated text, and you pay for it as output:

- OpenAI's [reasoning guide](https://developers.openai.com/api/docs/guides/reasoning): "While reasoning tokens are not visible via the API, they still occupy space in the model's context window and are billed as output tokens."
- Anthropic's [thinking pricing page](https://platform.claude.com/docs/en/build-with-claude/thinking/pricing): "The tokens that Claude uses to think are billed as output tokens, whether or not the response shows them." Its [thinking page](https://platform.claude.com/docs/en/build-with-claude/thinking) adds: "Thinking counts toward `max_tokens`, so leave room for both."

A written chain of thought has the same effect: a five-token answer can become a hundred-token answer. Reasoning also counts against the output limit, so a low limit can cut a response off before the answer appears ([context window vs max output tokens](/learn/effective-ai/context-window-vs-max-output-tokens)). To put numbers on it for a feature, see [how to estimate the cost of an LLM feature](/learn/effective-ai/estimate-llm-cost).

## The three prompt shapes in code

This script builds the three prompts for one word problem: standard few-shot, few-shot chain of thought (with the exemplar from Figure 1 of Wei et al.) and zero-shot chain of thought with Kojima et al.'s two stages. It then reads the final answer and checks every arithmetic step the reply wrote down.

The model is a stub that returns fixed replies, so the script runs without a key or network. The replies are written to mirror the pattern of Figure 1 and to include one deliberate slip; they are not a recording of any real model.

```js
// cot.mjs: three prompt shapes for one word problem, a stub model, and a check of the written steps.
// Run: node cot.mjs
// The stub returns fixed text so the script runs offline. It is not a real model's behaviour.

const QUESTION = "A shop had 23 apples. It used 20 for lunch and bought 6 more. How many apples does it have?";

// Exemplar adapted from Figure 1 of Wei et al. (2022).
const EXEMPLAR_Q = "Roger has 5 tennis balls. He buys 2 more cans of tennis balls. Each can has 3 tennis balls. How many tennis balls does he have now?";
const EXEMPLAR_COT = "Roger started with 5 balls. 2 cans of 3 tennis balls each is 6 tennis balls. 5 + 6 = 11. The answer is 11.";

const prompts = {
  standard: `Q: ${EXEMPLAR_Q}\nA: The answer is 11.\n\nQ: ${QUESTION}\nA:`,
  "few-shot CoT": `Q: ${EXEMPLAR_Q}\nA: ${EXEMPLAR_COT}\n\nQ: ${QUESTION}\nA:`,
  "zero-shot CoT": `Q: ${QUESTION}\nA: Let's think step by step.`, // stage 1 of Kojima et al. (2022)
};

// Stub model: one fixed reply per prompt shape, standing in for a real call.
const REPLIES = {
  standard: "The answer is 27.",
  "few-shot CoT": "The shop had 23 apples. It used 20, so 23 - 20 = 3. It bought 6 more, so 3 + 6 = 9. The answer is 9.",
  "zero-shot CoT": "It starts with 23. After lunch it has 23 - 20 = 4. Then 4 + 6 = 10.",
};
const stubModel = async (shape) => REPLIES[shape];

// Stage 2 of zero-shot CoT: append an answer trigger and ask again. The stub answers from the last number.
const ANSWER_TRIGGER = "Therefore, the answer (arabic numerals) is";
const stubExtract = async (text) => ` ${text.match(/-?\d+/g).at(-1)}.`;

// Check every "a + b = c" or "a - b = c" the model wrote. A wrong step is visible only because it was written down.
function checkSteps(text) {
  return [...text.matchAll(/(\d+) ([+-]) (\d+) = (\d+)/g)].map(([step, a, op, b, c]) => {
    const want = op === "+" ? +a + +b : +a - +b;
    return { step, ok: want === +c, want };
  });
}

const roughTokens = (s) => Math.ceil(s.length / 4); // rough: about 4 characters per token

for (const shape of Object.keys(prompts)) {
  const reply = await stubModel(shape);
  const inputs = [prompts[shape]];  // text sent to the model, one entry per call
  const outputs = [reply];          // text the model wrote, one entry per call
  let answer = reply.match(/The answer is (-?\d+)/)?.[1];
  if (shape === "zero-shot CoT") {
    const stage2 = `${prompts[shape]} ${reply}\n${ANSWER_TRIGGER}`; // second call: prompt + reasoning + trigger
    const extracted = await stubExtract(reply);
    inputs.push(stage2);
    outputs.push(extracted);
    answer = extracted.match(/-?\d+/)[0];
  }
  const tokens = (texts) => texts.map(roughTokens).reduce((a, b) => a + b, 0);
  console.log(`${shape}: ${inputs.length} call(s), input ~${tokens(inputs)} tokens, output ~${tokens(outputs)} tokens, answer ${answer}`);
  for (const s of checkSteps(reply)) console.log(`  step "${s.step}": ${s.ok ? "ok" : `wrong, should be ${s.want}`}`);
}
```

Running `node cot.mjs` with Node.js 24 prints:

```text
standard: 1 call(s), input ~64 tokens, output ~5 tokens, answer 27
few-shot CoT: 1 call(s), input ~86 tokens, output ~25 tokens, answer 9
  step "23 - 20 = 3": ok
  step "3 + 6 = 9": ok
zero-shot CoT: 2 call(s), input ~90 tokens, output ~18 tokens, answer 10
  step "23 - 20 = 4": wrong, should be 3
  step "4 + 6 = 10": ok
```

What to take from it:

- **The answer needs a fixed place.** Each shape ends in a known phrase ("The answer is", or the stage-two trigger), so a program can read the answer without parsing the reasoning. Anthropic's `<answer>` tags do the same job.
- **Steps cost tokens.** The counts are rough (four characters per token), but the ratios hold: the two reasoning replies are about four and five times longer than the bare answer (18 and 25 tokens against 5). Zero-shot chain of thought also costs a second call, which sends the question and the reasoning again, so its input is larger than its short first prompt suggests (90 tokens over two calls).
- **Written steps can be checked, and can be wrong.** The zero-shot reply gets the subtraction wrong and carries the error to the end. The final answer is consistent with the steps and still wrong. Wei et al. list this among their limitations: "there is no guarantee of correct reasoning paths, which can lead to both correct and incorrect answers". The check catches it only because the steps are in the text.

## When to use it

- **The model reasons on its own** (a reasoning model, or thinking switched on): do not add "think step by step". Give a clear task and clear success criteria, and leave room in the output limit for the reasoning.
- **Reasoning is off and the task has several steps** (arithmetic, multi-step rules, planning): ask the model to work through the problem first and to put the answer in a fixed tag or phrase. If the format of the steps matters, show one or two worked examples. On newer models that may decline to write out their reasoning (the `reasoning_extraction` list above), turn thinking on instead: such a refusal can still be billed.
- **The task is a lookup, a label or a rewrite**: skip it. There are no steps to write, and you pay for the extra output on every call.
- **You need an explanation for a person**: ask for a short explanation of the result or the evidence behind it, rather than the model's full reasoning.
- **Either way, measure.** Run the same inputs with and without the change, and compare accuracy, output tokens and latency ([agent evals](/learn/testing/agent-evals)).

## Further reading

- [Chain-of-Thought Prompting Elicits Reasoning in Large Language Models](https://arxiv.org/abs/2201.11903), Wei et al., 2022 (arXiv): definition in Section 1, properties in Section 2, scale in Section 3.2, limitations in Section 6 (Discussion)
- [Large Language Models are Zero-Shot Reasoners](https://arxiv.org/abs/2205.11916), Kojima et al., 2022 (arXiv): two-stage prompting in Section 3.1
- [Reasoning best practices](https://developers.openai.com/api/docs/guides/reasoning-best-practices) and [Reasoning models](https://developers.openai.com/api/docs/guides/reasoning) (OpenAI API docs)
- [Prompting best practices: thinking and reasoning](https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/claude-prompting-best-practices), [Thinking](https://platform.claude.com/docs/en/build-with-claude/thinking) and [Refusals and fallback](https://platform.claude.com/docs/en/build-with-claude/refusals-and-fallback) (Claude Docs)
- Related guides: [Zero-shot vs few-shot prompting](/learn/effective-ai/zero-shot-vs-few-shot-prompting), [Context window vs max output tokens](/learn/effective-ai/context-window-vs-max-output-tokens), [How to estimate the cost of an LLM feature](/learn/effective-ai/estimate-llm-cost), [Prompt chaining](/learn/patterns/prompt-chaining), [Agent evals](/learn/testing/agent-evals)
