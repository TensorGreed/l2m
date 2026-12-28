---
title: "AI agent interview questions and answers"
sidebarTitle: "AI agent interview questions"
description: "28 AI agent interview questions with short answers on the agent loop, tools, memory, multi-agent design, human approval and evals, each linked to a guide."
level: intermediate
about: ai-agent
related: [ai-agent, agent-loop, tool-calling, max-iterations, supervisor-agent, worker-agent, human-in-the-loop, eval]
---

# AI agent interview questions and answers

Interview questions about AI agents keep coming back to six things: what an agent is and when not to build one, how the tool-calling loop works and stops, how to design the tools it calls, what it remembers, how several agents divide the work, and how you keep a person in control and test the result. The 28 questions below cover those, each with a short answer and a link to the guide on this site that goes deeper. Quotes come from Anthropic's "Building effective agents" and the current revision (as of December 2026) of the Model Context Protocol (MCP) specification, 2026-07-28. For protocol-level questions, see [MCP interview questions](/learn/mcp/mcp-interview-questions).

## Basics

### What is an AI agent?

An <Term id="ai-agent">AI agent</Term> is a language model running in a loop: it reads the task, decides whether a tool would help, asks for a <Term id="tool-calling">tool call</Term>, reads the result, and repeats until it can answer. The model chooses the steps; the runtime around it runs the tools and decides when to stop. Anthropic's guide puts it plainly: agents are "typically just LLMs using tools based on environmental feedback in a loop." See [What is an AI agent?](/learn/agents/what-is-an-ai-agent).

### What is the "augmented LLM"?

Anthropic's guide calls it "the basic building block of agentic systems": "an LLM enhanced with augmentations such as retrieval, tools, and memory." Anthropic adds that current models "can actively use these capabilities", "generating their own search queries, selecting appropriate tools, and determining what information to retain." Workflows and agents are both built from this block; the guide names the Model Context Protocol as one way to connect the tools. See [Agent memory](/learn/agents/agent-memory) for the memory part and [Designing tools for agents](/learn/agents/designing-tools-for-agents) for the tools.

### What is the difference between a workflow and an agent?

Who controls the path. Anthropic's guide defines workflows as "systems where LLMs and tools are orchestrated through predefined code paths" and agents as "systems where LLMs dynamically direct their own processes and tool usage, maintaining control over how they accomplish tasks." It calls both "agentic systems". A quick test: if you could list every step before the run starts, it is a workflow, even if a model writes the text in each step. See [Workflows vs agents](/learn/agents/workflows-vs-agents).

### How is an agent different from a chatbot?

A chatbot answers and a person acts on the answer; an agent acts itself, through tools, and some of those calls change other systems. That moves the worst case from a wrong answer to a wrong action, and it changes testing (check the tool calls, not only the reply), cost (several model calls per turn) and logging (every tool call and approval). In between sit a chatbot with retrieval and an assistant with read-only tools. See [AI agent vs chatbot](/learn/agents/agent-vs-chatbot).

### What is the difference between agentic AI and generative AI?

They describe different levels. <Term id="generative-ai">Generative AI</Term> is a kind of model: given an input, it produces content. <Term id="agentic-ai">Agentic AI</Term> is a way of building a system around such a model, so that it works towards a goal over several steps and its outputs can trigger actions. Every call inside an agent is still a generative call; the loop and the tools are what make it agentic. See [Agentic AI vs generative AI](/learn/agents/agentic-ai-vs-generative-ai).

### When should you not build an agent?

When something simpler works. Anthropic's guide recommends "finding the simplest solution possible, and only increasing complexity when needed", warns that "Agentic systems often trade latency and cost for better task performance", and says that for many applications "optimizing single LLM calls with retrieval and in-context examples is usually enough." Climb the ladder only when a step fails on real inputs: one model call, a fixed chain with checks, routing, then an agent for the part that needs it. See [Workflows vs agents](/learn/agents/workflows-vs-agents#a-rule-of-thumb).

## The agent loop

### Walk me through the agent loop.

Collect the messages (system prompt, user message, any earlier conversation). Call the model with the tool definitions: name, description and JSON Schema for each. If the reply asks for tools, run each one, append each result as a tool message linked to its call by id, and call the model again. A reply with no tool calls is the answer. Model APIs are stateless by default, so each call sends the whole growing list, which is why later steps cost more than earlier ones; even where a provider can keep the conversation for you, the earlier tokens are still billed as input on every call. One reply can ask for zero, one or several tool calls, and all results go back before the next model call. See [An AI agent loop in about 30 lines of code](/learn/agents/agent-loop-in-code).

### How does an agent stop?

Normally with a final answer: a reply that asks for no tools. As a backstop, with an iteration limit, a cap on model calls called <Term id="max-iterations">max iterations</Term>; Anthropic's guide mentions stopping conditions "such as a maximum number of iterations" to keep control. It can also stop to ask the person a question, or on an error, a timeout or a rule that blocks a tool call. Pick the limit from the task: a lookup-then-answer agent needs few steps, research needs more. See [What is an AI agent?](/learn/agents/what-is-an-ai-agent#how-it-stops).

### What should happen when a tool call fails?

The failure goes back to the model as the tool's result, not as an exception that ends the run, so the model can correct its next call. MCP splits failures in two: protocol errors, such as an unknown tool, are issues "that models are less likely to be able to fix", while tool execution errors "contain actionable feedback that language models can use to self-correct and retry with adjusted parameters" and come back with `isError: true` ([Tools](https://modelcontextprotocol.io/specification/2026-07-28/server/tools), "Error Handling"). Make error messages say what was wrong and what a valid value looks like. See [Designing tools for agents](/learn/agents/designing-tools-for-agents#habit-4-errors-that-explain-how-to-recover).

### Why do agents get stuck in loops, and what do you do about it?

Nothing the model gets back tells it to stop or to try something else: an error it cannot act on, a search that returns nothing useful, a write that does not confirm itself, or a prompt with no rule for giving up. Each round, it decides one more call is the best next step. Fix what the model sees: errors that say what to change, empty results that say so plainly, writes that return the new record, and a stop rule in the prompt. Keep the iteration limit as the backstop, not the fix. See [Agent stuck in a tool loop](/learn/troubleshooting/agent-stuck-in-tool-loop).

## Tools

### What makes a good tool definition?

The model sees only the name, the description and the input schema, never the code, so the definition is documentation with one reader. Give each tool one job, name it verb plus object (`get_invoice`), say in the description what it is for, when to call it and what it returns, and type and describe every argument with an example of the format. Anthropic's guide asks you to "invest just as much effort in creating good agent-computer interfaces (ACI)" as in human interfaces, and to "Poka-yoke your tools" so mistakes are harder to make. See [Designing tools for agents](/learn/agents/designing-tools-for-agents).

### Why is a long tool list a problem?

Every tool definition is sent with every model call, so a long list costs tokens on every iteration, takes room in the <Term id="context-window">context window</Term>, and makes wrong picks more likely, especially between tools with similar names. Give each agent only the servers and tools its job needs, split an agent with unrelated jobs, and measure which tools are actually called. See [Too many tools](/learn/agents/too-many-tools).

### Why keep read tools and write tools apart?

Reads are cheap to allow; writes are where approvals, limits and logs earn their keep. A tool that reads or writes depending on an argument has to be treated as a write on every call, so its reads get slowed by approvals they never needed, and you cannot allow one and gate the other. Separate tools also make traces and usage counts readable. See [Designing tools for agents](/learn/agents/designing-tools-for-agents#habit-2-keep-reads-apart-from-writes).

### How do you make a write tool safe to retry?

Calls get repeated: a model tries again, or a connection drops before the reply arrives and the client cannot tell whether the call took effect. Make a repeat harmless: accept an idempotency key and return the first result for a repeated key, prefer "set" operations to "add", and check before acting, such as refusing a second credit against one invoice. See <Term id="idempotency">idempotency</Term> and [Designing tools for agents](/learn/agents/designing-tools-for-agents#habit-3-make-writes-safe-to-repeat).

### What are MCP tool annotations for?

They are optional hints a server attaches to a tool so a client can decide how to handle a call: `readOnlyHint` ("If true, the tool does not modify its environment"), `destructiveHint`, `idempotentHint` ("calling the tool repeatedly with the same arguments will have no additional effect on its environment") and `openWorldHint`. A client can use hints from a server it trusts to decide which calls to ask a person about and which to send again after a timeout. The schema calls them "hints" that are "not guaranteed to provide a faithful description of tool behavior", so classify the tools you rely on yourself ([Schema](https://modelcontextprotocol.io/specification/2026-07-28/schema), `ToolAnnotations`). See [Tool annotations](/learn/mcp/tool-annotations).

## Memory and context

### What is agent memory, and how is it different from the context window?

The <Term id="context-window">context window</Term> is what the model reads in one call. <Term id="agent-memory">Agent memory</Term> is what the runtime stores outside the model and chooses to put into that window: within one run, the growing message list; across runs, a store keyed by session id, plus cached tool results and values saved on purpose. Retrieval from a shared knowledge base is a separate thing. Memory holds whatever users typed, so it is personal data with a retention period. See [Agent memory](/learn/agents/agent-memory).

### How much conversation history should an agent keep?

As little as lets the next turn work. Two shapes: a window that keeps the last N messages, which is predictable and forgets the start, or compaction, which replaces older turns with a model-written summary and can drop a detail. A reasonable start is a short window of 10 to 30 messages without tool results, plus a cache for tool results. A runtime that trims must not cut a tool call from its result, because model APIs reject an unpaired call. See [Agent memory](/learn/agents/agent-memory#how-much-to-keep).

### RAG or fine-tuning: which do you use?

They solve different problems. <Term id="rag">RAG</Term> looks up documents at question time and puts passages in the prompt, so the model answers from text you control and can cite; use it when the model needs to know something that changes, is private or must be traceable. Fine-tuning changes the weights, so the model behaves differently on every call; use it for a consistent format, tone or narrow task. For live data, neither: give the agent a tool. See [RAG vs fine-tuning](/learn/agents/rag-vs-fine-tuning).

### If the context window is large enough, why retrieve at all?

Because sending everything has costs. Every call pays for every token, and in an agent every iteration sends it again. Models use text in the middle of a long input less reliably than text at the start or end. Long context suits small, stable material everyone may read; retrieval suits large, changing or permissioned material. See [RAG vs long context](/learn/agents/rag-vs-long-context).

## Multi-agent systems

### What is the orchestrator-workers pattern?

In Anthropic's words, "a central LLM dynamically breaks down tasks, delegates them to worker LLMs, and synthesizes their results." It fits tasks where you cannot predict the subtasks in advance. The difference from parallel calls is that "subtasks aren't pre-defined, but determined by the orchestrator based on the specific input". Check the orchestrator's plan in code before you run it, and cap subtasks and rounds. See [The orchestrator-workers pattern](/learn/patterns/orchestrator-workers-pattern).

### How does a supervisor agent delegate to a worker agent?

Through tool calling. Each <Term id="worker-agent">worker</Term> appears in the <Term id="supervisor-agent">supervisor</Term>'s tool list; calling it starts the worker's own loop with its own model, tools and prompt, and the worker's output comes back as the tool result. Two consequences: in the usual design, the worker sees only the task it was handed, so the supervisor must pass any detail it needs, and every delegation adds the worker's output to the supervisor's context. See [Supervisor and worker agents](/learn/agents/supervisor-and-workers).

### When should you split one agent into several?

Start with one agent. Split when it stops following its instructions, keeps picking the wrong tools after you have clarified their descriptions, faces work that divides into independent parts too large for one context, or has parts that need different models, tools or permissions. Expect more tokens, more latency and new failures in return, such as vague delegation and duplicated work. See [Single agent vs multi-agent](/learn/patterns/single-agent-vs-multi-agent).

### How do you call an agent that runs in another system?

With an agent-to-agent protocol such as A2A, and with care, because you cannot see the remote agent's prompt, tools or model. Treat each call like a write tool whose code you will never see: require approval unless you know it is read-only, send only the data the task needs, check its reply as you would any tool result, since it is the other agent's output, and set a timeout that also cancels the remote task. Never call it from a test replay. See [Remote agents over A2A](/learn/agents/remote-agents-over-a2a).

## People in the loop

### Where does a person belong in an agent's path?

In up to three places: before a risky tool call (seeing the tool and its exact arguments), on a draft before it goes out, and on a question the agent cannot answer alone. The MCP specification says "there SHOULD always be a human in the loop with the ability to deny tool invocations" ([Tools](https://modelcontextprotocol.io/specification/2026-07-28/server/tools), "User Interaction Model"). Approve one call with its arguments, not a session; make silence mean rejection; and ask only for writes, or people stop reading. See [Human in the loop](/learn/agents/human-in-the-loop).

## Testing

### How do you evaluate an agent?

With tasks (inputs plus success criteria), several trials per task, graders that score each trial, and the transcript of every run. Grade the outcome first, such as the state the agent left behind, and use the transcript to find out why a run failed. Check the tool calls too: the right tool, the right arguments, no forbidden or needless calls. Do not require one exact sequence of steps, because two different paths can both be right. See [AI agent evals](/learn/testing/agent-evals).

### What is the difference between pass@k and pass^k?

Both summarise k trials of one task. pass@k is the chance that at least one trial succeeds; pass^k is the chance that all k do. An agent that succeeds 75% of the time per trial has a pass^3 of about 42% (0.75 cubed) and a pass@3 of about 98% (one minus 0.25 cubed). Use pass@k when one success is enough, such as a person picking the best draft; use pass^k when every run must work. See <Term id="pass-at-k">pass@k</Term> and [AI agent evals](/learn/testing/agent-evals#pass-k-and-pass-k).

### When do you use an LLM judge instead of a check in code?

Only for qualities code cannot see, such as whether a summary is faithful to its source. A deterministic check (a status, a JSON field, a schema, the tools called, a cost limit) gives the same verdict every time, and in agent tests it covers a lot. An <Term id="llm-as-judge">LLM judge</Term> costs a model call, varies between runs and has known biases, so calibrate it against human judgement before you trust its score. See [LLM-as-judge vs deterministic checks](/learn/testing/llm-as-judge-vs-deterministic-checks).

### How do you catch a regression after a prompt or model change?

Save known-good runs and replay changed versions against them, with outside calls answered from a recording so the test has no side effects. Group the runs into a set, run it in CI, and fail the build when a run that used to pass now fails. Agents fail quietly, with a fluent answer and no error, so assert on behaviour (tools, arguments, steps, key facts) rather than exact words. See [Regression testing AI agents](/learn/testing/regression-testing-agents) and [Agent evals vs unit tests](/learn/testing/evals-vs-unit-tests).

## Self-check quiz

Five questions to test yourself. Open each answer after you have one of your own.

**1. A support assistant classifies each message and then always runs the same three steps for each class. Is it an agent?**

::: details Answer
No. Every step can be listed before the run starts, so it is a workflow: routing followed by fixed chains, even though a model writes the text. It becomes an agent only where the model chooses the next step from what it just read.
:::

**2. Your agent's tool returns "Error" when a date argument is in the wrong format, and the run hits its iteration limit. What do you change first?**

::: details Answer
The error message. Return a tool result that names the argument, says what a valid value looks like ("dates are YYYY-MM-DD, like 2026-12-23") and whether a retry can help. The model can then correct its next call. Raising the iteration limit only lets the loop spend longer.
:::

**3. Your agent keeps the last 20 messages, and after a long chat the provider rejects the request. What is the likely cause?**

::: details Answer
The trim cut between a tool call and its result, and model APIs reject a call with no answer. Trim whole call-and-result pairs, or drop unpaired messages before the history goes to the model.
:::

**4. A supervisor delegates "check the customer's refund eligibility" to a worker, and the worker answers that it needs the order number. What went wrong?**

::: details Answer
In the usual design, the worker sees only the task it was handed, not the supervisor's conversation. The supervisor must put the details the worker needs, such as the order number, into the task it writes. Say so in the supervisor's system prompt.
:::

**5. An agent passes a refund task on 3 of 3 trials before a release and fails it on 1 of 3 after a prompt change. Which number should a release check use, and does this change pass?**

::: details Answer
pass^k: every run of a customer-facing refund task must work. Before the change the task passed all trials; after it, two of three, so it fails pass^3 and the change should not ship until the case passes reliably again.
:::

## Further reading

- [Building effective agents](https://www.anthropic.com/engineering/building-effective-agents) (Anthropic engineering): workflows and agents, the workflow patterns, tool design
- [MCP specification 2026-07-28: Tools](https://modelcontextprotocol.io/specification/2026-07-28/server/tools) (modelcontextprotocol.io): human in the loop, annotations, error handling
- [MCP specification 2026-07-28: Key changes](https://modelcontextprotocol.io/specification/2026-07-28/changelog) (modelcontextprotocol.io)
- Related guides: [What is an AI agent?](/learn/agents/what-is-an-ai-agent), [An AI agent loop in about 30 lines of code](/learn/agents/agent-loop-in-code), [Workflows vs agents](/learn/agents/workflows-vs-agents), [Supervisor and worker agents](/learn/agents/supervisor-and-workers), [Human in the loop](/learn/agents/human-in-the-loop), [AI agent evals](/learn/testing/agent-evals), [MCP interview questions](/learn/mcp/mcp-interview-questions)
