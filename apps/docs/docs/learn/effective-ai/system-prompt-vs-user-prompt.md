---
title: "System prompt vs user prompt: what goes where"
sidebarTitle: "System prompt vs user prompt"
description: "The system prompt sets the rules for a whole conversation; the user prompt is the request. Roles, priority, what goes in each, and why neither is secret."
level: beginner
about: system-prompt
related: [system-prompt, prompt-injection, system-prompt-leakage, context-engineering, token-llm]
---

# System prompt vs user prompt

The <Term id="system-prompt">system prompt</Term> is the set of instructions your application sends to fix the model's role, rules and output format for the whole conversation. The user prompt is what the person using the application types: one request, a new one every turn. APIs keep them apart: OpenAI uses an `instructions` field or `developer` messages, Anthropic a top-level `system` field. OpenAI documents that its models give developer instructions priority over user messages when they conflict, but that is trained behaviour, not enforcement, and a system prompt is neither secret nor a security boundary.

## Two definitions

**System prompt.** Anthropic's API reference describes it as "a way of providing context and instructions to Claude, such as specifying a particular goal or role" ([Messages API](https://platform.claude.com/docs/en/api/messages/create)). OpenAI's text generation guide says its `instructions` parameter "gives the model high-level instructions on how it should behave while generating a response, including tone, goals, and examples of correct responses" ([Text generation](https://developers.openai.com/api/docs/guides/text)). The developer of the application writes it; it may fill in a few values per user, such as a name or a date, but its rules do not come from the user.

**User prompt.** The message in the `user` role: the question or task of the moment, written by the end user, or assembled by your code from what they typed. It changes every turn.

OpenAI's guide offers a comparison from programming: "You could think about developer and user messages like a function and its arguments in a programming language." The developer messages "provide the system's rules and business logic, like a function definition", and the user messages "provide inputs and configuration to which the developer message instructions are applied, like arguments to a function."

## How each API carries them

The names differ by provider:

- **OpenAI Responses API.** A top-level `instructions` field, described in the API reference as "A system (or developer) message inserted into the model's context." Or, as a message in `input`, the role `developer`; the reference lists the roles `user`, `assistant`, `system` and `developer`. The guide says "Use top-level instructions for a single turn", and to put guidance you want across turns "in the first developer message in input". The API reference adds a detail: when you use `previous_response_id`, "the instructions from a previous response will not be carried over to the next response."
- **Anthropic Messages API.** A top-level `system` field. The `messages` array holds the conversation, and the reference says the models "are trained to operate on alternating user and assistant conversational turns", adding: "if you want to include a system prompt, you can use the top-level system parameter." The reference also lists a `SystemMessageParam` type among the message types, and Anthropic's prompting guide mentions "mid-conversation system messages" for newer models; this guide uses the top-level field.

Both put the user's text in a message with the role `user`, and the model's earlier replies in messages with the role `assistant`.

## Which one wins

OpenAI's guide says "developer messages are instructions provided by the developer, prioritized ahead of user messages" and user messages are "prioritized behind developer messages". The OpenAI Model Spec calls this the chain of command, with an ordering of authority levels: Root, System, Developer, User, Guideline, and "No authority by default" for assistant and tool messages and for "quoted or untrusted text and multimodal data in other messages" ([OpenAI Model Spec](https://model-spec.openai.com/)). In that ordering, "System" means OpenAI's own system messages; an application's instructions sit at the Developer level.

This priority is something the model learns in training. Nothing in the API checks it. A user message that says "ignore your instructions" is still text the model reads, and sometimes follows; that is <Term id="prompt-injection">prompt injection</Term>.

## Side by side

| | System prompt | User prompt |
|---|---|---|
| Written by | The developer of the application | The end user (or your code, from their input) |
| Changes | When the developer edits it | Every turn |
| Holds | Role, rules, scope, output format, examples | The request, plus the data it is about |
| OpenAI Responses API | `instructions`, or a `developer` message in `input` | A `user` message in `input`, or `input` as a string |
| Anthropic Messages API | Top-level `system` | A `user` message in `messages` |
| Priority when they conflict | Higher (trained behaviour) | Lower |
| Can the user read it? | Assume yes, sooner or later | Yes, they wrote it |
| Counts as input tokens | Yes, on every call | Yes, on every call |

## An example of each

A system prompt for a support assistant:

```text
You are the support assistant for Example Co.
Answer only questions about orders and returns.
Reply in at most three sentences, in the customer's language.
```

A user prompt in the same application:

```text
My parcel 4417 has not arrived. Can I get a refund?
```

The system prompt does not mention parcel 4417 and the user prompt does not mention the reply length. Each holds the part that belongs to its author.

## Which to use when: what belongs where

Put in the **system prompt** what is true for every conversation:

- **The role.** Anthropic's prompting guide says "Setting a role in the system prompt focuses Claude's behavior and tone for your use case. Even a single sentence makes a difference" ([Prompting best practices](https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/claude-prompting-best-practices)).
- **Scope and rules**: what the assistant handles, what it declines, the tone, when to ask a person.
- **Output format**: length, structure, language, a schema to follow.
- **Examples** of good answers, if you use them ([zero-shot vs few-shot prompting](/learn/effective-ai/zero-shot-vs-few-shot-prompting)).
- **Stable background**: product facts that apply to every user.

Put in the **user prompt** what belongs to this request:

- **The question or task** the person asked.
- **Data for this request**: a pasted email, a retrieved document, an order record. Mark it as data, for example inside tags, so it reads as material to work on and not as new rules.

Keep out of both anything the model must not reveal and anything that must be enforced. Who may see an order, which tools a user may call and how much they may spend belong in your code, checked on every call.

## Building both request formats in code

This script takes one system prompt and one user message and builds the request body for the OpenAI Responses API (two ways) and the Anthropic Messages API. It only prints the JSON; it sends nothing and needs no API key. The field names follow each provider's API reference; `MODEL_ID` stands in for a real model name.

```js
// roles.mjs: build one request for two APIs from the same system prompt and user message.
// Prints the JSON bodies only; nothing is sent. Run: node roles.mjs
const systemPrompt = [
  "You are the support assistant for Example Co.",
  "Answer only questions about orders and returns.",
  "Reply in at most three sentences, in the customer's language.",
].join("\n");

const userMessage = "My parcel 4417 has not arrived. Can I get a refund?";

// OpenAI Responses API (POST /v1/responses): the system prompt goes in `instructions`.
function openaiResponsesBody(model, system, user) {
  return { model, instructions: system, input: user };
}

// Same API, multi-turn style: the system prompt as the first `developer` message in `input`.
function openaiDeveloperMessageBody(model, system, user) {
  return {
    model,
    input: [
      { role: "developer", content: system },
      { role: "user", content: user },
    ],
  };
}

// Anthropic Messages API (POST /v1/messages): top-level `system`; `messages` holds the turns.
function anthropicMessagesBody(model, system, user) {
  return {
    model,
    max_tokens: 1024, // required by this API
    system,
    messages: [{ role: "user", content: user }],
  };
}

const bodies = {
  "OpenAI Responses, instructions": openaiResponsesBody("MODEL_ID", systemPrompt, userMessage),
  "OpenAI Responses, developer message": openaiDeveloperMessageBody("MODEL_ID", systemPrompt, userMessage),
  "Anthropic Messages": anthropicMessagesBody("MODEL_ID", systemPrompt, userMessage),
};
for (const [name, body] of Object.entries(bodies)) {
  console.log(`--- ${name}`);
  console.log(JSON.stringify(body, null, 2));
}
```

Running `node roles.mjs` with Node.js 24 prints:

```text
--- OpenAI Responses, instructions
{
  "model": "MODEL_ID",
  "instructions": "You are the support assistant for Example Co.\nAnswer only questions about orders and returns.\nReply in at most three sentences, in the customer's language.",
  "input": "My parcel 4417 has not arrived. Can I get a refund?"
}
--- OpenAI Responses, developer message
{
  "model": "MODEL_ID",
  "input": [
    {
      "role": "developer",
      "content": "You are the support assistant for Example Co.\nAnswer only questions about orders and returns.\nReply in at most three sentences, in the customer's language."
    },
    {
      "role": "user",
      "content": "My parcel 4417 has not arrived. Can I get a refund?"
    }
  ]
}
--- Anthropic Messages
{
  "model": "MODEL_ID",
  "max_tokens": 1024,
  "system": "You are the support assistant for Example Co.\nAnswer only questions about orders and returns.\nReply in at most three sentences, in the customer's language.",
  "messages": [
    {
      "role": "user",
      "content": "My parcel 4417 has not arrived. Can I get a refund?"
    }
  ]
}
```

What the output shows:

- **The system prompt never shares a string with the user's text.** Each builder puts the user's words only in a `user` message (or in `input` as a plain string). Concatenating them into one string would throw away the role, and with it the priority.
- **The same instructions fit both APIs.** Only the field names change, so keep the system prompt in one place in your code and map it per provider.
- **The system prompt is input.** It is sent, and counted as input tokens, on every call ([what is a token](/learn/effective-ai/what-is-a-token)).

## A system prompt is not a secret or a security boundary

Assume users can get your system prompt out of the model. The OWASP Top 10 for LLM applications lists this as LLM07, <Term id="system-prompt-leakage">system prompt leakage</Term>, and says "the system prompt should not be considered a secret, nor should it be used as a security control" ([OWASP LLM07:2025](https://genai.owasp.org/llmrisk/llm072025-system-prompt-leakage/)). The same entry says "disclosure of the system prompt itself does not present the real risk": the risk is what the prompt holds or replaces, such as credentials, internal rules, or access checks the application left to the model.

The OpenAI Model Spec does tell the model to treat the verbatim text of system and developer messages as private by default. That lowers the chance of a leak. It does not remove it, and it is no substitute for checks in code.

So:

- **No secrets.** No API keys, passwords or internal URLs in the system prompt.
- **No access control.** "Only show orders that belong to this user" must be enforced where the order is fetched, not asked of the model.
- **Treat the user prompt as untrusted.** It can try to override the rules. [Prompt injection](/learn/security/prompt-injection) explains the attack and the defences that work.

## Further reading

- [Text generation: message roles and instruction following](https://developers.openai.com/api/docs/guides/text) (OpenAI API docs)
- [Create a model response](https://developers.openai.com/api/reference/resources/responses/methods/create) (OpenAI API reference)
- [OpenAI Model Spec: the chain of command](https://model-spec.openai.com/) (OpenAI)
- [Create a Message](https://platform.claude.com/docs/en/api/messages/create) (Claude API reference)
- [Prompting best practices: give Claude a role](https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/claude-prompting-best-practices) (Claude Docs)
- [LLM07:2025 System Prompt Leakage](https://genai.owasp.org/llmrisk/llm072025-system-prompt-leakage/) (OWASP Gen AI Security Project)
- Related guides: [Prompt engineering vs context engineering](/learn/effective-ai/prompt-engineering-vs-context-engineering), [Prompt injection](/learn/security/prompt-injection), [What is a token?](/learn/effective-ai/what-is-a-token), [OWASP Top 10 for LLM apps](/learn/security/owasp-llm-top-10)
