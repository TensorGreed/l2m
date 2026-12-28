---
title: "What is LLM observability? Traces, tokens and cost"
sidebarTitle: "What is LLM observability?"
description: "LLM observability records each model and tool call as a span with tokens, latency, cost and errors. What to record, the GenAI conventions, and code."
level: beginner
about: llm-observability
related: [llm-observability, opentelemetry, genai-semantic-conventions, eval, tool-call-telemetry]
---

# What is LLM observability?

<Term id="llm-observability">LLM observability</Term> means recording what an LLM application did on each request, so that you can answer questions about it afterwards: which model calls and tool calls a run made, in what order, how long each took, how many tokens each used, what it cost and where it failed. In practice it is distributed tracing applied to model calls: each model call, tool call and agent run becomes a span in a trace, with token counts, latency and errors as attributes, plus metrics for totals and percentiles. Prompts and answers can be recorded too, but only as an opt-in, because they are sensitive and often large.

## Observability in general

OpenTelemetry's observability primer gives the general definition: "Observability lets you understand a system from the outside by letting you ask questions about that system without knowing its inner workings." It also says what that takes: "the application code must emit signals such as traces, metrics, and logs", and "An application is properly instrumented when developers don't need to add more instrumentation to troubleshoot an issue, because they have all of the information they need."

For an LLM application the questions are specific. Why did this answer take 40 seconds? Why did yesterday cost twice as much as last week? Which tool failed, and did the agent retry it? Did the model stop because it finished or because it hit the output limit? A request log with a status code and a duration answers none of these. A trace in which each model call and tool call is its own span answers most of them, and its metrics answer the rest. [Tracing vs logging for LLM apps](/learn/operations/tracing-vs-logging-for-llm-apps) compares the two signals in detail.

## What to record

| Question | Where the answer lives | Example names (GenAI conventions v0.1.0) |
|---|---|---|
| What did this run do, in what order? | One trace: an agent span with model and tool spans under it | `invoke_agent {agent}`, `chat {model}`, `execute_tool {tool}` |
| Which model and provider answered? | Attributes on the model span | `gen_ai.provider.name`, `gen_ai.request.model`, `gen_ai.response.model` |
| How many tokens? | Attributes on the model span; counters for totals | `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens` |
| How long? | Span duration; histograms for percentiles | `gen_ai.client.inference.duration` (seconds) |
| Why did it stop? | Attribute on the model span | `gen_ai.response.finish_reasons`, such as `["stop"]` or `["length"]` |
| What failed? | Span status and an error class | `error.type`, such as `timeout` or `500` |
| Which tool, which call? | Attributes on the tool span | `gen_ai.tool.name`, `gen_ai.tool.call.id`, `gen_ai.tool.type` |
| What did it cost? | Your own attribute or metric: tokens × your prices | no `gen_ai.*` cost name exists |
| What did the user ask, what did the model say? | Opt-in content attributes | `gen_ai.input.messages`, `gen_ai.output.messages` |

Three points about this list:

- **Tokens are the raw material for cost.** The conventions define token counts, not money. Their token metrics page says the usage counters "serve as a proxy for cost approximation"; turning tokens into an amount needs your provider's prices, which change. [Estimating LLM cost](/learn/effective-ai/estimate-llm-cost) shows how, and [controlling LLM costs](/learn/operations/llm-cost-control) covers budgets.
- **Errors need a class, not a message.** The conventions say `error.type` SHOULD match "the error code returned by the Generative AI provider or the client library, the canonical name of exception that occurred, or another low-cardinality error identifier". A message with an order number in it would create a new value per request.
- **Retries belong inside one span.** The model spans page says: "If a transient issue happened and the request was retried automatically, the corresponding span SHOULD cover the duration of the logical operation with all retries." Record the retry count as your own attribute if you need it.

## Prompt and response capture is an opt-in

The conventions treat content separately from everything else: "Model instructions, user messages, and model outputs are considered sensitive and are often large in size." Instrumentation "SHOULD NOT capture them by default, but SHOULD provide an option for users to opt in." The same section lists three ways to run:

1. "[Default] Don't record instructions, inputs, or outputs."
2. Record them on the spans, which it calls "best suited for situations where telemetry volume is manageable and either privacy regulations do not apply or the telemetry storage complies with them, for example, in pre-production environments."
3. "Store content externally and record references on the spans", the pattern it recommends "in production environments where telemetry volume is a concern or sensitive data needs to be handled securely".

The switch has a standard name. If it is an environment variable, it "MUST be named `OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT`", with the values `NO_CONTENT` (the default), `SPAN_ONLY`, `EVENT_ONLY` and `SPAN_AND_EVENT`. The trade-off is plain. With content, you can see why a model answered as it did. Without it, the traces carry no prompts or answers, so they are smaller and do not copy what users typed into your tracing backend. [Keeping personal data out of prompts, logs and traces](/learn/security/sensitive-data-in-prompts) covers what to do before content leaves your service.

## The OpenTelemetry GenAI conventions, as of 28 December 2026

The <Term id="genai-semantic-conventions">GenAI semantic conventions</Term> are OpenTelemetry's shared names for everything above but cost, so that different libraries and backends agree on what a model span looks like. Three facts to know before you build on them:

- **They moved.** The GenAI page on opentelemetry.io (semantic conventions 1.46.0) now says: "GenAI semantic conventions have moved to the OpenTelemetry GenAI semantic conventions repository" and "This page has moved and is no longer maintained in this repository."
- **They have their own release now.** The `semantic-conventions-genai` repository published v0.1.0 on 21 November 2026, its "First standalone release of the GenAI semantic conventions", which lists the changes since semantic conventions v1.41.0.
- **They are still at Development status.** Every specification page and every `gen_ai.*` attribute in v0.1.0 is marked Development, the earliest maturity level, so names can still change between releases.

v0.1.0 renamed several things that guides written for v1.41.0 use. For example, the `gen_ai.client.token.usage` histogram is replaced, for inference calls, by the `gen_ai.client.inference.operation.input_tokens` and `.output_tokens` histograms (totals now come from the `gen_ai.client.inference.usage.*` counters); inference durations move from `gen_ai.client.operation.duration` to `gen_ai.client.inference.duration`; the registry id of the model span is now `gen_ai.client.inference`; and the `gen_ai.provider.name` value `mistral_ai` becomes `mistral`. The span names and span attributes in the table above are the same in v1.41.0. [Mapping agent traces to the GenAI conventions](/learn/operations/opentelemetry-genai-conventions), written for v1.41.0 before v0.1.0 came out, goes through the span layout, the older renames and how to map your own traces; this page does not repeat it.

## Observability, evals and logging

| | Observability | Evals | Logging |
|---|---|---|---|
| Question it answers | What did the system do on this request, and why? | Is the output good enough, on cases you chose? | What events happened? |
| When it runs | On production traffic (all of it, or a sample) | Before a release, in CI, or on a schedule | All the time |
| Input | Real traffic | A test set with expected outcomes | Real traffic |
| Output | Traces, metrics | Scores and pass rates | Timestamped records |
| Typical failure it catches | A slow tool, a retry storm, a cost spike, a stop at the output limit | A wrong answer, a skipped tool, a regression after a prompt change | An exception, a rejected request |

They overlap, and they feed each other. A trace shows that a run went wrong; it cannot say whether an answer was correct, which is what an <Term id="eval">eval</Term> grades. A bad run found in the traces can become a new eval case: [regression testing for agents](/learn/testing/regression-testing-agents) and [agent evals](/learn/testing/agent-evals) show how. Logs remain the place for events that do not belong to one model call, and a trace id on each log line links the two.

## Try it: an agent run as GenAI spans

`trace-agent.mjs` runs a tiny agent with a stub model and a stub tool and records each step as a span-like record with v0.1.0 attribute names. It uses no OpenTelemetry SDK, so every field is visible; a real setup creates the same spans with the SDK. The clock is fake and the span ids are counters, so the output is the same on every run (a real SDK gives every span a random span id and every trace a random trace id, which these records leave out). The prices are made up and passed in as inputs.

```js
// trace-agent.mjs: one agent run recorded as span-like records with OpenTelemetry GenAI names
// (semantic-conventions-genai v0.1.0). Stub model and stub tool; no SDK, no network. Node 24.
const CAPTURE = (process.env.OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT ?? "NO_CONTENT").toUpperCase();
const ON_SPANS = CAPTURE === "SPAN_ONLY" || CAPTURE === "SPAN_AND_EVENT"; // any other value captures nothing
const PRICES = { "stub-small": { inputPerMTok: 0.5, outputPerMTok: 2.0 } }; // made-up prices: inputs, not facts

let clock = 0; // a fake clock in milliseconds, so the output is the same on every run
let nextId = 1;
const finished = [];
const stack = [];

async function withSpan(name, kind, attributes, fn) {
  const span = {
    name, kind, spanId: String(nextId++).padStart(4, "0"), parentSpanId: stack.at(-1)?.spanId ?? null,
    startMs: clock, durationMs: 0, status: "UNSET", attributes: { ...attributes }
  };
  stack.push(span);
  try {
    return await fn(span);
  } catch (err) {
    span.status = "ERROR";
    span.attributes["error.type"] = err.code ?? err.constructor.name; // a low-cardinality class, not the message
    throw err;
  } finally {
    stack.pop();
    span.durationMs = clock - span.startMs;
    finished.push(span);
  }
}

// Stub model: asks for the tool on the first call, answers on the second. Not a real model's behaviour.
async function stubModel(messages) {
  clock += 420;
  const toolResult = messages.find((m) => m.role === "tool");
  if (!toolResult) {
    const orderId = messages[0].content.match(/\d+/)[0];
    return { model: "stub-small-2026-12", toolCall: { id: "call_1", name: "lookup_order", args: { order_id: orderId } },
      usage: { input: 150, output: 20 }, finish: "tool_calls" };
  }
  return { model: "stub-small-2026-12", text: `Order ${toolResult.content.order_id} shipped on ${toolResult.content.shipped_on}.`,
    usage: { input: 180, output: 12 }, finish: "stop" };
}
async function lookupOrder({ order_id }) {
  clock += 35;
  if (order_id === "0000") throw Object.assign(new Error("no such order"), { code: "order_not_found" });
  return { order_id, status: "shipped", shipped_on: "2026-12-21" };
}

// The conventions' message shape: a role and a list of typed parts.
function toParts(m) {
  if (m.role === "user") return { role: "user", parts: [{ type: "text", content: m.content }] };
  if (m.role === "tool") return { role: "tool", parts: [{ type: "tool_call_response", id: m.id, response: m.content }] };
  const { id, name, args } = m.toolCall;
  return { role: "assistant", parts: [{ type: "tool_call", id, name, arguments: args }] };
}

async function chat(requestModel, messages) {
  const attributes = { "gen_ai.operation.name": "chat", "gen_ai.provider.name": "stub", "gen_ai.request.model": requestModel };
  return withSpan(`chat ${requestModel}`, "CLIENT", attributes, async (span) => {
    if (ON_SPANS) span.attributes["gen_ai.input.messages"] = messages.map(toParts);
    const res = await stubModel(messages);
    const price = PRICES[requestModel];
    Object.assign(span.attributes, {
      "gen_ai.response.model": res.model,
      "gen_ai.response.finish_reasons": [res.finish],
      "gen_ai.usage.input_tokens": res.usage.input,
      "gen_ai.usage.output_tokens": res.usage.output,
      // The conventions define no cost attribute, so cost goes under the application's own prefix.
      "app.cost.usd": (res.usage.input * price.inputPerMTok + res.usage.output * price.outputPerMTok) / 1e6
    });
    return res;
  });
}

async function runAgent(question) {
  const attributes = { "gen_ai.operation.name": "invoke_agent", "gen_ai.agent.name": "order-helper" };
  return withSpan("invoke_agent order-helper", "INTERNAL", attributes, async () => {
    const messages = [{ role: "user", content: question }];
    for (let turn = 0; turn < 4; turn++) {
      const res = await chat("stub-small", messages);
      if (!res.toolCall) return res.text;
      const { id, name, args } = res.toolCall;
      messages.push({ role: "assistant", toolCall: res.toolCall });
      const toolAttributes = {
        "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": name, "gen_ai.tool.call.id": id, "gen_ai.tool.type": "function"
      };
      const result = await withSpan(`execute_tool ${name}`, "INTERNAL", toolAttributes, async (span) => {
        if (ON_SPANS) span.attributes["gen_ai.tool.call.arguments"] = args;
        return lookupOrder(args);
      });
      messages.push({ role: "tool", id, content: result });
    }
    throw Object.assign(new Error("too many turns"), { code: "max_turns" });
  });
}

async function traced(question) {
  finished.length = 0;
  try {
    console.log("answer:", await runAgent(question));
  } catch (err) {
    console.log("failed:", err.message);
  }
  for (const s of finished.sort((a, b) => a.spanId.localeCompare(b.spanId))) console.log(JSON.stringify(s));
  const chats = finished.filter((s) => s.attributes["gen_ai.operation.name"] === "chat");
  const sum = (key) => chats.reduce((total, s) => total + s.attributes[key], 0);
  console.log(`model calls ${chats.length}, input tokens ${sum("gen_ai.usage.input_tokens")}, ` +
    `output tokens ${sum("gen_ai.usage.output_tokens")}, cost $${sum("app.cost.usd").toFixed(6)}\n`);
}

console.log(`content capture: ${CAPTURE}\n`);
await traced("Where is order 1042?");
await traced("Where is order 0000?");
```

`node trace-agent.mjs` prints two traces, one that succeeds and one in which the tool fails:

```text
content capture: NO_CONTENT

answer: Order 1042 shipped on 2026-12-21.
{"name":"invoke_agent order-helper","kind":"INTERNAL","spanId":"0001","parentSpanId":null,"startMs":0,"durationMs":875,"status":"UNSET","attributes":{"gen_ai.operation.name":"invoke_agent","gen_ai.agent.name":"order-helper"}}
{"name":"chat stub-small","kind":"CLIENT","spanId":"0002","parentSpanId":"0001","startMs":0,"durationMs":420,"status":"UNSET","attributes":{"gen_ai.operation.name":"chat","gen_ai.provider.name":"stub","gen_ai.request.model":"stub-small","gen_ai.response.model":"stub-small-2026-12","gen_ai.response.finish_reasons":["tool_calls"],"gen_ai.usage.input_tokens":150,"gen_ai.usage.output_tokens":20,"app.cost.usd":0.000115}}
{"name":"execute_tool lookup_order","kind":"INTERNAL","spanId":"0003","parentSpanId":"0001","startMs":420,"durationMs":35,"status":"UNSET","attributes":{"gen_ai.operation.name":"execute_tool","gen_ai.tool.name":"lookup_order","gen_ai.tool.call.id":"call_1","gen_ai.tool.type":"function"}}
{"name":"chat stub-small","kind":"CLIENT","spanId":"0004","parentSpanId":"0001","startMs":455,"durationMs":420,"status":"UNSET","attributes":{"gen_ai.operation.name":"chat","gen_ai.provider.name":"stub","gen_ai.request.model":"stub-small","gen_ai.response.model":"stub-small-2026-12","gen_ai.response.finish_reasons":["stop"],"gen_ai.usage.input_tokens":180,"gen_ai.usage.output_tokens":12,"app.cost.usd":0.000114}}
model calls 2, input tokens 330, output tokens 32, cost $0.000229

failed: no such order
{"name":"invoke_agent order-helper","kind":"INTERNAL","spanId":"0005","parentSpanId":null,"startMs":875,"durationMs":455,"status":"ERROR","attributes":{"gen_ai.operation.name":"invoke_agent","gen_ai.agent.name":"order-helper","error.type":"order_not_found"}}
{"name":"chat stub-small","kind":"CLIENT","spanId":"0006","parentSpanId":"0005","startMs":875,"durationMs":420,"status":"UNSET","attributes":{"gen_ai.operation.name":"chat","gen_ai.provider.name":"stub","gen_ai.request.model":"stub-small","gen_ai.response.model":"stub-small-2026-12","gen_ai.response.finish_reasons":["tool_calls"],"gen_ai.usage.input_tokens":150,"gen_ai.usage.output_tokens":20,"app.cost.usd":0.000115}}
{"name":"execute_tool lookup_order","kind":"INTERNAL","spanId":"0007","parentSpanId":"0005","startMs":1295,"durationMs":35,"status":"ERROR","attributes":{"gen_ai.operation.name":"execute_tool","gen_ai.tool.name":"lookup_order","gen_ai.tool.call.id":"call_1","gen_ai.tool.type":"function","error.type":"order_not_found"}}
model calls 1, input tokens 150, output tokens 20, cost $0.000115

```

Reading the output:

- **The tree is in the parent ids.** Both model calls and the tool call have the agent span as their parent, so a backend can draw the run as one tree and show that 840 of the 875 ms went to the model.
- **The second trace shows where it failed.** The tool span and the agent span carry `status: ERROR` and the same `error.type`; the model span before them is fine. No prompt was needed to find that out.
- **Cost is your own attribute.** `app.cost.usd` is tokens times the made-up prices; the conventions name the tokens, and the money is up to you. Keep application attributes under your own prefix, never under `gen_ai.*`.
- **No content by default.** With `OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT=span_only`, the value is read case-insensitively, as the conventions ask, and the chat spans gain `gen_ai.input.messages` in the conventions' role-and-parts shape. The first one reads `"gen_ai.input.messages":[{"role":"user","parts":[{"type":"text","content":"Where is order 1042?"}]}]`, and the tool span gains `"gen_ai.tool.call.arguments":{"order_id":"1042"}`.

## In L2M

L2M can export its runs as OpenTelemetry traces and metrics. Export is off until you set an OTLP endpoint (metrics also need `OTEL_METRICS_ENABLED=true`), and it uses the GenAI names of semantic conventions v1.41.0 by default, from before the move, so a few of its metric names are the older ones listed above; `OTEL_SEMCONV_STABILITY_OPT_IN=gen_ai_latest_experimental` switches its metrics to the newer names. Prompts and answers are not exported unless you set `OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT` to `SPAN_ONLY` or another capturing value (with tracing on), and spend goes in its own `l2m.gen_ai.cost` counter. The [OpenTelemetry](/operations/opentelemetry) operations page lists every span and setting.

## Further reading

- [Observability primer](https://opentelemetry.io/docs/concepts/observability-primer/) (OpenTelemetry docs)
- [Moved: Generative AI semantic conventions](https://opentelemetry.io/docs/specs/semconv/gen-ai/) (OpenTelemetry docs, semantic conventions 1.46.0)
- [GenAI semantic conventions v0.1.0 release](https://github.com/open-telemetry/semantic-conventions-genai/releases/tag/v0.1.0) (OpenTelemetry, GitHub): the full list of changes since v1.41.0
- [v0.1.0: client inference spans and metrics](https://github.com/open-telemetry/semantic-conventions-genai/blob/v0.1.0/docs/gen-ai/client-inference.md), [execute tool](https://github.com/open-telemetry/semantic-conventions-genai/blob/v0.1.0/docs/gen-ai/execute-tool.md), [agent spans](https://github.com/open-telemetry/semantic-conventions-genai/blob/v0.1.0/docs/gen-ai/gen-ai-agent-spans.md) and [model spans, with content capture](https://github.com/open-telemetry/semantic-conventions-genai/blob/v0.1.0/docs/gen-ai/gen-ai-spans.md) (OpenTelemetry, GitHub)
- [v0.1.0: inference token metrics](https://github.com/open-telemetry/semantic-conventions-genai/blob/v0.1.0/docs/gen-ai/gen-ai-token-metrics.md) (OpenTelemetry, GitHub)
- Related guides: [tracing vs logging for LLM apps](/learn/operations/tracing-vs-logging-for-llm-apps), [mapping agent traces to the GenAI conventions](/learn/operations/opentelemetry-genai-conventions), [sending agent traces to an OpenTelemetry Collector](/learn/operations/opentelemetry-collector-for-agents), [agent evals](/learn/testing/agent-evals), [estimating LLM cost](/learn/effective-ai/estimate-llm-cost)
