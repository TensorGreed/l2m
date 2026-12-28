---
title: "Prompt chaining: split a task into checked steps"
sidebarTitle: "Prompt chaining"
description: "Prompt chaining runs a task as a fixed sequence of model calls, with checks in code between them. When it fits, how it fails, and a runnable example."
level: beginner
about: prompt-chaining
related: [prompt-chaining, ai-orchestration, workflow-dag, structured-output, ai-agent]
---

# Prompt chaining

<Term id="prompt-chaining">Prompt chaining</Term> splits one task into a fixed sequence of model calls, where each call works on the output of the one before. Between the calls, plain code can check the intermediate result and stop the run if it is off track. Each call gets a smaller, easier job, which can make the whole more accurate than one large prompt, at the cost of extra calls and latency. It fits tasks you can break into the same steps every time.

## The problem it solves

Picture one prompt that must plan a product description, write it within a length limit, avoid claims the company cannot prove, and translate it into French. A model can try all of that in one go. When the result is wrong, you cannot tell which part failed, you cannot check the plan before the writing starts, and a fix to the translation instructions can change how the planning behaves.

Splitting the work gives each concern its own call and its own prompt, and gives your code a place to look at each result before the next step builds on it.

## The pattern

Anthropic's "Building effective agents" lists prompt chaining as the first of its workflow patterns. In its words, prompt chaining "decomposes a task into a sequence of steps, where each LLM call processes the output of the previous one." It adds that you can put "programmatic checks" on "any intermediate steps to ensure that the process is still on track", drawn as a "gate" in its diagram.

So a chain has two kinds of parts:

- **Steps**: model calls, each with a focused prompt. A step's input is the previous step's output, often together with the original request.
- **Gates**: checks in code between steps. A gate passes the result on, or stops the run with a reason. It costs no model call and behaves the same way every time.

The guide gives two examples. One is "Generating Marketing copy, then translating it into a different language." The other is "Writing an outline of a document, checking that the outline meets certain criteria, then writing the document based on the outline." The code below combines both.

A chain is a workflow, not an agent: you decide the steps and their order before the run starts, and the model never chooses what happens next. [Workflows vs agents](/learn/agents/workflows-vs-agents) explains that line, and [what is AI orchestration](/learn/patterns/what-is-ai-orchestration) places chaining among the other patterns.

## A chain with gates in code

The file below runs a three-step chain: outline, write, translate. A gate checks the outline and another checks the copy. It is plain JavaScript for Node.js 20 or later, with no packages, no key and no network. A stub model follows fixed rules in place of a real one, so the output shows the control flow, not real model quality.

```js
// A stub model: fixed rules stand in for a real LLM, so this runs offline.
async function callModel(prompt) {
  if (prompt.startsWith("OUTLINE")) {
    return prompt.includes("kettle")
      ? JSON.stringify({ headline: "Boil water in 90 seconds", points: ["1.7 litres", "auto shut-off", "two-year warranty"] })
      : JSON.stringify({ headline: "The best toaster ever made", points: ["four slots", "defrost setting", "crumb tray"] });
  }
  if (prompt.startsWith("WRITE")) {
    const { headline, points } = JSON.parse(prompt.slice(prompt.indexOf("{")));
    return `${headline}. It holds ${points[0]}, has ${points[1]} and comes with a ${points[2]}.`;
  }
  if (prompt.startsWith("TRANSLATE")) return "[fr] " + prompt.split("\n")[1];
}

// Gates: plain code between steps. Each returns a reason to stop, or null.
function checkOutline(text) {
  let outline;
  try { outline = JSON.parse(text); } catch { return "outline is not JSON"; }
  if (typeof outline.headline !== "string") return "outline has no headline";
  if (!Array.isArray(outline.points) || outline.points.length !== 3) return "outline needs exactly 3 points";
  if (/best|ever/i.test(outline.headline)) return "headline makes a claim we cannot prove";
  return null;
}
function checkCopy(text) {
  return text.length > 200 ? `copy is ${text.length} characters, limit 200` : null;
}

async function runChain(product) {
  const outline = await callModel(`OUTLINE a product description for: ${product}`);
  const outlineProblem = checkOutline(outline);
  if (outlineProblem) return { ok: false, stoppedAt: "outline", reason: outlineProblem };

  const copy = await callModel(`WRITE the description from this outline:\n${outline}`);
  const copyProblem = checkCopy(copy);
  if (copyProblem) return { ok: false, stoppedAt: "copy", reason: copyProblem };

  const french = await callModel(`TRANSLATE to French:\n${copy}`);
  return { ok: true, copy, french };
}

console.log(await runChain("electric kettle"));
console.log(await runChain("toaster"));
```

Save it as `chain.mjs` and run `node chain.mjs`. It prints:

```text
{
  ok: true,
  copy: 'Boil water in 90 seconds. It holds 1.7 litres, has auto shut-off and comes with a two-year warranty.',
  french: '[fr] Boil water in 90 seconds. It holds 1.7 litres, has auto shut-off and comes with a two-year warranty.'
}
{
  ok: false,
  stoppedAt: 'outline',
  reason: 'headline makes a claim we cannot prove'
}
```

What to notice:

- **The kettle passes both gates** and goes through all three steps.
- **The toaster stops after one call.** Its outline is valid JSON with three points, but the headline claims to be the best ever made. The gate catches it before any copy is written or translated, so the run spends one model call instead of three, and the result names the step and the reason.
- **The outline step returns JSON.** That is what makes the first gate easy to write: it parses the result and checks fields. With a real model, ask for a schema the provider enforces, and still validate in code ([JSON mode vs structured outputs](/learn/effective-ai/json-mode-vs-structured-outputs)).
- **Each step's prompt is short and single-purpose.** The translation step never sees the rules about claims; the outline step never sees French.

## Designing the gates

A gate is only as useful as what it checks. Good gates test things code can decide:

- **Format.** The result parses, has the fields the next step reads, and the values have the right types.
- **Counts and lengths.** Three points, under 200 characters, at least one source.
- **Rules you can write down.** No banned words, no prices that differ from the catalogue, every product name in the approved list.
- **Agreement with the input.** The order id in the draft is the one in the request.

When a gate fails, choose what happens: stop and report, retry the step once with the gate's reason added to its prompt, or send the case to a person. Put a limit on retries; a retry without a limit turns a chain into an open loop.

A gate can also be a model call, such as a classifier that rates the outline. That is useful for judgements code cannot make, but it is a model output too, and it can be wrong in ways a code check cannot. Prefer code where code can decide.

## When prompt chaining fits

The guide says the pattern "is ideal for situations where the task can be easily and cleanly decomposed into fixed subtasks", and states the trade plainly: "The main goal is to trade off latency for higher accuracy, by making each LLM call an easier task."

Use a chain when:

- the same steps apply to every input, in the same order;
- an intermediate result can be checked before the next step relies on it;
- one prompt doing everything gives results that are hard to debug or hard to keep stable.

Use something else when:

- **one call already works.** A chain adds latency and cost for each step. Keep the single call.
- **the parts do not depend on each other.** Run them side by side and combine the results in code; the guide calls this parallelization.
- **inputs need different handling.** Classify first and send each class down its own path (routing).
- **the steps depend on what earlier steps find**, so you cannot write them down in advance. That needs an [agent](/learn/agents/what-is-an-ai-agent), which chooses its next step at run time.

## How chains fail

- **Errors carry forward.** Each step trusts the one before. A wrong fact in the outline becomes a confident sentence in the copy and its translation. Gates catch only what they test.
- **Gates that check form, not truth.** Valid JSON with three points can still be wrong. Where accuracy matters, check content against a source of truth, or put a person at the end.
- **Lost context.** A later step sees only what you pass it. If the writing step gets just the outline, it cannot follow a tone the user asked for in the original request. Pass the original input along where a step needs it.
- **Latency adds up.** Steps run one after another, so a chain takes at least as long as all its calls together.
- **Changes ripple.** Rewording step one can change the shape of what step two receives. Test the chain end to end with a fixed set of inputs after any prompt or model change, not each prompt alone.

## Prompt chaining in L2M

In L2M, a chain is a workflow of **LLM Call** nodes joined by edges, with nodes such as **IF** or **Output Parser** as gates.

- **Steps.** An LLM Call node's **Prompt** is a template rendered against its input, and the node returns the model's reply as `answer` (also `text`). A step reads the previous step's reply with <span v-pre>`{{answer}}`</span>, or any earlier step's with <span v-pre>`{{results.<nodeId>.answer}}`</span>. The run's input, such as <span v-pre>`{{user_prompt}}`</span>, can be read in every node, so a later step can still see the original request ([templates and expressions](/runtime/templates-and-expressions)).
- **Gates.** An **IF** node evaluates a condition and routes the run to its true or false branch; the branch not taken is skipped. An **Output Parser** checks a reply against a JSON schema (required fields, string, number and boolean types, allowed values) and, when the check fails, asks the upstream model again with the error and the schema, up to 2 times by default, before the node fails.
- **Missing values.** With the workflow's **Strict templates** setting on, a template that finds no value fails the node instead of sending the next model an empty field.

The [branch on an LLM result](/recipes/branch-on-llm-output) recipe is a one-step version with an IF gate that runs on the built-in Echo model with no key. The [structured output recipe](/recipes/structured-output-json) puts an Output Parser after an LLM Call and needs a model, such as a local Ollama or a provider key.

## Further reading

- [Building effective agents](https://www.anthropic.com/engineering/building-effective-agents) (Anthropic engineering): prompt chaining, gates, and the other workflow patterns
- Related guides: [What is AI orchestration?](/learn/patterns/what-is-ai-orchestration), [Workflows vs agents](/learn/agents/workflows-vs-agents), [JSON mode vs structured outputs](/learn/effective-ai/json-mode-vs-structured-outputs), [Single agent vs multi-agent](/learn/patterns/single-agent-vs-multi-agent), [The evaluator-optimizer loop](/learn/patterns/evaluator-optimizer-loop)
- In L2M: [Templates and expressions](/runtime/templates-and-expressions), [Core nodes](/nodes/core-nodes)
