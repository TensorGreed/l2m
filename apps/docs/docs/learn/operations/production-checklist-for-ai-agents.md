---
title: "Production checklist for AI agents"
sidebarTitle: "Production checklist"
description: "The checks to make before an AI agent runs for real: tools, approvals, limits, rules, access, tests, proof and operations, plus what to watch after launch."
level: intermediate
related: [least-privilege, approval-gate, max-iterations, budget, golden-set, release-gate, audit-log, shadow-mode]
---

# Production checklist for AI agents

An agent is ready for production when it holds only the tools its job needs, asks a person before it changes anything that matters, cannot loop or spend without end, follows rules you can read, keeps credentials out of its workflow, passes tests before each release, leaves a record you can prove, and runs on infrastructure you can restore. After launch, watch cost per run and how many approvals people get.

The nine areas below are the ones to check, with the reason each matters. Turn them into yes-or-no questions for your own release process.

## Tools

Give the agent only the tools its job needs, from servers you trust, with each tool doing one job and reads kept apart from writes. Every tool listed is one the model can be talked into calling, and a description is text the model obeys ([too many tools](/learn/agents/too-many-tools), [designing tools for agents](/learn/agents/designing-tools-for-agents), [MCP security risks](/learn/security/mcp-security-risks)).

## People

Anything that changes something that matters should wait for a named person who did not start the run, sees the real call, and whose silence counts as no ([human in the loop](/learn/agents/human-in-the-loop)). A server's own read-only hint is a claim, not proof ([tool annotations](/learn/mcp/tool-annotations)).

## Limits

A step limit stops a loop that never ends, and a budget that blocks stops spend that never ends ([the agent loop in code](/learn/agents/agent-loop-in-code), [controlling LLM costs](/learn/operations/llm-cost-control)). Timeouts and per-caller caps keep one slow call or busy client from holding up everyone else.

## Rules

Written rules decide which tool calls are allowed, denied or need approval, and where agents may send data; when two rules disagree, deny should win ([least privilege for agents](/learn/security/least-privilege-for-agents), [the lethal trifecta](/learn/security/lethal-trifecta)). Try a new rule in shadow mode first, so you see what it would block before it blocks it.

## Access

Credentials belong in a secret store, people get the smallest role that works, and every way in, from sign-in to webhooks to calls between agents, is authenticated ([identity for AI platforms](/learn/operations/identity-for-ai-platforms), [webhooks and schedules](/learn/operations/webhooks-and-schedules-for-agents)).

## Tests

A set of known-good runs, replayed after every prompt, model or tool change, catches the regressions nobody notices by hand; a release gate makes "only publish what passed" a rule rather than a habit ([regression testing agents](/learn/testing/regression-testing-agents), [release gates](/learn/testing/release-gates)).

## Proof

You should be able to show who changed what, who approved what, and what the agent did, from a record nobody can quietly edit ([audit trails for agents](/learn/operations/audit-trails-for-agents)).

## Operations

Run behind HTTPS, keep backups apart from their encryption key, try a restore at least once, and treat an upgrade as a decision rather than an accident ([self-hosting AI agents](/learn/operations/self-hosting-ai-agents)).

## After launch

Watch cost per run and how quickly people approve: a sudden jump in cost usually means a longer loop, and approvals given in seconds mean people have stopped reading. Turn real runs that went wrong into test cases.

## Further reading

- [OWASP Top 10 for LLM Applications 2025](https://genai.owasp.org/llm-top-10/) (genai.owasp.org): excessive agency, unbounded consumption and the rest of the risks this list answers
- [Building effective agents](https://www.anthropic.com/engineering/building-effective-agents) (Anthropic engineering): checkpoints and stopping conditions
- Related guides: [Self-hosting AI agents](/learn/operations/self-hosting-ai-agents), [Human in the loop](/learn/agents/human-in-the-loop), [Least privilege for agents](/learn/security/least-privilege-for-agents)

An extended, item-by-item version of this checklist, worked through on a real agent, is part of the video course [Production AI Agents with MCP](https://www.udemy.com/course/production-ai-agents-with-mcp-tools-approvals-and-testing/?referralCode=7D8BBEEB312135CBC6FE) (paid, on Udemy).
