---
title: "The orchestrator-workers pattern, with code"
sidebarTitle: "Orchestrator-workers pattern"
description: "In the orchestrator-workers pattern a model decides the subtasks at run time, workers do them, and the results are merged. How it differs from fan-out."
level: intermediate
about: ai-orchestration
related: [multi-agent-system, supervisor-agent, worker-agent, ai-orchestration, agent-loop]
---

# The orchestrator-workers pattern

In the orchestrator-workers pattern, one model call (the orchestrator) reads the task, decides which subtasks it needs, and hands each one to a separate worker call; code then runs the workers and the orchestrator combines what they return. The defining feature is that the subtasks are not written in advance: the orchestrator chooses how many there are and what each one does, for this input. That makes it fit tasks you cannot split until you have seen them, at the price of more model calls and a plan your code has to check.

## The pattern

Anthropic's "Building effective agents" (published 19 December 2024) defines it this way: "In the orchestrator-workers workflow, a central LLM dynamically breaks down tasks, delegates them to worker LLMs, and synthesizes their results." It is one of the workflow patterns in that article, next to prompt chaining, routing, parallelization and evaluator-optimizer.

The article's test for when to use it: it is "well-suited for complex tasks where you can't predict the subtasks needed". Its coding example says why: "the number of files that need to be changed and the nature of the change in each file likely depend on the task". Its two examples are coding products that change several files at once, and search tasks that gather and analyse information from several sources.

A run has three steps:

1. **Plan.** The orchestrator gets the task and returns a list of subtasks, each with an instruction for a worker.
2. **Work.** Each worker gets one instruction and only the context it needs. Workers that do not depend on each other can run at the same time.
3. **Synthesise.** The orchestrator reads the workers' results and writes the answer, or decides that more work is needed and plans another round.

The workers can be single model calls or full <Term id="agent-loop">agent loops</Term> with their own tools. When they are agents, this is a <Term id="multi-agent-system">multi-agent system</Term>; [supervisor and workers](/learn/agents/supervisor-and-workers) covers that version, with workers exposed to the supervisor as tools.

## How it differs from parallel calls

The same article says the two look alike: "Whereas it's topographically similar, the key difference from parallelization is its flexibility—subtasks aren't pre-defined, but determined by the orchestrator based on the specific input."

| | Sectioning (parallel calls) | Orchestrator-workers |
|---|---|---|
| Who decides the subtasks | Your code, before the run | A model, during the run |
| Number of subtasks | Fixed | Varies with the input |
| Extra model calls | None beyond the subtasks | One per planning round, plus one to combine if a model writes the answer |
| Can add work after seeing results | No | Yes, if you allow another round |
| What you must check | Each result | The plan as well as each result |
| Easier to test | Yes: same calls every run | Less: the calls change per input |

If you can write the list of subtasks yourself, write it and use [parallel LLM calls](/learn/patterns/parallel-llm-calls): it costs less and the runs are repeatable. If one step needs the previous step's output and the order never changes, it is a [prompt chain](/learn/patterns/prompt-chaining). If a model only picks one path out of several fixed ones, it is [routing](/learn/patterns/llm-routing).

## A real example: Anthropic's research system

Anthropic described a production use in "How we built our multi-agent research system" (13 June 2025): "Our Research system uses a multi-agent architecture with an orchestrator-worker pattern, where a lead agent coordinates the process while delegating to specialized subagents that operate in parallel." The lead agent plans, starts subagents with specific research tasks, and "decides whether more research is needed". If so, it "can create additional subagents or refine its strategy".

The post reports several lessons from that system. They are Anthropic's findings on its own system, not general measurements:

- **Write full briefs.** "Each subagent needs an objective, an output format, guidance on the tools and sources to use, and clear task boundaries." Short instructions "often were vague enough that subagents misinterpreted the task or performed the exact same searches as other agents."
- **Scale the work to the task.** Early versions made "errors like spawning 50 subagents for simple queries", and prompting was the post's "primary lever for improving these behaviors". Because "Agents struggle to judge appropriate effort for different tasks", the team embedded scaling rules in the prompts: "Simple fact-finding requires just 1 agent with 3-10 tool calls, direct comparisons might need 2-4 subagents with 10-15 calls each, and complex research might use more than 10 subagents with clearly divided responsibilities."
- **Expect the cost.** "In our data, agents typically use about 4× more tokens than chat interactions, and multi-agent systems use about 15× more tokens than chats." The post adds: "For economic viability, multi-agent systems require tasks where the value of the task is high enough to pay for the increased performance."
- **Know where it does not fit.** The post says "some domains that require all agents to share the same context or involve many dependencies between agents are not a good fit for multi-agent systems today."
- **Waiting is a bottleneck.** "Currently, our lead agents execute subagents synchronously, waiting for each set of subagents to complete before proceeding." The whole run can be "blocked while waiting for a single subagent to finish searching."

The post also reports that its multi-agent setup (Claude Opus 4 leading Claude Sonnet 4 subagents) "outperformed single-agent Claude Opus 4 by 90.2% on our internal research eval". That is one internal evaluation of one system.

## The pattern in code

The file below runs the pattern end to end in plain JavaScript (Node.js 24, no packages, no network). The task is a rename across a tiny code base. Both "models" are stubs: the orchestrator stub finds files by searching them, and the worker stub reports what it would edit. A real orchestrator would be a model writing the plan as JSON; the code around the stubs is the part this page is about. Run it with `node orchestrator.mjs`.

```js
// orchestrator.mjs: the orchestrator-workers pattern with stub models.
// No SDK, no network, no key. The stubs stand in for real model calls.

const repo = {
  'src/config.js': 'export const defaults = { retryLimit: 3 };',
  'src/client.js': "import { defaults } from './config.js';\nexport const limit = defaults.retryLimit;",
  'src/batch.js': "import { limit } from './client.js';\nfor (let i = 0; i < limit; i++) send();",
  'docs/config.md': 'Set `retryLimit` to change how often a call is retried.',
  'vendor/sdk.js': 'const retryLimit = 5; // third-party copy',
  'src/log.js': 'export const log = (m) => console.log(m);'
};
const MAX_SUBTASKS = 8;
const MAX_ROUNDS = 2;

// Stub orchestrator model. A real model would read the task and the findings
// and write this plan; the stub searches the files so the run is repeatable.
async function orchestratorModel({ task, files, findings, failures }) {
  const terms = [task.match(/`(\w+)`/)[1], ...findings.flatMap((f) => f.alsoUsedAs ?? [])];
  const tried = new Set([...findings, ...failures].map((f) => f.file));
  const subtasks = files
    .filter((file) => !tried.has(file) && terms.some((t) => new RegExp(`\\b${t}\\b`).test(repo[file])))
    .map((file) => ({ file, instruction: `${task} in ${file}. Report any new name it is exported as.` }));
  return JSON.stringify({ subtasks });
}

// Stub worker model: sees only its own instruction and one file.
async function workerModel({ instruction, file, text }) {
  if (file.startsWith('vendor/')) throw new Error('vendor files are read-only');
  const alias = text.match(/export const (\w+) = defaults\./)?.[1];
  return { file, summary: `edited ${file}`, alsoUsedAs: alias ? [alias] : [] };
}

// Parse and check the plan before any worker runs.
function parsePlan(text) {
  const plan = JSON.parse(text);
  if (!Array.isArray(plan.subtasks)) throw new Error('plan has no subtasks array');
  if (plan.subtasks.length > MAX_SUBTASKS) throw new Error(`plan asks for ${plan.subtasks.length} workers`);
  for (const s of plan.subtasks) {
    if (!(s.file in repo)) throw new Error(`plan names an unknown file: ${s.file}`);
    if (typeof s.instruction !== 'string') throw new Error('subtask has no instruction');
  }
  return plan.subtasks;
}

async function orchestrate(task) {
  const findings = [];
  const failures = [];
  for (let round = 1; round <= MAX_ROUNDS; round++) {
    const plan = parsePlan(await orchestratorModel({ task, files: Object.keys(repo), findings, failures }));
    console.log(`round ${round}:`, plan.map((s) => s.file).join(', ') || 'nothing left to do');
    if (plan.length === 0) break;
    const settled = await Promise.allSettled(
      plan.map((s) => workerModel({ instruction: s.instruction, file: s.file, text: repo[s.file] }))
    );
    settled.forEach((r, i) => {
      if (r.status === 'fulfilled') findings.push(r.value);
      else failures.push({ file: plan[i].file, error: r.reason.message });
    });
  }
  // Synthesis: here plain code; a real orchestrator would make one more model call.
  const lines = findings.map((f) => `- ${f.summary}`);
  for (const f of failures) lines.push(`- NOT DONE ${f.file}: ${f.error}`);
  return `${task}: ${findings.length} done, ${failures.length} failed\n${lines.join('\n')}`;
}

console.log(await orchestrate('Rename `retryLimit` to `maxAttempts`'));
console.log(await orchestrate('Rename `log` to `logger`'));
```

It prints:

```text
round 1: src/config.js, src/client.js, docs/config.md, vendor/sdk.js
round 2: src/batch.js
Rename `retryLimit` to `maxAttempts`: 4 done, 1 failed
- edited src/config.js
- edited src/client.js
- edited docs/config.md
- edited src/batch.js
- NOT DONE vendor/sdk.js: vendor files are read-only
round 1: src/log.js
round 2: nothing left to do
Rename `log` to `logger`: 1 done, 0 failed
- edited src/log.js
```

What to notice:

- **The number of workers depends on the input.** The first task gets four workers, then one more; the second gets one. No list of subtasks is written anywhere in the code.
- **The second round could not be planned up front.** `src/batch.js` never mentions `retryLimit`. The worker on `src/client.js` reported that the value is exported as `limit`, and the orchestrator used that finding to plan the next round.
- **The plan is checked before anything runs.** `parsePlan` rejects a plan that is not JSON with a `subtasks` array, asks for more than eight workers, names a file that does not exist, or has a subtask without an instruction. A model's plan is untrusted output, like any other.
- **A failed worker does not sink the run.** `Promise.allSettled` keeps the other results, the failure is reported by name in the summary, and the orchestrator does not send the same file out again.
- **Workers see only their own slice.** Each one gets its instruction and one file, not the task history or the other workers' results.
- **Rounds are capped.** `MAX_ROUNDS` stops an orchestrator that keeps finding more to do.

## Design choices that matter

**The plan format.** Ask the orchestrator for structured output (a JSON list of subtasks), not prose, so code can count, check and dispatch it. See [structured outputs](/learn/effective-ai/json-mode-vs-structured-outputs).

**The worker brief.** The research post's list (objective, output format, tools and sources, boundaries) is a good template. Put the output format in the brief so the synthesis step can read every worker's result the same way.

**Limits.** Cap the number of subtasks, the number of rounds, and each worker's own iterations, and set a budget for the whole run. An orchestrator that decides its own workload needs an outer limit that it cannot change.

**Concurrency.** Workers that do not depend on each other can run at once, but each one is a model call against your provider's <Term id="rate-limit">rate limits</Term>. Limit how many run at the same time, and handle the 429s with [retries and backoff](/learn/patterns/retries-and-timeouts-for-llm-calls).

**What comes back.** Large worker outputs fill the orchestrator's context. The research post's appendix suggests that subagents "store their work in external systems, then pass lightweight references back to the coordinator."

**Testing.** Because the calls change per input, compare runs by outcome and by the plan, not by an exact sequence of calls. Check the plan on a fixed set of inputs: did it pick the right subtasks, and not too many?

## When to use it

Use orchestrator-workers when:

- the subtasks depend on the input and you cannot list them in advance;
- the subtasks are mostly independent once chosen, so workers need little shared context;
- the result is worth several times the tokens of a single call.

Prefer something simpler when the subtasks are always the same (sectioning), when every step needs the full history (one agent, or a chain), or when the extra latency and cost are not worth it. The article's general advice applies: "finding the simplest solution possible, and only increasing complexity when needed."

## In L2M

L2M's **Supervisor** node is this pattern with agents as workers: each agent node attached to its `worker` port (an Agent Orchestrator, another Supervisor or an A2A Agent) becomes a `delegate_to_<name>` tool, and the supervisor's model decides which workers to call and with what task. Tool calls from one model reply run one after another, so workers do not run at the same time. [Supervisor and workers](/learn/agents/supervisor-and-workers) walks through a recorded run.

## Further reading

- [Building effective agents](https://www.anthropic.com/engineering/building-effective-agents) (Anthropic): the orchestrator-workers workflow and the other patterns
- [How we built our multi-agent research system](https://www.anthropic.com/engineering/multi-agent-research-system) (Anthropic): delegation, effort scaling, token cost and evaluation in production
- Related guides: [Supervisor and workers](/learn/agents/supervisor-and-workers), [Parallel LLM calls](/learn/patterns/parallel-llm-calls), [Single agent vs multi-agent](/learn/patterns/single-agent-vs-multi-agent), [What is AI orchestration?](/learn/patterns/what-is-ai-orchestration), [Workflows vs agents](/learn/agents/workflows-vs-agents), [The evaluator-optimizer loop](/learn/patterns/evaluator-optimizer-loop)
