---
title: "Single agent vs multi-agent: when to split the work"
sidebarTitle: "Single agent vs multi-agent"
description: "One agent with tools, or several agents with a manager or handoffs? What each costs, what the published evidence says, and when splitting pays off."
level: intermediate
about: multi-agent-system
related: [multi-agent-system, ai-agent, supervisor-agent, worker-agent, agent-loop, context-window]
---

# Single agent vs multi-agent

A single-agent system is one model with one set of instructions and tools, running in a loop until the task is done. A <Term id="multi-agent-system">multi-agent system</Term> splits the work across several agents, each with its own prompt, tools and context, coordinated either by a manager agent that calls the others like tools or by agents handing control to one another. Start with one agent. Split when it stops following its instructions, keeps picking the wrong tools, or faces work that divides into independent parts too large for one context. Expect more tokens and new coordination failures in return.

## Two kinds of system

OpenAI's "A practical guide to building agents" sorts orchestration into two categories:

- "Single-agent systems, where a single model equipped with appropriate tools and instructions executes workflows in a loop"
- "Multi-agent systems, where workflow execution is distributed across multiple coordinated agents"

Anthropic's article on its Research feature, "How we built our multi-agent research system", uses the same idea: "A multi-agent system consists of multiple agents (LLMs autonomously using tools in a loop) working together."

A single <Term id="ai-agent">agent</Term> grows by adding tools and instructions. A multi-agent system grows by adding agents, and must then decide who talks to whom.

## Two ways to coordinate agents

OpenAI's guide names two patterns it calls "broadly applicable".

**Manager (agents as tools).** "A central 'manager' agent coordinates multiple specialized agents via tool calls, each handling a specific task or domain." The manager calls a specialist, gets its result back as a tool result, and stays in charge of the conversation. The guide says this suits "workflows where you only want one agent to control workflow execution and have access to the user." Anthropic's Research system works this way: "a lead agent coordinates the process while delegating to specialized subagents that operate in parallel." [Supervisor and workers](/learn/agents/supervisor-and-workers) covers this pattern in depth.

**Decentralized (handoffs).** "Multiple agents operate as peers, handing off tasks to one another based on their specializations." The guide defines a handoff as "a one way transfer that allow an agent to delegate to another agent", passing on the conversation so far. The agent that receives it takes over, including talking to the user. The guide's example is a triage agent that hands an order question to an order-management agent, and it calls the pattern "optimal when you don't need a single agent maintaining central control or synthesis".

The difference is where control sits. With a manager, it always returns to one place. With handoffs, it moves.

## Side by side

| | Single agent | Multi-agent (manager) | Multi-agent (handoffs) |
|---|---|---|---|
| Who controls the run | The one agent | The manager, throughout | Whichever agent holds it now |
| Instructions and tools | One prompt, one tool list | Split by specialist | Split by specialist |
| Context per model call | Everything so far | Each specialist sees only its task | The receiving agent gets the conversation so far |
| Who talks to the user | The agent | The manager | The current agent |
| Model calls for one request | Usually the fewest | The manager's, plus each specialist's loop | One loop per agent that handles it |
| Parallel work | Only parallel tool calls | Specialists can run side by side | One agent at a time |
| Failure modes | Long prompt, wrong tool picks, context fills up | Vague delegation, duplicated work, lost detail in summaries | Wrong handoff, loops between agents |
| Testing | One loop to check | Each specialist, plus the delegation | Each agent, plus the routing |

## What the published evidence says

Anthropic's article reports figures from its own Research system (published June 2025, with the Claude 4 models of that time). They are measurements of one system on research tasks, not general laws, but they show where the gains and the costs come from.

- **Quality on broad research.** "We found that a multi-agent system with Claude Opus 4 as the lead agent and Claude Sonnet 4 subagents outperformed single-agent Claude Opus 4 by 90.2% on our internal research eval." The article says such systems "excel especially for breadth-first queries that involve pursuing multiple independent directions simultaneously."
- **Why it works.** "Multi-agent systems work mainly because they help spend enough tokens to solve the problem." On the BrowseComp evaluation, "three factors explained 95% of the performance variance", and "token usage by itself explains 80% of the variance, with the number of tool calls and the model choice as the two other explanatory factors."
- **What it costs.** "In our data, agents typically use about 4× more tokens than chat interactions, and multi-agent systems use about 15× more tokens than chats." The article adds that, "for economic viability", multi-agent systems "require tasks where the value of the task is high enough to pay for the increased performance."
- **Where it does not fit.** The article adds that "some domains that require all agents to share the same context or involve many dependencies between agents are not a good fit for multi-agent systems today." Its example: "most coding tasks involve fewer truly parallelizable tasks than research".

In short, splitting helped where the work divided into independent searches, each of which could use its own <Term id="context-window">context window</Term>. The same split costs much more, and helps little, when every part needs what the others know.

## OpenAI's advice on when to split

OpenAI's guide is direct: "Our general recommendation is to maximize a single agent's capabilities first." Before adding agents, it suggests one flexible prompt template with variables in place of many separate prompts. It names two signals that one agent is no longer enough: "When your agents fail to follow complicated instructions or consistently select incorrect tools, you may need to further divide your system and introduce more distinct agents."

It gives two practical guidelines:

- **Complex logic.** "When prompts contain many conditional statements (multiple if-then-else branches), and prompt templates get difficult to scale, consider dividing each logical segment across separate agents."
- **Tool overload.** "The issue isn't solely the number of tools, but their similarity or overlap. Some implementations successfully manage more than 15 well-defined, distinct tools while others struggle with fewer than 10 overlapping tools." The guide's advice is to split only if clearer names, parameters and descriptions do not help. [Too many tools](/learn/agents/too-many-tools) covers the fixes to try first.

## The trade in code

The file below runs one request two ways: a single agent with all six tools, and a manager with two specialist agents as tools, each holding three. It is plain JavaScript for Node.js 20 or later, with no packages, no key and no network. Each stub model follows a fixed script, so the output shows the shape of the run, not how a real model would decide.

```js
// Stub models: each one follows a fixed script instead of a real LLM, so this runs offline.
const script = (...steps) => (messages) => steps[messages.filter((m) => m.role === "tool").length];

const tools = {
  get_invoice: () => ({ amount: 40, paid: true }), issue_refund: () => ({ refund: "RF-9" }),
  update_card: () => ({ ok: true }), track_parcel: () => ({ eta: "Friday" }),
  change_address: () => ({ ok: true }), book_pickup: () => ({ ok: true }),
};

let calls = 0;
async function runAgent(name, model, toolset, task) {
  const messages = [{ role: "user", content: task }];
  for (let step = 0; step < 6; step++) {
    calls++;
    const reply = model(messages);
    console.log(`  ${name}: model call with ${Object.keys(toolset).length} tools -> ${reply.tool ?? "answer"}`);
    if (!reply.tool) return reply.answer;
    messages.push({ role: "tool", content: JSON.stringify(await toolset[reply.tool]()) });
  }
}

const task = "Refund invoice 12 and tell me when my parcel arrives.";
const pick = (...names) => Object.fromEntries(names.map((n) => [n, tools[n]]));

console.log("single agent:");
calls = 0;
await runAgent("agent", script({ tool: "issue_refund" }, { tool: "track_parcel" },
  { answer: "Refund RF-9 issued; parcel due Friday." }), tools, task);
console.log(`  total model calls: ${calls}`);

console.log("manager with two specialist agents as tools:");
calls = 0;
const billing = () => runAgent("billing", script({ tool: "issue_refund" }, { answer: "Refund RF-9 issued." }),
  pick("get_invoice", "issue_refund", "update_card"), "Refund invoice 12.");
const shipping = () => runAgent("shipping", script({ tool: "track_parcel" }, { answer: "Due Friday." }),
  pick("track_parcel", "change_address", "book_pickup"), "When does the parcel arrive?");
await runAgent("manager", script({ tool: "billing_agent" }, { tool: "shipping_agent" },
  { answer: "Refund RF-9 issued; parcel due Friday." }), { billing_agent: billing, shipping_agent: shipping }, task);
console.log(`  total model calls: ${calls}`);
```

Save it as `agents.mjs` and run `node agents.mjs`. It prints:

```text
single agent:
  agent: model call with 6 tools -> issue_refund
  agent: model call with 6 tools -> track_parcel
  agent: model call with 6 tools -> answer
  total model calls: 3
manager with two specialist agents as tools:
  manager: model call with 2 tools -> billing_agent
  billing: model call with 3 tools -> issue_refund
  billing: model call with 3 tools -> answer
  manager: model call with 2 tools -> shipping_agent
  shipping: model call with 3 tools -> track_parcel
  shipping: model call with 3 tools -> answer
  manager: model call with 2 tools -> answer
  total model calls: 7
```

The single agent finishes in 3 model calls, but every call carries all six tools and the whole conversation. The manager run takes 7 calls, and in return each call sees a shorter tool list and only its own part of the task. Each specialist's prompt can be written for its one job, and the billing agent never sees the shipping tools. With six tools and two simple jobs, that split buys little; it starts to pay when the tool lists are long, the tools overlap, or the jobs need different instructions or permissions.

## Which to use when

**Use a single agent when:**

- one prompt can describe the job without a maze of conditions;
- the tools are distinct enough that the model picks the right one;
- the steps depend closely on each other, so every part needs the full context anyway;
- cost and latency matter more than covering many directions at once.

**Split into several agents when:**

- the agent keeps ignoring parts of its instructions or picking the wrong tool, and clearer tool descriptions did not fix it;
- the task divides into independent parts, such as searches in different directions, that can run side by side;
- the material is too large for one context window, so each part needs its own;
- parts of the task need different models, tools or permissions, such as a billing specialist that alone may issue refunds.

**Choose between a manager and handoffs** by asking who should own the conversation. If one agent should combine the results and answer the user, use a manager. If a specialist should take over the conversation, as in triage, use handoffs.

## What goes wrong with more agents

Anthropic's article lists the failures it saw while building its system:

- **Over-delegation.** "Early agents made errors like spawning 50 subagents for simple queries, scouring the web endlessly for nonexistent sources, and distracting each other with excessive updates." Because agents "struggle to judge appropriate effort for different tasks", the team "embedded scaling rules in the prompts", such as "Simple fact-finding requires just 1 agent with 3-10 tool calls".
- **Vague tasks.** "Without detailed task descriptions, agents duplicate work, leave gaps, or fail to find necessary information." Each subagent needs "an objective, an output format, guidance on the tools and sources to use, and clear task boundaries."
- **Behaviour that is hard to predict.** The article warns that "small changes to the lead agent can unpredictably change how subagents behave." Test the whole system, not only each agent.
- **Detail lost on the way back.** Every result that passes through the lead agent is a summary of what the specialist found. The article suggests letting subagents store their output in external systems and "pass lightweight references back to the coordinator."

Each agent you add is also one more prompt, tool list and model to keep under test. [Supervisor and workers](/learn/agents/supervisor-and-workers) covers how to test delegation, and [remote agents over A2A](/learn/agents/remote-agents-over-a2a) covers agents that run on other systems.

## In L2M

- **A single agent** is an **Agent Orchestrator** node: a chat model on its `chat_model` port and MCP tools on its `tool` port.
- **The manager pattern** is a **Supervisor** node. Agent Orchestrator or Supervisor nodes attached to its `worker` port become tools named `delegate_to_<worker name>`, and each of these workers runs its own loop with its own model and tools. A remote A2A agent can be attached there too.

## Further reading

- [How we built our multi-agent research system](https://www.anthropic.com/engineering/multi-agent-research-system) (Anthropic engineering): architecture, token figures, prompting and evaluation lessons
- [A practical guide to building agents](https://cdn.openai.com/business-guides-and-resources/a-practical-guide-to-building-agents.pdf) (OpenAI, PDF): single-agent and multi-agent systems, the manager and decentralized patterns, when to split
- [Building effective agents](https://www.anthropic.com/engineering/building-effective-agents) (Anthropic engineering): the orchestrator-workers workflow
- Related guides: [Supervisor and workers](/learn/agents/supervisor-and-workers), [Too many tools](/learn/agents/too-many-tools), [Remote agents over A2A](/learn/agents/remote-agents-over-a2a), [Prompt chaining](/learn/patterns/prompt-chaining)
