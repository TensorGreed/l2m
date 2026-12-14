---
title: "Agentic AI vs generative AI: what is the difference?"
sidebarTitle: "Agentic AI vs generative AI"
description: "Generative AI is a model that produces content. Agentic AI is a system that uses one to reach a goal through steps and tools. Table, examples, code."
level: beginner
about: agentic-ai
related: [agentic-ai, generative-ai, ai-agent, agent-loop, tool-calling, workflow-dag]
---

# Agentic AI vs generative AI

Generative AI describes what a model does: given an input, it produces new content, such as text, images or code. Agentic AI describes what a system does with such a model: it works towards a goal over several steps, lets the model choose actions such as tool calls, and feeds the results back before the next step. The two are not rivals. Agentic systems are built on generative models; what they add is the loop, the tools and the right to decide the next step.

## Two terms at different levels

The confusion starts because the two terms answer different questions. "Generative" is about the kind of model. "Agentic" is about how a system around a model is built.

**<Term id="generative-ai">Generative AI</Term>.** NIST's taxonomy of attacks on AI systems (NIST AI 100-2e2025, section 3) defines it as "a branch of AI that develops models that can generate content (e.g., images, text, and other media) with similar properties to their training data." A large language model is one: it reads a prompt and writes a continuation. One call, one piece of content.

**<Term id="agentic-ai">Agentic AI</Term>.** There is no single standard definition, and the main sources draw the line in slightly different places:

- The same NIST report (section 3.5) describes an <Term id="ai-agent">agent</Term> as "a software system that iteratively prompts a model", processes its outputs, for example to "select and call a function with specified inputs", and "provides the results back to the model as a part of its next prompt."
- OpenAI's "A practical guide to building agents" says: "Agents are systems that independently accomplish tasks on your behalf." It adds that applications that integrate LLMs but "don't use them to control workflow execution", such as "simple chatbots, single-turn LLMs, or sentiment classifiers", "are not agents."
- Anthropic's "Building effective agents" uses "agentic systems" as the umbrella. It covers both workflows, where models and tools run "through predefined code paths", and agents, where models "dynamically direct their own processes and tool usage".

So by Anthropic's wording, a fixed chain of model calls is already agentic. By OpenAI's, it becomes an agent only when the model controls the flow. What they share: an agentic system works through several steps towards a goal, and its model calls can use tools along the way, where a plain generative call answers once.

## Side by side

| | Generative AI | Agentic AI |
|---|---|---|
| What the term describes | A kind of model | A way of building a system around a model |
| Input | A prompt | A goal or task |
| Output | Content: text, an image, code | A finished task, often with changes in other systems |
| Model calls per request | Usually one | Several, until done or a limit stops it |
| Who decides the next step | The program or the person reading the output | The model, inside a loop (or fixed code, in a workflow) |
| Tools | None needed | Central: the model asks for <Term id="tool-calling">tool calls</Term> and reads the results |
| Worst case | Wrong or harmful content | A wrong or harmful action |
| Cost and latency | One call, predictable | Varies with the path the model takes |
| How you test it | Judge the output | Judge the outcome and the steps taken |

The rows below "Output" follow from one change: in an agentic system, some of the model's output is a request to do something, and the program carries it out.

## An example of each

**Generative.** A support team asks a model to draft a reply to a customer whose kettle arrived damaged. The model writes a polite paragraph. A person reads it, checks the order, decides on a return and sends the reply. The model produced content; the person did the work.

**Agentic.** The same message goes to an agent with two tools, `get_order` and `create_return`. The model asks for the order, reads that it was delivered and can be returned, asks for a return to be created, reads the new return number and reports back. Three model calls, two tool calls, and a return exists in the order system before any person has looked.

Note that every one of those three calls is a generative call. The model generates text each time; it is just that two of those texts are structured requests to call a tool. Agentic AI does not replace generation. It puts generation inside a loop and gives some outputs the power to act.

## The difference in code

The file below runs both shapes with the same stub model. It is plain JavaScript for Node.js 20 or later, with no packages, no key and no network: the stub follows fixed rules in place of a real model, so it shows the control flow, not how a real model would choose.

```js
// A stub model: fixed rules stand in for a real LLM, so this runs offline.
function model(messages, tools = []) {
  const last = messages.at(-1);
  if (tools.length === 0) {
    return { text: `Draft reply: "Sorry your order arrived damaged. We will look into it."` };
  }
  if (last.role === "user") return { toolCall: { name: "get_order", args: { id: "A-1001" } } };
  if (last.name === "get_order") return { toolCall: { name: "create_return", args: { id: "A-1001" } } };
  return { text: `Done: return ${JSON.parse(last.content).returnId} created for order A-1001.` };
}

const tools = {
  get_order: ({ id }) => ({ id, item: "kettle", status: "delivered", returnable: true }),
  create_return: ({ id }) => ({ returnId: "R-77", orderId: id }),
};

const request = "My order A-1001 arrived damaged. Please sort it out.";

// Generative AI: one call in, content out. A person decides what happens next.
console.log("generative:", model([{ role: "user", content: request }]).text);

// Agentic AI: the same kind of model in a loop, choosing tools until it is done.
const messages = [{ role: "user", content: request }];
for (let step = 1; step <= 5; step++) {
  const reply = model(messages, Object.keys(tools));
  if (reply.text) { console.log(`agentic (step ${step}):`, reply.text); break; }
  const { name, args } = reply.toolCall;
  const result = tools[name](args);
  console.log(`agentic (step ${step}): called ${name}(${JSON.stringify(args)})`);
  messages.push({ role: "tool", name, content: JSON.stringify(result) });
}
```

Save it as `gen-vs-agentic.mjs` and run `node gen-vs-agentic.mjs`. It prints:

```text
generative: Draft reply: "Sorry your order arrived damaged. We will look into it."
agentic (step 1): called get_order({"id":"A-1001"})
agentic (step 2): called create_return({"id":"A-1001"})
agentic (step 3): Done: return R-77 created for order A-1001.
```

Three things to notice:

- **The generative path ends with text for a person.** Nothing happened in the order system.
- **The agentic path is a loop around the same function.** The model call is unchanged; the loop, the tool list and the code that runs the tools are what make it agentic. [An AI agent loop in about 30 lines of code](/learn/agents/agent-loop-in-code) builds that loop properly, with messages, tool definitions and error handling.
- **The step limit is part of the design.** `step <= 5` stops a model that never finishes. Anthropic's guide names this kind of stopping condition: "a maximum number of iterations" (<Term id="max-iterations">max iterations</Term>).

## Which to use when

Start with plain generation, and add agency only where it pays for itself. Anthropic's guide recommends "finding the simplest solution possible, and only increasing complexity when needed", warns that "Agentic systems often trade latency and cost for better task performance", and says that for many applications, "optimizing single LLM calls with retrieval and in-context examples is usually enough."

**Generative AI alone fits when:**

- the output is content a person will review or use: a draft, a summary, a translation, a piece of code to read;
- one call with the right context can do the job, perhaps with retrieved documents;
- an error is cheap to catch, because a person sees the output before anything happens.

**Agentic AI fits when:**

- the steps depend on what earlier steps find, so you cannot write them down in advance;
- the work needs data or actions in other systems, through tools;
- having software carry out the steps is worth the extra controls: tool permissions, approvals for actions that matter, limits and logs.

OpenAI's guide says to prioritise workflows that have resisted automation, and names three kinds: "Complex decision-making", "Difficult-to-maintain rules" and "Heavy reliance on unstructured data". If a use case does not clearly meet these, it says, "a deterministic solution may suffice."

Between the two sits a fixed workflow: several generative calls in an order you choose, with checks in code between them. It is agentic in Anthropic's sense but keeps the path in your hands. [Workflows vs agents](/learn/agents/workflows-vs-agents) covers that choice, and [prompt chaining](/learn/patterns/prompt-chaining) shows the simplest fixed workflow in code.

## Common confusions

**"Agentic AI is a newer, better kind of model."** No. The model can be the same. A model trained to emit tool calls makes agents easier to build, but the agency comes from the system that runs those calls.

**"If it has a chat window, it is generative; if not, it is agentic."** The interface says nothing about it. A chat window can front a single model call or a loop with write tools. [AI agent vs chatbot](/learn/agents/agent-vs-chatbot) walks through that spectrum and what it changes for risk and testing.

**"Agentic means fully autonomous."** Not by these definitions. Anthropic's guide describes agents that "pause for human feedback at checkpoints or when encountering blockers", and OpenAI's guide says that in case of failure an agent "can halt execution and transfer control back to the user." How much a system may do on its own is a design choice: which tools it holds, and which of their calls wait for a person.

For a first look at the loop itself, read [what an AI agent is](/learn/agents/what-is-an-ai-agent).

## Further reading

- [Building effective agents](https://www.anthropic.com/engineering/building-effective-agents) (Anthropic engineering): agentic systems, workflows and agents, and when to use each
- [A practical guide to building agents](https://cdn.openai.com/business-guides-and-resources/a-practical-guide-to-building-agents.pdf) (OpenAI, PDF): what an agent is and when to build one
- [NIST AI 100-2e2025, Adversarial Machine Learning: A Taxonomy and Terminology of Attacks and Mitigations](https://doi.org/10.6028/NIST.AI.100-2e2025) (NIST): section 3 on generative AI, section 3.5 on agents
- Related guides: [What is an AI agent?](/learn/agents/what-is-an-ai-agent), [AI agent vs chatbot](/learn/agents/agent-vs-chatbot), [Workflows vs agents](/learn/agents/workflows-vs-agents), [The agent loop in code](/learn/agents/agent-loop-in-code)
